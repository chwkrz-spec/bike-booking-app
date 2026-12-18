import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

test('Właściciel ustawia godziny i limity punktu, a gość wybiera dostępny półgodzinny odbiór i zwrot', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-15T09:30:00.000Z' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({ httpCredentials: { username: 'obsluga', password: 'showcase-credentials' } });
  owner.setDefaultTimeout(5000);
  await owner.goto(app.origin + '/staff?view=operations');
  await owner.getByLabel('Minimalne wyprzedzenie (minuty)').fill('60');
  await owner.getByLabel('Maksymalny czas najmu (minuty)').fill('60');
  await owner.getByLabel('Wyjątki według daty').fill('2027-01-15 11:00–12:00');
  await owner.getByRole('button', { name: 'Zapisz ustawienia punktu' }).click();
  await owner.getByText('Zapisano ustawienia punktu.').waitFor();

  const widget = await browser.newPage();
  widget.setDefaultTimeout(5000);
  await widget.goto(app.origin);
  await widget.locator('#pickup-time-btn').click();
  await widget.locator('#pickup-time-popover [role="option"]').filter({ hasText: '11:30' }).click();
  assert.match(await widget.locator('#pickup-time-label').textContent(), /11:30/);
  assert.match(await widget.locator('#return-time-label').textContent(), /12:00/);

  await widget.getByRole('button', { name: 'Sprawdź dostępność' }).click();
  await widget.getByLabel('Rower turystyczny', { exact: true }).fill('1');
  await widget.getByRole('button', { name: 'Kontynuuj' }).click();
  await widget.getByLabel('Adres e-mail').waitFor();
  assert.match(await widget.locator('#selected-slot').textContent(), /11:30.*12:00/);
});
