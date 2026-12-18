import { and, desc, eq, gte, lte, sql } from 'drizzle-orm'
import { type Ejecutor, db, enTransaccion } from '@/db/client'
import {
  type MovimientoDeDinero,
  conteosDeCaja,
  comprobantes,
  cuentasDeDinero,
  movimientosDeDinero,
  proveedores,
} from '@/db/schema'
import { hoyEnLaPlanta } from '@/lib/dia'
import { ErrorDeNegocio } from '@/lib/errors'
import { LARGO_MINIMO_MOTIVO, motivoEsSuficiente } from '@/lib/motivos'
import { type ContextoDeAuditoria, emit } from '@/modules/authz/audit'
import { aCentavos, aMonto } from '@/modules/ventas/precio'
import { bloquearCuenta, saldoDe } from './cuentas'

/**
 * El libro de dinero — M17.
 *
 * ── Todo peso pasa por acá ──────────────────────────────────────────────────
 *
 * Un gasto, un ingreso y un saldo inicial son la MISMA escritura con distinto
 * tipo: una fila en el libro contra una cuenta. Por eso no hay tres servicios
 * ni tres tablas — hay un `registrar()` privado y tres puertas que le dicen qué
 * tipo es, con la validación que cada una necesita.
 *
 * Lo que las separa no es cómo se escriben, es qué se les exige: un egreso no
 * puede dejar la cuenta en negativo, un saldo inicial solo se carga una vez, y
 * solo el egreso lleva proveedor y factura.
 */

/**
 * Los tipos que estas tres puertas escriben. Los traslados tienen su propio
 * servicio (`traslados.ts`) porque son dos filas, no una.
 */
type TipoEscribible = 'egreso' | 'ingreso' | 'saldo_inicial'

/** Los tipos por los que se puede filtrar el libro. */
export type TipoDelLibro =
  | TipoEscribible
  | 'traslado_salida'
  | 'traslado_entrada'
  | 'sobrante_de_conteo'
  | 'faltante_de_conteo'

export interface DatosDeEgreso {
  cuentaId: string
  tipoDeEgreso:
    | 'energia'
    | 'acueducto'
    | 'gas'
    | 'internet'
    | 'arriendo'
    | 'nomina'
    | 'software'
    | 'servicio'
    | 'repuesto'
    | 'mantenimiento'
    | 'litografia'
    | 'impuesto'
    | 'equipo'
    | 'mueble'
    | 'transporte'
    | 'comision_bancaria'
    | 'otro'
  monto: string
  /** Cuándo OCURRIÓ. No puede ser futuro: un gasto futuro no ocurrió. */
  ocurridoEl: string
  concepto: string
  /** A quién se le pagó, si ya está registrado como proveedor. */
  proveedorId?: string
  /** A quién se le pagó cuando no es un proveedor del sistema. */
  beneficiario?: string
  numeroDeFactura?: string
  /**
   * Registrar aunque el número de factura ya esté en otro egreso sin anular —
   * RN-GAS-20. Sin esto, la repetida vuelve con 409 y sus coincidencias.
   */
  confirmarFacturaRepetida?: boolean
}

/** Un egreso sin anular que ya usa el mismo número de factura. */
export interface CoincidenciaDeFactura {
  id: string
  /** Para recortar por alcance en la ruta (D1); no viaja en la respuesta. */
  cuentaId: string
  ocurridoEl: string
  monto: string
  cuenta: string
  tipoDeEgreso: string | null
}

/**
 * La factura ya se registró en otro egreso — avisar, no bloquear (A3).
 *
 * Lleva las coincidencias completas; la ruta las recorta a lo que el usuario
 * puede ver antes de responder, porque el servicio no sabe quién pregunta.
 */
export class FacturaRepetida extends ErrorDeNegocio {
  constructor(readonly coincidencias: CoincidenciaDeFactura[]) {
    super(
      'FACTURA_REPETIDA',
      409,
      'ese número de factura ya está registrado en otro gasto sin anular: revise que no se esté pagando dos veces. Si es un pago distinto de la misma factura, confírmelo y se registra',
    )
  }
}

/**
 * El número de factura como se compara: sin espacios y en mayúsculas, para que
 * « fe 12 » y «FE12» sean la misma. Lo guardado no se toca — se compara así.
 */
export function normalizarFactura(numero: string): string {
  return numero.replace(/\s+/g, '').toUpperCase()
}

/**
 * La misma expresión que el índice `movimientos_dinero_por_factura_idx` (0034).
 * `'\\s'` con la barra doble: el template de `sql` usa el texto ya procesado,
 * y con una sola barra a Postgres le llegaría `'s'` — que borra las eses.
 */
const facturaNormalizadaSql = sql`upper(regexp_replace(${movimientosDeDinero.numeroDeFactura}, '\\s', '', 'g'))`

export interface DatosDeIngreso {
  cuentaId: string
  tipoDeIngreso:
    | 'aporte_socio'
    | 'prestamo'
    | 'recaudo_de_ventas'
    | 'devolucion_de_proveedor'
    | 'otro'
  monto: string
  ocurridoEl: string
  concepto: string
}

export interface DatosDeSaldoInicial {
  cuentaId: string
  monto: string
  /** El día en que se contó la plata. */
  ocurridoEl: string
  concepto: string
}

/**
 * Un gasto — la razón de ser del módulo.
 *
 * ── Por qué no puede dejar la cuenta en negativo ────────────────────────────
 *
 * Una caja con saldo negativo no existe: no se puede sacar de un cajón plata que
 * no está. Si el sistema lo permite, el número deja de ser conciliable contra lo
 * que hay físicamente, y entonces el módulo no sirve para lo único que tiene que
 * servir. Cuando de verdad «quedó en negativo», lo que falta es un ingreso sin
 * registrar — y el error lo dice así, para que se registre eso en vez de tapar
 * el hueco.
 */
export async function registrarEgreso(
  datos: DatosDeEgreso,
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<MovimientoDeDinero> {
  const centavos = montoValido(datos.monto)
  fechaNoFutura(datos.ocurridoEl)

  return enTransaccion(ejecutor, async (tx) => {
    const cuenta = await bloquearCuenta(datos.cuentaId, tx)

    if (datos.proveedorId) {
      const [proveedor] = await tx
        .select()
        .from(proveedores)
        .where(eq(proveedores.id, datos.proveedorId))

      if (!proveedor) {
        throw new ErrorDeNegocio('PROVEEDOR_NO_ENCONTRADO', 404, 'ese proveedor no existe')
      }

      if (!proveedor.activo) {
        throw new ErrorDeNegocio(
          'PROVEEDOR_INACTIVO',
          422,
          `${proveedor.nombre} está desactivado. Si se le volvió a pagar, actívelo primero`,
        )
      }
    }

    /*
     * El saldo se vuelve a sumar ACÁ, con la cuenta ya bloqueada. Leerlo antes
     * del `FOR UPDATE` dejaría la ventana clásica: dos egresos comprueban contra
     * el mismo saldo y los dos pasan.
     */
    const saldo = await saldoDe(datos.cuentaId, tx)

    if (saldo - centavos < 0) {
      throw new ErrorDeNegocio(
        'SALDO_INSUFICIENTE',
        422,
        `${cuenta.nombre} tiene ${aMonto(saldo)} y el gasto es de ${aMonto(centavos)}. Una caja no queda en negativo: si la plata salió de ahí, falta registrar de dónde entró`,
      )
    }

    const coincidencias = await facturaYaRegistrada(tx, datos.numeroDeFactura)

    if (coincidencias.length > 0 && datos.confirmarFacturaRepetida !== true) {
      throw new FacturaRepetida(coincidencias)
    }

    const movimiento = await escribir(
      tx,
      {
        cuentaId: datos.cuentaId,
        tipo: 'egreso',
        monto: aMonto(centavos),
        ocurridoEl: datos.ocurridoEl,
        concepto: datos.concepto.trim(),
        tipoDeEgreso: datos.tipoDeEgreso,
        proveedorId: datos.proveedorId ?? null,
        beneficiario: datos.beneficiario?.trim() || null,
        numeroDeFactura: datos.numeroDeFactura?.trim() || null,
      },
      registradoPor,
    )

    await auditar(tx, contexto, 'gastos:crear', movimiento, {
      operacion: 'egreso',
      tipoDeEgreso: movimiento.tipoDeEgreso,
      cuenta: cuenta.nombre,
      /* El saldo que queda va en la fila: es lo que se concilia después. */
      saldoResultante: aMonto(saldo - centavos),
      /*
       * Solo cuando hubo de verdad una repetida: la marca dice que alguien vio el
       * aviso y registró igual, y contra qué egresos — RN-GAS-20.
       */
      ...(coincidencias.length > 0
        ? {
            numeroDeFactura: movimiento.numeroDeFactura,
            facturaRepetidaConfirmada: true,
            coincidencias: coincidencias.map((c) => c.id),
          }
        : {}),
    })

    return movimiento
  })
}

/**
 * Los egresos sin anular que ya usan este número de factura — RN-GAS-20.
 *
 * Corre con la transacción del egreso y bajo un candado por número: dos
 * egresos con la misma factura en cuentas distintas no comparten el candado de
 * la cuenta, y sin esto los dos pasarían la consulta sin verse.
 */
async function facturaYaRegistrada(
  tx: Ejecutor,
  numeroDeFactura: string | undefined,
): Promise<CoincidenciaDeFactura[]> {
  const normalizada = numeroDeFactura ? normalizarFactura(numeroDeFactura) : ''
  if (normalizada.length === 0) return []

  /* La forma de dos claves vive en otro espacio que el candado de una sola de
   * `retornables/botellones.ts`: no se pueden pisar. 17 = M17. */
  await tx.execute(sql`SELECT pg_advisory_xact_lock(17, hashtext(${normalizada}))`)

  const filas = await tx
    .select({
      id: movimientosDeDinero.id,
      cuentaId: movimientosDeDinero.cuentaId,
      ocurridoEl: movimientosDeDinero.ocurridoEl,
      monto: movimientosDeDinero.monto,
      cuenta: cuentasDeDinero.nombre,
      tipoDeEgreso: movimientosDeDinero.tipoDeEgreso,
    })
    .from(movimientosDeDinero)
    .innerJoin(cuentasDeDinero, eq(cuentasDeDinero.id, movimientosDeDinero.cuentaId))
    .where(
      and(
        eq(movimientosDeDinero.tipo, 'egreso'),
        eq(movimientosDeDinero.anulado, false),
        sql`${movimientosDeDinero.numeroDeFactura} IS NOT NULL`,
        sql`${facturaNormalizadaSql} = ${normalizada}`,
      ),
    )
    .orderBy(desc(movimientosDeDinero.ocurridoEl), desc(movimientosDeDinero.createdAt))

  return filas
}

/** Plata que entra y no es una venta del día registrada en M6. */
export async function registrarIngreso(
  datos: DatosDeIngreso,
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<MovimientoDeDinero> {
  /*
   * ── El recaudo de ventas no se carga a mano — RN-GAS-21 ──────────────────
   *
   * El tipo quedó de cuando el recaudo era un acto posterior que alguien
   * registraba acá (RN-GAS-10, ⛔ reemplazada el 15-dic-2026). La puerta siguió
   * abierta después de reemplazarla, y por ahí la misma plata se cuenta dos
   * veces: la venta ya escribió su `recaudo_de_ventas` en su propia
   * transacción, y una segunda fila a mano suma de nuevo al saldo de la cuenta
   * y a «de ventas del día» del cierre, que filtra justamente por este tipo.
   *
   * ── Por qué el tipo sigue existiendo ─────────────────────────────────────
   *
   * No se saca del enum ni del esquema: lo escribe `registrarRecaudo`, y las
   * filas cargadas cuando RN-GAS-10 mandaba lo siguen usando y se tienen que
   * poder leer en el libro con su nombre. Lo que se cierra es poder ELEGIRLO.
   *
   * Y se rechaza acá y no en el esquema a propósito: zod devolvería «valor
   * inválido» sin decir por qué, que es exactamente lo que alguien necesita
   * saber cuando lo que está haciendo parece razonable.
   */
  if (datos.tipoDeIngreso === 'recaudo_de_ventas') {
    throw new ErrorDeNegocio(
      'RECAUDO_NO_SE_CARGA_A_MANO',
      422,
      'la plata de las ventas entra al libro sola, en la misma transacción que la venta o el cobro. Cargarla acá la contaría dos veces: una en el saldo de la cuenta y otra en «de ventas del día» del cierre de caja. Si lo que entró no es una venta registrada, elegí el origen que corresponda',
    )
  }

  const centavos = montoValido(datos.monto)
  fechaNoFutura(datos.ocurridoEl)

  return enTransaccion(ejecutor, async (tx) => {
    const cuenta = await bloquearCuenta(datos.cuentaId, tx)

    const movimiento = await escribir(
      tx,
      {
        cuentaId: datos.cuentaId,
        tipo: 'ingreso',
        monto: aMonto(centavos),
        ocurridoEl: datos.ocurridoEl,
        concepto: datos.concepto.trim(),
        tipoDeIngreso: datos.tipoDeIngreso,
      },
      registradoPor,
    )

    /*
     * `gastos:registrar` y no `gastos:crear`: desde el tramo 2 son permisos
     * distintos (D1), y la fila dice el permiso que se ejerció.
     */
    await auditar(tx, contexto, 'gastos:registrar', movimiento, {
      operacion: 'ingreso',
      tipoDeIngreso: movimiento.tipoDeIngreso,
      cuenta: cuenta.nombre,
      saldoResultante: aMonto((await saldoDe(datos.cuentaId, tx)) ),
    })

    return movimiento
  })
}

/**
 * La plata que ya había cuando la cuenta entró al sistema.
 *
 * ── Una sola vez por cuenta ─────────────────────────────────────────────────
 *
 * Cargarlo dos veces es la plata del negocio contada dos veces, y el
 * consolidado queda inflado sin una sola fila falsa que lo delate: las dos son
 * legítimas por separado. Lo impide un índice único parcial, y acá se explica
 * por qué en vez de dejar que llegue el error del índice.
 *
 * Si se cargó mal, se anula y se vuelve a cargar — el índice excluye los
 * anulados justamente para eso.
 */
export async function registrarSaldoInicial(
  datos: DatosDeSaldoInicial,
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<MovimientoDeDinero> {
  const centavos = montoValido(datos.monto)
  fechaNoFutura(datos.ocurridoEl)

  return enTransaccion(ejecutor, async (tx) => {
    const cuenta = await bloquearCuenta(datos.cuentaId, tx)

    const [yaHay] = await tx
      .select({ id: movimientosDeDinero.id })
      .from(movimientosDeDinero)
      .where(
        and(
          eq(movimientosDeDinero.cuentaId, datos.cuentaId),
          eq(movimientosDeDinero.tipo, 'saldo_inicial'),
          eq(movimientosDeDinero.anulado, false),
        ),
      )

    if (yaHay) {
      throw new ErrorDeNegocio(
        'SALDO_INICIAL_YA_CARGADO',
        422,
        `${cuenta.nombre} ya tiene su saldo inicial cargado. Cargarlo de nuevo contaría la misma plata dos veces: si el primero estaba mal, anúlelo y vuelva a cargarlo`,
      )
    }

    const movimiento = await escribir(
      tx,
      {
        cuentaId: datos.cuentaId,
        tipo: 'saldo_inicial',
        monto: aMonto(centavos),
        ocurridoEl: datos.ocurridoEl,
        concepto: datos.concepto.trim(),
      },
      registradoPor,
    )

    await auditar(tx, contexto, 'gastos:registrar', movimiento, {
      operacion: 'saldo_inicial',
      cuenta: cuenta.nombre,
      saldoResultante: aMonto(await saldoDe(datos.cuentaId, tx)),
    })

    return movimiento
  })
}

/**
 * Anular un movimiento — no se edita, se anula con motivo.
 *
 * ── Anular también puede descuadrar, y en la otra dirección ─────────────────
 *
 * El caso obvio es el gasto mal cargado: se anula y la plata vuelve al saldo.
 * El que se olvida es el inverso: anular un INGRESO de $500.000 del que ya se
 * gastaron $400.000 dejaría la cuenta en −$400.000. La plata se gastó de verdad;
 * lo que está mal es creer que ese ingreso no existió.
 *
 * Por eso la anulación comprueba el saldo resultante igual que un egreso. Es la
 * misma regla —ninguna cuenta queda en negativo— aplicada al revés.
 */
export async function anularMovimiento(
  movimientoId: string,
  motivo: string,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<MovimientoDeDinero> {
  if (!motivoEsSuficiente(motivo)) {
    throw new ErrorDeNegocio(
      'MOTIVO_INSUFICIENTE',
      422,
      `anular un movimiento de plata necesita un motivo de al menos ${LARGO_MINIMO_MOTIVO} caracteres: es lo que va a explicar el descuadre dentro de tres meses`,
    )
  }

  return enTransaccion(ejecutor, async (tx) => {
    const [movimiento] = await tx
      .select()
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.id, movimientoId))

    if (!movimiento) {
      throw new ErrorDeNegocio('MOVIMIENTO_NO_ENCONTRADO', 404, 'ese movimiento no existe')
    }

    if (movimiento.anulado) {
      throw new ErrorDeNegocio(
        'MOVIMIENTO_YA_ANULADO',
        422,
        'ese movimiento ya está anulado: ya está fuera del saldo',
      )
    }

    if (movimiento.tipo === 'traslado_salida' || movimiento.tipo === 'traslado_entrada') {
      /*
       * Anular una sola pata rompería la única cosa que hace correcto un
       * traslado: que las dos sumen cero. Se anula entero, por su propia ruta
       * (`anularTraslado`), que revierte las dos en una transacción.
       *
       * 409 y no 422: el pedido está bien formado y el motivo alcanza; lo que
       * choca es el ESTADO de la fila, que pertenece a otra cosa.
       */
      throw new ErrorDeNegocio(
        'TRASLADO_NO_SE_ANULA_A_MEDIAS',
        409,
        `ese movimiento es una pata de un traslado, y un traslado se anula completo, por las dos cuentas a la vez: anular una sola pata haría aparecer o desaparecer plata. Anule el traslado entero en POST /gastos/traslados/${movimiento.trasladoId}/anulacion`,
      )
    }

    if (movimiento.tipo === 'sobrante_de_conteo' || movimiento.tipo === 'faltante_de_conteo') {
      /*
       * El ajuste es la mitad de un hecho: el conteo de caja aprobado dice que el libro
       * pasa a coincidir con lo contado. Anularlo suelto dejaría el conteo de caja
       * «aprobado» con un libro que ya no lo refleja — la misma razón por la
       * que una pata de traslado no se anula sola.
       */
      const [conteo] = await tx
        .select({ id: conteosDeCaja.id })
        .from(conteosDeCaja)
        .where(eq(conteosDeCaja.movimientoId, movimiento.id))

      throw new ErrorDeNegocio(
        'AJUSTE_DE_CONTEO_NO_SE_ANULA',
        409,
        `ese movimiento es el ajuste del conteo de caja ${conteo?.id ?? '(desconocido)'}: el conteo de caja aprobado dice que el libro coincide con lo contado, y anular el ajuste suelto lo contradiría. Si la caja volvió a descuadrar, registre un conteo de caja nuevo`,
      )
    }

    /* La cuenta se bloquea aunque no se le escriba: el saldo se va a decidir. */
    const cuenta = await bloquearCuenta(movimiento.cuentaId, tx)
    const saldo = await saldoDe(movimiento.cuentaId, tx)
    const efecto = aCentavos(movimiento.efecto ?? '0')

    if (saldo - efecto < 0) {
      throw new ErrorDeNegocio(
        'ANULAR_DEJARIA_SALDO_NEGATIVO',
        422,
        `anular eso dejaría ${cuenta.nombre} en ${aMonto(saldo - efecto)}. La plata ya se movió: si este movimiento no debió existir, primero hay que corregir lo que se hizo con ella`,
      )
    }

    const [anulado] = await tx
      .update(movimientosDeDinero)
      .set({ anulado: true, motivoAnulacion: motivo.trim() })
      .where(eq(movimientosDeDinero.id, movimientoId))
      .returning()

    await auditar(tx, contexto, 'gastos:anular', anulado!, {
      operacion: 'anulacion',
      motivo: motivo.trim(),
      cuenta: cuenta.nombre,
      /* El efecto que se revierte, para que la fila se lea sin ir a buscar nada. */
      efectoRevertido: aMonto(efecto),
      saldoResultante: aMonto(saldo - efecto),
    })

    return anulado!
  })
}

/**
 * El pago de una compra a proveedor — RN-GAS-11.
 *
 * ── Se llama DESDE la transacción de la compra, no desde una ruta ───────────
 *
 * No tiene ruta propia a propósito. La plata de una compra sale en el mismo
 * acto en que entra la mercadería, igual que el inventario: separarlos dejaría
 * que alguien registre la compra y se olvide del pago, y entonces la caja del
 * sistema diría más plata de la que hay. Es el mismo argumento por el que
 * `registrarCompra` escribe el documento y el movimiento de inventario juntos.
 *
 * Por eso recibe la transacción abierta y NO abre la suya: si la compra falla
 * después, el pago se va con ella.
 *
 * ── Qué valida, y qué no ────────────────────────────────────────────────────
 *
 * Valida lo mismo que un egreso: cuenta activa y saldo suficiente. Que la
 * compra exista y cuánto vale lo sabe quien la está escribiendo, y volver a
 * consultarlo acá sería leer dos veces el mismo dato adentro de la misma
 * transacción.
 *
 * Que una compra no se pague dos veces lo garantiza el índice único de la base,
 * no un chequeo acá: el caso que importa es el reintento del formulario, y ahí
 * dos peticiones corren en paralelo.
 */
export async function registrarPagoDeCompra(
  tx: Ejecutor,
  datos: {
    compraId: string
    cuentaId: string
    /** El total congelado de la compra — RN-PRO-04. */
    monto: string
    ocurridoEl: string
    /** Quién cobró, para que la fila del libro se lea sola. */
    proveedor: string
  },
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
): Promise<MovimientoDeDinero> {
  const centavos = montoValido(datos.monto)
  const cuenta = await bloquearCuenta(datos.cuentaId, tx)
  const saldo = await saldoDe(datos.cuentaId, tx)

  if (saldo - centavos < 0) {
    throw new ErrorDeNegocio(
      'SALDO_INSUFICIENTE',
      422,
      `${cuenta.nombre} tiene ${aMonto(saldo)} y la compra es de ${aMonto(centavos)}. Una caja no queda en negativo: si la plata salió de ahí, falta registrar de dónde entró`,
    )
  }

  const [movimiento] = await tx
    .insert(movimientosDeDinero)
    .values({
      cuentaId: datos.cuentaId,
      tipo: 'egreso',
      monto: aMonto(centavos),
      ocurridoEl: datos.ocurridoEl,
      concepto: `Compra a ${datos.proveedor}`,
      compraRelacionada: datos.compraId,
      registradoPor,
    })
    .returning()

  await auditar(tx, contexto, 'gastos:crear', movimiento!, {
    operacion: 'pago_de_compra',
    compraRelacionada: datos.compraId,
    cuenta: cuenta.nombre,
    saldoResultante: aMonto(saldo - centavos),
  })

  return movimiento!
}

/**
 * El recaudo de una venta o de un cobro — RN-GAS-21.
 *
 * ── Se llama DESDE la transacción de la venta, no desde una ruta ────────────
 *
 * El espejo exacto de `registrarPagoDeCompra`, y por el mismo motivo: la plata
 * entra en el mismo acto en que se vende. Separarlos dejaría que alguien
 * registre la venta y se olvide del recaudo, y entonces la caja del sistema
 * diría MENOS plata de la que hay — que es el descuadre que este módulo existe
 * para evitar, solo que en el otro sentido.
 *
 * Por eso recibe la transacción abierta y NO abre la suya: si la venta falla
 * después, el recaudo se va con ella.
 *
 * ── Por qué no chequea saldo ────────────────────────────────────────────────
 *
 * Es plata que ENTRA. `RN-GAS-03` protege contra dejar una cuenta en negativo,
 * y sumar nunca lo hace. La guarda que sí corre es la de la cuenta: tiene que
 * existir y estar activa, porque un ingreso a una cuenta cerrada sería plata
 * declarada en un lugar que ya no se mira.
 *
 * ── Una venta a crédito no llega acá ────────────────────────────────────────
 *
 * Esa plata no entró. Entra el día que el cliente abona, y ese recaudo cuelga
 * del cobro. Es la distinción que permite decir «vendimos X, pero entró Y».
 */
export async function registrarRecaudo(
  tx: Ejecutor,
  datos: {
    cuentaId: string
    /** El total congelado de la venta, o el monto del cobro. */
    monto: string
    ocurridoEl: string
    /** Qué se lee en la lista: «Venta a Paula Caja», «Abono de Paula Caja». */
    concepto: string
    /** De dónde viene. Exactamente uno — lo exige un CHECK de la base. */
    origen: { ventaId: string } | { cobroId: string },
  },
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
): Promise<MovimientoDeDinero> {
  const centavos = montoValido(datos.monto)
  const cuenta = await bloquearCuenta(datos.cuentaId, tx)

  const [movimiento] = await tx
    .insert(movimientosDeDinero)
    .values({
      cuentaId: datos.cuentaId,
      tipo: 'ingreso',
      tipoDeIngreso: 'recaudo_de_ventas',
      monto: aMonto(centavos),
      ocurridoEl: datos.ocurridoEl,
      concepto: datos.concepto.trim(),
      ...('ventaId' in datos.origen
        ? { ventaRelacionada: datos.origen.ventaId }
        : { cobroRelacionado: datos.origen.cobroId }),
      registradoPor,
    })
    .returning()

  await auditar(tx, contexto, 'gastos:registrar', movimiento!, {
    operacion: 'ventaId' in datos.origen ? 'recaudo_de_venta' : 'recaudo_de_cobro',
    ...datos.origen,
    cuenta: cuenta.nombre,
    saldoResultante: aMonto(await saldoDe(datos.cuentaId, tx)),
  })

  return movimiento!
}

/**
 * La plata que vuelve al cliente por una devolución — RN-GAS-22.
 *
 * Simétrico a `registrarRecaudo`: si la venta hizo entrar plata, la devolución
 * la hace salir, y en la MISMA transacción que la devolución. Separarlos
 * dejaría que alguien registre que el producto volvió y se olvide de la plata,
 * y entonces el libro diría que hay más de la que hay.
 *
 * ── La cuenta se elige, no se deduce ───────────────────────────────────────
 *
 * Casi siempre sale de la caja menor, que es donde está el efectivo del
 * mostrador. Pero puede no alcanzar —una devolución grande a primera hora— y
 * entonces sale de la caja mayor. Es la misma decisión que se toma al registrar
 * un gasto.
 *
 * Deducirla del recaudo original tampoco serviría para las ventas anteriores al
 * 15-dic-2026, que no tienen movimiento: no habría de dónde leerla.
 *
 * ── Y no puede dejar la cuenta en negativo ─────────────────────────────────
 *
 * RN-GAS-03 no tiene excepciones. Si la cuenta elegida no tiene con qué, el
 * reembolso se rechaza diciendo cuánto hay y cuánto falta: quien opera elige
 * otra cuenta o traslada plata primero. Permitir el negativo «porque el hecho
 * ya ocurrió» deja una cuenta que nadie puede explicar después.
 */
export async function registrarReembolso(
  tx: Ejecutor,
  datos: {
    cuentaId: string
    /** Lo que valía lo devuelto: cantidad por precio de la línea. */
    monto: string
    ocurridoEl: string
    /** Qué se lee en la lista: «Devolución a Paula Caja». */
    concepto: string
    devolucionId: string
  },
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
): Promise<MovimientoDeDinero> {
  const centavos = montoValido(datos.monto)
  const cuenta = await bloquearCuenta(datos.cuentaId, tx)
  const saldo = await saldoDe(datos.cuentaId, tx)

  if (saldo - centavos < 0) {
    throw new ErrorDeNegocio(
      'SALDO_INSUFICIENTE',
      422,
      `${cuenta.nombre} tiene ${aMonto(saldo)} y la devolución es de ${aMonto(centavos)}. Una caja no queda en negativo: elegí otra cuenta, o trasladá plata a esta antes de registrar la devolución`,
    )
  }

  const [movimiento] = await tx
    .insert(movimientosDeDinero)
    .values({
      cuentaId: datos.cuentaId,
      tipo: 'egreso',
      tipoDeEgreso: 'devolucion_a_cliente',
      monto: aMonto(centavos),
      ocurridoEl: datos.ocurridoEl,
      concepto: datos.concepto.trim(),
      devolucionRelacionada: datos.devolucionId,
      registradoPor,
    })
    .returning()

  await auditar(tx, contexto, 'gastos:registrar', movimiento!, {
    operacion: 'reembolso_de_devolucion',
    devolucionId: datos.devolucionId,
    cuenta: cuenta.nombre,
    saldoResultante: aMonto(await saldoDe(datos.cuentaId, tx)),
  })

  return movimiento!
}

/**
 * Anular el recaudo de una venta, desde la transacción que la anula.
 *
 * Una venta anulada no movió plata, así que su recaudo tampoco puede seguir
 * contando. Se anula en el mismo acto, por el mismo motivo que el producto
 * vuelve a los lotes.
 *
 * ── Puede dejar la cuenta en negativo, y por eso se chequea ─────────────────
 *
 * Quitar un ingreso BAJA el saldo. Si esa plata ya se gastó, devolverla dejaría
 * la cuenta en negativo — y `RN-GAS-03` no tiene excepciones. El rechazo dice
 * el camino: registrar el ingreso que falta, o anular primero el gasto.
 *
 * Devuelve `null` si la venta no tenía recaudo: las ventas anteriores a esta
 * migración no lo tienen, y una venta a crédito tampoco.
 */
export async function anularRecaudoDeVenta(
  tx: Ejecutor,
  ventaId: string,
  motivo: string,
  contexto: ContextoDeAuditoria,
): Promise<MovimientoDeDinero | null> {
  const [recaudo] = await tx
    .select()
    .from(movimientosDeDinero)
    .where(
      and(
        eq(movimientosDeDinero.ventaRelacionada, ventaId),
        eq(movimientosDeDinero.anulado, false),
      ),
    )

  if (!recaudo) return null

  const cuenta = await bloquearCuenta(recaudo.cuentaId, tx)
  const saldo = await saldoDe(recaudo.cuentaId, tx)
  const efecto = aCentavos(recaudo.efecto ?? '0.00')

  if (saldo - efecto < 0) {
    throw new ErrorDeNegocio(
      'ANULAR_DEJARIA_SALDO_NEGATIVO',
      422,
      `${cuenta.nombre} tiene ${aMonto(saldo)} y esta venta había aportado ${aMonto(efecto)}. Quitarla la dejaría en ${aMonto(saldo - efecto)}: esa plata ya se gastó. Registre el ingreso que falta, o anule primero el gasto que la usó`,
    )
  }

  const [anulado] = await tx
    .update(movimientosDeDinero)
    .set({ anulado: true, motivoAnulacion: motivo })
    .where(eq(movimientosDeDinero.id, recaudo.id))
    .returning()

  await auditar(tx, contexto, 'gastos:anular', anulado!, {
    operacion: 'anulacion_de_recaudo',
    ventaRelacionada: ventaId,
    cuenta: cuenta.nombre,
    efectoRevertido: aMonto(efecto),
    saldoResultante: aMonto(saldo - efecto),
  })

  return anulado!
}

export interface FiltrosDelLibro {
  cuentaId?: string
  desde?: string
  hasta?: string
  tipo?: TipoDelLibro
  /** Los anulados quedan fuera salvo que se los pida: no mueven plata. */
  incluirAnulados?: boolean
}

export interface FilaDelLibro {
  id: string
  cuentaId: string
  cuenta: string
  tipo: string
  monto: string
  efecto: string
  ocurridoEl: string
  concepto: string
  tipoDeEgreso: string | null
  tipoDeIngreso: string | null
  proveedor: string | null
  beneficiario: string | null
  /** El id de la compra que paga, si es el pago de una compra — RN-GAS-11. */
  compraRelacionada: string | null
  numeroDeFactura: string | null
  /** Agrupa las dos patas de un traslado. `null` si no es un traslado. */
  trasladoId: string | null
  /** La cuenta del otro lado del traslado. `null` si no es un traslado. */
  cuentaContraparteId: string | null
  /** Si tiene su comprobante adjunto — RN-GAS-18. Los bytes no viajan acá. */
  tieneComprobante: boolean
  anulado: boolean
  motivoAnulacion: string | null
  createdAt: Date
}

/**
 * El libro, filtrado.
 *
 * `leftJoin` sobre proveedores y no `innerJoin`: la mayoría de los gastos no
 * tienen proveedor registrado, y un `innerJoin` los dejaría afuera de la lista
 * sin que nada falle. El nombre viaja resuelto para que la pantalla no haga una
 * consulta por fila.
 */
export async function listarMovimientos(filtros: FiltrosDelLibro = {}): Promise<FilaDelLibro[]> {
  const condiciones = [
    filtros.cuentaId ? eq(movimientosDeDinero.cuentaId, filtros.cuentaId) : undefined,
    filtros.desde ? gte(movimientosDeDinero.ocurridoEl, filtros.desde) : undefined,
    filtros.hasta ? lte(movimientosDeDinero.ocurridoEl, filtros.hasta) : undefined,
    filtros.tipo ? eq(movimientosDeDinero.tipo, filtros.tipo) : undefined,
    filtros.incluirAnulados ? undefined : eq(movimientosDeDinero.anulado, false),
  ].filter((c) => c !== undefined)

  const filas = await db
    .select({
      m: movimientosDeDinero,
      cuenta: cuentasDeDinero.nombre,
      proveedor: proveedores.nombre,
      /* Solo el id: `contenido` pesa hasta 5 MB por fila. */
      comprobanteId: comprobantes.id,
    })
    .from(movimientosDeDinero)
    .innerJoin(cuentasDeDinero, eq(cuentasDeDinero.id, movimientosDeDinero.cuentaId))
    .leftJoin(proveedores, eq(proveedores.id, movimientosDeDinero.proveedorId))
    .leftJoin(comprobantes, eq(comprobantes.movimientoId, movimientosDeDinero.id))
    .where(condiciones.length > 0 ? and(...condiciones) : undefined)
    /*
     * Por fecha del hecho, y `created_at` desempata. Sin el segundo criterio,
     * dos movimientos del mismo día salen en el orden que el planner elija y la
     * lista cambia de una carga a la otra.
     */
    .orderBy(desc(movimientosDeDinero.ocurridoEl), desc(movimientosDeDinero.createdAt))

  return filas.map((f) => ({
    id: f.m.id,
    cuentaId: f.m.cuentaId,
    cuenta: f.cuenta,
    tipo: f.m.tipo,
    monto: f.m.monto,
    efecto: f.m.efecto ?? '0.00',
    ocurridoEl: f.m.ocurridoEl,
    concepto: f.m.concepto,
    tipoDeEgreso: f.m.tipoDeEgreso,
    tipoDeIngreso: f.m.tipoDeIngreso,
    proveedor: f.proveedor,
    beneficiario: f.m.beneficiario,
    compraRelacionada: f.m.compraRelacionada,
    numeroDeFactura: f.m.numeroDeFactura,
    trasladoId: f.m.trasladoId,
    cuentaContraparteId: f.m.cuentaContraparteId,
    tieneComprobante: f.comprobanteId !== null,
    anulado: f.m.anulado,
    motivoAnulacion: f.m.motivoAnulacion,
    createdAt: f.m.createdAt,
  }))
}

export interface GastoPorTipo {
  tipoDeEgreso: string
  total: string
  cuantos: number
}

/**
 * En qué se gastó la plata del período — la pregunta que el módulo vino a
 * contestar.
 *
 * Los anulados no entran: nunca movieron plata. Y solo los egresos, porque la
 * pregunta es «en qué se gastó», no «qué pasó» — para eso está el libro.
 *
 * `cuentaId` acota a una cuenta: es lo que deja al `pos` ver en qué se fue la
 * plata de SU caja sin ver la de las demás (D1).
 */
export async function gastosPorTipo(
  desde: string,
  hasta: string,
  cuentaId?: string,
): Promise<GastoPorTipo[]> {
  const filas = await db
    .select({
      tipoDeEgreso: movimientosDeDinero.tipoDeEgreso,
      /* `ABS` porque el efecto de un egreso es negativo y acá se lista cuánto
       * se gastó, no cuánto bajó el saldo. */
      total: sql<string>`ABS(SUM(${movimientosDeDinero.efecto}))::text`,
      cuantos: sql<string>`COUNT(*)::text`,
    })
    .from(movimientosDeDinero)
    .where(
      and(
        eq(movimientosDeDinero.tipo, 'egreso'),
        eq(movimientosDeDinero.anulado, false),
        gte(movimientosDeDinero.ocurridoEl, desde),
        lte(movimientosDeDinero.ocurridoEl, hasta),
        cuentaId ? eq(movimientosDeDinero.cuentaId, cuentaId) : undefined,
      ),
    )
    .groupBy(movimientosDeDinero.tipoDeEgreso)
    .orderBy(desc(sql`ABS(SUM(${movimientosDeDinero.efecto}))`), movimientosDeDinero.tipoDeEgreso)

  return filas.map((f) => ({
    tipoDeEgreso: f.tipoDeEgreso!,
    total: Number(f.total).toFixed(2),
    cuantos: Number(f.cuantos),
  }))
}

// ─────────────────────────────────────────────────────────────────────────────
// Lo que las tres puertas comparten — y los traslados (`traslados.ts`)
// ─────────────────────────────────────────────────────────────────────────────

export function montoValido(monto: string): number {
  const centavos = aCentavos(monto)

  if (centavos <= 0) {
    throw new ErrorDeNegocio(
      'MONTO_INVALIDO',
      422,
      'un movimiento de cero no mueve plata. El signo lo pone el tipo, así que el monto va en positivo',
    )
  }

  return centavos
}

/**
 * Un movimiento no puede haber ocurrido mañana.
 *
 * Se compara contra `hoyEnLaPlanta()` y no contra `CURRENT_DATE`: la base corre
 * en UTC en producción, así que después de las 19:00 de Colombia un `CHECK`
 * contra la fecha del servidor rechazaría un gasto de hoy por «futuro». Es el
 * mismo bug que `lib/dia.ts` documenta para los reportes.
 */
export function fechaNoFutura(ocurridoEl: string): void {
  const hoy = hoyEnLaPlanta()

  if (ocurridoEl > hoy) {
    throw new ErrorDeNegocio(
      'FECHA_FUTURA',
      422,
      `${ocurridoEl} todavía no pasó: hoy es ${hoy}. Un movimiento se registra cuando la plata se movió, no antes`,
    )
  }
}

async function escribir(
  tx: Ejecutor,
  valores: {
    cuentaId: string
    tipo: TipoEscribible
    monto: string
    ocurridoEl: string
    concepto: string
    tipoDeEgreso?: DatosDeEgreso['tipoDeEgreso']
    tipoDeIngreso?: DatosDeIngreso['tipoDeIngreso']
    proveedorId?: string | null
    beneficiario?: string | null
    numeroDeFactura?: string | null
  },
  registradoPor: string | null,
): Promise<MovimientoDeDinero> {
  const [movimiento] = await tx
    .insert(movimientosDeDinero)
    .values({ ...valores, registradoPor })
    .returning()

  return movimiento!
}

/**
 * La fila de la bitácora, dentro de la misma transacción — ADR-0007.
 *
 * Un movimiento de dinero es una acción sensible: es plata que entra o sale. El
 * `payload` lleva el saldo resultante porque es el número con el que se
 * reconstruye un descuadre; sin él, la bitácora dice que algo se movió pero no
 * contra qué saldo, que es justo lo que se quiere saber meses después.
 */
async function auditar(
  tx: Ejecutor,
  contexto: ContextoDeAuditoria,
  action: 'gastos:crear' | 'gastos:registrar' | 'gastos:anular',
  movimiento: MovimientoDeDinero,
  extra: Record<string, unknown>,
): Promise<void> {
  await emit(
    {
      ...contexto,
      action,
      resource: 'gastos',
      resourceId: movimiento.id,
      result: 'ok',
      payload: {
        resourceId: movimiento.id,
        cuentaId: movimiento.cuentaId,
        tipo: movimiento.tipo,
        monto: movimiento.monto,
        ocurridoEl: movimiento.ocurridoEl,
        concepto: movimiento.concepto,
        ...extra,
      },
    },
    tx,
  )
}
