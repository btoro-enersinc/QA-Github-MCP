import { BrowserContext, request } from '@playwright/test';
import { BASE_URL } from './env';
import { logoutUrl } from './urls';

const SESSION_COOKIE_NAMES = new Set(['access_token', 'refresh_token']);

/**
 * Serializa `access_token` y `refresh_token` para la cabecera `Cookie`.
 *
 * @param cookies - Cookies del contexto o de un snapshot previo.
 * @returns Cabecera Cookie con los tokens de sesión, o cadena vacía.
 */
export function formatSessionCookieHeader(
  cookies: ReadonlyArray<{ name: string; value: string }>,
): string {
  return cookies
    .filter((cookie) => SESSION_COOKIE_NAMES.has(cookie.name))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

/**
 * Lee `access_token` y `refresh_token` del contexto.
 * Devuelve cadena vacía si el contexto ya está cerrado o no responde.
 *
 * @param context - Contexto de Playwright con sesión autenticada.
 * @returns Cabecera Cookie con los tokens de sesión, o cadena vacía.
 */
export async function captureSessionCookieHeader(context: BrowserContext): Promise<string> {
  try {
    return formatSessionCookieHeader(await context.cookies());
  } catch {
    return '';
  }
}

/**
 * Cierra la sesión del servidor con POST `api-token-logout/` usando un `APIRequestContext`
 * independiente del navegador. Sirve cuando el `BrowserContext` ya está cerrado o roto.
 * No lanza si el logout falla, para no enmascarar el fallo original del test.
 *
 * @param cookieHeader - Cabecera Cookie con `access_token` y `refresh_token`.
 */
export async function logoutWithCookieHeader(cookieHeader: string): Promise<void> {
  if (!cookieHeader) {
    console.warn('[logout] sin cookies de sesión; se omite POST api-token-logout/');
    return;
  }

  const api = await request.newContext({
    baseURL: BASE_URL,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: {
      'QA-Bypass-Token': process.env.TOKEN_BYPASS || '',
    },
  });

  try {
    const response = await api.post(logoutUrl(), {
      headers: {
        Cookie: cookieHeader,
      },
    });

    if (!response.ok()) {
      console.warn(`[logout] POST api-token-logout/ → HTTP ${response.status()}`);
    }
  } catch (error) {
    console.warn('[logout] POST api-token-logout/ failed:', error);
  } finally {
    await api.dispose();
  }
}

/**
 * Cierra la sesión del servidor con POST `api-token-logout/`.
 * Prefiere las cookies vivas del contexto y, si no se pueden leer, usa el snapshot.
 *
 * @param context - Contexto de Playwright con sesión autenticada.
 * @param cookieHeaderFallback - Tokens capturados tras el login, por si el contexto ya no responde.
 */
export async function logoutViaApi(
  context: BrowserContext,
  cookieHeaderFallback = '',
): Promise<void> {
  const cookieHeader = (await captureSessionCookieHeader(context)) || cookieHeaderFallback;
  await logoutWithCookieHeader(cookieHeader);
}
