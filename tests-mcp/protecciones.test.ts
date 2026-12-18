import { expect, test } from "@playwright/test";
import type { Octokit } from "@octokit/rest";
import {
  assertCommitBranch,
  assertReadableRepo,
  assertWritableRepo,
  loadConfig,
} from "../src/githubClient.js";
import { commitFiles } from "../src/qaFlow.js";
import { requireApiKey } from "../src/auth.js";

const MIO = { owner: "btoro-enersinc", repo: "QA-Github-MCP" };
const ENERSINC = { owner: "enersinc", repo: "QA-Pruebas-Playwright" };

/**
 * Cliente de GitHub falso: solo responde cuál es la rama por defecto.
 * Si una prueba intenta escribir de verdad, falla.
 */
function fakeOctokit(defaultBranch = "main"): Octokit {
  return {
    rest: {
      repos: { get: async () => ({ data: { default_branch: defaultBranch } }) },
      git: new Proxy({}, { get: () => () => Promise.reject(new Error("La prueba intentó escribir en GitHub")) }),
    },
  } as unknown as Octokit;
}

test.describe("Escritura solo en el repo permitido", () => {
  test("permite el repo configurado", () => {
    expect(() => assertWritableRepo(MIO, MIO)).not.toThrow();
  });

  test("rechaza el repo de Enersinc", () => {
    expect(() => assertWritableRepo(ENERSINC, MIO)).toThrow(/Escritura prohibida en enersinc\/QA-Pruebas-Playwright/);
  });

  test("commit_files rechaza otro repo antes de tocar GitHub", async () => {
    await expect(
      commitFiles(fakeOctokit(), MIO, ENERSINC.owner, ENERSINC.repo, "rama", [{ path: "a.ts", content: "" }], "msg"),
    ).rejects.toThrow(/Escritura prohibida/);
  });
});

test.describe("Nunca commits directos en la rama principal", () => {
  for (const branch of ["main", "master", "refs/heads/main", " main "]) {
    test(`rechaza «${branch}»`, async () => {
      await expect(assertCommitBranch(fakeOctokit(), MIO, branch)).rejects.toThrow(/Commit prohibido/);
    });
  }

  test("rechaza la rama por defecto aunque no se llame main", async () => {
    await expect(assertCommitBranch(fakeOctokit("develop"), MIO, "develop")).rejects.toThrow(/Commit prohibido/);
  });

  test("permite una rama de trabajo", async () => {
    await expect(assertCommitBranch(fakeOctokit(), MIO, "sync/pr-12-34")).resolves.toBeUndefined();
  });

  test("commit_files rechaza main", async () => {
    await expect(
      commitFiles(fakeOctokit(), MIO, MIO.owner, MIO.repo, "main", [{ path: "a.ts", content: "" }], "msg"),
    ).rejects.toThrow(/Commit prohibido/);
  });
});

test.describe("commit_files valida las rutas", () => {
  for (const path of ["../fuera.ts", "/absoluta.ts", ".git/config", "a//b.ts"]) {
    test(`rechaza la ruta «${path}»`, async () => {
      await expect(
        commitFiles(fakeOctokit(), MIO, MIO.owner, MIO.repo, "sync/x", [{ path, content: "" }], "msg"),
      ).rejects.toThrow(/Ruta no permitida/);
    });
  }

  test("rechaza rutas repetidas", async () => {
    const files = [
      { path: "a.ts", content: "1" },
      { path: "a.ts", content: "2" },
    ];
    await expect(commitFiles(fakeOctokit(), MIO, MIO.owner, MIO.repo, "sync/x", files, "msg")).rejects.toThrow(
      /repetidas/,
    );
  });

  test("rechaza un commit vacío", async () => {
    await expect(commitFiles(fakeOctokit(), MIO, MIO.owner, MIO.repo, "sync/x", [], "msg")).rejects.toThrow(
      /entre 1 y 50/,
    );
  });
});

test.describe("Lectura solo de repos de la lista", () => {
  test("permite un repo de la lista", () => {
    expect(() => assertReadableRepo(MIO, [MIO])).not.toThrow();
  });

  test("rechaza un repo fuera de la lista", () => {
    expect(() => assertReadableRepo(ENERSINC, [MIO])).toThrow(/Lectura prohibida/);
  });
});

test.describe("Configuración del .env", () => {
  const base = {
    GITHUB_PERSONAL_ACCESS_TOKEN: "token-falso",
    MCP_API_KEY: "x".repeat(32),
    PLAYWRIGHT_GITHUB_OWNER: MIO.owner,
    PLAYWRIGHT_GITHUB_REPO: MIO.repo,
  };

  test("carga una configuración válida y el repo de escritura también se puede leer", () => {
    const config = loadConfig({ ...base, READABLE_GITHUB_REPOS: "enersinc/etrm_front, enersinc/etrm_back" });
    expect(config.readable).toEqual([MIO, { owner: "enersinc", repo: "etrm_front" }, { owner: "enersinc", repo: "etrm_back" }]);
  });

  test("exige una clave MCP de al menos 32 caracteres", () => {
    expect(() => loadConfig({ ...base, MCP_API_KEY: "corta" })).toThrow(/al menos 32/);
  });

  test("exige el token de GitHub", () => {
    expect(() => loadConfig({ ...base, GITHUB_PERSONAL_ACCESS_TOKEN: "" })).toThrow(/GITHUB_PERSONAL_ACCESS_TOKEN/);
  });

  test("rechaza una lista de repos mal escrita", () => {
    expect(() => loadConfig({ ...base, READABLE_GITHUB_REPOS: "solo-un-nombre" })).toThrow(/owner\/repo/);
  });
});

test.describe("Clave de acceso al servidor (X-API-Key)", () => {
  const KEY = "k".repeat(40);

  /** Ejecuta el middleware con unas cabeceras y devuelve el estado HTTP (200 si dejó pasar). */
  function call(headers: Record<string, string>): number {
    let status = 200;
    const req = { get: (name: string) => headers[name.toLowerCase()] };
    const res = {
      status(code: number) {
        status = code;
        return { send: () => undefined };
      },
    };
    requireApiKey(KEY)(req as never, res as never, () => undefined);
    return status;
  }

  test("deja pasar con la clave correcta en X-API-Key", () => {
    expect(call({ "x-api-key": KEY })).toBe(200);
  });

  test("deja pasar con Authorization: Bearer", () => {
    expect(call({ authorization: `Bearer ${KEY}` })).toBe(200);
  });

  test("rechaza sin clave", () => {
    expect(call({})).toBe(401);
  });

  test("rechaza una clave incorrecta", () => {
    expect(call({ "x-api-key": "otra-clave" })).toBe(401);
  });
});
