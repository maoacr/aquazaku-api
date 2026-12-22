import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, db } from '@/db/client'
import { clientes, cobros, cuentasDeDinero, lineasDeVenta, productos, proveedores } from '@/db/schema'
import { crearInsumo } from '@/modules/insumos/service'
import { registrarCompra } from '@/modules/proveedores/compras'
import { hoyEnLaPlanta } from '@/lib/dia'
import { registrarSaldoInicial } from '@/modules/gastos/libro'
import { crearLoteConEntrada } from '@/modules/stock/service'
import { registrarDevolucion } from '@/modules/ventas/devoluciones'
import { registrarCobro } from '@/modules/ventas/cobros'
import { registrarVenta } from '@/modules/ventas/venta'
import { direccionDe } from '@/test/fixtures'
import { resetDb } from '@/test/db'
import { extracto } from '@/modules/contador/extracto'

/** Lo que la ruta le pasa al servicio para que escriba la bitácora. */
const UN_CONTEXTO = { userId: null, rolEjercido: ['admin'], requestId: 'req-de-prueba' }

/**
 * El extracto de movimientos — M11, RN-CON-03 y 04.
 *
 * ── Qué se prueba acá ───────────────────────────────────────────────────────
 *
 * Que los cinco movimientos de plata caigan en UNA sola vista, con el signo
 * correcto, dentro del rango pedido, y que la suma cuadre contra su propia
 * descomposición.
 *
 * Lo que NO se prueba es contabilidad: Aquazaku no lleva partida doble ni
 * pretende hacerlo (ver /dominio/contador/).
 */

const HOY = '2026-08-28'
/**
 * ── Un rango que SIEMPRE contiene hoy ───────────────────────────────────────
 *
 * Los fixtures que pasan por los servicios de verdad se fechan con `now()`: no
 * se les puede dictar la fecha sin saltearse la garantía que se está probando.
 *
 * Anclar esos tests a un mes fijo hace que la suite se ponga roja SOLA al
 * cambiar el mes. Pasó el 1-sep-2026: siete tests que llevaban días en verde
 * amanecieron rojos sin que nadie tocara una línea, y el primer reflejo fue
 * buscar el bug en el cambio recién escrito.
 *
 * Lo que se prueba de acá para abajo es la CLASIFICACIÓN —qué entra, qué sale,
 * con qué signo—, no el filtro de fechas. Ese tiene su propio bloque arriba,
 * con fechas fijas y fixtures fechados a mano.
 */
const SIEMPRE = { desde: '2000-01-01', hasta: new Date().toISOString().slice(0, 10) }

const DESDE = '2026-08-01'
const HASTA = '2026-08-31'

let clienteId: string
let proveedorId: string
let tapaId: string
/** La caja de la que sale la plata de las compras — RN-GAS-11. */
let cajaId: string
/** Lo que hace falta para vender de verdad, y no por `insert` — ver «las dos bases». */
let productoId: string
let direccionId: string

beforeEach(async () => {
  await resetDb()

  const [c] = await db
    .insert(clientes)
    .values({
      nombreLibre: 'Panadería del Centro',
      tipoDocumento: 'NIT',
      numeroDocumento: '900456789',
      tipo: 'comercial',
      verificacionEstado: 'verificado',
      verificadoEn: new Date(),
      verificacionMetodo: 'admin_oficial',
      creditoHabilitado: true,
    })
    .returning()
  clienteId = c!.id

  const [p] = await db.insert(proveedores).values({ nombre: 'Plásticos del Caribe' }).returning()
  proveedorId = p!.id

  tapaId = (await crearInsumo({ codigo: 'TAPA', nombre: 'Tapa de botellón', minimo: 200 }, UN_CONTEXTO)).id

  /*
   * ── La venta se registra con el servicio, no con un `insert` ──────────────
   *
   * El primer intento de este archivo insertaba en `ventas` directo, y la base
   * lo rechazó: `venta_de_producto_tiene_lineas` exige que un total salga de
   * algún lado. Buen trigger — un total sin líneas no es una venta, es un
   * número. Así que hace falta un producto con stock y una dirección, que es
   * lo mínimo para que `registrarVenta` acepte.
   *
   * Los precios son de $10.000 redondos a propósito: las aserciones de abajo
   * hablan de clasificación —qué base toca cada hecho—, y un precio con
   * centavos haría leer aritmética en vez de la regla que se está probando.
   */
  const [producto] = await db
    .insert(productos)
    .values({
      codigo: 'BOT_20L',
      nombre: 'Recarga de botellón de 20 L',
      presentacion: 'botellon',
      contenidoMl: 20000,
      unidades: 1,
      precioResidencial: '10000.00',
      precioComercial: '10000.00',
      precioMinimo: '8000.00',
    })
    .returning()
  productoId = producto!.id

  await crearLoteConEntrada(
    { productoId, fechaEmpaque: hoyEnLaPlanta(), cantidad: 100, tipo: 'produccion', registradoPor: null },
    db,
  )
  direccionId = await direccionDe(clienteId)

  /*
   * Desde M17 una compra de contado descuenta de una cuenta (RN-GAS-11), así
   * que la caja necesita con qué pagar. El extracto no mira el libro de dinero
   * —son dos libros distintos, RN-GAS-21— pero la compra no se puede registrar
   * sin cuenta, y es la compra lo que este archivo necesita para probar.
   */
  const [caja] = await db.select().from(cuentasDeDinero)
  cajaId = caja!.id
  await registrarSaldoInicial(
    { cuentaId: cajaId, monto: '99999999', ocurridoEl: hoyEnLaPlanta(), concepto: 'caja de pruebas' },
    null,
    UN_CONTEXTO,
  )
})

afterAll(async () => {
  await closeDb()
})

const unaCompra = (total: string) =>
  registrarCompra(
    {
      proveedorId,
      medioDePago: 'efectivo',
      cuentaId: cajaId,
      lineas: [{ insumoId: tapaId, cantidad: 100, costoUnitario: total }],
    },
    null,
    UN_CONTEXTO,
  )

describe('el rango de fechas', () => {
  it('sin movimientos, el extracto está vacío y no rompe', async () => {
    const r = await extracto({ desde: DESDE, hasta: HASTA })

    expect(r.movimientos).toHaveLength(0)
    expect(r.totales.caja.entradas).toBe('0.00')
    expect(r.totales.caja.salidas).toBe('0.00')
    expect(r.totales.devengado.ingresos).toBe('0.00')
  })

  /*
   * El `hasta` es INCLUSIVO. Un contador que pide «agosto» espera que el 31
   * esté adentro; excluirlo pierde un día entero de operación y el error no se
   * nota hasta que alguien concilia contra el banco.
   */
  it('el último día del rango entra', async () => {
    await db.insert(cobros).values({
      clienteId,
      monto: '50000.00',
      medioDePago: 'efectivo',
      createdAt: new Date('2026-08-31T23:30:00-05:00'),
    })

    expect((await extracto({ desde: DESDE, hasta: HASTA })).movimientos).toHaveLength(1)
  })

  it('lo de antes del rango no entra', async () => {
    await db.insert(cobros).values({
      clienteId,
      monto: '50000.00',
      medioDePago: 'efectivo',
      createdAt: new Date('2026-07-31T10:00:00-05:00'),
    })

    expect((await extracto({ desde: DESDE, hasta: HASTA })).movimientos).toHaveLength(0)
  })
})

describe('los cinco movimientos caen en una sola vista — RN-CON-04', () => {
  it('una compra entra como SALIDA', async () => {
    await unaCompra('1200.00')

    const r = await extracto(SIEMPRE)

    expect(r.movimientos).toHaveLength(1)
    expect(r.movimientos[0]!.tipo).toBe('compra')
    expect(r.movimientos[0]!.signo).toBe(-1)
    expect(r.movimientos[0]!.contraparte).toBe('Plásticos del Caribe')
    // De contado: se causó el costo y la plata salió, en el mismo acto.
    expect(r.totales.caja.salidas).toBe('120000.00')
    expect(r.totales.devengado.egresos).toBe('120000.00')
  })

  it('un cobro entra como ENTRADA, con su cliente', async () => {
    await db.insert(cobros).values({ clienteId, monto: '80000.00', medioDePago: 'transferencia' })

    const r = await extracto(SIEMPRE)

    expect(r.movimientos[0]!.tipo).toBe('cobro')
    expect(r.movimientos[0]!.signo).toBe(1)
    expect(r.movimientos[0]!.contraparte).toBe('Panadería del Centro')
    expect(r.totales.caja.entradas).toBe('80000.00')
  })

  it('vienen ordenados por fecha, que es como se concilia', async () => {
    await db.insert(cobros).values([
      { clienteId, monto: '10.00', medioDePago: 'efectivo', createdAt: new Date('2026-08-20T10:00:00Z') },
      { clienteId, monto: '20.00', medioDePago: 'efectivo', createdAt: new Date('2026-08-05T10:00:00Z') },
    ])

    const r = await extracto(SIEMPRE)

    expect(r.movimientos.map((m) => m.monto)).toEqual(['20.00', '10.00'])
  })

  /*
   * De cualquier fila se llega al documento y a quién lo registró — RN-CON-06.
   * Cuando un número no cuadra, la pregunta siguiente es siempre «¿de dónde
   * salió esto?», y sin esta columna la respuesta es abrir la base de datos.
   */
  it('cada fila trae su documento', async () => {
    const { compra } = await unaCompra('500.00')

    const r = await extracto(SIEMPRE)

    expect(r.movimientos[0]!.documentoId).toBe(compra.id)
  })
})

/**
 * ── Cómo entró la plata, no si la suma cierra — RN-CON-03 ──────────────────
 *
 * Este bloque se llamaba «el cuadre» y afirmaba que el extracto se verifica
 * contra su propia descomposición. No se verificaba: el `cuadra` que probaba
 * comparaba dos cifras calculadas sobre el MISMO conjunto de filas, así que la
 * igualdad era tautológica y nunca pudo dar `false`. Con `medio_de_pago` en
 * `NOT NULL` en las tres tablas, tampoco había cómo construir el caso.
 *
 * Lo que sí tiene sentido probar es la descomposición: que de lo que entró a
 * caja se sepa cuánto fue efectivo y cuánto transferencia. El cuadre de verdad
 * es contra el libro de dinero, y no vive en este archivo.
 */
describe('cómo entró la plata a caja', () => {
  it('las entradas de caja se descomponen en efectivo y transferencia', async () => {
    await db.insert(cobros).values([
      { clienteId, monto: '30000.00', medioDePago: 'efectivo' },
      { clienteId, monto: '70000.00', medioDePago: 'transferencia' },
    ])

    const r = await extracto(SIEMPRE)

    expect(r.totales.caja.entradas).toBe('100000.00')
    expect(r.totales.caja.porMedioDePago.efectivo).toBe('30000.00')
    expect(r.totales.caja.porMedioDePago.transferencia).toBe('70000.00')
  })

  it('el neto de caja es lo que entró menos lo que salió', async () => {
    await db.insert(cobros).values({ clienteId, monto: '200000.00', medioDePago: 'efectivo' })
    await unaCompra('500.00')

    const r = await extracto(SIEMPRE)

    // 200.000 de cobro − 50.000 de compra (100 × 500)
    expect(r.totales.caja.neto).toBe('150000.00')
  })
})

describe('el filtro por tipo', () => {
  it('deja solo lo pedido', async () => {
    await db.insert(cobros).values({ clienteId, monto: '80000.00', medioDePago: 'efectivo' })
    await unaCompra('500.00')

    const r = await extracto({ ...SIEMPRE, tipos: ['compra'] })

    expect(r.movimientos).toHaveLength(1)
    expect(r.movimientos[0]!.tipo).toBe('compra')
  })

  /*
   * Los totales se calculan sobre lo FILTRADO, no sobre todo el período. Un
   * total que no corresponde a las filas que se están viendo es peor que no
   * mostrarlo: nadie lo verifica sumando a mano.
   */
  it('y los totales corresponden a lo filtrado, no al período entero', async () => {
    await db.insert(cobros).values({ clienteId, monto: '80000.00', medioDePago: 'efectivo' })
    await unaCompra('500.00')

    const r = await extracto({ ...SIEMPRE, tipos: ['cobro'] })

    expect(r.totales.caja.entradas).toBe('80000.00')
    expect(r.totales.caja.salidas).toBe('0.00')
  })
})

describe('un rango al revés no es un rango', () => {
  it('se rechaza en vez de devolver vacío', async () => {
    await expect(extracto({ desde: HASTA, hasta: DESDE })).rejects.toMatchObject({
      code: 'RANGO_INVALIDO',
    })
  })
})

/**
 * El orden del extracto no depende del plan — RN-VEN-19.
 *
 * ── Por qué hace falta forzar el empate ─────────────────────────────────────
 *
 * Un cobro lleva el `defaultNow()` del insert, así que dos cobros empatados al
 * microsegundo no pasan en la vida real. Ese es justamente el problema: con
 * datos normales, un `ORDER BY` incompleto y uno completo devuelven lo mismo, y
 * un test sobre datos normales no distingue entre los dos.
 *
 * Es el mismo error que ya se pagó en ventas: ahí el empate se creía
 * improbable, hasta que `ocurrioEn` ancló todo al mediodía y el listado empezó a
 * devolver dos órdenes distintos según el plan que eligiera Postgres.
 *
 * Así que el empate se fabrica. Dos cobros con el MISMO `created_at` exacto, y
 * la afirmación es que el extracto los devuelve siempre en el mismo orden —el
 * de su clave primaria— y no en el que le quede cómodo al planner.
 */
describe('el orden del extracto es total', () => {
  const MISMO_INSTANTE = new Date('2026-08-15T12:00:00-05:00')

  /*
   * ── Diez cobros, y no tres ───────────────────────────────────────────────
   *
   * El número es la fuerza del test. Los `id` son UUID aleatorios, así que sin
   * `ORDER BY` las filas vuelven en el orden del heap —el de inserción— y la
   * afirmación «salen ordenadas por id» pasa de casualidad con probabilidad
   * `1/n!`.
   *
   * Con tres eso es 1 en 6, y se midió: la primera ablación pasó en verde por
   * pura suerte antes de fallar seis veces seguidas. Un test que acierta una de
   * cada seis veces no es un guardia, es una moneda.
   *
   * Con diez, 1 en 3.628.800.
   */
  it('diez cobros del mismo instante salen en orden de id, no al azar', async () => {
    await db.insert(cobros).values(
      Array.from({ length: 10 }, (_, i) => ({
        clienteId,
        monto: `${(i + 1) * 1000}.00`,
        medioDePago: 'efectivo' as const,
        createdAt: MISMO_INSTANTE,
      })),
    )

    const { movimientos } = await extracto({ desde: DESDE, hasta: HASTA, tipos: ['cobro'] })
    expect(movimientos).toHaveLength(10)

    const ids = movimientos.map((m) => m.documentoId)
    expect(ids).toEqual([...ids].sort())
  })
})

/**
 * ── Las dos bases: devengo y caja — RN-GAS-21 ───────────────────────────────
 *
 * El extracto contesta DOS preguntas que no se responden con el mismo número:
 * cuánto se facturó (base devengo) y cuánta plata se movió (base caja). El
 * encabezado de `extracto.ts` ya lo advertía —«Sumarlos como si fueran lo mismo
 * daría el doble»— y el total lo hacía igual: la venta a crédito entraba con
 * `signo: 1` y su cobro también, los dos al mismo acumulador.
 *
 * Medido contra `aquazaku_dev` antes de escribir esto: $665.000 vendidos a
 * crédito con sus cobros ya registrados daban $1.330.000 de entradas. Sobre una
 * operación de $2,9 M, el «Neto del período» del tablero estaba inflado 23 %.
 * Acá los montos son redondos para que se lea la regla y no la aritmética.
 *
 * Lo que fija este bloque es que cada hecho aporte a la base que le
 * corresponde, y SOLO a esa. Es la distinción que RN-GAS-21 llama «las dos
 * preguntas que hay que poder contestar por separado».
 */
describe('las dos bases: devengo y caja', () => {
  /** Deja al cliente debiendo `cantidad × $10.000`. */
  const venderACredito = (cantidad: number) =>
    registrarVenta(
      { medioDePago: 'credito', clienteId, direccionId, items: [{ productoId, cantidad }], hoy: hoyEnLaPlanta() },
      null,
      UN_CONTEXTO,
    )

  const venderDeContado = (cantidad: number) =>
    registrarVenta(
      { medioDePago: 'efectivo', clienteId, direccionId, items: [{ productoId, cantidad }], hoy: hoyEnLaPlanta() },
      null,
      UN_CONTEXTO,
    )

  /*
   * ── El test que faltaba ───────────────────────────────────────────────────
   *
   * Los dos tests de cuadre que ya existían insertaban cobros SIN su venta —un
   * escenario que `cobros.ts` rechaza en producción, porque no se puede cobrar
   * una deuda que no nació de una venta a crédito. Por eso nunca tocaron este
   * caso, que es el único en que las dos bases se separan de verdad.
   */
  it('una venta a crédito y su cobro no se cuentan dos veces', async () => {
    await venderACredito(5) // $50.000
    await registrarCobro({ clienteId, monto: '50000.00', medioDePago: 'efectivo' }, null, UN_CONTEXTO)

    const { totales } = await extracto(SIEMPRE)

    // Se facturó 50.000, una vez.
    expect(totales.devengado.ingresos).toBe('50000.00')
    // Y entró 50.000, una vez: el cobro. La venta a crédito no movió plata.
    expect(totales.caja.entradas).toBe('50000.00')
  })

  it('la venta a crédito es devengo y todavía no es caja', async () => {
    await venderACredito(10)

    const { totales } = await extracto(SIEMPRE)

    expect(totales.devengado.ingresos).toBe('100000.00')
    expect(totales.caja.entradas).toBe('0.00')
  })

  /*
   * La de contado es el caso que confunde: aporta a las DOS bases por el mismo
   * monto, y es correcto. Se facturó y la plata entró, en el mismo acto.
   */
  it('la venta de contado es devengo y es caja, por el mismo monto', async () => {
    await venderDeContado(5)

    const { totales } = await extracto(SIEMPRE)

    expect(totales.devengado.ingresos).toBe('50000.00')
    expect(totales.caja.entradas).toBe('50000.00')
  })

  it('un cobro parcial entra a caja sin volver a facturar nada', async () => {
    await venderACredito(8) // $80.000
    await registrarCobro({ clienteId, monto: '30000.00', medioDePago: 'efectivo' }, null, UN_CONTEXTO)

    const { totales } = await extracto(SIEMPRE)

    expect(totales.devengado.ingresos).toBe('80000.00')
    expect(totales.caja.entradas).toBe('30000.00')
  })

  /*
   * ── La devolución no mueve caja, y el código ya lo sabía ───────────────────
   *
   * `extracto.ts` le pone `medioDePago: null` con un comentario que dice
   * «acredita contra la deuda, no mueve caja» — y después la metía a `salidas`
   * igual. Acá queda fijado de qué lado cae.
   *
   * ── Resta de lo facturado, y no suma a lo causado ─────────────────────────
   *
   * Hasta el 18-dic-2026 caía en `egresos`: el `resultado` salía igual —90.000
   * menos 20.000 son 70.000 se reste arriba o se sume abajo— pero «Se facturó»
   * quedaba en 90.000, y «Se causó» mezclaba compras con devoluciones, que no
   * se parecen en nada.
   *
   * Lo devuelto nunca fue venta. Dejarlo sumado arriba es facturación fantasma:
   * quien lee «se facturó 90.000» cree que vendió 90.000.
   */
  it('la devolución resta de lo facturado y no toca la caja', async () => {
    const { venta } = await venderACredito(9) // $90.000
    const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

    await registrarDevolucion(
      {
        lineaId: linea!.id,
        cantidad: 2,
        motivo: 'Llegaron dos botellones con la tapa rota y el cliente los devolvió',
        estadoProducto: 'danado',
      },
      null,
      UN_CONTEXTO,
    )

    const { totales } = await extracto(SIEMPRE)

    // 90.000 facturados menos 20.000 devueltos.
    expect(totales.devengado.ingresos).toBe('70000.00')
    // Y NO cae del lado de lo causado: ahí solo van las compras.
    expect(totales.devengado.egresos).toBe('0.00')
    expect(totales.caja.salidas).toBe('0.00')
  })

  /*
   * ── El total se tiene que poder explicar ──────────────────────────────────
   *
   * Restar sin decir cuánto se restó deja a quien lee con un número más chico
   * y ninguna forma de saber por qué. `devoluciones` es lo que permite que la
   * pantalla diga «neto de $20.000 devueltos» en vez de mostrar un 70.000 que
   * no coincide con ninguna venta.
   */
  it('lo devuelto se informa aparte, para que el total se pueda explicar', async () => {
    const { venta } = await venderACredito(9) // $90.000
    const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

    await registrarDevolucion(
      {
        lineaId: linea!.id,
        cantidad: 2,
        motivo: 'Llegaron dos botellones con la tapa rota y el cliente los devolvió',
        estadoProducto: 'danado',
      },
      null,
      UN_CONTEXTO,
    )

    const { totales } = await extracto(SIEMPRE)

    expect(totales.devengado.devoluciones).toBe('20000.00')
    // Sin devoluciones el renglón va en cero, no desaparece.
    expect((await extracto({ ...SIEMPRE, tipos: ['venta'] })).totales.devengado.devoluciones).toBe(
      '0.00',
    )
  })

  /*
   * El margen es el mismo por los dos caminos. Que no cambie es lo que dice
   * que esto fue mover una cifra de renglón y no corregir una cuenta.
   */
  it('el margen no cambia por dónde cae la devolución', async () => {
    const { venta } = await venderACredito(9) // $90.000
    const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

    await registrarDevolucion(
      {
        lineaId: linea!.id,
        cantidad: 2,
        motivo: 'Llegaron dos botellones con la tapa rota y el cliente los devolvió',
        estadoProducto: 'danado',
      },
      null,
      UN_CONTEXTO,
    )

    expect((await extracto(SIEMPRE)).totales.devengado.resultado).toBe('70000.00')
  })

  /*
   * ── La de contado también resta, aunque no acredite deuda ─────────────────
   *
   * El extracto usaba `montoAcreditado` como monto de la devolución, y eso vale
   * `0.00` cuando la venta fue de contado: no hay deuda que bajar. La fila
   * aparecía en la tabla como «Devolución … −$ 0» y «Se facturó» seguía
   * contando la venta entera, con el producto ya de vuelta en la planta.
   *
   * Lo facturado y lo acreditado son dos preguntas: una es cuánto valía lo que
   * volvió, la otra cuánto se le bajó al cliente de lo que debe. El devengo usa
   * la primera.
   */
  it('la devolución de una venta de contado también resta, aunque no acredite deuda', async () => {
    const { venta } = await venderDeContado(5) // $50.000
    const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

    await registrarDevolucion(
      {
        lineaId: linea!.id,
        cantidad: 2,
        motivo: 'El cliente pagó en efectivo y devolvió dos botellones el mismo día',
        estadoProducto: 'sano',
        /* La venta se cobró en el acto, así que la plata tiene de dónde salir. */
        cuentaId: cajaId,
      },
      null,
      UN_CONTEXTO,
    )

    const { totales } = await extracto(SIEMPRE)

    expect(totales.devengado.ingresos).toBe('30000.00')
    expect(totales.devengado.devoluciones).toBe('20000.00')
    /*
     * Y la caja NO se toca: el sistema todavía no tiene cómo devolver plata.
     * Los $50.000 siguen en el cajón. Eso es un hueco conocido, no un descuido
     * de este test: acá queda fijado que hoy es así.
     */
    expect(totales.caja.entradas).toBe('50000.00')
  })

  /*
   * ── Lo pactado a crédito también baja ─────────────────────────────────────
   *
   * `aCredito` contesta cuánto de lo facturado se pactó a crédito. Si lo
   * facturado baja porque el cliente devolvió mercadería, lo pactado a crédito
   * sobre esa misma mercadería baja con él: esa plata ya no va a entrar, porque
   * la venta que la prometía no existió.
   *
   * Sin esto, una devolución grande sobre una venta a crédito deja `aCredito`
   * POR ENCIMA de `ingresos` — «falta cobrar más de lo que se facturó», que es
   * una frase imposible, y la pantalla la muestra con todas las letras.
   */
  it('la devolución de una venta a crédito baja lo pactado a crédito', async () => {
    const { venta } = await venderACredito(9) // $90.000
    const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

    await registrarDevolucion(
      {
        lineaId: linea!.id,
        cantidad: 2,
        motivo: 'Llegaron dos botellones con la tapa rota y el cliente los devolvió',
        estadoProducto: 'danado',
      },
      null,
      UN_CONTEXTO,
    )

    const { totales } = await extracto(SIEMPRE)

    expect(totales.devengado.ingresos).toBe('70000.00')
    // Y lo pactado a crédito queda en lo mismo: la venta entera era a crédito.
    expect(totales.devengado.aCredito).toBe('70000.00')
  })

  /*
   * ── Y la de contado no lo toca ────────────────────────────────────────────
   *
   * El contrapeso del test de arriba. Restar de `aCredito` cada vez que algo
   * vuelve es tan falso como no restar nunca: lo devuelto de una venta de
   * contado nunca se pactó a crédito, y bajarlo dejaría «falta cobrar» por
   * debajo de lo que de verdad falta cobrar.
   *
   * Por eso hay DOS ventas en este escenario: sin la de crédito al lado, un
   * `aCredito` en cero pasaría igual sin que nadie supiera si el renglón está
   * bien o simplemente vacío.
   */
  it('la devolución de una venta de contado no toca lo pactado a crédito', async () => {
    await venderACredito(3) // $30.000 pactados a crédito, intactos
    const { venta } = await venderDeContado(5) // $50.000, cobrados en el acto
    const [linea] = await db.select().from(lineasDeVenta).where(eq(lineasDeVenta.ventaId, venta.id))

    await registrarDevolucion(
      {
        lineaId: linea!.id,
        cantidad: 2,
        motivo: 'El cliente pagó en efectivo y devolvió dos botellones el mismo día',
        estadoProducto: 'sano',
        cuentaId: cajaId,
      },
      null,
      UN_CONTEXTO,
    )

    const { totales } = await extracto(SIEMPRE)

    // 30.000 + 50.000 facturados, menos los 20.000 que volvieron.
    expect(totales.devengado.ingresos).toBe('60000.00')
    // Y lo pactado a crédito sigue siendo el de la otra venta, entero.
    expect(totales.devengado.aCredito).toBe('30000.00')
  })

  /*
   * El resultado devengado y el neto de caja son números DISTINTOS sobre los
   * mismos hechos, y tienen que poder divergir. Que diverjan es la prueba de
   * que son dos preguntas y no dos nombres de la misma.
   */
  it('el resultado devengado y el neto de caja divergen, y está bien', async () => {
    await venderACredito(20) // $200.000 facturados, nada cobrado
    await unaCompra('300.00') // 100 × 300 = $30.000, de contado

    const { totales } = await extracto(SIEMPRE)

    // Devengo: se facturó 200.000 y se causó un costo de 30.000.
    expect(totales.devengado.resultado).toBe('170000.00')
    // Caja: no entró nada todavía, y salieron los 30.000 de la compra.
    expect(totales.caja.neto).toBe('-30000.00')
  })
})
