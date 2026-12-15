-- Comprobantes y factura repetida — M17, tramo 2 (RN-GAS-18 a RN-GAS-20).
--
-- ── Lo que trae ─────────────────────────────────────────────────────────────
--
-- Una tabla: el soporte de un movimiento del libro —la factura en PDF o la foto
-- del recibo— guardado EN la base (`bytea`, S4). Uno por movimiento, y una vez
-- adjunto no cambia ni se borra: si el movimiento se anula, el comprobante se
-- queda, porque explica qué fue lo que se anuló.
--
-- Y un índice para la guardia de factura repetida: el número se compara
-- normalizado —sin espacios, en mayúsculas— contra los egresos sin anular.
--
-- ── Por qué en la base y no en un disco ─────────────────────────────────────
--
-- Decidido en L7 (Postgres, bytea). El respaldo de la base ya lleva los
-- comprobantes, y no hay un segundo lugar que pueda quedar desincronizado con
-- el libro. El tope de 5 MB por archivo lo pone el servicio y lo repite el
-- CHECK de abajo, para que la tabla no crezca sin control aunque alguien
-- escriba sin pasar por la API.

CREATE TABLE "comprobantes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,

  -- Único: un comprobante por movimiento (A4). RESTRICT: el libro no se borra,
  -- y si algún día se borrara, el comprobante no puede quedar huérfano.
  "movimiento_id" uuid NOT NULL UNIQUE REFERENCES "movimientos_de_dinero"("id") ON DELETE restrict,

  "nombre_de_archivo" text NOT NULL,
  "tipo_mime" text NOT NULL,
  "tamano" integer NOT NULL,
  -- Hex del SHA-256 del contenido: lo que va a la bitácora en vez de los bytes.
  "sha256" text NOT NULL,
  "contenido" bytea NOT NULL,

  "subido_por" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,

  CONSTRAINT "comprobantes_nombre_no_vacio" CHECK (length(btrim("nombre_de_archivo")) > 0),
  CONSTRAINT "comprobantes_tipo_permitido" CHECK (
    "tipo_mime" IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
  ),
  -- 5 MB = 5 × 1024 × 1024 bytes. El tamaño declarado es el del contenido.
  CONSTRAINT "comprobantes_tamano_es_el_contenido" CHECK ("tamano" = octet_length("contenido")),
  CONSTRAINT "comprobantes_hasta_5_mb" CHECK ("tamano" > 0 AND "tamano" <= 5242880),
  CONSTRAINT "comprobantes_sha256_hex" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);--> statement-breakpoint

-- ── Un comprobante no se edita ──────────────────────────────────────────────
--
-- El mismo criterio que el libro: cambiar el archivo después reescribiría qué
-- respaldó el gasto. No hay ninguna columna que se pueda cambiar.
CREATE OR REPLACE FUNCTION comprobantes_inmutables() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'un comprobante no se modifica: queda como se adjuntó';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE TRIGGER comprobantes_sin_cambios
  BEFORE UPDATE ON "comprobantes"
  FOR EACH ROW EXECUTE FUNCTION comprobantes_inmutables();--> statement-breakpoint

-- Borrarlo dejaría un gasto sin su soporte. La 0001 concede DELETE por defecto;
-- el UPDATE lo frena el trigger, igual que en `movimientos_de_dinero`.
REVOKE DELETE ON "comprobantes" FROM aquazaku_app;--> statement-breakpoint

-- ── Factura repetida ────────────────────────────────────────────────────────
--
-- La guardia busca el mismo número normalizado entre los egresos sin anular.
-- La expresión es la misma que usa el servicio (`gastos/libro.ts`): si cambia
-- una, cambia la otra, o el índice deja de usarse.
CREATE INDEX "movimientos_dinero_por_factura_idx" ON "movimientos_de_dinero" (
  upper(regexp_replace("numero_de_factura", '\s', '', 'g'))
) WHERE "tipo" = 'egreso' AND "anulado" = false AND "numero_de_factura" IS NOT NULL;
