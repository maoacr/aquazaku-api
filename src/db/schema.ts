import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

/**
 * `citext` — texto case-insensitive nativo de Postgres.
 *
 * Drizzle no lo trae, así que se declara. Se usa en `users.email` para que la
 * unicidad y el login sean case-insensitive **en la base**, sin depender de que
 * cada query se acuerde de meter un `LOWER()`. La garantía que no depende de la
 * disciplina del que escribe la query es la única que sobrevive.
 *
 * Requiere `CREATE EXTENSION citext` — lo hace la primera migración.
 */
const citext = customType<{ data: string }>({
  dataType() {
    return 'citext'
  },
})

/** Timestamp con zona horaria. Todas las fechas del sistema son timestamptz. */
const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' })

export const userStatusEnum = pgEnum('user_status', ['active', 'inactive'])
export const auditResultEnum = pgEnum('audit_result', ['ok', 'denied'])
export const presentacionEnum = pgEnum('presentacion', ['paca', 'botellon'])

/**
 * Qué documento originó un movimiento de stock — RN-STK-02.
 *
 * El stock nunca se edita: se mueve mediante documentos con nombre. Este enum
 * es la lista cerrada de esos documentos, y el módulo que lo produce.
 */
export const tipoMovimientoEnum = pgEnum('tipo_movimiento', [
  'produccion', // M4 — el cierre diario genera lote y entra producto
  'ajuste', // M2 — inventario físico, carga inicial
  'descarte', // M2 — sale y no vuelve
  'venta', // M6 — sale
  'devolucion', // M6 — vuelve al MISMO lote (RN-STK-05)
])

/**
 * Los tanques del sistema — RN-PRD-02.
 *
 * Son `crudo` y `procesado`, y NO `procesado_a` / `procesado_b`. Los dos tanques
 * de 2.000 L se operan en PARALELO —se llenan juntos y se vacían juntos,
 * RN-PRD-21—, así que modelarlos por separado duplicaría cada escritura para que
 * las dos filas digan siempre lo mismo. La capacidad del procesado es 4.000 L.
 *
 * Si algún día se operan por separado, ahí se parte el enum, y quien lo haga va
 * a tener que decidir conscientemente cómo se reparte lo que ya está guardado.
 */
export const tanqueEnum = pgEnum('tanque', ['crudo', 'procesado'])

/**
 * Cómo se mueve el agua.
 *
 * `ingreso_red` NO lleva cantidad medida: no hay medidor ni regleta
 * (RN-PRD-11). Registra el HECHO de que llegó agua, y el saldo sube hasta la
 * banda observada. Es una recalibración con motivo, no una medición.
 */
export const tipoMovimientoAguaEnum = pgEnum('tipo_movimiento_agua', [
  'ingreso_red', // llegó agua de la red — sin cantidad exacta
  'procesamiento', // crudo → procesado, con la merma del 30% ya aplicada
  'envasado', // sale procesada y se convierte en producto
  'lavado', // sale procesada y NO genera producto — RN-PRD-05
  'ajuste', // el saldo no cuadraba; exige motivo
])

/**
 * El nivel del tanque, como se puede ver de verdad — RN-PRD-11.
 *
 * En cuartos y no en litros porque eso es lo que el ojo distingue. Pedir un
 * número exacto obligaría a inventar precisión, que es justo lo que RN-PRD-15
 * prohíbe.
 */
export const nivelTanqueEnum = pgEnum('nivel_tanque', [
  'vacio',
  'un_cuarto',
  'medio',
  'tres_cuartos',
  'lleno',
])

/**
 * En qué se CUENTA el saldo de un insumo — RN-INS-02.
 *
 * Hoy solo hay un valor, y es a propósito que exista igual. Las bolsas se
 * COMPRAN por kilo y se GUARDAN por unidad: el kilo es la unidad de la compra,
 * no la del inventario.
 *
 * La tentación era un enum con `unidad` y `kilo` para que cada insumo eligiera.
 * Es una trampa: el saldo significaría una cosa u otra según la fila, y toda
 * consulta que sume, compare con el mínimo o pregunte «cuánto queda» tendría
 * que ramificar. El día que alguien olvide ramificar va a comparar 3 kilos
 * contra un mínimo de 200 unidades y concluir que hay que pedir.
 */
export const unidadInsumoEnum = pgEnum('unidad_insumo', ['unidad'])

/**
 * Cómo se mueve un insumo de empaque — M3.
 *
 * NO tiene `venta`, y es la regla `RN-INS-01` hecha tipo: un insumo no se
 * despacha a un cliente, desaparece cuando se convierte en producto. Si algún
 * día aparece una salida de insumo que no viene de un cierre de producción, o
 * alguien la registró mal o hay una pérdida que hay que explicar.
 */
export const tipoMovimientoInsumoEnum = pgEnum('tipo_movimiento_insumo', [
  'compra', // entra por proveedor — en unidades o en kilos
  'ajuste', // conteo físico; exige motivo
  'descarte', // se rompió o se mojó; exige causa
  'produccion', // M4 — el cierre lo consume (RN-INS-01)
])

/** Causas de descarte — RN-STK-06. Sin clasificar, no se descarta. */
export const causaDescarteEnum = pgEnum('causa_descarte', [
  'falla_produccion', // Aquazaku repone al cliente
  'mal_manejo_cliente', // el cliente asume; entra a su historial
  'vencido', // objetivo, no hace falta clasificar más
  'otro', // queda marcado para revisión del admin
])

// ─────────────────────────────────────────────────────────────────────────────
// Tablas que administra Better-Auth
//
// Los NOMBRES DE CAMPO en TypeScript (emailVerified, userId, ipAddress…) los
// impone Better-Auth: su adapter de Drizzle los busca por ese nombre exacto. Las
// COLUMNAS en la base van en snake_case, que es la convención de Postgres.
// Drizzle traduce entre ambos.
//
// Los nombres de tabla son plurales porque es la convención del resto del
// schema; Better-Auth espera singular, así que Task 5 debe mapearlos con
// `modelName` en su config.
// ─────────────────────────────────────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    email: citext('email').notNull(),
    // Requerido por Better-Auth. En Aquazaku las cuentas las crea un admin, así
    // que no hay verificación por email: el seed y el alta marcan `true`.
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),

    // Campos propios de Aquazaku (van como `additionalFields` en la config de
    // Better-Auth).
    status: userStatusEnum('status').notNull().default('active'),
    mustChangePassword: boolean('must_change_password').notNull().default(true),

    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at')
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [uniqueIndex('users_email_key').on(t.email)],
)

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Better-Auth guarda el token aparte del id. Es lo que viaja en la cookie.
    token: text('token').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    // `text` y no `inet`: Better-Auth escribe acá lo que venga en el header, que
    // no siempre es una IP parseable. Con `inet` un proxy mal configurado tira
    // el login abajo.
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    // Campo propio: todos los roles del usuario, congelados al momento del
    // login. NO existe `active_role` ni switch — RN-ACC-01.
    roles: text('roles').array().notNull().default([]),

    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at')
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [uniqueIndex('sessions_token_key').on(t.token), index('sessions_user_idx').on(t.userId)],
)

/**
 * Credenciales. **Acá vive el hash de la contraseña**, no en `users` — así lo
 * modela Better-Auth, que separa identidad de credencial para poder sumar
 * proveedores OAuth sin tocar la tabla de usuarios.
 */
export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // `issuer` es requerido desde Better-Auth 1.7 y forma índice único con
    // `accountId`.
    issuer: text('issuer').notNull(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    // Hash argon2id para el proveedor `credential`. Nulo en cuentas OAuth.
    password: text('password'),

    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: tstz('access_token_expires_at'),
    refreshTokenExpiresAt: tstz('refresh_token_expires_at'),
    scope: text('scope'),

    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at')
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('accounts_issuer_account_id_key').on(t.issuer, t.accountId),
    index('accounts_user_idx').on(t.userId),
  ],
)

/** Tokens de un solo uso: recuperación de contraseña (Task 7). */
export const verifications = pgTable(
  'verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: tstz('expires_at').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at')
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index('verifications_identifier_idx').on(t.identifier)],
)

// ─────────────────────────────────────────────────────────────────────────────
// Tablas propias de Aquazaku
// ─────────────────────────────────────────────────────────────────────────────

/** Catálogo cerrado de roles. Las cuatro filas las crea el seed (Task 14). */
export const roles = pgTable('roles', {
  name: text('name').primaryKey(),
  description: text('description').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
})

/**
 * Multi-rol: un usuario tiene N roles y todos están activos a la vez. La unión
 * de permisos se calcula en `authz/can.ts` (Task 3), no acá.
 */
export const userRoles = pgTable(
  'user_roles',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleName: text('role_name')
      .notNull()
      .references(() => roles.name),
    grantedAt: tstz('granted_at').notNull().defaultNow(),
    // Quién otorgó el rol. Se conserva aunque ese admin se borre después, por
    // eso es `set null` y no `cascade`.
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.roleName] })],
)

/**
 * Bitácora inmutable — RN-ACC-04.
 *
 * Append-only, garantizado por DOS mecanismos independientes que se instalan en
 * la primera migración:
 *
 *  1. Triggers que rechazan UPDATE y DELETE. Aplican a todo el mundo, incluido
 *     el dueño de la tabla.
 *  2. El rol de la aplicación (`aquazaku_app`) tiene SELECT e INSERT, y nada
 *     más. No es dueño de la tabla, así que tampoco puede desactivar el trigger.
 *
 * Uno solo no alcanza: los triggers los puede desactivar el dueño, y los
 * permisos por sí solos no frenan a quien se conecte con el rol dueño.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    // Sin FK a users a propósito: si un usuario se borra, su rastro de auditoría
    // tiene que sobrevivir. Un log que se borra en cascada no es un log.
    userId: uuid('user_id'),
    // Todos los roles que el usuario tenía activos al ejecutar la acción.
    rolEjercido: text('rol_ejercido').array(),
    action: text('action').notNull(),
    resource: text('resource'),
    resourceId: text('resource_id'),
    result: auditResultEnum('result').notNull(),
    requestId: text('request_id'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    payload: jsonb('payload'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('audit_user_idx').on(t.userId),
    index('audit_created_idx').on(t.createdAt),
    index('audit_action_idx').on(t.action),
    index('audit_result_idx').on(t.result),
  ],
)

/**
 * Catálogo de productos — RN-CAT-01 a 11.
 *
 * Es la única fuente de qué se puede vender. Lo que NO vive acá:
 *
 *   - `stock`  → M2. Mezclar catálogo con inventario los ata para siempre.
 *   - `costo`  → M9. El margen no es un atributo del catálogo.
 *   - el envase retornable → M7 (RN-CAT-05). El botellón se vende como agua,
 *     no como recipiente: un flag acá invitaría a confundir los dos ciclos
 *     de vida, que es justo el error que desangra el parque de envases.
 *
 * Los invariantes viven en la base, no en el servicio. El servicio igual valida
 * —para poder explicar el error en castellano— pero la garantía es el CHECK: un
 * UPDATE directo también tiene que fallar, o RN-CAT-04 sería una promesa vacía.
 */
export const productos = pgTable(
  'productos',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /**
     * Legible y estable, pero NO es la identidad — RN-CAT-11. Esa es el `id`,
     * igual que el documento no identifica al cliente (RN-CLI-01). Así, un
     * código renombrado no arrastra ventas históricas ni movimientos de stock.
     */
    codigo: text('codigo').notNull(),
    nombre: text('nombre').notNull(),
    presentacion: presentacionEnum('presentacion').notNull(),

    /**
     * Equivalencia en litros — RN-PRD-01: es configuración, no código. El día
     * que salga una bolsa de 500 ml o una paca de 24, se edita un dato.
     *
     * El botellón lleva `unidades = 1` en vez de null para que la fórmula de
     * `litros` sea la misma para los tres productos, sin COALESCE. Que la paca
     * TENGA 20 unidades no la hace divisible: RN-CAT-10 sigue valiendo.
     */
    contenidoMl: integer('contenido_ml').notNull(),
    unidades: integer('unidades').notNull().default(1),

    /**
     * Derivado, calculado por Postgres. Un derivado que se escribe a mano se
     * desincroniza de sus entradas; este no puede.
     */
    litros: numeric('litros', { precision: 10, scale: 3 })
      .notNull()
      .generatedAlwaysAs(sql`(contenido_ml::numeric * unidades) / 1000`),

    /**
     * Los precios viven acá y no en M10 — RN-CAT-03. No es preferencia de
     * diseño: M6 (Ventas) depende de M1 y no de M10, así que con los precios
     * en M10 no se podría vender hasta construirlo.
     *
     * `numeric` y nunca `float`: un peso perdido por redondeo binario es un
     * peso que no cuadra en el cierre.
     */
    precioResidencial: numeric('precio_residencial', { precision: 12, scale: 2 }).notNull(),
    precioComercial: numeric('precio_comercial', { precision: 12, scale: 2 }).notNull(),
    precioMinimo: numeric('precio_minimo', { precision: 12, scale: 2 }).notNull(),

    /**
     * Semántica tributaria — RN-CAT-09. Hoy Aquazaku no retiene IVA ni declara
     * nada, así que estos valores son `true` y `0`.
     *
     * Existen igual porque el día que se conecte la facturación electrónica hay
     * que poder decir qué representaban los precios viejos, y eso no se
     * reconstruye: es información que solo existía al momento de la venta.
     */
    precioIncluyeImpuestos: boolean('precio_incluye_impuestos').notNull().default(true),
    tarifaIvaPorcentaje: numeric('tarifa_iva_porcentaje', { precision: 5, scale: 2 })
      .notNull()
      .default('0'),

    /** RN-CAT-02: un producto no se borra, se desactiva. */
    activo: boolean('activo').notNull().default(true),

    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at')
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('productos_codigo_key').on(t.codigo),
    index('productos_activo_idx').on(t.activo),

    /**
     * RN-CAT-04 — el piso es piso. Acá y no en el servicio: el servicio se
     * puede saltear con un UPDATE directo, el CHECK no.
     */
    check(
      'productos_precio_minimo_es_piso',
      sql`${t.precioMinimo} <= ${t.precioResidencial} AND ${t.precioMinimo} <= ${t.precioComercial}`,
    ),
    check('productos_precios_no_negativos', sql`${t.precioMinimo} >= 0`),
    check('productos_unidades_positivas', sql`${t.unidades} >= 1`),
    check('productos_contenido_positivo', sql`${t.contenidoMl} >= 1`),
  ],
)

/**
 * Lotes de producto terminado — RN-STK-08.
 *
 * Un lote es "este producto, empacado este día". Lleva su propio saldo encima
 * en vez de vivir en una tabla aparte: un lote ya es producto + fecha, y una
 * tabla de saldos solo repetiría esa clave para agregar un número.
 *
 * ── El saldo no se edita ────────────────────────────────────────────────────
 *
 * `cantidad_disponible` se mueve insertando un movimiento, nunca con un UPDATE
 * suelto (RN-STK-02). La operación correcta decide y descuenta a la vez:
 *
 *     UPDATE lotes SET cantidad_disponible = cantidad_disponible - $n
 *      WHERE id = $lote AND cantidad_disponible >= $n
 *
 * Leer el saldo, comparar en TypeScript y después restar deja una ventana entre
 * la decisión y el efecto — y por esa ventana se vende producto que no existe.
 * El mostrador y la preparación de pedidos descuentan del mismo saldo al mismo
 * tiempo (RN-STK-01): la concurrencia acá es un caso real, no teórico.
 */
export const lotes = pgTable(
  'lotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productoId: uuid('producto_id')
      .notNull()
      .references(() => productos.id),

    /** `YYYY-MM-DD-L1`. Se imprime en la bolsa física — RN-STK-08. */
    codigo: text('codigo').notNull(),

    fechaEmpaque: date('fecha_empaque').notNull(),

    /**
     * GUARDADA, no generada. Es la diferencia con `litros` en `productos`, y es
     * fácil equivocarse porque las dos las calcula el sistema.
     *
     * `litros` es una DEFINICIÓN: 12 L es lo que una paca *es*, y si cambian
     * sus entradas debe recalcularse. Esto es un HECHO DE UN MOMENTO: este lote
     * vence este día.
     *
     * Con una columna generada, cambiar la regla a 45 días recalcularía el
     * vencimiento de todos los lotes del pasado —incluidos los ya vendidos— y
     * eso es exactamente lo que RN-CAT-07 prohíbe para los precios: una regla
     * nueva no puede reescribir lo que ya pasó.
     */
    fechaVencimiento: date('fecha_vencimiento').notNull(),

    cantidadInicial: integer('cantidad_inicial').notNull(),
    cantidadDisponible: integer('cantidad_disponible').notNull(),

    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('lotes_codigo_key').on(t.codigo),
    // FIFO consulta por producto ordenando por vencimiento: el índice ES el orden.
    index('lotes_fifo_idx').on(t.productoId, t.fechaVencimiento),

    // RN-STK-03: no hay venta con stock negativo. Acá y no en el servicio,
    // porque el servicio se puede saltear con un UPDATE directo (ADR-0006).
    check('lotes_saldo_no_negativo', sql`${t.cantidadDisponible} >= 0`),
    check('lotes_cantidad_inicial_positiva', sql`${t.cantidadInicial} > 0`),
    check('lotes_vence_despues_de_empacar', sql`${t.fechaVencimiento} > ${t.fechaEmpaque}`),
  ],
)

/**
 * Libro de movimientos de stock — RN-STK-02.
 *
 * Append-only, igual que `audit_log` (ADR-0004): el rol de la aplicación tiene
 * SELECT e INSERT y nada más. Un libro que se puede editar no es un libro — es
 * una tabla que alguna vez coincidió con la realidad.
 *
 * Cada movimiento y el saldo que produce se escriben en la MISMA transacción.
 * Si el saldo baja y el movimiento no queda, el libro deja de explicar el saldo:
 * es la primera forma de descuadre y la más difícil de rastrear después.
 */
export const movimientosStock = pgTable(
  'movimientos_stock',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    loteId: uuid('lote_id')
      .notNull()
      .references(() => lotes.id),

    /** Positivo entra, negativo sale. Nunca cero. */
    cantidad: integer('cantidad').notNull(),
    tipo: tipoMovimientoEnum('tipo').notNull(),

    /** Obligatorio en ajuste — RN-STK-02. Lo exige un CHECK, no el servicio. */
    motivo: text('motivo'),
    /** Obligatoria en descarte — RN-STK-06. */
    causa: causaDescarteEnum('causa'),

    /** La venta o el cierre de producción que lo originó. Null en ajuste manual. */
    documentoId: uuid('documento_id'),

    // Se conserva el movimiento aunque el usuario se borre: un libro que pierde
    // filas cuando se va alguien no sirve para cuadrar nada.
    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('movimientos_lote_idx').on(t.loteId),
    index('movimientos_fecha_idx').on(t.createdAt),
    index('movimientos_tipo_idx').on(t.tipo),

    check('movimientos_cantidad_no_cero', sql`${t.cantidad} <> 0`),

    /**
     * Los dos CHECK condicionales exigen el dato SOLO donde corresponde, sin
     * obligar a un motivo en una venta.
     *
     * Van en la base y no en el servicio porque un ajuste sin motivo que entre
     * por un script deja el inventario descuadrado sin nadie a quién
     * preguntarle.
     */
    check('movimientos_ajuste_con_motivo', sql`${t.tipo} <> 'ajuste' OR ${t.motivo} IS NOT NULL`),
    check('movimientos_descarte_con_causa', sql`${t.tipo} <> 'descarte' OR ${t.causa} IS NOT NULL`),
  ],
)

/**
 * ═══ Insumos de empaque — M3 ═══════════════════════════════════════════════
 *
 * Tapas, sellos y bolsas: lo que se consume al producir. No se venden.
 *
 * Mismo patrón que M2: la tabla lleva el saldo encima y `movimientos_insumo` es
 * el libro que lo explica. Los dos se escriben en la MISMA transacción.
 */
export const insumos = pgTable(
  'insumos',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /** `TAPA_20L`, `BOLSA_600`. En mayúsculas, como el código de producto. */
    codigo: text('codigo').notNull(),
    nombre: text('nombre').notNull(),

    /**
     * Hoy solo vale `unidad`, y parece una columna inútil. Está por una razón:
     * hace EXPLÍCITO en el esquema que el saldo se cuenta en unidades y que el
     * kilo es de la compra (RN-INS-02).
     *
     * Sin ella, alguien que vea que las bolsas se compran por kilo va a asumir
     * que el saldo también, y va a tener razón en asumirlo — no habría nada que
     * diga lo contrario. Si algún día entra un insumo que de verdad se almacene
     * por peso, esta columna es donde se decide, y quien la agregue va a tener
     * que resolver la ramificación conscientemente en vez de heredarla.
     */
    unidad: unidadInsumoEnum('unidad').notNull().default('unidad'),

    /**
     * El umbral que dispara el aviso — RN-INS-03. Valor inicial 200 para tapas
     * y sellos, CONFIGURABLE: el mínimo correcto es «lo que consumo mientras
     * llega el pedido», y eso depende del ritmo de producción y del proveedor.
     * Ninguno de los dos está medido. Pasa a parámetro en M12.
     */
    minimo: integer('minimo').notNull(),

    /**
     * Unidades en existencia. Lo mueve un UPDATE condicional, nunca una lectura
     * seguida de una escritura: dos salidas simultáneas leerían el mismo saldo
     * y las dos restarían sobre él.
     */
    saldo: integer('saldo').notNull().default(0),

    /**
     * Cuántas unidades trae un kilo. NULL hasta medirlo en planta.
     *
     * Es el valor VIGENTE, y sirve para proponer la conversión al cargar una
     * compra. El valor que se USÓ queda copiado en el movimiento: por eso
     * cambiar esto no reescribe la historia.
     *
     * NULL no es un dato faltante por descuido: es la pregunta 37, y mientras
     * siga así el sistema RECHAZA la entrada por kilos en vez de inventar un
     * número. Una equivalencia mal puesta descuadra el inventario en silencio.
     */
    equivalenciaPorKilo: numeric('equivalencia_por_kilo', { precision: 10, scale: 3 }),

    activo: boolean('activo').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at')
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('insumos_codigo_idx').on(t.codigo),
    index('insumos_activo_idx').on(t.activo),

    check('insumos_minimo_positivo', sql`${t.minimo} > 0`),

    /*
     * La red de abajo, para lo que entre por fuera del servicio. NO es lo que
     * resuelve la carrera: un CHECK valida la fila que se escribe, no la suma
     * de las que existen. Eso lo resuelve el UPDATE condicional del servicio, y
     * se verifica quitándole la condición.
     */
    check('insumos_saldo_no_negativo', sql`${t.saldo} >= 0`),

    /* Cero unidades por kilo convertiría cualquier compra en cero unidades. */
    check(
      'insumos_equivalencia_positiva',
      sql`${t.equivalenciaPorKilo} IS NULL OR ${t.equivalenciaPorKilo} > 0`,
    ),
  ],
)

/**
 * El libro de los insumos. Append-only, igual que `movimientos_stock`.
 */
export const movimientosInsumo = pgTable(
  'movimientos_insumo',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    insumoId: uuid('insumo_id')
      .notNull()
      .references(() => insumos.id),

    /** UNIDADES. Positivo entra, negativo sale. Nunca cero. */
    cantidad: integer('cantidad').notNull(),
    tipo: tipoMovimientoInsumoEnum('tipo').notNull(),

    /** Obligatorio en ajuste. Lo exige un CHECK, no el servicio. */
    motivo: text('motivo'),
    /** Obligatoria en descarte. */
    causa: causaDescarteEnum('causa'),

    /**
     * Los dos campos de la conversión, cuando la compra vino en kilos.
     *
     * Van JUNTOS o ninguno, y lo exige un CHECK. Sin eso se puede guardar
     * «entraron 12 kilos» sin decir a cuántas unidades se convirtieron, y ese
     * movimiento no se puede auditar después: no hay forma de saber si el
     * descuadre vino de la balanza o de la equivalencia.
     *
     * `equivalencia` se copia acá y no se lee del insumo a propósito. Es el
     * valor que se usó ESE DÍA, y va a cambiar — el grosor de la bolsa varía
     * entre lotes. Leerla del insumo haría que actualizarla reescribiera la
     * historia, que es el mismo error que M2 evitó con `fecha_vencimiento`.
     */
    kilos: numeric('kilos', { precision: 10, scale: 3 }),
    equivalencia: numeric('equivalencia', { precision: 10, scale: 3 }),

    /** La compra o el cierre que lo originó. Null en ajuste manual. */
    documentoId: uuid('documento_id'),

    // Se conserva el movimiento aunque el usuario se borre: un libro que pierde
    // filas cuando se va alguien no sirve para cuadrar nada.
    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('movimientos_insumo_insumo_idx').on(t.insumoId),
    index('movimientos_insumo_fecha_idx').on(t.createdAt),
    index('movimientos_insumo_tipo_idx').on(t.tipo),

    check('movimientos_insumo_cantidad_no_cero', sql`${t.cantidad} <> 0`),

    check(
      'movimientos_insumo_ajuste_con_motivo',
      sql`${t.tipo} <> 'ajuste' OR ${t.motivo} IS NOT NULL`,
    ),
    check(
      'movimientos_insumo_descarte_con_causa',
      sql`${t.tipo} <> 'descarte' OR ${t.causa} IS NOT NULL`,
    ),

    /* Los dos campos de la conversión, juntos o ninguno. */
    check(
      'movimientos_insumo_conversion_completa',
      sql`(${t.kilos} IS NULL) = (${t.equivalencia} IS NULL)`,
    ),

    /* Una compra en kilos con cero kilos, o convertida con cero, no es una compra. */
    check(
      'movimientos_insumo_conversion_positiva',
      sql`${t.kilos} IS NULL OR (${t.kilos} > 0 AND ${t.equivalencia} > 0)`,
    ),
  ],
)

/**
 * ═══ Producción — M4 ═══════════════════════════════════════════════════════
 *
 * El cierre diario es LA BISAGRA del sistema: el único evento que convierte
 * litros en producto. Por eso toca tres módulos a la vez — descuenta agua,
 * descuenta insumos e ingresa stock — y los cuatro escritos van en la MISMA
 * transacción.
 *
 * Un cierre parcial no es un cierre a medias: es un documento que dice que se
 * envasaron 200 botellones con las tapas intactas. Una mentira consistente, que
 * es la clase de dato que nadie sospecha hasta que ya causó daño.
 */
export const cierresProduccion = pgTable(
  'cierres_produccion',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /** Uno por día — RN-PRD-22. No se registra por tanda. */
    fecha: date('fecha').notNull(),

    // ── El procesamiento — RN-PRD-18 ──────────────────────────────────────
    /** Del encendido al apagado, que registra el `pos` — RN-PRD-24. */
    minutosProcesando: integer('minutos_procesando').notNull(),

    /**
     * El caudal que se usó ESE DÍA. Se COPIA, no se referencia.
     *
     * Es la tercera vez que aparece este patrón —`fecha_vencimiento` en M2,
     * `equivalencia` en M3— así que ya no es una decisión: es la regla del
     * proyecto. Un hecho de un momento no se recalcula.
     *
     * Acá pesa especialmente porque el caudal TODAVÍA NO SE MIDIÓ (preguntas 4
     * y 5). Cuando se mida, corregirlo con una referencia viva reescribiría
     * cuántos litros se procesaron todos los días del pasado.
     */
    caudalGpm: numeric('caudal_gpm', { precision: 10, scale: 3 }),

    /**
     * `caudal × minutos × 3,785 × 0,70` — RN-PRD-12, el rendimiento del 70%.
     *
     * GUARDADO y no generado, por lo mismo: si algún día se corrige el
     * rendimiento, los cierres viejos tienen que seguir diciendo lo que dijeron.
     *
     * NULL mientras no haya caudal: el sistema no estima. Es el mismo criterio
     * que la equivalencia de las bolsas en M3.
     */
    litrosProcesados: integer('litros_procesados'),

    // ── El envasado — RN-PRD-04 ───────────────────────────────────────────
    pacas600: integer('pacas_600').notNull().default(0),
    pacas300: integer('pacas_300').notNull().default(0),
    botellonesLlenados: integer('botellones_llenados').notNull().default(0),
    /** Consume agua y NO genera producto — RN-PRD-05. */
    botellonesLavados: integer('botellones_lavados').notNull().default(0),

    // ── El cierre del balance ─────────────────────────────────────────────
    /**
     * Derivado de las cuatro cifras de arriba, con las equivalencias vigentes
     * ese día. También guardado: `productos.litros` es una columna generada que
     * puede cambiar si cambia la definición de una paca, y eso no debería mover
     * lo que consumió un día de hace tres meses.
     */
    litrosConsumidos: integer('litros_consumidos').notNull(),

    /**
     * La lectura visual del tanque, en cuartos — RN-PRD-11.
     *
     * NULL si no se miró. No es obligatorio: reconcilia, no corrige, y forzarlo
     * llevaría a que alguien ponga cualquier cosa para poder cerrar el día.
     */
    nivelObservado: nivelTanqueEnum('nivel_observado'),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    /* Un cierre por día — RN-PRD-22. Dos cierres serían dos verdades. */
    uniqueIndex('cierres_fecha_idx').on(t.fecha),

    check('cierres_minutos_positivos', sql`${t.minutosProcesando} > 0`),
    check(
      'cierres_conteos_no_negativos',
      sql`${t.pacas600} >= 0 AND ${t.pacas300} >= 0 AND ${t.botellonesLlenados} >= 0 AND ${t.botellonesLavados} >= 0`,
    ),
    check('cierres_consumo_no_negativo', sql`${t.litrosConsumidos} >= 0`),

    /* Los dos del procesamiento van juntos o ninguno: sin caudal no hay litros. */
    check(
      'cierres_procesamiento_completo',
      sql`(${t.caudalGpm} IS NULL) = (${t.litrosProcesados} IS NULL)`,
    ),
    check(
      'cierres_caudal_positivo',
      sql`${t.caudalGpm} IS NULL OR (${t.caudalGpm} > 0 AND ${t.litrosProcesados} > 0)`,
    ),
  ],
)

/**
 * El libro del agua. Append-only, igual que los otros dos libros del sistema.
 *
 * ── Lo que esta tabla NO tiene, y es lo importante ────────────────────────
 *
 * No hay ninguna columna que diga cuántos litros entraron de la red. No hay
 * medidor ni regleta (RN-PRD-11), y un campo que invite a llenarlo a ojo
 * **fabrica precisión que no existe** — RN-PRD-15.
 *
 * Un `ingreso_red` lleva `litros: 0`: registra el HECHO de que llegó agua. El
 * saldo se recalibra después contra la banda observada, con un `ajuste` que
 * exige motivo. Así queda claro cuál número es medido y cuál es estimado, que es
 * justo lo que se pierde cuando alguien completa un campo «para que no quede
 * vacío».
 */
export const movimientosAgua = pgTable(
  'movimientos_agua',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tanque: tanqueEnum('tanque').notNull(),

    /** Positivo entra, negativo sale. Cero SOLO en `ingreso_red`. */
    litros: integer('litros').notNull(),
    tipo: tipoMovimientoAguaEnum('tipo').notNull(),

    /** Obligatorio en ajuste. Lo exige un CHECK, no el servicio. */
    motivo: text('motivo'),

    /** El cierre que lo originó. NULL en ingreso de red y en ajuste manual. */
    cierreId: uuid('cierre_id').references(() => cierresProduccion.id),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('movimientos_agua_tanque_idx').on(t.tanque),
    index('movimientos_agua_fecha_idx').on(t.createdAt),
    index('movimientos_agua_cierre_idx').on(t.cierreId),

    /*
     * Cero solo se permite en `ingreso_red`, y esa excepción ES la regla de
     * RN-PRD-11 hecha CHECK: llegó agua, no sabemos cuánta. Cualquier otro
     * movimiento con cero sería un registro que no movió nada.
     */
    check(
      'movimientos_agua_cantidad',
      sql`(${t.tipo} = 'ingreso_red' AND ${t.litros} = 0) OR (${t.tipo} <> 'ingreso_red' AND ${t.litros} <> 0)`,
    ),

    check('movimientos_agua_ajuste_con_motivo', sql`${t.tipo} <> 'ajuste' OR ${t.motivo} IS NOT NULL`),
  ],
)

export type User = typeof users.$inferSelect
export type NewUser = typeof users.$inferInsert
export type Session = typeof sessions.$inferSelect
export type Account = typeof accounts.$inferSelect
export type Role = typeof roles.$inferSelect
export type UserRole = typeof userRoles.$inferSelect
export type AuditLogEntry = typeof auditLog.$inferSelect
export type NewAuditLogEntry = typeof auditLog.$inferInsert
export type Producto = typeof productos.$inferSelect
export type NuevoProducto = typeof productos.$inferInsert
export type Lote = typeof lotes.$inferSelect
export type NuevoLote = typeof lotes.$inferInsert
export type MovimientoStock = typeof movimientosStock.$inferSelect
export type NuevoMovimientoStock = typeof movimientosStock.$inferInsert
export type Insumo = typeof insumos.$inferSelect
export type NuevoInsumo = typeof insumos.$inferInsert
export type MovimientoInsumo = typeof movimientosInsumo.$inferSelect
export type NuevoMovimientoInsumo = typeof movimientosInsumo.$inferInsert

export type CierreProduccion = typeof cierresProduccion.$inferSelect
export type NuevoCierreProduccion = typeof cierresProduccion.$inferInsert
export type MovimientoAgua = typeof movimientosAgua.$inferSelect
export type NuevoMovimientoAgua = typeof movimientosAgua.$inferInsert


// ─────────────────────────────────────────────────────────────────────────────
// Clientes — M5
// ─────────────────────────────────────────────────────────────────────────────

/** Define qué lista de precios se le aplica — RN-CLI-16. */
export const tipoClienteEnum = pgEnum('tipo_cliente', ['residencial', 'comercial'])

/**
 * Los dos identificadores que conviven en Colombia — RN-CLI-09.
 *
 * El NIT de una persona natural se basa en su cédula, así que el mismo número
 * puede existir como `CC` y como `NIT` y ser la misma persona. Por eso la
 * unicidad va sobre el PAR y no sobre el número.
 */
export const tipoDocumentoEnum = pgEnum('tipo_documento', ['CC', 'NIT'])

/** Registrar el número y comprobarlo son dos cosas distintas — RN-CLI-10. */
export const verificacionEstadoEnum = pgEnum('verificacion_estado', ['pendiente', 'verificado'])

/**
 * Cómo se comprobó — RN-CLI-14.
 *
 * Se DERIVA del rol de quien verifica, no se recibe por parámetro: dejarlo
 * elegir permitiría que un `seller` marque `admin_oficial`, que es la
 * ratificación formal y vale distinto.
 */
export const verificacionMetodoEnum = pgEnum('verificacion_metodo', [
  'seller_manual',
  'pos_manual',
  'admin_oficial',
])

export const clientes = pgTable(
  'clientes',
  {
    /** La identidad es este UUID, no el documento — RN-CLI-01. */
    id: uuid('id').primaryKey().defaultRandom(),

    /**
     * El nombre que se muestra. Lo calcula LA BASE, no este código.
     *
     * Es una columna generada: sale de las partes cuando las hay, y del nombre
     * libre cuando no. Así no puede discrepar de sus partes — un `UPDATE` a
     * mano que corrija «apellidos» arrastra el nombre solo. ADR-0006.
     *
     * `generatedAlwaysAs` es lo que impide que Drizzle la mande en un INSERT:
     * Postgres rechaza cualquier escritura sobre una columna generada.
     */
    nombre: text('nombre')
      .notNull()
      .generatedAlwaysAs(
        sql`COALESCE(NULLIF(btrim(regexp_replace(COALESCE("primer_nombre", '') || ' ' || COALESCE("segundo_nombre", '') || ' ' || COALESCE("apellidos", ''), '\s+', ' ', 'g')), ''), "nombre_libre")`,
      ),

    /**
     * El nombre tal como lo escribieron, cuando no viene partido.
     *
     * Es el camino de los negocios —«Panadería del Centro» no tiene primer
     * nombre ni apellidos— y el de las filas viejas, anteriores a M15.
     */
    nombreLibre: text('nombre_libre'),

    /** Las partes, para una persona. Van todas o ninguna — ver los CHECK. */
    primerNombre: text('primer_nombre'),
    segundoNombre: text('segundo_nombre'),
    apellidos: text('apellidos'),
    /** Como la conocen de verdad en el pueblo. Lo pidió la planta. */
    apodo: text('apodo'),

    tipo: tipoClienteEnum('tipo').notNull().default('residencial'),

    /**
     * El documento, ahora OPCIONAL — RN-CLI-20.
     *
     * Era obligatorio (RN-CLI-13) y en el mostrador mucha gente no lo quiere
     * dar. La salida que encontró la planta fue un cliente «POS Aquazaku» con
     * todas esas ventas colgadas: un tacho donde conviven cientos de personas,
     * sin cartera propia, sin historial y sin a quién llamar.
     *
     * Registrar a alguien con el nombre y el teléfono que sí dio es mejor que
     * eso aunque falte el documento. Lo que se pierde —el identificador
     * estable, el aviso de duplicado— ya estaba perdido dentro del tacho.
     *
     * Los dos van juntos o no va ninguno (`clientes_documento_completo`): un
     * número sin tipo no se puede leer, porque 79123456 puede ser una cédula o
     * un NIT y no son lo mismo (RN-CLI-08).
     */
    tipoDocumento: tipoDocumentoEnum('tipo_documento'),
    /** El número BASE, normalizado: sin puntos, sin guion y sin el DV. */
    numeroDocumento: text('numero_documento'),

    verificacionEstado: verificacionEstadoEnum('verificacion_estado')
      .notNull()
      .default('pendiente'),
    verificadoPor: uuid('verificado_por').references(() => users.id, { onDelete: 'set null' }),
    verificadoEn: tstz('verificado_en'),
    verificacionMetodo: verificacionMetodoEnum('verificacion_metodo'),

    /**
     * Este cliente representa ventas a gente que NO quiso registrarse.
     *
     * No es una persona: adentro conviven cientos. No se le llama, su cartera
     * no le pertenece a nadie y su historial no predice nada — por eso queda
     * fuera de Seguimientos (RN-CLI-21).
     *
     * `false` por defecto y a propósito: marcar un cliente como tacho es una
     * decisión rara y deliberada. Con el default al revés, un alta mal hecha
     * escondería a un cliente real de la lista de llamadas, que es justo el
     * fallo silencioso que esa pantalla existe para evitar.
     */
    esMostrador: boolean('es_mostrador').notNull().default(false),
    creditoHabilitado: boolean('credito_habilitado').notNull().default(false),
    /** `null` es SIN TOPE, y es el default — RN-CLI-12. */
    creditoLimite: numeric('credito_limite', { precision: 12, scale: 2 }),

    /** Un cliente no se borra, se desactiva — RN-CLI-02. */
    activo: boolean('activo').notNull().default(true),

    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    /*
     * ── La unicidad va sobre el PAR, no sobre el número ──────────────────────
     *
     * RN-CLI-08 dice que un número pertenece a una sola persona. Pero el NIT de
     * una persona natural se basa en su cédula: `CC 79123456` y `NIT 79123456`
     * son la misma persona escrita de dos formas, y registrar el NIT de alguien
     * que ya está como CC es un caso legítimo.
     *
     * Con el par, el duplicado REAL —mismo tipo y mismo número— sigue siendo
     * imposible. El cruce entre tipos lo atiende el servicio con un aviso: la
     * base no puede saber si son la misma persona, y adivinarlo sería peor que
     * preguntar.
     */
    uniqueIndex('clientes_documento_idx').on(t.tipoDocumento, t.numeroDocumento),

    /*
     * ── El invariante de M5 — RN-CLI-15 ─────────────────────────────────────
     *
     * Crédito exige verificación. Va en la base y no solo en el servicio porque
     * cubre los DOS caminos: habilitar crédito sin verificar, y *des*verificar a
     * alguien que ya tiene crédito puesto. Un guard en el servicio de habilitar
     * solo atrapa el primero, y nadie se acuerda del segundo hasta que pasa.
     *
     * «El que más necesita crédito es el que más urgente tiene saltarse la
     * verificación» — por eso es un invariante y no una validación.
     */
    check(
      'clientes_credito_exige_verificacion',
      sql`NOT ${t.creditoHabilitado} OR ${t.verificacionEstado} = 'verificado'`,
    ),

    /*
     * Los cuatro campos de la verificación van juntos o van los cuatro nulos.
     * Misma forma que `cierres_procesamiento_completo` en M4: media verificación
     * —estado sin responsable, o responsable sin fecha— no significa nada, y
     * quien la lea después no va a saber si fue un bug o un dato real.
     */
    check(
      'clientes_verificacion_completa',
      sql`(${t.verificacionEstado} = 'pendiente'
             AND ${t.verificadoPor} IS NULL
             AND ${t.verificadoEn} IS NULL
             AND ${t.verificacionMetodo} IS NULL)
          OR (${t.verificacionEstado} = 'verificado'
             AND ${t.verificadoEn} IS NOT NULL
             AND ${t.verificacionMetodo} IS NOT NULL)`,
    ),

    check('clientes_limite_positivo', sql`${t.creditoLimite} IS NULL OR ${t.creditoLimite} > 0`),

    index('clientes_activo_idx').on(t.activo),
  ],
)

/**
 * La dirección es una entidad, no un campo de texto — RN-CLI-07.
 *
 * Sin `ruta_id`: las rutas son M8. Agregar hoy una columna que apunta a una
 * tabla que no existe es andamio — y no cuesta más ponerla entonces, porque esta
 * tabla ya va a estar. Lo caro sería lo contrario: partir clientes que ya tienen
 * deuda y botellones para poder separarles las direcciones.
 */
export const direcciones = pgTable(
  'direcciones',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),

    /** Cómo la llaman: «Sucursal Norte», «la casa», «el depósito». */
    etiqueta: text('etiqueta').notNull(),

    /*
     * ── Ningún campo de ubicación es obligatorio, y es una decisión ─────────
     *
     * Aquazaku reparte en Campo de la Cruz y en pueblos vecinos. La
     * nomenclatura `CL 45 A # 12 B - 34` es urbana: hay direcciones que son
     * «Vereda La Peña, casa de tabla azul» y no se dejan descomponer.
     *
     * Exigir la estructura bloquearía el registro de un cliente REAL, y el
     * operador inventaría `CL 1 # 1-1` para poder guardar — perdiendo el dato y
     * ensuciando la base.
     *
     * Lo que SÍ exige la base es que el conjunto ubique: `direcciones_ubicable`.
     */
    viaTipo: text('via_tipo'),
    viaNumero: text('via_numero'),
    viaLetra: text('via_letra'),
    placaNumero: text('placa_numero'),
    placaLetra: text('placa_letra'),
    placaSegundo: text('placa_segundo'),
    placaLetraFinal: text('placa_letra_final'),
    /** «Apto 302», «Torre B», «local 4». */
    complemento: text('complemento'),

    /**
     * Municipio, pueblo o vereda. Un solo campo porque así se dice: «Suan»,
     * «Vereda La Peña». No hay departamento ni país — Aquazaku no reparte más
     * lejos, y un campo que siempre dice lo mismo no informa nada.
     */
    municipio: text('municipio'),

    /**
     * El departamento. Campo de la Cruz está cerca del límite con Bolívar y
     * Magdalena: un municipio vecino puede ser de otro departamento.
     */
    departamento: text('departamento'),

    /** La línea libre, para lo que no se descompone. Ya no es obligatoria. */
    direccion: text('direccion'),
    /** Referencias para llegar: «al lado de la panadería». */
    indicaciones: text('indicaciones'),

    /*
     * El pin que alguien arrastró en el mapa.
     *
     * Es lo único que M8 (rutas) puede usar para ordenar un recorrido:
     * geocodificar una dirección de municipio pequeño en Colombia no funciona,
     * y una ruta calculada sobre una posición inventada es peor que ninguna.
     */
    latitud: numeric('latitud', { precision: 9, scale: 6 }),
    longitud: numeric('longitud', { precision: 9, scale: 6 }),

    activa: boolean('activa').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [index('direcciones_cliente_idx').on(t.clienteId)],
)

export type Cliente = typeof clientes.$inferSelect
export type NuevoCliente = typeof clientes.$inferInsert
export type Direccion = typeof direcciones.$inferSelect
export type NuevaDireccion = typeof direcciones.$inferInsert

/**
 * Los teléfonos de un cliente — M14.
 *
 * Tabla aparte y no una columna, por lo mismo que `direcciones`: un cliente
 * comercial tiene el celular del dueño y el fijo del local, y en una casa el
 * número puede ser el del vecino. Cuál es cuál lo dice la etiqueta.
 */
export const telefonos = pgTable(
  'telefonos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),
    numero: text('numero').notNull(),
    /** «celular del dueño», «el local», «la señora del frente». */
    etiqueta: text('etiqueta'),
    /** No se borra: se desactiva. El historial de a quién se llamó lo necesita. */
    activo: boolean('activo').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [index('telefonos_cliente_idx').on(t.clienteId)],
)

export type Telefono = typeof telefonos.$inferSelect
export type NuevoTelefono = typeof telefonos.$inferInsert


// ─────────────────────────────────────────────────────────────────────────────
// Ventas — M6
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Cómo se pagó — RN-VEN-01.
 *
 * `credito` es el único que genera deuda, y el único que exige cliente: no hay
 * a quién cobrarle una deuda sin dueño.
 */
export const medioDePagoEnum = pgEnum('medio_de_pago', [
  'efectivo',
  'transferencia',
  'credito',
])

/**
 * Una venta confirmada no se edita — RN-VEN-02. Tiene dos salidas, y son
 * hechos distintos.
 *
 * `anulada` es «esta venta no debio existir»: el cliente se arrepintió, se
 * cobró de más, se devolvió la plata. `corregida` es «esta venta ocurrió, pero
 * quedó mal escrita» — RN-VEN-16: el monto era otro, el cliente era otro. La
 * venta se reemplaza por una nueva y las dos quedan enlazadas.
 *
 * Separarlos no es cosmética. «Cuántas ventas anulamos este mes» es una alarma
 * operativa que mide errores de mostrador y plata devuelta; si cada tipeo
 * corregido la hiciera subir, en un mes nadie la miraría.
 *
 * Lo que las une es lo que importa para el resto del sistema: ninguna de las
 * dos está `confirmada`, así que todo filtro que ya decía `confirmada` —la
 * deuda, la cartera, los reportes— siguió siendo correcto sin tocarse.
 */
export const estadoDeVentaEnum = pgEnum('estado_de_venta', [
  'confirmada',
  'anulada',
  'corregida',
])

/**
 * Qué clase de venta es — RN-BAS-08, y la resolución de una contradicción.
 *
 * ── Dos reglas confirmadas que se contradecían ──────────────────────────────
 *
 * `RN-BAS-08` dice que el recargo por daño a una base **es una venta**, para
 * preservar la auditoría unificada, y que puede ser a crédito. `RN-CLI-06` dice
 * que los cargos pendientes son **distintos de la deuda**, «porque no nacen de
 * una venta a crédito».
 *
 * Si el recargo es una venta a crédito, cae en la deuda. Las dos reglas están
 * confirmadas y no pueden cumplirse a la vez… salvo con este `tipo`.
 *
 * El recargo se registra como venta —hereda inmutabilidad, anulación con motivo
 * y autor— y `deudaDe` **excluye** este tipo mientras `cargosPendientesDe` lo
 * cuenta. Cada regla obtiene lo que pedía.
 *
 * :::danger
 * Toda consulta de deuda tiene que filtrar por tipo. Una que se lo olvide le
 * cobra al cliente un daño como si fuera producto.
 * :::
 */
export const tipoDeVentaEnum = pgEnum('tipo_de_venta', ['producto', 'dano_base'])

/** Por dónde entró. Registrarlo no automatiza nada; leer WhatsApp es otro proyecto. */
export const canalDeVentaEnum = pgEnum('canal_de_venta', ['mostrador', 'whatsapp', 'ruta'])

export const tipoDeDescuentoEnum = pgEnum('tipo_de_descuento', ['porcentaje', 'monto_fijo'])

export const codigosDeDescuento = pgTable(
  'codigos_de_descuento',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    codigo: text('codigo').notNull(),
    tipo: tipoDeDescuentoEnum('tipo').notNull(),
    /** `'15'` para 15 %, o `'2000.00'` para un monto fijo. */
    valor: numeric('valor', { precision: 12, scale: 2 }).notNull(),

    vigenciaDesde: date('vigencia_desde').notNull(),
    vigenciaHasta: date('vigencia_hasta').notNull(),
    /** `null` es ilimitado. */
    usosMaximos: integer('usos_maximos'),
    usosRealizados: integer('usos_realizados').notNull().default(0),

    activo: boolean('activo').notNull().default(true),
    creadoPor: uuid('creado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('codigos_descuento_codigo_idx').on(t.codigo),
    check('codigos_vigencia_ordenada', sql`${t.vigenciaHasta} >= ${t.vigenciaDesde}`),
    check('codigos_valor_positivo', sql`${t.valor} > 0`),
    /* Un tope de cero usos es un código que no sirve: es no crearlo. */
    check('codigos_usos_maximos', sql`${t.usosMaximos} IS NULL OR ${t.usosMaximos} > 0`),
  ],
)

export const ventas = pgTable(
  'ventas',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /**
     * NULLABLE, y es el caso normal.
     *
     * La mayoría de las ventas de mostrador son a alguien que compra un
     * botellón y se va. Exigir cliente obligaría a inventar uno —o a cargar el
     * del anterior—, que es peor que no tenerlo: ensucia la cartera de alguien
     * que no compró.
     */
    clienteId: uuid('cliente_id').references(() => clientes.id, { onDelete: 'restrict' }),

    /**
     * Dónde se entrega esta venta — RN-VEN-18.
     *
     * Antes la dirección solo aparecía cuando la venta despachaba una BASE
     * (`base.direccionId`), porque una base se presta a una dirección y no a
     * un cliente (RN-BAS-03). Una venta de botellones sin base no registraba
     * dónde se entregaba, y el reparto tenía que abrir el cliente y adivinar
     * a cuál de sus locales iba el pedido.
     *
     * NULLABLE por la misma razón que `clienteId`: sin cliente no hay
     * dirección que asignar, y exigir una obligaría a inventar un cliente.
     *
     * La coherencia entre las dos la garantiza la base, no este archivo:
     * `ventas_con_cliente_exige_direccion` obliga a que vengan las dos o
     * ninguna, y la foránea COMPUESTA `(direccion_id, cliente_id)` contra
     * `direcciones (id, cliente_id)` impide entregarle a Rosa en la casa de
     * Pedro. Drizzle no expresa una foránea compuesta, así que acá solo queda
     * la columna — la restricción vive en `0022_venta_con_direccion.sql`
     * (ADR-0006).
     */
    direccionId: uuid('direccion_id'),

    /**
     * El tipo del cliente AL MOMENTO — RN-VEN-12.
     *
     * Un cliente pasa de residencial a comercial cuando abre un negocio
     * (RN-CLI-16). Sin este congelado, una venta de hace seis meses se
     * reinterpretaría con la lista de precios de hoy.
     */
    tipoClienteAlMomento: tipoClienteEnum('tipo_cliente_al_momento'),

    medioDePago: medioDePagoEnum('medio_de_pago').notNull(),
    canal: canalDeVentaEnum('canal').notNull().default('mostrador'),
    /** `dano_base` no suma a la deuda: suma a los cargos pendientes. */
    tipo: tipoDeVentaEnum('tipo').notNull().default('producto'),
    estado: estadoDeVentaEnum('estado').notNull().default('confirmada'),

    /** La suma de sus líneas. Guardado para no recalcular un comprobante. */
    total: numeric('total', { precision: 12, scale: 2 }).notNull(),

    codigoDescuentoId: uuid('codigo_descuento_id').references(() => codigosDeDescuento.id, {
      onDelete: 'restrict',
    }),

    /**
     * Solo la INTENCIÓN — RN-VEN-11. No hay integración con DIAN en el MVP, y
     * capturarla desde el día uno evita tener que preguntar hacia atrás.
     */
    requiereFacturaElectronica: boolean('requiere_factura_electronica')
      .notNull()
      .default(false),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),

    /**
     * El desempate del orden — RN-VEN-19.
     *
     * ── Por qué `createdAt` no alcanza ───────────────────────────────────────
     *
     * `createdAt` contesta «¿cuándo COMPRÓ?», y es la única fecha que las
     * pantallas y los reportes deben mirar. Pero cuando la venta se carga con
     * `ocurrioEn`, `exigirFechaRegistrable` la ancla al MEDIODÍA de la planta:
     * dos ventas cargadas con la misma fecha pasada quedan con el mismo
     * instante al microsegundo.
     *
     * Y `ORDER BY created_at DESC` sobre filas empatadas no tiene ningún orden
     * definido. No es un detalle teórico: medido, el empate rompe en las DOS
     * direcciones según el plan que elija Postgres. Con seq scan la venta
     * recién cargada aparecía DEBAJO de las viejas del mismo día; con un
     * recorrido del índice hacia atrás, una corrección saltaba al TOPE. El
     * mismo dato, dos listas distintas, y ninguna es la que la ficha promete.
     *
     * ── Qué guarda, exactamente ──────────────────────────────────────────────
     *
     * El instante en que este hecho entró al sistema por PRIMERA vez. Nunca lo
     * toca `ocurrioEn`: su trabajo es justamente conservar lo que el mediodía
     * borra.
     *
     * Y la corrección lo HEREDA de la venta que reemplaza, igual que hereda
     * `createdAt`. Esa herencia es la columna entera: sin ella, arreglar un
     * tipeo movería la venta de lugar, y la lista contaría el orden en que
     * alguien corrigió cosas en vez del orden en que el cliente compró.
     *
     * Por eso NO se llama `registradoEn`, que haría par con `registradoPor` y
     * mentiría: `registradoPor` es quien corrige, y esto es de la venta vieja.
     */
    primerRegistroEn: tstz('primer_registro_en').notNull().defaultNow(),

    anuladaPor: uuid('anulada_por').references(() => users.id, { onDelete: 'set null' }),
    anuladaEn: tstz('anulada_en'),
    motivoAnulacion: text('motivo_anulacion'),

    /**
     * El reemplazo, en sus dos direcciones — RN-VEN-16.
     *
     * `corrigeA` se escribe cuando la fila nace y no se toca nunca más;
     * `corregidaPor` viaja en el MISMO `UPDATE` que pasa la venta vieja a
     * `corregida`, que es la única escritura que el trigger le permite.
     *
     * Las dos puntas existen porque se recorren en los dos sentidos. Desde la
     * nueva se pregunta «¿a qué vino esto?»; desde la vieja —que es la que
     * aparece en la lista con el sello de corregida— se pregunta «¿y a dónde
     * fue a parar?». Resolver la segunda con un scan inverso sobre el
     * histórico para dibujar una tarjeta no es un índice que falta: es la
     * columna que falta.
     */
    corrigeAId: uuid('corrige_a_id').references((): AnyPgColumn => ventas.id, {
      onDelete: 'restrict',
    }),
    corregidaPorId: uuid('corregida_por_id').references((): AnyPgColumn => ventas.id, {
      onDelete: 'restrict',
    }),

    /**
     * Cuántos botellones salen con la venta (cliente recibe) y cuántos
     * entran con ella (cliente devuelve) — RN-VEN-17.
     *
     * Antes este dato viajaba SOLO en el cuerpo HTTP (`botellonesSinVacio`)
     * y no se persistía. La corrección no podía saber qué se había
     * despachado, y la anulación tampoco podía revertirlo. Migración
     * `0021_botellones_entrega_recepcion.sql` agrega las dos columnas.
     *
     * `DEFAULT 0` es el caso común: una venta sin botellones —una paca de
     * bolsas, una recarga con vacío de vuelta— no tiene por qué pensar en
     * el campo. La corrección los lee, calcula el delta compensatorio, e
     * inserta `tipo='ajuste'`. La anulación revierte lo que efectivamente
     * salió y entró, excluyendo `tipo='dano_base'` (ver
     * `anulacion.ts:devolverActivosDeLaVenta`).
     */
    botellonesEntregados: integer('botellones_entregados').notNull().default(0),
    botellonesRecibidos: integer('botellones_recibidos').notNull().default(0),
  },
  (t) => [
    /*
     * ── Crédito exige cliente ────────────────────────────────────────────────
     *
     * Una venta a crédito sin cliente es una deuda sin dueño: nadie a quién
     * cobrarle y nada que sumar en la cartera. Es el equivalente de
     * RN-CLI-15 para el otro lado de la operación.
     */
    check(
      'ventas_credito_exige_cliente',
      sql`${t.medioDePago} <> 'credito' OR ${t.clienteId} IS NOT NULL`,
    ),

    /*
     * Los tres campos de la anulación van juntos o los tres nulos, y solo
     * existen si el estado es `anulada`. Media anulación —motivo sin
     * responsable— no explica nada dentro de tres meses.
     */
    check(
      'ventas_anulacion_completa',
      sql`(${t.estado} = 'confirmada'
             AND ${t.anuladaEn} IS NULL
             AND ${t.motivoAnulacion} IS NULL)
          OR (${t.estado} <> 'confirmada'
             AND ${t.anuladaEn} IS NOT NULL
             AND ${t.motivoAnulacion} IS NOT NULL)`,
    ),

    /*
     * ── El reemplazo tiene que ser coherente — RN-VEN-16 ─────────────────────
     *
     * Una venta que se apunta a sí misma deja un historial que no termina, y
     * una venta con sucesora que sigue `confirmada` cuenta DOS VECES en la
     * deuda y en los reportes: una por cada punta del reemplazo.
     *
     * Van en la base y no solo en el servicio por la línea de ADR-0006: la
     * regla tiene que sostenerse también cuando el dato entra por un script o
     * por una consola.
     */
    check(
      'ventas_correccion_no_es_circular',
      sql`(${t.corrigeAId} IS NULL OR ${t.corrigeAId} <> ${t.id})
          AND (${t.corregidaPorId} IS NULL OR ${t.corregidaPorId} <> ${t.id})`,
    ),

    check(
      'ventas_corregida_no_sigue_confirmada',
      sql`${t.corregidaPorId} IS NULL OR ${t.estado} <> 'confirmada'`,
    ),

    check('ventas_total_no_negativo', sql`${t.total} >= 0`),

    index('ventas_corrige_a_idx').on(t.corrigeAId),
    index('ventas_corregida_por_idx').on(t.corregidaPorId),

    index('ventas_cliente_idx').on(t.clienteId),
    /*
     * Las DOS columnas del orden, en el mismo índice y en ese orden.
     *
     * `createdAt` sigue adelante, así que todo lo que filtraba por rango de
     * fecha —el extracto, la cartera— lo sigue usando igual. Lo que agrega
     * `primerRegistroEn` es que el listado pueda recorrerlo ya ordenado en vez
     * de ordenar en memoria con un desempate que el índice no cubría.
     */
    index('ventas_fecha_idx').on(t.createdAt, t.primerRegistroEn),
    index('ventas_autor_idx').on(t.registradoPor),
  ],
)

export const lineasDeVenta = pgTable(
  'lineas_de_venta',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ventaId: uuid('venta_id')
      .notNull()
      .references(() => ventas.id, { onDelete: 'restrict' }),
    productoId: uuid('producto_id')
      .notNull()
      .references(() => productos.id, { onDelete: 'restrict' }),
    /** De qué lote salió. Anular devuelve AL MISMO lote — tiene su vencimiento. */
    loteId: uuid('lote_id')
      .notNull()
      .references(() => lotes.id, { onDelete: 'restrict' }),

    cantidad: integer('cantidad').notNull(),

    /*
     * Los cuatro números congelados — RN-VEN-04 y RN-VEN-12.
     *
     * Congelar solo el precio final dejaría el comprobante sin poder explicarse
     * a sí mismo: no se sabría si hubo descuento, ni con qué lista se cobró, ni
     * por qué no bajó más.
     */
    precioListaAplicado: numeric('precio_lista_aplicado', { precision: 12, scale: 2 }).notNull(),
    descuentoMonto: numeric('descuento_monto', { precision: 12, scale: 2 })
      .notNull()
      .default('0.00'),
    precioMinimoAplicado: numeric('precio_minimo_aplicado', { precision: 12, scale: 2 }).notNull(),
    precioFinal: numeric('precio_final', { precision: 12, scale: 2 }).notNull(),

    /**
     * Alguien escribió este precio a mano — RN-VEN-15.
     *
     * Una línea manual queda con `lista = mínimo = final`, que es indistinguible
     * de un producto cuyo piso iguala su lista — el estado del seed hoy. Sin
     * esta bandera, los cuatro números congelados pueden significar dos cosas
     * distintas, y RN-VEN-04 pide que la línea se explique sola.
     */
    precioManual: boolean('precio_manual').notNull().default(false),
  },
  (t) => [
    /*
     * ── El piso absoluto, sostenido por la base — RN-VEN-13 ─────────────────
     *
     * Con el mínimo congelado en la línea, el invariante queda entre dos
     * columnas de la MISMA fila y no hace falta ir a buscar el producto.
     *
     * Que esté acá y no solo en el servicio cubre el script de migración, la
     * corrección por consola y el endpoint que alguien agregue el año que viene
     * sin acordarse de la regla.
     */
    check('lineas_respetan_el_piso', sql`${t.precioFinal} >= ${t.precioMinimoAplicado}`),

    /*
     * La identidad que hace verificable el comprobante. Sin esto, un descuento
     * mal escrito deja una línea que no cuadra consigo misma.
     */
    check(
      'lineas_precio_cuadra',
      sql`${t.precioFinal} = ${t.precioListaAplicado} - ${t.descuentoMonto}`,
    ),

    check('lineas_cantidad_positiva', sql`${t.cantidad} > 0`),
    check('lineas_descuento_no_negativo', sql`${t.descuentoMonto} >= 0`),

    index('lineas_venta_idx').on(t.ventaId),
    index('lineas_lote_idx').on(t.loteId),
  ],
)

/**
 * El cobro es un documento aparte — RN-VEN-07.
 *
 * Modelarlo como un campo de la venta haría imposible un pago parcial, y un
 * pago que cubre tres ventas. Por eso cuelga del CLIENTE y no de la venta.
 */
export const cobros = pgTable(
  'cobros',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'restrict' }),

    monto: numeric('monto', { precision: 12, scale: 2 }).notNull(),
    medioDePago: medioDePagoEnum('medio_de_pago').notNull(),
    observaciones: text('observaciones'),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    /* Un cobro de cero no es un cobro. Y `credito` no es un medio de PAGO. */
    check('cobros_monto_positivo', sql`${t.monto} > 0`),
    check('cobros_no_se_pagan_a_credito', sql`${t.medioDePago} <> 'credito'`),
    index('cobros_cliente_idx').on(t.clienteId),
  ],
)

export type Venta = typeof ventas.$inferSelect
export type NuevaVenta = typeof ventas.$inferInsert
export type LineaDeVenta = typeof lineasDeVenta.$inferSelect
export type NuevaLineaDeVenta = typeof lineasDeVenta.$inferInsert
export type Cobro = typeof cobros.$inferSelect
export type NuevoCobro = typeof cobros.$inferInsert
export type CodigoDeDescuento = typeof codigosDeDescuento.$inferSelect


/**
 * En qué estado volvió el producto — RN-VEN-10.
 *
 * Decide a dónde va: `sano` vuelve al lote y se puede volver a vender; los otros
 * dos van a descarte, porque el producto existe pero no se puede despachar.
 */
export const estadoDevueltoEnum = pgEnum('estado_devuelto', ['sano', 'danado', 'vencido'])

/**
 * Una devolución — RN-VEN-10.
 *
 * ── Devolver NO es anular ───────────────────────────────────────────────────
 *
 * La anulación cancela una venta entera y revierte todos sus efectos. La
 * devolución **no cancela nada**: la venta ocurrió, el cliente pagó, y después
 * trajo parte del producto de vuelta. Ajusta el inventario y —si la venta fue a
 * crédito— la deuda.
 *
 * Son dos flujos porque responden a dos preguntas distintas: «esta venta no
 * debió existir» contra «el cliente trajo de vuelta dos de las cinco pacas».
 */
export const devoluciones = pgTable(
  'devoluciones',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ventaOrigenId: uuid('venta_origen_id')
      .notNull()
      .references(() => ventas.id, { onDelete: 'restrict' }),
    lineaId: uuid('linea_id')
      .notNull()
      .references(() => lineasDeVenta.id, { onDelete: 'restrict' }),

    cantidad: integer('cantidad').notNull(),
    estadoProducto: estadoDevueltoEnum('estado_producto').notNull(),
    motivo: text('motivo').notNull(),

    /** Lo que se le devolvió de plata, si la venta fue a crédito. */
    montoAcreditado: numeric('monto_acreditado', { precision: 12, scale: 2 })
      .notNull()
      .default('0.00'),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('devoluciones_cantidad_positiva', sql`${t.cantidad} > 0`),
    check('devoluciones_monto_no_negativo', sql`${t.montoAcreditado} >= 0`),
    index('devoluciones_venta_idx').on(t.ventaOrigenId),
    index('devoluciones_linea_idx').on(t.lineaId),
  ],
)

export type Devolucion = typeof devoluciones.$inferSelect


// ─────────────────────────────────────────────────────────────────────────────
// Retornables — M7
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Por qué se movió un botellón — RN-ENV-02, RN-ENV-06.
 *
 * `compra` y `descarte` son los ÚNICOS que cambian el total del parque. Los
 * demás lo mueven de un tenedor a otro, y por eso escriben dos filas que suman
 * cero entre sí.
 */
export const tipoMovimientoBotellonEnum = pgEnum('tipo_movimiento_botellon', [
  'compra',
  'entrega',
  'retorno',
  'descarte',
  'ajuste',
])

/**
 * El libro de botellones — y no hay tabla de botellones.
 *
 * ── Por qué no existe una fila por envase ───────────────────────────────────
 *
 * `RN-ENV-01`: el botellón **no tiene identificador individual**. No hay nada
 * que guardar de uno — no tiene identidad, ni estado, ni historia propia. Crear
 * una tabla con una fila por botellón físico sería inventar exactamente la
 * identidad que el dominio decidió no tener, y agregar un paso a cada visita sin
 * responder ninguna pregunta nueva.
 *
 * Lo único que existe son los movimientos. Los saldos se derivan.
 *
 * ── Deltas con signo sobre UN tenedor ───────────────────────────────────────
 *
 * `cliente_id` en `NULL` es la bodega de la empresa. Una entrega escribe DOS
 * filas —una que resta de la bodega y otra que suma al cliente— en la misma
 * transacción.
 *
 * La alternativa era una fila con `desde` y `hasta`, y es peor: cada consulta de
 * saldo tendría que mirar las dos columnas y sumar en un sentido o en otro según
 * de quién se pregunte. Con deltas, el saldo de cualquiera es siempre
 * `SUM(cantidad) WHERE cliente_id = X` — la misma consulta para la bodega y para
 * un cliente.
 *
 * Y hace que la ley de conservación (`RN-ENV-02`) se verifique con una sola
 * suma: sin ID individual, esa igualdad es **lo único** que avisa que un
 * botellón se perdió.
 */
export const movimientosBotellon = pgTable(
  'movimientos_botellon',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),

    /** `NULL` es la bodega de la empresa. */
    clienteId: uuid('cliente_id').references(() => clientes.id, { onDelete: 'restrict' }),

    /** Positivo entra al tenedor, negativo sale. Nunca cero. */
    cantidad: integer('cantidad').notNull(),
    tipo: tipoMovimientoBotellonEnum('tipo').notNull(),
    motivo: text('motivo'),

    /** La venta o el documento que lo originó, si hubo uno. */
    documentoId: uuid('documento_id').references(() => ventas.id, { onDelete: 'restrict' }),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    /* Un movimiento de cero no movió nada: es una fila que ensucia el libro. */
    check('movimientos_botellon_cantidad', sql`${t.cantidad} <> 0`),

    /*
     * Ningún botellón sale del parque sin responsable — RN-ENV-09.
     *
     * Cada movimiento son DOS filas y solo una es del cliente; la de la bodega
     * va siempre con `cliente_id` en NULL. Por eso cruza tipo y signo: exigirle
     * cliente a toda fila positiva rompería el retorno, que ingresa a bodega.
     *
     * Vive acá y no solo en el servicio porque el fallo que previene es una
     * fila que FALTA, y la ley de conservación no detecta esas: sigue cerrando
     * mientras el botellón está afuera y el sistema lo cree adentro.
     */
    check(
      'movimientos_botellon_con_responsable',
      sql`
        NOT (${t.tipo} = 'entrega' AND ${t.cantidad} > 0 AND ${t.clienteId} IS NULL)
        AND NOT (${t.tipo} = 'retorno' AND ${t.cantidad} < 0 AND ${t.clienteId} IS NULL)
      `,
    ),

    /*
     * `compra` siempre suma y `descarte` siempre resta. Son los dos únicos que
     * cambian el TOTAL del parque, así que un signo invertido acá rompe la ley
     * de conservación sin que ninguna otra fila se vea rara.
     */
    check(
      'movimientos_botellon_signos',
      sql`(${t.tipo} = 'compra' AND ${t.cantidad} > 0)
          OR (${t.tipo} = 'descarte' AND ${t.cantidad} < 0)
          OR ${t.tipo} NOT IN ('compra', 'descarte')`,
    ),

    index('movimientos_botellon_cliente_idx').on(t.clienteId),
    index('movimientos_botellon_fecha_idx').on(t.createdAt),
  ],
)

/** El estado de una base — RN-BAS-08. */
export const estadoDeBaseEnum = pgEnum('estado_de_base', ['sana', 'danada'])

/**
 * De qué tipo es una base — RN-BAS-14.
 *
 * `estructura` es la estructura metálica, el único tipo que existió hasta el
 * 11-oct-2026. `dispensador` entrega agua fría y caliente.
 *
 * Las dos se prestan y no se venden, sin costo (RN-BAS-02). El tipo no cambia
 * cómo se entrega: cambia qué se tiene, cuánto vale reponerlo y cuándo hay que
 * comprar más.
 */
export const tipoDeBaseEnum = pgEnum('tipo_de_base', ['estructura', 'dispensador'])

/**
 * Las bases — el activo que SÍ tiene identidad.
 *
 * ── El contraste con el botellón es el punto ────────────────────────────────
 *
 * La base tiene un ID impreso en un sticker (`RN-BAS-10`) porque **hay que ir a
 * buscarla a un lugar concreto**. Sin saber en cuál de los tres locales está la
 * base `0913`, el préstamo deja de ser reclamable.
 *
 * Por eso `direccion_id` y no `cliente_id` (`RN-BAS-03`), y por eso una fila por
 * base y no un contador.
 *
 * `direccion_id` en `NULL` es la bodega: una base está en **exactamente un
 * lugar** (`RN-BAS-04`), y la bodega es uno de esos lugares.
 */
export const bases = pgTable(
  'bases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * El ID impreso en el sticker físico — RN-BAS-01 y RN-BAS-10.
     *
     * Único entre TODAS las bases, sin importar el tipo: no hay dos listas
     * arrancando en 0001 (RN-BAS-14). El número identifica; el tipo describe.
     */
    idSticker: text('id_sticker').notNull(),

    /**
     * Estructura metálica o dispensador — RN-BAS-14.
     *
     * **Sin `.default()`, a propósito.** Un default convertiría en estructura
     * toda base mal registrada, y el tipo acompaña a la base hasta su descarte:
     * el error quedaría escrito para siempre. Sin default, el camino de alta
     * que no lo declare se cae acá y no en la operación.
     */
    tipo: tipoDeBaseEnum('tipo').notNull(),

    estado: estadoDeBaseEnum('estado').notNull().default('sana'),

    /** `NULL` es la bodega. Prestada, apunta a la dirección concreta. */
    direccionId: uuid('direccion_id').references(() => direcciones.id, { onDelete: 'restrict' }),

    danadaPor: uuid('danada_por').references(() => users.id, { onDelete: 'set null' }),
    danadaEn: tstz('danada_en'),
    /** La venta `dano_base` que generó el recargo — RN-BAS-08. */
    recargoVentaId: uuid('recargo_venta_id').references(() => ventas.id, { onDelete: 'restrict' }),

    activa: boolean('activa').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('bases_sticker_idx').on(t.idSticker),

    /*
     * El sticker tiene forma de sticker — RN-BAS-10 y ADR-0006.
     *
     * Cuatro dígitos con los ceros adelante. La misma regla que
     * `esCodigoDeBase()` aplica del lado del servicio, puesta donde no se puede
     * esquivar: un `psql` a mano, un seed o una migración futura ya no pueden
     * meter un `A-0913`.
     *
     * Hubo uno de verdad en `aquazaku_dev`, activo y prestado. No rompió nada
     * porque `proximoCodigo` ignora lo que no tenga forma de código — y esa
     * guarda defensiva es exactamente la señal de que el invariante estaba en
     * el lugar equivocado.
     */
    check('bases_sticker_con_forma', sql`${t.idSticker} ~ '^[0-9]{4}$'`),

    /*
     * Los tres campos del daño van juntos o los tres nulos, igual que la
     * verificación en M5 y la anulación en M6. Media evidencia de daño —estado
     * sin responsable— no sirve para cobrarle a nadie.
     */
    check(
      'bases_dano_completo',
      sql`(${t.estado} = 'sana' AND ${t.danadaPor} IS NULL AND ${t.danadaEn} IS NULL)
          OR (${t.estado} = 'danada' AND ${t.danadaEn} IS NOT NULL)`,
    ),

    index('bases_direccion_idx').on(t.direccionId),
  ],
)

/** Qué le pasó a una base — RN-BAS-05. */
export const tipoMovimientoBaseEnum = pgEnum('tipo_movimiento_base', [
  'alta',
  'prestamo',
  'retorno',
  'dano',
  'descarte',
])

/**
 * El historial de cada base — RN-BAS-05.
 *
 * A diferencia del botellón, acá el libro cuelga de una unidad concreta: se
 * puede contestar «dónde estuvo la base 0913 y quién la tuvo». Esa pregunta no
 * existe para un botellón, y por eso su libro es de cantidades.
 */
export const movimientosBase = pgTable(
  'movimientos_base',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    baseId: uuid('base_id')
      .notNull()
      .references(() => bases.id, { onDelete: 'restrict' }),

    tipo: tipoMovimientoBaseEnum('tipo').notNull(),
    /** A dónde fue. `NULL` es la bodega. */
    direccionId: uuid('direccion_id').references(() => direcciones.id, { onDelete: 'restrict' }),

    motivo: text('motivo'),

    /**
     * De qué venta salió este movimiento — RN-BAS-03.
     *
     * Espeja `movimientosBotellon.documentoId`, y por la misma razón: un
     * movimiento que no se puede explicar sin preguntarle a alguien no es un
     * libro. `NULL` es un movimiento propio de Retornables —un préstamo desde
     * su pantalla, un retorno, un descarte— y es el caso más común.
     *
     * Sin FK a `ventas`, igual que la de botellones: el movimiento es del libro
     * de activos y no tiene por qué depender de que la venta siga existiendo.
     */
    documentoId: uuid('documento_id'),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('movimientos_base_base_idx').on(t.baseId),
    index('movimientos_base_documento_idx').on(t.documentoId),
  ],
)

export type MovimientoBotellon = typeof movimientosBotellon.$inferSelect
export type Base = typeof bases.$inferSelect

/**
 * `'estructura' | 'dispensador'` — RN-BAS-14.
 *
 * Sale del enum y no de una unión escrita a mano: agregar un tipo de base el
 * día que Aquazaku compre un tercero es tocar el enum, y todo lo que lo
 * consuma deja de compilar hasta decidir qué hace con el nuevo. Una unión
 * copiada seguiría compilando y mintiendo.
 */
export type TipoDeBase = (typeof tipoDeBaseEnum.enumValues)[number]
export type NuevaBase = typeof bases.$inferInsert
export type MovimientoBase = typeof movimientosBase.$inferSelect

// ─────────────────────────────────────────────────────────────────────────────
// Proveedores y compras — M9, RN-PRO-01 a 07
// ─────────────────────────────────────────────────────────────────────────────

export const estadoCompraEnum = pgEnum('estado_compra', ['recibida', 'anulada'])

/**
 * Un proveedor — RN-PRO-01.
 *
 * `nit` y `contacto` son opcionales a propósito: un proveedor puede ser el señor
 * que trae las tapas en su camioneta. Exigirle NIT llevaría a inventar uno, que
 * es exactamente lo que RN-CLI-13 evita del otro lado del negocio.
 */
export const proveedores = pgTable(
  'proveedores',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    nombre: text('nombre').notNull(),
    nit: text('nit'),
    contacto: text('contacto'),
    /** No se borra: se desactiva. Su historial de compras sigue apuntándole. */
    activo: boolean('activo').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('proveedores_nombre_no_vacio', sql`length(btrim(${t.nombre})) > 0`),
    /*
     * Único cuando está. Dos proveedores con el mismo NIT son el mismo cargado
     * dos veces, y el historial queda partido entre los dos.
     */
    uniqueIndex('proveedores_nit_idx').on(t.nit).where(sql`${t.nit} IS NOT NULL`),
  ],
)

/**
 * Una compra — RN-PRO-02 a 07.
 *
 * ── No crea inventario nuevo: le pone nombre al que ya entra ────────────────
 *
 * Botellones, bases e insumos ya tienen su camino de entrada. Lo que la compra
 * agrega es de quién vino, cuánto costó y cómo se paga. Por eso escribe el
 * documento **y** el movimiento de inventario en la misma transacción, igual
 * que una venta escribe la venta y el descuento de stock.
 *
 * ── El crédito está modelado y no se ejerce — RN-PRO-06 ─────────────────────
 *
 * Hoy Aquazaku paga todo de contado o por transferencia. La columna existe con
 * `credito` entre sus valores porque agregarla después obligaría a migrar las
 * compras viejas y a decidir qué significan retroactivamente. Cuesta una
 * columna hoy.
 */
export const compras = pgTable(
  'compras',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    proveedorId: uuid('proveedor_id')
      .notNull()
      .references(() => proveedores.id, { onDelete: 'restrict' }),

    medioDePago: medioDePagoEnum('medio_de_pago').notNull(),

    /** Obligatoria SOLO a crédito. La dice el proveedor, no se estima. */
    venceEl: date('vence_el'),
    /** Pendiente o pagada, y nada más: no hay pagos parciales todavía. */
    pagada: boolean('pagada').notNull().default(false),

    /** RN-PRO-04: congelado. Sin costo histórico no hay margen real. */
    total: numeric('total', { precision: 12, scale: 2 }).notNull(),

    estado: estadoCompraEnum('estado').notNull().default('recibida'),
    motivoAnulacion: text('motivo_anulacion'),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('compras_total_no_negativo', sql`${t.total} >= 0`),
    /*
     * La fecha y el crédito viajan juntos, en los DOS sentidos. Una compra de
     * contado con vencimiento no significa nada; una a crédito sin vencimiento
     * no se puede reclamar ni avisar.
     */
    check(
      'compras_vencimiento_solo_a_credito',
      sql`(${t.medioDePago} = 'credito') = (${t.venceEl} IS NOT NULL)`,
    ),
    check('compras_contado_nace_pagada', sql`${t.medioDePago} = 'credito' OR ${t.pagada}`),
    check(
      'compras_anulacion_con_motivo',
      sql`(${t.estado} = 'anulada') = (${t.motivoAnulacion} IS NOT NULL)`,
    ),
    index('compras_por_proveedor_idx').on(t.proveedorId),
  ],
)

/**
 * El detalle de lo que llegó — RN-PRO-03 y 04.
 *
 * `cantidad` es lo **recibido**, no lo pedido: cerrar con las cantidades del
 * pedido mete el faltante del proveedor en el inventario propio.
 *
 * Exactamente UNA cosa por línea. Una que sea insumo y botellón a la vez no se
 * puede convertir en un movimiento de inventario sin adivinar cuál.
 */
export const lineasDeCompra = pgTable(
  'lineas_de_compra',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    compraId: uuid('compra_id')
      .notNull()
      .references(() => compras.id, { onDelete: 'restrict' }),

    insumoId: uuid('insumo_id').references(() => insumos.id, { onDelete: 'restrict' }),
    botellones: integer('botellones'),
    bases: integer('bases'),

    cantidad: numeric('cantidad', { precision: 12, scale: 3 }).notNull(),
    costoUnitario: numeric('costo_unitario', { precision: 12, scale: 2 }).notNull(),

    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('lineas_compra_cantidad_positiva', sql`${t.cantidad} > 0`),
    check('lineas_compra_costo_no_negativo', sql`${t.costoUnitario} >= 0`),
    check(
      'lineas_compra_una_sola_cosa',
      sql`((${t.insumoId} IS NOT NULL)::int + (${t.botellones} IS NOT NULL)::int + (${t.bases} IS NOT NULL)::int) = 1`,
    ),
    check('lineas_compra_botellones_positivos', sql`${t.botellones} IS NULL OR ${t.botellones} > 0`),
    check('lineas_compra_bases_positivas', sql`${t.bases} IS NULL OR ${t.bases} > 0`),
    index('lineas_compra_por_compra_idx').on(t.compraId),
  ],
)

export type Proveedor = typeof proveedores.$inferSelect
export type Compra = typeof compras.$inferSelect
export type LineaDeCompra = typeof lineasDeCompra.$inferSelect

/**
 * Los umbrales de las alertas — M12.
 *
 * Viven en la base y no en constantes porque `RN-STK-11` lo pide: el número
 * correcto depende de la rotación real, y moverlo no puede exigir un despliegue.
 *
 * La etiqueta y la ayuda viajan con el dato para que la pantalla no las copie:
 * un parámetro nuevo aparece en la administración sin tocar `web`.
 */
export const parametros = pgTable('parametros', {
  clave: text('clave').primaryKey(),
  valor: integer('valor').notNull(),
  /** Los bordes viven en la base: un umbral en 0 apaga la alerta sin decirlo. */
  minimo: integer('minimo').notNull(),
  maximo: integer('maximo').notNull(),
  etiqueta: text('etiqueta').notNull(),
  ayuda: text('ayuda').notNull(),
  unidad: text('unidad').notNull(),
  /*
   * No hay `actualizado_por`: quién movió el umbral —y de cuánto a cuánto— lo
   * guarda `audit_log`, que es el registro autoritativo (ADR-0004). Una FK acá
   * además haría que un TRUNCATE de `users` se lleve la configuración entera.
   */
  actualizadoEn: tstz('actualizado_en').notNull().defaultNow(),
})

/**
 * Los dos canales de seguimiento, ahora también en la base.
 *
 * Vivían solo en TypeScript porque nada se guardaba por canal. Desde que una
 * fila se puede ocultar, el canal es parte de la clave: ocultar una dirección
 * en botellones no la oculta en otros, y al revés.
 *
 * Son dos y van a seguir siendo dos: `otros` se define por descarte —«todo lo
 * que no es una recarga de botellón»— así que una presentación nueva no agrega
 * un canal, cae en el que ya existe.
 */
export const canalDeSeguimientoEnum = pgEnum('canal_de_seguimiento', ['botellones', 'otros'])

/**
 * Filas que alguien sacó a mano de la lista de seguimientos — RN-CLI-18.
 *
 * ── Qué NO es ───────────────────────────────────────────────────────────────
 *
 * No borra al cliente, no lo desactiva y no toca un solo dato suyo. Lo único
 * que dice esta tabla es «no me muestres esta fila en esta lista». El cliente
 * sigue entero, con sus ventas, sus teléfonos y su deuda.
 *
 * ── La unidad es la FILA, no el cliente ─────────────────────────────────────
 *
 * Y por eso la clave son tres columnas. Una fila de seguimientos es una
 * dirección en un canal: el agua se entrega a una puerta, y un botellón y una
 * paca llevan relojes distintos. Un cliente con casa y local tiene cuatro
 * filas posibles, y ocultar una no dice nada de las otras tres.
 *
 * `direccion_id` admite `null` a propósito: es la fila de las ventas anteriores
 * a la migración 0022, las que no registraron a qué dirección se entregaron.
 * Son filas reales —y de las más ruidosas— así que tienen que poder ocultarse.
 *
 * ── Por qué la fecha, y no un booleano ──────────────────────────────────────
 *
 * Acá está todo el diseño. La regla es «si el cliente vuelve a comprar, la fila
 * reaparece», y con un booleano eso exige alguien que lo apague: un trigger en
 * `ventas`, o una tarea que barra la tabla. Las dos formas pueden fallar en
 * silencio y dejar a un cliente invisible para siempre.
 *
 * Con una fecha no hay nada que apagar. La fila se oculta **solo si
 * `ocultado_en` es posterior a su última venta**, así que una venta nueva la
 * devuelve a la lista por aritmética. Nada que correr, nada que recordar.
 *
 * Corolario: el registro NO se borra cuando la fila reaparece. Queda, y volver
 * a ocultar es mover la fecha — de ahí el `unique`, que convierte el segundo
 * ocultamiento en un `UPSERT` en vez de una fila duplicada.
 */
export const seguimientosOcultos = pgTable(
  'seguimientos_ocultos',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    clienteId: uuid('cliente_id')
      .notNull()
      .references(() => clientes.id, { onDelete: 'cascade' }),

    /** `null` es la fila de las ventas que no registraron dirección — 0022. */
    direccionId: uuid('direccion_id').references(() => direcciones.id, { onDelete: 'cascade' }),

    canal: canalDeSeguimientoEnum('canal').notNull(),

    /**
     * Cuándo se ocultó. Es el dato que decide, no una marca de tiempo decorativa:
     * se compara contra la última venta de la fila.
     */
    ocultadoEn: tstz('ocultado_en').notNull().defaultNow(),

    /**
     * Quién la sacó de la lista.
     *
     * `set null` y no `cascade`: que se borre un usuario no puede devolver filas
     * a la lista de golpe. El quién autoritativo vive en `audit_log` (ADR-0004);
     * esto es para poder preguntarle a alguien sin salir de la pantalla.
     */
    ocultadoPor: uuid('ocultado_por').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    /**
     * `NULLS NOT DISTINCT`, y sin eso la tabla no sirve.
     *
     * Postgres trata cada `NULL` como distinto de todos los demás, así que un
     * `UNIQUE` normal dejaría ocultar veinte veces la misma fila sin dirección
     * —y cada `UPSERT` crearía una fila nueva en vez de mover la fecha—.
     * Requiere Postgres 15; acá corre 17.
     */
    unique('seguimientos_ocultos_fila').on(t.clienteId, t.direccionId, t.canal).nullsNotDistinct(),

    /* La lista se arma preguntando «qué está oculto», nunca al revés. */
    index('seguimientos_ocultos_canal_idx').on(t.canal, t.clienteId),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// Gastos y tesorería — M17
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Dónde vive la plata — M17.
 *
 * Las dos cajas son físicas y hay una sola de cada una (lo garantiza un índice
 * parcial). Los bancos son N: una fila por cuenta, con su número, porque el
 * número es lo que permite cotejar contra el extracto que manda el banco.
 */
export const tipoDeCuentaDeDineroEnum = pgEnum('tipo_de_cuenta_de_dinero', [
  'caja_menor', // el efectivo del día a día
  'caja_mayor', // el efectivo que no se toca para gastos chicos
  'banco', // una cuenta bancaria
])

export const tipoDeCuentaBancariaEnum = pgEnum('tipo_de_cuenta_bancaria', ['ahorros', 'corriente'])

/**
 * Cómo se mueve la plata — M17.
 *
 * ── El signo lo da el tipo, no una columna ──────────────────────────────────
 *
 * Cada valor de este enum tiene UN signo y no puede tener otro. Por eso un
 * faltante de conteo de caja es un tipo distinto de un sobrante, en vez de un `ajuste`
 * con monto negativo: así `efecto` se puede generar desde el tipo y es imposible
 * que un movimiento diga «entra» y reste.
 *
 * ── Los cuatro valores que todavía nadie escribe ────────────────────────────
 *
 * `traslado_*` y `*_de_conteo de caja` están declarados desde el primer día aunque el
 * tramo 1 no tenga ruta que los produzca. No es especulación: `efecto` es una
 * columna GENERATED cuya expresión enumera los tipos negativos, y agregarle un
 * valor después obliga a reconstruir la columna sobre una tabla con historia.
 * Declararlos hoy cuesta cuatro renglones y deja el tramo 2 puramente aditivo
 * — el mismo argumento por el que `medio_de_pago` nació con `credito`.
 */
export const tipoMovimientoDineroEnum = pgEnum('tipo_movimiento_dinero', [
  'saldo_inicial', // + la plata que ya había cuando la cuenta entró al sistema
  'ingreso', // + entra plata
  'egreso', // − sale plata: el gasto
  'traslado_salida', // − sale de esta cuenta hacia otra
  'traslado_entrada', // + entra a esta cuenta desde otra
  'sobrante_de_conteo', // + se contó más de lo que dice el libro
  'faltante_de_conteo', // − se contó menos de lo que dice el libro
])

/**
 * Qué se pagó — M17.
 *
 * ── Es un HECHO, no una clasificación contable ──────────────────────────────
 *
 * Estos valores contestan «qué compré», que es lo que sabe quien registra el
 * gasto. NO contestan «es costo, gasto o activo fijo»: esa respuesta la da una
 * contadora, cambia según el umbral de capitalización, y grabarla en un
 * `pg_enum` la congelaría. Vive en `clasificacion`, que nace en `NULL`.
 *
 * ── Lo que NO está, y por qué el doble conteo es imposible ──────────────────
 *
 * No hay `insumo`, ni `base`, ni `botellon`. Esos tres ya tienen su camino: una
 * compra a proveedor (M9) escribe el documento y mueve el inventario en la misma
 * transacción. Si se pudieran registrar también como egreso, el mes se contaría
 * dos veces — y no por descuido, sino porque sería la forma natural de hacerlo.
 *
 * Generalizada, la regla de `lineas_compra_una_sola_cosa` dice: **lo que mueve
 * inventario es una compra; lo que no mueve nada es un egreso. Nunca las dos.**
 * Al no existir el valor, no hay dónde escribir el duplicado.
 */
export const tipoDeEgresoEnum = pgEnum('tipo_de_egreso', [
  /*
   * Un servicio público por EMPRESA que factura, no uno solo.
   *
   * `recibo_publico` agrupaba los cuatro y era el único valor del enum que
   * nombraba más de un hecho. Con él, «¿cuánto se me va en luz?» no se podía
   * contestar: el reporte por tipo devolvía un total y nada más.
   */
  'energia',
  'acueducto',
  'gas',
  /* El internet estaba en `software` por descarte. Hosting y licencias se
   * contratan y se dan de baja; esto es un servicio fijo del local. */
  'internet',
  'arriendo',
  'nomina',
  'software', // hosting, licencias, SaaS
  'servicio', // desarrollo, contrataciones, mano de obra
  'repuesto', // de la planta de tratamiento
  'mantenimiento', // de la planta y de los equipos
  'litografia', // facturas, stickers, publicidad, banners
  'impuesto',
  'equipo', // tecnológicos
  'mueble', // para la planta y la oficina
  'transporte', // combustible, fletes, domicilios
  /*
   * Cuota de manejo, 4x1000, costo de transferencia. Tipo propio y no `otro`
   * porque es la razón número uno por la que una cuenta bancaria no cuadra
   * contra el extracto: son débitos que el banco hace solo y que nadie registra.
   */
  'comision_bancaria',
  /*
   * La plata que vuelve al cliente cuando devuelve algo que ya pagó —
   * RN-GAS-22.
   *
   * Tipo propio y no `otro`: es la única salida de caja que no es un gasto del
   * negocio sino la reversa de un ingreso, y mezclarla con los gastos haría que
   * «en qué se fue la plata este mes» cuente como consumo algo que nunca lo fue.
   */
  'devolucion_a_cliente',
  /*
   * Queda para revisión del admin, igual que `causa_descarte.otro`. Existe
   * porque la alternativa es peor: sin un lugar donde caiga lo que no encaja,
   * el gasto no se registra, y entonces la caja deja de cuadrar contra la plata
   * física. Un gasto mal clasificado se corrige; uno que falta no se descubre.
   */
  'otro',
])

/** De dónde vino la plata que entró — M17. */
export const tipoDeIngresoEnum = pgEnum('tipo_de_ingreso', [
  'aporte_socio',
  'prestamo',
  /*
   * La plata de una venta o del abono de un crédito.
   *
   * Lo escriben `POST /ventas` y `POST /cobros` dentro de su propia
   * transacción, no `POST /gastos/ingresos` — RN-GAS-21. **No** es un acto
   * posterior que alguien recuerda: eso decía RN-GAS-10, y se reemplazó el
   * 15-dic-2026 justamente porque depender de que alguien se acuerde dejaba el
   * libro mostrando menos plata de la que hay.
   *
   * Lo que no cambió: el libro de dinero y el extracto del contador siguen
   * siendo dos libros. Uno cuenta documentos, el otro cuenta plata.
   */
  'recaudo_de_ventas',
  'devolucion_de_proveedor',
  'otro',
])

/**
 * Costo, gasto o activo fijo — M17, y nace en `NULL`.
 *
 * El hueco se registra en vez de inventarse. Clasificar depende del umbral de
 * capitalización y de quién lleve la contabilidad; registrar el hecho no depende
 * de nadie. Separarlos es lo que permite que el módulo funcione hoy.
 */
export const clasificacionDeEgresoEnum = pgEnum('clasificacion_de_egreso', [
  'costo',
  'gasto',
  'activo_fijo',
])

/**
 * Una cuenta donde vive plata — M17.
 *
 * No se borra: se desactiva. Su historial de movimientos sigue apuntándole, y
 * borrarla dejaría el libro sin explicar de dónde salió un peso.
 */
export const cuentasDeDinero = pgTable(
  'cuentas_de_dinero',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    nombre: text('nombre').notNull(),
    tipo: tipoDeCuentaDeDineroEnum('tipo').notNull(),

    /** Los tres van juntos y solo en las bancarias. Ver el CHECK. */
    banco: text('banco'),
    numero: text('numero'),
    tipoDeCuentaBancaria: tipoDeCuentaBancariaEnum('tipo_de_cuenta_bancaria'),

    activa: boolean('activa').notNull().default(true),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('cuentas_dinero_nombre_no_vacio', sql`length(btrim(${t.nombre})) > 0`),
    /*
     * Los datos del banco viajan juntos, en los dos sentidos. Una cuenta
     * bancaria sin número no se puede cotejar con el extracto; una caja con
     * banco es un dato que miente sobre dónde está la plata.
     */
    check(
      'cuentas_dinero_banco_con_sus_datos',
      sql`(${t.tipo} = 'banco') = (${t.banco} IS NOT NULL AND ${t.numero} IS NOT NULL AND ${t.tipoDeCuentaBancaria} IS NOT NULL)`,
    ),
    /*
     * Una sola caja menor y una sola caja mayor activas. Dos cajas menores no
     * son dos cajas: son la misma registrada dos veces, y el efectivo queda
     * partido entre las dos sin que nadie sepa cuál mirar. Los bancos no tienen
     * tope: cada cuenta real es una fila.
     */
    uniqueIndex('cuentas_dinero_una_sola_caja_por_tipo')
      .on(t.tipo)
      .where(sql`${t.tipo} IN ('caja_menor', 'caja_mayor') AND ${t.activa}`),
    /* Dos cuentas con el mismo nombre parten el historial entre las dos. */
    uniqueIndex('cuentas_dinero_nombre_idx')
      .on(sql`lower(btrim(${t.nombre}))`)
      .where(sql`${t.activa}`),
  ],
)

/**
 * El libro de dinero — M17. Todo peso que entra o sale pasa por acá.
 *
 * ── Por qué un libro único y no una tabla por documento ─────────────────────
 *
 * Si los gastos vivieran en una tabla, los traslados en otra y los ingresos en
 * otra, el saldo de una cuenta sería la suma de N tablas. El día que alguien
 * agregue la tabla N+1 y se olvide de sumarla, la caja descuadra **y nada
 * falla**: la consulta sigue devolviendo un número, solo que el equivocado. Es
 * el mismo modo de falla que el array de tipos de `mensual.ts`.
 *
 * Con un libro único, la única forma de mover plata es escribir una fila acá.
 * Un documento nuevo no puede quedar afuera del saldo porque no tiene dónde
 * existir afuera del libro. Es la ley de conservación de los botellones
 * aplicada al dinero.
 *
 * ── El saldo no existe como dato ────────────────────────────────────────────
 *
 * `saldo(cuenta) = SUM(efecto)`. Sin columna, por ADR-0008: nadie se pelea por
 * el último peso de la caja —los egresos de una misma cuenta los registra una
 * persona, de a uno—, así que no hace falta descontar atómicamente. Y el premio
 * es grande: anular un gasto revierte el saldo **sin escribir en ninguna otra
 * tabla**, así que no puede quedar a medias. El sobregiro lo frena el servicio
 * con un `FOR UPDATE` sobre la cuenta, que serializa sin materializar nada.
 *
 * ── Un egreso ES un movimiento, no un documento aparte ──────────────────────
 *
 * Un gasto no tiene líneas: no mueve inventario (si lo moviera sería una compra,
 * M9). Entonces no hay nada que una tabla `egresos` agregaría más que una
 * segunda copia del monto que habría que mantener de acuerdo con esta. El
 * contexto del gasto —qué fue, a quién, con qué factura— son columnas de la
 * fila, con sus CHECK para que no aparezcan donde no corresponden.
 */
export const movimientosDeDinero = pgTable(
  'movimientos_de_dinero',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    cuentaId: uuid('cuenta_id')
      .notNull()
      .references(() => cuentasDeDinero.id, { onDelete: 'restrict' }),

    tipo: tipoMovimientoDineroEnum('tipo').notNull(),

    /** Siempre POSITIVO. El signo lo pone `efecto` desde el tipo. */
    monto: numeric('monto', { precision: 12, scale: 2 }).notNull(),

    /**
     * Cuánto mueve el saldo, con signo — columna generada.
     *
     * Es el mecanismo del ADR-0006 para que un derivado no pueda
     * desincronizarse: el signo no se guarda, se deduce del tipo, y no hay forma
     * de escribir una fila donde los dos se contradigan.
     *
     * Y `anulado` entra en la expresión a propósito: anular pone el efecto en
     * cero, así que el movimiento sale del saldo por aritmética. Nada que
     * revertir, nada que recordar, nada que pueda quedar a medias.
     */
    efecto: numeric('efecto', { precision: 12, scale: 2 }).generatedAlwaysAs(
      sql`CASE
        WHEN anulado THEN 0
        WHEN tipo IN ('egreso', 'traslado_salida', 'faltante_de_conteo') THEN -monto
        ELSE monto
      END`,
    ),

    /**
     * Cuándo OCURRIÓ, que no es cuándo se registró — convención de hechos.
     *
     * Un recibo se paga el martes y se carga el viernes. El reporte del mes y el
     * conteo de caja se leen por esta fecha; `created_at` dice cuándo entró al sistema y
     * sirve para auditar, no para contar.
     */
    ocurridoEl: date('ocurrido_el').notNull(),

    /** Qué fue, en palabras. Es lo que se lee en la lista. */
    concepto: text('concepto').notNull(),

    /* ── Contexto del egreso. Los CHECK impiden que aparezca en otro tipo ── */
    tipoDeEgreso: tipoDeEgresoEnum('tipo_de_egreso'),
    /** A quién se le pagó, cuando es un proveedor ya registrado. Opcional. */
    proveedorId: uuid('proveedor_id').references(() => proveedores.id, { onDelete: 'restrict' }),
    /** A quién se le pagó cuando no es un proveedor del sistema. */
    beneficiario: text('beneficiario'),
    /**
     * El número de la factura, no un archivo.
     *
     * El sistema no guarda archivos todavía, y construir almacenamiento es otro
     * módulo. El número es lo que de verdad sirve para cotejar contra el papel y
     * para que no se pague dos veces el mismo recibo.
     */
    numeroDeFactura: text('numero_de_factura'),
    /** Nace en `NULL`. Ver `clasificacion_de_egreso`. */
    clasificacion: clasificacionDeEgresoEnum('clasificacion'),

    /* ── Contexto del ingreso ── */
    tipoDeIngreso: tipoDeIngresoEnum('tipo_de_ingreso'),

    /**
     * El pago de una compra a proveedor — RN-GAS-11.
     *
     * ── Por qué NO es un `tipo_de_egreso` más ──────────────────────────────
     *
     * Un pago a proveedor no es una categoría de gasto: QUÉ se compró ya está
     * escrito en las líneas de la compra, con su cantidad y su costo unitario.
     * Un tipo `pago_a_proveedor` sería una segunda clasificación del mismo
     * hecho, y las dos podrían decir cosas distintas.
     *
     * Por eso un egreso lleva `tipo_de_egreso` **o** `compra_relacionada`,
     * exactamente uno. Y como el desplegable de gastos solo ofrece tipos, no
     * hay forma de registrar el pago de una compra «suelto»: RN-GAS-07 sigue
     * valiendo, y ahora con más fuerza — la única puerta es la compra misma.
     */
    compraRelacionada: uuid('compra_relacionada').references(() => compras.id, {
      onDelete: 'restrict',
    }),

    /* ── Contexto del recaudo: la plata que ENTRA por vender ── */
    /**
     * La venta que se cobró en el acto, en efectivo o por transferencia.
     *
     * La cuenta NO se guarda en `ventas`: vive acá, y la venta llega a ella por
     * esta columna. El mismo dato en dos lugares abriría la puerta a que las
     * dos copias digan cosas distintas, y entonces habría que decidir cuál gana
     * — justo el problema que no se quiere tener con plata.
     *
     * Una venta a crédito no escribe nada: esa plata todavía no entró. Entra el
     * día que se cobra, y ese movimiento cuelga de `cobroRelacionado`.
     */
    ventaRelacionada: uuid('venta_relacionada').references(() => ventas.id, {
      onDelete: 'restrict',
    }),
    /**
     * El abono de un cliente a su deuda.
     *
     * Cuelga del cobro y no de una venta porque un cobro va contra el SALDO del
     * cliente, no contra un comprobante: así funciona el mostrador, donde
     * alguien abona lo que puede sin decir a cuál compra (RN-VEN-07).
     */
    cobroRelacionado: uuid('cobro_relacionado').references(() => cobros.id, {
      onDelete: 'restrict',
    }),

    /* ── Contexto del reembolso: la plata que SALE por una devolución ── */
    /**
     * La devolución que hizo volver esta plata al cliente — RN-GAS-22.
     *
     * Cuelga de la DEVOLUCIÓN y no de la venta, aunque la venta sea el hecho
     * que uno nombraría primero. Dos razones, y las dos son de integridad:
     *
     * - `movimientos_dinero_un_recaudo_por_venta` es un índice único
     *   parcial sobre `venta_relacionada`. Un egreso que llevara esa columna
     *   chocaría contra el recaudo de la misma venta, y el reembolso no podría
     *   escribirse nunca.
     * - De una venta puede volver producto más de una vez, y cada devolución es
     *   su propio hecho con su propia plata. Colgado de la venta no habría
     *   forma de decir cuál reembolso corresponde a cuál devolución.
     *
     * La venta se alcanza igual: la devolución la referencia.
     */
    devolucionRelacionada: uuid('devolucion_relacionada').references(() => devoluciones.id, {
      onDelete: 'restrict',
    }),

    /* ── Contexto del traslado. Lo escribe el tramo 2 ── */
    /** Agrupa las dos patas del mismo traslado. Sin tabla: son dos filas. */
    trasladoId: uuid('traslado_id'),
    /** La cuenta del otro lado, para que la fila se lea sola. */
    cuentaContraparteId: uuid('cuenta_contraparte_id').references(
      (): AnyPgColumn => cuentasDeDinero.id,
      { onDelete: 'restrict' },
    ),

    /* ── No se edita: se anula con motivo ── */
    anulado: boolean('anulado').notNull().default(false),
    motivoAnulacion: text('motivo_anulacion'),

    registradoPor: uuid('registrado_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    /* Un movimiento de cero no es un movimiento. El signo lo da el tipo. */
    check('movimientos_dinero_monto_positivo', sql`${t.monto} > 0`),
    check('movimientos_dinero_concepto_no_vacio', sql`length(btrim(${t.concepto})) > 0`),

    /*
     * Cada tipo trae su contexto y solo el suyo. Un ingreso con `tipo_de_egreso`
     * se contaría como gasto en el reporte por tipo mientras suma al saldo: dos
     * lecturas contradictorias de la misma fila.
     */
    /*
     * Un egreso dice QUÉ fue: o una categoría de gasto, o la compra que paga.
     * Y como `compra_relacionada` obliga a `tipo = 'egreso'`, no hace falta un
     * CHECK aparte para eso.
     */
    check(
      'movimientos_dinero_egreso_con_su_tipo',
      sql`(${t.tipo} = 'egreso') = (${t.tipoDeEgreso} IS NOT NULL OR ${t.compraRelacionada} IS NOT NULL)`,
    ),
    /*
     * Nunca los dos. Un pago de compra con categoría propia abriría la puerta a
     * que el reporte «en qué se gastó» cuente la compra como un gasto más,
     * encima de lo que ya cuenta el extracto del contador.
     */
    check(
      'movimientos_dinero_pago_de_compra_sin_categoria',
      sql`NOT (${t.tipoDeEgreso} IS NOT NULL AND ${t.compraRelacionada} IS NOT NULL)`,
    ),
    check(
      'movimientos_dinero_ingreso_con_su_tipo',
      sql`(${t.tipo} = 'ingreso') = (${t.tipoDeIngreso} IS NOT NULL)`,
    ),
    /*
     * El recaudo es un INGRESO y nada más. Un egreso que apunte a una venta
     * sería plata saliendo por vender, que no significa nada.
     */
    check(
      'movimientos_dinero_recaudo_solo_en_ingresos',
      sql`${t.tipo} = 'ingreso' OR (${t.ventaRelacionada} IS NULL AND ${t.cobroRelacionado} IS NULL)`,
    ),
    /*
     * Nunca los dos. Un movimiento explica UNA cosa: o es el cobro inmediato de
     * una venta, o es el abono de un cliente a su deuda. Apuntando a las dos, el
     * informe de recaudo contaría la misma plata dos veces.
     */
    check(
      'movimientos_dinero_recaudo_de_una_sola_cosa',
      sql`NOT (${t.ventaRelacionada} IS NOT NULL AND ${t.cobroRelacionado} IS NOT NULL)`,
    ),
    /*
     * El reembolso es un EGRESO y nada más — RN-GAS-22. Simétrico al recaudo:
     * un ingreso que apuntara a una devolución sería plata entrando porque el
     * cliente devolvió algo, que no significa nada.
     */
    check(
      'movimientos_dinero_reembolso_solo_en_egresos',
      sql`${t.tipo} = 'egreso' OR ${t.devolucionRelacionada} IS NULL`,
    ),
    /*
     * Y lleva su tipo. Sin esto, un egreso podría apuntar a una devolución y
     * decir que es `transporte`, y «en qué se fue la plata» contaría como
     * consumo algo que fue la reversa de un ingreso.
     */
    check(
      'movimientos_dinero_reembolso_con_su_tipo',
      /*
       * El `::text` no es adorno: la migración agrega el valor al enum y crea
       * este CHECK en la misma transacción, y Postgres no deja usar un valor de
       * enum recién agregado ahí mismo. Comparado como texto, sí.
       */
      sql`(${t.devolucionRelacionada} IS NOT NULL) = (${t.tipoDeEgreso}::text = 'devolucion_a_cliente')`,
    ),
    /* Proveedor, factura y clasificación son del gasto y de nada más. */
    check(
      'movimientos_dinero_datos_de_egreso_solo_en_egresos',
      sql`${t.tipo} = 'egreso' OR (${t.proveedorId} IS NULL AND ${t.numeroDeFactura} IS NULL AND ${t.clasificacion} IS NULL AND ${t.beneficiario} IS NULL)`,
    ),

    /*
     * Las dos mitades del traslado viajan juntas: sin `traslado_id` las patas no
     * se pueden emparejar, y sin la contraparte la fila no dice de dónde vino.
     */
    check(
      'movimientos_dinero_traslado_con_sus_dos_datos',
      sql`(${t.tipo} IN ('traslado_salida', 'traslado_entrada')) = (${t.trasladoId} IS NOT NULL AND ${t.cuentaContraparteId} IS NOT NULL)`,
    ),
    /* Trasladar plata a la misma cuenta no la mueve: es una fila que miente. */
    check(
      'movimientos_dinero_traslado_a_otra_cuenta',
      sql`${t.cuentaContraparteId} IS NULL OR ${t.cuentaContraparteId} <> ${t.cuentaId}`,
    ),

    check(
      'movimientos_dinero_anulacion_con_motivo',
      sql`${t.anulado} = (${t.motivoAnulacion} IS NOT NULL)`,
    ),

    /* El saldo se calcula por cuenta: es la consulta más caliente del módulo. */
    index('movimientos_dinero_por_cuenta_idx').on(t.cuentaId),
    /* La lista y el reporte del mes se leen por la fecha del hecho. */
    index('movimientos_dinero_por_fecha_idx').on(t.ocurridoEl),
    /* Los gastos agrupados por tipo. */
    index('movimientos_dinero_por_tipo_egreso_idx')
      .on(t.tipoDeEgreso, t.ocurridoEl)
      .where(sql`${t.tipoDeEgreso} IS NOT NULL`),
    /*
     * Una compra se paga UNA sola vez — RN-GAS-11.
     *
     * Sin esto, reintentar el formulario sacaría la plata dos veces por la
     * misma factura, y el libro tendría dos salidas legítimas contra un único
     * documento. `WHERE NOT anulado` deja volver a registrarlo si el pago se
     * cargó en la cuenta equivocada: se anula y se rehace.
     */
    uniqueIndex('movimientos_dinero_una_compra_un_pago')
      .on(t.compraRelacionada)
      .where(sql`${t.compraRelacionada} IS NOT NULL AND NOT ${t.anulado}`),

    /*
     * Un recaudo vivo por venta y por cobro. Igual que el pago de una compra: el
     * caso que importa es el reintento del formulario, donde dos peticiones
     * corren en paralelo y un chequeo en el servicio llega tarde.
     *
     * `NOT anulado` a propósito: una corrección anula la venta vieja y escribe
     * una nueva, y la nueva tiene que poder registrar su recaudo.
     */
    uniqueIndex('movimientos_dinero_un_recaudo_por_venta')
      .on(t.ventaRelacionada)
      .where(sql`${t.ventaRelacionada} IS NOT NULL AND NOT ${t.anulado}`),
    uniqueIndex('movimientos_dinero_un_recaudo_por_cobro')
      .on(t.cobroRelacionado)
      .where(sql`${t.cobroRelacionado} IS NOT NULL AND NOT ${t.anulado}`),
    /* Y un reembolso vivo por devolución, por lo mismo — RN-GAS-22. */
    uniqueIndex('movimientos_dinero_un_reembolso_por_devolucion')
      .on(t.devolucionRelacionada)
      .where(sql`${t.devolucionRelacionada} IS NOT NULL AND NOT ${t.anulado}`),
    /* Para responder «de dónde salió la plata de hoy» sin recorrer el libro. */
    index('movimientos_dinero_recaudo_por_dia_idx')
      .on(t.ocurridoEl, t.cuentaId)
      .where(sql`${t.tipo} = 'ingreso' AND NOT ${t.anulado}`),

    /*
     * Un solo saldo inicial por cuenta.
     *
     * Cargarlo dos veces no es un duplicado inofensivo: es la plata del negocio
     * contada dos veces, y el consolidado queda inflado sin un solo movimiento
     * falso que lo delate — las dos filas son legítimas por separado.
     *
     * `WHERE NOT anulado` y no un índice seco: si el saldo inicial se cargó mal,
     * se anula y se vuelve a cargar. Lo que no se puede es tener dos vigentes.
     */
    uniqueIndex('movimientos_dinero_un_solo_saldo_inicial')
      .on(t.cuentaId)
      .where(sql`${t.tipo} = 'saldo_inicial' AND NOT ${t.anulado}`),
    /*
     * Una sola pata por cuenta en cada traslado. Sin esto, un reintento podría
     * escribir dos salidas del mismo traslado y la plata se iría dos veces.
     */
    uniqueIndex('movimientos_dinero_una_pata_por_cuenta')
      .on(t.trasladoId, t.cuentaId)
      .where(sql`${t.trasladoId} IS NOT NULL`),
    /*
     * La guardia de factura repetida — RN-GAS-20 (migración 0034). Misma
     * expresión que `facturaNormalizadaSql` en `gastos/libro.ts`.
     */
    index('movimientos_dinero_por_factura_idx')
      .on(sql`upper(regexp_replace(${t.numeroDeFactura}, '\\s', '', 'g'))`)
      .where(sql`${t.tipo} = 'egreso' AND ${t.anulado} = false AND ${t.numeroDeFactura} IS NOT NULL`),
  ],
)

export type CuentaDeDinero = typeof cuentasDeDinero.$inferSelect
export type MovimientoDeDinero = typeof movimientosDeDinero.$inferSelect

/**
 * En qué quedó un conteo de caja — M17, tramo 2 (D4).
 *
 * `cuadrado` nace y muere así. `pendiente` espera al `admin`, y pasa UNA vez a
 * `aprobado` (con su ajuste en el libro) o a `rechazado` (sin ajuste).
 */
export const estadoDeConteoDeCajaEnum = pgEnum('estado_de_conteo_de_caja', [
  'cuadrado',
  'pendiente',
  'aprobado',
  'rechazado',
])

/**
 * Un conteo de la plata física de una caja — M17, tramo 2 (RN-GAS-15 a 17).
 *
 * `saldo_del_libro` es una FOTO al registrar el conteo, no una referencia: el
 * libro sigue moviéndose, y la diferencia de ese día tiene que seguir
 * explicándose. El libro no se toca al contar; lo ajusta la aprobación, que
 * escribe un `sobrante_de_conteo` o `faltante_de_conteo` y lo deja en
 * `movimiento_id`.
 *
 * Un trigger deja cambiar solo las columnas de resolución, y solo desde
 * `pendiente`; el rol de la app no tiene DELETE (migración 0033).
 */
export const conteosDeCaja = pgTable(
  'conteos_de_caja',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cuentaId: uuid('cuenta_id')
      .notNull()
      .references(() => cuentasDeDinero.id, { onDelete: 'restrict' }),
    contado: numeric('contado', { precision: 12, scale: 2 }).notNull(),
    saldoDelLibro: numeric('saldo_del_libro', { precision: 12, scale: 2 }).notNull(),
    /** contado − libro. Positivo = sobrante, negativo = faltante. */
    diferencia: numeric('diferencia', { precision: 12, scale: 2 }).notNull(),
    estado: estadoDeConteoDeCajaEnum('estado').notNull(),
    /** Obligatorio si hay diferencia. */
    motivo: text('motivo'),
    contadoPor: uuid('contado_por').references(() => users.id, { onDelete: 'set null' }),
    ocurridoEl: date('ocurrido_el').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),

    /* ── La resolución: lo único que cambia, y una sola vez ── */
    resueltoPor: uuid('resuelto_por').references(() => users.id, { onDelete: 'set null' }),
    resueltoEl: tstz('resuelto_el'),
    notaDeResolucion: text('nota_de_resolucion'),
    movimientoId: uuid('movimiento_id')
      .unique()
      .references(() => movimientosDeDinero.id, { onDelete: 'restrict' }),
  },
  (t) => [
    check('conteos_de_caja_contado_no_negativo', sql`${t.contado} >= 0`),
    check('conteos_de_caja_diferencia_es_la_resta', sql`${t.diferencia} = ${t.contado} - ${t.saldoDelLibro}`),
    check('conteos_de_caja_cuadrado_sin_diferencia', sql`(${t.estado} = 'cuadrado') = (${t.diferencia} = 0)`),
    check(
      'conteos_de_caja_diferencia_con_motivo',
      sql`${t.diferencia} = 0 OR (${t.motivo} IS NOT NULL AND length(btrim(${t.motivo})) > 0)`,
    ),
    check(
      'conteos_de_caja_resolucion_con_fecha',
      sql`(${t.estado} IN ('aprobado', 'rechazado')) = (${t.resueltoEl} IS NOT NULL)`,
    ),
    check('conteos_de_caja_aprobado_con_ajuste', sql`(${t.estado} = 'aprobado') = (${t.movimientoId} IS NOT NULL)`),
    check(
      'conteos_de_caja_rechazo_con_nota',
      sql`${t.estado} <> 'rechazado' OR (${t.notaDeResolucion} IS NOT NULL AND length(btrim(${t.notaDeResolucion})) > 0)`,
    ),
    /* A lo sumo un conteo de caja esperando al admin por caja. */
    uniqueIndex('conteos_de_caja_un_pendiente_por_cuenta')
      .on(t.cuentaId)
      .where(sql`${t.estado} = 'pendiente'`),
    index('conteos_de_caja_por_cuenta_idx').on(t.cuentaId, t.createdAt),
  ],
)

export type ConteoDeCaja = typeof conteosDeCaja.$inferSelect

/** `bytea` — Drizzle no lo trae; postgres-js lo entrega como `Buffer`. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea'
  },
})

/**
 * El soporte de un movimiento del libro — M17, tramo 2 (S4, D5, RN-GAS-18).
 *
 * Uno por movimiento (`movimiento_id` único), en la base (`bytea`, L7).
 * Inmutable: un trigger frena el UPDATE y el rol de la app no tiene DELETE
 * (migración 0034). Si el movimiento se anula, el comprobante se queda.
 *
 * `contenido` NUNCA se selecciona en listados: pesa hasta 5 MB por fila.
 */
export const comprobantes = pgTable(
  'comprobantes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    movimientoId: uuid('movimiento_id')
      .notNull()
      .unique()
      .references(() => movimientosDeDinero.id, { onDelete: 'restrict' }),
    nombreDeArchivo: text('nombre_de_archivo').notNull(),
    tipoMime: text('tipo_mime').notNull(),
    tamano: integer('tamano').notNull(),
    /** Hex del SHA-256 del contenido: lo que va a la bitácora en vez de los bytes. */
    sha256: text('sha256').notNull(),
    contenido: bytea('contenido').notNull(),
    subidoPor: uuid('subido_por').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('comprobantes_nombre_no_vacio', sql`length(btrim(${t.nombreDeArchivo})) > 0`),
    check(
      'comprobantes_tipo_permitido',
      sql`${t.tipoMime} IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')`,
    ),
    check('comprobantes_tamano_es_el_contenido', sql`${t.tamano} = octet_length(${t.contenido})`),
    check('comprobantes_hasta_5_mb', sql`${t.tamano} > 0 AND ${t.tamano} <= 5242880`),
    check('comprobantes_sha256_hex', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
)

export type Comprobante = typeof comprobantes.$inferSelect
