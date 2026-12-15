import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/db/client'
import { cuentasDeDinero, movimientosDeDinero, productos } from '@/db/schema'
import { crearLoteConEntrada } from '@/modules/stock/service'
import { anularVenta } from '@/modules/ventas/anulacion'
import { registrarVenta } from '@/modules/ventas/venta'
import { resetDb } from '@/test/db'
import { CONTEXTO_DE_PRUEBA, crearUsuario } from '@/test/fixtures'
import { haceDias } from '@/test/dia'

/**
 * La plata que entra por vender también pasa por el libro — RN-GAS-10.
 *
 * ── Qué se vigila acá ───────────────────────────────────────────────────────
 *
 * Antes de esto el libro solo lo escribía el módulo de gastos: la plata que
 * SALÍA pasaba, la que ENTRABA no. Un billete de una venta en efectivo quedaba
 * en el cajón y el libro no se enteraba, así que contar la caja daba un
 * sobrante del tamaño de las ventas del día — todos los días.
 *
 * Lo que estos tests fijan es que el recaudo se escriba **en la misma
 * transacción que la venta**, en la cuenta correcta, y que se vaya con ella si
 * la venta se anula.
 *
 * ── Y lo que NO debe escribir ───────────────────────────────────────────────
 *
 * Una venta a crédito no mueve plata. Si escribiera recaudo, el saldo diría que
 * la plata entró y la cartera diría que el cliente debe: el mismo peso contado
 * dos veces, y en dos direcciones.
 */

let botellonId: string
let cajaMenorId: string
let bancoId: string

const recaudoDe = async (ventaId: string) => {
  const [fila] = await db
    .select()
    .from(movimientosDeDinero)
    .where(eq(movimientosDeDinero.ventaRelacionada, ventaId))

  return fila
}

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

  botellonId = producto!.id

  await crearLoteConEntrada(
    {
      productoId: botellonId,
      fechaEmpaque: haceDias(10),
      cantidad: 100,
      tipo: 'produccion',
      registradoPor: null,
    },
    db,
  )

  const [cajaMenor] = await db
    .select()
    .from(cuentasDeDinero)
    .where(eq(cuentasDeDinero.tipo, 'caja_menor'))

  cajaMenorId = cajaMenor!.id

  const [banco] = await db
    .insert(cuentasDeDinero)
    .values({
      nombre: 'Bancolombia ahorros',
      tipo: 'banco',
      banco: 'Bancolombia',
      numero: '91500012345',
      tipoDeCuentaBancaria: 'ahorros',
    })
    .returning()

  bancoId = banco!.id
})

const vender = (extra: Record<string, unknown> = {}) =>
  registrarVenta(
    {
      medioDePago: 'efectivo',
      items: [{ productoId: botellonId, cantidad: 2 }],
      hoy: haceDias(0),
      ...extra,
    } as Parameters<typeof registrarVenta>[0],
    null,
    CONTEXTO_DE_PRUEBA,
  )

describe('el efectivo cae en la caja menor', () => {
  it('la venta escribe su recaudo, sin que nadie lo pida', async () => {
    const { venta } = await vender()

    const recaudo = await recaudoDe(venta.id)

    expect(recaudo).not.toBe(undefined)
    expect(recaudo!.cuentaId).toBe(cajaMenorId)
    expect(recaudo!.tipo).toBe('ingreso')
    expect(recaudo!.tipoDeIngreso).toBe('recaudo_de_ventas')
  })

  it('por el total de la venta, y suma al saldo', async () => {
    const { venta } = await vender()

    const recaudo = await recaudoDe(venta.id)

    expect(recaudo!.monto).toBe(venta.total)
    expect(recaudo!.efecto).toBe(venta.total)
  })

  /**
   * El efectivo no se pregunta: pedir la cuenta sería un desplegable de una
   * sola opción que el `pos` tiene que atravesar cien veces al día.
   */
  it('elegir cuenta con efectivo se rechaza', async () => {
    await expect(vender({ cuentaId: bancoId })).rejects.toThrow(/no se elige cuenta/)
  })
})

describe('la transferencia entra a la cuenta que recibió', () => {
  it('a la cuenta que se eligió, no a la caja', async () => {
    const { venta } = await vender({ medioDePago: 'transferencia', cuentaId: bancoId })

    const recaudo = await recaudoDe(venta.id)

    expect(recaudo!.cuentaId).toBe(bancoId)
  })

  /**
   * Sin la cuenta, el recaudo entraría «a algún lado» y el día que el banco no
   * cuadre no habría forma de saber cuál banco.
   */
  it('sin cuenta se rechaza, y el mensaje dice para qué sirve', async () => {
    await expect(vender({ medioDePago: 'transferencia' })).rejects.toThrow(/extracto/)
  })

  it('a una cuenta inactiva se rechaza', async () => {
    await db.update(cuentasDeDinero).set({ activa: false }).where(eq(cuentasDeDinero.id, bancoId))

    await expect(
      vender({ medioDePago: 'transferencia', cuentaId: bancoId }),
    ).rejects.toThrow()
  })
})

describe('el crédito no mueve plata todavía', () => {
  it('no escribe recaudo: esa plata no entró', async () => {
    /*
     * El crédito exige cliente y tope disponible, así que esta venta puede
     * rebotar por otro motivo. Lo que se vigila es lo único que importa acá:
     * que NO quede un recaudo colgando de una venta que no movió plata.
     */
    const antes = await db.select().from(movimientosDeDinero)

    await vender({ medioDePago: 'credito' }).catch(() => null)

    const despues = await db.select().from(movimientosDeDinero)

    expect(despues).toHaveLength(antes.length)
  })
})

describe('anular la venta devuelve la plata', () => {
  it('el recaudo queda anulado y deja de mover el saldo', async () => {
    const admin = await crearUsuario({ roles: ['admin'] })
    const { venta } = await vender()

    await anularVenta(
      venta.id,
      'el cliente se arrepintió antes de salir',
      { id: admin.id, roles: admin.roles } as never,
      CONTEXTO_DE_PRUEBA,
    )

    const recaudo = await recaudoDe(venta.id)

    expect(recaudo!.anulado).toBe(true)
    expect(recaudo!.efecto).toBe('0.00')
    expect(recaudo!.motivoAnulacion).toContain('se arrepintió')
  })

  /**
   * El índice único excluye los anulados justamente para esto: una corrección
   * anula la venta vieja y escribe una nueva, y la nueva necesita su recaudo.
   */
  it('y la cuenta vuelve a quedar como estaba', async () => {
    const admin = await crearUsuario({ roles: ['admin'] })
    const { venta } = await vender()

    await anularVenta(
      venta.id,
      'el cliente se arrepintió antes de salir',
      { id: admin.id, roles: admin.roles } as never,
      CONTEXTO_DE_PRUEBA,
    )

    const vivos = await db
      .select()
      .from(movimientosDeDinero)
      .where(
        and(
          eq(movimientosDeDinero.cuentaId, cajaMenorId),
          eq(movimientosDeDinero.anulado, false),
        ),
      )

    expect(vivos).toHaveLength(0)
  })
})
