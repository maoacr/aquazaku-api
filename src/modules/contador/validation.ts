import { z } from 'zod'

const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'la fecha va como 2026-08-31')

/**
 * El extracto — M11.
 *
 * Valida **forma**. Que el rango no venga al revés lo decide el servicio: es
 * una regla de negocio con su propio mensaje, y también se lo llama desde
 * adentro.
 *
 * `tipos` llega separado por coma porque es una query string. Se valida acá que
 * sean los cinco conocidos: un tipo inventado no rompería nada —el filtro
 * simplemente no lo encontraría— pero devolvería un extracto vacío que se lee
 * como «no hubo movimientos».
 */
export const esquemaDeExtracto = z.object({
  desde: fecha,
  hasta: fecha,
  tipos: z
    .string()
    .regex(
      /^(venta|recargo|cobro|devolucion|compra)(,(venta|recargo|cobro|devolucion|compra))*$/,
      'los tipos son venta, recargo, cobro, devolucion y compra, separados por coma',
    )
    .optional(),
})

/**
 * El resumen mensual — M11.
 *
 * Acepta MESES, no fechas. Un rango de fechas sueltas devolvería meses parciales
 * con pinta de meses completos, y nadie compara «enero» contra «medio enero» a
 * sabiendas: se compara sin mirar.
 */
export const esquemaDeResumenMensual = z.object({
  desde: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'el mes va como 2026-08'),
  hasta: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'el mes va como 2026-08'),
})

/**
 * Unidades vendidas por producto.
 *
 * Fechas sueltas y no meses, al revés que el resumen mensual: acá no hay una
 * secuencia que se compare contra sí misma, así que un rango parcial es una
 * pregunta legítima —«qué vendí esta semana»— y no un mes disfrazado de mes
 * completo.
 *
 * Que el rango no venga al revés lo sigue decidiendo el servicio, por lo mismo
 * que el extracto: es una regla de negocio con su propio mensaje.
 */
export const esquemaDeVentasPorProducto = z.object({
  desde: fecha,
  hasta: fecha,
})

/**
 * La caja del día — RN-GAS-21.
 *
 * Un solo día, y opcional: sin parámetro contesta por HOY, que es la pregunta
 * del 99 % de las veces —se consulta al cerrar la caja—. Un rango no tendría
 * sentido acá: «la caja de la semana» no es una caja, es un extracto, y ese
 * reporte ya existe.
 */
export const esquemaDeCajaDelDia = z.object({
  dia: fecha.optional(),
})
