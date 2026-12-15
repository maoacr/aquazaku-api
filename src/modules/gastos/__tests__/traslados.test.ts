import type { FastifyInstance } from 'fastify'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '@/app'
import { closeDb } from '@/db/client'
import { hoyEnLaPlanta } from '@/lib/dia'
import { resetDb } from '@/test/db'
import { type Sesion, cliente, foto, sesionDe, soloSeAgregaronDenegados } from './http'

/**
 * Traslados entre cuentas — M17, tramo 2 (S2, D2).
 *
 * Un traslado son dos filas que suman cero: la salida de una cuenta y la entrada
 * en otra. Lo que se prueba acá es que nunca exista una sin la otra —ni al
 * escribirlas ni al anularlas— y que ninguna de las dos cuentas quede en
 * negativo por el camino (RN-GAS-03).
 */

const HOY = hoyEnLaPlanta()
const AYER = (() => {
  const d = new Date(`${HOY}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
})()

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

  const res = await pedir(admin, {
    method: 'POST',
    url: '/gastos/saldo-inicial',
    payload: { cuentaId: cajaMayor, monto: '1000000', ocurridoEl: AYER, concepto: 'lo que había en la caja fuerte' },
  })
  expect(res.statusCode).toBe(201)
})

afterAll(async () => {
  await app?.close()
  await closeDb()
})

const trasladar = (datos: Partial<Record<string, string>> = {}) =>
  pedir(admin, {
    method: 'POST',
    url: '/gastos/traslados',
    payload: {
      cuentaOrigenId: cajaMayor,
      cuentaDestinoId: cajaMenor,
      monto: '300000',
      ocurridoEl: AYER,
      concepto: 'bajar plata para la semana',
      ...datos,
    },
  })

const anularTraslado = (trasladoId: string, motivo = 'se cargó a la caja equivocada') =>
  pedir(admin, { method: 'POST', url: `/gastos/traslados/${trasladoId}/anulacion`, payload: { motivo } })

describe('un traslado escribe las dos patas a la vez', () => {
  it('sale de una, entra en la otra, con el mismo traslado y la contraparte', async () => {
    const antes = await foto(app, admin)

    const res = await trasladar()

    expect(res.statusCode).toBe(201)
    const { trasladoId, salida, entrada } = res.json()
    expect(trasladoId).toMatch(/^[0-9a-f-]{36}$/)
    expect(salida).toMatchObject({
      cuentaId: cajaMayor,
      tipo: 'traslado_salida',
      monto: '300000.00',
      efecto: '-300000.00',
      ocurridoEl: AYER,
      concepto: 'bajar plata para la semana',
      trasladoId,
      cuentaContraparteId: cajaMenor,
      registradoPor: admin.id,
      anulado: false,
    })
    expect(entrada).toMatchObject({
      cuentaId: cajaMenor,
      tipo: 'traslado_entrada',
      monto: '300000.00',
      efecto: '300000.00',
      ocurridoEl: AYER,
      trasladoId,
      cuentaContraparteId: cajaMayor,
      registradoPor: admin.id,
      anulado: false,
    })

    const despues = await foto(app, admin)
    expect(despues.saldos[cajaMayor]).toBe('700000.00')
    expect(despues.saldos[cajaMenor]).toBe('300000.00')
    expect(despues.movimientos).toHaveLength(antes.movimientos.length + 2)
    // UNA fila por operación, no una por pata.
    expect(despues.ok).toBe(antes.ok + 1)
    expect(despues.denegados).toHaveLength(antes.denegados.length)
  })

  it('el libro muestra las dos patas con su traslado y su contraparte', async () => {
    const { trasladoId } = (await trasladar()).json()

    const libro = await pedir(admin, { method: 'GET', url: '/gastos/movimientos' })
    const patas = (libro.json() as { trasladoId: string | null; cuentaContraparteId: string | null; tipo: string }[])
      .filter((m) => m.trasladoId === trasladoId)

    expect(patas.map((p) => [p.tipo, p.cuentaContraparteId]).sort()).toEqual([
      ['traslado_entrada', cajaMayor],
      ['traslado_salida', cajaMenor],
    ])

    const inicial = (libro.json() as { tipo: string; trasladoId: string | null; cuentaContraparteId: string | null }[])
      .find((m) => m.tipo === 'saldo_inicial')!
    expect(inicial.trasladoId).toBeNull()
    expect(inicial.cuentaContraparteId).toBeNull()
  })

  it('la bitácora dice las dos cuentas, el monto, la fecha y los dos saldos que quedaron', async () => {
    const { trasladoId } = (await trasladar()).json()

    const res = await pedir(admin, { method: 'GET', url: '/audit?action=gastos:trasladar' })
    const filas = res.json().filas

    expect(filas).toHaveLength(1)
    expect(filas[0]).toMatchObject({
      resource: 'gastos',
      resourceId: trasladoId,
      result: 'ok',
      userId: admin.id,
      payload: {
        operacion: 'traslado',
        trasladoId,
        cuentaOrigenId: cajaMayor,
        cuentaOrigen: 'Caja mayor',
        cuentaDestinoId: cajaMenor,
        cuentaDestino: 'Caja menor',
        monto: '300000.00',
        ocurridoEl: AYER,
        concepto: 'bajar plata para la semana',
        saldoOrigenResultante: '700000.00',
        saldoDestinoResultante: '300000.00',
      },
    })
  })

  it('trasladar exactamente el saldo deja el origen en cero', async () => {
    const res = await trasladar({ monto: '1000000' })

    expect(res.statusCode).toBe(201)
    expect((await foto(app, admin)).saldos[cajaMayor]).toBe('0.00')
  })
})

describe('lo que un traslado no puede hacer', () => {
  const casos: [string, () => Promise<Partial<Record<string, string>>>, number, string][] = [
    ['a la misma cuenta', async () => ({ cuentaDestinoId: cajaMayor }), 422, 'TRASLADO_A_LA_MISMA_CUENTA'],
    ['más de lo que hay en el origen', async () => ({ monto: '1000000.01' }), 422, 'SALDO_INSUFICIENTE'],
    [
      'hacia una cuenta inactiva',
      async () => {
        const banco = (
          await pedir(admin, {
            method: 'POST',
            url: '/cuentas',
            payload: { nombre: 'Banco cerrado', banco: 'Banco', numero: '1', tipoDeCuentaBancaria: 'ahorros' },
          })
        ).json().id
        expect(
          (await pedir(admin, { method: 'PATCH', url: `/cuentas/${banco}/estado`, payload: { activa: false } })).statusCode,
        ).toBe(200)
        return { cuentaDestinoId: banco }
      },
      422,
      'CUENTA_INACTIVA',
    ],
    ['con fecha futura', async () => ({ ocurridoEl: '2999-01-01' }), 422, 'FECHA_FUTURA'],
    ['de monto cero', async () => ({ monto: '0' }), 422, 'MONTO_INVALIDO'],
  ]

  for (const [nombre, preparar, status, code] of casos) {
    it(`no se traslada ${nombre}: ${code}, y nada se mueve`, async () => {
      const datos = await preparar()
      const antes = await foto(app, admin)

      const res = await trasladar(datos)

      expect(res.statusCode).toBe(status)
      expect(res.json().code).toBe(code)
      expect(typeof res.json().mensaje).toBe('string')

      const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
      expect(denegado).toMatchObject({ action: 'gastos:trasladar', result: 'denied', payload: { motivo: code } })
    })
  }

  it('sin concepto ni cuentas válidas es 400 y no llega al servicio', async () => {
    const antes = await foto(app, admin)

    const res = await trasladar({ cuentaOrigenId: 'no-es-un-uuid', concepto: '' })

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('VALIDATION_ERROR')
    soloSeAgregaronDenegados(antes, await foto(app, admin), 0)
  })
})

describe('un traslado se anula entero', () => {
  it('las dos patas quedan anuladas con el motivo y los saldos vuelven', async () => {
    const { trasladoId, salida, entrada } = (await trasladar()).json()
    const antes = await foto(app, admin)

    const res = await anularTraslado(trasladoId)

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      trasladoId,
      salida: { id: salida.id, anulado: true, efecto: '0.00', motivoAnulacion: 'se cargó a la caja equivocada' },
      entrada: { id: entrada.id, anulado: true, efecto: '0.00', motivoAnulacion: 'se cargó a la caja equivocada' },
    })

    const despues = await foto(app, admin)
    expect(despues.saldos[cajaMayor]).toBe('1000000.00')
    expect(despues.saldos[cajaMenor]).toBe('0.00')
    expect(despues.movimientos).toHaveLength(antes.movimientos.length)
    expect(despues.ok).toBe(antes.ok + 1)

    const bitacora = await pedir(admin, { method: 'GET', url: '/audit?action=gastos:trasladar' })
    expect(bitacora.json().filas[0]).toMatchObject({
      resourceId: trasladoId,
      payload: {
        operacion: 'anulacion_de_traslado',
        trasladoId,
        motivo: 'se cargó a la caja equivocada',
        cuentaOrigenId: cajaMayor,
        cuentaDestinoId: cajaMenor,
        monto: '300000.00',
        ocurridoEl: AYER,
        saldoOrigenResultante: '1000000.00',
        saldoDestinoResultante: '0.00',
      },
    })

    // Fuera del libro por defecto, como todo anulado.
    const libro = await pedir(admin, { method: 'GET', url: '/gastos/movimientos' })
    expect(libro.json().some((m: { trasladoId: string | null }) => m.trasladoId === trasladoId)).toBe(false)
  })

  it('si el destino ya gastó la plata, no se anula: 422 y nada se mueve', async () => {
    const { trasladoId } = (await trasladar()).json()
    const gasto = await pedir(admin, {
      method: 'POST',
      url: '/gastos/egresos',
      payload: { cuentaId: cajaMenor, tipoDeEgreso: 'repuesto', monto: '200000', ocurridoEl: HOY, concepto: 'una bomba nueva' },
    })
    expect(gasto.statusCode).toBe(201)
    const antes = await foto(app, admin)

    const res = await anularTraslado(trasladoId)

    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('ANULAR_DEJARIA_SALDO_NEGATIVO')
    expect(res.json().mensaje).toContain('Caja menor')
    const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect(denegado).toMatchObject({
      action: 'gastos:trasladar',
      payload: { motivo: 'ANULAR_DEJARIA_SALDO_NEGATIVO', resourceId: trasladoId },
    })
  })

  it('un traslado anulado no se vuelve a anular', async () => {
    const { trasladoId } = (await trasladar()).json()
    expect((await anularTraslado(trasladoId)).statusCode).toBe(200)
    const antes = await foto(app, admin)

    const res = await anularTraslado(trasladoId, 'segunda vez, no corresponde')

    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe('TRASLADO_YA_ANULADO')
    soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
  })

  it('una pata sola no se anula por la ruta de movimientos: 409, y nada se mueve', async () => {
    const { trasladoId, salida, entrada } = (await trasladar()).json()

    for (const pata of [salida, entrada]) {
      const antes = await foto(app, admin)

      const res = await pedir(admin, {
        method: 'POST',
        url: `/gastos/movimientos/${pata.id}/anulacion`,
        payload: { motivo: 'quiero anular solo esta pata' },
      })

      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('TRASLADO_NO_SE_ANULA_A_MEDIAS')
      expect(res.json().mensaje).toContain(`/gastos/traslados/${trasladoId}/anulacion`)
      soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    }
  })

  it('un traslado que no existe es 404', async () => {
    const res = await anularTraslado('00000000-0000-4000-8000-000000000000')

    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('TRASLADO_NO_ENCONTRADO')
  })

  it('sin motivo suficiente es 400 y no se anula nada', async () => {
    const { trasladoId } = (await trasladar()).json()
    const antes = await foto(app, admin)

    const res = await anularTraslado(trasladoId, 'error')

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('VALIDATION_ERROR')
    soloSeAgregaronDenegados(antes, await foto(app, admin), 0)
  })
})
