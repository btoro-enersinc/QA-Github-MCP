import { Octokit } from "@octokit/rest";

/** Largo máximo del diff devuelto al agente, en caracteres. */
const MAX_DIFF_CHARS = 150_000;

/** Largo máximo del diff de un solo archivo, en caracteres. */
const MAX_FILE_DIFF_CHARS = 30_000;

/** Archivos generados o binarios cuyo diff no ayuda a actualizar las pruebas. */
const OMITTED_DIFF_PATHS = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|Cargo\.lock|go\.sum|packages\.lock\.json)$/i,
  /(^|\/)(node_modules|dist|coverage|playwright-report|test-results)\//i,
  /\.(min\.(js|css)|map)$/i,
  /\.(png|jpe?g|gif|webp|avif|ico|bmp|svg|woff2?|ttf|otf|eot|mp[34]|webm|mov|wav|pdf|zip|gz|tgz|rar|7z|jar|exe|dll)$/i,
];

/** Cantidad máxima de archivos omitidos que se nombran en el aviso del diff. */
const MAX_OMITTED_SHOWN = 50;

/** Cantidad máxima de archivos que devuelve un listado. */
const MAX_LISTED_FILES = 1_000;

/** Largo mínimo de la clave de acceso al servidor, en caracteres. */
const MIN_API_KEY_CHARS = 32;

/** Repositorio en el que las tools de escritura pueden actuar. */
export interface WritableRepo {
  owner: string;
  repo: string;
}

/** Credenciales y repositorios permitidos, leídos del entorno. */
export interface GithubConfig {
  token: string;
  /** Clave que deben enviar los clientes MCP. */
  apiKey: string;
  writable: WritableRepo;
  /** Repositorios que se pueden leer. Incluye siempre el de escritura. */
  readable: WritableRepo[];
}

/**
 * Lee una variable de entorno obligatoria.
 * @param env Entorno del proceso.
 * @param name Nombre de la variable.
 * @returns Valor sin espacios alrededor.
 */
function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Falta la variable de entorno ${name}.`);
  }
  return value;
}

/**
 * Interpreta la lista de repositorios de lectura.
 * @param raw Entradas `owner/repo` separadas por comas. Puede estar vacía.
 * @returns Repositorios de la lista.
 */
function parseRepoList(raw: string | undefined): WritableRepo[] {
  const entries = (raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  return entries.map((entry) => {
    const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(entry);
    if (!match) {
      throw new Error(`READABLE_GITHUB_REPOS tiene una entrada inválida: ${entry}. Usa owner/repo.`);
    }
    return { owner: match[1], repo: match[2] };
  });
}

/**
 * Carga las credenciales y los repositorios permitidos.
 * @param env Entorno del proceso. Por defecto, `process.env`.
 * @returns Configuración lista para crear el cliente.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GithubConfig {
  const apiKey = requireEnv(env, "MCP_API_KEY");
  if (apiKey.length < MIN_API_KEY_CHARS) {
    throw new Error(`MCP_API_KEY debe tener al menos ${MIN_API_KEY_CHARS} caracteres.`);
  }
  const writable = {
    owner: requireEnv(env, "PLAYWRIGHT_GITHUB_OWNER"),
    repo: requireEnv(env, "PLAYWRIGHT_GITHUB_REPO"),
  };
  return {
    token: requireEnv(env, "GITHUB_PERSONAL_ACCESS_TOKEN"),
    apiKey,
    writable,
    readable: [writable, ...parseRepoList(env.READABLE_GITHUB_REPOS)],
  };
}

/**
 * Crea el cliente de la API de GitHub autenticado con el PAT.
 * @param token Personal access token. No se registra en logs.
 * @returns Cliente Octokit.
 */
export function createOctokit(token: string): Octokit {
  return new Octokit({
    auth: token,
    userAgent: "mcp-github-ts",
  });
}

/**
 * Impide escribir fuera del repositorio de pruebas Playwright.
 * La comparación es exacta, después de recortar espacios.
 * @param target Repositorio que la tool intenta modificar.
 * @param allowed Único repositorio autorizado.
 */
export function assertWritableRepo(target: WritableRepo, allowed: WritableRepo): void {
  if (target.owner !== allowed.owner || target.repo !== allowed.repo) {
    throw new Error(
      `Escritura prohibida en ${target.owner}/${target.repo}. Solo se permite ${allowed.owner}/${allowed.repo}.`,
    );
  }
}

/**
 * Impide leer repositorios que no estén en la lista permitida, aunque el token tenga acceso.
 * @param target Repositorio que la tool intenta leer.
 * @param allowed Repositorios autorizados para lectura.
 */
export function assertReadableRepo(target: WritableRepo, allowed: WritableRepo[]): void {
  if (!allowed.some((item) => item.owner === target.owner && item.repo === target.repo)) {
    throw new Error(
      `Lectura prohibida en ${target.owner}/${target.repo}. El repositorio no está en la lista permitida.`,
    );
  }
}

/** Ramas que nunca reciben commits directos, aunque no sean la rama por defecto. */
const PROTECTED_BRANCHES = ["main", "master"];

/**
 * Impide hacer commits directos en la rama principal. Los cambios entran por Pull Request.
 * @param octokit Cliente autenticado, para consultar la rama por defecto.
 * @param target Repositorio que recibe el commit.
 * @param branch Rama indicada por el agente, con o sin el prefijo `refs/heads/`.
 */
export async function assertCommitBranch(octokit: Octokit, target: WritableRepo, branch: string): Promise<void> {
  const name = branch.trim().replace(/^(refs\/)?heads\//, "");
  let isProtected = PROTECTED_BRANCHES.includes(name);
  if (!isProtected) {
    try {
      const response = await octokit.rest.repos.get({ owner: target.owner, repo: target.repo });
      isProtected = response.data.default_branch === name;
    } catch (error) {
      throw toGitHubError(error);
    }
  }
  if (isProtected) {
    throw new Error(
      `Commit prohibido en la rama ${name}. Crea una rama con create_branch y abre un Pull Request.`,
    );
  }
}

/**
 * Lee el código HTTP de un error de Octokit, si lo trae.
 * @param error Valor capturado en un catch.
 * @returns Estado HTTP o undefined si el error no viene de la API.
 */
function githubStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === "number") {
      return status;
    }
  }
  return undefined;
}

/**
 * Convierte un fallo de la API en un Error con el estado HTTP.
 * Los errores propios del servidor se devuelven sin envolver.
 * @param error Valor capturado en un catch.
 * @returns Error listo para mostrarse al agente.
 */
export function toGitHubError(error: unknown): Error {
  if (error instanceof Error && githubStatus(error) === undefined) {
    return error;
  }
  const status = githubStatus(error);
  const message = error instanceof Error ? error.message : "Error desconocido al llamar a GitHub.";
  if (status === undefined) {
    return new Error(message);
  }
  return new Error(`GitHub respondió ${status}: ${message}`);
}

/**
 * Recorta un diff que no cabe en la ventana de contexto del agente.
 * @param diff Texto unificado del Pull Request.
 * @returns Diff original o una versión cortada con un aviso al final.
 */
function limitDiff(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) {
    return diff;
  }
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[Diff truncado a ${MAX_DIFF_CHARS} caracteres.]`;
}

/**
 * Quita del diff los archivos generados o binarios y recorta los demasiado largos.
 * El aviso va al principio para que no se pierda si el diff completo se trunca.
 * @param diff Texto unificado del Pull Request.
 * @param withoutPatch Archivos para los que GitHub no devolvió diff.
 * @returns Diff con los archivos relevantes y la lista de los omitidos.
 */
export function filterDiff(diff: string, withoutPatch: string[] = []): string {
  const omitted = [...withoutPatch];
  const kept: string[] = [];
  // Las líneas de contenido empiezan por espacio, + o -, así que esto solo separa cabeceras.
  for (const section of diff.split(/^(?=diff --git )/m)) {
    const header = section.split("\n", 1)[0];
    const path = /^diff --git .* "?b\/(.+?)"?\r?$/.exec(header)?.[1];
    if (path && OMITTED_DIFF_PATHS.some((pattern) => pattern.test(path))) {
      omitted.push(path);
    } else if (section.length > MAX_FILE_DIFF_CHARS) {
      kept.push(
        `${section.slice(0, MAX_FILE_DIFF_CHARS)}\n[Archivo recortado a ${MAX_FILE_DIFF_CHARS} de ${section.length} caracteres.]\n`,
      );
    } else {
      kept.push(section);
    }
  }
  if (omitted.length === 0) {
    return kept.join("");
  }
  const shown = omitted.slice(0, MAX_OMITTED_SHOWN).map((path) => `- ${path}`);
  if (omitted.length > MAX_OMITTED_SHOWN) {
    shown.push(`- y ${omitted.length - MAX_OMITTED_SHOWN} más`);
  }
  const notice = `[Archivos modificados sin diff, por ser generados, binarios o demasiado grandes: ${omitted.length}]\n${shown.join("\n")}`;
  return `${notice}\n\n${kept.join("")}`.trimEnd();
}

/**
 * Obtiene el diff unificado de un Pull Request, sin archivos generados ni binarios.
 * Si GitHub rechaza el diff completo, concatena el patch de cada archivo de texto.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param prNumber Número del Pull Request.
 * @returns Diff en texto plano.
 */
export async function getPullRequestDiff(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);

  try {
    const response = await octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: prNumber,
      mediaType: { format: "diff" },
    });
    if (typeof response.data === "string") {
      return limitDiff(filterDiff(response.data));
    }
  } catch (error) {
    if (githubStatus(error) !== 406) {
      throw toGitHubError(error);
    }
  }

  let files;
  try {
    files = await octokit.paginate(octokit.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });
  } catch (error) {
    throw toGitHubError(error);
  }

  const parts: string[] = [];
  const withoutPatch: string[] = [];
  for (const file of files) {
    if (!file.patch) {
      withoutPatch.push(file.filename);
      continue;
    }
    parts.push(`diff --git a/${file.filename} b/${file.filename}\n${file.patch}`);
  }
  if (parts.length === 0) {
    throw new Error(`El Pull Request ${owner}/${repo}#${prNumber} no tiene diff de texto.`);
  }
  return limitDiff(filterDiff(parts.join("\n"), withoutPatch));
}

/**
 * Obtiene la descripción y los datos de un Pull Request, sin el diff.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param prNumber Número del Pull Request.
 * @returns JSON con título, descripción, estado, ramas y archivos modificados.
 */
export async function getPullRequest(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);

  try {
    const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
    const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });
    const summary = {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      description: pr.body ?? "",
      state: pr.merged ? "merged" : pr.state,
      draft: pr.draft ?? false,
      author: pr.user?.login ?? null,
      labels: pr.labels.map((label) => label.name),
      headBranch: pr.head.ref,
      headSha: pr.head.sha,
      baseBranch: pr.base.ref,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
      mergedAt: pr.merged_at,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changed_files,
      files: files.slice(0, MAX_LISTED_FILES).map((file) => ({
        path: file.filename,
        status: file.status,
        previousPath: file.previous_filename,
        additions: file.additions,
        deletions: file.deletions,
      })),
      filesTruncated: pr.changed_files > Math.min(files.length, MAX_LISTED_FILES),
    };
    return JSON.stringify(summary, null, 2);
  } catch (error) {
    throw toGitHubError(error);
  }
}

/** Cantidad máxima de Pull Requests que devuelve un listado. */
const MAX_LISTED_PRS = 50;

/** Largo máximo de cada comentario devuelto, en caracteres. */
const MAX_COMMENT_CHARS = 4_000;

/** Cantidad máxima de comentarios que se devuelven en total. */
const MAX_COMMENTS = 200;

/**
 * Describe los repositorios que el servidor permite leer y el único donde puede escribir.
 * @param writable Repositorio Playwright autorizado para escritura.
 * @param readable Repositorios autorizados para lectura.
 * @returns Texto con una línea por repositorio.
 */
export function describeAllowedRepos(writable: WritableRepo, readable: WritableRepo[]): string {
  const lines = readable.map((item) => {
    const canWrite = item.owner === writable.owner && item.repo === writable.repo;
    return `- ${item.owner}/${item.repo} (${canWrite ? "lectura y escritura" : "solo lectura"})`;
  });
  return `Repositorios permitidos:\n${lines.join("\n")}`;
}

/**
 * Lista los Pull Requests de un repositorio, del más reciente al más antiguo.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param state `open`, `closed` o `all`.
 * @param baseBranch Rama destino para filtrar. Vacía para no filtrar.
 * @param limit Cantidad máxima de PRs, entre 1 y 50.
 * @returns JSON con número, título, autor, estado, ramas y fechas.
 */
export async function listPullRequests(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  state: "open" | "closed" | "all",
  baseBranch: string,
  limit: number,
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);
  const max = Math.min(Math.max(Math.trunc(limit), 1), MAX_LISTED_PRS);

  let prs;
  try {
    const response = await octokit.rest.pulls.list({
      owner,
      repo,
      state,
      base: baseBranch.trim() || undefined,
      sort: "updated",
      direction: "desc",
      per_page: max,
    });
    prs = response.data;
  } catch (error) {
    throw toGitHubError(error);
  }

  if (prs.length === 0) {
    return "No hay Pull Requests que coincidan.";
  }
  const list = prs.map((pr) => ({
    number: pr.number,
    title: pr.title,
    author: pr.user?.login ?? null,
    state: pr.merged_at ? "merged" : pr.state,
    draft: pr.draft ?? false,
    labels: pr.labels.map((label) => label.name),
    headBranch: pr.head.ref,
    baseBranch: pr.base.ref,
    updatedAt: pr.updated_at,
    mergedAt: pr.merged_at,
    url: pr.html_url,
  }));
  return JSON.stringify(list, null, 2);
}

/**
 * Recorta un comentario demasiado largo.
 * @param body Texto del comentario.
 * @returns Texto original o recortado con aviso.
 */
function limitComment(body: string | null | undefined): string {
  const text = body ?? "";
  if (text.length <= MAX_COMMENT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_COMMENT_CHARS)}\n[Comentario recortado a ${MAX_COMMENT_CHARS} caracteres.]`;
}

/**
 * Reúne la conversación de un Pull Request: comentarios generales, revisiones y comentarios en el código.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param prNumber Número del Pull Request.
 * @returns JSON con los comentarios ordenados por fecha.
 */
export async function getPullRequestComments(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);

  try {
    const [issueComments, reviews, reviewComments] = await Promise.all([
      octokit.paginate(octokit.rest.issues.listComments, { owner, repo, issue_number: prNumber, per_page: 100 }),
      octokit.paginate(octokit.rest.pulls.listReviews, { owner, repo, pull_number: prNumber, per_page: 100 }),
      octokit.paginate(octokit.rest.pulls.listReviewComments, { owner, repo, pull_number: prNumber, per_page: 100 }),
    ]);

    const entries = [
      ...issueComments.map((c) => ({
        kind: "comentario",
        author: c.user?.login ?? null,
        date: c.created_at,
        body: limitComment(c.body),
      })),
      ...reviews
        .filter((r) => (r.body ?? "").trim() !== "" || r.state !== "COMMENTED")
        .map((r) => ({
          kind: `revisión ${r.state}`,
          author: r.user?.login ?? null,
          date: r.submitted_at ?? "",
          body: limitComment(r.body),
        })),
      ...reviewComments.map((c) => ({
        kind: "comentario en código",
        author: c.user?.login ?? null,
        date: c.created_at,
        path: c.path,
        line: c.line ?? c.original_line ?? null,
        body: limitComment(c.body),
      })),
    ].sort((a, b) => a.date.localeCompare(b.date));

    if (entries.length === 0) {
      return `El Pull Request ${owner}/${repo}#${prNumber} no tiene comentarios ni revisiones.`;
    }
    const shown = entries.slice(0, MAX_COMMENTS);
    const result: { comments: typeof shown; truncated?: string } = { comments: shown };
    if (entries.length > MAX_COMMENTS) {
      result.truncated = `Se muestran ${MAX_COMMENTS} de ${entries.length} comentarios.`;
    }
    return JSON.stringify(result, null, 2);
  } catch (error) {
    throw toGitHubError(error);
  }
}

/**
 * Lista las rutas de los archivos de una rama, incluidas las subcarpetas.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param branch Rama que se lista.
 * @param directory Carpeta de la que se listan archivos. Vacía para todo el repositorio.
 * @param suffix Final de la ruta, por ejemplo `.spec.ts`. Vacío para no filtrar.
 * @returns Una ruta por línea, con un aviso si la lista está incompleta.
 */
export async function listFiles(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  branch: string,
  directory: string,
  suffix: string,
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);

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
  const paths = tree.tree
    .filter((item) => item.type === "blob")
    .map((item) => item.path ?? "")
    .filter((path) => path.startsWith(prefix) && path.endsWith(suffix.trim()));

  const lines = paths.slice(0, MAX_LISTED_FILES);
  if (paths.length === 0) {
    lines.push("No hay archivos que coincidan.");
  }
  if (paths.length > MAX_LISTED_FILES) {
    lines.push(`[Lista cortada: ${MAX_LISTED_FILES} de ${paths.length} archivos. Acota con directory o suffix.]`);
  }
  if (tree.truncated) {
    lines.push("[GitHub devolvió el árbol incompleto por su tamaño. Puede haber más archivos.]");
  }
  return lines.join("\n");
}

/**
 * Lee un archivo de texto y decodifica el Base64 de la API de contenidos.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorios autorizados para lectura.
 * @param owner Dueño del repositorio.
 * @param repo Nombre del repositorio.
 * @param path Ruta del archivo dentro del repositorio.
 * @param branch Rama o ref de la que se lee el archivo.
 * @returns Contenido UTF-8 del archivo.
 */
export async function getFileContent(
  octokit: Octokit,
  allowed: WritableRepo[],
  owner: string,
  repo: string,
  path: string,
  branch: string,
): Promise<string> {
  assertReadableRepo({ owner, repo }, allowed);

  let data;
  try {
    const response = await octokit.rest.repos.getContent({
      owner,
      repo,
      path,
      ref: branch,
    });
    data = response.data;
  } catch (error) {
    throw toGitHubError(error);
  }

  if (Array.isArray(data)) {
    throw new Error(`La ruta ${path} es un directorio. Indica un archivo.`);
  }
  if (data.type !== "file") {
    throw new Error(`La ruta ${path} no es un archivo (${data.type}).`);
  }
  if (data.encoding !== "base64" || typeof data.content !== "string") {
    throw new Error(
      `El archivo ${path} supera el límite de la API de contenidos de GitHub (1 MB) o no tiene contenido UTF-8.`,
    );
  }
  return Buffer.from(data.content, "base64").toString("utf8");
}

/**
 * Crea una rama nueva a partir del SHA de la rama base.
 * No actualiza una rama que ya exista.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorio Playwright autorizado.
 * @param owner Dueño indicado por el agente.
 * @param repo Repositorio indicado por el agente.
 * @param baseBranch Rama de origen, por ejemplo `main`.
 * @param newBranch Nombre de la rama nueva, por ejemplo `sync/pr-1-2`.
 * @returns Ref creada, con el prefijo `refs/heads/`.
 */
export async function createBranch(
  octokit: Octokit,
  allowed: WritableRepo,
  owner: string,
  repo: string,
  baseBranch: string,
  newBranch: string,
): Promise<string> {
  assertWritableRepo({ owner, repo }, allowed);

  let sha: string;
  try {
    const base = await octokit.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${baseBranch}`,
    });
    sha = base.data.object.sha;
  } catch (error) {
    throw toGitHubError(error);
  }

  try {
    const created = await octokit.rest.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${newBranch}`,
      sha,
    });
    return created.data.ref;
  } catch (error) {
    if (githubStatus(error) === 422) {
      throw new Error(`La rama ${newBranch} ya existe en ${owner}/${repo}. No se reescribe.`);
    }
    throw toGitHubError(error);
  }
}

/**
 * Crea o actualiza un archivo con un commit en la rama indicada, que no puede ser la principal.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorio Playwright autorizado.
 * @param owner Dueño indicado por el agente.
 * @param repo Repositorio indicado por el agente.
 * @param branch Rama que recibe el commit.
 * @param path Ruta del archivo.
 * @param content Contenido completo del archivo, en UTF-8.
 * @param message Mensaje del commit.
 * @returns SHA del commit creado.
 */
export async function commitFileChanges(
  octokit: Octokit,
  allowed: WritableRepo,
  owner: string,
  repo: string,
  branch: string,
  path: string,
  content: string,
  message: string,
): Promise<string> {
  assertWritableRepo({ owner, repo }, allowed);
  await assertCommitBranch(octokit, { owner, repo }, branch);

  let sha: string | undefined;
  try {
    const existing = await octokit.rest.repos.getContent({
      owner,
      repo,
      path,
      ref: branch,
    });
    if (Array.isArray(existing.data) || existing.data.type !== "file" || !existing.data.sha) {
      throw new Error(`La ruta ${path} no es un archivo y no se puede actualizar.`);
    }
    sha = existing.data.sha;
  } catch (error) {
    if (error instanceof Error && githubStatus(error) === undefined) {
      throw error;
    }
    if (githubStatus(error) !== 404) {
      throw toGitHubError(error);
    }
  }

  try {
    const result = await octokit.rest.repos.createOrUpdateFileContents({
      owner,
      repo,
      path,
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
      branch,
      sha,
    });
    const commitSha = result.data.commit.sha;
    if (!commitSha) {
      throw new Error("GitHub no devolvió el SHA del commit.");
    }
    return commitSha;
  } catch (error) {
    throw toGitHubError(error);
  }
}

/**
 * Abre un Pull Request y devuelve su URL.
 * @param octokit Cliente autenticado.
 * @param allowed Repositorio Playwright autorizado.
 * @param owner Dueño indicado por el agente.
 * @param repo Repositorio indicado por el agente.
 * @param title Título del Pull Request.
 * @param body Cuerpo del Pull Request, con el dossier de triage.
 * @param headBranch Rama que contiene los cambios.
 * @param baseBranch Rama destino. Por defecto, `main`.
 * @returns URL HTML del Pull Request.
 */
export async function createPullRequest(
  octokit: Octokit,
  allowed: WritableRepo,
  owner: string,
  repo: string,
  title: string,
  body: string,
  headBranch: string,
  baseBranch: string,
): Promise<string> {
  assertWritableRepo({ owner, repo }, allowed);

  try {
    const response = await octokit.rest.pulls.create({
      owner,
      repo,
      title,
      body,
      head: headBranch,
      base: baseBranch,
    });
    const url = response.data.html_url;
    if (!url) {
      throw new Error("GitHub no devolvió la URL del Pull Request.");
    }
    return url;
  } catch (error) {
    throw toGitHubError(error);
  }
}
