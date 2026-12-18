import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

test('Logowanie formularzem, tożsamość sesji, wylogowanie w /staff i /staff/owner-dashboard oraz izolacja Partnerów i ról', async (t) => {
  const app = await startTestApp(t, {
    allowBasicAuth: false,
    staffPassword: undefined,
    demoOwners: [
      { partnerId: 'partner-a', username: 'szef', password: 'owner-a-password-123' },
      { partnerId: 'partner-b', username: 'szef', password: 'owner-b-password-123' },
    ],
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());

  const ownerContext = await browser.newContext();
  const page = await ownerContext.newPage();
  page.setDefaultTimeout(4000);

  // Niezalogowane wejście na /staff prezentuje formularz logowania bez Basic Auth
  const staffResp = await page.goto(app.origin + '/staff');
  assert.equal(staffResp.status(), 200);
  assert.equal(staffResp.headers()['www-authenticate'], undefined);
  await page.getByLabel('Identyfikator wypożyczalni').waitFor();

  // Błędne logowanie zwraca jednolity komunikat odmowy
  await page.getByLabel('Identyfikator wypożyczalni').fill('partner-a');
  await page.getByLabel('Login', { exact: true }).fill('szef');
  await page.getByLabel('Hasło', { exact: true }).fill('zle-haslo-testowe');
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await page.locator('#login-error').waitFor();

  // Poprawne logowanie właściciela partner-a
  await page.getByLabel('Hasło', { exact: true }).fill('owner-a-password-123');
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await page.locator('#session-identity').getByText('partner-a · szef').waitFor();

  const cookies = await ownerContext.cookies(app.origin);
  const sessionCookie = cookies.find(({ name }) => name === 'staff_session');
  assert.ok(sessionCookie);
  assert.equal(sessionCookie.httpOnly, true);
  assert.equal(sessionCookie.sameSite, 'Lax');

  await page.getByRole('link', { name: 'Rezerwacje punktu' }).click();

  // Właściciel tworzy punkt i pracownika anna w panelu
  await page.getByLabel('Nazwa nowego punktu').fill('Punkt A');
  await page.getByRole('button', { name: 'Dodaj punkt' }).click();
  await page.getByText('Dodano punkt.').waitFor();

  await page.getByLabel('Login pracownika').fill('anna');
  await page.getByLabel('Hasło początkowe').fill('anna-a-password-123');
  await page.getByRole('button', { name: 'Dodaj pracownika' }).click();
  await page.getByText('Dodano pracownika.').waitFor();

  // Przejście do Panelu właściciela i wylogowanie z niego
  await page.getByRole('link', { name: 'Wyniki Partnera' }).click();
  await page.getByRole('heading', { name: 'Wyniki Partnera' }).waitFor();
  await page.locator('#session-identity').getByText('partner-a · szef').waitFor();
  await page.getByRole('button', { name: 'Wyloguj' }).click();
  await page.getByLabel('Identyfikator wypożyczalni').waitFor();

  await page.reload();
  await page.getByLabel('Identyfikator wypożyczalni').waitFor();

  // Drugi Partner z tym samym loginem szef loguje się bezpośrednio na /staff/owner-dashboard
  await page.getByLabel('Identyfikator wypożyczalni').fill('partner-b');
  await page.getByLabel('Login', { exact: true }).fill('szef');
  await page.getByLabel('Hasło', { exact: true }).fill('owner-b-password-123');
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await page.locator('#session-identity').getByText('partner-b · szef').waitFor();
  await page.getByRole('heading', { name: 'Wyniki Partnera' }).waitFor();
  assert.equal(await page.getByLabel('Punkt', { exact: true }).locator('option').count(), 1);
  await page.getByRole('button', { name: 'Wyloguj' }).click();
  await page.getByLabel('Identyfikator wypożyczalni').waitFor();

  // Logowanie pracownika anna na /staff, wylogowanie oraz 403 na /staff/owner-dashboard
  await page.goto(app.origin + '/staff');
  await page.getByLabel('Identyfikator wypożyczalni').fill('partner-a');
  await page.getByLabel('Login', { exact: true }).fill('anna');
  await page.getByLabel('Hasło', { exact: true }).fill('anna-a-password-123');
  await page.getByRole('button', { name: 'Zaloguj' }).click();
  await page.locator('#session-identity').getByText('partner-a · anna').waitFor();
  await page.getByText('Brak przypisanych punktów.').waitFor();
  assert.equal(await page.getByRole('link', { name: 'Wyniki Partnera' }).count(), 0);

  const forbiddenDashboard = await page.goto(app.origin + '/staff/owner-dashboard');
  assert.equal(forbiddenDashboard.status(), 403);

  await page.goto(app.origin + '/staff');
  await page.locator('#session-identity').getByText('partner-a · anna').waitFor();
  await page.getByRole('button', { name: 'Wyloguj' }).click();
  await page.getByLabel('Identyfikator wypożyczalni').waitFor();
  await page.reload();
  await page.getByLabel('Identyfikator wypożyczalni').waitFor();
});
