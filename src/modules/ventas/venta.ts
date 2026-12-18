import { and, eq, gte, lte, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { ZONA_DE_LA_PLANTA, hoyEnLaPlanta } from '@/lib/dia'
import {
  type Cliente,
  type CodigoDeDescuento,
  type Venta,
  clientes,
  codigosDeDescuento,
  lineasDeVenta,
  productos,
  ventas,
  direcciones,
  movimientosBotellon,
} from '@/db/schema'
import { ErrorDeNegocio } from '@/lib/errors'
import { asignarFifo } from '@/modules/stock/asignacion'
import { type Transaccion, descontar } from '@/modules/stock/saldo'
import { exigirCreditoValido } from './credito'
import { aCentavos, aMonto, calcularPrecio, totalDeLinea } from './precio'
import { basePorSticker, prestarBaseEn } from '@/modules/retornables/bases'

import { deudaDe } from './saldo'
import type { ContextoDeAuditoria } from '@/modules/authz/audit'
import { bloquearCuenta, cajaMenorActiva } from '@/modules/gastos/cuentas'
import { registrarRecaudo } from '@/modules/gastos/libro'
import type { CuentaDeDinero } from '@/db/schema'

/**
 * Registrar una venta — la compuerta de M6.
 *
 * ── Tres escritos, o ninguno ────────────────────────────────────────────────
 *
 * La venta, sus líneas y el descuento de stock con su movimiento. Todo en una
 * transacción: una venta registrada sin descontar stock genera faltantes
 * fantasma que después nadie puede explicar, y un stock descontado sin venta es
 * producto que desaparece.
 *
 * ── TRES y no cuatro: la venta NO consume tapa ni sello ─────────────────────
 *
 * El plan decía cuatro, y estaba mal. El dominio es explícito
 * (/dominio/produccion/): «se consumen al llenar, no al entregar — si un
 * botellón lleno queda dos días en bodega antes de salir, la tapa se consumió el
 * día que se llenó».
 *
 * El cierre de producción ya cuenta `botellonesLlenados` **incluyendo las
 * recargas**, y ahí descuenta tapa y sello. Descontarlos otra vez al vender los
 * contaría dos veces: la planta creería tener menos tapas de las que tiene y
 * dispararía avisos de «hay que pedir» que no corresponden. Peor que un error
 * ruidoso — un inventario que miente a la baja hace comprar de más.
 *
 * ── No hay reserva de stock ─────────────────────────────────────────────────
 *
 * `RN-VEN-09` describe una reserva de cinco minutos. No se construye: el
 * descuento de `sacarConFifo` ya es atómico y bloquea los lotes en orden de
 * vencimiento, así que dos vendedores contra la última unidad ya están
 * serializados. La reserva solo adelantaría el mensaje, y cuesta una tabla con
 * vencimiento, limpieza y reservas huérfanas.
 */

export interface ItemDeVenta {
  productoId: string
  cantidad: number

  /**
   * El precio que de verdad se cobró, escrito a mano — RN-VEN-15.
   *
   * ── Por qué gana sobre el piso ────────────────────────────────────────────
   *
   * Ausente es el caso normal: manda el catálogo. Presente, el número escrito
   * pasa a ser lista Y piso de su línea, con descuento en cero.
   *
   * Eso no es un atajo para esquivar el `CHECK`: es lo que el piso significa en
   * una línea manual. `precio_minimo_aplicado` está congelado EN LA FILA
   * justamente para que el invariante se pueda evaluar sin ir a buscar el
   * producto, y acá el mínimo acordado para esta venta ES el precio acordado.
   * El piso del catálogo sigue cubriendo a las demás líneas.
   */
  precioManual?: string | undefined
}

export interface DatosDeVenta {
  clienteId?: string | null

  /**
   * Dónde se entrega esta venta — RN-VEN-18.
   *
   * **Obligatoria si el cliente TIENE direcciones cargadas.** Sin ella el
   * reparto no sale de la venta: quien arma la ruta tendría que abrir el
   * cliente y adivinar a cuál de sus locales iba el pedido.
   *
   * Y solo si tiene: desde RN-CLI-20 un cliente se registra con el nombre
   * nada más, y exigirle dirección lo dejaría sin poder comprar — que es lo
   * contrario de lo que ese registro vino a habilitar. El día que le carguen
   * una dirección, la regla empieza a aplicarle sola.
   *
   * No se confunde con `base.direccionId`. Esa dice a dónde se PRESTÓ una base
   * —el préstamo se reclama en una dirección concreta (RN-BAS-03)— y solo
   * existe cuando sale una base. Esta dice a dónde va la venta, y existe
   * siempre que haya cliente. En la práctica suelen ser la misma, pero no
   * tienen por qué serlo: una recarga que se entrega en la casa puede dejar la
   * base en el local.
   */
  direccionId?: string | null

  medioDePago: 'efectivo' | 'transferencia' | 'credito'
  /**
   * A qué cuenta entró la plata — RN-GAS-21.
   *
   * Obligatoria con `transferencia`: el cliente puede transferir a cualquiera
   * de las cuentas registradas, y cuál fue es justo el dato que después permite
   * cotejar contra el extracto.
   *
   * Prohibida con `efectivo` —el efectivo cae en la caja menor y no hay nada
   * que elegir— y con `credito`, donde no entró plata.
   */
  cuentaId?: string | undefined
  canal?: 'mostrador' | 'whatsapp' | 'ruta'
  items: ItemDeVenta[]
  /** El código tal como lo dictaron. `undefined` es sin descuento. */
  codigoDescuento?: string | undefined
  requiereFacturaElectronica?: boolean

  /**
   * Cuántos botellones se llevan (cliente recibe de la planta) y cuántos
   * devuelve — RN-VEN-17.
   *
   * Son dos números explícitos: «vendí tres recargas, el cliente trajo dos
   * vacíos» son tres líneas de venta y UN botellón que sale del parque. La
   * corrección los lee y calcula el delta compensatorio; la anulación los
   * revierte con su par opuesto (entregados → retorno, recibidos →
   * entrega), excluyendo `tipo='dano_base'`.
   *
   * El default es 0 porque la recarga normal es un intercambio 1-a-1: entra
   * un vacío, sale uno lleno, y los dos campos valen lo mismo. Por eso la
   * mayoría de las ventas de agua no tocan este módulo.
   */
  botellonesEntregados?: number
  botellonesRecibidos?: number

  /**
   * Una base que sale con esta venta — RN-BAS-03.
   *
   * ── Por qué viaja en la venta y no en una llamada aparte ──────────────────
   *
   * Por lo mismo que `botellonesSinVacio`: era un segundo acto en otra
   * pantalla, y el segundo acto es el que se olvida. Con la base ya en el auto
   * del cliente, nadie vuelve a Retornables a registrarla.
   *
   * Se identifica por el **sticker**, no por el id: en el mostrador nadie
   * conoce el UUID de una base, conoce el `0042` pegado encima.
   *
   * La dirección va aparte porque la base se presta a una DIRECCIÓN, no a un
   * cliente (RN-BAS-03): un comercial con tres locales tiene una base en cada
   * uno, y sin saber cuál no hay dónde ir a reclamarla.
   */
  base?: { sticker: string; direccionId: string }

  /** `YYYY-MM-DD`. Se recibe para poder testear el borde del vencimiento. */
  hoy: string

  /**
   * Cuándo ocurrió la venta de verdad — RN-VEN-14. Ausente es hoy.
   *
   * ── Manda también sobre los vencimientos ──────────────────────────────────
   *
   * No es solo una etiqueta en `createdAt`: reemplaza a `hoy` para evaluar
   * vigencias. Una venta del 31 de agosto tiene que poder salir de un lote que
   * venció el 2 de septiembre —ese día el producto estaba bueno— y cobrarse con
   * un código que vencía el 31. Evaluar contra el reloj de quien la carga
   * convertiría la carga tardía en un rechazo que nadie puede explicar.
   */
  ocurrioEn?: string
}

export interface LineaRegistrada {
  loteCodigo: string
  productoCodigo: string
  cantidad: number
  precioFinal: string
  aplicadoParcialmente: boolean
}

/**
 * Un precio que alguien escribió a mano, listo para la bitácora — RN-VEN-15.
 *
 * Va POR ÍTEM y no por línea: FIFO parte un pedido de 120 en dos lotes y escribe
 * dos líneas, pero el acto humano fue uno —un checkbox y un número—. Auditar por
 * línea convertiría esa decisión única en dos filas con cantidades que nadie
 * escribió.
 *
 * `precioDeLista` es lo que el sistema HABRÍA cobrado. Sin él no hay delta, y
 * sin delta la bitácora repite lo que la venta ya dice.
 */
export interface PrecioEscritoAMano {
  productoId: string
  cantidad: number
  precioDeLista: string
  precioCobrado: string
  subtotal: string
}

export interface ResultadoDeVenta {
  venta: Venta
  lineas: LineaRegistrada[]
  /** Vacío en la venta normal. La ruta lo usa para la fila de bitácora. */
  preciosManuales: PrecioEscritoAMano[]
  /** La base que salió con la venta, si salió alguna. */
  basePrestada?: { idSticker: string }
  /**
   * `true` si algún descuento se recortó contra el piso — RN-VEN-13.
   *
   * La venta NO se rechaza por eso: se cobra el piso y se avisa. Quien está del
   * otro lado del mostrador ya tiene el botellón en la mano.
   */
  descuentoAplicadoParcialmente: boolean
}

/**
 * De dónde viene esta venta, cuando no viene del mostrador — RN-VEN-16.
 *
 * Lo usa la corrección y nadie más. Va como parámetro aparte y no como un campo
 * de `DatosDeVenta` a propósito: `DatosDeVenta` es lo que alguien TIPEA, y
 * ninguna de estas dos cosas se tipea. Mezclarlas dejaría que un cuerpo HTTP
 * pidiera nacer con la fecha de otra venta.
 */
export interface Reemplazo {
  /**
   * El instante EXACTO de la venta que se reemplaza.
   *
   * No alcanza con `ocurrioEn`: ese ancla al mediodía de la planta —está bien
   * para un día que alguien recuerda, no para un instante que ya está escrito—
   * y correría la venta de las 8 de la mañana seis horas hacia adelante. Peor
   * todavía si la corrección se hace al otro día: la venta saltaría de mes y el
   * reporte que ya se emitió dejaría de cuadrar por el arreglo de un tipeo.
   */
  createdAt: Date

  /**
   * El desempate del orden, heredado tal cual.
   *
   * No se deriva de `createdAt` ni se vuelve a calcular: la venta nueva tiene
   * que quedar EXACTAMENTE donde estaba la vieja en la lista, y para eso la
   * clave de orden tiene que ser la misma. Ver `primerRegistroEn` en el esquema.
   */
  primerRegistroEn: Date

  /** La venta que esta reemplaza. */
  corrigeAId: string
}

export async function registrarVenta(
  datos: DatosDeVenta,
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
): Promise<ResultadoDeVenta> {
  return db.transaction((tx) => registrarVentaEn(tx, datos, registradoPor, contexto))
}

/**
 * La venta, escrita dentro de una transacción que abrió otro.
 *
 * `registrarVenta` era todo un `db.transaction` y ahora es su envoltorio. La
 * corrección necesita que la anulación de la vieja y el alta de la nueva sean
 * UN solo acto: con dos `db.transaction` anidados, postgres-js toma una segunda
 * conexión del pool y se abren DOS transacciones independientes —la de adentro
 * ni siquiera ve lo que escribió la de afuera, así que el stock devuelto no
 * estaría disponible para el FIFO de la nueva, y un rollback dejaría la mitad
 * escrita—.
 */
export async function registrarVentaEn(
  tx: Transaccion,
  datos: DatosDeVenta,
  registradoPor: string | null,
  /*
   * El contexto viaja hasta acá porque la venta escribe en el libro de dinero
   * y ese movimiento se audita DENTRO de su transacción — ADR-0007. Sin el
   * contexto, la fila del recaudo no podría decir quién la originó.
   */
  contexto: ContextoDeAuditoria,
  reemplazo?: Reemplazo,
): Promise<ResultadoDeVenta> {
  if (datos.items.length === 0) {
    throw new ErrorDeNegocio('VENTA_VACIA', 422, 'una venta sin productos no es una venta')
  }

  /*
   * Sin cliente NO se acepta dirección — RN-VEN-18.
   *
   * Una dirección cuelga de un cliente (RN-CLI-07), así que suelta en una
   * venta anónima es un dato que no le pertenece a nadie. La base lo impide
   * igual (`ventas_direccion_exige_cliente`); esto solo adelanta el rechazo
   * con un mensaje que se puede leer.
   *
   * La otra punta —con cliente, exigir dirección— NO se decide acá: depende de
   * si ESE cliente tiene alguna cargada, y eso se sabe recién con la
   * transacción abierta. Está más abajo.
   */
  if (!datos.clienteId && datos.direccionId) {
    throw new ErrorDeNegocio(
      'DIRECCION_SIN_CLIENTE',
      422,
      'una venta sin cliente no puede tener dirección: la dirección es de alguien',
    )
  }

  const ocurrioEn = exigirFechaRegistrable(datos.ocurrioEn)

  /*
   * La fecha del hecho reemplaza a `hoy` para TODO lo que se evalúa por fecha:
   * vigencia del código y vencimiento de los lotes. Ver `ocurrioEn` en
   * `DatosDeVenta`.
   */
  const fechaDeEvaluacion = datos.ocurrioEn ?? datos.hoy

  const cliente = datos.clienteId ? await clienteActivo(tx, datos.clienteId) : null

  /*
   * Si el cliente tiene direcciones, hay que decir a cuál se entrega
   * — RN-VEN-18.
   *
   * La base lo impide igual, con el trigger
   * `ventas_direccion_cuando_el_cliente_tiene`, y ese es el barrote real. Esto
   * existe para que el rechazo llegue con un mensaje que diga qué falta en vez
   * de un error de restricción que quien atiende no puede leer.
   *
   * Se pregunta ADENTRO de la transacción y no antes: el alta de un cliente
   * puede crear su primera dirección en esta misma transacción, y mirarlo
   * desde afuera vería un estado que todavía no existe.
   *
   * El recargo por base rota no pasa por acá —lo inserta `dano.ts` directo—,
   * así que no hace falta eximirlo: el trigger de la base sí lo exime.
   */
  if (cliente && !datos.direccionId) {
    const [tiene] = await tx
      .select({ id: direcciones.id })
      .from(direcciones)
      .where(and(eq(direcciones.clienteId, cliente.id), eq(direcciones.activa, true)))
      .limit(1)

    if (tiene) {
      throw new ErrorDeNegocio(
        'VENTA_SIN_DIRECCION',
        422,
        'falta a qué dirección del cliente se entrega esta venta',
      )
    }
  }
  const codigo = datos.codigoDescuento
    ? await codigoVigente(tx, datos.codigoDescuento, fechaDeEvaluacion)
    : null

  /*
   * ── Se PLANIFICA todo antes de escribir nada ─────────────────────────────
   *
   * La primera versión insertaba la venta con total en cero y lo completaba
   * al final. El trigger `ventas_solo_anulacion` la rechazó — y con razón: un
   * `UPDATE` sobre el total es exactamente lo que RN-VEN-02 prohíbe, sin
   * importar quién lo haga ni con qué intención.
   *
   * La salida correcta no era abrirle una excepción al trigger, sino no
   * necesitar el `UPDATE`: `asignarFifo` planifica y **bloquea las filas**
   * dentro de la transacción, así que el total se puede calcular antes de que
   * la venta exista. La fila nace con su valor definitivo y nunca hay un
   * estado intermedio que alguien pueda leer.
   */
  const planificadas: {
    item: ItemDeVenta
    producto: Awaited<ReturnType<typeof productoVendible>>
    precio: ReturnType<typeof calcularPrecio>
    asignaciones: { loteId: string; codigo: string; cantidad: number }[]
  }[] = []

  let totalCentavos = 0
  let huboRecorte = false
  const preciosManuales: PrecioEscritoAMano[] = []

  for (const item of datos.items) {
    const producto = await productoVendible(tx, item.productoId)

    /*
     * El precio se elige por el tipo del cliente al momento. Sin cliente —la
     * venta de mostrador normal— se cobra la lista residencial: es la de
     * quien compra un botellón y se va.
     */
    const deLista =
      cliente?.tipo === 'comercial' ? producto.precioComercial : producto.precioResidencial

    /*
     * ── El precio escrito a mano gana, y es su propio piso — RN-VEN-15 ─────
     *
     * Con `lista === mínimo` y sin descuento, `calcularPrecio` devuelve el
     * número tal cual se escribió. Los dos CHECK de la base se cumplen por
     * construcción: `final >= mínimo` por igualdad, y `final = lista −
     * descuento` porque el descuento es cero.
     *
     * ── Por qué el código de descuento NO se aplica acá ───────────────────
     *
     * El manual es el precio que YA se cobró, no una lista sobre la cual
     * negociar. Un descuento encima lo movería a un número que nunca ocurrió.
     *
     * Y si se aplicara igual, el piso —que ahora vale lo mismo que la lista—
     * lo recortaría a cero y levantaría un `aplicadoParcialmente: true`: un
     * aviso de «el descuento no entró del todo» sobre una venta donde nadie
     * pidió descuento. Un aviso que miente es peor que ninguno.
     *
     * El código sigue aplicando a las demás líneas de la misma venta.
     */
    const precioLista = item.precioManual ?? deLista
    const precioMinimo = item.precioManual ?? producto.precioMinimo
    const descuento = item.precioManual
      ? undefined
      : codigo
        ? { tipo: codigo.tipo, valor: codigo.valor }
        : undefined

    const precio = calcularPrecio(precioLista, precioMinimo, descuento)

    /*
     * Se arma acá, con el ítem entero a la vista, y no en el loop de abajo —
     * que corre por lote y multiplicaría un acto en varias filas.
     */
    if (item.precioManual !== undefined) {
      preciosManuales.push({
        productoId: producto.id,
        cantidad: item.cantidad,
        precioDeLista: aMonto(aCentavos(deLista)),
        precioCobrado: precio.precioFinal,
        subtotal: totalDeLinea(precio.precioFinal, item.cantidad),
      })
    }

    if (precio.aplicadoParcialmente) huboRecorte = true

    // Planifica y BLOQUEA los lotes por orden de vencimiento. El bloqueo dura
    // toda la transacción, así que entre planificar y descontar nadie los vacía.
    const plan = await asignarFifo(item.productoId, item.cantidad, fechaDeEvaluacion, tx)

    if (!plan.ok) {
      /*
       * Que no alcance es un estado normal del negocio, y el mensaje lleva el
       * número REAL. Sin él, quien está en el mostrador tiene que ir a la
       * pantalla de stock a averiguar cuánto puede vender.
       */
      throw new ErrorDeNegocio(
        'STOCK_INSUFICIENTE',
        422,
        `de ${producto.nombre} quedan ${plan.disponible} y esta venta pide ${item.cantidad}`,
      )
    }

    for (const asignacion of plan.asignaciones) {
      totalCentavos += aCentavos(totalDeLinea(precio.precioFinal, asignacion.cantidad))
    }

    planificadas.push({ item, producto, precio, asignaciones: plan.asignaciones })
  }

  const total = aMonto(totalCentavos)

  /*
   * El crédito se chequea con el total ya calculado y ANTES de escribir. Si
   * se pasa del tope, no se escribió nada todavía — y aunque se hubiera
   * escrito, el rollback lo llevaría. Chequearlo acá evita el trabajo inútil.
   */
  if (datos.medioDePago === 'credito') {
    exigirCreditoValido(cliente!, await deudaDe(cliente!.id, tx), total)
  }

  /*
   * ── A qué cuenta entra la plata — RN-GAS-21 ──────────────────────────────
   *
   * Se resuelve ANTES de escribir, por el mismo motivo que el crédito: si la
   * cuenta no sirve, que no quede una venta a medias esperando el rollback.
   *
   * El efectivo no se pregunta: cae en la caja menor, que es el cajón. La
   * transferencia sí, porque el cliente pudo haber mandado la plata a
   * cualquiera de las cuentas registradas.
   */
  const cuentaDelRecaudo = await cuentaQueRecibe(datos, tx)

  /*
   * ── Los botellones que se llevan y los que vuelven — RN-VEN-17, RN-ENV-09 ─
   *
   * Se valida ANTES de escribir, junto al crédito y por el mismo motivo: si
   * el pedido no cierra, que no se haya escrito nada.
   */
  const entregados = datos.botellonesEntregados ?? 0
  const recibidos = datos.botellonesRecibidos ?? 0

  if (entregados > 0 || recibidos > 0) {
    const botellonesVendidos = planificadas
      .filter(({ producto }) => producto.presentacion === 'botellon')
      .reduce((suma, { item }) => suma + item.cantidad, 0)

    if (entregados > botellonesVendidos) {
      /*
       * No se puede llevar más envases que recargas compró. Si de verdad
       * necesita envases sueltos, eso es una entrega y va por su propio
       * camino —donde queda con su motivo— y no escondida en una venta.
       */
      throw new ErrorDeNegocio(
        'BOTELLONES_SIN_RESPALDO',
        422,
        `esta venta lleva ${botellonesVendidos} botellón(es) y se están despachando ${entregados} sin vacío de vuelta. Si hacen falta envases sueltos, regístrelos como entrega en Retornables`,
      )
    }

    if (!cliente) {
      /*
       * ── La regla, y su alcance exacto — RN-ENV-09 ────────────────────────
       *
       * Una venta SIN cliente sigue siendo válida: quien compra una paca de
       * bolsas no se lleva ningún activo retornable, y exigirle documento
       * llevaría a inventar clientes o a reusar el del anterior.
       *
       * Pero un botellón es de la empresa y vuelve. Si sale sin nombre, no hay
       * a quién reclamárselo — y la ley de conservación NO lo detecta: sin
       * fila escrita, la cuenta cierra igual mientras el envase está afuera.
       */
      throw new ErrorDeNegocio(
        'CLIENTE_REQUERIDO',
        422,
        'un botellón que sale sin vacío de vuelta queda a cargo de alguien. Registre al cliente antes de despacharlo: sin nombre no hay a quién reclamárselo',
      )
    }
  }

  const [venta] = await tx
    .insert(ventas)
    .values({
      clienteId: cliente?.id ?? null,
      // Dónde se entrega (RN-VEN-18). Va junto al cliente porque la base los
      // exige juntos: `ventas_con_cliente_exige_direccion`.
      direccionId: cliente ? (datos.direccionId ?? null) : null,
      // El tipo del cliente AL MOMENTO: un cliente pasa de residencial a
      // comercial y las ventas viejas no se reinterpretan (RN-VEN-12).
      tipoClienteAlMomento: cliente?.tipo ?? null,
      medioDePago: datos.medioDePago,
      canal: datos.canal ?? 'mostrador',
      total,
      codigoDescuentoId: codigo?.id ?? null,
      requiereFacturaElectronica: datos.requiereFacturaElectronica ?? false,
      registradoPor,
      /*
       * Sin fecha, `createdAt` lo pone la base con `defaultNow()` y la venta
       * lleva la hora real: es el caso del mostrador, y ahí la hora sirve.
       * Con fecha, el instante se ancla al mediodía de la planta.
       *
       * La corrección gana sobre las dos: hereda el instante EXACTO de la
       * venta que reemplaza, para que arreglar un tipeo no mueva plata de un
       * día —ni de un mes— a otro.
       */
      ...(reemplazo ? { createdAt: reemplazo.createdAt } : ocurrioEn && { createdAt: ocurrioEn }),
      /*
       * `primerRegistroEn` NO se toca acá cuando la venta nace del mostrador o
       * con `ocurrioEn`: lo pone la base con `defaultNow()`, y eso es justo lo
       * que se quiere. `ocurrioEn` ancla `createdAt` al mediodía de la planta y
       * borra el instante real; esta columna lo conserva, y es lo único que
       * desempata dos ventas cargadas con la misma fecha pasada.
       *
       * La corrección es la única que lo escribe, heredándolo, para no moverse
       * de lugar en la lista.
       */
      ...(reemplazo && {
        primerRegistroEn: reemplazo.primerRegistroEn,
        corrigeAId: reemplazo.corrigeAId,
      }),
      /*
       * Botellones despachados / devueltos en esta venta — RN-VEN-17. La
       * corrección los lee de la original para calcular su delta; la anulación
       * los lee para revertir con el tipo de movimiento opuesto.
       */
      botellonesEntregados: entregados,
      botellonesRecibidos: recibidos,
    })
    .returning()

  /*
   * ── Hasta cuatro filas, en la MISMA transacción que la venta ─────────────
   *
   * Que sea la misma transacción es todo el punto. Antes esto era un segundo
   * acto que el `pos` tenía que recordar en otra pantalla, y olvidarlo no
   * dejaba ningún rastro: sin fila escrita, la ley de conservación sigue
   * cerrando mientras el envase está en la casa del cliente y el sistema lo
   * cree en la bodega.
   *
   * `documentoId` apunta a la venta que lo originó, así que el movimiento se
   * puede explicar sin preguntarle a nadie.
   *
   * Entregados > 0 → dos filas `tipo='entrega'` (cliente +N / bodega −N).
   * Recibidos > 0 → dos filas `tipo='retorno'` (cliente −N / bodega +N).
   * Si los dos valen 0, no se escribe nada — la venta es de pacas y bolsas
   * y no toca el parque.
   */
  /*
   * ── La plata entra al libro, en la MISMA transacción — RN-GAS-21 ─────────
   *
   * El espejo de la compra con su egreso. Antes de esto, el billete quedaba en
   * el cajón y el libro no se enteraba: contar la caja daba un sobrante del
   * tamaño de las ventas del día, todos los días.
   *
   * A crédito no se escribe nada: esa plata no entró. Entra el día que el
   * cliente abona, y ese recaudo cuelga del cobro.
   */
  if (cuentaDelRecaudo) {
    await registrarRecaudo(
      tx,
      {
        cuentaId: cuentaDelRecaudo.id,
        monto: total,
        ocurridoEl: diaDeLaVenta(venta!.createdAt),
        concepto: cliente ? `Venta a ${cliente.nombre}` : 'Venta de mostrador',
        origen: { ventaId: venta!.id },
      },
      registradoPor,
      contexto,
    )
  }

  if (entregados > 0) {
    await tx.insert(movimientosBotellon).values([
      { cantidad: -entregados, tipo: 'entrega', documentoId: venta!.id, registradoPor },
      {
        cantidad: entregados,
        tipo: 'entrega',
        clienteId: cliente!.id,
        documentoId: venta!.id,
        registradoPor,
      },
    ])
  }
  if (recibidos > 0) {
    await tx.insert(movimientosBotellon).values([
      { cantidad: -recibidos, tipo: 'retorno', clienteId: cliente!.id, documentoId: venta!.id, registradoPor },
      { cantidad: recibidos, tipo: 'retorno', documentoId: venta!.id, registradoPor },
    ])
  }

  const lineas: LineaRegistrada[] = []

  for (const { item, producto, precio, asignaciones } of planificadas) {
    /*
     * ── Una línea POR LOTE, no por producto ────────────────────────────────
     *
     * Una venta de 30 puede repartirse entre dos lotes. Cada línea guarda de
     * cuál salió, y eso es lo que hace exacta la anulación: devolver al mismo
     * lote, que tiene su propio vencimiento. Devolver a un lote genérico
     * convertiría producto que vencía el martes en producto que vence el mes
     * que viene.
     */
    for (const asignacion of asignaciones) {
      const salida = await descontar(
        {
          loteId: asignacion.loteId,
          cantidad: asignacion.cantidad,
          tipo: 'venta',
          documentoId: venta!.id,
          registradoPor,
        },
        tx,
      )

      if (!salida.ok) {
        /*
         * No debería poder pasar: `asignarFifo` bloqueó estas filas con
         * `FOR UPDATE` y nadie más las puede tocar hasta que esta transacción
         * termine. Si igual pasara, es una falla del bloqueo y no un caso de
         * negocio — lanzar es lo correcto, porque seguir escribiría una venta
         * que el stock no respalda.
         */
        throw new ErrorDeNegocio(
          'STOCK_INSUFICIENTE',
          422,
          `el lote ${asignacion.codigo} se vació mientras se registraba la venta: quedan ${salida.disponible}`,
        )
      }

      await tx.insert(lineasDeVenta).values({
        ventaId: venta!.id,
        productoId: producto.id,
        loteId: asignacion.loteId,
        cantidad: asignacion.cantidad,
        precioListaAplicado: precio.precioLista,
        descuentoMonto: precio.descuentoMonto,
        precioMinimoAplicado: precio.precioMinimo,
        precioFinal: precio.precioFinal,
        /*
         * Va en CADA línea del ítem, no en la primera. FIFO parte un pedido de
         * 120 en dos lotes y escribe dos filas: si la bandera fuera solo de la
         * primera, la segunda pasaría por una venta a precio de catálogo.
         */
        precioManual: item.precioManual !== undefined,
      })

      lineas.push({
        loteCodigo: asignacion.codigo,
        productoCodigo: producto.codigo,
        cantidad: asignacion.cantidad,
        precioFinal: precio.precioFinal,
        aplicadoParcialmente: precio.aplicadoParcialmente,
      })
    }
  }

  if (codigo) {
    await tx
      .update(codigosDeDescuento)
      .set({ usosRealizados: sql`${codigosDeDescuento.usosRealizados} + 1` })
      .where(eq(codigosDeDescuento.id, codigo.id))
  }

  /*
   * ── La base sale DENTRO de la misma transacción ─────────────────────────
   *
   * Si el préstamo falla —figura en otra dirección, el cliente no está
   * verificado— la venta entera se cae. Y está bien: quien atiende todavía no
   * cobró, corrige el número y vuelve a intentar.
   *
   * Al revés quedaría lo peor de los dos mundos: una venta registrada y una
   * base saliendo por la puerta sin ninguna fila que la reclame.
   */
  let basePrestada: { idSticker: string } | undefined

  if (datos.base) {
    const base = await basePorSticker(datos.base.sticker, tx)
    /*
     * La venta viaja como documento del préstamo. Sin eso, la base queda con
     * una fila que dice a qué dirección fue y nada que diga de dónde salió — y
     * la corrección (RN-VEN-16) no puede saber que esta venta prestó un activo
     * antes de dejar cambiarle el cliente.
     */
    const prestada = await prestarBaseEn(
      tx,
      base.id,
      datos.base.direccionId,
      registradoPor,
      venta!.id,
    )
    basePrestada = { idSticker: prestada.idSticker }
  }

  const [confirmada] = await tx.select().from(ventas).where(eq(ventas.id, venta!.id))

  return {
    venta: confirmada!,
    lineas,
    preciosManuales,
    descuentoAplicadoParcialmente: huboRecorte,
    ...(basePrestada && { basePrestada }),
  }
}

type Tx = Transaccion

async function clienteActivo(tx: Tx, id: string): Promise<Cliente> {
  const [cliente] = await tx.select().from(clientes).where(eq(clientes.id, id))

  if (!cliente) throw new ErrorDeNegocio('CLIENTE_NO_ENCONTRADO', 404, 'ese cliente no existe')
  if (!cliente.activo) {
    throw new ErrorDeNegocio(
      'CLIENTE_INACTIVO',
      422,
      `${cliente.nombre} está desactivado y no aparece en operaciones nuevas. Reactívelo desde su ficha si volvió a comprar`,
    )
  }
  return cliente
}

async function productoVendible(tx: Tx, id: string) {
  const [producto] = await tx.select().from(productos).where(eq(productos.id, id))

  if (!producto) throw new ErrorDeNegocio('PRODUCTO_NO_ENCONTRADO', 404, 'ese producto no existe')
  if (!producto.activo) {
    /*
     * Un producto desactivado no se vende. El seed deja las pacas apagadas
     * hasta que alguien les cargue el precio real: vender una a $0 sería
     * exactamente lo que esa decisión evita.
     */
    throw new ErrorDeNegocio(
      'PRODUCTO_INACTIVO',
      422,
      `${producto.nombre} está desactivado: no se puede vender hasta que un admin lo reactive`,
    )
  }
  return producto
}

/**
 * El código, si está vigente hoy y le quedan usos.
 *
 * Un código vencido o agotado **lanza** en vez de ignorarse en silencio: quien
 * lo dictó espera un descuento, y cobrarle el precio de lista sin decir nada es
 * la forma de que se entere recién al ver el total.
 */
async function codigoVigente(tx: Tx, codigo: string, hoy: string): Promise<CodigoDeDescuento> {
  const [encontrado] = await tx
    .select()
    .from(codigosDeDescuento)
    .where(
      and(
        eq(codigosDeDescuento.codigo, codigo.trim().toUpperCase()),
        eq(codigosDeDescuento.activo, true),
        lte(codigosDeDescuento.vigenciaDesde, hoy),
        gte(codigosDeDescuento.vigenciaHasta, hoy),
      ),
    )

  if (!encontrado) {
    throw new ErrorDeNegocio(
      'CODIGO_NO_VIGENTE',
      422,
      `el código ${codigo} no existe, ya venció o está desactivado`,
    )
  }

  if (encontrado.usosMaximos !== null && encontrado.usosRealizados >= encontrado.usosMaximos) {
    throw new ErrorDeNegocio(
      'CODIGO_AGOTADO',
      422,
      `el código ${codigo} llegó a sus ${encontrado.usosMaximos} usos`,
    )
  }

  return encontrado
}

/** Cuántos días hacia atrás se puede fechar una venta — RN-VEN-14. */
export const DIAS_MAXIMOS_HACIA_ATRAS = 90

/**
 * Convierte el día del hecho en el instante que se guarda, o falla diciendo por qué.
 *
 * ── Por qué el MEDIODÍA ─────────────────────────────────────────────────────
 *
 * Un día sin hora tiene que volverse un instante. La medianoche lo deja a un
 * minuto del borde: cualquier lectura en otra zona lo corre al día anterior, que
 * es exactamente la clase de error que `dia.ts` existe para evitar. Al mediodía
 * sobran doce horas para cada lado.
 *
 * Y no se pide la hora: nadie recuerda si vendió a las 14:20 o a las 15:40 de
 * hace tres días. Un campo más que se llena con un dato inventado es peor que
 * no tenerlo.
 *
 * ── Las dos guardas ─────────────────────────────────────────────────────────
 *
 * El futuro no se acepta porque una venta que todavía no pasó no es una venta,
 * y con el stock descontado sería producto que sale de la bodega por algo que
 * no ocurrió.
 *
 * El tope hacia atrás ataja el dedazo —un año mal tecleado manda la venta a un
 * ejercicio cerrado— y es una constante y no un parámetro a propósito: una
 * perilla que nadie va a mover es una perilla que puede quedar mal puesta.
 *
 * ── Visibilidad pública ────────────────────────────────────────────────────
 *
 * `@public` para `correccion.ts` (RN-VEN-16 fecha corregible): la corrección
 * necesita validar el override de `ocurrioEn` **antes** de abrir la transacción,
 * para que un 422 corto-circuite sin tocar la fila vieja. Era el único caller
 * interno y se mantiene único caller: widening no rompe nada y mantiene a
 * `correccion.ts` libre de duplicar la matemática de la fecha.
 */
export function exigirFechaRegistrable(ocurrioEn: string | undefined): Date | null {
  if (!ocurrioEn) return null

  const hoy = hoyEnLaPlanta()

  if (ocurrioEn > hoy) {
    throw new ErrorDeNegocio(
      'VENTA_EN_EL_FUTURO',
      422,
      `esa venta todavía no ocurrió: ${ocurrioEn} es posterior a hoy (${hoy})`,
    )
  }

  const diasAtras = Math.round(
    (Date.parse(`${hoy}T12:00:00-05:00`) - Date.parse(`${ocurrioEn}T12:00:00-05:00`)) / 86_400_000,
  )

  if (diasAtras > DIAS_MAXIMOS_HACIA_ATRAS) {
    throw new ErrorDeNegocio(
      'VENTA_DEMASIADO_VIEJA',
      422,
      `no se pueden registrar ventas de más de ${DIAS_MAXIMOS_HACIA_ATRAS} días atrás: ${ocurrioEn} quedó a ${diasAtras} días. Si la fecha es correcta, hace falta un ajuste contable, no una venta`,
    )
  }

  return new Date(`${ocurrioEn}T12:00:00-05:00`)
}

/**
 * A qué cuenta entra la plata de esta venta — RN-GAS-21.
 *
 * Devuelve `null` cuando no entra ninguna: a crédito, la plata llega el día
 * que el cliente abona.
 *
 * El efectivo no se pregunta porque no hay nada que elegir: cae en el cajón.
 * Pedirlo igual sería un desplegable de una sola opción que el `pos` tiene que
 * atravesar cien veces al día.
 */
async function cuentaQueRecibe(
  datos: DatosDeVenta,
  tx: Transaccion,
): Promise<CuentaDeDinero | null> {
  if (datos.medioDePago === 'credito') {
    if (datos.cuentaId) {
      throw new ErrorDeNegocio(
        'CUENTA_SIN_PAGO',
        422,
        'una venta a crédito no mueve plata todavía, así que no entra a ninguna cuenta. La cuenta se elige el día que el cliente abona',
      )
    }

    return null
  }

  if (datos.medioDePago === 'efectivo') {
    if (datos.cuentaId) {
      throw new ErrorDeNegocio(
        'CUENTA_SIN_PAGO',
        422,
        'el efectivo entra siempre a la caja menor, que es el cajón: no se elige cuenta',
      )
    }

    return cajaMenorActiva(tx)
  }

  if (!datos.cuentaId) {
    throw new ErrorDeNegocio(
      'CUENTA_REQUERIDA',
      422,
      'una transferencia entra a alguna cuenta, y cuál es lo que después permite cotejar contra el extracto del banco',
    )
  }

  /* `bloquearCuenta` valida que exista y esté activa, y la deja tomada hasta el commit. */
  return bloquearCuenta(datos.cuentaId, tx)
}

/** El día de la planta en que ocurrió la venta, que es por el que se lee el libro. */
export function diaDeLaVenta(createdAt: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONA_DE_LA_PLANTA }).format(createdAt)
}
