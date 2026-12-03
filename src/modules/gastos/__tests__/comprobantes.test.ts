import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '@/app'
import { closeDb } from '@/db/client'
import { hoyEnLaPlanta } from '@/lib/dia'
import { PG_ERROR, appSql, pgErrorOf, resetDb } from '@/test/db'
import { type Sesion, cliente, foto, sesionDe, soloSeAgregaronDenegados } from './http'

/**
 * Comprobantes de un movimiento — M17, tramo 2 (S4, D5).
 *
 * El soporte del gasto —la factura en PDF o la foto del recibo— guardado en la
 * base, uno por movimiento, inmutable. Todo por las rutas.
 */

const HOY = hoyEnLaPlanta()
const CINCO_MB = 5 * 1024 * 1024

let app: FastifyInstance
let pedir: ReturnType<typeof cliente>
let admin: Sesion
let cajaMenor: string
let cajaMayor: string

/* Archivos mínimos con la firma de cada formato. */
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('contenido de la factura\n%%EOF')])
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('foto del recibo'),
])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jfif')])
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x10, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
  Buffer.from('datos'),
])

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

const gastar = async (sesion: Sesion, cuentaId: string): Promise<string> => {
  const res = await pedir(sesion, {
    method: 'POST',
    url: '/gastos/egresos',
    payload: {
      cuentaId,
      tipoDeEgreso: 'transporte',
      monto: '30000',
      ocurridoEl: HOY,
      concepto: 'el taxi de la planta',
    },
  })
  expect(res.statusCode).toBe(201)
  return res.json().id as string
}

const adjuntar = (sesion: Sesion, movimientoId: string, archivo: Buffer, tipoMime: string, nombre = 'factura.pdf') =>
  pedir(sesion, {
    method: 'POST',
    url: `/gastos/movimientos/${movimientoId}/comprobante`,
    payload: { nombre, tipoMime, contenidoBase64: archivo.toString('base64') },
  })

const descargar = (sesion: Sesion, movimientoId: string) =>
  pedir(sesion, { method: 'GET', url: `/gastos/movimientos/${movimientoId}/comprobante` })

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

const bitacora = async (action: string) => {
  const res = await pedir(admin, { method: 'GET', url: `/audit?action=${action}&limite=200` })
  return res.json().filas as {
    result: string
    resourceId: string
    userId: string
    payload: Record<string, unknown>
  }[]
}

describe('adjuntar un comprobante', () => {
  it('un PDF entra, el GET devuelve los mismos bytes con su tipo y nombre, y queda auditado sin los bytes', async () => {
    const id = await gastar(admin, cajaMayor)
    const antes = await foto(app, admin)

    const res = await adjuntar(admin, id, PDF, 'application/pdf', 'factura EPM.pdf')

    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual({
      movimientoId: id,
      nombre: 'factura EPM.pdf',
      tipoMime: 'application/pdf',
      tamano: PDF.length,
      sha256: sha(PDF),
      subidoPor: admin.id,
      createdAt: expect.any(String),
    })

    const bajado = await descargar(admin, id)
    expect(bajado.statusCode).toBe(200)
    expect(bajado.headers['content-type']).toBe('application/pdf')
    expect(bajado.headers['content-disposition']).toBe(
      `inline; filename="factura EPM.pdf"; filename*=UTF-8''factura%20EPM.pdf`,
    )
    expect(bajado.headers['x-content-type-options']).toBe('nosniff')
    expect(bajado.rawPayload.equals(PDF)).toBe(true)

    const despues = await foto(app, admin)
    expect(despues.saldos).toEqual(antes.saldos)
    expect(despues.ok).toBe(antes.ok + 1)
    expect(despues.movimientos.find((m) => m.id === id)!.tieneComprobante).toBe(true)

    const [fila] = (await bitacora('gastos:crear')).filter((f) => f.payload.operacion === 'comprobante')
    expect(fila).toMatchObject({
      result: 'ok',
      resourceId: id,
      userId: admin.id,
      payload: {
        operacion: 'comprobante',
        movimientoId: id,
        nombre: 'factura EPM.pdf',
        tipoMime: 'application/pdf',
        tamano: PDF.length,
        sha256: sha(PDF),
      },
    })
    expect(JSON.stringify(fila!.payload)).not.toContain(PDF.toString('base64'))
  })

  it('PNG, JPEG y WebP entran con su firma', async () => {
    for (const [archivo, tipoMime] of [
      [PNG, 'image/png'],
      [JPEG, 'image/jpeg'],
      [WEBP, 'image/webp'],
    ] as const) {
      const id = await gastar(admin, cajaMayor)
      const res = await adjuntar(admin, id, archivo, tipoMime, 'recibo')
      expect(res.statusCode, tipoMime).toBe(201)

      const bajado = await descargar(admin, id)
      expect(bajado.headers['content-type']).toBe(tipoMime)
      expect(bajado.rawPayload.equals(archivo)).toBe(true)
    }
  })

  it('el listado dice qué movimiento tiene comprobante', async () => {
    const con = await gastar(admin, cajaMayor)
    const sin = await gastar(admin, cajaMayor)
    expect((await adjuntar(admin, con, PNG, 'image/png')).statusCode).toBe(201)

    const lista = (await pedir(admin, { method: 'GET', url: '/gastos/movimientos' })).json() as {
      id: string
      tieneComprobante: boolean
    }[]

    expect(lista.find((m) => m.id === con)!.tieneComprobante).toBe(true)
    expect(lista.find((m) => m.id === sin)!.tieneComprobante).toBe(false)
    expect(lista.every((m) => !('contenido' in m))).toBe(true)
  })

  it('exactamente 5 MB entra', async () => {
    const id = await gastar(admin, cajaMayor)
    const archivo = Buffer.alloc(CINCO_MB, 0x20)
    PDF.copy(archivo, 0, 0, 5)

    const res = await adjuntar(admin, id, archivo, 'application/pdf')

    expect(res.statusCode).toBe(201)
    expect(res.json().tamano).toBe(CINCO_MB)
  })
})

describe('lo que no entra no deja nada más que su fila denied', () => {
  const rechazado = async (
    pedido: () => Promise<{ statusCode: number; json: () => unknown }>,
    status: number,
    code: string,
    movimientoId: string,
  ) => {
    const antes = await foto(app, admin)

    const res = await pedido()

    expect(res.statusCode).toBe(status)
    expect(res.json()).toEqual({ code, mensaje: expect.any(String) })

    const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect(denegado).toMatchObject({
      action: 'gastos:crear',
      resource: 'gastos',
      result: 'denied',
      payload: { motivo: code },
    })
  }

  it('bytes que no son de ningún formato permitido → 422', async () => {
    const id = await gastar(admin, cajaMayor)
    await rechazado(
      () => adjuntar(admin, id, Buffer.from('MZ esto es un ejecutable'), 'application/pdf'),
      422,
      'COMPROBANTE_NO_COINCIDE_CON_SU_TIPO',
      id,
    )
    expect((await descargar(admin, id)).statusCode).toBe(404)
  })

  it('un PNG declarado como PDF → 422', async () => {
    const id = await gastar(admin, cajaMayor)
    await rechazado(() => adjuntar(admin, id, PNG, 'application/pdf'), 422, 'COMPROBANTE_NO_COINCIDE_CON_SU_TIPO', id)
  })

  it('un tipo fuera de la lista (GIF) → 422', async () => {
    const id = await gastar(admin, cajaMayor)
    await rechazado(
      () => adjuntar(admin, id, Buffer.from('GIF89a....'), 'image/gif'),
      422,
      'COMPROBANTE_TIPO_NO_PERMITIDO',
      id,
    )
  })

  it('más de 5 MB → 413', async () => {
    const id = await gastar(admin, cajaMayor)
    const archivo = Buffer.alloc(CINCO_MB + 1, 0x20)
    PDF.copy(archivo, 0, 0, 5)

    await rechazado(() => adjuntar(admin, id, archivo, 'application/pdf'), 413, 'COMPROBANTE_DEMASIADO_GRANDE', id)
  })

  it('un segundo comprobante → 409, y el primero queda intacto', async () => {
    const id = await gastar(admin, cajaMayor)
    expect((await adjuntar(admin, id, PDF, 'application/pdf')).statusCode).toBe(201)

    await rechazado(() => adjuntar(admin, id, PNG, 'image/png', 'otra.png'), 409, 'COMPROBANTE_YA_ADJUNTO', id)

    const bajado = await descargar(admin, id)
    expect(bajado.headers['content-type']).toBe('application/pdf')
    expect(bajado.rawPayload.equals(PDF)).toBe(true)
  })

  it('un movimiento que no existe → 404', async () => {
    const id = '00000000-0000-0000-0000-000000000000'
    await rechazado(() => adjuntar(admin, id, PDF, 'application/pdf'), 404, 'MOVIMIENTO_NO_ENCONTRADO', id)
  })

  it('base64 inválido o sin nombre → 400 y no deja nada', async () => {
    const id = await gastar(admin, cajaMayor)
    const antes = await foto(app, admin)

    for (const payload of [
      { nombre: 'f.pdf', tipoMime: 'application/pdf', contenidoBase64: '¡¡no es base64!!' },
      { nombre: '', tipoMime: 'application/pdf', contenidoBase64: PDF.toString('base64') },
      { nombre: 'f.pdf', tipoMime: 'application/pdf', contenidoBase64: '' },
    ]) {
      const res = await pedir(admin, { method: 'POST', url: `/gastos/movimientos/${id}/comprobante`, payload })
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('VALIDATION_ERROR')
    }

    expect(await foto(app, admin)).toEqual(antes)
  })
})

describe('quién adjunta y quién ve', () => {
  it('el pos adjunta y ve en la caja menor', async () => {
    const pos = await sesionDe('pos')
    const id = await gastar(pos, cajaMenor)

    const res = await adjuntar(pos, id, JPEG, 'image/jpeg', 'recibo.jpg')
    expect(res.statusCode).toBe(201)
    expect(res.json().subidoPor).toBe(pos.id)

    const bajado = await descargar(pos, id)
    expect(bajado.statusCode).toBe(200)
    expect(bajado.rawPayload.equals(JPEG)).toBe(true)
  })

  it('el pos en un movimiento de la caja mayor → 403 auditado, ni adjunta ni ve', async () => {
    const pos = await sesionDe('pos')
    const id = await gastar(admin, cajaMayor)
    expect((await adjuntar(admin, id, PDF, 'application/pdf')).statusCode).toBe(201)
    const otro = await gastar(admin, cajaMayor)

    const antes = await foto(app, admin)

    const subir = await adjuntar(pos, otro, PDF, 'application/pdf')
    expect(subir.statusCode).toBe(403)
    expect(subir.json()).toEqual({ code: 'FORBIDDEN', resource: 'gastos', action: 'crear' })

    const ver = await descargar(pos, id)
    expect(ver.statusCode).toBe(403)
    expect(ver.json()).toEqual({ code: 'FORBIDDEN', resource: 'gastos', action: 'ver' })

    const nuevos = soloSeAgregaronDenegados(antes, await foto(app, admin), 2)
    expect(nuevos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'gastos:crear',
          userId: pos.id,
          payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE', cuentaId: cajaMayor },
        }),
        expect.objectContaining({
          action: 'gastos:ver',
          userId: pos.id,
          payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE', cuentaId: cajaMayor },
        }),
      ]),
    )
  })

  it('el contador ve pero no adjunta', async () => {
    const contador = await sesionDe('contador')
    const id = await gastar(admin, cajaMayor)
    expect((await adjuntar(admin, id, PDF, 'application/pdf')).statusCode).toBe(201)
    const otro = await gastar(admin, cajaMayor)

    const bajado = await descargar(contador, id)
    expect(bajado.statusCode).toBe(200)
    expect(bajado.rawPayload.equals(PDF)).toBe(true)

    const antes = await foto(app, admin)
    const res = await adjuntar(contador, otro, PDF, 'application/pdf')
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ code: 'FORBIDDEN', resource: 'gastos', action: 'crear' })
    const [denegado] = soloSeAgregaronDenegados(antes, await foto(app, admin), 1)
    expect(denegado).toMatchObject({ action: 'gastos:crear', userId: contador.id })
  })

  it('sin comprobante el GET es 404', async () => {
    const id = await gastar(admin, cajaMayor)

    const res = await descargar(admin, id)

    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 'COMPROBANTE_NO_ENCONTRADO', mensaje: expect.any(String) })
  })

  it('anular el movimiento no se lleva el comprobante', async () => {
    const id = await gastar(admin, cajaMayor)
    expect((await adjuntar(admin, id, PDF, 'application/pdf')).statusCode).toBe(201)

    const anulado = await pedir(admin, {
      method: 'POST',
      url: `/gastos/movimientos/${id}/anulacion`,
      payload: { motivo: 'se cargó dos veces el mismo taxi' },
    })
    expect(anulado.statusCode).toBe(200)

    expect((await descargar(admin, id)).rawPayload.equals(PDF)).toBe(true)
  })
})

describe('un comprobante no se edita ni se borra (base)', () => {
  it('UPDATE lo frena el trigger y DELETE no está concedido', async () => {
    const id = await gastar(admin, cajaMayor)
    expect((await adjuntar(admin, id, PDF, 'application/pdf')).statusCode).toBe(201)

    const sql = appSql()
    try {
      const editar = await pgErrorOf(sql`UPDATE comprobantes SET nombre_de_archivo = 'otro.pdf' WHERE movimiento_id = ${id}`)
      expect(editar.message).toContain('un comprobante no se modifica')

      const borrar = await pgErrorOf(sql`DELETE FROM comprobantes WHERE movimiento_id = ${id}`)
      expect(borrar.code).toBe(PG_ERROR.INSUFFICIENT_PRIVILEGE)
    } finally {
      await sql.end()
    }

    expect((await descargar(admin, id)).rawPayload.equals(PDF)).toBe(true)
  })
})
