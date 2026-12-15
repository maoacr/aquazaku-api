import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * El opt-out de auditoría se declara acá o no se declara.
 *
 * `requirePermission(r, a, { auditaLaRuta: true })` APAGA la fila `ok` del
 * middleware (`authz/middleware.ts`). El flag es una promesa: «yo, la ruta,
 * escribo esa fila con más detalle del que hay en el middleware».
 *
 * Cuando la promesa no se cumple, la acción sensible se ejecuta y no deja
 * rastro. Y nadie se entera, porque una bitácora a la que le falta una acción
 * se ve exactamente igual que una bitácora donde esa acción no pasó.
 *
 * Así se perdieron veinte acciones —`ventas:crear` entre ellas—: el único
 * `emit` de esos módulos vive dentro del manejador de errores y escribe
 * `denied`. La venta exitosa no aparecía; la venta RECHAZADA sí. La bitácora
 * mostraba exactamente lo contrario de lo que había pasado.
 *
 * Por eso el opt-out pasa a ser una lista cerrada. Agregar el flag a una ruta
 * nueva rompe este test, y para arreglarlo hay que venir acá y escribir dónde
 * se paga la promesa. Olvidarse deja de ser silencioso, que era el problema.
 */

const MODULOS = join(import.meta.dirname, '../..')

/**
 * Acciones que se auditan solas, y dónde.
 *
 * La clave es `módulo → acción` y no la acción sola: `configuracion:editar` lo
 * usan dos módulos, y solo uno de los dos cumple.
 */
const SE_AUDITAN_SOLAS: Record<string, string> = {
  'alertas → configuracion:editar':
    'alertas/routes.ts — emite con los umbrales viejos y nuevos',
  /*
   * El permiso es `clientes:editar` y la fila que escribe dice
   * `clientes:desactivar`, que es más preciso: desactivar es escribir una
   * columna, pero arrastra la devolución de bases y botellones.
   *
   * Los conteos son lo que la hace auditable tres meses después — «se desactivó
   * a la señora Gómez y volvieron 2 bases y 8 botellones» se lee de la fila, sin
   * cruzar `movimientos_base` con `movimientos_botellon`.
   */
  /*
   * DOS rutas comparten este permiso y las dos emiten su propia fila, con
   * nombres de acción distintos porque son hechos distintos:
   * `clientes:desactivar` (el cliente entero) y
   * `clientes:dar_de_baja_direccion` (una de sus puertas).
   *
   * La clave de esta lista es `módulo → acción` del PERMISO, así que agregar la
   * segunda ruta no movió el set y este test no se habría enterado. Queda
   * escrito acá para que la próxima lectura no dé por cubierto lo que no mire.
   */
  'clientes → clientes:editar':
    'clientes/routes.ts — emite `clientes:desactivar` con el motivo y los conteos devueltos, y `clientes:dar_de_baja_direccion` (en clientes/direcciones.ts) con la etiqueta, el motivo y las bases que volvieron al parque',
  /*
   * Comprar y ajustar comparten el permiso, así que comparten el nombre de la
   * acción. Las separa `operacion` en el payload: una compra suma parque, un
   * ajuste corrige un conteo. Sin eso, «entraron 50» se lee igual que
   * «faltaban 50».
   */
  /*
   * Tres rutas comparten `bases:registrar`: el alta de una base concreta, la
   * compra de un lote y la CONSULTA del próximo código. Las dos primeras
   * emiten, separadas por `operacion`. La tercera se exime a propósito: es una
   * lectura pura, y sin la exención cada apertura del formulario de alta
   * dejaba una fila indistinguible de un alta de verdad.
   */
  'retornables → bases:registrar':
    'retornables/routes.ts — emite el alta y la compra, separadas por `operacion`; la consulta del próximo código se exime por ser lectura',
  'retornables → bases:prestar':
    'retornables/bases.ts — emite con la base y la DIRECCIÓN a la que fue, en la transacción del préstamo',
  'retornables → bases:retirar':
    'retornables/bases.ts — emite con la base que volvió, en la transacción del retorno',
  /* Dañar y descartar comparten permiso; una base dañada sigue existiendo. */
  'retornables → bases:descartar':
    'retornables/bases.ts y retornables/dano.ts — emiten el descarte y el daño separados por `operacion`, cada uno en su transacción',
  'retornables → botellones:registrar':
    'retornables/routes.ts — emite la compra y el ajuste, separados por `operacion`',
  'retornables → botellones:entregar':
    'retornables/routes.ts — emite con el cliente, la cantidad y los dos saldos',
  'retornables → botellones:recibir_retorno':
    'retornables/routes.ts — emite con el cliente, la cantidad y los dos saldos',
  'retornables → botellones:descartar':
    'retornables/botellones.ts — emite con la cantidad, el motivo y lo que queda en bodega, en la transacción del descarte',
  'clientes → clientes:crear': 'clientes/routes.ts — emite con el nombre, el documento y el tipo',
  /*
   * Verificar y revertir comparten el permiso, así que comparten el nombre de
   * la acción. Las dos filas se distinguen por `revertida` en el payload: son
   * hechos opuestos y la bitácora tiene que poder decir cuál fue.
   */
  'clientes → clientes:verificar_documento':
    'clientes/routes.ts — emite con el método, y con `revertida` + motivo al revertir',
  'clientes → clientes:habilitar_credito':
    'clientes/routes.ts — emite con si quedó habilitado y con qué tope',
  'productos → productos:crear': 'productos/routes.ts — emite con código y nombre',
  'productos → productos:desactivar':
    'productos/routes.ts — emite `desactivar` y `reactivar` con el código',
  /* El PATCH general solo cambia el nombre: el antes y el después son lo único
   * que hay para contar. */
  /*
   * CINCO rutas bajo un permiso: alta, edición, entrada, ajuste y descarte. Las
   * separa `operacion`. Dar de alta un insumo es configuración y se cubre con
   * `ajustar` a propósito — un permiso que se usa tres veces al año no justifica
   * una fila más en la matriz.
   *
   * Las tres de movimiento también emiten cuando NO alcanza: `descontar`
   * devuelve `{ ok: false }` en vez de lanzar, así que ese intento no pasa por
   * el manejador de errores y sin una fila `denied` quedaría sin rastro.
   */
  'insumos → insumos:ajustar':
    'insumos/routes.ts — emite los cinco hechos separados por `operacion`, y una fila `denied` cuando el saldo no alcanza',
  'productos → productos:editar':
    'productos/routes.ts — emite con el código y el nombre de antes y de después',
  'productos → productos:editar_precios':
    'productos/service.ts — emite con los precios de antes y después',
  /*
   * Registrar la compra y marcarla pagada comparten `compras:crear` porque
   * comparten permiso. Las separa `operacion`: la primera abre una deuda, la
   * segunda la cierra. La TERCERA ruta del permiso —la consulta de lo vencido—
   * se exime a propósito: es una lectura pura, y sin la exención cada revisión
   * de lo que se le debe a los proveedores dejaba una fila que se lee como una
   * compra que nunca pasó.
   */
  /*
   * El agua es el único inventario que no se puede contar: no hay medidor ni
   * regleta (RN-PRD-11), así que el libro de los tanques es la única fuente y
   * un ajuste sin rastro vuelve el saldo una opinión.
   *
   * La reposición emite SIN litros a propósito — escribir el cero del
   * movimiento haría que la bitácora diga «entraron 0 litros», un número que
   * parece medido.
   */
  /*
   * La escritura más grande del sistema: mueve agua, botellones, insumos y
   * stock de producto terminado en una transacción. La fecha va en la fila
   * porque no es la del request — un cierre se puede registrar al día
   * siguiente — y es lo que lo hace reclamable.
   */
  'produccion → produccion:registrar_cierre':
    'produccion/cierre.ts — emite con la fecha del cierre, los dos litrajes, los conteos y cuántos lotes salieron, como quinto escrito de su transacción',
  'produccion → tanques:registrar_reposicion':
    'produccion/routes.ts — emite con el tanque y el tipo, sin litros: no hay con qué medirlos',
  'produccion → tanques:ajustar':
    'produccion/agua.ts — emite con el delta CON SIGNO, el motivo y el saldo que quedó, en la transacción del ajuste',
  'proveedores → compras:crear':
    'proveedores/compras.ts — emite el registro y el pago separados por `operacion`, cada uno en su transacción; la consulta de lo vencido se exime por ser lectura',
  /*
   * ── M17 · Gastos y tesorería ───────────────────────────────────────────────
   *
   * Desde el tramo 2, `gastos:crear` es solo el egreso, y el ingreso y el saldo
   * inicial comparten `gastos:registrar`, que es solo del `admin` (D1). Las dos
   * rutas de `registrar` emiten su propia fila y las separa `operacion`, igual
   * que `compras:crear` separa la compra de su pago.
   *
   * Y todas llevan `saldoResultante`, que es el dato por el que se va a leer
   * esta bitácora: sin él dice que la plata se movió pero no contra qué saldo,
   * y reconstruir un descuadre exige volver a sumar el libro entero hasta esa
   * fecha.
   */
  /* El comprobante comparte permiso con el egreso (D5): lo separa `operacion`. */
  'gastos → gastos:crear':
    'gastos/libro.ts — emite el egreso con la cuenta, el monto, el concepto, el saldo resultante y, si se confirmó una factura repetida, la marca; gastos/comprobantes.ts emite el comprobante con su nombre, tipo, tamaño y SHA-256',
  'gastos → gastos:registrar':
    'gastos/libro.ts — emite el ingreso y el saldo inicial con la cuenta, el monto y el saldo resultante, separados por `operacion`',
  /* Trasladar y anular el traslado comparten permiso: los separa `operacion`. */
  'gastos → gastos:trasladar':
    'gastos/traslados.ts — emite UNA fila por traslado o anulación, con las dos cuentas, el monto, la fecha y los dos saldos resultantes, en la transacción que escribe las dos patas',
  'gastos → gastos:anular':
    'gastos/libro.ts — emite con el motivo, el efecto que revirtió y el saldo resultante, en la transacción que anula',
  /* Aprobar y rechazar comparten permiso: los separa `operacion`. */
  'gastos → conteos_de_caja:crear':
    'gastos/conteos-de-caja.ts — emite con la cuenta, lo contado, la foto del libro, la diferencia y el estado en que nació',
  'gastos → conteos_de_caja:aprobar':
    'gastos/conteos-de-caja.ts — emite la aprobación con el ajuste que escribió y el saldo resultante, o el rechazo con su nota, en la transacción que cambia el estado',
  'gastos → cuentas:crear':
    'gastos/cuentas.ts — emite con el nombre, el banco, el número y el tipo de cuenta',
  /* Activar y desactivar son la misma ruta con distinto valor: el payload dice
   * en cuál quedó. El permiso de la ruta es `desactivar` —el sentido que
   * esconde la cuenta— y la acción de la fila sigue al sentido real. */
  'gastos → cuentas:desactivar':
    'gastos/cuentas.ts — emite `cuentas:desactivar` o `cuentas:editar` según el sentido, con el estado en que quedó',
  'proveedores → proveedores:crear':
    'proveedores/service.ts — emite con el nombre, el NIT y el contacto, en la transacción del alta',
  /* Activar y desactivar son la misma ruta con distinto valor (RN-PRO-01): el
   * payload dice en cuál quedó, porque desactivar cierra la puerta a comprarle
   * y reactivar la vuelve a abrir. */
  'proveedores → proveedores:editar':
    'proveedores/service.ts — emite con el estado en que quedó el proveedor, en la transacción del cambio',
  'stock → stock:ajustar': 'stock/service.ts — emite con el lote y el delta',
  'stock → stock:descartar': 'stock/service.ts — emite con el lote y el motivo',
  'users → usuarios:crear': 'users/routes.ts — emite con el id nuevo y los roles',
  'users → usuarios:editar': 'users/routes.ts — emite con los campos que cambiaron',
  /*
   * La fila del middleware se escribe en el `preHandler`, ANTES de que la venta
   * exista: sale sin `resourceId` y sin `payload`. Medido en producción: 225
   * filas de `ventas:crear`, las 225 con las dos columnas en NULL.
   *
   * Decían «alguien con permiso intentó vender» y no cuál venta, ni si llegó a
   * hacerse. La ruta escribe la suya con el id, el total, el cliente y el medio
   * de pago.
   */
  /*
   * La SEGUNDA fuente de `configuracion:editar` — y la que estuvo escondida
   * toda la revisión. `alertas` declara la misma acción y cumple, así que un
   * grep por acción daba estas dos rutas por hechas. La clave de esta lista es
   * `módulo → acción` justamente para que eso no vuelva a pasar.
   *
   * `operacion` lleva el objeto adentro (`descuento_crear`, no `crear`): en la
   * bitácora, las filas de esta acción vienen de dos módulos distintos.
   */
  'ventas → configuracion:editar':
    'ventas/routes.ts — emite el alta y la baja de un código de descuento, separadas por `operacion`',
  'ventas → ventas:crear':
    'ventas/routes.ts — emite con el id de la venta, el total, el cliente y el medio de pago',
  'ventas → ventas:corregir':
    'ventas/correccion.ts — emite con el antes y el después, en la transacción que escribe las dos ventas',
  /*
   * El flag ya existía cuando se escribió el emit rico y se perdió en el
   * refactor de la corrección de ventas. Durante ese tiempo cada anulación dejó
   * DOS filas `ok`, y contarlas devolvía el doble.
   */
  'ventas → ventas:anular':
    'ventas/anulacion.ts — emite con el motivo y los botellones y la base revertidos, en la transacción que revierte',
  /*
   * Un cobro es inmutable. La fila del middleware decía que alguien con permiso
   * registró uno, sin monto, sin medio y sin cliente — nada con qué cuadrar la
   * caja.
   */
  'ventas → cobros:registrar':
    'ventas/routes.ts — emite con el monto, el medio, el cliente y la deuda que queda',
}

const DECLARA_OPT_OUT =
  /requirePermission\(\s*'([a-z_]+)',\s*'([a-z_]+)'\s*,\s*\{\s*auditaLaRuta:\s*true\s*\}/g

function declaracionesDe(modulo: string): string[] {
  const encontradas: string[] = []

  const recorrer = (dir: string) => {
    for (const entrada of readdirSync(dir)) {
      if (entrada === '__tests__') continue
      const ruta = join(dir, entrada)

      if (statSync(ruta).isDirectory()) {
        recorrer(ruta)
        continue
      }

      if (!entrada.endsWith('.ts')) continue

      for (const [, resource, action] of readFileSync(ruta, 'utf8').matchAll(DECLARA_OPT_OUT)) {
        encontradas.push(`${modulo} → ${resource}:${action}`)
      }
    }
  }

  recorrer(join(MODULOS, modulo))

  return encontradas
}

describe('el opt-out de auditoría es una lista cerrada', () => {
  it('ninguna ruta se exime de la bitácora sin estar declarada', () => {
    const declaradas = readdirSync(MODULOS)
      .filter((m) => statSync(join(MODULOS, m)).isDirectory())
      .flatMap(declaracionesDe)

    expect([...new Set(declaradas)].sort()).toEqual(Object.keys(SE_AUDITAN_SOLAS).sort())
  })
})
