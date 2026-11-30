import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

test('Po zaznaczeniu pola wyboru i 15 minutach bez zapłaty gość wznawia rezerwację w innej przeglądarce', async (t) => {
  const app = await startTestApp(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const original = await browser.newPage({ locale: 'pl-PL' });
  await original.goto(app.origin);
  await original.getByRole('button', { name: 'Sprawdź dostępność' }).click();
  await original.getByLabel('Rower turystyczny', { exact: true }).fill('1');
  await original.getByRole('button', { name: 'Kontynuuj' }).click();

  await original.getByLabel('Adres e-mail').fill('powrot@example.test');
  await original.getByLabel('Numer kierunkowy kraju').selectOption('+49');
  await original.getByLabel('Numer telefonu').fill('0151 234 5678');
  assert.equal(await original.getByLabel('Numer telefonu').inputValue(), '151 234 5678');
  await original.getByLabel('Uczestnik 1', { exact: true }).fill('181');
  await original.locator('#accept-terms').check();
  await original.locator('#request-resume-link').check();

  const [popup] = await Promise.all([
    original.waitForEvent('popup'),
    original.getByRole('button', { name: 'Przejdź do płatności' }).click(),
  ]);
  await popup.close();
  await original.locator('#resume-scheduled-hint').waitFor();

  // Mija 15 minut okna płatności bez opłacenia -> powstaje link ważny 24 h
  app.advance(15);
  await original.reload();
  const simulatedLink = original.locator('#resume-message-link');
  await simulatedLink.waitFor();
  const resumeUrl = await simulatedLink.getAttribute('href');
  await original.close();

  const resumed = await browser.newPage({ locale: 'pl-PL' });
  await resumed.goto(app.origin + resumeUrl);
  await resumed.getByRole('button', { name: 'Potwierdź aktualny wybór' }).click();
  await resumed.getByLabel('Adres e-mail').waitFor();
  assert.equal(await resumed.getByLabel('Adres e-mail').inputValue(), 'powrot@example.test');
  assert.equal(await resumed.getByLabel('Numer kierunkowy kraju').inputValue(), '+49');
  assert.equal(await resumed.getByLabel('Numer telefonu').inputValue(), '151 234 5678');
  assert.equal(await resumed.getByLabel('Uczestnik 1', { exact: true }).inputValue(), '181');
  assert.equal(await resumed.locator('#hold-deadline').getAttribute('datetime'), '2027-01-15T13:33:00.000Z');
});
