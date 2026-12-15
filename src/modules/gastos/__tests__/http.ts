import type { FastifyInstance, InjectOptions } from 'fastify'
import { expect } from 'vitest'
import type { Role } from '@/modules/authz/matrix'
import { usuarioAutenticado } from '@/test/fixtures'

/**
 * Lo que comparten los tests HTTP de gastos — M17, tramo 2.
 *
 * Todo pasa por las rutas, también la «foto» con la que se comprueba que un
 * pedido rechazado no movió nada: saldos, libro y bitácora se leen como los lee
 * la pantalla, no mirando las tablas.
 */

export interface Sesion {
  id: string
  cookie: string
}

export async function sesionDe(...roles: Role[]): Promise<Sesion> {
  const { usuario, cookie } = await usuarioAutenticado(...roles)
  return { id: usuario.id, cookie }
}

export function cliente(app: FastifyInstance) {
  return (sesion: Sesion, pedido: Omit<InjectOptions, 'headers'>) =>
    app.inject({ ...pedido, headers: { cookie: sesion.cookie } })
}

export interface FilaDeBitacora {
  action: string
  resource: string | null
  resourceId: string | null
  result: 'ok' | 'denied'
  userId: string | null
  payload: Record<string, unknown> | null
}

export interface Foto {
  saldos: Record<string, string>
  /** `tieneComprobante` va en la foto: un adjunto rechazado tampoco queda (D5). */
  movimientos: { id: string; anulado: boolean; efecto: string; tieneComprobante: boolean }[]
  ok: number
  denegados: FilaDeBitacora[]
}

/**
 * Todo lo que un pedido podría haber cambiado, leído por la API como `admin`.
 *
 * La bitácora se lee por recurso: `GET /audit` deja su propia fila
 * (`auditoria:ver`), y filtrando por `gastos` y `cuentas` esa fila no se cuenta.
 */
export async function foto(app: FastifyInstance, admin: Sesion): Promise<Foto> {
  const pedir = cliente(app)

  const cuentas = await pedir(admin, { method: 'GET', url: '/cuentas?incluirInactivas=si' })
  expect(cuentas.statusCode).toBe(200)

  const movimientos = await pedir(admin, {
    method: 'GET',
    url: '/gastos/movimientos?incluirAnulados=si',
  })
  expect(movimientos.statusCode).toBe(200)

  const bitacora: FilaDeBitacora[] = []
  for (const resource of ['gastos', 'cuentas', 'conteos_de_caja', 'compras']) {
    const res = await pedir(admin, { method: 'GET', url: `/audit?resource=${resource}&limite=200` })
    expect(res.statusCode).toBe(200)
    bitacora.push(...(res.json().filas as FilaDeBitacora[]))
  }

  return {
    saldos: Object.fromEntries(
      (cuentas.json() as { id: string; saldo: string }[]).map((c) => [c.id, c.saldo]),
    ),
    movimientos: (
      movimientos.json() as { id: string; anulado: boolean; efecto: string; tieneComprobante: boolean }[]
    )
      .map((m) => ({ id: m.id, anulado: m.anulado, efecto: m.efecto, tieneComprobante: m.tieneComprobante }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    ok: bitacora.filter((f) => f.result === 'ok').length,
    denegados: bitacora.filter((f) => f.result === 'denied'),
  }
}

/**
 * Un pedido rechazado no movió plata, no escribió en el libro y no dejó filas
 * `ok`: lo único nuevo son los `denied` esperados.
 */
export function soloSeAgregaronDenegados(antes: Foto, despues: Foto, cuantos: number): FilaDeBitacora[] {
  expect(despues.saldos).toEqual(antes.saldos)
  expect(despues.movimientos).toEqual(antes.movimientos)
  expect(despues.ok).toBe(antes.ok)
  expect(despues.denegados).toHaveLength(antes.denegados.length + cuantos)

  /* Cada fila de `/audit` trae su `id`, así que dos denegados iguales no se
   * confunden al comparar contra los que ya estaban. */
  const viejos = new Set(antes.denegados.map((d) => JSON.stringify(d)))
  return despues.denegados.filter((d) => !viejos.has(JSON.stringify(d)))
}
