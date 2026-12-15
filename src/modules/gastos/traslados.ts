import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { type Ejecutor, db, enTransaccion } from '@/db/client'
import { type CuentaDeDinero, type MovimientoDeDinero, movimientosDeDinero } from '@/db/schema'
import { ErrorDeNegocio } from '@/lib/errors'
import { LARGO_MINIMO_MOTIVO, motivoEsSuficiente } from '@/lib/motivos'
import { type ContextoDeAuditoria, emit } from '@/modules/authz/audit'
import { aCentavos, aMonto } from '@/modules/ventas/precio'
import { bloquearCuenta, saldoDe } from './cuentas'
import { fechaNoFutura, montoValido } from './libro'

/**
 * Traslados entre cuentas — M17, tramo 2 (S2, D2).
 *
 * ── Un traslado son dos filas, y ninguna existe sin la otra ─────────────────
 *
 * Bajar plata de la caja mayor a la menor no es un gasto ni un ingreso: el
 * negocio no tiene ni un peso más ni uno menos. Por eso no son un egreso y un
 * ingreso sueltos —que sí cambiarían el «en qué se gastó» y el total—, sino un
 * `traslado_salida` y un `traslado_entrada` con el mismo `traslado_id`, que
 * suman cero por construcción (RN-GAS-02).
 *
 * Lo que hace correcto a un traslado es justamente eso: que las dos patas se
 * escriban, y se anulen, en la MISMA transacción. Una sola pata haría aparecer
 * o desaparecer plata sin un hecho que lo explique.
 *
 * No hay tabla `traslados`: el `traslado_id` agrupa las dos filas del libro, y
 * los `CHECK` y el índice de la migración 0030 impiden que una pata quede sin
 * su id, sin su contraparte, o duplicada en la misma cuenta.
 */

export interface DatosDeTraslado {
  cuentaOrigenId: string
  cuentaDestinoId: string
  monto: string
  /** Cuándo se movió la plata — RN-GAS-08. */
  ocurridoEl: string
  concepto: string
}

export interface Traslado {
  trasladoId: string
  salida: MovimientoDeDinero
  entrada: MovimientoDeDinero
}

/**
 * Las dos cuentas bloqueadas, SIEMPRE en el mismo orden.
 *
 * Bloquear primero el origen y después el destino deja la puerta al deadlock
 * clásico: un traslado mayor→menor y otro menor→mayor a la vez, cada uno con
 * una fila y esperando la otra. Ordenar por id hace que los dos pidan los
 * candados en la misma secuencia, y el segundo simplemente espera.
 */
async function bloquearLasDos(
  origenId: string,
  destinoId: string,
  tx: Ejecutor,
): Promise<{ origen: CuentaDeDinero; destino: CuentaDeDinero }> {
  const bloqueadas = new Map<string, CuentaDeDinero>()

  for (const id of [origenId, destinoId].sort()) {
    bloqueadas.set(id, await bloquearCuenta(id, tx))
  }

  return { origen: bloqueadas.get(origenId)!, destino: bloqueadas.get(destinoId)! }
}

/**
 * Mover plata de una cuenta a otra.
 *
 * Valida lo mismo que un egreso sobre el origen —cuenta activa, saldo que
 * alcance (RN-GAS-03)— y además que el destino exista y esté activo: una cuenta
 * inactiva no recibe plata, por la misma razón por la que no la paga.
 */
export async function registrarTraslado(
  datos: DatosDeTraslado,
  registradoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<Traslado> {
  const centavos = montoValido(datos.monto)
  fechaNoFutura(datos.ocurridoEl)

  if (datos.cuentaOrigenId === datos.cuentaDestinoId) {
    throw new ErrorDeNegocio(
      'TRASLADO_A_LA_MISMA_CUENTA',
      422,
      'el origen y el destino son la misma cuenta: un traslado así no mueve plata, solo escribe dos filas que se anulan entre sí',
    )
  }

  return enTransaccion(ejecutor, async (tx) => {
    const { origen, destino } = await bloquearLasDos(datos.cuentaOrigenId, datos.cuentaDestinoId, tx)

    /* El saldo se suma con las dos cuentas ya bloqueadas — ver `registrarEgreso`. */
    const saldoOrigen = await saldoDe(origen.id, tx)
    const saldoDestino = await saldoDe(destino.id, tx)

    if (saldoOrigen - centavos < 0) {
      throw new ErrorDeNegocio(
        'SALDO_INSUFICIENTE',
        422,
        `${origen.nombre} tiene ${aMonto(saldoOrigen)} y el traslado es de ${aMonto(centavos)}. Una caja no queda en negativo: no se puede pasar a otra cuenta plata que no está`,
      )
    }

    const trasladoId = randomUUID()
    const comun = {
      trasladoId,
      monto: aMonto(centavos),
      ocurridoEl: datos.ocurridoEl,
      concepto: datos.concepto.trim(),
      registradoPor,
    }

    const [salida] = await tx
      .insert(movimientosDeDinero)
      .values({ ...comun, cuentaId: origen.id, tipo: 'traslado_salida', cuentaContraparteId: destino.id })
      .returning()

    const [entrada] = await tx
      .insert(movimientosDeDinero)
      .values({ ...comun, cuentaId: destino.id, tipo: 'traslado_entrada', cuentaContraparteId: origen.id })
      .returning()

    /*
     * UNA fila para el traslado, no una por pata — D2. El hecho es uno: alguien
     * movió plata de acá para allá. Dos filas obligarían a quien lee la
     * bitácora a emparejarlas para entender qué pasó.
     */
    await emit(
      {
        ...contexto,
        action: 'gastos:trasladar',
        resource: 'gastos',
        resourceId: trasladoId,
        result: 'ok',
        payload: {
          operacion: 'traslado',
          resourceId: trasladoId,
          trasladoId,
          cuentaOrigenId: origen.id,
          cuentaOrigen: origen.nombre,
          cuentaDestinoId: destino.id,
          cuentaDestino: destino.nombre,
          monto: comun.monto,
          ocurridoEl: comun.ocurridoEl,
          concepto: comun.concepto,
          saldoOrigenResultante: aMonto(saldoOrigen - centavos),
          saldoDestinoResultante: aMonto(saldoDestino + centavos),
        },
      },
      tx,
    )

    return { trasladoId, salida: salida!, entrada: entrada! }
  })
}

const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Anular un traslado — las dos patas juntas, con un solo motivo.
 *
 * ── El destino puede no tener ya la plata ───────────────────────────────────
 *
 * Es el mismo caso que anular un ingreso ya gastado (RN-GAS-03): si a la caja
 * menor le entraron $300.000 y ya se gastaron $200.000, anular el traslado la
 * dejaría en −$200.000. La plata se movió y se usó de verdad; lo que hay que
 * corregir primero es lo que se hizo con ella.
 */
export async function anularTraslado(
  trasladoId: string,
  motivo: string,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<Traslado> {
  if (!motivoEsSuficiente(motivo)) {
    throw new ErrorDeNegocio(
      'MOTIVO_INSUFICIENTE',
      422,
      `anular un traslado necesita un motivo de al menos ${LARGO_MINIMO_MOTIVO} caracteres: es lo que va a explicar el descuadre dentro de tres meses`,
    )
  }

  /* Un id que ni siquiera es un uuid no es un traslado: 404, no un error de la base. */
  if (!ES_UUID.test(trasladoId)) {
    throw new ErrorDeNegocio('TRASLADO_NO_ENCONTRADO', 404, 'ese traslado no existe')
  }

  return enTransaccion(ejecutor, async (tx) => {
    const patas = await tx
      .select()
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.trasladoId, trasladoId))

    const salida = patas.find((p) => p.tipo === 'traslado_salida')
    const entrada = patas.find((p) => p.tipo === 'traslado_entrada')

    if (!salida || !entrada) {
      throw new ErrorDeNegocio('TRASLADO_NO_ENCONTRADO', 404, 'ese traslado no existe')
    }

    if (salida.anulado || entrada.anulado) {
      throw new ErrorDeNegocio(
        'TRASLADO_YA_ANULADO',
        422,
        'ese traslado ya está anulado: las dos patas ya están fuera del saldo',
      )
    }

    const { origen, destino } = await bloquearLasDos(salida.cuentaId, entrada.cuentaId, tx)
    const saldoOrigen = await saldoDe(origen.id, tx)
    const saldoDestino = await saldoDe(destino.id, tx)
    const centavos = aCentavos(entrada.monto)

    if (saldoDestino - centavos < 0) {
      throw new ErrorDeNegocio(
        'ANULAR_DEJARIA_SALDO_NEGATIVO',
        422,
        `anular el traslado dejaría ${destino.nombre} en ${aMonto(saldoDestino - centavos)}. La plata ya se movió y se usó: si este traslado no debió existir, primero hay que corregir lo que se hizo con ella`,
      )
    }

    const motivoLimpio = motivo.trim()
    const anuladas = await tx
      .update(movimientosDeDinero)
      .set({ anulado: true, motivoAnulacion: motivoLimpio })
      .where(eq(movimientosDeDinero.trasladoId, trasladoId))
      .returning()

    await emit(
      {
        ...contexto,
        action: 'gastos:trasladar',
        resource: 'gastos',
        resourceId: trasladoId,
        result: 'ok',
        payload: {
          operacion: 'anulacion_de_traslado',
          resourceId: trasladoId,
          trasladoId,
          motivo: motivoLimpio,
          cuentaOrigenId: origen.id,
          cuentaOrigen: origen.nombre,
          cuentaDestinoId: destino.id,
          cuentaDestino: destino.nombre,
          monto: entrada.monto,
          ocurridoEl: entrada.ocurridoEl,
          saldoOrigenResultante: aMonto(saldoOrigen + centavos),
          saldoDestinoResultante: aMonto(saldoDestino - centavos),
        },
      },
      tx,
    )

    return {
      trasladoId,
      salida: anuladas.find((m) => m.tipo === 'traslado_salida')!,
      entrada: anuladas.find((m) => m.tipo === 'traslado_entrada')!,
    }
  })
}
