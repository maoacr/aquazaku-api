import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { hoyEnLaPlanta } from '@/lib/dia'
import { ErrorDeNegocio } from '@/lib/errors'
import { validar } from '@/lib/http'
import { auditarSinBloquear } from '@/modules/auth/routes'
import type { Action } from '@/modules/authz/matrix'
import { ERROR_AUTH, requireAuth, requirePermission } from '@/modules/authz/middleware'
import { alcanceDeCuentas, alcanzaA, rechazarCuentaFueraDeAlcance } from './alcance'
import { aprobarConteoDeCaja, listarConteosDeCaja, rechazarConteoDeCaja, registrarConteoDeCaja } from './conteos-de-caja'
import {
  adjuntarComprobante,
  contentDisposition,
  cuentaDelMovimiento,
  leerComprobante,
} from './comprobantes'
import { cambiarEstadoDeCuenta, crearCuentaBancaria, cuentasConSaldo } from './cuentas'
import {
  FacturaRepetida,
  type TipoDelLibro,
  anularMovimiento,
  gastosPorTipo,
  listarMovimientos,
  registrarEgreso,
  registrarIngreso,
  registrarSaldoInicial,
} from './libro'
import { anularTraslado, registrarTraslado } from './traslados'
import {
  ESTADOS_DE_CONTEO,
  esquemaDeAnulacion,
  esquemaDeAprobacionDeConteo,
  esquemaDeConteoDeCaja,
  esquemaDeComprobante,
  esquemaDeCuentaBancaria,
  esquemaDeEgreso,
  esquemaDeEstadoDeCuenta,
  esquemaDeIngreso,
  esquemaDeRechazoDeConteo,
  esquemaDeSaldoInicial,
  esquemaDeTraslado,
} from './validation'

/**
 * Gastos y tesorería — M17.
 *
 * ── Todas las escrituras emiten su propia fila ──────────────────────────────
 *
 * Llevan `auditaLaRuta: true` y la bitácora la escribe el SERVICIO, dentro de
 * su transacción (ADR-0007). La fila automática del middleware alcanza para
 * decir que algo pasó, pero llega con `payload` en NULL: un movimiento de plata
 * sin la cuenta, el monto y el saldo resultante no sirve para reconstruir un
 * descuadre, que es lo único para lo que se va a leer.
 *
 * ── El `pos` solo ve y opera la caja menor ──────────────────────────────────
 *
 * Es constraint de servicio, no alcance de la matriz (`alcance.ts`, D1). Los
 * listados se recortan —nunca devuelven filas de otra cuenta— y pedir otra
 * cuenta de forma explícita es 403 con el mismo formato y la misma fila
 * `denied` que un permiso que falta: para quien lo pide, es exactamente eso.
 */
export async function gastosRoutes(app: FastifyInstance): Promise<void> {
  const contextoDe = (req: FastifyRequest) => ({
    userId: req.user?.id ?? null,
    rolEjercido: req.user?.roles ?? [],
    requestId: String(req.id),
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  })

  // ── Cuentas ───────────────────────────────────────────────────────────────

  /**
   * Las cuentas con su saldo — la pantalla abre con esto.
   *
   * El saldo viaja acá y no en un endpoint aparte porque son el mismo dato: una
   * cuenta sin su saldo no se puede mostrar en una lista de tesorería, y dos
   * llamadas dejarían la pantalla capaz de pintar un saldo de una carga vieja
   * al lado de una cuenta de la nueva.
   */
  app.get(
    '/cuentas',
    { preHandler: [requireAuth, requirePermission('cuentas', 'ver')] },
    async (req) => {
      const { incluirInactivas } = req.query as { incluirInactivas?: string }
      const alcance = await alcanceDeCuentas(req.user?.roles ?? [])
      const cuentas = await cuentasConSaldo(incluirInactivas === 'si')

      return cuentas.filter((c) => alcanzaA(alcance, c.id))
    },
  )

  app.post(
    '/cuentas',
    { preHandler: [requireAuth, requirePermission('cuentas', 'crear', { auditaLaRuta: true })] },
    async (req, reply) => {
      const datos = validar(esquemaDeCuentaBancaria, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const creada = await crearCuentaBancaria(datos, contextoDe(req))
        return reply.code(201).send(creada)
      } catch (err) {
        return manejarError(err, req, reply, 'cuentas', 'cuentas:crear')
      }
    },
  )

  /**
   * Activar o desactivar — una sola ruta para los dos sentidos.
   *
   * El permiso se elige por el sentido: desactivar es lo que esconde una cuenta
   * de la pantalla, así que va bajo `desactivar`; reactivar es una corrección de
   * configuración y va bajo `editar`. Hoy el `admin` tiene los dos, pero la
   * bitácora los distingue, y el día que alguien más pueda reactivar sin poder
   * cerrar, la matriz ya lo expresa.
   */
  app.patch(
    '/cuentas/:id/estado',
    {
      preHandler: [
        requireAuth,
        requirePermission('cuentas', 'desactivar', { auditaLaRuta: true }),
      ],
    },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const datos = validar(esquemaDeEstadoDeCuenta, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        return await cambiarEstadoDeCuenta(id, datos.activa, contextoDe(req))
      } catch (err) {
        return manejarError(err, req, reply, 'cuentas', 'cuentas:desactivar', id)
      }
    },
  )

  // ── El libro ──────────────────────────────────────────────────────────────

  app.get(
    '/gastos/movimientos',
    { preHandler: [requireAuth, requirePermission('gastos', 'ver')] },
    async (req, reply) => {
      const q = req.query as {
        cuentaId?: string
        desde?: string
        hasta?: string
        tipo?: TipoDelLibro
        incluirAnulados?: string
      }

      const cuentaId = await cuentaPedida(req, reply, q.cuentaId, 'ver')
      if (cuentaId === FUERA_DE_ALCANCE) return reply
      if (cuentaId === NINGUNA) return []

      return listarMovimientos({
        cuentaId,
        desde: q.desde,
        hasta: q.hasta,
        tipo: q.tipo,
        incluirAnulados: q.incluirAnulados === 'si',
      })
    },
  )

  /**
   * En qué se gastó la plata del período.
   *
   * Sin `desde`/`hasta` contesta por el mes corriente, calculado con la fecha de
   * la planta: pedirle a la pantalla que arme el rango dejaría que el browser
   * del usuario —en otra zona horaria— pida un mes que no es el del negocio.
   */
  app.get(
    '/gastos/por-tipo',
    { preHandler: [requireAuth, requirePermission('gastos', 'ver')] },
    async (req, reply) => {
      const q = req.query as { desde?: string; hasta?: string; cuentaId?: string }
      const hoy = hoyEnLaPlanta()

      const cuentaId = await cuentaPedida(req, reply, q.cuentaId, 'ver')
      if (cuentaId === FUERA_DE_ALCANCE) return reply
      if (cuentaId === NINGUNA) return []

      return gastosPorTipo(q.desde ?? `${hoy.slice(0, 7)}-01`, q.hasta ?? hoy, cuentaId)
    },
  )

  app.post(
    '/gastos/egresos',
    { preHandler: [requireAuth, requirePermission('gastos', 'crear', { auditaLaRuta: true })] },
    async (req, reply) => {
      const datos = validar(esquemaDeEgreso, req.body, reply)
      if (!datos) return

      if ((await cuentaPedida(req, reply, datos.cuentaId, 'crear')) === FUERA_DE_ALCANCE) return reply

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const creado = await registrarEgreso(datos, req.user?.id ?? null, contextoDe(req))
        return reply.code(201).send(creado)
      } catch (err) {
        if (err instanceof FacturaRepetida) {
          /*
           * Avisar, no bloquear (RN-GAS-20): el 409 lleva con qué coincide para
           * que quien registra decida. Recortado al alcance (D1): el `pos` ve
           * solo las de su caja; de las demás sabe que existen, no qué son.
           */
          const alcance = await alcanceDeCuentas(req.user?.roles ?? [])
          const coincidencias = err.coincidencias
            .filter((c) => alcanzaA(alcance, c.cuentaId))
            .map(({ id, ocurridoEl, monto, cuenta, tipoDeEgreso }) => ({
              id,
              ocurridoEl,
              monto,
              cuenta,
              tipoDeEgreso,
            }))
          return manejarError(err, req, reply, 'gastos', 'gastos:crear', '(nuevo)', { coincidencias })
        }
        return manejarError(err, req, reply, 'gastos', 'gastos:crear')
      }
    },
  )

  /*
   * Ingreso y saldo inicial van bajo `registrar`, no `crear` (D1): plata que
   * ENTRA es plata que alguien declara que existe, y eso es solo del `admin`.
   */
  app.post(
    '/gastos/ingresos',
    { preHandler: [requireAuth, requirePermission('gastos', 'registrar', { auditaLaRuta: true })] },
    async (req, reply) => {
      const datos = validar(esquemaDeIngreso, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const creado = await registrarIngreso(datos, req.user?.id ?? null, contextoDe(req))
        return reply.code(201).send(creado)
      } catch (err) {
        return manejarError(err, req, reply, 'gastos', 'gastos:registrar')
      }
    },
  )

  app.post(
    '/gastos/saldo-inicial',
    { preHandler: [requireAuth, requirePermission('gastos', 'registrar', { auditaLaRuta: true })] },
    async (req, reply) => {
      const datos = validar(esquemaDeSaldoInicial, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const creado = await registrarSaldoInicial(datos, req.user?.id ?? null, contextoDe(req))
        return reply.code(201).send(creado)
      } catch (err) {
        return manejarError(err, req, reply, 'gastos', 'gastos:registrar')
      }
    },
  )

  app.post(
    '/gastos/movimientos/:id/anulacion',
    { preHandler: [requireAuth, requirePermission('gastos', 'anular', { auditaLaRuta: true })] },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const datos = validar(esquemaDeAnulacion, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        return await anularMovimiento(id, datos.motivo, contextoDe(req))
      } catch (err) {
        return manejarError(err, req, reply, 'gastos', 'gastos:anular', id)
      }
    },
  )

  // ── Comprobantes — S4, D5 ─────────────────────────────────────────────────

  /**
   * Adjuntar el soporte de un movimiento: el PDF de la factura o la foto del
   * recibo, en base64 dentro del JSON.
   *
   * Mismo permiso y alcance que registrar el egreso (D5): `gastos:crear`, y el
   * `pos` solo sobre movimientos de la caja menor. El `bodyLimit` de la ruta
   * deja pasar 5 MB en base64 (≈6,7 MB) y nada mucho más grande: el tope real
   * lo pone el servicio sobre los bytes decodificados (413).
   */
  app.post(
    '/gastos/movimientos/:id/comprobante',
    {
      bodyLimit: LIMITE_DEL_CUERPO_CON_COMPROBANTE,
      preHandler: [requireAuth, requirePermission('gastos', 'crear', { auditaLaRuta: true })],
    },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const datos = validar(esquemaDeComprobante, req.body, reply)
      if (!datos) return

      try {
        const cuentaId = await cuentaDeMovimientoExistente(id)

        /* El alcance se mira ANTES de tocar nada: el rechazo no dice si ya tenía comprobante. */
        if (await rechazarCuentaFueraDeAlcance(req, reply, cuentaId, { resource: 'gastos', action: 'crear' })) {
          return reply
        }

        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const adjunto = await adjuntarComprobante(
          id,
          {
            nombre: datos.nombre,
            tipoMime: datos.tipoMime,
            contenido: Buffer.from(datos.contenidoBase64, 'base64'),
          },
          req.user?.id ?? null,
          contextoDe(req),
        )
        return reply.code(201).send(adjunto)
      } catch (err) {
        return manejarError(err, req, reply, 'gastos', 'gastos:crear', id)
      }
    },
  )

  /**
   * Los bytes del comprobante, con su tipo y su nombre. `gastos:ver` con el
   * alcance de D1: el `contador` ve todos; el `pos`, los de la caja menor.
   */
  app.get(
    '/gastos/movimientos/:id/comprobante',
    { preHandler: [requireAuth, requirePermission('gastos', 'ver')] },
    async (req, reply) => {
      const { id } = req.params as { id: string }

      let cuentaId: string
      try {
        cuentaId = await cuentaDeMovimientoExistente(id)
      } catch (err) {
        if (err instanceof ErrorDeNegocio) {
          return reply.code(err.status).send({ code: err.code, mensaje: err.message })
        }
        throw err
      }

      if (await rechazarCuentaFueraDeAlcance(req, reply, cuentaId, { resource: 'gastos', action: 'ver' })) {
        return reply
      }

      const archivo = await leerComprobante(id)
      if (!archivo) {
        return reply
          .code(404)
          .send({ code: 'COMPROBANTE_NO_ENCONTRADO', mensaje: 'ese movimiento no tiene comprobante adjunto' })
      }

      return reply
        .header('Content-Type', archivo.tipoMime)
        .header('Content-Disposition', contentDisposition(archivo.nombre))
        /* El tipo ya se verificó por la firma al subirlo: que el navegador no adivine otro. */
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, no-store')
        .send(archivo.contenido)
    },
  )

  // ── Traslados entre cuentas — S2, D2 ──────────────────────────────────────

  /**
   * Mover plata de una cuenta a otra: las dos patas en una transacción.
   *
   * Mismas convenciones que `POST /gastos/egresos` —montos, fechas y errores—
   * porque para quien lo usa es lo mismo: plata que sale de una cuenta. Solo
   * que acá entra en otra.
   */
  app.post(
    '/gastos/traslados',
    { preHandler: [requireAuth, requirePermission('gastos', 'trasladar', { auditaLaRuta: true })] },
    async (req, reply) => {
      const datos = validar(esquemaDeTraslado, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const traslado = await registrarTraslado(datos, req.user?.id ?? null, contextoDe(req))
        return reply.code(201).send(traslado)
      } catch (err) {
        return manejarError(err, req, reply, 'gastos', 'gastos:trasladar')
      }
    },
  )

  /** Anular un traslado entero. Una pata sola no se anula — ver `anularMovimiento`. */
  app.post(
    '/gastos/traslados/:trasladoId/anulacion',
    { preHandler: [requireAuth, requirePermission('gastos', 'trasladar', { auditaLaRuta: true })] },
    async (req, reply) => {
      const { trasladoId } = req.params as { trasladoId: string }
      const datos = validar(esquemaDeAnulacion, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        return await anularTraslado(trasladoId, datos.motivo, contextoDe(req))
      } catch (err) {
        return manejarError(err, req, reply, 'gastos', 'gastos:trasladar', trasladoId)
      }
    },
  )

  // ── Conteo de cajas — S3, D4 ──────────────────────────────────────────────

  /**
   * Los conteos de caja, con quién contó y quién resolvió. El `pos` ve solo los de la
   * caja menor, igual que el libro (D1).
   */
  app.get(
    '/conteos-de-caja',
    { preHandler: [requireAuth, requirePermission('conteos_de_caja', 'ver')] },
    async (req, reply) => {
      const q = req.query as { cuentaId?: string; estado?: string }

      const cuentaId = await cuentaPedida(req, reply, q.cuentaId, 'ver', 'conteos_de_caja')
      if (cuentaId === FUERA_DE_ALCANCE) return reply
      if (cuentaId === NINGUNA) return []

      const estado = (ESTADOS_DE_CONTEO as readonly string[]).includes(q.estado ?? '')
        ? (q.estado as (typeof ESTADOS_DE_CONTEO)[number])
        : undefined

      return listarConteosDeCaja({ cuentaId, estado })
    },
  )

  /** Contar la caja. Con diferencia queda pendiente; el libro no se toca. */
  app.post(
    '/conteos-de-caja',
    { preHandler: [requireAuth, requirePermission('conteos_de_caja', 'crear', { auditaLaRuta: true })] },
    async (req, reply) => {
      const datos = validar(esquemaDeConteoDeCaja, req.body, reply)
      if (!datos) return

      if ((await cuentaPedida(req, reply, datos.cuentaId, 'crear', 'conteos_de_caja')) === FUERA_DE_ALCANCE) {
        return reply
      }

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        const conteo = await registrarConteoDeCaja(datos, req.user?.id ?? null, contextoDe(req))
        return reply.code(201).send(conteo)
      } catch (err) {
        return manejarError(err, req, reply, 'conteos_de_caja', 'conteos_de_caja:crear')
      }
    },
  )

  /** Aprobar la diferencia: escribe el sobrante o el faltante en el libro. */
  app.post(
    '/conteos-de-caja/:id/aprobacion',
    { preHandler: [requireAuth, requirePermission('conteos_de_caja', 'aprobar', { auditaLaRuta: true })] },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const datos = validar(esquemaDeAprobacionDeConteo, req.body ?? {}, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        return await aprobarConteoDeCaja(id, datos.nota, req.user?.id ?? null, contextoDe(req))
      } catch (err) {
        return manejarError(err, req, reply, 'conteos_de_caja', 'conteos_de_caja:aprobar', id)
      }
    },
  )

  /** Rechazar la diferencia: el libro queda como estaba. */
  app.post(
    '/conteos-de-caja/:id/rechazo',
    { preHandler: [requireAuth, requirePermission('conteos_de_caja', 'aprobar', { auditaLaRuta: true })] },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const datos = validar(esquemaDeRechazoDeConteo, req.body, reply)
      if (!datos) return

      try {
        /* La fila la escribe el servicio, dentro de su transacción — ADR-0007. */
        return await rechazarConteoDeCaja(id, datos.nota, req.user?.id ?? null, contextoDe(req))
      } catch (err) {
        return manejarError(err, req, reply, 'conteos_de_caja', 'conteos_de_caja:aprobar', id)
      }
    },
  )
}

/**
 * 7 MB: 5 MB en base64 son ≈6,7 MB, más el resto del JSON. El 1 MB por defecto
 * de Fastify no alcanza para un comprobante — D5.
 */
const LIMITE_DEL_CUERPO_CON_COMPROBANTE = 7 * 1024 * 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** La cuenta del movimiento, o 404 si no existe — incluido un id que no es uuid. */
async function cuentaDeMovimientoExistente(id: string): Promise<string> {
  const cuentaId = UUID.test(id) ? await cuentaDelMovimiento(id) : null
  if (!cuentaId) throw new ErrorDeNegocio('MOVIMIENTO_NO_ENCONTRADO', 404, 'ese movimiento no existe')
  return cuentaId
}

/** La cuenta pedida está fuera de lo que este usuario puede tocar: ya se respondió 403. */
const FUERA_DE_ALCANCE = Symbol('fuera de alcance')
/** El usuario está restringido y no tiene ninguna cuenta: el listado sale vacío. */
const NINGUNA = Symbol('ninguna cuenta')

/**
 * La cuenta con la que se va a leer o escribir, recortada por el alcance — D1.
 *
 * - Sin restricción devuelve la que se pidió (o `undefined`: todas).
 * - Restringido y sin pedir ninguna, devuelve la única que puede ver: así el
 *   listado se filtra en vez de filtrar después lo que ya se trajo.
 * - Restringido y pidiendo otra, responde 403 con el formato del middleware y
 *   deja la fila `denied` — el mismo rastro que un permiso que falta.
 */
async function cuentaPedida(
  req: FastifyRequest,
  reply: FastifyReply,
  pedida: string | undefined,
  action: Action,
  resource: 'gastos' | 'conteos_de_caja' = 'gastos',
): Promise<string | undefined | typeof FUERA_DE_ALCANCE | typeof NINGUNA> {
  const alcance = await alcanceDeCuentas(req.user?.roles ?? [])

  if (!alcance.restringido) return pedida

  if (pedida === undefined) return alcance.cuentaId ?? NINGUNA

  if (alcanzaA(alcance, pedida)) return pedida

  await auditarSinBloquear(req, {
    userId: req.user?.id ?? null,
    rolEjercido: req.user?.roles ?? [],
    action: `${resource}:${action}`,
    resource,
    result: 'denied',
    payload: { motivo: 'CUENTA_FUERA_DE_ALCANCE', cuentaId: pedida },
  })

  reply.code(403).send({ code: ERROR_AUTH.SIN_PERMISO, resource, action })
  return FUERA_DE_ALCANCE
}

async function manejarError(
  err: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
  resource: 'gastos' | 'cuentas' | 'conteos_de_caja',
  action: string,
  resourceId = '(nuevo)',
  /** Campos además de `{ code, mensaje }` — p. ej. las coincidencias de una factura repetida. */
  extra: Record<string, unknown> = {},
): Promise<FastifyReply> {
  if (err instanceof ErrorDeNegocio) {
    await auditarSinBloquear(req, {
      userId: req.user?.id ?? null,
      rolEjercido: req.user?.roles ?? [],
      action,
      resource,
      result: 'denied',
      payload: { motivo: err.code, resourceId },
    })

    return reply.code(err.status).send({ code: err.code, mensaje: err.message, ...extra })
  }

  throw err
}
