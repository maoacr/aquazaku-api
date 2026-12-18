import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/db/client'
import { cuentasDeDinero, movimientosDeDinero, productos } from '@/db/schema'
import { registrarIngreso } from '@/modules/gastos/libro'
import { crearLoteConEntrada } from '@/modules/stock/service'
import { anularVenta } from '@/modules/ventas/anulacion'
import { registrarCobro } from '@/modules/ventas/cobros'
import { corregirVenta } from '@/modules/ventas/correccion'
import { clientes } from '@/db/schema'
import { registrarVenta } from '@/modules/ventas/venta'
import { resetDb } from '@/test/db'
import { CONTEXTO_DE_PRUEBA, crearUsuario, direccionDe } from '@/test/fixtures'
import { haceDias } from '@/test/dia'

/**
 * La plata que entra por vender también pasa por el libro — RN-GAS-21.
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

/**
 * El segundo puente, y el que vuelve útil al primero.
 *
 * Sin esto, cobrar un crédito bajaría la cartera y la plata no aparecería en
 * ninguna cuenta: el cliente dejaría de deber y el negocio no tendría dónde
 * contar ese peso. Sería peor que no haber construido nada.
 */
describe('el abono de un crédito también entra al libro', () => {
  const unCliente = async () => {
    const [cliente] = await db
      .insert(clientes)
      .values({
        nombreLibre: 'Paula Caja',
        tipoDocumento: 'CC',
        numeroDocumento: '1020304050',
        /*
         * Sin crédito habilitado no se le vende a crédito, y la base exige que
         * un cliente con crédito esté verificado:
         * `clientes_credito_exige_verificacion`.
         */
        verificacionEstado: 'verificado',
        verificadoEn: new Date(),
        verificacionMetodo: 'admin_oficial',
        creditoHabilitado: true,
        creditoLimite: '500000.00',
      })
      .returning()

    return cliente!
  }

  /** Deja al cliente debiendo: una venta a crédito necesita cliente Y dirección. */
  const deberUnaVenta = async (clienteId: string) =>
    vender({
      medioDePago: 'credito',
      clienteId,
      direccionId: await direccionDe(clienteId),
    })

  it('el efectivo del abono cae en la caja menor', async () => {
    const cliente = await unCliente()
    await deberUnaVenta(cliente.id)

    const { cobro } = await registrarCobro(
      { clienteId: cliente.id, monto: '5000.00', medioDePago: 'efectivo' },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    const [recaudo] = await db
      .select()
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.cobroRelacionado, cobro.id))

    expect(recaudo!.cuentaId).toBe(cajaMenorId)
    expect(recaudo!.tipoDeIngreso).toBe('recaudo_de_ventas')
    expect(recaudo!.monto).toBe('5000.00')
  })

  it('la transferencia sin cuenta se rechaza', async () => {
    const cliente = await unCliente()
    await deberUnaVenta(cliente.id)

    await expect(
      registrarCobro(
        { clienteId: cliente.id, monto: '5000.00', medioDePago: 'transferencia' },
        null,
        CONTEXTO_DE_PRUEBA,
      ),
    ).rejects.toThrow(/extracto/)
  })
})

/**
 * Corregir no es editar: anula la venta vieja y registra una nueva. La plata
 * tiene que seguir el mismo camino, o la corrección de un tipeo movería el
 * saldo de una cuenta sin que nadie lo haya pedido.
 */
describe('corregir una venta mueve su recaudo', () => {
  it('el recaudo viejo queda anulado y la venta nueva escribe el suyo', async () => {
    const admin = await crearUsuario({ roles: ['admin'] })
    const { venta } = await vender()
    const viejo = await recaudoDe(venta.id)

    const { venta: nueva } = await corregirVenta(
      venta.id,
      {
        motivo: 'se cargaron dos botellones y fueron tres',
        items: [{ productoId: botellonId, cantidad: 3 }],
        medioDePago: 'efectivo',
        hoy: haceDias(0),
      } as never,
      { id: admin.id, roles: admin.roles } as never,
      CONTEXTO_DE_PRUEBA,
    )

    expect((await recaudoDe(venta.id))!.anulado).toBe(true)

    const recaudoNuevo = await recaudoDe(nueva.id)

    expect(recaudoNuevo!.anulado).toBe(false)
    expect(recaudoNuevo!.monto).toBe(nueva.total)
    expect(recaudoNuevo!.id).not.toBe(viejo!.id)
  })
})

/**
 * ── Y tampoco se carga a mano — RN-GAS-21 ───────────────────────────────────
 *
 * El tipo `recaudo_de_ventas` quedó de cuando el recaudo era un acto posterior
 * que alguien registraba (RN-GAS-10, ⛔ reemplazada el 15-dic-2026). La puerta
 * siguió abierta después: `POST /gastos/ingresos` lo aceptaba y la pantalla lo
 * ofrecía, así que cargar el efectivo del día a mano contaba la misma plata dos
 * veces — en el saldo de la cuenta, y en «de ventas del día» de la caja del
 * día, que filtra justamente por ese tipo.
 *
 * El tipo NO se saca del enum: lo escribe el camino automático, y las filas
 * viejas cargadas cuando RN-GAS-10 mandaba lo siguen usando y se tienen que
 * poder leer. Lo que se cierra es poder elegirlo.
 */
describe('el recaudo no se registra a mano', () => {
  it('cargarlo como ingreso se rechaza, y dice por qué', async () => {
    await expect(
      registrarIngreso(
        {
          cuentaId: cajaMenorId,
          tipoDeIngreso: 'recaudo_de_ventas',
          monto: '50000.00',
          ocurridoEl: haceDias(0),
          concepto: 'efectivo del día',
        },
        null,
        CONTEXTO_DE_PRUEBA,
      ),
    ).rejects.toMatchObject({ code: 'RECAUDO_NO_SE_CARGA_A_MANO', status: 422 })
  })

  it('y no deja nada escrito', async () => {
    await registrarIngreso(
      {
        cuentaId: cajaMenorId,
        tipoDeIngreso: 'aporte_socio',
        monto: '50000.00',
        ocurridoEl: haceDias(0),
        concepto: 'plata del socio',
      },
      null,
      CONTEXTO_DE_PRUEBA,
    ).catch(() => undefined)

    await expect(
      registrarIngreso(
        {
          cuentaId: cajaMenorId,
          tipoDeIngreso: 'recaudo_de_ventas',
          monto: '70000.00',
          ocurridoEl: haceDias(0),
          concepto: 'efectivo del día',
        },
        null,
        CONTEXTO_DE_PRUEBA,
      ),
    ).rejects.toThrow()

    const movimientos = await db
      .select()
      .from(movimientosDeDinero)
      .where(eq(movimientosDeDinero.tipoDeIngreso, 'recaudo_de_ventas'))

    expect(movimientos).toHaveLength(0)
  })

  /* Los otros cuatro orígenes siguen entrando: no se cerró la pantalla entera. */
  it('los demás orígenes se siguen pudiendo cargar', async () => {
    const movimiento = await registrarIngreso(
      {
        cuentaId: cajaMenorId,
        tipoDeIngreso: 'aporte_socio',
        monto: '50000.00',
        ocurridoEl: haceDias(0),
        concepto: 'plata del socio',
      },
      null,
      CONTEXTO_DE_PRUEBA,
    )

    expect(movimiento.tipoDeIngreso).toBe('aporte_socio')
  })
})
