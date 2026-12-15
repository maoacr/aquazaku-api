import type { FastifyInstance } from 'fastify'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '@/app'
import { closeDb } from '@/db/client'
import { hoyEnLaPlanta } from '@/lib/dia'
import { PG_ERROR, appSql, pgErrorOf, resetDb } from '@/test/db'
import { type Sesion, cliente, foto, sesionDe, soloSeAgregaronDenegados } from './http'

/**
 * Conteo de cajas — M17, tramo 2 (S3, D4).
 *
 * Contar la plata física, registrar la diferencia contra el libro y, si hay
 * diferencia —sobrante o faltante—, esperar a que el `admin` la apruebe antes de
 * tocar el libro. Todo por las rutas: lo que se prueba es lo que ve la pantalla.
 */

const HOY = hoyEnLaPlanta()
const AYER = (() => {
  const d = new Date(`${HOY}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
})()
const MANANA = (() => {
  const d = new Date(`${HOY}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
})()

let app: FastifyInstance
let pedir: ReturnType<typeof cliente>
let admin: Sesion
let cajaMenor: string
let cajaMayor: string

interface ConteoDeCaja {
  id: string
  cuentaId: string
  cuenta: string
  contado: string
  saldoDelLibro: string
  diferencia: string
  estado: 'cuadrado' | 'pendiente' | 'aprobado' | 'rechazado'
  motivo: string | null
  contadoPor: string | null
  contadoPorNombre: string | null
  ocurridoEl: string
  resueltoPor: string | null
  resueltoPorNombre: string | null
  resueltoEl: string | null
  notaDeResolucion: string | null
  movimientoId: string | null
}

beforeEach(async () => {
  await resetDb()
  app = await buildApp()
  await app.ready()
  pedir = cliente(app)
  admin = await sesionDe('admin')

  const cuentas = (await pedir(admin, { method: 'GET', url: '/cuentas' })).json() as {
    id: string
    tipo: string
  }[]
  cajaMenor = cuentas.find((c) => c.tipo === 'caja_menor')!.id
  cajaMayor = cuentas.find((c) => c.tipo === 'caja_mayor')!.id

  for (const [cuentaId, monto] of [
    [cajaMenor, '100000'],
    [cajaMayor, '500000'],
  ] as const) {
    const res = await pedir(admin, {
      method: 'POST',
      url: '/gastos/saldo-inicial',
      payload: { cuentaId, monto, ocurridoEl: AYER, concepto: 'lo que había al empezar' },
    })
    expect(res.statusCode).toBe(201)
  }
})

afterAll(async () => {
  await app?.close()
  await closeDb()
})

const contarLaCaja = (sesion: Sesion, datos: Record<string, unknown> = {}) =>
  pedir(sesion, {
    method: 'POST',
    url: '/conteos-de-caja',
    payload: { cuentaId: cajaMenor, contado: '100000', ocurridoEl: AYER, ...datos },
  })

const aprobar = (sesion: Sesion, id: string, payload: Record<string, unknown> = {}) =>
  pedir(sesion, { method: 'POST', url: `/conteos-de-caja/${id}/aprobacion`, payload })

const rechazar = (sesion: Sesion, id: string, payload: Record<string, unknown> = { nota: 'el conteo se repitió y cuadró' }) =>
  pedir(sesion, { method: 'POST', url: `/conteos-de-caja/${id}/rechazo`, payload })

const listar = async (sesion: Sesion, query = ''): Promise<ConteoDeCaja[]> => {
  const res = await pedir(sesion, { method: 'GET', url: `/conteos-de-caja${query}` })
  expect(res.statusCode).toBe(200)
  return res.json() as ConteoDeCaja[]
}

const bitacora = async (action: string) => {
  const res = await pedir(admin, { method: 'GET', url: `/audit?action=${action}` })
  return res.json().filas as { result: string; resourceId: string; userId: string; payload: Record<string, unknown> }[]
}

const pendiente = async (contado: string, motivo = 'se contó dos veces, igual da distinto') => {
  const res = await contarLaCaja(admin, { contado, motivo })
  expect(res.statusCode).toBe(201)
  expect(res.json().estado).toBe('pendiente')
  return res.json() as ConteoDeCaja
}

describe('registrar un conteo de caja', () => {
  it('cuadrado: queda cuadrado, sin movimiento y con su fila en la bitácora', async () => {
    const antes = await foto(app, admin)

    const res = await contarLaCaja(admin)

    expect(res.statusCode).toBe(201)
    const conteo = res.json() as ConteoDeCaja
    expect(conteo).toMatchObject({
      cuentaId: cajaMenor,
      contado: '100000.00',
      saldoDelLibro: '100000.00',
      diferencia: '0.00',
      estado: 'cuadrado',
      motivo: null,
      contadoPor: admin.id,
      ocurridoEl: AYER,
      resueltoPor: null,
      resueltoEl: null,
      notaDeResolucion: null,
      movimientoId: null,
    })

    const despues = await foto(app, admin)
    expect(despues.saldos).toEqual(antes.saldos)
    expect(despues.movimientos).toEqual(antes.movimientos)
    expect(despues.ok).toBe(antes.ok + 1)
    expect(despues.denegados).toHaveLength(antes.denegados.length)

    const [fila] = await bitacora('conteos_de_caja:crear')
    expect(fila).toMatchObject({
      result: 'ok',
      resourceId: conteo.id,
      userId: admin.id,
      payload: {
        cuentaId: cajaMenor,
        contado: '100000.00',
        saldoDelLibro: '100000.00',
        diferencia: '0.00',
        estado: 'cuadrado',
        ocurridoEl: AYER,
      },
    })
  })

  it('con diferencia queda pendiente y no toca el libro', async () => {
    const antes = await foto(app, admin)

    const res = await contarLaCaja(admin, { contado: '120000', motivo: 'apareció un billete de más' })

    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({
      estado: 'pendiente',
      diferencia: '20000.00',
      saldoDelLibro: '100000.00',
      motivo: 'apareció un billete de más',
      movimientoId: null,
    })

    const despues = await foto(app, admin)
    expect(despues.saldos).toEqual(antes.saldos)
    expect(despues.movimientos).toEqual(antes.movimientos)
    expect(despues.ok).toBe(antes.ok + 1)
  })

  it('una caja que se contó vacía es un conteo válido', async () => {
    const res = await contarLaCaja(admin, { contado: '0', motivo: 'la caja amaneció vacía' })

    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ estado: 'pendiente', diferencia: '-100000.00', contado: '0.00' })
  })

  it('con diferencia y sin motivo se rechaza, sin escribir nada más que el denegado', async () => {
    for (const motivo of [undefined, 'corto']) {
      const antes = await foto(app, admin)

      const res = await contarLaCaja(admin, { contado: '90000', ...(motivo ? { motivo } : {}) })

      expect(res.statusCode).toBe(422)
      expect(res.json().code).toBe('MOTIVO_INSUFICIENTE')
      soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    }

    expect(await listar(admin)).toEqual([])
  })

  it('una cuenta bancaria no se arquea: 422', async () => {
    const creado = await pedir(admin, {
      method: 'POST',
      url: '/cuentas',
      payload: { nombre: 'Bancolombia', banco: 'Bancolombia', numero: '123', tipoDeCuentaBancaria: 'ahorros' },
    })
    const banco = creado.json().id as string
    const antes = await foto(app, admin)

    const res = await contarLaCaja(admin, { cuentaId: banco, contado: '0' })

    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('CONTEO_SOLO_DE_CAJAS')
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect(await listar(admin)).toEqual([])
  })

  it('la caja mayor también se arquea', async () => {
    const res = await contarLaCaja(admin, { cuentaId: cajaMayor, contado: '500000' })

    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ cuentaId: cajaMayor, estado: 'cuadrado', saldoDelLibro: '500000.00' })
  })

  it('con un conteo de caja pendiente en la caja, otro se rechaza: 409', async () => {
    const primero = await pendiente('90000')
    const antes = await foto(app, admin)

    for (const datos of [{ contado: '80000', motivo: 'otro conteo distinto' }, { contado: '100000' }]) {
      const res = await contarLaCaja(admin, datos)
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('CONTEO_PENDIENTE')
    }

    soloSeAgregaronDenegados(antes, await foto(app, admin), 2)
    expect((await listar(admin)).map((a) => a.id)).toEqual([primero.id])

    // Otra caja no queda trabada.
    expect((await contarLaCaja(admin, { cuentaId: cajaMayor, contado: '500000' })).statusCode).toBe(201)
  })

  it('una fecha futura o un monto mal escrito no entran', async () => {
    const futura = await contarLaCaja(admin, { ocurridoEl: MANANA })
    expect(futura.statusCode).toBe(422)
    expect(futura.json().code).toBe('FECHA_FUTURA')

    for (const contado of ['-5', 'mucho', '']) {
      const res = await contarLaCaja(admin, { contado })
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('VALIDATION_ERROR')
    }

    expect(await listar(admin)).toEqual([])
  })
})

describe('aprobar ajusta el libro; rechazar no', () => {
  it('sobrante aprobado: escribe un sobrante_de_conteo y el saldo queda en lo contado', async () => {
    const conteo = await pendiente('120000')
    const antes = await foto(app, admin)

    const res = await aprobar(admin, conteo.id, { nota: 'era la vuelta de un domicilio' })

    expect(res.statusCode).toBe(200)
    const aprobado = res.json() as ConteoDeCaja
    expect(aprobado).toMatchObject({
      id: conteo.id,
      estado: 'aprobado',
      resueltoPor: admin.id,
      notaDeResolucion: 'era la vuelta de un domicilio',
    })
    expect(aprobado.resueltoEl).not.toBeNull()
    expect(aprobado.movimientoId).toMatch(/^[0-9a-f-]{36}$/)

    const despues = await foto(app, admin)
    expect(despues.saldos[cajaMenor]).toBe('120000.00')
    expect(despues.saldos[cajaMayor]).toBe(antes.saldos[cajaMayor])
    expect(despues.movimientos).toHaveLength(antes.movimientos.length + 1)
    expect(despues.ok).toBe(antes.ok + 1)
    expect(despues.denegados).toHaveLength(antes.denegados.length)

    const libro = (await pedir(admin, { method: 'GET', url: '/gastos/movimientos' })).json() as Record<string, unknown>[]
    expect(libro.find((m) => m.id === aprobado.movimientoId)).toMatchObject({
      cuentaId: cajaMenor,
      tipo: 'sobrante_de_conteo',
      monto: '20000.00',
      efecto: '20000.00',
      ocurridoEl: AYER,
      anulado: false,
    })

    const [fila] = await bitacora('conteos_de_caja:aprobar')
    expect(fila).toMatchObject({
      result: 'ok',
      resourceId: conteo.id,
      userId: admin.id,
      payload: {
        operacion: 'aprobacion',
        cuentaId: cajaMenor,
        diferencia: '20000.00',
        movimientoId: aprobado.movimientoId,
        tipoDeAjuste: 'sobrante_de_conteo',
        saldoResultante: '120000.00',
      },
    })
  })

  it('faltante aprobado: escribe un faltante_de_conteo, sin nota también', async () => {
    const conteo = await pendiente('70000')

    const res = await aprobar(admin, conteo.id)

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ estado: 'aprobado', notaDeResolucion: null })

    const despues = await foto(app, admin)
    expect(despues.saldos[cajaMenor]).toBe('70000.00')

    const libro = (await pedir(admin, { method: 'GET', url: '/gastos/movimientos?tipo=faltante_de_conteo' })).json()
    expect(libro).toHaveLength(1)
    expect(libro[0]).toMatchObject({
      id: res.json().movimientoId,
      tipo: 'faltante_de_conteo',
      monto: '30000.00',
      efecto: '-30000.00',
      ocurridoEl: AYER,
    })
  })

  it('rechazado: queda rechazado, con la nota, sin movimiento', async () => {
    const conteo = await pendiente('70000')
    const antes = await foto(app, admin)

    const res = await rechazar(admin, conteo.id)

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      estado: 'rechazado',
      resueltoPor: admin.id,
      notaDeResolucion: 'el conteo se repitió y cuadró',
      movimientoId: null,
    })

    const despues = await foto(app, admin)
    expect(despues.saldos).toEqual(antes.saldos)
    expect(despues.movimientos).toEqual(antes.movimientos)
    expect(despues.ok).toBe(antes.ok + 1)

    const [fila] = await bitacora('conteos_de_caja:aprobar')
    expect(fila).toMatchObject({
      result: 'ok',
      resourceId: conteo.id,
      payload: { operacion: 'rechazo', nota: 'el conteo se repitió y cuadró' },
    })

    // Rechazado, la caja vuelve a poder contarse.
    expect((await contarLaCaja(admin)).statusCode).toBe(201)
  })

  it('rechazar sin nota no entra', async () => {
    const conteo = await pendiente('70000')

    const res = await rechazar(admin, conteo.id, {})

    expect(res.statusCode).toBe(400)
    expect((await listar(admin))[0]!.estado).toBe('pendiente')
  })

  it('un faltante que dejaría la caja en negativo no se aprueba: 422 y sigue pendiente', async () => {
    const conteo = await pendiente('70000')
    const gasto = await pedir(admin, {
      method: 'POST',
      url: '/gastos/egresos',
      payload: { cuentaId: cajaMenor, tipoDeEgreso: 'transporte', monto: '80000', ocurridoEl: HOY, concepto: 'el flete' },
    })
    expect(gasto.statusCode).toBe(201)
    const antes = await foto(app, admin)

    const res = await aprobar(admin, conteo.id)

    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('SALDO_INSUFICIENTE')
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect((await listar(admin))[0]).toMatchObject({ id: conteo.id, estado: 'pendiente', movimientoId: null })
  })

  it('lo resuelto no se vuelve a resolver: 409', async () => {
    const aprobado = await pendiente('120000')
    expect((await aprobar(admin, aprobado.id)).statusCode).toBe(200)
    const antes = await foto(app, admin)

    for (const res of [await aprobar(admin, aprobado.id), await rechazar(admin, aprobado.id)]) {
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('CONTEO_YA_RESUELTO')
    }
    soloSeAgregaronDenegados(antes, await foto(app, admin), 2)

    const rechazado = await pendiente('90000')
    expect((await rechazar(admin, rechazado.id)).statusCode).toBe(200)
    const res = await aprobar(admin, rechazado.id)
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('CONTEO_YA_RESUELTO')

    const cuadrado = (await contarLaCaja(admin, { contado: '120000' })).json() as ConteoDeCaja
    expect(cuadrado.estado).toBe('cuadrado')
    expect((await aprobar(admin, cuadrado.id)).statusCode).toBe(409)
  })

  it('un conteo de caja que no existe es 404', async () => {
    for (const id of ['00000000-0000-0000-0000-000000000000', 'no-es-un-uuid']) {
      const res = await aprobar(admin, id)
      expect(res.statusCode).toBe(404)
      expect(res.json().code).toBe('CONTEO_NO_ENCONTRADO')
    }
  })

  it('el ajuste de un conteo de caja no se anula suelto: 409', async () => {
    const conteo = await pendiente('70000')
    const { movimientoId } = (await aprobar(admin, conteo.id)).json() as ConteoDeCaja
    const antes = await foto(app, admin)

    const res = await pedir(admin, {
      method: 'POST',
      url: `/gastos/movimientos/${movimientoId}/anulacion`,
      payload: { motivo: 'no debió ajustarse el libro' },
    })

    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('AJUSTE_DE_CONTEO_NO_SE_ANULA')
    expect(res.json().mensaje).toContain(conteo.id)
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
  })
})

describe('quién arquea, quién aprueba y quién mira', () => {
  it('el pos arquea la caja menor', async () => {
    const pos = await sesionDe('pos')

    const res = await contarLaCaja(pos, { contado: '95000', motivo: 'faltó la vuelta de un cliente' })

    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ cuentaId: cajaMenor, estado: 'pendiente', contadoPor: pos.id })
  })

  it('el pos no arquea la caja mayor: 403 auditado', async () => {
    const pos = await sesionDe('pos')
    const antes = await foto(app, admin)

    const res = await contarLaCaja(pos, { cuentaId: cajaMayor, contado: '500000' })

    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ code: 'FORBIDDEN', resource: 'conteos_de_caja', action: 'crear' })
    const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect(denegado).toMatchObject({
      action: 'conteos_de_caja:crear',
      resource: 'conteos_de_caja',
      userId: pos.id,
      payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE', cuentaId: cajaMayor },
    })
    expect(await listar(admin)).toEqual([])
  })

  it('ni el pos ni el contador aprueban o rechazan; el contador tampoco arquea', async () => {
    const conteo = await pendiente('70000')
    const pos = await sesionDe('pos')
    const contador = await sesionDe('contador')
    const antes = await foto(app, admin)

    for (const sesion of [pos, contador]) {
      for (const res of [await aprobar(sesion, conteo.id), await rechazar(sesion, conteo.id)]) {
        expect(res.statusCode).toBe(403)
        expect(res.json()).toMatchObject({ resource: 'conteos_de_caja', action: 'aprobar' })
      }
    }
    const crear = await contarLaCaja(contador, { cuentaId: cajaMayor, contado: '500000' })
    expect(crear.statusCode).toBe(403)

    soloSeAgregaronDenegados(antes, await foto(app, admin), 5)
    expect((await listar(admin))[0]).toMatchObject({ id: conteo.id, estado: 'pendiente' })
  })

  it('el contador ve los conteos de caja de todas las cajas, con quién contó y quién resolvió', async () => {
    const menor = await pendiente('70000')
    await aprobar(admin, menor.id)
    await contarLaCaja(admin, { cuentaId: cajaMayor, contado: '500000' })
    const contador = await sesionDe('contador')

    const conteosDeCaja = await listar(contador)

    expect(conteosDeCaja.map((a) => a.cuentaId).sort()).toEqual([cajaMenor, cajaMayor].sort())
    const aprobado = conteosDeCaja.find((a) => a.id === menor.id)!
    expect(aprobado).toMatchObject({ cuenta: 'Caja menor', estado: 'aprobado', contadoPor: admin.id, resueltoPor: admin.id })
    expect(aprobado.contadoPorNombre).toEqual(expect.any(String))
    expect(aprobado.resueltoPorNombre).toEqual(expect.any(String))
  })

  it('el pos solo ve los de la caja menor, y pedir la mayor es 403', async () => {
    await contarLaCaja(admin)
    await contarLaCaja(admin, { cuentaId: cajaMayor, contado: '500000' })
    const pos = await sesionDe('pos')

    const conteosDeCaja = await listar(pos)
    expect(conteosDeCaja.map((a) => a.cuentaId)).toEqual([cajaMenor])

    const antes = await foto(app, admin)
    const res = await pedir(pos, { method: 'GET', url: `/conteos-de-caja?cuentaId=${cajaMayor}` })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ code: 'FORBIDDEN', resource: 'conteos_de_caja', action: 'ver' })
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
  })

  it('se filtra por cuenta y por estado', async () => {
    await contarLaCaja(admin)
    const p = await pendiente('80000')
    await contarLaCaja(admin, { cuentaId: cajaMayor, contado: '500000' })

    expect((await listar(admin, '?estado=pendiente')).map((a) => a.id)).toEqual([p.id])
    expect((await listar(admin, `?cuentaId=${cajaMayor}`)).map((a) => a.cuentaId)).toEqual([cajaMayor])
  })
})

describe('la base no deja reescribir un conteo de caja', () => {
  it('ni sus columnas de conteo, ni uno ya resuelto, ni borrarlo', async () => {
    const conteo = await pendiente('70000')
    const sql = appSql()
    try {
      const contado = await pgErrorOf(sql`UPDATE conteos_de_caja SET contado = 100000, diferencia = 0 WHERE id = ${conteo.id}`)
      expect(contado.message).toContain('un conteo de caja no se edita')

      const borrar = await pgErrorOf(sql`DELETE FROM conteos_de_caja WHERE id = ${conteo.id}`)
      expect(borrar.code).toBe(PG_ERROR.INSUFFICIENT_PRIVILEGE)

      await rechazar(admin, conteo.id)
      const resuelto = await pgErrorOf(
        sql`UPDATE conteos_de_caja SET nota_de_resolucion = 'otra cosa' WHERE id = ${conteo.id}`,
      )
      expect(resuelto.message).toContain('un conteo de caja resuelto no se modifica')
    } finally {
      await sql.end()
    }

    expect((await listar(admin))[0]).toMatchObject({
      contado: '70000.00',
      estado: 'rechazado',
      notaDeResolucion: 'el conteo se repitió y cuadró',
    })
  })

  it('dos pendientes en la misma caja tampoco entran por fuera del servicio', async () => {
    const conteo = await pendiente('70000')
    const sql = appSql()
    try {
      const error = await pgErrorOf(
        sql`INSERT INTO conteos_de_caja (cuenta_id, contado, saldo_del_libro, diferencia, estado, motivo, ocurrido_el)
            VALUES (${conteo.cuentaId}, 60000, 100000, -40000, 'pendiente', 'otro conteo', ${AYER})`,
      )
      expect(error.code).toBe(PG_ERROR.UNIQUE_VIOLATION)
      expect(error.constraint).toBe('conteos_de_caja_un_pendiente_por_cuenta')
    } finally {
      await sql.end()
    }
  })
})
