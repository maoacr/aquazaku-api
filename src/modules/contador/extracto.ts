import { and, asc, eq, gte, lte, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import {
  clientes,
  cobros,
  compras,
  devoluciones,
  lineasDeVenta,
  proveedores,
  ventas,
} from '@/db/schema'
import { diaEnLaPlanta } from '@/lib/dia'
import { ErrorDeNegocio } from '@/lib/errors'
import { aCentavos, aMonto } from '@/modules/ventas/precio'

/**
 * El extracto de movimientos de plata — M11, RN-CON-03 a 06.
 *
 * ── Por qué los cinco van juntos ────────────────────────────────────────────
 *
 * Quien concilia un mes necesita ver el movimiento completo. Cinco listas
 * separadas lo obligan a reconstruirlo a mano — que es exactamente lo que hace
 * hoy, y lo que este módulo viene a eliminar.
 *
 * ── La venta y el cobro son DOS movimientos ─────────────────────────────────
 *
 * Una venta a crédito registra el ingreso el día que se vendió. El cobro es
 * otro hecho, otro día, y puede ser parcial. Sumarlos como si fueran lo mismo
 * daría el doble.
 *
 * Separarlos es lo que permite la única pregunta que importa de la cartera:
 * cuánto se VENDIÓ contra cuánto se COBRÓ.
 *
 * ── Esto NO es contabilidad ─────────────────────────────────────────────────
 *
 * No hay partida doble, ni plan de cuentas, ni impuestos: `RN-CAT-09` dice que
 * hoy no se retiene IVA ni se declara nada. Es un extracto operativo — la
 * materia prima para que el contador trabaje en su propio software.
 */

export type TipoDeMovimiento = 'venta' | 'recargo' | 'cobro' | 'devolucion' | 'compra'

const TODOS: TipoDeMovimiento[] = ['venta', 'recargo', 'cobro', 'devolucion', 'compra']

/**
 * La base contable a la que aporta un hecho — RN-GAS-21.
 *
 * `devengo` cuenta documentos: qué se facturó y qué se causó, el día que
 * ocurrió. `caja` cuenta plata: qué se movió de verdad.
 *
 * Es una LISTA y no un valor porque hay hechos que son los dos a la vez. Una
 * venta de contado se factura y la plata entra en el mismo acto, así que aporta
 * a las dos bases por el mismo monto. Una venta a crédito aporta solo a
 * `devengo`; su cobro, meses después, aporta solo a `caja`. Ahí está todo el
 * asunto: con un solo acumulador esos dos hechos se suman y la misma plata se
 * cuenta dos veces.
 */
export type BaseContable = 'devengo' | 'caja'

/**
 * En qué renglón del devengo cae un hecho — RN-CON-11.
 *
 * `ingresos` es lo que se le facturó al cliente; `egresos`, lo que se causó
 * con un tercero. Dentro de su renglón manda el `signo`: una devolución es
 * renglón `ingresos` con `signo: -1`, o sea que RESTA de lo facturado en vez
 * de sumar a lo causado.
 *
 * Es la distinción que no se puede sacar del `signo` solo. Una compra y una
 * devolución llevan las dos `signo: -1` —por las dos sale valor— y van a
 * renglones opuestos: la compra es un costo que se causó, la devolución es una
 * venta que no existió. Sumarlas en el mismo total deja «lo causado» mezclando
 * proveedores con mercadería que volvió.
 *
 * `null` cuando el hecho no toca el devengo: un cobro es solo caja.
 */
export type RenglonDeDevengo = 'ingresos' | 'egresos'

export interface Movimiento {
  fecha: string
  tipo: TipoDeMovimiento
  /** El cliente o el proveedor. `null` en la venta de mostrador sin cliente. */
  contraparte: string | null
  monto: string
  /** `+1` entra plata, `−1` sale. */
  signo: 1 | -1
  medioDePago: 'efectivo' | 'transferencia' | 'credito' | null
  /**
   * El medio de pago de la venta que ORIGINÓ este movimiento — RN-CON-11.
   *
   * Lo llena solo la devolución, y es lo que le permite bajar `aCredito`. Su
   * propio `medioDePago` es `null` a propósito —no mueve caja— así que sin este
   * campo la fila no tenía cómo decir que lo devuelto se había pactado a
   * crédito, y lo pactado no bajaba nunca.
   *
   * `null` en los hechos que son su propio origen: la venta, la compra y el
   * cobro ya dicen lo suyo en `medioDePago`.
   */
  medioDePagoDeOrigen: 'efectivo' | 'transferencia' | 'credito' | null
  /**
   * A qué bases aporta. Viaja en la fila y no se deduce del `tipo` afuera:
   * quien lee el extracto tiene que poder ver por qué un movimiento entró a un
   * total y no al otro, sin reconstruir la regla.
   */
  bases: BaseContable[]
  /**
   * De qué lado del devengo cae, cuando lo toca. Viaja en la fila por lo mismo
   * que `bases`: quien lee una cifra más chica de la que esperaba tiene que
   * poder ver qué fila se la bajó.
   */
  renglonDeDevengo: RenglonDeDevengo | null
  /** RN-CON-06: de cualquier fila se llega al documento. */
  documentoId: string
  detalle: string | null
}

/**
 * Los dos totales, uno por base — RN-GAS-21.
 *
 * ── Por qué no hay un «neto» a secas ───────────────────────────────────────
 *
 * Había uno, y era la resta de un acumulador que mezclaba las dos bases: las
 * ventas entraban con `signo: 1` y los cobros también, así que una venta a
 * crédito y su cobro posterior sumaban dos veces. Medido contra la base de
 * desarrollo: $665.000 vendidos a crédito y ya cobrados daban $1.330.000 de
 * entradas, y el tablero mostraba un «Neto del período» inflado 23 %.
 *
 * No se arregla eligiendo una de las dos bases: las dos preguntas son legítimas
 * y se necesitan por separado. Lo que no se puede es tenerlas bajo una sola
 * etiqueta que no dice cuál es.
 */
export interface Totales {
  /** Lo que se facturó y lo que se causó, el día que ocurrió. No es plata. */
  devengado: {
    ingresos: string
    egresos: string
    /** `ingresos − egresos`. Es margen del período, no plata disponible. */
    resultado: string
    /** De los ingresos, cuánto se pactó a crédito y por lo tanto no entró. */
    aCredito: string
    /**
     * Cuánto de lo facturado volvió. **Ya está restado de `ingresos`** — viaja
     * aparte para que la pantalla pueda explicar por qué el total es más chico
     * que la suma de las ventas, en vez de mostrar una cifra que no coincide
     * con ningún documento.
     */
    devoluciones: string
  }
  /** La plata que se movió de verdad en el período. */
  caja: {
    entradas: string
    salidas: string
    /** `entradas − salidas`. Esto sí es plata. */
    neto: string
    /**
     * Cómo entró. Solo efectivo y transferencia: el crédito no es una forma de
     * que entre plata, es la promesa de que va a entrar — y vive arriba, en
     * `devengado.aCredito`.
     */
    porMedioDePago: { efectivo: string; transferencia: string }
  }
}

export interface Extracto {
  desde: string
  hasta: string
  movimientos: Movimiento[]
  totales: Totales
}

export interface Filtros {
  /** `YYYY-MM-DD`. */
  desde: string
  /** `YYYY-MM-DD`, **inclusivo**. */
  hasta: string
  tipos?: TipoDeMovimiento[]
}

export async function extracto({ desde, hasta, tipos }: Filtros): Promise<Extracto> {
  if (desde > hasta) {
    /*
     * Un rango al revés devuelve vacío en SQL, y ese vacío se lee como «no hubo
     * movimientos» — que es una respuesta plausible y falsa. Peor que un error.
     */
    throw new ErrorDeNegocio(
      'RANGO_INVALIDO',
      422,
      `el rango va de ${desde} a ${hasta}, que es al revés. Un rango invertido no devuelve nada, y ese vacío se lee como «no hubo movimientos»`,
    )
  }

  const pedidos = new Set(tipos?.length ? tipos : TODOS)

  /*
   * ── El `hasta` es INCLUSIVO ───────────────────────────────────────────────
   *
   * Se compara contra el DÍA de la fecha, no contra el instante. Con un
   * `<= '2026-08-31'` sobre un timestamp, todo lo del 31 después de medianoche
   * queda afuera: un día entero de operación que nadie extraña hasta que
   * concilia contra el banco.
   *
   * Y el día se calcula **en la zona de la planta**, no en la del servidor:
   * `::date` a secas usa la zona de la sesión, y con la base en UTC toda venta
   * posterior a las 19:00 caería en el día siguiente (ver `lib/dia.ts`).
   */
  const enRango = (columna: Parameters<typeof gte>[0]) =>
    and(gte(diaEnLaPlanta(columna), desde), lte(diaEnLaPlanta(columna), hasta))

  const movimientos: Movimiento[] = []

  if (pedidos.has('venta') || pedidos.has('recargo')) {
    const filas = await db
      .select({
        id: ventas.id,
        fecha: ventas.createdAt,
        tipo: ventas.tipo,
        total: ventas.total,
        medioDePago: ventas.medioDePago,
        estado: ventas.estado,
        cliente: clientes.nombre,
      })
      .from(ventas)
      .leftJoin(clientes, eq(clientes.id, ventas.clienteId))
      .where(and(enRango(ventas.createdAt), eq(ventas.estado, 'confirmada')))
      /*
       * El orden sale de acá y no del `sort` de abajo.
       *
       * El `sort` compara solo `fecha`, y es estable: conserva el orden en que
       * llegaron las filas. Sin `ORDER BY`, ese orden lo elegía el plan, y dos
       * ventas del mismo día pasado —empatadas al mediodía por `ocurrioEn`—
       * salían en el extracto en un orden que podía cambiar entre dos corridas
       * del mismo reporte. Ver `primerRegistroEn` en el esquema.
       */
      .orderBy(asc(ventas.createdAt), asc(ventas.primerRegistroEn), asc(ventas.id))

    for (const f of filas) {
      const tipo: TipoDeMovimiento = f.tipo === 'dano_base' ? 'recargo' : 'venta'
      if (!pedidos.has(tipo)) continue

      movimientos.push({
        fecha: iso(f.fecha),
        tipo,
        contraparte: f.cliente,
        monto: f.total,
        signo: 1,
        medioDePago: f.medioDePago,
        /*
         * A crédito se facturó pero no entró un peso: la plata llega después,
         * con el cobro, y es ESE hecho el que toca la caja. De contado son las
         * dos cosas en el mismo acto.
         */
        bases: f.medioDePago === 'credito' ? ['devengo'] : ['devengo', 'caja'],
        medioDePagoDeOrigen: null,
        renglonDeDevengo: 'ingresos',
        documentoId: f.id,
        detalle: tipo === 'recargo' ? 'Recargo por daño a una base' : null,
      })
    }
  }

  if (pedidos.has('cobro')) {
    const filas = await db
      .select({
        id: cobros.id,
        fecha: cobros.createdAt,
        monto: cobros.monto,
        medioDePago: cobros.medioDePago,
        observaciones: cobros.observaciones,
        cliente: clientes.nombre,
      })
      .from(cobros)
      .leftJoin(clientes, eq(clientes.id, cobros.clienteId))
      .where(enRango(cobros.createdAt))
      /*
       * El `id` cierra el orden — RN-VEN-19.
       *
       * Un cobro lleva el `defaultNow()` del insert, así que empatar al
       * microsegundo es improbable. Pero «improbable» es exactamente lo que se
       * dijo del `ORDER BY` de ventas antes de que empatara en producción: un
       * orden parcial no se cae, se pone de acuerdo con el plan. Con la clave
       * primaria al final el orden es TOTAL, y deja de depender de una
       * probabilidad.
       */
      .orderBy(asc(cobros.createdAt), asc(cobros.id))

    for (const f of filas) {
      movimientos.push({
        fecha: iso(f.fecha),
        tipo: 'cobro',
        contraparte: f.cliente,
        monto: f.monto,
        signo: 1,
        medioDePago: f.medioDePago,
        /*
         * Solo caja. La venta que originó esta deuda ya se facturó cuando
         * ocurrió —puede haber sido hace tres meses— y volver a contarla acá es
         * exactamente el doble conteo que este módulo tenía.
         */
        bases: ['caja'],
        medioDePagoDeOrigen: null,
        /* No toca el devengo: la venta que originó la deuda ya se facturó. */
        renglonDeDevengo: null,
        documentoId: f.id,
        detalle: f.observaciones,
      })
    }
  }

  if (pedidos.has('devolucion')) {
    const filas = await db
      .select({
        id: devoluciones.id,
        fecha: devoluciones.createdAt,
        /*
         * ── Lo que VALÍA lo devuelto, no lo que se le acreditó — RN-CON-11 ──
         *
         * Acá estaba `montoAcreditado`, y eso vale `0.00` cuando la venta fue
         * de contado: no hay deuda que bajar porque ya se pagó. La fila salía
         * como «Devolución … −$ 0» y «Se facturó» seguía contando la venta
         * entera, con el producto ya de vuelta en la planta.
         *
         * Son dos preguntas distintas: cuánto valía lo que volvió, y cuánto se
         * le bajó al cliente de lo que debe. El devengo usa la primera; la
         * segunda vive en la cartera y en `montoAcreditado`, que no se toca.
         *
         * ── Lo que esto NO arregla ──────────────────────────────────────────
         *
         * La plata de una devolución de contado no vuelve al cliente: el
         * sistema no tiene cómo devolverla, así que la caja no se mueve y los
         * billetes siguen en el cajón. Lo facturado ya dice la verdad; la caja
         * todavía no.
         */
        monto: sql<string>`(${devoluciones.cantidad} * ${lineasDeVenta.precioFinal})::text`,
        /*
         * De qué medio de pago era la venta que la originó — RN-CON-11.
         *
         * El `innerJoin` con `ventas` ya estaba acá para el cliente; esta
         * columna es lo único que hacía falta para que `aCredito` pueda bajar.
         */
        medioDePagoDeOrigen: ventas.medioDePago,
        motivo: devoluciones.motivo,
        cliente: clientes.nombre,
      })
      .from(devoluciones)
      .innerJoin(ventas, eq(ventas.id, devoluciones.ventaOrigenId))
      .innerJoin(lineasDeVenta, eq(lineasDeVenta.id, devoluciones.lineaId))
      .leftJoin(clientes, eq(clientes.id, ventas.clienteId))
      .where(enRango(devoluciones.createdAt))
      // Orden total, por lo mismo que los cobros — RN-VEN-19.
      .orderBy(asc(devoluciones.createdAt), asc(devoluciones.id))

    for (const f of filas) {
      movimientos.push({
        fecha: iso(f.fecha),
        tipo: 'devolucion',
        contraparte: f.cliente,
        monto: f.monto,
        signo: -1,
        /*
         * Sin medio de pago: una devolución acredita contra la deuda, no mueve
         * caja. Ponerle uno inventado descuadraría la descomposición.
         */
        medioDePago: null,
        /*
         * Y el medio de pago de la venta que la originó sí viaja — RN-CON-11.
         * Es lo que distingue «no mueve caja» de «no se sabe de dónde vino».
         */
        medioDePagoDeOrigen: f.medioDePagoDeOrigen,
        /* Solo devengo, por lo mismo que dice el comentario de arriba. */
        bases: ['devengo'],
        /*
         * Renglón `ingresos` con `signo: -1`: RESTA de lo facturado — RN-CON-11.
         *
         * Lo devuelto nunca fue una venta. Sumarlo del lado de lo causado dejaba
         * «Se facturó» en bruto y «Se causó» mezclando compras a proveedores con
         * mercadería que volvió. El margen daba igual por los dos caminos; lo que
         * no daba igual era cada cifra por separado, que es lo que alguien lee.
         *
         * Lo pactado a crédito baja con lo facturado: eso lo resuelve
         * `medioDePagoDeOrigen`, acá abajo, y lo suma `sumar`.
         */
        renglonDeDevengo: 'ingresos',
        documentoId: f.id,
        detalle: f.motivo,
      })
    }
  }

  if (pedidos.has('compra')) {
    const filas = await db
      .select({
        id: compras.id,
        fecha: compras.createdAt,
        total: compras.total,
        medioDePago: compras.medioDePago,
        proveedor: proveedores.nombre,
      })
      .from(compras)
      .innerJoin(proveedores, eq(proveedores.id, compras.proveedorId))
      .where(and(enRango(compras.createdAt), eq(compras.estado, 'recibida')))
      // Orden total, por lo mismo que los cobros — RN-VEN-19.
      .orderBy(asc(compras.createdAt), asc(compras.id))

    for (const f of filas) {
      movimientos.push({
        fecha: iso(f.fecha),
        tipo: 'compra',
        contraparte: f.proveedor,
        monto: f.total,
        signo: -1,
        medioDePago: f.medioDePago,
        /*
         * Simétrico a la venta: a crédito se causó el costo pero la plata no
         * salió todavía.
         *
         * ── Lo que esto NO arregla ───────────────────────────────────────────
         *
         * Cuando esa compra a crédito se pague, el pago no aparece por ningún
         * lado: el extracto filtra por `estado = 'recibida'` y no existe un
         * movimiento de tipo «pago de compra». Así que la salida de caja de una
         * compra a crédito queda invisible acá. Hoy no se nota porque RN-PRO-06
         * dice que la operación paga todo de contado y el CHECK
         * `compras_contado_nace_pagada` lo sostiene, pero es un hueco conocido
         * y no una propiedad del diseño.
         */
        bases: f.medioDePago === 'credito' ? ['devengo'] : ['devengo', 'caja'],
        medioDePagoDeOrigen: null,
        /* Un costo que se causó: suma a lo causado, no resta de lo facturado. */
        renglonDeDevengo: 'egresos',
        documentoId: f.id,
        detalle: null,
      })
    }
  }

  // Por fecha: es el orden en que se concilia contra un extracto bancario.
  movimientos.sort((a, b) => a.fecha.localeCompare(b.fecha))

  return { desde, hasta, movimientos, totales: sumar(movimientos) }
}

/**
 * ── Un total por base, y ninguno que las mezcle — RN-GAS-21 ────────────────
 *
 * Los totales se calculan sobre lo FILTRADO, no sobre el período entero. Un
 * total que no corresponde a las filas visibles es peor que no mostrarlo: nadie
 * lo verifica sumando a mano.
 *
 * Cada movimiento declara sus `bases` y esta función solo las obedece. La regla
 * de qué base le toca a qué hecho vive junto al hecho, arriba, donde se lee el
 * `medioDePago` que la decide — no acá, donde habría que reconstruirla a partir
 * del `tipo`.
 *
 * ── Ya no hay `cuadra` ──────────────────────────────────────────────────────
 *
 * Había un `cuadra` que comparaba la descomposición por medio de pago contra el
 * total de entradas, y RN-CON-03 lo presentaba como la verificación del
 * extracto. Nunca verificó nada: las dos cifras se calculaban sobre el mismo
 * conjunto de filas, así que la igualdad era tautológica. Se comprobó en el
 * esquema — `medio_de_pago` es `NOT NULL` en `ventas`, `cobros` y `compras`,
 * así que no existe ninguna entrada sin medio que pudiera descuadrarla.
 *
 * Un guardia que no puede fallar es peor que ninguno: ocupa el lugar del que sí
 * haría falta, y el tablero pintaba un aviso rojo que no podía encenderse. El
 * cuadre de verdad es contra el libro de dinero —plata contra plata— y ese es
 * otro trabajo, no una comparación de esta suma consigo misma.
 *
 * Todo en centavos enteros. Sumar `Number('12000.50')` acumula error de coma
 * flotante y aparece un descuadre de un centavo que nadie puede explicar.
 */
export function sumar(movimientos: Movimiento[]): Totales {
  const devengado = { ingresos: 0, egresos: 0, aCredito: 0, devoluciones: 0 }
  const caja = { entradas: 0, salidas: 0, efectivo: 0, transferencia: 0 }

  for (const m of movimientos) {
    const centavos = aCentavos(m.monto)

    if (m.bases.includes('devengo')) {
      /*
       * Cada renglón acumula en SU sentido — RN-CON-11.
       *
       * Arriba el `signo` es el del renglón: una venta suma a lo facturado y
       * una devolución le resta. Abajo va invertido, porque una compra lleva
       * `signo: -1` —sale plata— y lo que se causó es una magnitud positiva.
       * Las dos reglas son la misma leída desde cada lado, y por eso ninguna
       * de las dos se puede deducir del `signo` solo.
       */
      if (m.renglonDeDevengo === 'ingresos') {
        devengado.ingresos += m.signo * centavos

        if (m.signo === 1) {
          if (m.medioDePago === 'credito') devengado.aCredito += centavos
        } else {
          devengado.devoluciones += centavos
          /*
           * ── Lo pactado a crédito baja con lo facturado — RN-CON-11 ────────
           *
           * `aCredito` contesta cuánto de lo facturado se pactó a crédito. Si
           * el cliente devolvió mercadería de una venta a crédito, esa plata ya
           * no va a entrar: la venta que la prometía no existió. Sin esta
           * resta, una devolución grande dejaba `aCredito` POR ENCIMA de
           * `ingresos` —«falta cobrar más de lo que se facturó»—, que es una
           * frase imposible, y la pantalla la mostraba con todas las letras.
           *
           * Se resta el VALOR de lo devuelto, el mismo que bajó `ingresos`, y
           * no `montoAcreditado`: esto es devengo, no cartera. Lo que se le
           * bajó al cliente de lo que debe es otra pregunta y vive en
           * `cartera.ts`.
           *
           * Igual que `ingresos`, puede quedar negativo en un período que
           * contiene la devolución y no la venta que la originó. Es la
           * aritmética del rango, la misma de siempre, y acolchonarla con un
           * piso en cero rompería la descomposición de RN-CON-03 — el renglón
           * dejaría de cuadrar contra las filas visibles, en silencio.
           */
          if (m.medioDePagoDeOrigen === 'credito') devengado.aCredito -= centavos
        }
      } else if (m.renglonDeDevengo === 'egresos') {
        devengado.egresos += -m.signo * centavos
      }
    }

    if (m.bases.includes('caja')) {
      if (m.signo === 1) {
        caja.entradas += centavos
        /*
         * El `credito` no puede caer acá: un movimiento a crédito no lleva la
         * base `caja`. Si algún día llevara, este `if` lo dejaría fuera del
         * desglose y las dos cifras dejarían de coincidir en silencio — por eso
         * se enumeran los dos medios que entran en vez de indexar con el valor.
         */
        if (m.medioDePago === 'efectivo') caja.efectivo += centavos
        if (m.medioDePago === 'transferencia') caja.transferencia += centavos
      } else {
        caja.salidas += centavos
      }
    }
  }

  return {
    devengado: {
      ingresos: aMonto(devengado.ingresos),
      egresos: aMonto(devengado.egresos),
      resultado: aMonto(devengado.ingresos - devengado.egresos),
      aCredito: aMonto(devengado.aCredito),
      devoluciones: aMonto(devengado.devoluciones),
    },
    caja: {
      entradas: aMonto(caja.entradas),
      salidas: aMonto(caja.salidas),
      neto: aMonto(caja.entradas - caja.salidas),
      porMedioDePago: {
        efectivo: aMonto(caja.efectivo),
        transferencia: aMonto(caja.transferencia),
      },
    },
  }
}

/** `YYYY-MM-DD` en hora local, que es como el contador piensa las fechas. */
function iso(fecha: Date): string {
  return new Date(fecha.getTime() - fecha.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}
