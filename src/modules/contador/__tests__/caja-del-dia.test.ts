import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, db } from '@/db/client'
import {
  clientes,
  cobros,
  cuentasDeDinero,
  lineasDeVenta,
  lotes,
  movimientosDeDinero,
  productos,
  ventas,
} from '@/db/schema'
import { cajaDelDia } from '@/modules/contador/caja-del-dia'
import { resetDb } from '@/test/db'
import { direccionDe } from '@/test/fixtures'

/**
 * La caja del día — RN-GAS-21.
 *
 * ── Qué pregunta contesta, y qué NO ─────────────────────────────────────────
 *
 * Contesta dos cosas a la vez, a propósito, porque la confusión entre ellas es
 * justamente lo que esta pantalla viene a eliminar:
 *
 *   - **Vendido**: cuánto se vendió hoy, crédito incluido. Base devengo.
 *   - **Entró**: cuánta plata entró hoy y a qué cuenta. Base caja.
 *
 * No son el mismo número y no tienen por qué serlo. Una venta a crédito suma a
 * «vendido» y no a «entró»; el abono de un crédito de marzo suma a «entró» y no
 * a «vendido». Mostrar uno solo obliga a quien cierra la caja a reconstruir el
 * otro de memoria.
 *
 * Lo que SÍ tiene que cuadrar es el puente entre los dos: lo que se vendió hoy
 * en efectivo y por transferencia tiene que ser exactamente lo que entró hoy
 * por ventas del día. Si no cuadra, hay un recaudo que no se escribió —o uno
 * que se escribió de más— y el reporte lo dice en vez de disimularlo.
 */

let clienteId: string
let direccionId: string
let productoId: string
let loteId: string
let cajaMenorId: string
let bancoId: string

const HOY = '2026-12-15'
const AYER = '2026-12-14'

/** Una venta confirmada, con su línea, en el día y el medio que se pidan. */
async function ventaEn(
  dia: string,
  total: string,
  medioDePago: 'efectivo' | 'transferencia' | 'credito',
) {
  return db.transaction(async (tx) => {
    const [venta] = await tx
      .insert(ventas)
      .values({
        clienteId,
        direccionId,
        tipoClienteAlMomento: 'comercial',
        medioDePago,
        tipo: 'producto',
        total,
        createdAt: new Date(`${dia}T10:00:00-05:00`),
      })
      .returning()

    await tx.insert(lineasDeVenta).values({
      ventaId: venta!.id,
      productoId,
      loteId,
      cantidad: 1,
      precioListaAplicado: total,
      descuentoMonto: '0.00',
      precioFinal: total,
      precioMinimoAplicado: '0.00',
    })

    return venta!
  })
}

/** El recaudo que `registrarRecaudo` escribiría para esa venta o ese cobro. */
async function recaudoDe(
  origen: { ventaId: string } | { cobroId: string },
  cuentaId: string,
  monto: string,
  ocurridoEl: string,
  anulado = false,
) {
  await db.insert(movimientosDeDinero).values({
    cuentaId,
    tipo: 'ingreso',
    tipoDeIngreso: 'recaudo_de_ventas',
    monto,
    ocurridoEl,
    concepto: 'Recaudo de ventas',
    anulado,
    /* `movimientos_dinero_anulacion_con_motivo`: anulado y motivo van juntos o
     * no va ninguno. Un movimiento que dejó de contar dice por qué. */
    ...(anulado && { motivoAnulacion: 'la venta se anuló' }),
    ...('ventaId' in origen
      ? { ventaRelacionada: origen.ventaId }
      : { cobroRelacionado: origen.cobroId }),
  })
}

async function cobroEn(dia: string, monto: string) {
  const [cobro] = await db
    .insert(cobros)
    .values({
      clienteId,
      monto,
      medioDePago: 'efectivo',
      createdAt: new Date(`${dia}T11:00:00-05:00`),
    })
    .returning()

  return cobro!
}

beforeEach(async () => {
  await resetDb()

  const [cliente] = await db
    .insert(clientes)
    .values({
      nombreLibre: 'Panadería La Espiga',
      tipoDocumento: 'NIT',
      numeroDocumento: '900456789',
      tipo: 'comercial',
    })
    .returning()
  clienteId = cliente!.id
  direccionId = await direccionDe(clienteId)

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

  const [lote] = await db
    .insert(lotes)
    .values({
      productoId,
      codigo: 'L-001',
      fechaEmpaque: '2026-01-01',
      /* Lejos a propósito: un vencimiento cercano convierte el calendario en
       * una causa de rojos que no tienen nada que ver con lo que se prueba. */
      fechaVencimiento: '2030-12-31',
      cantidadInicial: 9999,
      cantidadDisponible: 9999,
    })
    .returning()
  loteId = lote!.id

  /*
   * La caja menor NO se inserta: ya existe. Un índice único
   * (`cuentas_dinero_una_sola_caja_por_tipo`) garantiza una sola por tipo,
   * porque las cajas no son cuentas que alguien da de alta — son el cajón, y el
   * cajón existe siempre. Insertarla acá choca con la que la migración dejó.
   */
  const [cajaMenor] = await db
    .select()
    .from(cuentasDeDinero)
    .where(eq(cuentasDeDinero.tipo, 'caja_menor'))
  cajaMenorId = cajaMenor!.id

  const [banco] = await db
    .insert(cuentasDeDinero)
    /* Un `banco` exige banco, número y tipo de cuenta: un CHECK lo garantiza,
     * porque media cuenta bancaria miente sobre dónde está la plata. */
    .values({
      nombre: 'Bancolombia ahorros',
      tipo: 'banco',
      banco: 'Bancolombia',
      numero: '12345678901',
      tipoDeCuentaBancaria: 'ahorros',
    })
    .returning()
  bancoId = banco!.id
})

afterAll(closeDb)

describe('lo vendido en el día', () => {
  it('separa el efectivo, la transferencia y el crédito', async () => {
    await ventaEn(HOY, '10000.00', 'efectivo')
    await ventaEn(HOY, '25000.00', 'transferencia')
    await ventaEn(HOY, '40000.00', 'credito')

    const caja = await cajaDelDia(HOY)

    expect(caja.vendido).toEqual({
      total: '75000.00',
      enEfectivo: '10000.00',
      porTransferencia: '25000.00',
      aCredito: '40000.00',
    })
  })

  it('no mira las ventas de otro día', async () => {
    await ventaEn(AYER, '99000.00', 'efectivo')

    const caja = await cajaDelDia(HOY)

    expect(caja.vendido.total).toBe('0.00')
  })

  /*
   * Una venta corregida queda en `estado = 'corregida'` y la nueva nace
   * `confirmada`. Contar las dos daría el doble, y es un error que se ve
   * plausible: el total queda «casi bien».
   */
  it('no cuenta la venta vieja de una corrección', async () => {
    const vieja = await ventaEn(HOY, '10000.00', 'efectivo')
    /*
     * `ventas_anulacion_completa` exige que CUALQUIER estado distinto de
     * `confirmada` traiga su fecha y su motivo. Vale también para `corregida`:
     * una venta que dejó de contar siempre dice por qué.
     */
    await db
      .update(ventas)
      .set({
        estado: 'corregida',
        anuladaEn: new Date(`${HOY}T10:30:00-05:00`),
        motivoAnulacion: 'se cargó una unidad de más en el pedido',
      })
      .where(eq(ventas.id, vieja.id))
    await ventaEn(HOY, '12000.00', 'efectivo')

    const caja = await cajaDelDia(HOY)

    expect(caja.vendido.total).toBe('12000.00')
  })

  it('no cuenta una venta anulada', async () => {
    const venta = await ventaEn(HOY, '10000.00', 'efectivo')
    await db
      .update(ventas)
      .set({
        estado: 'anulada',
        anuladaEn: new Date(`${HOY}T10:30:00-05:00`),
        motivoAnulacion: 'el cliente devolvió el pedido completo',
      })
      .where(eq(ventas.id, venta.id))

    const caja = await cajaDelDia(HOY)

    expect(caja.vendido.total).toBe('0.00')
  })
})

describe('la plata que entró en el día', () => {
  it('la desglosa por cuenta, con el nombre de cada una', async () => {
    const enEfectivo = await ventaEn(HOY, '10000.00', 'efectivo')
    const porBanco = await ventaEn(HOY, '25000.00', 'transferencia')
    await recaudoDe({ ventaId: enEfectivo.id }, cajaMenorId, '10000.00', HOY)
    await recaudoDe({ ventaId: porBanco.id }, bancoId, '25000.00', HOY)

    const caja = await cajaDelDia(HOY)

    expect(caja.entro.total).toBe('35000.00')
    expect(caja.entro.porCuenta).toEqual([
      { cuentaId: bancoId, nombre: 'Bancolombia ahorros', tipo: 'banco', monto: '25000.00' },
      { cuentaId: cajaMenorId, nombre: 'Caja menor', tipo: 'caja_menor', monto: '10000.00' },
    ])
  })

  /*
   * El abono de un crédito viejo es plata que entra HOY sin ser venta de hoy.
   * Mezclarlo con las ventas del día inflaría el número contra el que se
   * contrasta el cajón.
   */
  it('separa lo que vino de ventas del día de lo que vino de abonos', async () => {
    const venta = await ventaEn(HOY, '10000.00', 'efectivo')
    await recaudoDe({ ventaId: venta.id }, cajaMenorId, '10000.00', HOY)

    const cobro = await cobroEn(HOY, '7000.00')
    await recaudoDe({ cobroId: cobro.id }, cajaMenorId, '7000.00', HOY)

    const caja = await cajaDelDia(HOY)

    expect(caja.entro.total).toBe('17000.00')
    expect(caja.entro.deVentasDelDia).toBe('10000.00')
    expect(caja.entro.deAbonosDeCreditos).toBe('7000.00')
  })

  it('no cuenta un recaudo anulado', async () => {
    const venta = await ventaEn(HOY, '10000.00', 'efectivo')
    await recaudoDe({ ventaId: venta.id }, cajaMenorId, '10000.00', HOY, true)

    const caja = await cajaDelDia(HOY)

    expect(caja.entro.total).toBe('0.00')
  })

  it('no cuenta el recaudo de otro día', async () => {
    const venta = await ventaEn(AYER, '10000.00', 'efectivo')
    await recaudoDe({ ventaId: venta.id }, cajaMenorId, '10000.00', AYER)

    const caja = await cajaDelDia(HOY)

    expect(caja.entro.total).toBe('0.00')
  })

  /*
   * Una cuenta sin movimiento no aparece. Listar las cinco cuentas con `0.00`
   * convertiría el desglose en una tabla de ceros donde hay que buscar el dato,
   * que es lo contrario de lo que sirve al cerrar la caja.
   */
  it('omite las cuentas que no recibieron nada', async () => {
    const venta = await ventaEn(HOY, '10000.00', 'efectivo')
    await recaudoDe({ ventaId: venta.id }, cajaMenorId, '10000.00', HOY)

    const caja = await cajaDelDia(HOY)

    expect(caja.entro.porCuenta.map((c) => c.cuentaId)).toEqual([cajaMenorId])
  })
})

/**
 * ── El puente entre los dos lados ───────────────────────────────────────────
 *
 * Es la única verificación que el reporte puede hacer sobre sí mismo, y la
 * razón por la que vale la pena devolver los dos lados juntos.
 */
describe('el puente entre lo vendido y lo que entró', () => {
  it('cuadra cuando cada venta cobrada tiene su recaudo', async () => {
    const enEfectivo = await ventaEn(HOY, '10000.00', 'efectivo')
    const porBanco = await ventaEn(HOY, '25000.00', 'transferencia')
    await ventaEn(HOY, '40000.00', 'credito')
    await recaudoDe({ ventaId: enEfectivo.id }, cajaMenorId, '10000.00', HOY)
    await recaudoDe({ ventaId: porBanco.id }, bancoId, '25000.00', HOY)

    const caja = await cajaDelDia(HOY)

    expect(caja.cuadra).toBe(true)
  })

  it('el crédito no lo descuadra: esa plata no entró', async () => {
    await ventaEn(HOY, '40000.00', 'credito')

    const caja = await cajaDelDia(HOY)

    expect(caja.vendido.aCredito).toBe('40000.00')
    expect(caja.entro.total).toBe('0.00')
    expect(caja.cuadra).toBe(true)
  })

  /*
   * El caso que el reporte existe para delatar: una venta en efectivo sin su
   * movimiento. Es exactamente lo que pasa con las 1.025 ventas anteriores al
   * 15-dic-2026, y lo que pasaría si alguien escribiera una venta salteando el
   * puente.
   */
  it('no cuadra cuando una venta cobrada no dejó movimiento', async () => {
    await ventaEn(HOY, '10000.00', 'efectivo')

    const caja = await cajaDelDia(HOY)

    expect(caja.cuadra).toBe(false)
  })

  it('el abono de un crédito viejo tampoco lo descuadra', async () => {
    const cobro = await cobroEn(HOY, '7000.00')
    await recaudoDe({ cobroId: cobro.id }, cajaMenorId, '7000.00', HOY)

    const caja = await cajaDelDia(HOY)

    expect(caja.cuadra).toBe(true)
  })
})

describe('un día sin nada', () => {
  it('contesta en ceros y cuadra', async () => {
    const caja = await cajaDelDia(HOY)

    expect(caja).toEqual({
      dia: HOY,
      vendido: {
        total: '0.00',
        enEfectivo: '0.00',
        porTransferencia: '0.00',
        aCredito: '0.00',
      },
      entro: {
        total: '0.00',
        deVentasDelDia: '0.00',
        deAbonosDeCreditos: '0.00',
        porCuenta: [],
      },
      cuadra: true,
    })
  })
})
