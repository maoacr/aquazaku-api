import { and, desc, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { type Ejecutor, db, enTransaccion } from '@/db/client'
import { type Arqueo, arqueos, cuentasDeDinero, movimientosDeDinero, users } from '@/db/schema'
import { ErrorDeNegocio } from '@/lib/errors'
import { LARGO_MINIMO_MOTIVO, motivoEsSuficiente } from '@/lib/motivos'
import { type ContextoDeAuditoria, emit } from '@/modules/authz/audit'
import { aCentavos, aMonto } from '@/modules/ventas/precio'
import { bloquearCuenta, saldoDe } from './cuentas'
import { fechaNoFutura } from './libro'

/**
 * Arqueo de cajas — M17, tramo 2 (S3, D4).
 *
 * ── Contar no toca el libro; aprobar sí ─────────────────────────────────────
 *
 * Quien cuenta registra lo que hay en el cajón y el sistema le pone al lado el
 * saldo del libro de ese momento. Si da igual, el arqueo nace `cuadrado` y
 * termina ahí. Si no —sobrante O faltante, A1—, nace `pendiente` y el libro
 * queda como estaba hasta que el `admin` lo mire: un faltante registrado por
 * quien maneja la caja no puede ajustarse solo, porque entonces la caja cuadra
 * siempre y nadie responde por la diferencia.
 *
 * Aprobar escribe el ajuste en el libro —un `sobrante_de_arqueo` o un
 * `faltante_de_arqueo` por el valor absoluto de la diferencia, con la fecha del
 * conteo— en la MISMA transacción que cambia el estado. Las dos cosas son un
 * solo hecho: un arqueo aprobado sin ajuste, o un ajuste sin arqueo aprobado,
 * dejaría al libro y a la bandeja contando historias distintas.
 */

export interface DatosDeArqueo {
  cuentaId: string
  contado: string
  /** Cuándo se contó — RN-GAS-08. No puede ser futuro. */
  ocurridoEl: string
  /** Obligatorio si lo contado no coincide con el libro. */
  motivo?: string
}

export async function registrarArqueo(
  datos: DatosDeArqueo,
  contadoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<Arqueo> {
  const contado = aCentavos(datos.contado)
  fechaNoFutura(datos.ocurridoEl)

  return enTransaccion(ejecutor, async (tx) => {
    /*
     * La cuenta bloqueada: el saldo que se fotografía no puede cambiar entre
     * leerlo y escribir el arqueo, y dos arqueos de la misma caja se serializan.
     */
    const cuenta = await bloquearCuenta(datos.cuentaId, tx)

    if (cuenta.tipo === 'banco') {
      throw new ErrorDeNegocio(
        'ARQUEO_SOLO_DE_CAJAS',
        422,
        `${cuenta.nombre} es una cuenta bancaria: su plata no se cuenta en un cajón, se coteja contra el extracto. El arqueo es de la caja menor y la caja mayor`,
      )
    }

    const [yaPendiente] = await tx
      .select({ id: arqueos.id })
      .from(arqueos)
      .where(and(eq(arqueos.cuentaId, cuenta.id), eq(arqueos.estado, 'pendiente')))

    if (yaPendiente) {
      throw new ErrorDeNegocio(
        'ARQUEO_PENDIENTE',
        409,
        `${cuenta.nombre} tiene un arqueo esperando la aprobación del admin. Hasta que se apruebe o se rechace, el libro no dice todavía lo que hay en la caja y otro conteo saldría con la misma diferencia`,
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

    const [arqueo] = await tx
      .insert(arqueos)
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
        action: 'arqueos:crear',
        resource: 'arqueos',
        resourceId: arqueo!.id,
        result: 'ok',
        payload: {
          resourceId: arqueo!.id,
          cuentaId: cuenta.id,
          cuenta: cuenta.nombre,
          contado: arqueo!.contado,
          saldoDelLibro: arqueo!.saldoDelLibro,
          diferencia: arqueo!.diferencia,
          estado: arqueo!.estado,
          motivo,
          ocurridoEl: arqueo!.ocurridoEl,
        },
      },
      tx,
    )

    return arqueo!
  })
}

const ES_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** El arqueo, bloqueado y todavía pendiente — o el error que explica por qué no. */
async function pendienteBloqueado(arqueoId: string, tx: Ejecutor): Promise<Arqueo> {
  if (!ES_UUID.test(arqueoId)) {
    throw new ErrorDeNegocio('ARQUEO_NO_ENCONTRADO', 404, 'ese arqueo no existe')
  }

  const [arqueo] = await tx.select().from(arqueos).where(eq(arqueos.id, arqueoId)).for('update')

  if (!arqueo) throw new ErrorDeNegocio('ARQUEO_NO_ENCONTRADO', 404, 'ese arqueo no existe')

  if (arqueo.estado !== 'pendiente') {
    throw new ErrorDeNegocio(
      'ARQUEO_YA_RESUELTO',
      409,
      arqueo.estado === 'cuadrado'
        ? 'ese arqueo cuadró: no tiene diferencia que aprobar ni rechazar'
        : `ese arqueo ya está ${arqueo.estado}: se resuelve una sola vez`,
    )
  }

  return arqueo
}

/**
 * Aprobar la diferencia: el libro pasa a decir lo que se contó.
 *
 * Un faltante que dejaría la caja en negativo no se aprueba (RN-GAS-03): si
 * entre el conteo y la aprobación salió plata, el libro ya bajó y el ajuste
 * contaría la misma salida dos veces. El arqueo queda pendiente; lo que
 * corresponde es rechazarlo y volver a contar.
 */
export async function aprobarArqueo(
  arqueoId: string,
  nota: string | undefined,
  resueltoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<Arqueo> {
  return enTransaccion(ejecutor, async (tx) => {
    const arqueo = await pendienteBloqueado(arqueoId, tx)
    const cuenta = await bloquearCuenta(arqueo.cuentaId, tx)
    const saldo = await saldoDe(cuenta.id, tx)

    const diferencia = aCentavos(arqueo.diferencia)
    const tipo = diferencia > 0 ? 'sobrante_de_arqueo' : 'faltante_de_arqueo'
    const monto = Math.abs(diferencia)
    const saldoResultante = saldo + diferencia

    if (saldoResultante < 0) {
      throw new ErrorDeNegocio(
        'SALDO_INSUFICIENTE',
        422,
        `${cuenta.nombre} tiene ${aMonto(saldo)} y el faltante es de ${aMonto(monto)}: ajustarlo la dejaría en ${aMonto(saldoResultante)}. Desde el conteo salió plata que el libro ya descontó; rechace este arqueo y vuelva a contar`,
      )
    }

    const [movimiento] = await tx
      .insert(movimientosDeDinero)
      .values({
        cuentaId: cuenta.id,
        tipo,
        monto: aMonto(monto),
        ocurridoEl: arqueo.ocurridoEl,
        concepto: `${tipo === 'sobrante_de_arqueo' ? 'Sobrante' : 'Faltante'} del arqueo del ${arqueo.ocurridoEl}`,
        registradoPor: resueltoPor,
      })
      .returning()

    const notaLimpia = nota?.trim() || null
    const [aprobado] = await tx
      .update(arqueos)
      .set({
        estado: 'aprobado',
        resueltoPor,
        resueltoEl: new Date(),
        notaDeResolucion: notaLimpia,
        movimientoId: movimiento!.id,
      })
      .where(eq(arqueos.id, arqueo.id))
      .returning()

    await emit(
      {
        ...contexto,
        action: 'arqueos:aprobar',
        resource: 'arqueos',
        resourceId: arqueo.id,
        result: 'ok',
        payload: {
          operacion: 'aprobacion',
          resourceId: arqueo.id,
          cuentaId: cuenta.id,
          cuenta: cuenta.nombre,
          diferencia: arqueo.diferencia,
          nota: notaLimpia,
          movimientoId: movimiento!.id,
          tipoDeAjuste: tipo,
          monto: movimiento!.monto,
          ocurridoEl: arqueo.ocurridoEl,
          saldoResultante: aMonto(saldoResultante),
        },
      },
      tx,
    )

    return aprobado!
  })
}

/** Rechazar la diferencia: el libro queda como estaba, y la nota dice por qué. */
export async function rechazarArqueo(
  arqueoId: string,
  nota: string,
  resueltoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<Arqueo> {
  if (!motivoEsSuficiente(nota)) {
    throw new ErrorDeNegocio(
      'MOTIVO_INSUFICIENTE',
      422,
      `rechazar deja la diferencia sin ajustar: la nota explica por qué, al menos ${LARGO_MINIMO_MOTIVO} caracteres`,
    )
  }

  return enTransaccion(ejecutor, async (tx) => {
    const arqueo = await pendienteBloqueado(arqueoId, tx)
    const notaLimpia = nota.trim()

    const [rechazado] = await tx
      .update(arqueos)
      .set({ estado: 'rechazado', resueltoPor, resueltoEl: new Date(), notaDeResolucion: notaLimpia })
      .where(eq(arqueos.id, arqueo.id))
      .returning()

    await emit(
      {
        ...contexto,
        action: 'arqueos:aprobar',
        resource: 'arqueos',
        resourceId: arqueo.id,
        result: 'ok',
        payload: {
          operacion: 'rechazo',
          resourceId: arqueo.id,
          cuentaId: arqueo.cuentaId,
          diferencia: arqueo.diferencia,
          nota: notaLimpia,
        },
      },
      tx,
    )

    return rechazado!
  })
}

export interface FiltrosDeArqueos {
  cuentaId?: string
  estado?: Arqueo['estado']
}

export interface FilaDeArqueo extends Arqueo {
  cuenta: string
  contadoPorNombre: string | null
  resueltoPorNombre: string | null
}

const contador = alias(users, 'contador')
const resolutor = alias(users, 'resolutor')

/** Los arqueos, el más reciente primero, con quién contó y quién resolvió. */
export async function listarArqueos(filtros: FiltrosDeArqueos = {}): Promise<FilaDeArqueo[]> {
  const condiciones = [
    filtros.cuentaId ? eq(arqueos.cuentaId, filtros.cuentaId) : undefined,
    filtros.estado ? eq(arqueos.estado, filtros.estado) : undefined,
  ].filter((c) => c !== undefined)

  const filas = await db
    .select({
      a: arqueos,
      cuenta: cuentasDeDinero.nombre,
      contadoPorNombre: contador.name,
      resueltoPorNombre: resolutor.name,
    })
    .from(arqueos)
    .innerJoin(cuentasDeDinero, eq(cuentasDeDinero.id, arqueos.cuentaId))
    .leftJoin(contador, eq(contador.id, arqueos.contadoPor))
    .leftJoin(resolutor, eq(resolutor.id, arqueos.resueltoPor))
    .where(condiciones.length > 0 ? and(...condiciones) : undefined)
    .orderBy(desc(arqueos.ocurridoEl), desc(arqueos.createdAt))

  return filas.map((f) => ({
    ...f.a,
    cuenta: f.cuenta,
    contadoPorNombre: f.contadoPorNombre,
    resueltoPorNombre: f.resueltoPorNombre,
  }))
}
