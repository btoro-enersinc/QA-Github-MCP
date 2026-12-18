import { test as base, Browser, BrowserContext, Fixtures, Page, TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { captureSessionCookieHeader, logoutViaApi } from './api-logout';
import { SESSION_FAILSAFE_TIMEOUT_MS } from './timeouts';
import { loginViaUi } from './ui-login';

type SessionSnapshot = {
  cookieHeader: string;
};

type WorkerFixtures = {
  sharedAuthenticatedContext: BrowserContext | null;
  sessionSnapshot: SessionSnapshot;
};

type SessionTestFixtures = {
  sessionFailsafe: void;
};

/**
 * Indica si el proyecto de Playwright debe reutilizar un contexto de navegador autenticado.
 *
 * @param projectName - Nombre del proyecto de Playwright (worker o test info).
 */
export function usesSharedSession(projectName: string): boolean {
  return !projectName.startsWith('setup-') && !projectName.endsWith('-unauth');
}

/**
 * Indica si el test terminó con un resultado distinto al esperado (fallo, timeout o interrupción).
 *
 * @param testInfo - Información del test de Playwright tras la ejecución.
 * @returns `true` si conviene disparar el failsafe de sesión.
 */
function testDidNotMeetExpectation(testInfo: TestInfo): boolean {
  return testInfo.status !== 'skipped' && testInfo.status !== testInfo.expectedStatus;
}

/**
 * Ruta de la sesión guardada a mano con `scripts/guardar-sesion-manual.cjs`, si se pidió usarla.
 * Se activa con `SAVED_SESSION=1`. Así se corren las pruebas sin poner la contraseña en `.env`.
 *
 * @returns Ruta del archivo de sesión, o `undefined` para iniciar sesión por la UI.
 */
function savedSessionPath(): string | undefined {
  if (process.env.SAVED_SESSION !== '1') {
    return undefined;
  }
  const file = path.join(__dirname, '..', '..', 'playwright', '.auth', `${process.env.TEST_TENANT ?? 'emug'}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(`SAVED_SESSION=1 pero no existe ${file}. Corre antes scripts/guardar-sesion-manual.cjs.`);
  }
  return file;
}

/**
 * Crea un contexto de navegador con los mismos valores por defecto que `use` en playwright.config.
 *
 * @param browser - Navegador de Playwright usado para abrir el contexto compartido.
 * @param storageState - Sesión guardada que se carga en el contexto, si la hay.
 */
async function createAuthenticatedContext(browser: Browser, storageState?: string): Promise<BrowserContext> {
  return browser.newContext({
    baseURL: process.env.BASE_URL,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: {
      'QA-Bypass-Token': process.env.TOKEN_BYPASS || '',
    },
    storageState,
  });
}

/**
 * Devuelve la primera página abierta del contexto o crea una si no hay ninguna.
 *
 * @param context - Contexto autenticado compartido.
 */
async function getOrCreateSharedPage(context: BrowserContext): Promise<Page> {
  const openPage = context.pages().find((candidate) => !candidate.isClosed());
  return openPage ?? context.newPage();
}

/**
 * Invalida la sesión del servidor tras un fallo, limpia cookies del contexto y vuelve a entrar
 * para que retries o el siguiente spec del worker no hereden tokens muertos.
 *
 * @param context - Contexto autenticado compartido del worker.
 * @param snapshot - Tokens capturados tras el último login exitoso.
 */
async function recoverSharedSessionAfterFailure(
  context: BrowserContext,
  snapshot: SessionSnapshot,
): Promise<void> {
  await logoutViaApi(context, snapshot.cookieHeader);

  try {
    await context.clearCookies();
  } catch (error) {
    console.warn('[logout] no se pudieron borrar cookies del contexto:', error);
  }

  const page = await getOrCreateSharedPage(context);
  try {
    await loginViaUi(page);
  } finally {
    snapshot.cookieHeader = await captureSessionCookieHeader(context);
  }
}

/**
 * Extiende los fixtures del tenant con un contexto autenticado de alcance worker.
 * Los proyectos autenticados inician sesión una vez por worker; los proyectos unauth y setup
 * conservan el aislamiento por test de Playwright.
 * Si un test autenticado falla, un fixture automático cierra la sesión en el servidor y
 * vuelve a entrar para no envenenar el resto del worker.
 *
 * @param tenantFixtures - Fixtures específicos del tenant (p. ej. dashboardPage).
 */
export function extendWithSharedSession<Extra extends object>(
  tenantFixtures: Fixtures<Extra, {}, Extra, {}>,
) {
  return base
    .extend<Extra, WorkerFixtures>(tenantFixtures)
    .extend<SessionTestFixtures, WorkerFixtures>({
      sessionSnapshot: [
        async ({}, use) => {
          await use({ cookieHeader: '' });
        },
        { scope: 'worker' },
      ],

      sharedAuthenticatedContext: [
        async ({ browser, sessionSnapshot }, use, workerInfo) => {
          if (!usesSharedSession(workerInfo.project.name)) {
            await use(null);
            return;
          }

          const saved = savedSessionPath();
          const context = await createAuthenticatedContext(browser, saved);
          const page = await context.newPage();

          if (saved) {
            // Sesión iniciada a mano: no se vuelve a entrar ni se cierra al final, para poder reutilizarla.
            await use(context);
            await context.close();
            return;
          }

          await loginViaUi(page);
          sessionSnapshot.cookieHeader = await captureSessionCookieHeader(context);

          await use(context);
          try {
            await logoutViaApi(context, sessionSnapshot.cookieHeader);
          } finally {
            await context.close();
          }
        },
        { scope: 'worker' },
      ],

      sessionFailsafe: [
        async ({ sharedAuthenticatedContext, sessionSnapshot }, use, testInfo) => {
          await use();

          // Con sesión guardada no hay contraseña para volver a entrar: se conserva la sesión.
          if (!sharedAuthenticatedContext || !testDidNotMeetExpectation(testInfo) || savedSessionPath()) {
            return;
          }

          await recoverSharedSessionAfterFailure(sharedAuthenticatedContext, sessionSnapshot);
        },
        { auto: true, timeout: SESSION_FAILSAFE_TIMEOUT_MS },
      ],

      context: async ({ context, sharedAuthenticatedContext }, use, testInfo) => {
        if (usesSharedSession(testInfo.project.name) && sharedAuthenticatedContext) {
          await use(sharedAuthenticatedContext);
          return;
        }

        await use(context);
      },

      page: async ({ page, context, sharedAuthenticatedContext }, use, testInfo) => {
        if (usesSharedSession(testInfo.project.name) && sharedAuthenticatedContext) {
          await use(await getOrCreateSharedPage(context));
          return;
        }

        await use(page);
      },
    });
}
