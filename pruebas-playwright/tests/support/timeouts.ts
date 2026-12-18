/**
 * Tiempos de espera compartidos para UI lenta o entre navegadores (QA, WebKit, etc.).
 */
export const DASHBOARD_LOAD_TIMEOUT_MS = 15_000;

/**
 * Tiempo máximo tras «Continuar» en el paso de correo, mientras la app muestra
 * «Verificando correo...» hasta que la vista de contraseña queda interactiva.
 */
export const CREDENTIALS_VIEW_TIMEOUT_MS = 10_000;

/**
 * Tiempo del fixture failsafe tras un test fallido: POST de logout, limpieza de
 * cookies y un login por UI para que el worker (retries o el siguiente spec) siga autenticado.
 */
export const SESSION_FAILSAFE_TIMEOUT_MS = 60_000;
