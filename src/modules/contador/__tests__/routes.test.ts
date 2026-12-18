import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '@/app'
import { hoyEnLaPlanta } from '@/lib/dia'
import { closeDb, db } from '@/db/client'
import { clientes, cobros } from '@/db/schema'
import type { Role } from '@/modules/authz/matrix'
import { resetDb } from '@/test/db'
import { usuarioAutenticado } from '@/test/fixtures'

let app: FastifyInstance
let contador: { cookie: string }
let clienteId: string

beforeEach(async () => {
  await resetDb()
  app = await buildApp()
  await app.ready()
  contador = await usuarioAutenticado('contador')

  const [c] = await db
    .insert(clientes)
    .values({ nombreLibre: 'Panadería del Centro', tipoDocumento: 'NIT', numeroDocumento: '900456789' })
    .returning()
  clienteId = c!.id
})

afterAll(async () => {
  await app?.close()
  await closeDb()
})

const como = async (rol: Role, pedido: Omit<InjectOptions, 'headers'>) => {
  const usuario = await usuarioAutenticado(rol)
  return app.inject({ ...pedido, headers: { cookie: usuario.cookie } })
}

const comoContador = (pedido: Omit<InjectOptions, 'headers'>) =>
  app.inject({ ...pedido, headers: { cookie: contador.cookie } })

const HOY = new Date().toISOString().slice(0, 10)

/**
 * La caja del día — RN-GAS-21.
 *
 * Lo que se prueba acá es la PUERTA, no la cuenta: que el día opcional lo ponga
 * el servidor, que un día mal escrito no entre, y que el `pos` no pase. Lo que
 * suma cada lado vive en `caja-del-dia.test.ts`.
 */
describe('GET /reportes/caja-del-dia', () => {
  it('sin parámetro contesta por hoy', async () => {
    const res = await comoContador({ method: 'GET', url: '/reportes/caja-del-dia' })

    expect(res.statusCode).toBe(200)
    /*
     * Contra el día de la PLANTA, no contra el `HOY` en UTC de más arriba: pasadas
     * las 19:00 de Bogotá los dos difieren, y el reporte tiene que contestar por
     * el día del negocio. Comparar contra UTC haría que este test se ponga rojo
     * todas las noches.
     */
    expect(res.json().dia).toBe(hoyEnLaPlanta())
  })

  it('acepta el día que se le pida', async () => {
    const res = await comoContador({
      method: 'GET',
      url: '/reportes/caja-del-dia?dia=2026-03-04',
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().dia).toBe('2026-03-04')
  })

  /*
   * Un día mal escrito tiene que rebotar con 400 y no caer en «no hubo nada».
   * Un vacío plausible es peor que un error: se lee como una respuesta.
   */
  it('rechaza un día que no es una fecha', async () => {
    const res = await comoContador({ method: 'GET', url: '/reportes/caja-del-dia?dia=ayer' })

    expect(res.statusCode).toBe(400)
  })

  it('el pos no la ve: muestra la plata del negocio', async () => {
    const res = await como('pos', { method: 'GET', url: '/reportes/caja-del-dia' })

    expect(res.statusCode).toBe(403)
  })
})

describe('el extracto', () => {
  it('el contador lo consulta con su rango', async () => {
    await db.insert(cobros).values({ clienteId, monto: '80000.00', medioDePago: 'efectivo' })

    const res = await comoContador({
      method: 'GET',
      url: `/reportes/extracto?desde=2026-01-01&hasta=${HOY}`,
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().movimientos).toHaveLength(1)
    expect(res.json().totales.caja.entradas).toBe('80000.00')
  })

  it('filtra por tipo, separados por coma', async () => {
    await db.insert(cobros).values({ clienteId, monto: '80000.00', medioDePago: 'efectivo' })

    const res = await comoContador({
      method: 'GET',
      url: `/reportes/extracto?desde=2026-01-01&hasta=${HOY}&tipos=compra`,
    })

    expect(res.json().movimientos).toHaveLength(0)
  })

  /*
   * Un tipo inventado no rompería nada —el filtro no lo encontraría— pero
   * devolvería un extracto vacío que se lee como «no hubo movimientos». Esa
   * respuesta plausible y falsa es lo que el esquema evita.
   */
  it('un tipo que no existe se rechaza, en vez de devolver vacío', async () => {
    const res = await comoContador({
      method: 'GET',
      url: `/reportes/extracto?desde=2026-01-01&hasta=${HOY}&tipos=inventado`,
    })

    expect(res.statusCode).toBe(400)
  })

  it('un rango al revés responde 422 y explica por qué', async () => {
    const res = await comoContador({
      method: 'GET',
      url: '/reportes/extracto?desde=2026-08-31&hasta=2026-08-01',
    })

    expect(res.statusCode).toBe(422)
    expect(res.json().mensaje).toContain('al revés')
  })

  it('sin rango no hay extracto: el esquema lo frena', async () => {
    expect((await comoContador({ method: 'GET', url: '/reportes/extracto' })).statusCode).toBe(400)
  })
})

/**
 * ── El `pos` NO ve la plata del negocio ─────────────────────────────────────
 *
 * La matriz distingue `reportes:operativos` de `reportes:financieros` desde M0,
 * y esa distinción existe justamente para esto: quien atiende el mostrador
 * necesita datos de operación, no el total facturado del mes ni quién debe
 * cuánto.
 */
describe('quién puede mirar', () => {
  it('el `pos` no ve el extracto', async () => {
    const res = await como('pos', {
      method: 'GET',
      url: `/reportes/extracto?desde=2026-01-01&hasta=${HOY}`,
    })

    expect(res.statusCode).toBe(403)
  })

  it('ni la cartera', async () => {
    expect((await como('pos', { method: 'GET', url: '/reportes/cartera' })).statusCode).toBe(403)
  })

  it('el `seller` tampoco', async () => {
    expect((await como('seller', { method: 'GET', url: '/reportes/cartera' })).statusCode).toBe(403)
  })

  it('el `admin` sí: es el dueño del negocio', async () => {
    expect((await como('admin', { method: 'GET', url: '/reportes/cartera' })).statusCode).toBe(200)
  })
})

describe('la cartera', () => {
  it('sin deuda viene vacía, y eso no es un error', async () => {
    const res = await comoContador({ method: 'GET', url: '/reportes/cartera' })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([])
  })
})

describe('el resumen mensual', () => {
  it('devuelve una fila por mes del rango', async () => {
    const res = await comoContador({
      method: 'GET',
      url: '/reportes/mensual?desde=2026-06&hasta=2026-08',
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().map((m: { mes: string }) => m.mes)).toEqual(['2026-06', '2026-07', '2026-08'])
  })

  /*
   * Una fecha completa daría un mes PARCIAL con pinta de mes entero, y esa
   * comparación falsa no la detecta nadie. El esquema la frena en la puerta.
   */
  it('una fecha completa se rechaza: el resumen va por meses', async () => {
    const res = await comoContador({
      method: 'GET',
      url: '/reportes/mensual?desde=2026-06-15&hasta=2026-08',
    })

    expect(res.statusCode).toBe(400)
  })

  it('un rango al revés responde 422', async () => {
    const res = await comoContador({
      method: 'GET',
      url: '/reportes/mensual?desde=2026-08&hasta=2026-06',
    })

    expect(res.statusCode).toBe(422)
  })

  it('el `pos` no lo ve: son montos del negocio', async () => {
    const res = await como('pos', {
      method: 'GET',
      url: '/reportes/mensual?desde=2026-06&hasta=2026-08',
    })

    expect(res.statusCode).toBe(403)
  })
})

/**
 * Unidades vendidas por producto.
 *
 * Acá se prueba la CAPA HTTP: permisos, validación de forma y traducción del
 * error de negocio. La agregación —qué cuenta, qué no, y en qué zona se corta
 * el día— vive probada en `ventas-por-producto.test.ts`, que es donde puede
 * sembrar ventas, líneas y lotes sin armar media app.
 */
describe('las unidades vendidas por producto', () => {
  const RANGO = 'desde=2026-06-01&hasta=2026-06-30'

  it('el contador lo consulta y sin ventas viene vacío, que no es un error', async () => {
    const res = await comoContador({
      method: 'GET',
      url: `/reportes/ventas-por-producto?${RANGO}`,
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([])
  })

  it('un rango al revés responde 422 y explica por qué', async () => {
    const res = await comoContador({
      method: 'GET',
      url: '/reportes/ventas-por-producto?desde=2026-06-30&hasta=2026-06-01',
    })

    expect(res.statusCode).toBe(422)
    expect(res.json().mensaje).toContain('al revés')
  })

  it('sin rango no hay reporte: el esquema lo frena', async () => {
    expect(
      (await comoContador({ method: 'GET', url: '/reportes/ventas-por-producto' })).statusCode,
    ).toBe(400)
  })

  it('una fecha con otro formato no pasa', async () => {
    expect(
      (
        await comoContador({
          method: 'GET',
          url: '/reportes/ventas-por-producto?desde=01-06-2026&hasta=2026-06-30',
        })
      ).statusCode,
    ).toBe(400)
  })

  /*
   * Va bajo `reportes:financieros` y no bajo `operativos` porque devuelve
   * MONTO además de unidades. El `pos` tiene `operativos` en preparación y no
   * debería ver la plata del negocio — misma línea que el extracto.
   */
  it('el `pos` no lo ve: trae montos, no solo unidades', async () => {
    expect(
      (await como('pos', { method: 'GET', url: `/reportes/ventas-por-producto?${RANGO}` }))
        .statusCode,
    ).toBe(403)
  })

  it('el `seller` tampoco', async () => {
    expect(
      (await como('seller', { method: 'GET', url: `/reportes/ventas-por-producto?${RANGO}` }))
        .statusCode,
    ).toBe(403)
  })

  it('el `admin` sí: es el dueño del negocio', async () => {
    expect(
      (await como('admin', { method: 'GET', url: `/reportes/ventas-por-producto?${RANGO}` }))
        .statusCode,
    ).toBe(200)
  })
})
