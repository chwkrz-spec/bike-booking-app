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

test('Właściciel zarządza kontem i uprawnieniami Pracownika obsługi w dwóch punktach z Planu dnia', async (t) => {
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

  await ownerPage.getByLabel('Nazwa nowego punktu').fill('Punkt Zachód');
  await ownerPage.getByRole('button', { name: 'Dodaj punkt' }).click();
  await ownerPage.getByLabel('Punkt', { exact: true }).locator('option', { hasText: 'Punkt Zachód' }).waitFor({ state: 'attached' });

  await ownerPage.getByRole('link', { name: 'Plan dnia' }).click();
  const dayShop = ownerPage.getByLabel('Punkt', { exact: true });
  await dayShop.selectOption({ label: 'Punkt Zachód' });
  await ownerPage.getByText('Brak odbiorów i przyjęć.').waitFor();
  await ownerPage.getByRole('navigation', { name: 'Menu właściciela' }).getByRole('link', { name: 'Pracownicy' }).click();
  await ownerPage.getByRole('heading', { name: 'Pracownicy' }).waitFor();
  assert.equal(await ownerPage.getByRole('heading', { name: 'Rezerwacje punktu' }).count(), 0);

  await ownerPage.getByLabel('Login pracownika').fill('anna');
  await ownerPage.getByLabel('Hasło początkowe').fill('anna-initial-secret-12');
  await ownerPage.getByRole('button', { name: 'Dodaj pracownika' }).click();
  await ownerPage.getByText('Dodano pracownika.').waitFor();

  const assignedShop = ownerPage.getByLabel('Przypisany punkt');
  const assigned = ownerPage.getByLabel('Przypisz do punktu');
  const canRefund = ownerPage.getByLabel('Może zatwierdzać zwroty');
  const saveAssignment = ownerPage.getByRole('button', { name: 'Zapisz uprawnienia' });
  await assignedShop.selectOption({ label: 'Punkt Centrum' });
  await assigned.check();
  await canRefund.check();
  await saveAssignment.click();
  await ownerPage.getByText('Zapisano uprawnienia.').waitFor();

  await assignedShop.selectOption({ label: 'Punkt Zachód' });
  await assigned.check();
  await saveAssignment.click();
  await ownerPage.getByText('Zapisano uprawnienia.').waitFor();

  await ownerPage.reload();
  await assignedShop.selectOption({ label: 'Punkt Centrum' });
  assert.equal(await assigned.isChecked(), true);
  assert.equal(await canRefund.isChecked(), true);
  await assignedShop.selectOption({ label: 'Punkt Zachód' });
  assert.equal(await assigned.isChecked(), true);
  assert.equal(await canRefund.isChecked(), false);

  await ownerPage.getByRole('link', { name: 'Wróć do Planu dnia' }).click();
  await ownerPage.getByRole('heading', { name: 'Plan dnia' }).waitFor();
  assert.equal(new URL(ownerPage.url()).searchParams.get('date'), '2027-01-15');
  assert.equal(await dayShop.locator('option:checked').innerText(), 'Punkt Zachód');

  const annaRow = ownerPage.locator('#member-rows tr', { hasText: 'anna' });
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
    ['Punkt Centrum', 'Punkt Zachód'],
  );

  assert.equal((await staffPage.goto(app.origin + '/staff/owner-staff')).status(), 403);

  // Właściciel resetuje hasło pracownika anna z odnośnika do formularza.
  await ownerPage.goto(app.origin + '/staff/owner-staff#reset-member-password');
  await ownerPage.locator('#reset-member:focus').waitFor();
  await annaRow.getByText('Aktywny').waitFor();
  await ownerPage.getByLabel('Pracownik do resetu hasła').selectOption('anna');
  await ownerPage.getByLabel('Nowe hasło pracownika').fill('anna-rotated-secret-12');
  await ownerPage.getByRole('button', { name: 'Zresetuj hasło' }).click();
  await ownerPage.getByText('Zresetowano hasło pracownika.').waitFor();

  // Sesja pracownika została unieważniona, stare hasło nie działa, nowe loguje
  await staffPage.goto(app.origin + '/staff');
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
    ['Punkt Centrum', 'Punkt Zachód'],
  );
});
