import { and, asc, desc, eq, isNotNull, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { cuentasDeDinero, movimientosDeDinero, ventas } from '@/db/schema'
import { diaEnLaPlanta } from '@/lib/dia'
import { aCentavos, aMonto } from '@/modules/ventas/precio'

/**
 * La caja del día — RN-GAS-21.
 *
 * ── Dos preguntas, no una ───────────────────────────────────────────────────
 *
 * Quien cierra la caja necesita saber dos cosas distintas, y confundirlas es
 * justamente el problema que este reporte viene a resolver:
 *
 *   - **Vendido**: cuánto se vendió hoy, crédito incluido. Base devengo.
 *   - **Entró**: cuánta plata entró hoy y a qué cuenta. Base caja.
 *
 * No son el mismo número. Una venta a crédito suma a «vendido» y no a «entró»;
 * el abono de un crédito de marzo suma a «entró» y no a «vendido». Devolver uno
 * solo obliga a reconstruir el otro de memoria, y ahí es donde aparecen las
 * conclusiones falsas: «vendí 300 y en el cajón hay 180, falta plata».
 *
 * Es el mismo par de libros que separa
 * [el extracto del contador](/dominio/contador/) del libro de dinero. Acá se
 * muestran lado a lado porque la pregunta del cierre de caja los necesita a los
 * dos, no porque sean el mismo.
 *
 * ── Por qué no es una tabla ─────────────────────────────────────────────────
 *
 * Una «caja del día» materializada sería un tercer lugar donde vive el mismo
 * hecho, con su propia forma de desincronizarse. Esto es una consulta: las
 * ventas y los movimientos ya están escritos, y lo único que falta es
 * preguntarles bien.
 */

export interface MontoPorCuenta {
  cuentaId: string
  nombre: string
  tipo: 'caja_menor' | 'caja_mayor' | 'banco'
  monto: string
}

export interface CajaDelDia {
  /** `YYYY-MM-DD`, el día de la planta. */
  dia: string
  /** Base devengo: lo que se vendió, haya entrado la plata o no. */
  vendido: {
    total: string
    enEfectivo: string
    porTransferencia: string
    aCredito: string
  }
  /** Base caja: la plata que de verdad entró, y dónde está. */
  entro: {
    total: string
    /** Lo que entró por ventas cobradas en el acto HOY. */
    deVentasDelDia: string
    /** Lo que entró por abonos de créditos anteriores. */
    deAbonosDeCreditos: string
    /** Solo las cuentas que recibieron algo, de mayor a menor. */
    porCuenta: MontoPorCuenta[]
  }
  /**
   * ── La única verificación que el reporte puede hacer sobre sí mismo ───────
   *
   * Lo vendido hoy en efectivo y por transferencia tiene que ser exactamente lo
   * que entró hoy por ventas del día. Si no coincide, hay una venta cobrada sin
   * su movimiento —o un movimiento de más—, y eso se dice en vez de
   * disimularlo.
   *
   * El crédito no entra en la cuenta: esa plata no llegó. Los abonos tampoco:
   * no son ventas de hoy.
   *
   * Las ventas anteriores al 15-dic-2026 no tienen movimiento a propósito, así
   * que un día viejo va a decir `false`. Es correcto: ESE día, el libro no
   * explica esa plata.
   */
  cuadra: boolean
}

export async function cajaDelDia(dia: string): Promise<CajaDelDia> {
  const [porMedioDePago, porCuenta, porOrigen] = await Promise.all([
    /*
     * Se agrupa por medio de pago y no se traen las filas: para un día de
     * mostrador son cientos de ventas, y lo único que se quiere son tres
     * números. El extracto sí las trae, porque ahí la lista ES el reporte.
     */
    db
      .select({
        medioDePago: ventas.medioDePago,
        total: sql<string>`sum(${ventas.total})`,
      })
      .from(ventas)
      .where(and(eq(diaEnLaPlanta(ventas.createdAt), dia), eq(ventas.estado, 'confirmada')))
      .groupBy(ventas.medioDePago),

    db
      .select({
        cuentaId: cuentasDeDinero.id,
        nombre: cuentasDeDinero.nombre,
        tipo: cuentasDeDinero.tipo,
        monto: sql<string>`sum(${movimientosDeDinero.monto})`,
      })
      .from(movimientosDeDinero)
      .innerJoin(cuentasDeDinero, eq(cuentasDeDinero.id, movimientosDeDinero.cuentaId))
      .where(esRecaudoDelDia(dia))
      .groupBy(cuentasDeDinero.id, cuentasDeDinero.nombre, cuentasDeDinero.tipo)
      /*
       * De mayor a menor, que es como se lee al cerrar: primero dónde está el
       * grueso. El nombre y el id cierran el orden — RN-VEN-19: dos cuentas con
       * el mismo monto empatarían, y un orden parcial no se cae, se pone de
       * acuerdo con el plan y cambia entre dos corridas del mismo reporte.
       */
      .orderBy(
        desc(sql`sum(${movimientosDeDinero.monto})`),
        asc(cuentasDeDinero.nombre),
        asc(cuentasDeDinero.id),
      ),

    /*
     * El mismo conjunto de filas, partido por su origen. Dos consultas y no una
     * con `CASE` porque la de arriba agrupa por cuenta y esta por origen: una
     * sola tendría que agrupar por los dos y después sumar en memoria, que es
     * la forma larga de pedirle a la base que haga lo que ya sabe hacer.
     */
    db
      .select({
        deVenta: isNotNull(movimientosDeDinero.ventaRelacionada),
        monto: sql<string>`sum(${movimientosDeDinero.monto})`,
      })
      .from(movimientosDeDinero)
      .where(esRecaudoDelDia(dia))
      .groupBy(isNotNull(movimientosDeDinero.ventaRelacionada)),
  ])

  const vendido = { efectivo: 0, transferencia: 0, credito: 0 }
  for (const fila of porMedioDePago) {
    if (fila.medioDePago) vendido[fila.medioDePago] += aCentavos(fila.total)
  }

  let deVentas = 0
  let deAbonos = 0
  for (const fila of porOrigen) {
    if (fila.deVenta) deVentas += aCentavos(fila.monto)
    else deAbonos += aCentavos(fila.monto)
  }

  const cobradoEnElActo = vendido.efectivo + vendido.transferencia

  return {
    dia,
    vendido: {
      total: aMonto(vendido.efectivo + vendido.transferencia + vendido.credito),
      enEfectivo: aMonto(vendido.efectivo),
      porTransferencia: aMonto(vendido.transferencia),
      aCredito: aMonto(vendido.credito),
    },
    entro: {
      total: aMonto(deVentas + deAbonos),
      deVentasDelDia: aMonto(deVentas),
      deAbonosDeCreditos: aMonto(deAbonos),
      porCuenta: porCuenta.map((fila) => ({
        cuentaId: fila.cuentaId,
        nombre: fila.nombre,
        tipo: fila.tipo,
        monto: aMonto(aCentavos(fila.monto)),
      })),
    },
    cuadra: cobradoEnElActo === deVentas,
  }
}

/**
 * Un recaudo vivo del día.
 *
 * `anulado = false` y no `efecto <> 0`: la columna generada ya pone el efecto en
 * cero al anular, pero sumar `efecto` daría lo mismo con una diferencia
 * importante —un recaudo anulado seguiría contando como fila y su cuenta
 * aparecería en el desglose con `0.00`—. Acá no se quiere la cuenta: se quiere
 * que no esté.
 */
function esRecaudoDelDia(dia: string) {
  return and(
    eq(movimientosDeDinero.tipoDeIngreso, 'recaudo_de_ventas'),
    eq(movimientosDeDinero.anulado, false),
    eq(movimientosDeDinero.ocurridoEl, dia),
  )
}
