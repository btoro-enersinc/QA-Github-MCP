// plan: specs/initial-email-authorization.plan.md
// semilla: tests/auth.setup.ts

import { test, expect } from '@playwright/test';
import { entryUrl } from '../../../../../support/urls';
import { INVALID_EMAIL } from '../../../../../support/env';

test.describe('Autorización por correo electrónico', () => {
  test('Autorización de correo fallida (usuario no registrado)', async ({ page }) => {
    await page.goto(entryUrl());
    await expect(page.getByRole('textbox', { name: 'Correo electrónico' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continuar' })).toBeVisible();

    await page.getByRole('textbox', { name: 'Correo electrónico' }).fill(INVALID_EMAIL);
    await expect(page.getByText('El correo no tiene un formato válido')).not.toBeVisible();

    await page.getByRole('button', { name: 'Continuar' }).click();
    await expect(page.getByRole('textbox', { name: 'Nombre de usuario' })).not.toBeVisible();
    // Desde el rediseño del login no hay título «Error»: el aviso sale en el formulario y en una notificación.
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Usuario no registrado.');
    await expect(page.getByRole('button', { name: 'Close' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Correo electrónico' })).toBeVisible();

    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('textbox', { name: 'Correo electrónico' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Close' })).not.toBeVisible();
  });
});
