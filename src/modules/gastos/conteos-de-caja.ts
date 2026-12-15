import { and, desc, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { type Ejecutor, db, enTransaccion } from '@/db/client'
import { type ConteoDeCaja, conteosDeCaja, cuentasDeDinero, movimientosDeDinero, users } from '@/db/schema'
import { ErrorDeNegocio } from '@/lib/errors'
import { LARGO_MINIMO_MOTIVO, motivoEsSuficiente } from '@/lib/motivos'
import { type ContextoDeAuditoria, emit } from '@/modules/authz/audit'
import { aCentavos, aMonto } from '@/modules/ventas/precio'
import { bloquearCuenta, saldoDe } from './cuentas'
import { fechaNoFutura } from './libro'

/**
 * Conteo de cajas — M17, tramo 2 (S3, D4).
 *
 * ── Contar no toca el libro; aprobar sí ─────────────────────────────────────
 *
 * Quien cuenta registra lo que hay en el cajón y el sistema le pone al lado el
 * saldo del libro de ese momento. Si da igual, el conteo de caja nace `cuadrado` y
 * termina ahí. Si no —sobrante O faltante, A1—, nace `pendiente` y el libro
 * queda como estaba hasta que el `admin` lo mire: un faltante registrado por
 * quien maneja la caja no puede ajustarse solo, porque entonces la caja cuadra
 * siempre y nadie responde por la diferencia.
 *
 * Aprobar escribe el ajuste en el libro —un `sobrante_de_conteo` o un
 * `faltante_de_conteo` por el valor absoluto de la diferencia, con la fecha del
 * conteo— en la MISMA transacción que cambia el estado. Las dos cosas son un
 * solo hecho: un conteo de caja aprobado sin ajuste, o un ajuste sin conteo de caja aprobado,
 * dejaría al libro y a la bandeja contando historias distintas.
 */

export interface DatosDeConteoDeCaja {
  cuentaId: string
  contado: string
  /** Cuándo se contó — RN-GAS-08. No puede ser futuro. */
  ocurridoEl: string
  /** Obligatorio si lo contado no coincide con el libro. */
  motivo?: string
}

export async function registrarConteoDeCaja(
  datos: DatosDeConteoDeCaja,
  contadoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<ConteoDeCaja> {
  const contado = aCentavos(datos.contado)
  fechaNoFutura(datos.ocurridoEl)

  return enTransaccion(ejecutor, async (tx) => {
    /*
     * La cuenta bloqueada: el saldo que se fotografía no puede cambiar entre
     * leerlo y escribir el conteo de caja, y dos conteos de caja de la misma caja se serializan.
     */
    const cuenta = await bloquearCuenta(datos.cuentaId, tx)

    if (cuenta.tipo === 'banco') {
      throw new ErrorDeNegocio(
        'CONTEO_SOLO_DE_CAJAS',
        422,
        `${cuenta.nombre} es una cuenta bancaria: su plata no se cuenta en un cajón, se coteja contra el extracto. El conteo de caja es de la caja menor y la caja mayor`,
      )
    }

    const [yaPendiente] = await tx
      .select({ id: conteosDeCaja.id })
      .from(conteosDeCaja)
      .where(and(eq(conteosDeCaja.cuentaId, cuenta.id), eq(conteosDeCaja.estado, 'pendiente')))

    if (yaPendiente) {
      throw new ErrorDeNegocio(
        'CONTEO_PENDIENTE',
        409,
        `${cuenta.nombre} tiene un conteo de caja esperando la aprobación del admin. Hasta que se apruebe o se rechace, el libro no dice todavía lo que hay en la caja y otro conteo saldría con la misma diferencia`,
      )
    }

    const saldo = await saldoDe(cuenta.id, tx)
    const diferencia = contado - saldo
    const motivo = datos.motivo?.trim() || null

    if (diferencia !== 0 && !motivoEsSuficiente(motivo)) {
      throw new ErrorDeNegocio(
        'MOTIVO_INSUFICIENTE',
        422,
        `se contaron ${aMonto(contado)} y el libro dice ${aMonto(saldo)}: una diferencia necesita un motivo de al menos ${LARGO_MINIMO_MOTIVO} caracteres, que es lo que el admin va a leer para aprobarla`,
      )
    }

    const [conteo] = await tx
      .insert(conteosDeCaja)
      .values({
        cuentaId: cuenta.id,
        contado: aMonto(contado),
        saldoDelLibro: aMonto(saldo),
        diferencia: aMonto(diferencia),
        estado: diferencia === 0 ? 'cuadrado' : 'pendiente',
        motivo,
        contadoPor,
        ocurridoEl: datos.ocurridoEl,
      })
      .returning()

    await emit(
      {
        ...contexto,
        action: 'conteos_de_caja:crear',
        resource: 'conteos_de_caja',
        resourceId: conteo!.id,
        result: 'ok',
        payload: {
          resourceId: conteo!.id,
          cuentaId: cuenta.id,
          cuenta: cuenta.nombre,
          contado: conteo!.contado,
          saldoDelLibro: conteo!.saldoDelLibro,
          diferencia: conteo!.diferencia,
          estado: conteo!.estado,
          motivo,
          ocurridoEl: conteo!.ocurridoEl,
        },
      },
      tx,
    )

    return conteo!
  })
}

const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** El conteo de caja, bloqueado y todavía pendiente — o el error que explica por qué no. */
async function pendienteBloqueado(conteoId: string, tx: Ejecutor): Promise<ConteoDeCaja> {
  if (!ES_UUID.test(conteoId)) {
    throw new ErrorDeNegocio('CONTEO_NO_ENCONTRADO', 404, 'ese conteo de caja no existe')
  }

  const [conteo] = await tx.select().from(conteosDeCaja).where(eq(conteosDeCaja.id, conteoId)).for('update')

  if (!conteo) throw new ErrorDeNegocio('CONTEO_NO_ENCONTRADO', 404, 'ese conteo de caja no existe')

  if (conteo.estado !== 'pendiente') {
    throw new ErrorDeNegocio(
      'CONTEO_YA_RESUELTO',
      409,
      conteo.estado === 'cuadrado'
        ? 'ese conteo de caja cuadró: no tiene diferencia que aprobar ni rechazar'
        : `ese conteo de caja ya está ${conteo.estado}: se resuelve una sola vez`,
    )
  }

  return conteo
}

/**
 * Aprobar la diferencia: el libro pasa a decir lo que se contó.
 *
 * Un faltante que dejaría la caja en negativo no se aprueba (RN-GAS-03): si
 * entre el conteo y la aprobación salió plata, el libro ya bajó y el ajuste
 * contaría la misma salida dos veces. El conteo de caja queda pendiente; lo que
 * corresponde es rechazarlo y volver a contar.
 */
export async function aprobarConteoDeCaja(
  conteoId: string,
  nota: string | undefined,
  resueltoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<ConteoDeCaja> {
  return enTransaccion(ejecutor, async (tx) => {
    const conteo = await pendienteBloqueado(conteoId, tx)
    const cuenta = await bloquearCuenta(conteo.cuentaId, tx)
    const saldo = await saldoDe(cuenta.id, tx)

    const diferencia = aCentavos(conteo.diferencia)
    const tipo = diferencia > 0 ? 'sobrante_de_conteo' : 'faltante_de_conteo'
    const monto = Math.abs(diferencia)
    const saldoResultante = saldo + diferencia

    if (saldoResultante < 0) {
      throw new ErrorDeNegocio(
        'SALDO_INSUFICIENTE',
        422,
        `${cuenta.nombre} tiene ${aMonto(saldo)} y el faltante es de ${aMonto(monto)}: ajustarlo la dejaría en ${aMonto(saldoResultante)}. Desde el conteo salió plata que el libro ya descontó; rechace este conteo de caja y vuelva a contar`,
      )
    }

    const [movimiento] = await tx
      .insert(movimientosDeDinero)
      .values({
        cuentaId: cuenta.id,
        tipo,
        monto: aMonto(monto),
        ocurridoEl: conteo.ocurridoEl,
        concepto: `${tipo === 'sobrante_de_conteo' ? 'Sobrante' : 'Faltante'} del conteo de caja del ${conteo.ocurridoEl}`,
        registradoPor: resueltoPor,
      })
      .returning()

    const notaLimpia = nota?.trim() || null
    const [aprobado] = await tx
      .update(conteosDeCaja)
      .set({
        estado: 'aprobado',
        resueltoPor,
        resueltoEl: new Date(),
        notaDeResolucion: notaLimpia,
        movimientoId: movimiento!.id,
      })
      .where(eq(conteosDeCaja.id, conteo.id))
      .returning()

    await emit(
      {
        ...contexto,
        action: 'conteos_de_caja:aprobar',
        resource: 'conteos_de_caja',
        resourceId: conteo.id,
        result: 'ok',
        payload: {
          operacion: 'aprobacion',
          resourceId: conteo.id,
          cuentaId: cuenta.id,
          cuenta: cuenta.nombre,
          diferencia: conteo.diferencia,
          nota: notaLimpia,
          movimientoId: movimiento!.id,
          tipoDeAjuste: tipo,
          monto: movimiento!.monto,
          ocurridoEl: conteo.ocurridoEl,
          saldoResultante: aMonto(saldoResultante),
        },
      },
      tx,
    )

    return aprobado!
  })
}

/** Rechazar la diferencia: el libro queda como estaba, y la nota dice por qué. */
export async function rechazarConteoDeCaja(
  conteoId: string,
  nota: string,
  resueltoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<ConteoDeCaja> {
  if (!motivoEsSuficiente(nota)) {
    throw new ErrorDeNegocio(
      'MOTIVO_INSUFICIENTE',
      422,
      `rechazar deja la diferencia sin ajustar: la nota explica por qué, al menos ${LARGO_MINIMO_MOTIVO} caracteres`,
    )
  }

  return enTransaccion(ejecutor, async (tx) => {
    const conteo = await pendienteBloqueado(conteoId, tx)
    const notaLimpia = nota.trim()

    const [rechazado] = await tx
      .update(conteosDeCaja)
      .set({ estado: 'rechazado', resueltoPor, resueltoEl: new Date(), notaDeResolucion: notaLimpia })
      .where(eq(conteosDeCaja.id, conteo.id))
      .returning()

    await emit(
      {
        ...contexto,
        action: 'conteos_de_caja:aprobar',
        resource: 'conteos_de_caja',
        resourceId: conteo.id,
        result: 'ok',
        payload: {
          operacion: 'rechazo',
          resourceId: conteo.id,
          cuentaId: conteo.cuentaId,
          diferencia: conteo.diferencia,
          nota: notaLimpia,
        },
      },
      tx,
    )

    return rechazado!
  })
}

export interface FiltrosDeConteosDeCaja {
  cuentaId?: string
  estado?: ConteoDeCaja['estado']
}

export interface FilaDeConteoDeCaja extends ConteoDeCaja {
  cuenta: string
  contadoPorNombre: string | null
  resueltoPorNombre: string | null
}

const contador = alias(users, 'contador')
const resolutor = alias(users, 'resolutor')

/** Los conteos de caja, el más reciente primero, con quién contó y quién resolvió. */
export async function listarConteosDeCaja(filtros: FiltrosDeConteosDeCaja = {}): Promise<FilaDeConteoDeCaja[]> {
  const condiciones = [
    filtros.cuentaId ? eq(conteosDeCaja.cuentaId, filtros.cuentaId) : undefined,
    filtros.estado ? eq(conteosDeCaja.estado, filtros.estado) : undefined,
  ].filter((c) => c !== undefined)

  const filas = await db
    .select({
      a: conteosDeCaja,
      cuenta: cuentasDeDinero.nombre,
      contadoPorNombre: contador.name,
      resueltoPorNombre: resolutor.name,
    })
    .from(conteosDeCaja)
    .innerJoin(cuentasDeDinero, eq(cuentasDeDinero.id, conteosDeCaja.cuentaId))
    .leftJoin(contador, eq(contador.id, conteosDeCaja.contadoPor))
    .leftJoin(resolutor, eq(resolutor.id, conteosDeCaja.resueltoPor))
    .where(condiciones.length > 0 ? and(...condiciones) : undefined)
    .orderBy(desc(conteosDeCaja.ocurridoEl), desc(conteosDeCaja.createdAt))

  return filas.map((f) => ({
    ...f.a,
    cuenta: f.cuenta,
    contadoPorNombre: f.contadoPorNombre,
    resueltoPorNombre: f.resueltoPorNombre,
  }))
}
