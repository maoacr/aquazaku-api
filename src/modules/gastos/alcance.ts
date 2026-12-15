import { and, eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { cuentasDeDinero } from '@/db/schema'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { auditarSinBloquear } from '@/modules/auth/routes'
import { ERROR_AUTH } from '@/modules/authz/middleware'
import type { Action, Resource, Role } from '@/modules/authz/matrix'

/**
 * Qué cuentas puede ver y operar quien hace el pedido — M17, tramo 2 (D1).
 *
 * ── Por qué es constraint de servicio y no un alcance de la matriz ──────────
 *
 * El `pos` tiene `gastos:crear` y `gastos:ver` con alcance `todo`, pero solo
 * sobre la caja menor: «gastos chicos y conteo de caja de su caja; resto admin» (S5).
 * La matriz no tiene un alcance «por cuenta» —`propio`, `ruta` y `BODEGA`
 * filtran por otra cosa— y crear uno para un único rol sería un alcance que
 * `scopeCondition` tendría que traducir en todas las tablas. Es el mismo caso
 * que el «con motivo» o el «solo si la compra está pendiente»: la matriz
 * contesta ¿puede?, el servicio contesta ¿sobre esto?.
 *
 * ── Quién queda restringido ─────────────────────────────────────────────────
 *
 * Un usuario SIN `admin` que tenga `pos`. El `admin` opera todo, y con él en la
 * sesión no hay nada que recortar. El `contador` solo, no tiene restricción de
 * cuenta: mira todo y no escribe nada.
 *
 * Falla cerrado (ADR-0005): si la caja menor no apareciera activa, el `pos` no
 * ve ninguna cuenta en vez de verlas todas.
 */
export type AlcanceDeCuentas =
  | { restringido: false }
  /** `cuentaId` en `null` = no hay ninguna cuenta a la que tenga acceso. */
  | { restringido: true; cuentaId: string | null }

export async function alcanceDeCuentas(roles: readonly Role[]): Promise<AlcanceDeCuentas> {
  if (roles.includes('admin') || !roles.includes('pos')) return { restringido: false }

  const [caja] = await db
    .select({ id: cuentasDeDinero.id })
    .from(cuentasDeDinero)
    .where(and(eq(cuentasDeDinero.tipo, 'caja_menor'), eq(cuentasDeDinero.activa, true)))

  return { restringido: true, cuentaId: caja?.id ?? null }
}

/** ¿El alcance deja tocar esta cuenta? */
export function alcanzaA(alcance: AlcanceDeCuentas, cuentaId: string): boolean {
  return !alcance.restringido || alcance.cuentaId === cuentaId
}

/**
 * Corta una escritura que sale de una cuenta fuera del alcance — D1.
 *
 * Para las rutas de OTROS módulos que mueven plata del libro (las compras,
 * RN-GAS-11): el alcance es de la plata, no de `/gastos/egresos`. Responde 403
 * con el formato del middleware y deja la fila `denied` antes de que el
 * servicio toque la cuenta, así el rechazo no filtra el saldo ajeno.
 *
 * Devuelve `true` si ya respondió.
 */
export async function rechazarCuentaFueraDeAlcance(
  req: FastifyRequest,
  reply: FastifyReply,
  cuentaId: string | undefined,
  permiso: { resource: Resource; action: Action },
): Promise<boolean> {
  if (cuentaId === undefined) return false

  const alcance = await alcanceDeCuentas(req.user?.roles ?? [])
  if (alcanzaA(alcance, cuentaId)) return false

  await auditarSinBloquear(req, {
    userId: req.user?.id ?? null,
    rolEjercido: req.user?.roles ?? [],
    action: `${permiso.resource}:${permiso.action}`,
    resource: permiso.resource,
    result: 'denied',
    payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE', cuentaId },
  })

  reply.code(403).send({ code: ERROR_AUTH.SIN_PERMISO, resource: permiso.resource, action: permiso.action })
  return true
}
