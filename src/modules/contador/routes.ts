import type { FastifyInstance } from 'fastify'
import { ErrorDeNegocio } from '@/lib/errors'
import { validar } from '@/lib/http'
import { requireAuth, requirePermission } from '@/modules/authz/middleware'
import { cajaDelDia } from './caja-del-dia'
import { carteraPorEdad } from './cartera'
import { extracto } from './extracto'
import { resumenMensual } from './mensual'
import { ventasPorProducto } from './ventas-por-producto'
import {
  esquemaDeCajaDelDia,
  esquemaDeExtracto,
  esquemaDeResumenMensual,
  esquemaDeVentasPorProducto,
} from './validation'
import { hoyEnLaPlanta } from '@/lib/dia'

/**
 * Lo que consulta el contador — M11.
 *
 * ── Solo lectura, y por eso no audita ───────────────────────────────────────
 *
 * Ninguna ruta acá cambia nada. `auditaLaRuta` existe para dejar rastro de
 * acciones sensibles ([ADR-0007](/decisiones/0007-auditoria-bloqueante/)), y una
 * consulta no lo es: anotar cada vez que alguien mira un reporte llenaría la
 * bitácora de ruido y haría más difícil encontrar lo que sí importa.
 *
 * ── Los permisos ya existían ────────────────────────────────────────────────
 *
 * `reportes:financieros` y `reportes:operativos` están en la matriz desde M0.
 * Este módulo no agrega ninguno: construye los endpoints que esa matriz ya
 * preveía.
 */
export async function contadorRoutes(app: FastifyInstance): Promise<void> {
  /**
   * El extracto de movimientos de plata — RN-CON-03 y 04.
   *
   * Va bajo `financieros` y no bajo `operativos`: muestra montos y medios de
   * pago. La distinción existe en la matriz porque el `pos` tiene
   * `operativos` en preparación y NO debería ver la plata del negocio.
   */
  app.get(
    '/reportes/extracto',
    { preHandler: [requireAuth, requirePermission('reportes', 'financieros')] },
    async (req, reply) => {
      const datos = validar(esquemaDeExtracto, req.query, reply)
      if (!datos) return

      try {
        return await extracto({
          desde: datos.desde,
          hasta: datos.hasta,
          /*
           * Los tipos llegan separados por coma —`?tipos=venta,cobro`— porque
           * es una query string, no un cuerpo JSON. Sin ninguno, vienen todos.
           */
          ...(datos.tipos && { tipos: datos.tipos.split(',') as never }),
        })
      } catch (err) {
        /*
         * Se traduce el error de negocio y NO se audita: es una consulta, no
         * una acción sensible (ADR-0007). Anotar cada rango mal escrito
         * llenaría la bitácora de ruido.
         */
        if (err instanceof ErrorDeNegocio) {
          return reply.code(err.status).send({ code: err.code, mensaje: err.message })
        }
        throw err
      }
    },
  )

  /**
   * Cartera por edad — RN-CON-05.
   *
   * `hoy` lo pone la ruta y no el cliente: es el único lugar donde corresponde
   * leer el reloj, y dejarlo entrar por parámetro permitiría pedir una cartera
   * «al 30 de junio» que el servicio no puede calcular bien —los cobros
   * posteriores ya están imputados—.
   */
  app.get(
    '/reportes/cartera',
    { preHandler: [requireAuth, requirePermission('reportes', 'financieros')] },
    async () => carteraPorEdad(hoyEnLaPlanta()),
  )

  /**
   * El resumen mensual — RN-CON-07.
   *
   * Una fila por mes con sus totales. Responde «cómo viene el año», que el
   * extracto no contesta sin pedirlo doce veces y sumar a mano.
   */
  app.get(
    '/reportes/mensual',
    { preHandler: [requireAuth, requirePermission('reportes', 'financieros')] },
    async (req, reply) => {
      const datos = validar(esquemaDeResumenMensual, req.query, reply)
      if (!datos) return

      try {
        return await resumenMensual(datos)
      } catch (err) {
        if (err instanceof ErrorDeNegocio) {
          return reply.code(err.status).send({ code: err.code, mensaje: err.message })
        }
        throw err
      }
    },
  )

  /**
   * La caja del día — RN-GAS-21.
   *
   * ── Por qué devuelve los dos lados juntos ─────────────────────────────────
   *
   * Lo vendido (base devengo) y lo que entró (base caja) son dos números
   * distintos, y la pregunta del cierre de caja los necesita a los dos. Servir
   * uno solo obliga a reconstruir el otro de memoria, y ahí nacen las
   * conclusiones falsas: «vendí 300 y en el cajón hay 180, falta plata» —
   * cuando 120 se vendieron a crédito.
   *
   * ── Bajo `financieros`, como sus hermanas ─────────────────────────────────
   *
   * Muestra montos y cuentas. Que el `pos` pueda contrastar SU cajón es una
   * pregunta legítima y distinta, con otro alcance (RN-GAS-14: el pos solo
   * opera la caja menor), y ese endpoint no existe porque nadie lo pidió
   * todavía. Inventarlo ahora sería una ruta sin usuario. Lo que el pos ya
   * tiene es el conteo de caja, que es el otro extremo del mismo cierre.
   *
   * Sin `?dia=`, contesta por hoy en la planta. El día lo pone el servidor
   * cuando falta: dejar que el browser lo calcule haría que un usuario en otra
   * zona horaria pidiera un día que no es el del negocio.
   */
  app.get(
    '/reportes/caja-del-dia',
    { preHandler: [requireAuth, requirePermission('reportes', 'financieros')] },
    async (req, reply) => {
      const datos = validar(esquemaDeCajaDelDia, req.query, reply)
      if (!datos) return

      return await cajaDelDia(datos.dia ?? hoyEnLaPlanta())
    },
  )

  /**
   * Unidades vendidas por producto, en un rango.
   *
   * ── Por qué existe al lado del extracto ───────────────────────────────────
   *
   * El extracto dice cuánta PLATA entró; esto dice cuántos BOTELLONES salieron.
   * Un mes que creció 14 % creció por volumen o por precio, y con el extracto
   * solo las dos conclusiones se ven idénticas.
   *
   * ── Va bajo `financieros`, y es una decisión ──────────────────────────────
   *
   * Devuelve monto además de unidades, así que comparte la puerta del extracto.
   * Un reporte de unidades PELADAS sería legítimamente `operativos` —el `pos`
   * podría verlo— pero ese endpoint no existe porque nadie lo pidió todavía.
   * El día que haga falta se agrega; inventarlo ahora sería una ruta sin
   * usuario.
   */
  app.get(
    '/reportes/ventas-por-producto',
    { preHandler: [requireAuth, requirePermission('reportes', 'financieros')] },
    async (req, reply) => {
      const datos = validar(esquemaDeVentasPorProducto, req.query, reply)
      if (!datos) return

      try {
        return await ventasPorProducto(datos)
      } catch (err) {
        // Igual que sus hermanas: se traduce el error de negocio y NO se
        // audita. Es una consulta, no una acción sensible (ADR-0007).
        if (err instanceof ErrorDeNegocio) {
          return reply.code(err.status).send({ code: err.code, mensaje: err.message })
        }
        throw err
      }
    },
  )
}

/** Hoy en `YYYY-MM-DD`. El servicio lo recibe para poder testear los bordes. */
