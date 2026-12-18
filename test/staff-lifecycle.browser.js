import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

function runAdmin(args, { input } = {}) {
  return spawnSync(process.execPath, ['tools/partner-admin.js', ...args], {
    input,
    encoding: 'utf8',
  });
}

test('Właściciel z CLI zarządza statusem, resetem hasła i dezaktywacją Pracownika obsługi w panelu /staff', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-staff-browser-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');

  assert.equal(runAdmin([
    'upsert-partner',
    '--database', databasePath,
    '--partner', 'tatry-bikes',
    '--legal-name', 'Tatry Bikes sp. z o.o.',
    '--address', 'ul. Krupówki 10, 34-500 Zakopane',
    '--nip', '1234567890',
  ]).status, 0);
  assert.equal(runAdmin([
    'add-owner',
    '--database', databasePath,
    '--partner', 'tatry-bikes',
    '--username', 'szef',
    '--password-stdin',
  ], { input: 'owner-tatry-secret-12\n' }).status, 0);

  const app = await startTestApp(t, { databasePath, allowBasicAuth: false, staffPassword: undefined });
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  ownerPage.setDefaultTimeout(4000);

  await ownerPage.goto(app.origin + '/staff?view=operations');
  await ownerPage.getByLabel('Identyfikator wypożyczalni').fill('tatry-bikes');
  await ownerPage.getByLabel('Login', { exact: true }).fill('szef');
  await ownerPage.getByLabel('Hasło', { exact: true }).fill('owner-tatry-secret-12');
  await ownerPage.getByRole('button', { name: 'Zaloguj' }).click();
  await ownerPage.locator('#session-identity').getByText('tatry-bikes · szef').waitFor();

  await ownerPage.getByLabel('Nazwa nowego punktu').fill('Punkt Centrum');
  await ownerPage.getByRole('button', { name: 'Dodaj punkt' }).click();
  await ownerPage.getByText('Dodano punkt.').waitFor();

  await ownerPage.getByLabel('Login pracownika').fill('anna');
  await ownerPage.getByLabel('Hasło początkowe').fill('anna-initial-secret-12');
  await ownerPage.getByRole('button', { name: 'Dodaj pracownika' }).click();
  await ownerPage.getByText('Dodano pracownika.').waitFor();

  await ownerPage.getByLabel('Przypisz do punktu').check();
  await ownerPage.getByRole('button', { name: 'Zapisz uprawnienia' }).click();
  await ownerPage.getByText('Zapisano uprawnienia.').waitFor();

  const annaRow = ownerPage.locator('#member-rows tr', { hasText: 'anna' });
  await annaRow.getByText('Aktywny').waitFor();

  // Pracownik anna loguje się w oddzielnym kontekście przeglądarki
  const staffContext = await browser.newContext();
  const staffPage = await staffContext.newPage();
  staffPage.setDefaultTimeout(4000);

  await staffPage.goto(app.origin + '/staff');
  await staffPage.getByLabel('Identyfikator wypożyczalni').fill('tatry-bikes');
  await staffPage.getByLabel('Login', { exact: true }).fill('anna');
  await staffPage.getByLabel('Hasło', { exact: true }).fill('anna-initial-secret-12');
  await staffPage.getByRole('button', { name: 'Zaloguj' }).click();
  await staffPage.locator('#session-identity').getByText('tatry-bikes · anna').waitFor();
  await staffPage.locator('#staff-shop').waitFor();
  assert.deepEqual(
    await staffPage.locator('#staff-shop option').allTextContents(),
    ['Punkt Centrum'],
  );

  // Właściciel resetuje hasło pracownika anna
  await ownerPage.getByLabel('Pracownik do resetu hasła').selectOption('anna');
  await ownerPage.getByLabel('Nowe hasło pracownika').fill('anna-rotated-secret-12');
  await ownerPage.getByRole('button', { name: 'Zresetuj hasło' }).click();
  await ownerPage.getByText('Zresetowano hasło pracownika.').waitFor();

  // Sesja pracownika została unieważniona, stare hasło nie działa, nowe loguje
  await staffPage.reload();
  await staffPage.getByLabel('Identyfikator wypożyczalni').waitFor();
  await staffPage.getByLabel('Identyfikator wypożyczalni').fill('tatry-bikes');
  await staffPage.getByLabel('Login', { exact: true }).fill('anna');
  await staffPage.getByLabel('Hasło', { exact: true }).fill('anna-initial-secret-12');
  await staffPage.getByRole('button', { name: 'Zaloguj' }).click();
  await staffPage.locator('#login-error').waitFor();

  await staffPage.getByLabel('Hasło', { exact: true }).fill('anna-rotated-secret-12');
  await staffPage.getByRole('button', { name: 'Zaloguj' }).click();
  await staffPage.locator('#session-identity').getByText('tatry-bikes · anna').waitFor();

  // Właściciel dezaktywuje konto anna
  await annaRow.getByRole('button', { name: 'Dezaktywuj' }).click();
  await ownerPage.getByText('Dezaktywowano konto pracownika.').waitFor();
  await annaRow.getByText('Dezaktywowany').waitFor();

  await staffPage.reload();
  await staffPage.getByLabel('Identyfikator wypożyczalni').waitFor();
  await staffPage.getByLabel('Identyfikator wypożyczalni').fill('tatry-bikes');
  await staffPage.getByLabel('Login', { exact: true }).fill('anna');
  await staffPage.getByLabel('Hasło', { exact: true }).fill('anna-rotated-secret-12');
  await staffPage.getByRole('button', { name: 'Zaloguj' }).click();
  await staffPage.locator('#login-error').waitFor();

  // Właściciel ponownie aktywuje konto anna
  await annaRow.getByRole('button', { name: 'Aktywuj' }).click();
  await ownerPage.getByText('Aktywowano konto pracownika.').waitFor();
  await annaRow.getByText('Aktywny').waitFor();

  await staffPage.getByRole('button', { name: 'Zaloguj' }).click();
  await staffPage.locator('#session-identity').getByText('tatry-bikes · anna').waitFor();
  await staffPage.locator('#staff-shop').waitFor();
  assert.deepEqual(
    await staffPage.locator('#staff-shop option').allTextContents(),
    ['Punkt Centrum'],
  );
});
