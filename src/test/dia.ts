import { hoyEnLaPlanta } from '@/lib/dia'

/**
 * Días de la planta relativos a hoy, para los tests que dependen del calendario.
 *
 * ── Por qué existe ──────────────────────────────────────────────────────────
 *
 * Varios tests de ventas fijaban sus fechas a mano —`const HOY = '2026-08-26'`,
 * ventas con `ocurrioEn: '2026-08-20'`— y pasaban. Tres meses después la misma
 * suite, sobre el mismo código, daba once fallos: `exigirFechaRegistrable` mide
 * el tope de 90 días contra el reloj REAL, no contra el `hoy` que el resto del
 * módulo recibe inyectado, y `asignarFifo` filtra `fechaVencimiento >= hoy`. Una
 * fecha escrita a mano envejece; la regla no cambió.
 *
 * Eso es lo peor que puede pasarle a una suite: rojo sin que nadie haya tocado
 * el código. Cuesta media hora buscar un bug que no existe, y lo que enseña es a
 * desconfiar del rojo — justo lo contrario de para qué están los tests.
 *
 * ── Por qué no `vi.setSystemTime` ───────────────────────────────────────────
 *
 * Porque los relojes falsos congelan también los timers del driver de Postgres:
 * la consulta se cuelga hasta el timeout y el test muere sin llegar a la base.
 * Está medido, y el comentario de `el día 90 exacto entra` ya lo decía. Por eso
 * la fecha se calcula desde el reloj real y se expresa como desplazamiento.
 *
 * ── Por qué el mediodía ─────────────────────────────────────────────────────
 *
 * Restar días sobre el mediodía de la planta y no sobre medianoche deja doce
 * horas de margen a cada lado: ni el horario de verano ajeno ni el offset de la
 * máquina pueden correr el resultado al día vecino.
 */
function desplazar(dias: number): string {
  const mediodia = new Date(`${hoyEnLaPlanta()}T12:00:00-05:00`)
  mediodia.setDate(mediodia.getDate() + dias)

  return mediodia.toISOString().slice(0, 10)
}

/** El día de la planta de hace `dias` días. `haceDias(0)` es hoy. */
export function haceDias(dias: number): string {
  return desplazar(-dias)
}

/** El día de la planta dentro de `dias` días. */
export function enDias(dias: number): string {
  return desplazar(dias)
}
