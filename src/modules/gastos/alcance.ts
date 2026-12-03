import { and, eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { cuentasDeDinero } from '@/db/schema'
import type { Role } from '@/modules/authz/matrix'

/**
 * Qué cuentas puede ver y operar quien hace el pedido — M17, tramo 2 (D1).
 *
 * ── Por qué es constraint de servicio y no un alcance de la matriz ──────────
 *
 * El `pos` tiene `gastos:crear` y `gastos:ver` con alcance `todo`, pero solo
 * sobre la caja menor: «gastos chicos y arqueo de su caja; resto admin» (S5).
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
