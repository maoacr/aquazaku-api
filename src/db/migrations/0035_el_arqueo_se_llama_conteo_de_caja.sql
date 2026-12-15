-- ── El arqueo se llama conteo de caja ──────────────────────────────────────
--
-- «Arqueo» es el término correcto: la DIAN y la Contaduría General de la Nación
-- lo usan en sus propios procedimientos. El problema no es que esté mal, es
-- QUIÉN lo lee: el botón lo aprieta el `pos` todos los días, no el contador.
--
-- En el comercio colombiano se dice «cuadrar la caja». No se eligió esa palabra
-- porque el sistema ya usa `cuadra` con otro significado —la ley de
-- conservación de botellones, en `GET /botellones`—, y dos «cuadrar» distintos
-- en el mismo dominio se confunden entre ellos. «Contar la caja» no necesita
-- que nadie lo explique y no choca con nada.
--
-- ── Por qué se renombra y no se deja como alias ────────────────────────────
--
-- Un nombre en la base y otro en la pantalla obliga a cada persona que lea el
-- código a saber que son lo mismo, y a cada consulta de auditoría a traducir.
-- El costo de evitarlo es esta migración, y hoy es el momento más barato:
-- `arqueos` tiene CERO filas en producción, y ningún movimiento del libro es
-- todavía de tipo sobrante o faltante.
--
-- ── Renombrar, no recrear ──────────────────────────────────────────────────
--
-- `ALTER ... RENAME` conserva el OID del objeto, así que las vistas, los
-- defaults, la columna generada `efecto` y el trigger siguen apuntando a lo
-- mismo sin tocarlos. Soltar y recrear habría exigido reconstruir la columna
-- generada y las claves foráneas, que es más trabajo y más superficie de error
-- para un cambio que no cambia ni un dato.

ALTER TYPE "estado_de_arqueo" RENAME TO "estado_de_conteo_de_caja";--> statement-breakpoint

-- Los dos tipos de movimiento que escribe la aprobación. El `efecto` de
-- `movimientos_de_dinero` es una columna generada que nombra a `faltante_*`
-- para elegir el signo: el rename del valor la actualiza sola, porque la
-- expresión guarda la referencia al valor del enum y no su texto.
ALTER TYPE "tipo_movimiento_dinero" RENAME VALUE 'sobrante_de_arqueo' TO 'sobrante_de_conteo';--> statement-breakpoint
ALTER TYPE "tipo_movimiento_dinero" RENAME VALUE 'faltante_de_arqueo' TO 'faltante_de_conteo';--> statement-breakpoint

ALTER TABLE "arqueos" RENAME TO "conteos_de_caja";--> statement-breakpoint

ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_contado_no_negativo" TO "conteos_de_caja_contado_no_negativo";--> statement-breakpoint
ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_diferencia_es_la_resta" TO "conteos_de_caja_diferencia_es_la_resta";--> statement-breakpoint
ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_cuadrado_sin_diferencia" TO "conteos_de_caja_cuadrado_sin_diferencia";--> statement-breakpoint
ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_diferencia_con_motivo" TO "conteos_de_caja_diferencia_con_motivo";--> statement-breakpoint
ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_resolucion_con_fecha" TO "conteos_de_caja_resolucion_con_fecha";--> statement-breakpoint
ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_aprobado_con_ajuste" TO "conteos_de_caja_aprobado_con_ajuste";--> statement-breakpoint
ALTER TABLE "conteos_de_caja" RENAME CONSTRAINT "arqueos_rechazo_con_nota" TO "conteos_de_caja_rechazo_con_nota";--> statement-breakpoint

ALTER INDEX "arqueos_un_pendiente_por_cuenta" RENAME TO "conteos_de_caja_un_pendiente_por_cuenta";--> statement-breakpoint
ALTER INDEX "arqueos_por_cuenta_idx" RENAME TO "conteos_de_caja_por_cuenta_idx";--> statement-breakpoint

-- El trigger y su función. El cuerpo se vuelve a escribir entero porque los
-- mensajes de error dicen «arqueo» y son lo que el operario lee cuando algo se
-- rechaza: dejarlos sería mantener la palabra justo donde más se nota.
ALTER TRIGGER "arqueos_solo_resolucion" ON "conteos_de_caja" RENAME TO "conteos_de_caja_solo_resolucion";--> statement-breakpoint

DROP TRIGGER "conteos_de_caja_solo_resolucion" ON "conteos_de_caja";--> statement-breakpoint
DROP FUNCTION solo_resolucion_en_arqueos();--> statement-breakpoint

CREATE OR REPLACE FUNCTION solo_resolucion_en_conteos_de_caja() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.estado <> 'pendiente' THEN
    RAISE EXCEPTION 'un conteo de caja resuelto no se modifica';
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
    RAISE EXCEPTION 'un conteo de caja no se edita: solo se aprueba o se rechaza';
  END IF;

  IF NEW.estado NOT IN ('aprobado', 'rechazado') THEN
    RAISE EXCEPTION 'un conteo de caja pendiente solo pasa a aprobado o rechazado';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE TRIGGER conteos_de_caja_solo_resolucion
  BEFORE UPDATE ON "conteos_de_caja"
  FOR EACH ROW EXECUTE FUNCTION solo_resolucion_en_conteos_de_caja();--> statement-breakpoint

-- El `REVOKE DELETE` viaja con la tabla en el rename, pero se repite para que
-- una lectura de esta migración sola no deje dudas sobre si sigue vigente.
REVOKE DELETE ON "conteos_de_caja" FROM aquazaku_app;
