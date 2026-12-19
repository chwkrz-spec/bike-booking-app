import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { failedRefundCase, operatorActor, operatorToken, ownerHeaders } from './support-operator-refund-cases.js';

test('Operator rozpatruje sprawę w rejestrze i widzi zapis weryfikacji obok statusu finansowego', async t => {
  const { app, post, bookingId, refund } = await failedRefundCase(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const path = '/operator/refund-cases';
  await page.goto(app.origin + path);

  const login = page.getByLabel('Token operatora');
  const caseButton = page.getByRole('button', { name: new RegExp(refund.id) });
  assert.equal(await caseButton.count(), 0);
  await login.fill(operatorToken);
  await page.getByRole('button', { name: 'Otwórz rejestr' }).click();
  await caseButton.click();
  const detail = page.getByRole('region', { name: 'Szczegóły sprawy' });
  await detail.getByRole('button', { name: 'Oznacz jako W obsłudze' }).click();
  await detail.getByText('Status sprawy: W obsłudze').waitFor();
  await detail.getByLabel('Wynik weryfikacji').selectOption('no-remaining-due');
  await detail.getByLabel('Podstawa weryfikacji').fill('Potwierdzenie rozliczenia nr 187.');
  await detail.getByLabel('Uzasadnienie zamknięcia').fill('Zwrot środków nie jest już należny.');
  await detail.getByRole('button', { name: 'Zamknij sprawę' }).click();
  await detail.getByText('Status sprawy: Zamknięta').waitFor();
  await detail.getByText('Status finansowy: Nieudany zwrot środków').waitFor();
  await detail.getByText('Potwierdzenie rozliczenia nr 187.', { exact: false }).waitFor();
  assert.equal(await detail.getByText(operatorActor, { exact: false }).count(), 2);
  assert.equal(page.url(), app.origin + path);
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);

  assert.equal((await post('/api/staff/bookings/' + bookingId + '/cancel', {}, ownerHeaders)).status, 200);
  const partner = await browser.newPage({ extraHTTPHeaders: ownerHeaders });
  partner.setDefaultTimeout(3000);
  await partner.goto(app.origin + '/staff?view=operations&refundCase=' + refund.id);
  const partnerDetail = partner.getByRole('region', { name: 'Sprawa zwrotu środków' });
  await partnerDetail.getByText('Wynik weryfikacji: Nie pozostała kwota do zwrotu').waitFor();
  const verificationTime = partnerDetail.locator('time[datetime="2027-01-15T14:00:00.000Z"]');
  await verificationTime.waitFor();
  assert.equal(await partnerDetail.getByText('Potwierdzenie rozliczenia nr 187.', { exact: false }).count(), 0);
  assert.equal(await partnerDetail.getByText(operatorActor, { exact: false }).count(), 0);
  const assigned = /Przypisano 5,00\s+PLN.*Cała transakcja 25,00\s+PLN/;
  await partnerDetail.getByText(assigned).waitFor();

  await page.reload();
  await login.waitFor();
  assert.equal(await login.inputValue(), '');
  assert.equal(await caseButton.count(), 0);
  await login.fill(operatorToken);
  await page.getByRole('button', { name: 'Otwórz rejestr' }).click();
  await caseButton.click();
  await detail.getByText(assigned).waitFor();
});
