import type { FastifyInstance } from 'fastify'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '@/app'
import { closeDb, db } from '@/db/client'
import { proveedores } from '@/db/schema'
import { crearInsumo } from '@/modules/insumos/service'
import { hoyEnLaPlanta } from '@/lib/dia'
import { resetDb } from '@/test/db'
import { type Sesion, cliente, foto, sesionDe, soloSeAgregaronDenegados } from './http'

/**
 * Quién opera la plata — M17, tramo 2 (S5, D1).
 *
 * «Los tres son verdad»: el `admin` opera todo, el `contador` mira sin tocar y
 * el `pos` registra gastos en la caja menor y en ninguna otra. Que el `pos` vea
 * solo esa caja NO es un alcance de la matriz: es un constraint de servicio, y
 * por eso se prueba acá, por las rutas, y no en `matrix.test.ts`.
 */

const HOY = hoyEnLaPlanta()

let app: FastifyInstance
let pedir: ReturnType<typeof cliente>
let admin: Sesion
let cajaMenor: string
let cajaMayor: string
let banco: string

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

  const creado = await pedir(admin, {
    method: 'POST',
    url: '/cuentas',
    payload: { nombre: 'Bancolombia', banco: 'Bancolombia', numero: '123', tipoDeCuentaBancaria: 'ahorros' },
  })
  expect(creado.statusCode).toBe(201)
  banco = creado.json().id

  for (const [cuentaId, monto] of [
    [cajaMenor, '200000'],
    [cajaMayor, '1000000'],
    [banco, '5000000'],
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

const egreso = (cuentaId: string, monto = '30000', extra: object = {}) => ({
  method: 'POST' as const,
  url: '/gastos/egresos',
  payload: {
    cuentaId,
    tipoDeEgreso: 'transporte',
    monto,
    ocurridoEl: HOY,
    concepto: 'el taxi de la planta',
    ...extra,
  },
})

describe('el pos registra gastos en la caja menor', () => {
  it('un egreso en caja menor entra, descuenta y queda a su nombre en la bitácora', async () => {
    const pos = await sesionDe('pos')
    const antes = await foto(app, admin)

    const res = await pedir(pos, egreso(cajaMenor, '45000'))

    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({
      cuentaId: cajaMenor,
      tipo: 'egreso',
      monto: '45000.00',
      efecto: '-45000.00',
      registradoPor: pos.id,
    })

    const despues = await foto(app, admin)
    expect(despues.saldos[cajaMenor]).toBe('155000.00')
    expect(despues.saldos[cajaMayor]).toBe(antes.saldos[cajaMayor])
    expect(despues.saldos[banco]).toBe(antes.saldos[banco])
    expect(despues.ok).toBe(antes.ok + 1)
  })

  it('sin tope: cualquier monto mientras la caja tenga saldo — S5', async () => {
    const pos = await sesionDe('pos')

    const res = await pedir(pos, egreso(cajaMenor, '200000'))

    expect(res.statusCode).toBe(201)
  })

  it('en caja mayor o en el banco es 403, auditado, y no mueve nada', async () => {
    const pos = await sesionDe('pos')

    for (const cuentaId of [cajaMayor, banco]) {
      const antes = await foto(app, admin)

      const res = await pedir(pos, egreso(cuentaId))

      expect(res.statusCode).toBe(403)
      expect(res.json()).toEqual({ code: 'FORBIDDEN', resource: 'gastos', action: 'crear' })

      const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
      expect(denegado).toMatchObject({
        action: 'gastos:crear',
        resource: 'gastos',
        result: 'denied',
        userId: pos.id,
        payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE', cuentaId },
      })
    }
  })

  it('ve solo la caja menor en la lista de cuentas', async () => {
    const pos = await sesionDe('pos')

    for (const url of ['/cuentas', '/cuentas?incluirInactivas=si']) {
      const res = await pedir(pos, { method: 'GET', url })

      expect(res.statusCode).toBe(200)
      expect(res.json()).toHaveLength(1)
      expect(res.json()[0]).toMatchObject({ id: cajaMenor, tipo: 'caja_menor', saldo: '200000.00' })
    }
  })

  it('el libro y el por-tipo le muestran solo la caja menor', async () => {
    await pedir(admin, egreso(cajaMayor, '90000', { tipoDeEgreso: 'nomina', concepto: 'quincena' }))
    await pedir(admin, egreso(banco, '70000', { tipoDeEgreso: 'energia', concepto: 'la luz' }))
    await pedir(admin, egreso(cajaMenor, '10000'))
    const pos = await sesionDe('pos')

    const libro = await pedir(pos, { method: 'GET', url: '/gastos/movimientos?incluirAnulados=si' })
    expect(libro.statusCode).toBe(200)
    expect(libro.json()).toHaveLength(2)
    expect(new Set(libro.json().map((m: { cuentaId: string }) => m.cuentaId))).toEqual(
      new Set([cajaMenor]),
    )

    const filtrado = await pedir(pos, { method: 'GET', url: `/gastos/movimientos?cuentaId=${cajaMenor}` })
    expect(filtrado.statusCode).toBe(200)
    expect(filtrado.json()).toHaveLength(2)

    const porTipo = await pedir(pos, { method: 'GET', url: '/gastos/por-tipo' })
    expect(porTipo.statusCode).toBe(200)
    expect(porTipo.json()).toEqual([{ tipoDeEgreso: 'transporte', total: '10000.00', cuantos: 1 }])
  })

  it('pedir el libro o el por-tipo de otra cuenta es 403 auditado', async () => {
    const pos = await sesionDe('pos')

    for (const url of [
      `/gastos/movimientos?cuentaId=${cajaMayor}`,
      `/gastos/por-tipo?cuentaId=${banco}`,
    ]) {
      const antes = await foto(app, admin)

      const res = await pedir(pos, { method: 'GET', url })

      expect(res.statusCode).toBe(403)
      expect(res.json()).toEqual({ code: 'FORBIDDEN', resource: 'gastos', action: 'ver' })

      const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
      expect(denegado).toMatchObject({
        action: 'gastos:ver',
        resource: 'gastos',
        result: 'denied',
        userId: pos.id,
        payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE' },
      })
    }
  })

  it('no registra ingresos, ni saldos iniciales, ni anula, ni traslada', async () => {
    const pos = await sesionDe('pos')
    const gasto = (await pedir(admin, egreso(cajaMenor))).json()
    const antes = await foto(app, admin)

    const intentos = [
      {
        pedido: {
          method: 'POST' as const,
          url: '/gastos/ingresos',
          /* `aporte_socio` y no un recaudo: ese no entra a mano — RN-GAS-21. */
          payload: { cuentaId: cajaMenor, tipoDeIngreso: 'aporte_socio', monto: '1000', ocurridoEl: HOY, concepto: 'aporte del socio' },
        },
        accion: 'registrar',
      },
      {
        pedido: {
          method: 'POST' as const,
          url: '/gastos/saldo-inicial',
          payload: { cuentaId: cajaMenor, monto: '1000', ocurridoEl: HOY, concepto: 'otra vez el inicial' },
        },
        accion: 'registrar',
      },
      {
        pedido: {
          method: 'POST' as const,
          url: `/gastos/movimientos/${gasto.id}/anulacion`,
          payload: { motivo: 'no fue un taxi, fue un bus' },
        },
        accion: 'anular',
      },
      {
        pedido: {
          method: 'POST' as const,
          url: '/gastos/traslados',
          payload: { cuentaOrigenId: cajaMenor, cuentaDestinoId: cajaMayor, monto: '1000', ocurridoEl: HOY, concepto: 'subir la plata' },
        },
        accion: 'trasladar',
      },
    ]

    for (const { pedido, accion } of intentos) {
      const res = await pedir(pos, pedido)
      expect(res.statusCode, String(pedido.url)).toBe(403)
      expect(res.json()).toEqual({ code: 'FORBIDDEN', resource: 'gastos', action: accion })
    }

    const nuevos = soloSeAgregaronDenegados(antes, await foto(app, admin), intentos.length)
    expect(nuevos.map((d) => d.action).sort()).toEqual(
      ['gastos:anular', 'gastos:registrar', 'gastos:registrar', 'gastos:trasladar'],
    )
  })

  it('un pos que además es admin opera todas las cuentas', async () => {
    const ambos = await sesionDe('pos', 'admin')

    expect((await pedir(ambos, egreso(cajaMayor))).statusCode).toBe(201)
    expect((await pedir(ambos, { method: 'GET', url: '/cuentas' })).json()).toHaveLength(3)
  })
})

describe('el contador mira sin tocar', () => {
  it('ve todas las cuentas, el libro entero y el por-tipo', async () => {
    await pedir(admin, egreso(cajaMayor, '90000', { tipoDeEgreso: 'nomina', concepto: 'quincena' }))
    const contador = await sesionDe('contador')

    const cuentas = await pedir(contador, { method: 'GET', url: '/cuentas' })
    expect(cuentas.statusCode).toBe(200)
    expect(cuentas.json()).toHaveLength(3)

    const libro = await pedir(contador, { method: 'GET', url: '/gastos/movimientos' })
    expect(libro.statusCode).toBe(200)
    expect(libro.json()).toHaveLength(4)

    const deLaMayor = await pedir(contador, { method: 'GET', url: `/gastos/movimientos?cuentaId=${cajaMayor}` })
    expect(deLaMayor.json()).toHaveLength(2)

    const porTipo = await pedir(contador, { method: 'GET', url: '/gastos/por-tipo' })
    expect(porTipo.json()).toEqual([{ tipoDeEgreso: 'nomina', total: '90000.00', cuantos: 1 }])
  })

  it('cada escritura es 403, auditada, y no mueve nada', async () => {
    const contador = await sesionDe('contador')
    const gasto = (await pedir(admin, egreso(cajaMenor))).json()
    const antes = await foto(app, admin)

    const intentos: { pedido: Parameters<typeof pedir>[1]; resource: string; action: string }[] = [
      { pedido: egreso(cajaMenor), resource: 'gastos', action: 'crear' },
      {
        pedido: {
          method: 'POST',
          url: '/gastos/ingresos',
          payload: { cuentaId: cajaMenor, tipoDeIngreso: 'aporte_socio', monto: '1000', ocurridoEl: HOY, concepto: 'un aporte' },
        },
        resource: 'gastos',
        action: 'registrar',
      },
      {
        pedido: {
          method: 'POST',
          url: '/gastos/saldo-inicial',
          payload: { cuentaId: cajaMenor, monto: '1000', ocurridoEl: HOY, concepto: 'otro inicial' },
        },
        resource: 'gastos',
        action: 'registrar',
      },
      {
        pedido: { method: 'POST', url: `/gastos/movimientos/${gasto.id}/anulacion`, payload: { motivo: 'no corresponde a nada' } },
        resource: 'gastos',
        action: 'anular',
      },
      {
        pedido: {
          method: 'POST',
          url: '/gastos/traslados',
          payload: { cuentaOrigenId: cajaMayor, cuentaDestinoId: cajaMenor, monto: '1000', ocurridoEl: HOY, concepto: 'bajar plata' },
        },
        resource: 'gastos',
        action: 'trasladar',
      },
      {
        pedido: {
          method: 'POST',
          url: `/gastos/traslados/${gasto.id}/anulacion`,
          payload: { motivo: 'no corresponde a nada' },
        },
        resource: 'gastos',
        action: 'trasladar',
      },
      {
        pedido: {
          method: 'POST',
          url: '/cuentas',
          payload: { nombre: 'Davivienda', banco: 'Davivienda', numero: '9', tipoDeCuentaBancaria: 'corriente' },
        },
        resource: 'cuentas',
        action: 'crear',
      },
      {
        pedido: { method: 'PATCH', url: `/cuentas/${banco}/estado`, payload: { activa: false } },
        resource: 'cuentas',
        action: 'desactivar',
      },
    ]

    for (const { pedido, resource, action } of intentos) {
      const res = await pedir(contador, pedido)
      expect(res.statusCode, String(pedido.url)).toBe(403)
      expect(res.json()).toEqual({ code: 'FORBIDDEN', resource, action })
    }

    const nuevos = soloSeAgregaronDenegados(antes, await foto(app, admin), intentos.length)
    expect(nuevos.every((d) => d.userId === contador.id)).toBe(true)
  })
})

describe('el seller no toca nada de M17', () => {
  it('ni leer ni escribir: 403 auditado y nada se mueve', async () => {
    const seller = await sesionDe('seller')
    const antes = await foto(app, admin)

    const intentos = [
      { pedido: { method: 'GET' as const, url: '/cuentas' }, resource: 'cuentas', action: 'ver' },
      { pedido: { method: 'GET' as const, url: '/gastos/movimientos' }, resource: 'gastos', action: 'ver' },
      { pedido: { method: 'GET' as const, url: '/gastos/por-tipo' }, resource: 'gastos', action: 'ver' },
      { pedido: egreso(cajaMenor), resource: 'gastos', action: 'crear' },
    ]

    for (const { pedido, resource, action } of intentos) {
      const res = await pedir(seller, pedido)
      expect(res.statusCode, String(pedido.url)).toBe(403)
      expect(res.json()).toEqual({ code: 'FORBIDDEN', resource, action })
    }

    soloSeAgregaronDenegados(antes, await foto(app, admin), intentos.length)
  })
})

describe('el admin sigue operando todo', () => {
  it('ingreso y saldo inicial van bajo `gastos:registrar` en la bitácora', async () => {
    const ingreso = await pedir(admin, {
      method: 'POST',
      url: '/gastos/ingresos',
      payload: { cuentaId: cajaMayor, tipoDeIngreso: 'aporte_socio', monto: '50000', ocurridoEl: HOY, concepto: 'aporte del socio' },
    })
    expect(ingreso.statusCode).toBe(201)

    const bitacora = await pedir(admin, { method: 'GET', url: '/audit?action=gastos:registrar&limite=200' })
    const filas = bitacora.json().filas as { payload: { operacion: string } }[]

    // Tres saldos iniciales del `beforeEach` y el ingreso.
    expect(filas.map((f) => f.payload.operacion).sort()).toEqual([
      'ingreso',
      'saldo_inicial',
      'saldo_inicial',
      'saldo_inicial',
    ])
  })
})

/**
 * Las compras también mueven plata — RN-GAS-11. Si el `pos` pudiera pagar una
 * compra desde la caja mayor o el banco, la restricción de D1 sería solo de
 * `/gastos/egresos` y no de la plata: cualquier ruta que escribe en el libro
 * tiene que respetar el mismo alcance (hallazgo B1 del verificador).
 */
describe('el pos y las compras', () => {
  let proveedorId: string
  let insumoId: string

  beforeEach(async () => {
    const [p] = await db.insert(proveedores).values({ nombre: 'Plásticos del Caribe' }).returning()
    proveedorId = p!.id
    insumoId = (
      await crearInsumo(
        { codigo: 'TAPA', nombre: 'Tapa', minimo: 200 },
        { userId: null, rolEjercido: ['admin'], requestId: 'req-de-prueba' },
      )
    ).id
  })

  const compra = (extra: object) => ({
    method: 'POST' as const,
    url: '/compras',
    payload: { proveedorId, lineas: [{ insumoId, cantidad: 1, costoUnitario: '1000.00' }], ...extra },
  })

  it('paga una compra de contado desde la caja menor, como antes', async () => {
    const pos = await sesionDe('pos')
    const r = await pedir(pos, compra({ medioDePago: 'efectivo', cuentaId: cajaMenor }))
    expect(r.statusCode).toBe(201)
  })

  it('no paga una compra de contado desde la caja mayor ni ve su saldo', async () => {
    const pos = await sesionDe('pos')
    const antes = await foto(app, admin)

    const r = await pedir(pos, compra({ medioDePago: 'efectivo', cuentaId: cajaMayor }))

    expect(r.statusCode).toBe(403)
    expect(r.body).not.toMatch(/tiene \d/)
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
  })

  it('no paga una compra a crédito desde el banco', async () => {
    const credito = await pedir(admin, compra({ medioDePago: 'credito', venceEl: HOY }))
    expect(credito.statusCode).toBe(201)
    const pos = await sesionDe('pos')
    const antes = await foto(app, admin)

    const r = await pedir(pos, {
      method: 'POST',
      url: `/compras/${credito.json().compra.id}/pago`,
      payload: { cuentaId: banco },
    })

    expect(r.statusCode).toBe(403)
    expect(r.body).not.toMatch(/tiene \d/)
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
  })
})
