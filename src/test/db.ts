import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from '@/db/schema'
import { PARAMETROS_INICIALES } from '@/modules/alertas/parametros'
import { CAJAS_INICIALES } from '@/modules/gastos/cajas'

/**
 * Utilidades de base para los tests. Solo se importan desde tests.
 */

/** Códigos SQLSTATE que usamos en aserciones. */
export const PG_ERROR = {
  UNIQUE_VIOLATION: '23505',
  FOREIGN_KEY_VIOLATION: '23503',
  NOT_NULL_VIOLATION: '23502',
  CHECK_VIOLATION: '23514',
  /** Lo devuelven tanto un GRANT faltante como nuestro trigger de audit_log. */
  INSUFFICIENT_PRIVILEGE: '42501',
} as const

type PgErrorInfo = { code: string; message: string; constraint: string | undefined }

/**
 * Extrae el error real de Postgres.
 *
 * Drizzle envuelve todo en un `DrizzleQueryError` cuyo mensaje es el SQL que
 * falló, no la causa. Asertar contra ese texto es frágil; el SQLSTATE de la
 * causa es estable y dice exactamente qué se violó.
 */
export async function pgErrorOf(operacion: Promise<unknown>): Promise<PgErrorInfo> {
  try {
    await operacion
  } catch (err) {
    const causa = (err as { cause?: unknown }).cause ?? err
    const pg = causa as { code?: string; message?: string; constraint_name?: string }

    if (!pg.code) throw err

    return {
      code: pg.code,
      message: pg.message ?? '',
      constraint: pg.constraint_name,
    }
  }

  throw new Error('Se esperaba que la operación fallara, pero terminó bien')
}

/**
 * Conexión con el rol DUEÑO. Los tests la necesitan para dos cosas que la
 * aplicación no puede —ni debe— hacer: limpiar `audit_log` entre suites, y
 * comprobar que los triggers también frenan al dueño.
 */
export function ownerSql() {
  const url = process.env.DATABASE_MIGRATION_URL
  if (!url) throw new Error('DATABASE_MIGRATION_URL no está definida en el entorno de tests')
  return postgres(url, { max: 1, onnotice: () => {} })
}

/**
 * Conexión cruda con el rol de la APLICACIÓN, sin pasar por Drizzle. Sirve para
 * verificar permisos a nivel Postgres, que es donde viven de verdad.
 */
export function appSql() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL no está definida en el entorno de tests')
  return postgres(url, { max: 1, onnotice: () => {} })
}

/**
 * Pool con VARIAS conexiones reales, para probar concurrencia de verdad.
 *
 * El pool de la aplicación corre con `max: 1` en tests, a propósito: evita
 * sockets colgados entre suites. Pero con una sola conexión, veinte descuentos
 * lanzados a la vez **se encolan**, corren uno detrás de otro y el test pasa sin
 * haber probado nada.
 *
 * Un test de concurrencia sobre un pool de una conexión es un test de
 * secuencialidad con nombre engañoso. Por eso este abre las suyas.
 *
 * Quien lo use tiene que cerrarlo: `await pool.end()`.
 */
export function poolConcurrente(conexiones: number) {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL no está definida en el entorno de tests')

  const cliente = postgres(url, { max: conexiones, onnotice: () => {} })
  return { db: drizzle(cliente, { schema }), cerrar: () => cliente.end() }
}

/** Tablas en orden seguro para truncar (las hijas primero por las FK). */
const TABLAS = [
  // M17 — `movimientos_de_dinero` sí cuelga de `users` y `proveedores`, pero
  // `cuentas_de_dinero` no cuelga de nada: sin nombrarla el CASCADE no la
  // alcanza y las cuentas bancarias de un test sobreviven al siguiente.
  // `conteos de caja` y `comprobantes` cuelgan del libro y van primero (tramo 2).
  'comprobantes',
  'conteos_de_caja',
  'movimientos_de_dinero',
  'cuentas_de_dinero',

  // M9 — cuelgan de `users` e `insumos`, pero `proveedores` no cuelga de nada:
  // sin nombrarla, el CASCADE no la alcanza y los datos sobreviven al reset.
  'lineas_de_compra',
  'compras',
  'proveedores',

  'movimientos_agua',
  'cierres_produccion',
  'movimientos_insumo',
  'insumos',
  'movimientos_stock',
  'lotes',
  'productos',
  'user_roles',
  'sessions',
  'accounts',
  'verifications',
  'users',
  'roles',
] as const

/**
 * Deja la base de tests vacía.
 *
 * `audit_log` merece párrafo aparte: los triggers append-only rechazan también
 * el TRUNCATE, así que hay que desactivarlos explícitamente y volver a
 * prenderlos. Solo el dueño de la tabla puede hacerlo — el rol de la aplicación
 * no, por diseño.
 *
 * Que limpiar la bitácora en un test cueste este ritual es exactamente la señal
 * de que la protección funciona.
 */
export async function resetDb(): Promise<void> {
  const sql = ownerSql()
  try {
    await sql.unsafe(`TRUNCATE ${TABLAS.join(', ')} RESTART IDENTITY CASCADE`)

    /*
     * Los umbrales vuelven a su valor inicial.
     *
     * `parametros` NO se trunca —no cuelga de nada, así que el CASCADE no la
     * alcanza— pero un test que mueva un umbral se lo dejaría movido al
     * siguiente. Un test que pasa o falla según lo que hizo otro es peor que
     * un test que falta.
     */
    for (const p of PARAMETROS_INICIALES) {
      await sql.unsafe('UPDATE parametros SET valor = $1 WHERE clave = $2', [p.valor, p.clave])
    }

    /*
     * Las dos cajas vuelven a existir.
     *
     * Las siembra la migración 0030 porque no son una preferencia: el negocio
     * las tiene y el módulo no puede registrar nada sin ellas. Truncar la tabla
     * se las lleva, así que acá se reponen — mismo criterio que los umbrales,
     * y la copia la vigila `cajas-iniciales.test.ts`.
     */
    for (const caja of CAJAS_INICIALES) {
      await sql.unsafe('INSERT INTO cuentas_de_dinero (nombre, tipo) VALUES ($1, $2)', [
        caja.nombre,
        caja.tipo,
      ])
    }

    await sql.unsafe('ALTER TABLE audit_log DISABLE TRIGGER USER')
    await sql.unsafe('TRUNCATE audit_log RESTART IDENTITY')
    await sql.unsafe('ALTER TABLE audit_log ENABLE TRIGGER USER')
  } finally {
    await sql.end()
  }
}
