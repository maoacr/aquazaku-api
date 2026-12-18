-- ── La devolución de una venta ya cobrada devuelve la plata ────────────────
--
-- Simétrico a 0036. Esa migración hizo que la venta cobrada en el acto escriba
-- su ingreso en el libro; faltaba el otro lado: cuando el cliente devuelve algo
-- que ya pagó, la plata tiene que salir.
--
-- Hasta hoy no salía. Una devolución movía el inventario, bajaba la deuda si la
-- venta había sido a crédito, y nada más. Si la venta había sido en efectivo,
-- el billete se quedaba en el cajón y el libro decía que seguía ahí — plata que
-- el sistema cuenta como propia y que en la realidad ya se entregó.
--
-- ── Por qué cuelga de la devolución y no de la venta ───────────────────────
--
-- `movimientos_dinero_un_recaudo_por_venta` (0036) es un índice único parcial
-- sobre `venta_relacionada`: un egreso que llevara esa columna chocaría contra
-- el recaudo de la misma venta y el reembolso no podría escribirse nunca.
--
-- Y de una venta puede volver producto más de una vez. Cada devolución es su
-- propio hecho con su propia plata; colgado de la venta no habría forma de
-- decir cuál reembolso corresponde a cuál devolución. La venta se alcanza
-- igual, porque la devolución la referencia.
--
-- ── Tipo propio y no `otro` ────────────────────────────────────────────────
--
-- `devolucion_a_cliente` es la única salida de caja que no es un gasto del
-- negocio sino la reversa de un ingreso. Mezclarla con los gastos haría que
-- «en qué se fue la plata este mes» cuente como consumo algo que nunca lo fue.
--
-- ── Las devoluciones que ya existen no reciben movimiento ──────────────────
--
-- Mismo criterio que las 1.025 ventas de 0036: de una devolución vieja no se
-- sabe de qué cuenta habría salido la plata, ni si llegó a salir. Inventarlo
-- sería escribir un hecho falso.

ALTER TYPE "tipo_de_egreso" ADD VALUE IF NOT EXISTS 'devolucion_a_cliente' BEFORE 'otro';--> statement-breakpoint

ALTER TABLE "movimientos_de_dinero"
  ADD COLUMN "devolucion_relacionada" uuid REFERENCES "devoluciones"("id") ON DELETE restrict;--> statement-breakpoint

-- El reembolso es un EGRESO y nada más. Un ingreso que apuntara a una
-- devolución sería plata entrando porque el cliente devolvió algo.
ALTER TABLE "movimientos_de_dinero"
  ADD CONSTRAINT "movimientos_dinero_reembolso_solo_en_egresos" CHECK (
    "tipo" = 'egreso' OR "devolucion_relacionada" IS NULL
  );--> statement-breakpoint

-- Y lleva su tipo. Sin esto un egreso podría apuntar a una devolución y
-- declararse `transporte`, y el reporte de gastos contaría como consumo la
-- reversa de un ingreso.
ALTER TABLE "movimientos_de_dinero"
  ADD CONSTRAINT "movimientos_dinero_reembolso_con_su_tipo" CHECK (
    ("devolucion_relacionada" IS NOT NULL) = ("tipo_de_egreso"::text = 'devolucion_a_cliente')
  );--> statement-breakpoint

-- Un reembolso vivo por devolución, igual que el recaudo: el caso que importa
-- es el reintento del formulario, donde dos peticiones corren en paralelo y un
-- chequeo en el servicio llega tarde.
CREATE UNIQUE INDEX "movimientos_dinero_un_reembolso_por_devolucion"
  ON "movimientos_de_dinero" ("devolucion_relacionada")
  WHERE "devolucion_relacionada" IS NOT NULL AND NOT "anulado";
