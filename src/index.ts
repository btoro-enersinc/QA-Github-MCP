import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import type { Octokit } from "@octokit/rest";
import cors from "cors";
import express, { type Request, type Response } from "express";
import type { Server } from "node:http";
import { z } from "zod";
import { requireApiKey } from "./auth.js";
import {
  commitFileChanges,
  createBranch,
  createOctokit,
  createPullRequest,
  describeAllowedRepos,
  getFileContent,
  getPullRequest,
  getPullRequestComments,
  getPullRequestDiff,
  listFiles,
  listPullRequests,
  loadConfig,
  type WritableRepo,
} from "./githubClient.js";
import { commitFiles, extractUiChanges, findImpactedTests, qaWorkflowText, type FileChange } from "./qaFlow.js";

const SERVER_NAME = "mcp-github-ts";
const SERVER_VERSION = "1.0.0";

/** Resultado de texto que el agente puede leer. */
interface TextResult {
  content: [{ type: "text"; text: string }];
  isError?: true;
}

/** Argumentos de `get_pull_request` y `get_pull_request_diff`. */
interface PullRequestDiffArgs {
  owner: string;
  repo: string;
  prNumber: number;
}

/** Argumentos de `list_pull_requests`. */
interface ListPullRequestsArgs {
  owner: string;
  repo: string;
  state: "open" | "closed" | "all";
  baseBranch: string;
  limit: number;
}

/** Argumentos de `list_files`. */
interface ListFilesArgs {
  owner: string;
  repo: string;
  branch: string;
  directory: string;
  suffix: string;
}

/** Argumentos de `get_file_content`. */
interface FileContentArgs {
  owner: string;
  repo: string;
  path: string;
  branch: string;
}

/** Argumentos de `create_branch`. */
interface CreateBranchArgs {
  owner: string;
  repo: string;
  baseBranch: string;
  newBranch: string;
}

/** Argumentos de `commit_file_changes`. */
interface CommitFileArgs {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  content: string;
  message: string;
}

/** Argumentos de `create_pull_request`. */
interface CreatePullRequestArgs {
  owner: string;
  repo: string;
  title: string;
  body: string;
  headBranch: string;
  baseBranch: string;
}

/** Argumentos de `find_impacted_tests`. */
interface FindImpactedArgs {
  owner: string;
  repo: string;
  branch: string;
  terms: string[];
  directory: string;
  extensions: string[];
}

/** Argumentos de `commit_files`. */
interface CommitFilesArgs {
  owner: string;
  repo: string;
  branch: string;
  files: FileChange[];
  message: string;
}

/** Argumentos de `get_qa_workflow`. */
interface WorkflowArgs {
  prs: string;
}

/** Unión de argumentos. El cast de `server.tool` evita la inferencia infinita del SDK 1.25. */
type ToolArgs =
  | Record<string, never>
  | FindImpactedArgs
  | CommitFilesArgs
  | WorkflowArgs
  | ListPullRequestsArgs
  | PullRequestDiffArgs
  | ListFilesArgs
  | FileContentArgs
  | CreateBranchArgs
  | CommitFileArgs
  | CreatePullRequestArgs;

/**
 * Envuelve un texto como resultado MCP.
 * @param text Contenido devuelto por la tool.
 * @returns Resultado de texto.
 */
function textResult(text: string): TextResult {
  return { content: [{ type: "text", text }] };
}

/**
 * Convierte un fallo en un resultado de tool sin cerrar la sesión SSE.
 * @param error Error de la guarda o de la API de GitHub.
 * @returns Resultado marcado como error.
 */
function errorResult(error: unknown): TextResult {
  const text = error instanceof Error ? error.message : "Error desconocido.";
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Lee el puerto HTTP. Cloud Run inyecta `PORT`; en local el valor es 8080.
 * @param env Entorno del proceso.
 * @returns Puerto entre 1 y 65535.
 */
function readPort(env: NodeJS.ProcessEnv): number {
  const raw = env.PORT?.trim();
  if (!raw) {
    return 8080;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT no es un puerto válido: ${raw}`);
  }
  return port;
}

/**
 * Crea un servidor MCP para una sola sesión SSE.
 * El SDK asocia un transport por servidor, así que cada `GET /sse` tiene el suyo.
 * @param octokit Cliente autenticado contra GitHub.
 * @param writable Único repositorio donde se permite escribir.
 * @param readable Repositorios que se pueden leer.
 * @returns Servidor con las tools del control de versiones.
 */
function createMcpServer(
  octokit: Octokit,
  writable: WritableRepo,
  readable: WritableRepo[],
  testsDir: string,
): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // ZodDefault hace que la inferencia del SDK 1.25 supere el límite de TypeScript.
  // El schema sigue siendo Zod en runtime; el cast solo corta esa inferencia.
  const register = server.tool.bind(server) as unknown as (
    name: string,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    cb: (args: ToolArgs) => Promise<TextResult>,
  ) => void;

  register(
    "list_allowed_repos",
    "Devuelve los repositorios que este servidor permite leer y el único donde puede escribir. Úsalo primero si no sabes qué owner/repo usar. Es de solo lectura.",
    {},
    async () => textResult(describeAllowedRepos(writable, readable)),
  );

  register(
    "list_pull_requests",
    "Lista los Pull Requests de un repositorio, del actualizado más recientemente al más antiguo. Úsalo para encontrar el número de un PR antes de get_pull_request. state: open (por defecto), closed o all. baseBranch filtra por rama destino (ej. release). limit entre 1 y 50. Es de solo lectura.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      state: z.enum(["open", "closed", "all"]).default("open"),
      baseBranch: z.string().default(""),
      limit: z.number().int().min(1).max(50).default(20),
    },
    async (args) => {
      const input = args as ListPullRequestsArgs;
      try {
        const list = await listPullRequests(
          octokit,
          readable,
          input.owner,
          input.repo,
          input.state,
          input.baseBranch,
          input.limit,
        );
        return textResult(list);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "get_pull_request_comments",
    "Lee la conversación de un Pull Request: comentarios generales, revisiones (aprobado, cambios pedidos) y comentarios en líneas de código, ordenados por fecha. Úsalo para saber qué pidieron probar o qué se discutió. Es de solo lectura.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
    },
    async (args) => {
      const input = args as PullRequestDiffArgs;
      try {
        const comments = await getPullRequestComments(octokit, readable, input.owner, input.repo, input.prNumber);
        return textResult(comments);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "get_pull_request",
    "Lee la descripción y los datos de un Pull Request: título, autor, estado, ramas y archivos modificados, sin el código. Úsalo antes de get_pull_request_diff para entender el cambio. Es de solo lectura.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
    },
    async (args) => {
      const input = args as PullRequestDiffArgs;
      try {
        const summary = await getPullRequest(octokit, readable, input.owner, input.repo, input.prNumber);
        return textResult(summary);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "list_files",
    "Lista las rutas de los archivos de una rama, incluidas las subcarpetas. Úsalo para localizar Page Objects y specs antes de get_file_content. directory limita a una carpeta (ej. tests/login) y suffix al final de la ruta (ej. .spec.ts). Es de solo lectura.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1),
      directory: z.string().default(""),
      suffix: z.string().default(""),
    },
    async (args) => {
      const input = args as ListFilesArgs;
      try {
        const files = await listFiles(
          octokit,
          readable,
          input.owner,
          input.repo,
          input.branch,
          input.directory,
          input.suffix,
        );
        return textResult(files);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "get_pull_request_diff",
    "Lee el diff unificado de un Pull Request. Úsalo para los PRs de Frontend y Backend. Omite archivos generados y binarios (lockfiles, imágenes, dist) y los nombra al principio. Es de solo lectura y no modifica ningún repositorio.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
    },
    async (args) => {
      const input = args as PullRequestDiffArgs;
      try {
        const diff = await getPullRequestDiff(octokit, readable, input.owner, input.repo, input.prNumber);
        return textResult(diff);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "get_file_content",
    "Lee un archivo de texto en una rama. Úsalo para Page Objects y specs. La ruta debe ser un archivo, no un directorio. Es de solo lectura.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      path: z.string().min(1),
      branch: z.string().min(1),
    },
    async (args) => {
      const input = args as FileContentArgs;
      try {
        const content = await getFileContent(
          octokit,
          readable,
          input.owner,
          input.repo,
          input.path,
          input.branch,
        );
        return textResult(content);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "create_branch",
    "Crea una rama en el repositorio Playwright a partir de baseBranch. Solo se permite el owner y el repo configurados. No reescribe una rama existente. Ejemplo de nombre: sync/pr-<frontend>-<backend>.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      baseBranch: z.string().min(1),
      newBranch: z.string().min(1),
    },
    async (args) => {
      const input = args as CreateBranchArgs;
      try {
        const ref = await createBranch(
          octokit,
          writable,
          input.owner,
          input.repo,
          input.baseBranch,
          input.newBranch,
        );
        return textResult(`Rama creada: ${ref}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "commit_file_changes",
    "Crea o actualiza un solo archivo y hace un commit en la rama indicada del repositorio Playwright. No se permite la rama principal: crea antes una con create_branch. El content es el archivo completo, no un parche. Una llamada por archivo.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1),
      path: z.string().min(1),
      content: z.string(),
      message: z.string().min(1),
    },
    async (args) => {
      const input = args as CommitFileArgs;
      try {
        const sha = await commitFileChanges(
          octokit,
          writable,
          input.owner,
          input.repo,
          input.branch,
          input.path,
          input.content,
          input.message,
        );
        return textResult(`Commit ${sha} en ${input.branch}:${input.path}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "create_pull_request",
    "Abre un Pull Request hacia baseBranch en el repositorio Playwright y devuelve su URL. El body debe llevar el dossier de triage. Solo se permite el owner y el repo configurados.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      title: z.string().min(1),
      body: z.string(),
      headBranch: z.string().min(1),
      baseBranch: z.string().min(1).default("main"),
    },
    async (args) => {
      const input = args as CreatePullRequestArgs;
      try {
        const url = await createPullRequest(
          octokit,
          writable,
          input.owner,
          input.repo,
          input.title,
          input.body,
          input.headBranch,
          input.baseBranch,
        );
        return textResult(url);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "get_qa_workflow",
    "Devuelve las reglas del flujo de sincronización de pruebas Playwright: doble corrida, triaje (nunca modificar regresiones), Healer con máximo 3 intentos, dossier del PR y aprobación humana. Llámalo antes de empezar a sincronizar pruebas. prs: los PRs que entregó el ingeniero QA (ej. frontend#12, backend#34). Es de solo lectura.",
    {
      prs: z.string().default(""),
    },
    async (args) => textResult(qaWorkflowText((args as WorkflowArgs).prs, writable, testsDir)),
  );

  register(
    "extract_ui_changes",
    "Lee el diff de un Pull Request y resume qué textos y selectores de UI quitó y agregó por archivo (aria-label, placeholder, data-testid, label, title, textos de botones, rutas). Devuelve removedTerms para usar con find_impacted_tests. Es extracción por patrones, no un parser completo. Es de solo lectura.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
    },
    async (args) => {
      const input = args as PullRequestDiffArgs;
      try {
        return textResult(await extractUiChanges(octokit, readable, input.owner, input.repo, input.prNumber));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "find_impacted_tests",
    `Busca textos en los archivos de una rama y devuelve archivo:línea de cada coincidencia. Úsalo con los removedTerms de extract_ui_changes para saber qué specs y Page Objects del repositorio Playwright se rompen. Distingue mayúsculas. directory por defecto ${testsDir}; extensions por defecto .ts y .json. Es de solo lectura.`,
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1).default("main"),
      terms: z.array(z.string()).min(1).max(40),
      directory: z.string().default(testsDir),
      extensions: z.array(z.string()).default([".ts", ".json"]),
    },
    async (args) => {
      const input = args as FindImpactedArgs;
      try {
        return textResult(
          await findImpactedTests(
            octokit,
            readable,
            input.owner,
            input.repo,
            input.branch,
            input.terms,
            input.directory,
            input.extensions,
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  register(
    "commit_files",
    "Crea o actualiza varios archivos en un solo commit en una rama del repositorio Playwright (máximo 50). No se permite la rama principal: crea antes una con create_branch. Cada content es el archivo completo, no un parche. Prefiérelo a commit_file_changes cuando cambias una prueba y su Page Object juntos.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1),
      files: z
        .array(z.object({ path: z.string().min(1), content: z.string() }))
        .min(1)
        .max(50),
      message: z.string().min(1),
    },
    async (args) => {
      const input = args as CommitFilesArgs;
      try {
        const sha = await commitFiles(
          octokit,
          writable,
          input.owner,
          input.repo,
          input.branch,
          input.files,
          input.message,
        );
        return textResult(`Commit ${sha} en ${input.branch} con ${input.files.length} archivo(s).`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // El mismo flujo como prompt MCP, para clientes que muestran prompts (por ejemplo, como comando).
  const registerPrompt = server.registerPrompt.bind(server) as unknown as (
    name: string,
    config: { title: string; description: string; argsSchema: Record<string, z.ZodTypeAny> },
    cb: (args: { prs?: string }) => { messages: { role: "user"; content: { type: "text"; text: string } }[] },
  ) => void;
  registerPrompt(
    "sincronizar_pruebas",
    {
      title: "Sincronizar pruebas Playwright con PRs",
      description: "Arranca el flujo de sincronización de pruebas para los PRs que ya validó QA.",
      argsSchema: { prs: z.string().optional() },
    },
    (args) => ({
      messages: [
        { role: "user", content: { type: "text", text: qaWorkflowText(args.prs ?? "", writable, testsDir) } },
      ],
    }),
  );

  return server;
}

/**
 * Arranca Express con el transporte SSE y el health check de Cloud Run.
 * Los timeouts de Node quedan en cero: el tope de la petición lo pone Cloud Run.
 */
function main(): void {
  let config;
  let port: number;
  try {
    config = loadConfig();
    port = readPort(process.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Configuración inválida.";
    console.error(message);
    process.exit(1);
  }

  const octokit = createOctokit(config.token);
  // Carpeta de las pruebas dentro del repositorio Playwright. En este repo de práctica viven en pruebas-playwright/tests.
  const testsDir = process.env.PLAYWRIGHT_TESTS_DIR?.trim().replace(/\/+$/, "") || "tests";
  const sessions = new Map<string, SSEServerTransport>();
  const app = express();
  let shuttingDown = false;

  app.use(
    cors({
      origin: "*",
      methods: ["GET", "POST"],
    }),
  );

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).send("OK");
  });

  // Todo lo que se registra después exige la clave. Va antes de leer el cuerpo de la petición.
  app.use(requireApiKey(config.apiKey));
  app.use(express.json({ limit: "8mb" }));

  app.get("/sse", async (_req: Request, res: Response) => {
    if (shuttingDown) {
      res.status(503).send("El servidor se está cerrando.");
      return;
    }
    try {
      const transport = new SSEServerTransport("/messages", res);
      const sessionId = transport.sessionId;
      sessions.set(sessionId, transport);
      transport.onclose = () => {
        sessions.delete(sessionId);
      };
      const server = createMcpServer(octokit, config.writable, config.readable, testsDir);
      await server.connect(transport);
    } catch (error) {
      console.error("No se pudo abrir la sesión SSE.", error);
      if (!res.headersSent) {
        res.status(500).send("No se pudo abrir la sesión SSE.");
      }
    }
  });

  app.post("/messages", async (req: Request, res: Response) => {
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
    if (!sessionId) {
      res.status(400).send("Falta sessionId.");
      return;
    }
    const transport = sessions.get(sessionId);
    if (!transport) {
      res.status(404).send("Sesión SSE no encontrada.");
      return;
    }
    try {
      await transport.handlePostMessage(req, res, req.body);
    } catch (error) {
      console.error("Error al procesar el mensaje MCP.", error);
      if (!res.headersSent) {
        res.status(500).send("Error al procesar el mensaje MCP.");
      }
    }
  });

  // Cloud Run necesita 0.0.0.0. En local, HOST=127.0.0.1 evita exponer el servidor a la red.
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const httpServer: Server = app.listen(port, host, () => {
    console.error(`${SERVER_NAME} escuchando en ${host}:${port}`);
  });
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 0;
  httpServer.timeout = 0;

  /**
   * Cierra las sesiones SSE y el HTTP server cuando Cloud Run envía SIGTERM.
   * @param signal Señal recibida.
   */
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.error(`Cerrando por ${signal}.`);
    for (const [sessionId, transport] of sessions) {
      try {
        await transport.close();
      } catch (error) {
        console.error(`No se pudo cerrar la sesión ${sessionId}.`, error);
      }
      sessions.delete(sessionId);
    }
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    process.exit(0);
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

main();
