import { describe, expect, it } from 'vitest'
import { resolverCredencialDeProduccion } from '../credencial-de-produccion'

/**
 * De dónde sale la cadena de conexión de producción.
 *
 * ── Por qué existe este módulo ──────────────────────────────────────────────
 *
 * El 15-dic-2026 se desplegó la migración 0036 y nunca llegó a la base. El
 * comando imprimió `✓ migraciones aplicadas` contra el host correcto y aun así
 * la base se quedó en la 0035. La causa fueron tres silencios encadenados:
 *
 *   1. `api/.env.produccion.local` existía desde septiembre con un marcador de
 *      posición adentro, nunca se llenó;
 *   2. la cadena real vivía en un `export` dentro de UNA terminal, y un valor
 *      exportado le gana al `--env-file` sin decirlo;
 *   3. el árbol que tenía el archivo de la migración era otro que el que tenía
 *      la credencial, y `--env-file-if-exists` no avisa cuando no encuentra el
 *      archivo: simplemente sigue.
 *
 * La credencial pasa a vivir en UN solo lugar, fuera de todos los árboles de
 * git, y el comando la resuelve por su cuenta. Así `pnpm db:migrate:prod`
 * funciona igual desde `api/`, desde un worktree y desde cualquier terminal.
 */

const RUTA = '/casa/.config/aquazaku/produccion.env'
const DE_PRODUCCION = 'postgresql://postgres.abc:secreta@aws-0-us-east-1.pooler.supabase.com:5432/postgres'
const DE_OTRA_PARTE = 'postgresql://aquazaku:secreta@localhost:5432/aquazaku_dev'

const archivoCon = (contenido: string) => () => contenido
const sinArchivo = () => {
  throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
}

describe('cuando la credencial está en el archivo', () => {
  it('la usa y dice que salió de ahí', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: archivoCon(`DATABASE_MIGRATION_URL=${DE_PRODUCCION}\n`),
    })

    expect(resolucion).toEqual({
      ok: true,
      credencial: { url: DE_PRODUCCION, origen: 'archivo' },
    })
  })

  it('tolera comentarios, líneas en blanco y comillas', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: archivoCon(
        `# la de producción, rol dueño\n\nDATABASE_MIGRATION_URL="${DE_PRODUCCION}"\n`,
      ),
    })

    expect(resolucion).toEqual({
      ok: true,
      credencial: { url: DE_PRODUCCION, origen: 'archivo' },
    })
  })

  /*
   * Una cadena de conexión lleva `=` adentro, en la query (`?sslmode=require`).
   * Partir por `=` y quedarse con el segundo pedazo la trunca justo ahí, y el
   * error que sale después habla de una URL inválida sin decir que la cortamos
   * nosotros.
   */
  it('no trunca la cadena en el primer signo igual', () => {
    const conQuery = `${DE_PRODUCCION}?sslmode=require&connect_timeout=10`
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: archivoCon(`DATABASE_MIGRATION_URL=${conQuery}\n`),
    })

    expect(resolucion).toEqual({
      ok: true,
      credencial: { url: conQuery, origen: 'archivo' },
    })
  })
})

describe('cuando la variable está exportada en la terminal', () => {
  it('gana sobre el archivo, porque así se comporta el entorno', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: DE_PRODUCCION,
      ruta: RUTA,
      leerArchivo: archivoCon(`DATABASE_MIGRATION_URL=${DE_OTRA_PARTE}\n`),
    })

    expect(resolucion.ok).toBe(true)
    if (!resolucion.ok) return
    expect(resolucion.credencial.url).toBe(DE_PRODUCCION)
    expect(resolucion.credencial.origen).toBe('entorno')
  })

  /*
   * Este es el aviso que faltó el 15-dic. Que el entorno gane está bien; lo que
   * no puede pasar es que gane EN SILENCIO teniendo un archivo que dice otra
   * cosa, porque entonces alguien arregla el archivo y sigue viendo el valor
   * viejo sin entender por qué.
   */
  it('avisa que ignoró el archivo cuando los dos difieren', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: DE_PRODUCCION,
      ruta: RUTA,
      leerArchivo: archivoCon(`DATABASE_MIGRATION_URL=${DE_OTRA_PARTE}\n`),
    })

    expect(resolucion.ok).toBe(true)
    if (!resolucion.ok) return
    expect(resolucion.credencial.ignorado).toBe('archivo')
  })

  it('no avisa nada cuando dicen lo mismo', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: DE_PRODUCCION,
      ruta: RUTA,
      leerArchivo: archivoCon(`DATABASE_MIGRATION_URL=${DE_PRODUCCION}\n`),
    })

    expect(resolucion.ok).toBe(true)
    if (!resolucion.ok) return
    expect(resolucion.credencial.ignorado).toBeUndefined()
  })

  it('alcanza aunque el archivo no exista', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: DE_PRODUCCION,
      ruta: RUTA,
      leerArchivo: sinArchivo,
    })

    expect(resolucion).toEqual({
      ok: true,
      credencial: { url: DE_PRODUCCION, origen: 'entorno' },
    })
  })
})

/**
 * ── El caso que tiene que gritar ────────────────────────────────────────────
 *
 * Sin credencial no hay nada que hacer, y el mensaje es lo único que separa
 * «no sé dónde está» de media hora de excavación. Tiene que nombrar la ruta
 * exacta y la línea que va adentro.
 */
describe('cuando no hay credencial en ninguna parte', () => {
  it('falla nombrando la ruta exacta', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: sinArchivo,
    })

    expect(resolucion.ok).toBe(false)
    if (resolucion.ok) return
    expect(resolucion.motivo).toContain(RUTA)
    expect(resolucion.motivo).toContain('DATABASE_MIGRATION_URL')
  })

  it('falla igual si el archivo está pero no tiene la clave', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: archivoCon('# todavía sin llenar\nOTRA_COSA=1\n'),
    })

    expect(resolucion.ok).toBe(false)
    if (resolucion.ok) return
    expect(resolucion.motivo).toContain(RUTA)
  })

  /*
   * El marcador de posición es lo que estuvo nueve meses en el archivo viejo.
   * Tratarlo como un valor válido reproduce el incidente entero: el comando se
   * conecta, falla con un `TypeError: Invalid URL` y nadie mira el archivo.
   */
  it('trata el marcador de posición como ausencia', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: archivoCon('DATABASE_MIGRATION_URL=PEGÁ-TU-CADENA-AQUÍ\n'),
    })

    expect(resolucion.ok).toBe(false)
    if (resolucion.ok) return
    expect(resolucion.motivo).toContain(RUTA)
  })
})

/**
 * ── La contraseña no se filtra por el mensaje de error ──────────────────────
 *
 * El mensaje de «no es una cadena válida» de `migrate.ts` imprime lo que
 * recibió, y con razón: así se ve el marcador de posición. Pero lo que sale de
 * acá va al mismo lugar, y una cadena real no puede terminar en pantalla.
 */
describe('la contraseña', () => {
  it('nunca aparece en el motivo del fallo', () => {
    const resolucion = resolverCredencialDeProduccion({
      entorno: undefined,
      ruta: RUTA,
      leerArchivo: archivoCon('DATABASE_MIGRATION_URL=fygtef-3zagty\n'),
    })

    expect(resolucion.ok).toBe(false)
    if (resolucion.ok) return
    expect(resolucion.motivo).not.toContain('fygtef-3zagty')
  })
})
