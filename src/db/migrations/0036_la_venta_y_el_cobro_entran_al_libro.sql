-- ── La plata que entra también pasa por el libro ───────────────────────────
--
-- Hasta hoy el libro de dinero solo lo escribía el módulo de gastos. La plata
-- que SALE pasaba por ahí; la que ENTRA, no. Una venta en efectivo dejaba el
-- billete en el cajón y el libro no se enteraba, así que contar la caja daba
-- un sobrante del tamaño de las ventas del día — todos los días.
--
-- Esto cierra ese hueco por las dos puertas por las que entra plata:
--
--   1. La venta que se cobra en el acto (efectivo o transferencia).
--   2. El cobro de una venta a crédito, que puede llegar días después.
--
-- Las dos escriben un `ingreso` de tipo `recaudo_de_ventas`, en la MISMA
-- transacción que la venta o el cobro. El mismo argumento que la compra con su
-- egreso (0031): separarlos dejaría que alguien registre la venta y se olvide
-- de la plata, y entonces la caja del sistema diría menos de lo que hay.
--
-- ── Por qué la cuenta NO se guarda en `ventas` ─────────────────────────────
--
-- Sería el mismo dato en dos lugares. La cuenta vive en el movimiento, y la
-- venta llega a ella por `venta_relacionada`. Duplicarla abriría la puerta a
-- que las dos copias digan cosas distintas, y entonces habría que decidir cuál
-- gana — exactamente el problema que no se quiere tener con plata.
--
-- ── Las ventas viejas no se tocan ──────────────────────────────────────────
--
-- Las 1.025 ventas que ya existen no tienen movimiento y no se les inventa
-- uno: no hay forma de saber a qué cuenta entró esa plata, y adivinarlo sería
-- escribir un hecho falso en el libro. El saldo arranca desde el saldo inicial
-- que se cargó a mano.

ALTER TABLE "movimientos_de_dinero"
  ADD COLUMN "venta_relacionada" uuid REFERENCES "ventas"("id") ON DELETE restrict;--> statement-breakpoint

ALTER TABLE "movimientos_de_dinero"
  ADD COLUMN "cobro_relacionado" uuid REFERENCES "cobros"("id") ON DELETE restrict;--> statement-breakpoint

-- El recaudo es un INGRESO y nada más. Un egreso que apunte a una venta sería
-- plata saliendo por una venta, que no significa nada.
ALTER TABLE "movimientos_de_dinero"
  ADD CONSTRAINT "movimientos_dinero_recaudo_solo_en_ingresos" CHECK (
    "tipo" = 'ingreso'
    OR ("venta_relacionada" IS NULL AND "cobro_relacionado" IS NULL)
  );--> statement-breakpoint

-- Nunca los dos. Un movimiento explica UNA cosa: o es el cobro inmediato de una
-- venta, o es el abono de un cliente a su deuda. Si apuntara a los dos, el
-- informe de recaudo contaría la misma plata dos veces.
ALTER TABLE "movimientos_de_dinero"
  ADD CONSTRAINT "movimientos_dinero_recaudo_de_una_sola_cosa" CHECK (
    NOT ("venta_relacionada" IS NOT NULL AND "cobro_relacionado" IS NOT NULL)
  );--> statement-breakpoint

-- Un recaudo vivo por venta y por cobro. Igual que el pago de una compra: el
-- caso que importa es el reintento del formulario, donde dos peticiones corren
-- en paralelo y un chequeo en el servicio llega tarde.
--
-- `NOT anulado` a propósito: una venta anulada y vuelta a registrar —lo que
-- hace una corrección— tiene que poder escribir su recaudo nuevo.
CREATE UNIQUE INDEX "movimientos_dinero_un_recaudo_por_venta"
  ON "movimientos_de_dinero" ("venta_relacionada")
  WHERE "venta_relacionada" IS NOT NULL AND NOT "anulado";--> statement-breakpoint

CREATE UNIQUE INDEX "movimientos_dinero_un_recaudo_por_cobro"
  ON "movimientos_de_dinero" ("cobro_relacionado")
  WHERE "cobro_relacionado" IS NOT NULL AND NOT "anulado";--> statement-breakpoint

-- Para responder «de dónde salió la plata de hoy» sin recorrer el libro entero.
CREATE INDEX "movimientos_dinero_recaudo_por_dia_idx"
  ON "movimientos_de_dinero" ("ocurrido_el", "cuenta_id")
  WHERE "tipo" = 'ingreso' AND NOT "anulado";
