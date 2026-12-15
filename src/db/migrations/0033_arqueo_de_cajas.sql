-- Arqueo de cajas — M17, tramo 2 (RN-GAS-15 a RN-GAS-17).
--
-- ── Lo que trae ─────────────────────────────────────────────────────────────
--
-- Una tabla: cada vez que alguien cuenta la plata física de una caja. Guarda lo
-- contado, el saldo del libro EN ESE MOMENTO —una foto, no una referencia: el
-- libro sigue moviéndose y la diferencia de ese día tiene que seguir
-- explicándose— y la diferencia entre los dos.
--
-- ── El libro no se toca al contar ───────────────────────────────────────────
--
-- Una diferencia, sobrante o faltante, queda `pendiente` hasta que el `admin`
-- la aprueba. Recién ahí se escribe en el libro un `sobrante_de_arqueo` o un
-- `faltante_de_arqueo` —los tipos que la 0030 declaró para esto— y el arqueo
-- apunta a ese movimiento en `movimiento_id`. Rechazar no escribe nada.
--
-- No hay tipo de movimiento nuevo ni columna nueva en el libro: el ajuste se
-- reconoce por su tipo, y el arqueo que lo originó por `movimiento_id`.

CREATE TYPE "estado_de_arqueo" AS ENUM ('cuadrado', 'pendiente', 'aprobado', 'rechazado');--> statement-breakpoint

CREATE TABLE "arqueos" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,

  -- Solo cajas. Que no sea un banco lo valida el servicio: un CHECK no puede
  -- mirar otra tabla, y el extracto del banco no se «cuenta».
  "cuenta_id" uuid NOT NULL REFERENCES "cuentas_de_dinero"("id") ON DELETE restrict,

  "contado" numeric(12, 2) NOT NULL,
  -- La foto del libro al registrar el conteo.
  "saldo_del_libro" numeric(12, 2) NOT NULL,
  -- contado − libro. Positivo = sobrante, negativo = faltante.
  "diferencia" numeric(12, 2) NOT NULL,

  "estado" "estado_de_arqueo" NOT NULL,
  -- Obligatorio si hay diferencia: es lo único que explica el descuadre cuando
  -- el admin lo revise.
  "motivo" text,

  "contado_por" uuid REFERENCES "users"("id") ON DELETE set null,
  -- Cuándo se contó, que no es cuándo se registró — RN-GAS-08. El ajuste en el
  -- libro lleva esta fecha.
  "ocurrido_el" date NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,

  -- ── La resolución: lo único que cambia, y una sola vez ──
  "resuelto_por" uuid REFERENCES "users"("id") ON DELETE set null,
  "resuelto_el" timestamp with time zone,
  "nota_de_resolucion" text,
  -- El ajuste que escribió la aprobación. Único: un movimiento ajusta un solo arqueo.
  "movimiento_id" uuid UNIQUE REFERENCES "movimientos_de_dinero"("id") ON DELETE restrict,

  -- Una caja no tiene plata negativa: lo contado es cero o más.
  CONSTRAINT "arqueos_contado_no_negativo" CHECK ("contado" >= 0),
  -- La diferencia no se guarda «a mano»: es la resta, y no puede contradecirla.
  CONSTRAINT "arqueos_diferencia_es_la_resta" CHECK ("diferencia" = "contado" - "saldo_del_libro"),
  -- Cuadrado es exactamente diferencia cero; lo demás nunca nace cuadrado.
  CONSTRAINT "arqueos_cuadrado_sin_diferencia" CHECK (("estado" = 'cuadrado') = ("diferencia" = 0)),
  CONSTRAINT "arqueos_diferencia_con_motivo" CHECK (
    "diferencia" = 0 OR ("motivo" IS NOT NULL AND length(btrim("motivo")) > 0)
  ),
  -- Resuelto ⇔ tiene fecha de resolución.
  CONSTRAINT "arqueos_resolucion_con_fecha" CHECK (
    ("estado" IN ('aprobado', 'rechazado')) = ("resuelto_el" IS NOT NULL)
  ),
  -- Aprobado ⇔ tiene su ajuste en el libro.
  CONSTRAINT "arqueos_aprobado_con_ajuste" CHECK (("estado" = 'aprobado') = ("movimiento_id" IS NOT NULL)),
  -- Rechazar sin decir por qué deja una diferencia sin explicar en ninguna parte.
  CONSTRAINT "arqueos_rechazo_con_nota" CHECK (
    "estado" <> 'rechazado' OR ("nota_de_resolucion" IS NOT NULL AND length(btrim("nota_de_resolucion")) > 0)
  )
);--> statement-breakpoint

-- A lo sumo un arqueo esperando al admin por caja. Dos pendientes serían dos
-- explicaciones distintas de la misma plata, y aprobar los dos ajustaría el
-- libro dos veces por un solo descuadre.
CREATE UNIQUE INDEX "arqueos_un_pendiente_por_cuenta" ON "arqueos" ("cuenta_id")
  WHERE "estado" = 'pendiente';--> statement-breakpoint

CREATE INDEX "arqueos_por_cuenta_idx" ON "arqueos" ("cuenta_id", "created_at");--> statement-breakpoint

-- ── Un arqueo no se edita: solo se resuelve, y una sola vez ─────────────────
--
-- El mismo criterio que `solo_anulacion_en_movimientos_de_dinero`. Lo contado y
-- la foto del libro son el hecho; cambiarlos después reescribiría por qué se
-- ajustó la caja. Se permite UNA transición: de `pendiente` a `aprobado` o
-- `rechazado`, llenando las columnas de resolución.
CREATE OR REPLACE FUNCTION solo_resolucion_en_arqueos() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.estado <> 'pendiente' THEN
    RAISE EXCEPTION 'un arqueo resuelto no se modifica';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.cuenta_id IS DISTINCT FROM OLD.cuenta_id
     OR NEW.contado IS DISTINCT FROM OLD.contado
     OR NEW.saldo_del_libro IS DISTINCT FROM OLD.saldo_del_libro
     OR NEW.diferencia IS DISTINCT FROM OLD.diferencia
     OR NEW.motivo IS DISTINCT FROM OLD.motivo
     OR NEW.contado_por IS DISTINCT FROM OLD.contado_por
     OR NEW.ocurrido_el IS DISTINCT FROM OLD.ocurrido_el
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'un arqueo no se edita: solo se aprueba o se rechaza';
  END IF;

  IF NEW.estado NOT IN ('aprobado', 'rechazado') THEN
    RAISE EXCEPTION 'un arqueo pendiente solo pasa a aprobado o rechazado';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE TRIGGER arqueos_solo_resolucion
  BEFORE UPDATE ON "arqueos"
  FOR EACH ROW EXECUTE FUNCTION solo_resolucion_en_arqueos();--> statement-breakpoint

-- Borrar un arqueo borraría la explicación de un ajuste que sigue en el libro.
REVOKE DELETE ON "arqueos" FROM aquazaku_app;
