import { expect, test } from "@playwright/test";
import { filterDiff } from "../src/githubClient.js";
import { qaWorkflowText, summarizeUiChanges } from "../src/qaFlow.js";

/** Diff como el del rediseño del login de diciembre 2026. */
const DIFF_REDISENO = `diff --git a/src/pages/Login.tsx b/src/pages/Login.tsx
--- a/src/pages/Login.tsx
+++ b/src/pages/Login.tsx
@@ -10,6 +10,6 @@
-      <Form.Item label="* Correo electrónico" name="email">
+      <Form.Item label="Correo electrónico" name="email">
       <Button type="primary">Continuar</Button>
diff --git a/src/pages/Home.tsx b/src/pages/Home.tsx
--- a/src/pages/Home.tsx
+++ b/src/pages/Home.tsx
@@ -1,2 +1,2 @@
-      <h1>Bienvenido a Enersinc</h1>
+      <p>Julius está listo para ayudarte a explorar tu operación.</p>
`;

test.describe("extract_ui_changes: textos de pantalla que cambió un PR", () => {
  test("detecta el campo de correo sin asterisco", () => {
    const login = summarizeUiChanges(DIFF_REDISENO).find((f) => f.path === "src/pages/Login.tsx");
    expect(login?.removed).toContainEqual({ kind: "label", value: "* Correo electrónico" });
    expect(login?.added).toContainEqual({ kind: "label", value: "Correo electrónico" });
  });

  test("detecta el saludo viejo del tablero", () => {
    const home = summarizeUiChanges(DIFF_REDISENO).find((f) => f.path === "src/pages/Home.tsx");
    expect(home?.removed).toContainEqual({ kind: "texto", value: "Bienvenido a Enersinc" });
  });

  test("ignora un texto que solo se movió de línea", () => {
    const diff = `diff --git a/x.tsx b/x.tsx
-      <Button>Guardar</Button>
+        <Button>Guardar</Button>
`;
    expect(summarizeUiChanges(diff)).toEqual([]);
  });

  test("detecta placeholders, data-testid y rutas", () => {
    const diff = `diff --git a/x.tsx b/x.tsx
-  <Input placeholder="Buscar" data-testid="buscar-viejo" />
-  { path: '/registro/empresas' }
+  <Input placeholder="Buscar empresa" data-testid="buscar-empresa" />
+  { path: '/registro/clientes' }
`;
    const removed = summarizeUiChanges(diff)[0].removed.map((v) => v.value);
    expect(removed).toEqual(expect.arrayContaining(["Buscar", "buscar-viejo", "/registro/empresas"]));
  });
});

test.describe("Filtro del diff: archivos que no ayudan a las pruebas", () => {
  const diff = `diff --git a/package-lock.json b/package-lock.json
+ mucho texto
diff --git a/src/logo.png b/src/logo.png
Binary files differ
diff --git a/src/App.tsx b/src/App.tsx
+ <h1>Hola</h1>
`;

  test("omite lockfiles e imágenes y los nombra al principio", () => {
    const out = filterDiff(diff);
    expect(out.startsWith("[Archivos modificados sin diff")).toBe(true);
    expect(out).toContain("- package-lock.json");
    expect(out).toContain("- src/logo.png");
  });

  test("conserva el código de la aplicación", () => {
    expect(filterDiff(diff)).toContain("diff --git a/src/App.tsx b/src/App.tsx");
    expect(filterDiff(diff)).not.toContain("mucho texto");
  });
});

test.describe("Reglas del flujo de Sebastian (get_qa_workflow)", () => {
  const text = qaWorkflowText("etrm_front#3003", { owner: "btoro-enersinc", repo: "QA-Github-MCP" }, "pruebas-playwright/tests");

  test("incluye los PRs, el repo y la carpeta de pruebas", () => {
    expect(text).toContain("etrm_front#3003");
    expect(text).toContain("btoro-enersinc/QA-Github-MCP");
    expect(text).toContain("pruebas-playwright/tests");
  });

  test("mantiene las reglas clave", () => {
    expect(text).toContain("Doble corrida basal");
    expect(text).toContain("PROHIBIDO modificar esa prueba");
    expect(text).toContain("máximo 3 intentos");
    expect(text).toContain("El agente nunca fusiona");
  });

  test("sin PRs, pide al ingeniero QA que los entregue", () => {
    expect(qaWorkflowText("", { owner: "a", repo: "b" })).toContain("Pide al ingeniero QA los números de los Pull Requests");
  });
});
