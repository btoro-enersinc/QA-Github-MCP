/**
 * Abre un navegador de Playwright en QA para que una persona inicie sesión a mano
 * y guarda la sesión en playwright/.auth/<tenant>.json (ignorado por Git).
 * Las pruebas autenticadas usan ese archivo si SAVED_SESSION=1, sin pedir contraseña.
 *
 * Uso: node scripts/guardar-sesion-manual.cjs
 */
const path = require('node:path');
const fs = require('node:fs');
const dotenv = require('dotenv');
const { chromium } = require('@playwright/test');

dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

/** Espera máxima para que la persona termine de iniciar sesión: 10 minutos. */
const LOGIN_WAIT_MS = 10 * 60 * 1000;

/**
 * Lanza el navegador, espera el menú lateral autenticado y guarda cookies y almacenamiento.
 */
async function main() {
  const tenant = process.env.TEST_TENANT || 'emug';
  const out = path.join(__dirname, '..', 'playwright', '.auth', `${tenant}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    baseURL: process.env.BASE_URL,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'QA-Bypass-Token': process.env.TOKEN_BYPASS || '' },
    viewport: null,
  });
  const page = await context.newPage();
  await page.goto(process.env.BASE_URL || '/');

  console.log(`Inicia sesión en la ventana con el usuario de ${tenant}. Espero hasta 10 minutos...`);
  await page.getByRole('menuitem', { name: 'Inicio' }).waitFor({ state: 'visible', timeout: LOGIN_WAIT_MS });
  // Deja que la aplicación termine de guardar sus tokens.
  await page.waitForTimeout(3000);

  await context.storageState({ path: out });
  console.log(`Sesión guardada en ${out}`);
  await browser.close();
}

main().catch((error) => {
  console.error('No se pudo guardar la sesión:', error.message);
  process.exit(1);
});
