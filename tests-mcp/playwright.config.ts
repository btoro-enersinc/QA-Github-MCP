import { defineConfig } from "@playwright/test";

/**
 * Pruebas del servidor MCP. No abren navegador, no llaman a GitHub ni a QA:
 * revisan las protecciones y la lógica del código en src/.
 */
export default defineConfig({
  testDir: ".",
  testMatch: /.*\.test\.ts$/,
  fullyParallel: true,
  reporter: [["list"]],
  projects: [{ name: "mcp" }],
});
