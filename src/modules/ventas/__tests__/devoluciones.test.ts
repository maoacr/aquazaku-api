import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, db } from '@/db/client'
import {
  clientes,
  cuentasDeDinero,
  movimientosDeDinero,
  lineasDeVenta,
  lotes,
  movimientosStock,
  productos,
} from '@/db/schema'
import type { UserContext } from '@/modules/authz/can'
import { hoyEnLaPlanta } from '@/lib/dia'
import { registrarEgreso } from '@/modules/gastos/libro'
import { crearLoteConEntrada } from '@/modules/stock/service'
import { anularVenta } from '@/modules/ventas/anulacion'
import { registrarDevolucion } from '@/modules/ventas/devoluciones'
import { deudaDe } from '@/modules/ventas/saldo'
import { registrarVenta } from '@/modules/ventas/venta'
import { resetDb } from '@/test/db'
import { usuarioAutenticado, direccionDe, CONTEXTO_DE_PRUEBA } from '@/test/fixtures'

const UN_CONTEXTO = { userId: null, rolEjercido: ['admin'], requestId: 'req-de-prueba' }

/**
 * Devoluciones — RN-VEN-10.
 *
 * Devolver NO es anular. La anulación cancela la venta entera; la devolución no
 * cancela nada — la venta ocurrió y el cliente trajo parte del producto.
 */

const HOY = '2026-08-26'
const MOTIVO = 'el cliente dijo que el agua tenía mal sabor'

let productoId: string
/** De dónde sale la plata del reembolso — RN-GAS-22. */
let cajaMenorId: string
let clienteId: string
let direccionId: string

beforeEach(async () => {
  await resetDb()

  const [producto] = await db
    .insert(productos)
    .values({
      codigo: 'BOT_20L',
      nombre: 'Recarga de botellón de 20 L',
      presentacion: 'botellon',
      contenidoMl: 20000,
      unidades: 1,
      precioResidencial: '10000.00',
      precioComercial: '9000.00',
      precioMinimo: '8000.00',
    })
    .returning()
  productoId = producto!.id

  await crearLoteConEntrada(
    { productoId, fechaEmpaque: HOY, cantidad: 100, tipo: 'produccion', registradoPor: null },
    db,
  )

  const [cliente] = await db
    .insert(clientes)
    .values({
      nombreLibre: 'Yeimy',
      tipoDocumento: 'CC',
      numeroDocumento: '79123456',
      verificacionEstado: 'verificado',
      verificadoEn: new Date(),
      verificacionMetodo: 'admin_oficial',
      creditoHabilitado: true,
    })
    .returning()
  clienteId = cliente!.id
  direccionId = await direccionDe(clienteId)

  const [caja] = await db.select().from(cuentasDeDinero)
  cajaMenorId = caja!.id
})

afterAll(async () => {
  await closeDb()
})

/** Vende 5 y devuelve el id de su única línea. */
async function venderCinco(medioDePago: 'efectivo' | 'credito' = 'efectivo') {
  const { venta } = await registrarVenta(
    {
      medioDePago,
      ...(medioDePago === 'credito' ? { clienteId, direccionId } : {}),
      items: [{ productoId, cantidad: 5 }],
      hoy: HOY,
    },
    null,
    CONTEXTO_DE_PRUEBA,
  )
  const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

  return { venta, lineaId: linea!.id }
}

const saldo = async () =>
  (await db.select().from(lotes).where(eq(lotes.productoId, productoId)))[0]!.cantidadDisponible

describe('el producto sano vuelve al stock', () => {
  it('al MISMO lote, y se puede volver a vender', async () => {
    const { lineaId } = await venderCinco()
    expect(await saldo()).toBe(95)

    const { volvioAlStock } = await registrarDevolucion(
      { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    expect(volvioAlStock).toBe(true)
    expect(await saldo()).toBe(97)
  })
})

/**
 * ── Lo dañado y lo vencido PASAN por el lote ────────────────────────────────
 *
 * Podría no entrar nunca, pero el producto existe: si no se registrara la
 * entrada, el descarte saldría de un lote que nunca lo recibió y el libro no
 * podría explicarlo. Dos movimientos dicen la verdad completa — volvió, y se
 * descartó.
 */
describe('lo que no se puede vender entra y sale', () => {
  it('el saldo queda igual, con dos movimientos que lo explican', async () => {
    const { lineaId } = await venderCinco()
    const antes = await saldo()

    const { volvioAlStock } = await registrarDevolucion(
      { lineaId, cantidad: 2, estadoProducto: 'danado', motivo: MOTIVO, cuentaId: cajaMenorId },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    expect(volvioAlStock).toBe(false)
    expect(await saldo()).toBe(antes)

    const movimientos = await db.select().from(movimientosStock)
    const devolucion = movimientos.find((m) => m.tipo === 'devolucion')
    const descarte = movimientos.find((m) => m.tipo === 'descarte')

    expect(devolucion?.cantidad).toBe(2)
    expect(descarte?.cantidad).toBe(-2)
    expect(descarte?.causa).toBe('mal_manejo_cliente')
  })

  it('lo vencido se descarta con su causa', async () => {
    const { lineaId } = await venderCinco()

    await registrarDevolucion(
      {
        lineaId,
        cantidad: 1,
        estadoProducto: 'vencido',
        motivo: 'llegó pasado de fecha',
        cuentaId: cajaMenorId,
      },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    const [descarte] = await db
      .select()
      .from(movimientosStock)
      .where(eq(movimientosStock.tipo, 'descarte'))

    expect(descarte?.causa).toBe('vencido')
  })
})

/**
 * ── Acreditar solo tiene sentido si hay deuda ───────────────────────────────
 *
 * De contado el cliente ya pagó en efectivo: bajarle una deuda que no tiene lo
 * dejaría en negativo. Devolverle la plata es un REEMBOLSO, y ese es otro
 * documento que el dominio todavía no definió.
 */
describe('la plata', () => {
  it('una venta a crédito baja la deuda por lo devuelto', async () => {
    const { lineaId } = await venderCinco('credito')
    expect(await deudaDe(clienteId)).toBe('50000.00')

    const { montoAcreditado } = await registrarDevolucion(
      /* Sin `cuentaId`: a crédito no entró plata, así que no hay de dónde sacarla. */
      { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    expect(montoAcreditado).toBe('20000.00')
    expect(await deudaDe(clienteId)).toBe('30000.00')
  })

  it('una venta de contado no acredita nada', async () => {
    const { lineaId } = await venderCinco()

    const { montoAcreditado } = await registrarDevolucion(
      { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    expect(montoAcreditado).toBe('0.00')
  })
})

describe('lo que la devolución no deja hacer', () => {
  it('devolver más de lo vendido', async () => {
    const { lineaId } = await venderCinco()

    await expect(
      registrarDevolucion({ lineaId, cantidad: 9, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId }, null, CONTEXTO_DE_PRUEBA),
    ).rejects.toMatchObject({ code: 'DEVUELVE_DE_MAS' })
  })

  it('devolver de a poco hasta pasarse tampoco', async () => {
    const { lineaId } = await venderCinco()
    await registrarDevolucion({ lineaId, cantidad: 3, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId }, null, CONTEXTO_DE_PRUEBA)

    await expect(
      registrarDevolucion({ lineaId, cantidad: 3, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId }, null, CONTEXTO_DE_PRUEBA),
    ).rejects.toMatchObject({ code: 'DEVUELVE_DE_MAS' })
  })

  /**
   * Anular ya devolvió TODO el producto al lote. Aceptar una devolución encima
   * lo contaría dos veces, y el inventario diría que hay más de lo que hay.
   */
  it('devolver sobre una venta anulada', async () => {
    const admin = await usuarioAutenticado('admin')
    const { venta, lineaId } = await venderCinco()
    await anularVenta(
      venta.id,
      'me equivoqué de cliente al registrar',
      { id: admin.usuario.id, roles: ['admin'] } as UserContext,
      UN_CONTEXTO,
    )

    await expect(
      registrarDevolucion({ lineaId, cantidad: 1, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId }, null, CONTEXTO_DE_PRUEBA),
    ).rejects.toMatchObject({ code: 'VENTA_ANULADA' })
  })

  it('sin explicación', async () => {
    const { lineaId } = await venderCinco()

    await expect(
      registrarDevolucion({ lineaId, cantidad: 1, estadoProducto: 'sano', motivo: 'x' }, null, CONTEXTO_DE_PRUEBA),
    ).rejects.toMatchObject({ code: 'MOTIVO_REQUERIDO' })
  })
})

/**
 * La plata vuelve al cliente — RN-GAS-22.
 *
 * Simétrico al recaudo de RN-GAS-21: si la venta hizo entrar plata, la
 * devolución la hace salir, en la misma transacción. Antes de esto una
 * devolución de contado movía el inventario y nada más: el billete se quedaba
 * en el cajón y el libro decía que seguía ahí.
 */
describe('el reembolso', () => {
  const reembolsoDe = async (devolucionId: string) => {
    const [movimiento] = await db
      .select()
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.devolucionRelacionada, devolucionId))

    return movimiento
  }

  it('sale de la cuenta elegida, por lo que valía lo devuelto', async () => {
    const { lineaId } = await venderCinco('efectivo')

    const { devolucion } = await registrarDevolucion(
      { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    const reembolso = await reembolsoDe(devolucion.id)

    expect(reembolso!.tipo).toBe('egreso')
    expect(reembolso!.tipoDeEgreso).toBe('devolucion_a_cliente')
    expect(reembolso!.monto).toBe('20000.00')
    expect(reembolso!.cuentaId).toBe(cajaMenorId)
  })

  /* A crédito nunca entró plata: lo que corresponde es bajar la deuda. */
  it('no existe cuando la venta fue a crédito', async () => {
    const { lineaId } = await venderCinco('credito')

    const { devolucion } = await registrarDevolucion(
      { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    expect(await reembolsoDe(devolucion.id)).toBeUndefined()
  })

  it('sin decir de qué cuenta sale, se rechaza', async () => {
    const { lineaId } = await venderCinco('efectivo')

    await expect(
      registrarDevolucion(
        { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO },
        null,
        CONTEXTO_DE_PRUEBA,
      ),
    ).rejects.toMatchObject({ code: 'CUENTA_REQUERIDA', status: 422 })
  })

  it('con cuenta en una venta a crédito también se rechaza', async () => {
    const { lineaId } = await venderCinco('credito')

    await expect(
      registrarDevolucion(
        { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId },
        null,
        CONTEXTO_DE_PRUEBA,
      ),
    ).rejects.toMatchObject({ code: 'CUENTA_SIN_PAGO', status: 422 })
  })

  /*
   * RN-GAS-03 no tiene excepciones, tampoco acá. Se saca la plata que la venta
   * metió y se intenta devolver más de lo que quedó: el rechazo dice el camino
   * —otra cuenta, o trasladar primero— en vez de dejar la caja en negativo.
   */
  it('no deja la cuenta en negativo', async () => {
    const { lineaId } = await venderCinco('efectivo')

    await registrarEgreso(
      {
        cuentaId: cajaMenorId,
        tipoDeEgreso: 'transporte',
        monto: (await saldoDeLaCaja()).toString(),
        ocurridoEl: hoyEnLaPlanta(),
        concepto: 'se vació la caja a propósito',
      },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    await expect(
      registrarDevolucion(
        { lineaId, cantidad: 2, estadoProducto: 'sano', motivo: MOTIVO, cuentaId: cajaMenorId },
        null,
        CONTEXTO_DE_PRUEBA,
      ),
    ).rejects.toMatchObject({ code: 'SALDO_INSUFICIENTE', status: 422 })
  })

  /** El saldo de la caja menor, en pesos enteros, para poder vaciarla. */
  async function saldoDeLaCaja(): Promise<number> {
    const [fila] = await db
      .select({ saldo: sql<string>`coalesce(sum(${movimientosDeDinero.efecto}), 0)` })
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.cuentaId, cajaMenorId))

    return Number(fila!.saldo)
  }
})
