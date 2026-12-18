import type { Octokit } from "@octokit/rest";
import {
  assertCommitBranch,
  assertReadableRepo,
  assertWritableRepo,
  getPullRequestDiff,
  toGitHubError,
  type WritableRepo,
} from "./githubClient.js";

/** Cantidad máxima de archivos que se leen al buscar pruebas afectadas. */
const MAX_SEARCHED_FILES = 800;

/** Cantidad máxima de coincidencias por término. */
const MAX_MATCHES_PER_TERM = 30;

/** Cantidad máxima de términos por búsqueda. */
const MAX_TERMS = 40;

/** Lecturas simultáneas a la API de GitHub al buscar en archivos. */
const READ_CONCURRENCY = 8;

/** Cantidad máxima de archivos en un solo commit. */
const MAX_COMMIT_FILES = 50;

/** Cantidad máxima de valores por archivo en el resumen de cambios de UI. */
const MAX_VALUES_PER_FILE = 60;

/** Un texto de pantalla o selector encontrado en una línea del diff. */
export interface UiValue {
  kind: string;
  value: string;
}

/** Cambios de UI de un archivo del Pull Request. */
export interface UiFileChanges {
  path: string;
  /** Valores que estaban y ya no están: las pruebas que los usen pueden romperse. */
  removed: UiValue[];
  /** Valores nuevos: candidatos para reemplazar a los quitados. */
  added: UiValue[];
}

/**
 * Patrones de textos y selectores que las pruebas de Playwright suelen usar.
 * No es un parser completo: lee líneas sueltas del diff, que no siempre son código válido.
 */
const UI_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "aria-label", re: /aria-label\s*=\s*\{?\s*["'`]([^"'`]+)["'`]/g },
  { kind: "placeholder", re: /placeholder\s*[=:]\s*\{?\s*["'`]([^"'`]+)["'`]/g },
  { kind: "data-testid", re: /data-test(?:id)?\s*=\s*\{?\s*["'`]([^"'`]+)["'`]/g },
  { kind: "title", re: /\btitle\s*[=:]\s*\{?\s*["'`]([^"'`]{2,})["'`]/g },
  { kind: "label", re: /\blabel\s*[=:]\s*\{?\s*["'`]([^"'`]{2,})["'`]/g },
  { kind: "tooltip", re: /\btooltip\s*[=:]\s*\{?\s*["'`]([^"'`]{2,})["'`]/g },
  { kind: "message", re: /\bmessage\s*[=:]\s*\{?\s*["'`]([^"'`]{3,})["'`]/g },
  { kind: "ruta", re: /\b(?:path|to|href)\s*[=:]\s*\{?\s*["'`](\/[^"'`\s]*)["'`]/g },
  { kind: "id", re: /\bid\s*=\s*["']([^"']+)["']/g },
  { kind: "i18n", re: /\bt\(\s*["'`]([^"'`]+)["'`]/g },
  { kind: "texto", re: />\s*([^<>{}\n]*[A-Za-zÁÉÍÓÚÜÑáéíóúüñ][^<>{}\n]*?)\s*</g },
];

/**
 * Extrae los textos y selectores de una línea de código.
 * @param line Línea del diff sin el signo inicial.
 * @returns Valores encontrados.
 */
function extractUiValues(line: string): UiValue[] {
  const values: UiValue[] = [];
  for (const { kind, re } of UI_PATTERNS) {
    re.lastIndex = 0;
    for (const match of line.matchAll(re)) {
      const value = match[1].trim();
      if (value.length >= 2 && value.length <= 120) {
        values.push({ kind, value });
      }
    }
  }
  return values;
}

/**
 * Quita duplicados de una lista de valores.
 * @param values Valores con posibles repeticiones.
 * @returns Valores únicos por tipo y texto.
 */
function uniqueValues(values: UiValue[]): UiValue[] {
  const seen = new Set<string>();
  return values.filter((item) => {
    const key = `${item.kind}\u0000${item.value}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * Resume qué textos y selectores de UI quitó y agregó un diff unificado.
 * Un valor que aparece en líneas quitadas y agregadas del mismo archivo no cuenta como cambio.
 * @param diff Diff unificado, por ejemplo el de get_pull_request_diff.
 * @returns Un resumen por archivo, solo de los archivos con cambios de UI.
 */
export function summarizeUiChanges(diff: string): UiFileChanges[] {
  const result: UiFileChanges[] = [];
  for (const section of diff.split(/^(?=diff --git )/m)) {
    const header = section.split("\n", 1)[0];
    const path = /^diff --git .* "?b\/(.+?)"?\r?$/.exec(header)?.[1];
    if (!path) {
      continue;
    }
    const removed: UiValue[] = [];
    const added: UiValue[] = [];
    for (const line of section.split("\n")) {
      if (line.startsWith("---") || line.startsWith("+++")) {
        continue;
      }
      if (line.startsWith("-")) {
        removed.push(...extractUiValues(line.slice(1)));
      } else if (line.startsWith("+")) {
        added.push(...extractUiValues(line.slice(1)));
      }
    }
    const addedKeys = new Set(added.map((item) => item.value));
    const removedKeys = new Set(removed.map((item) => item.value));
    const onlyRemoved = uniqueValues(removed.filter((item) => !addedKeys.has(item.value)));
    const onlyAdded = uniqueValues(added.filter((item) => !removedKeys.has(item.value)));
    if (onlyRemoved.length > 0 || onlyAdded.length > 0) {
      result.push({
        path,
        removed: onlyRemoved.slice(0, MAX_VALUES_PER_FILE),
        added: onlyAdded.slice(0, MAX_VALUES_PER_FILE),
      });
    }
  }
  return result;
}

/**
 * Lee el diff de un Pull Request y devuelve los cambios de UI.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param prNumber Número del Pull Request.
 * @returns JSON con los textos quitados y agregados por archivo.
 */
export async function extractUiChanges(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string> {
  const diff = await getPullRequestDiff(octokit, allowed, owner, repo, prNumber);
  const files = summarizeUiChanges(diff);
  if (files.length === 0) {
    return `El Pull Request ${owner}/${repo}#${prNumber} no cambia textos ni selectores de UI reconocibles.`;
  }
  const removedTerms = [...new Set(files.flatMap((file) => file.removed.map((item) => item.value)))];
  return JSON.stringify(
    {
      pullRequest: `${owner}/${repo}#${prNumber}`,
      note: "Extracción por patrones, no un parser completo. Usa removedTerms con find_impacted_tests.",
      removedTerms: removedTerms.slice(0, MAX_TERMS),
      files,
    },
    null,
    2,
  );
}

/**
 * Ejecuta tareas asíncronas con un límite de simultaneidad.
 * @param items Elementos a procesar.
 * @param limit Tareas simultáneas.
 * @param worker Función por elemento.
 * @returns Resultados en el mismo orden.
 */
async function mapLimited<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Busca términos en los archivos de una rama y dice en qué archivo y línea aparecen.
 * Sirve para saber qué pruebas y Page Objects usan un texto o selector que cambió.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param branch Rama donde se busca.
 * @param terms Textos a buscar, sensibles a mayúsculas.
 * @param directory Carpeta donde buscar. Vacía para todo el repositorio.
 * @param extensions Extensiones de archivo incluidas.
 * @returns JSON con las coincidencias por término.
 */
export async function findImpactedTests(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  branch: string,
  terms: string[],
  directory: string,
  extensions: string[],
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);
  const cleanTerms = [...new Set(terms.map((term) => term.trim()).filter((term) => term.length >= 2))].slice(
    0,
    MAX_TERMS,
  );
  if (cleanTerms.length === 0) {
    throw new Error("Indica al menos un término de 2 caracteres o más.");
  }

  let tree;
  try {
    const base = await octokit.rest.repos.getBranch({ owner, repo, branch });
    const response = await octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: base.data.commit.commit.tree.sha,
      recursive: "1",
    });
    tree = response.data;
  } catch (error) {
    throw toGitHubError(error);
  }

  const folder = directory.trim().replace(/^(\.?\/)+/, "").replace(/\/+$/, "");
  const prefix = folder && folder !== "." ? `${folder}/` : "";
  const exts = extensions.map((ext) => ext.trim()).filter(Boolean);
  const candidates = tree.tree.filter(
    (item) =>
      item.type === "blob" &&
      item.path &&
      item.sha &&
      item.path.startsWith(prefix) &&
      !item.path.includes("node_modules/") &&
      (exts.length === 0 || exts.some((ext) => item.path!.endsWith(ext))),
  );
  const files = candidates.slice(0, MAX_SEARCHED_FILES);

  const matches = new Map<string, string[]>(cleanTerms.map((term) => [term, []]));
  await mapLimited(files, READ_CONCURRENCY, async (file) => {
    let text: string;
    try {
      const blob = await octokit.rest.git.getBlob({ owner, repo, file_sha: file.sha! });
      text = Buffer.from(blob.data.content, "base64").toString("utf8");
    } catch (error) {
      throw toGitHubError(error);
    }
    const lines = text.split(/\r?\n/);
    for (const term of cleanTerms) {
      const found = matches.get(term)!;
      lines.forEach((line, index) => {
        if (found.length < MAX_MATCHES_PER_TERM && line.includes(term)) {
          found.push(`${file.path}:${index + 1}: ${line.trim().slice(0, 200)}`);
        }
      });
    }
  });

  const result = {
    repository: `${owner}/${repo}@${branch}`,
    searchedFiles: files.length,
    notSearched: candidates.length - files.length,
    treeTruncated: tree.truncated,
    results: cleanTerms.map((term) => ({ term, matches: matches.get(term)! })),
    notFound: cleanTerms.filter((term) => matches.get(term)!.length === 0),
  };
  return JSON.stringify(result, null, 2);
}

/** Un archivo a escribir en un commit. */
export interface FileChange {
  path: string;
  content: string;
}

/**
 * Valida una ruta de archivo para escribir dentro del repositorio.
 * @param path Ruta relativa.
 */
function assertSafePath(path: string): void {
  if (!path || path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "") || path.startsWith(".git/")) {
    throw new Error(`Ruta no permitida: ${path}`);
  }
}

/**
 * Crea o actualiza varios archivos en un solo commit, en una rama que no sea la principal.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorio Playwright autorizado.
 * @param owner Dueño indicado por el agente.
 * @param repo Repositorio indicado por el agente.
 * @param branch Rama que recibe el commit.
 * @param files Archivos completos a escribir.
 * @param message Mensaje del commit.
 * @returns SHA del commit creado.
 */
export async function commitFiles(
  octokit: Octokit,
  allowed: WritableRepo,
  owner: string,
  repo: string,
  branch: string,
  files: FileChange[],
  message: string,
): Promise<string> {
  assertWritableRepo({ owner, repo }, allowed);
  await assertCommitBranch(octokit, { owner, repo }, branch);
  if (files.length === 0 || files.length > MAX_COMMIT_FILES) {
    throw new Error(`Un commit debe tener entre 1 y ${MAX_COMMIT_FILES} archivos.`);
  }
  const paths = files.map((file) => file.path.trim());
  paths.forEach(assertSafePath);
  if (new Set(paths).size !== paths.length) {
    throw new Error("Hay rutas repetidas en el commit.");
  }

  try {
    const ref = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${branch}` });
    const parentSha = ref.data.object.sha;
    const parent = await octokit.rest.git.getCommit({ owner, repo, commit_sha: parentSha });

    const blobs = await mapLimited(files, READ_CONCURRENCY, (file) =>
      octokit.rest.git.createBlob({
        owner,
        repo,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        encoding: "base64",
      }),
    );
    const tree = await octokit.rest.git.createTree({
      owner,
      repo,
      base_tree: parent.data.tree.sha,
      tree: paths.map((path, index) => ({
        path,
        mode: "100644" as const,
        type: "blob" as const,
        sha: blobs[index].data.sha,
      })),
    });
    const commit = await octokit.rest.git.createCommit({
      owner,
      repo,
      message,
      tree: tree.data.sha,
      parents: [parentSha],
    });
    await octokit.rest.git.updateRef({
      owner,
      repo,
      ref: `heads/${branch}`,
      sha: commit.data.sha,
      force: false,
    });
    return commit.data.sha;
  } catch (error) {
    throw toGitHubError(error);
  }
}

/**
 * Reglas del flujo «Sincronización Autónoma de Pruebas Playwright», en el orden en que se aplican.
 * Están en el código para que cualquier agente conectado (Gemini, Claude, Cursor) siga las mismas.
 * @param prs Pull Requests que entrega el ingeniero QA, si los hay.
 * @param writable Repositorio de pruebas donde se puede escribir.
 * @param testsDir Carpeta de las pruebas dentro de ese repositorio.
 * @returns Instrucciones en texto.
 */
export function qaWorkflowText(prs: string, writable: WritableRepo, testsDir = "tests"): string {
  const target = `${writable.owner}/${writable.repo}`;
  const prLine = prs.trim()
    ? `Pull Requests a sincronizar: ${prs.trim()}`
    : "Pide al ingeniero QA los números de los Pull Requests. No empieces sin ellos.";
  return `# Flujo: Sincronización Autónoma de Pruebas Playwright

${prLine}
Repositorio de pruebas (el único donde se escribe): ${target}
Carpeta de las pruebas en ese repositorio: ${testsDir}

## 0. Requisitos antes de empezar
- El ingeniero QA ya validó a mano, en el ambiente QA, el comportamiento y la experiencia de usuario de esos PRs. Si no lo confirmó, detente y pregúntale.
- Nunca se escribe en Frontend ni Backend. Nunca se hace commit en main: todo entra por una rama y un Pull Request.
- Las pruebas corren con 1 worker y no crean ni modifican registros en QA.

## 1. Entender los PRs
- get_pull_request y get_pull_request_comments: qué se cambió y qué pidieron probar.
- extract_ui_changes: textos y selectores de UI quitados y agregados.

## 2. Pruebas afectadas
- find_impacted_tests sobre ${target} (directory ${testsDir}) con los removedTerms del paso 1.
- get_file_content para leer cada spec y Page Object afectado.

## 3. Doble corrida basal (antes de tocar código)
Corre dos veces seguidas las pruebas afectadas contra QA:
- Verde las dos veces: estable. No se toca.
- Falla una sola vez: intermitente (flaky). Se aísla y se reporta, sin cambiar su lógica.
- Falla las dos veces: persistente. Pasa al triaje.

## 4. Triaje de fallos
- Atribuible a un PR: el fallo se explica por un texto, selector, ruta o contrato que el PR cambió. Es candidato a actualizar la prueba.
- NO atribuible (regresión/bug): la aplicación no hace lo que debería, o el cambio no aparece en ningún PR. Regla estricta: PROHIBIDO modificar esa prueba. Se reporta como incidencia para desarrollo.
- Ante la duda, se trata como NO atribuible.

## 5. Planner y Generator
- Planner: escribe un plan corto en markdown solo con los fallos atribuibles (archivo, línea, valor viejo → valor nuevo, motivo).
- Generator: create_branch (ej. sync/pr-<frontend>-<backend>) desde main y aplica los cambios en Page Objects y specs con commit_files (un commit por tema).
- Prefiere localizadores por rol y nombre accesible. Para textos que cambian por usuario (nombres, fechas), usa expresiones regulares.

## 6. Healer (máximo 3 intentos)
Por cada prueba corregida que siga fallando:
1. Inspecciona la traza: captura del DOM y errores de consola.
2. Corrige selectores o esperas (nunca waitForTimeout fijos ni networkidle).
3. Si tras 3 intentos sigue fallando: revierte los cambios de esa prueba y márcala para revisión humana. No uses test.fixme para esconder el fallo.

## 7. Dossier y Pull Request
create_pull_request hacia main con este cuerpo:

### PRs analizados
- <repo>#<número> — <título>

### Cambios en pruebas (fallos atribuibles)
| Archivo | Antes | Después | PR que lo causó |

### Fallos NO atribuibles (posibles bugs, sin modificar)
| Prueba | Qué pasa | Qué se esperaba |

### Pruebas intermitentes
| Prueba | Resultado corrida 1 | Resultado corrida 2 |

### Ejecuciones
- Corrida basal 1 y 2, corrida final: verdes / fallidas.

## 8. Aprobación humana
El ingeniero QA revisa los selectores propuestos, confirma que no se tapó ninguna regresión real y hace la fusión a mano. El agente nunca fusiona.
`;
}
