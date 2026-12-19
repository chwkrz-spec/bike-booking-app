import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

test('Właściciel zmienia cennik punktu, a widżet wyświetla nową najniższą cenę', async (t) => {
  const app = await startTestApp(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(5000);
  await owner.goto(app.origin + '/staff?view=operations');
  await owner.getByRole('region', { name: 'Ustawienia punktu' }).getByText('Oferta i cennik', { exact: true }).click();
  await owner.locator('summary').filter({ hasText: /^Rower turystyczny$/ }).click();
  const rates = owner.getByRole('form', { name: 'Cennik – Rower turystyczny' });
  await rates.getByLabel('Stawka godzinowa (PLN)').fill('25');
  await rates.getByLabel('Stawka dzienna (PLN)').fill('39');
  await rates.getByLabel('Stawka 24-godzinna (PLN)').fill('99');
  await rates.getByRole('button', { name: 'Zapisz pozycję' }).click();
  await owner.getByText('Zapisano ofertę punktu.').waitFor();

  const widget = await browser.newPage();
  widget.setDefaultTimeout(5000);
  await widget.goto(app.origin);
  await widget.locator('#return-time-btn').click();
  await widget.locator('#return-time-popover [role="option"]').nth(2).click();
  await widget.getByRole('button', { name: 'Sprawdź dostępność' }).click();
  await widget.getByLabel('Rower turystyczny', { exact: true }).fill('1');
  assert.match(await widget.getByTestId('total').textContent(), /39,00\sPLN/);
  await widget.getByRole('button', { name: 'Kontynuuj' }).click();
  await widget.getByLabel('Adres e-mail').waitFor();
  assert.match(await widget.locator('#checkout-total').textContent(), /39,00\sPLN/);
});
