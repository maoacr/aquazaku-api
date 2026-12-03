import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { type Ejecutor, db, enTransaccion } from '@/db/client'
import { comprobantes, movimientosDeDinero } from '@/db/schema'
import { ErrorDeNegocio } from '@/lib/errors'
import { type ContextoDeAuditoria, emit } from '@/modules/authz/audit'

/**
 * Comprobantes de un movimiento — M17, tramo 2 (S4, D5, RN-GAS-18 y 19).
 *
 * ── El tipo se cree por los bytes, no por lo que dice el pedido ─────────────
 *
 * El navegador manda el `tipoMime` que deduce de la extensión, y la extensión
 * la pone cualquiera. Lo que se guarda tiene que ser lo que dice ser: un
 * «PDF» que en realidad es un ejecutable no se sirve de vuelta con
 * `application/pdf`. Por eso se mira la firma (los primeros bytes) y tiene que
 * coincidir con el tipo declarado.
 *
 * ── Uno por movimiento, y para siempre ──────────────────────────────────────
 *
 * El segundo es 409: reemplazar el soporte de un gasto es reescribir qué lo
 * respaldaba. La base lo garantiza con un índice único y un trigger; acá se
 * explica.
 */

export const TIPOS_DE_COMPROBANTE = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'] as const
export type TipoDeComprobante = (typeof TIPOS_DE_COMPROBANTE)[number]

/** 5 MB — A4. El CHECK de la migración 0034 repite el número. */
export const TAMANO_MAXIMO_DE_COMPROBANTE = 5 * 1024 * 1024

const FIRMAS: Record<TipoDeComprobante, (b: Buffer) => boolean> = {
  'application/pdf': (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) =>
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) =>
    b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
}

export interface DatosDeComprobante {
  nombre: string
  tipoMime: string
  /** Los bytes ya decodificados del base64. */
  contenido: Buffer
}

export interface ComprobanteAdjunto {
  movimientoId: string
  nombre: string
  tipoMime: string
  tamano: number
  sha256: string
  subidoPor: string | null
  createdAt: Date
}

/** La cuenta del movimiento, para recortar por alcance antes de tocar nada (D1). */
export async function cuentaDelMovimiento(movimientoId: string): Promise<string | null> {
  const [m] = await db
    .select({ cuentaId: movimientosDeDinero.cuentaId })
    .from(movimientosDeDinero)
    .where(eq(movimientosDeDinero.id, movimientoId))

  return m?.cuentaId ?? null
}

export async function adjuntarComprobante(
  movimientoId: string,
  datos: DatosDeComprobante,
  subidoPor: string | null,
  contexto: ContextoDeAuditoria,
  ejecutor: Ejecutor = db,
): Promise<ComprobanteAdjunto> {
  const nombre = nombreLimpio(datos.nombre)

  if (!(TIPOS_DE_COMPROBANTE as readonly string[]).includes(datos.tipoMime)) {
    throw new ErrorDeNegocio(
      'COMPROBANTE_TIPO_NO_PERMITIDO',
      422,
      `${datos.tipoMime} no se acepta como comprobante: suba un PDF o una foto JPEG, PNG o WebP`,
    )
  }
  const tipoMime = datos.tipoMime as TipoDeComprobante

  if (datos.contenido.length > TAMANO_MAXIMO_DE_COMPROBANTE) {
    throw new ErrorDeNegocio(
      'COMPROBANTE_DEMASIADO_GRANDE',
      413,
      `el archivo pesa ${(datos.contenido.length / 1024 / 1024).toFixed(1)} MB y el máximo es 5 MB: si es una foto, tómela con menos resolución`,
    )
  }

  if (!FIRMAS[tipoMime](datos.contenido)) {
    throw new ErrorDeNegocio(
      'COMPROBANTE_NO_COINCIDE_CON_SU_TIPO',
      422,
      `el archivo dice ser ${tipoMime} pero su contenido no lo es: suba el PDF o la foto original`,
    )
  }

  const sha256 = createHash('sha256').update(datos.contenido).digest('hex')

  return enTransaccion(ejecutor, async (tx) => {
    const [movimiento] = await tx
      .select({ id: movimientosDeDinero.id })
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.id, movimientoId))

    if (!movimiento) {
      throw new ErrorDeNegocio('MOVIMIENTO_NO_ENCONTRADO', 404, 'ese movimiento no existe')
    }

    /*
     * `ON CONFLICT DO NOTHING` y no consultar antes: dos subidas a la vez del
     * mismo comprobante (el doble clic) pasarían las dos un SELECT previo. El
     * índice único decide, y el que llega segundo recibe el 409.
     */
    const [guardado] = await tx
      .insert(comprobantes)
      .values({
        movimientoId,
        nombreDeArchivo: nombre,
        tipoMime,
        tamano: datos.contenido.length,
        sha256,
        contenido: datos.contenido,
        subidoPor,
      })
      .onConflictDoNothing({ target: comprobantes.movimientoId })
      .returning({
        movimientoId: comprobantes.movimientoId,
        nombre: comprobantes.nombreDeArchivo,
        tipoMime: comprobantes.tipoMime,
        tamano: comprobantes.tamano,
        sha256: comprobantes.sha256,
        subidoPor: comprobantes.subidoPor,
        createdAt: comprobantes.createdAt,
      })

    if (!guardado) {
      throw new ErrorDeNegocio(
        'COMPROBANTE_YA_ADJUNTO',
        409,
        'ese movimiento ya tiene su comprobante, y no se reemplaza: es el soporte con el que se registró',
      )
    }

    /* La fila lleva la huella, nunca los bytes: la bitácora no es un archivo. */
    await emit(
      {
        ...contexto,
        action: 'gastos:crear',
        resource: 'gastos',
        resourceId: movimientoId,
        result: 'ok',
        payload: {
          operacion: 'comprobante',
          movimientoId,
          nombre: guardado.nombre,
          tipoMime: guardado.tipoMime,
          tamano: guardado.tamano,
          sha256: guardado.sha256,
        },
      },
      tx,
    )

    return guardado
  })
}

export interface ArchivoDeComprobante {
  nombre: string
  tipoMime: string
  contenido: Buffer
}

export async function leerComprobante(movimientoId: string): Promise<ArchivoDeComprobante | null> {
  const [c] = await db
    .select({
      nombre: comprobantes.nombreDeArchivo,
      tipoMime: comprobantes.tipoMime,
      contenido: comprobantes.contenido,
    })
    .from(comprobantes)
    .where(eq(comprobantes.movimientoId, movimientoId))

  return c ?? null
}

/**
 * `Content-Disposition` con el nombre original.
 *
 * Dos formas a la vez (RFC 6266): `filename` en ASCII para navegadores viejos
 * —sin comillas ni barras que rompan el encabezado— y `filename*` en UTF-8 con
 * el nombre tal cual, tildes incluidas.
 */
export function contentDisposition(nombre: string): string {
  const ascii = nombre.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nombre)}`
}

/** Solo el nombre: sin la ruta que algunos navegadores mandan, sin controles. */
function nombreLimpio(nombre: string): string {
  const limpio = (nombre.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim()

  if (limpio.length === 0) {
    throw new ErrorDeNegocio('COMPROBANTE_SIN_NOMBRE', 422, 'el archivo no trae un nombre que se pueda guardar')
  }

  return limpio.slice(0, 200)
}
