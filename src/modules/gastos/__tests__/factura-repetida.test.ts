import type { FastifyInstance } from 'fastify'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '@/app'
import { closeDb } from '@/db/client'
import { hoyEnLaPlanta } from '@/lib/dia'
import { resetDb } from '@/test/db'
import { type Sesion, cliente, foto, sesionDe, soloSeAgregaronDenegados } from './http'

/**
 * Factura repetida — M17, tramo 2 (S4, D5, A3).
 *
 * Avisar, no bloquear: el mismo número de factura en otro egreso sin anular
 * devuelve 409 con los que coinciden, y reenviar confirmando lo registra y deja
 * la confirmación en la bitácora.
 */

const HOY = hoyEnLaPlanta()

let app: FastifyInstance
let pedir: ReturnType<typeof cliente>
let admin: Sesion
let cajaMenor: string
let cajaMayor: string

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
    [cajaMenor, '200000'],
    [cajaMayor, '1000000'],
  ] as const) {
    const res = await pedir(admin, {
      method: 'POST',
      url: '/gastos/saldo-inicial',
      payload: { cuentaId, monto, ocurridoEl: HOY, concepto: 'lo que había al empezar' },
    })
    expect(res.statusCode).toBe(201)
  }
})

afterAll(async () => {
  await app?.close()
  await closeDb()
})

const egreso = (sesion: Sesion, cuentaId: string, extra: object = {}) =>
  pedir(sesion, {
    method: 'POST',
    url: '/gastos/egresos',
    payload: {
      cuentaId,
      tipoDeEgreso: 'repuesto',
      monto: '40000',
      ocurridoEl: HOY,
      concepto: 'empaque de la llenadora',
      ...extra,
    },
  })

const filasDeEgreso = async () => {
  const res = await pedir(admin, { method: 'GET', url: '/audit?action=gastos:crear&limite=200' })
  return (res.json().filas as { result: string; resourceId: string; payload: Record<string, unknown> }[]).filter(
    (f) => f.result === 'ok',
  )
}

describe('el mismo número de factura avisa', () => {
  it('409 FACTURA_REPETIDA con las coincidencias, y no mueve nada', async () => {
    const primero = await egreso(admin, cajaMayor, { numeroDeFactura: ' fe 12 ' })
    expect(primero.statusCode).toBe(201)

    const antes = await foto(app, admin)
    const res = await egreso(admin, cajaMenor, { numeroDeFactura: 'FE12' })

    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({
      code: 'FACTURA_REPETIDA',
      mensaje: expect.any(String),
      coincidencias: [
        {
          id: primero.json().id,
          ocurridoEl: HOY,
          monto: '40000.00',
          cuenta: 'Caja mayor',
          tipoDeEgreso: 'repuesto',
        },
      ],
    })

    const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect(denegado).toMatchObject({
      action: 'gastos:crear',
      resource: 'gastos',
      result: 'denied',
      payload: { motivo: 'FACTURA_REPETIDA' },
    })
  })

  it('confirmando entra, descuenta y la bitácora guarda la confirmación', async () => {
    const primero = await egreso(admin, cajaMayor, { numeroDeFactura: 'FE-77' })
    expect(primero.statusCode).toBe(201)

    const antes = await foto(app, admin)
    const res = await egreso(admin, cajaMayor, { numeroDeFactura: 'fe-77', confirmarFacturaRepetida: true })

    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ numeroDeFactura: 'fe-77', monto: '40000.00' })

    const despues = await foto(app, admin)
    expect(despues.saldos[cajaMayor]).toBe('920000.00')
    expect(despues.ok).toBe(antes.ok + 1)
    expect(despues.denegados).toEqual(antes.denegados)

    const fila = (await filasDeEgreso()).find((f) => f.resourceId === res.json().id)
    expect(fila!.payload).toMatchObject({
      facturaRepetidaConfirmada: true,
      coincidencias: [primero.json().id],
    })

    /* La primera no llevó la marca. */
    const delPrimero = (await filasDeEgreso()).find((f) => f.resourceId === primero.json().id)
    expect(delPrimero!.payload).not.toHaveProperty('facturaRepetidaConfirmada')
  })

  it('un egreso anulado no cuenta', async () => {
    const primero = await egreso(admin, cajaMayor, { numeroDeFactura: 'FE12' })
    const anulado = await pedir(admin, {
      method: 'POST',
      url: `/gastos/movimientos/${primero.json().id}/anulacion`,
      payload: { motivo: 'se cargó en la cuenta equivocada' },
    })
    expect(anulado.statusCode).toBe(200)

    const res = await egreso(admin, cajaMayor, { numeroDeFactura: 'fe 12' })

    expect(res.statusCode).toBe(201)
    const fila = (await filasDeEgreso()).find((f) => f.resourceId === res.json().id)
    expect(fila!.payload).not.toHaveProperty('facturaRepetidaConfirmada')
  })

  it('sin número de factura no hay aviso', async () => {
    expect((await egreso(admin, cajaMayor)).statusCode).toBe(201)
    expect((await egreso(admin, cajaMayor)).statusCode).toBe(201)
  })

  it('confirmar sin que haya coincidencias no deja marca', async () => {
    const res = await egreso(admin, cajaMayor, { numeroDeFactura: 'UNICA-1', confirmarFacturaRepetida: true })

    expect(res.statusCode).toBe(201)
    const fila = (await filasDeEgreso()).find((f) => f.resourceId === res.json().id)
    expect(fila!.payload).not.toHaveProperty('facturaRepetidaConfirmada')
  })
})

describe('el pos solo ve las coincidencias de su caja', () => {
  it('las de la caja mayor no viajan; las de la caja menor sí', async () => {
    const pos = await sesionDe('pos')
    const enLaMayor = await egreso(admin, cajaMayor, { numeroDeFactura: 'FE9' })
    const enLaMenor = await egreso(admin, cajaMenor, { numeroDeFactura: 'FE9' , confirmarFacturaRepetida: true })
    expect(enLaMayor.statusCode).toBe(201)
    expect(enLaMenor.statusCode).toBe(201)

    const res = await egreso(pos, cajaMenor, { numeroDeFactura: 'fe9' })

    expect(res.statusCode).toBe(409)
    const cuerpo = res.json()
    expect(cuerpo.code).toBe('FACTURA_REPETIDA')
    expect(cuerpo.coincidencias).toEqual([
      expect.objectContaining({ id: enLaMenor.json().id, cuenta: 'Caja menor' }),
    ])
    expect(JSON.stringify(cuerpo)).not.toContain(enLaMayor.json().id)
    expect(JSON.stringify(cuerpo)).not.toContain('Caja mayor')
  })

  it('si solo coincide en otra cuenta, avisa sin decir dónde', async () => {
    const pos = await sesionDe('pos')
    const enLaMayor = await egreso(admin, cajaMayor, { numeroDeFactura: 'FE10' })

    const res = await egreso(pos, cajaMenor, { numeroDeFactura: 'FE10' })

    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ code: 'FACTURA_REPETIDA', mensaje: expect.any(String), coincidencias: [] })
    expect(JSON.stringify(res.json())).not.toContain(enLaMayor.json().id)
    expect(res.json().mensaje).not.toContain('Caja mayor')

    const confirmado = await egreso(pos, cajaMenor, { numeroDeFactura: 'FE10', confirmarFacturaRepetida: true })
    expect(confirmado.statusCode).toBe(201)
  })
})
