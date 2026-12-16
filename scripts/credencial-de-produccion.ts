import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * De dónde sale la cadena de conexión de producción.
 *
 * ── Por qué esto merece su propio archivo ───────────────────────────────────
 *
 * El 15-dic-2026 se mergeó la migración 0036 y nunca llegó a la base. El
 * comando imprimió `✓ migraciones aplicadas` contra el host correcto de
 * Supabase, y la base se quedó en la 0035 igual. Tres silencios encadenados:
 *
 *   1. `api/.env.produccion.local` existía desde septiembre con un marcador de
 *      posición adentro: nunca se llenó.
 *   2. La cadena real vivía en un `export` dentro de UNA terminal. Un valor
 *      exportado le gana al `--env-file`, y no lo dice.
 *   3. El árbol con el archivo de la migración y el árbol con la credencial
 *      eran distintos, y `--env-file-if-exists` no avisa cuando no encuentra
 *      el archivo: sigue como si nada.
 *
 * Así, el comando se corrió donde estaba la credencial en vez de donde estaba
 * la migración, y el tilde verde no significó nada: no había nada pendiente en
 * ESE árbol.
 *
 * La credencial pasa a vivir en UN solo lugar, fuera de todos los árboles de
 * git —`~/.config/aquazaku/produccion.env`—, y este módulo la resuelve sin
 * depender del directorio desde el que se corrió el comando. Fuera de los
 * árboles por dos razones: no se puede commitear por accidente, y un worktree
 * nuevo la tiene desde el primer día.
 */

/** La única clave que se lee del archivo. */
export const CLAVE = 'DATABASE_MIGRATION_URL'

export function rutaDeLaCredencial(casa: string = homedir()): string {
  return join(casa, '.config', 'aquazaku', 'produccion.env')
}

export interface CredencialDeProduccion {
  url: string
  origen: 'entorno' | 'archivo'
  /** Qué fuente se dejó de lado teniendo algo distinto adentro. */
  ignorado?: 'archivo'
}

export type Resolucion =
  | { ok: true; credencial: CredencialDeProduccion }
  | { ok: false; motivo: string }

export function resolverCredencialDeProduccion(opciones: {
  entorno: string | undefined
  ruta: string
  leerArchivo: (ruta: string) => string
}): Resolucion {
  const { entorno, ruta, leerArchivo } = opciones
  const delArchivo = leerDelArchivo(ruta, leerArchivo)

  /*
   * El entorno gana, igual que antes: es como se comporta cualquier herramienta
   * y cambiar eso sorprendería más de lo que ayuda. Lo que se agrega es el
   * aviso. Que gane está bien; que gane en silencio teniendo un archivo que
   * dice otra cosa es exactamente lo que costó la tarde del 15-dic.
   *
   * El valor del entorno NO se valida acá a propósito: `migrate.ts` ya lo hace
   * y su mensaje imprime lo que recibió, que es lo que delató el marcador de
   * posición. Duplicar la validación acá se comería ese mensaje.
   */
  if (entorno) {
    const ignorado = delArchivo && delArchivo !== entorno ? ('archivo' as const) : undefined
    return {
      ok: true,
      credencial: { url: entorno, origen: 'entorno', ...(ignorado ? { ignorado } : {}) },
    }
  }

  if (delArchivo) {
    return { ok: true, credencial: { url: delArchivo, origen: 'archivo' } }
  }

  /*
   * El motivo nombra la ruta exacta y la línea que va adentro, porque es lo
   * único que separa «no sé dónde está» de media hora de excavación. Y no
   * repite el valor que encontró: a diferencia del marcador de posición, acá
   * podría ser una cadena real, y esto termina en la consola y en capturas.
   */
  return {
    ok: false,
    motivo:
      `✗ No encontré la credencial de producción.\n` +
      `  Tiene que estar en:  ${ruta}\n` +
      `  Con esta única línea dentro:\n\n` +
      `    ${CLAVE}=postgresql://usuario:contraseña@host:5432/postgres\n\n` +
      `  Se saca del panel de Supabase (Connect → Session pooler, rol dueño).\n` +
      `  También sirve exportar ${CLAVE} en la terminal, pero eso se pierde al\n` +
      `  abrir una nueva — que es justamente lo que falló el 15-dic-2026.`,
  }
}

/**
 * Devuelve la cadena del archivo, o `undefined` si no hay nada utilizable:
 * archivo ausente, clave ausente, valor vacío, o algo que no parsea como URL.
 * Las cuatro se tratan igual porque para quien corre el comando significan lo
 * mismo: todavía falta pegarla. El marcador `PEGÁ-TU-CADENA-AQUÍ` que estuvo
 * nueve meses en el archivo viejo cae en la última: no es una URL. No hace
 * falta una constante para él, y comprobarlo aparte solo tapaba esta guarda.
 */
function leerDelArchivo(
  ruta: string,
  leerArchivo: (ruta: string) => string,
): string | undefined {
  let contenido: string
  try {
    contenido = leerArchivo(ruta)
  } catch {
    return undefined
  }

  for (const linea of contenido.split('\n')) {
    const limpia = linea.trim()
    if (!limpia || limpia.startsWith('#')) continue

    const separador = limpia.indexOf('=')
    if (separador === -1) continue
    if (limpia.slice(0, separador).trim() !== CLAVE) continue

    /*
     * Se parte en el PRIMER `=` y se toma todo el resto. Una cadena de conexión
     * lleva `=` adentro en la query (`?sslmode=require`), así que quedarse con
     * el segundo pedazo de un `split('=')` la trunca justo ahí.
     */
    const valor = limpia.slice(separador + 1).trim().replace(/^["']|["']$/g, '')
    if (!valor) return undefined

    try {
      new URL(valor)
    } catch {
      return undefined
    }

    return valor
  }

  return undefined
}
