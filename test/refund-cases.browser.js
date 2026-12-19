import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { failedBookingRefund, pendingBookingRefund, owner } from './support-refund-cases.js';
import { operatorActor, operatorToken } from './support-operator-refund-cases.js';

test('W panelu obsługi można otworzyć sprawę zwrotu i przejść do jej rezerwacji', async t => {
  const { app, id, bookingId, paymentId, amount } = await failedBookingRefund(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL', extraHTTPHeaders: owner });
  page.setDefaultTimeout(5000);
  await page.goto(app.origin + '/staff?view=operations');
  await page.getByRole('link', { name: 'Sprawdź zwrot' }).click({ timeout: 5000 });
  await page.waitForURL(url => url.searchParams.get('refundCase') === id);
  const detail = page.getByRole('region', { name: 'Sprawa zwrotu środków' });
  await detail.getByText(paymentId, { exact: true }).waitFor();
  await detail.getByText(`${(amount / 100).toFixed(2).replace('.', ',')} PLN`, { exact: true }).waitFor();
  await detail.getByText('Otwarta', { exact: true }).waitFor();
  await detail.getByText('Nieudany', { exact: true }).waitFor();
  assert.match(await detail.getByRole('list', { name: 'Próby zwrotu' }).innerText(), /nieudany/i);
  await detail.getByRole('link', { name: 'Przejdź do rezerwacji' }).click();
  const row = page.getByRole('row').filter({ hasText: bookingId });
  await row.waitFor();
  assert.equal(await row.evaluate(node => node === document.activeElement), true);
});

test('Z rezerwacji można zgłosić oczekujący zwrot, a operator widzi zgłoszenie i notatkę', async t => {
  const { app, id, bookingId } = await pendingBookingRefund(t, { operatorToken, operatorActor });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const partner = await browser.newPage({ extraHTTPHeaders: owner });
  partner.setDefaultTimeout(4000);
  await partner.goto(app.origin + '/staff?view=operations');
  const booking = partner.getByRole('row').filter({ hasText: bookingId });
  await booking.getByRole('link', { name: 'Zgłoś problem ze zwrotem' }).click();
  await partner.getByLabel('Opis problemu').fill('Potwierdzenie zwrotu jeszcze nie dotarło.');
  await partner.getByRole('button', { name: 'Wyślij zgłoszenie' }).click();
  await partner.waitForURL(url => url.searchParams.get('refundCase') === id);
  const partnerDetail = partner.getByRole('region', { name: 'Sprawa zwrotu środków' });
  await partnerDetail.getByText('Potwierdzenie zwrotu jeszcze nie dotarło.').waitFor();
  await partnerDetail.getByLabel('Treść notatki').fill('Osoba wynajmująca prosi o odpowiedź jutro.');
  await partnerDetail.getByRole('button', { name: 'Dodaj notatkę' }).click();
  await partnerDetail.getByText('Osoba wynajmująca prosi o odpowiedź jutro.').waitFor();

  const operator = await browser.newPage();
  operator.setDefaultTimeout(4000);
  await operator.goto(app.origin + '/operator/refund-cases');
  await operator.getByLabel('Token operatora').fill(operatorToken);
  await operator.getByRole('button', { name: 'Otwórz rejestr' }).click();
  await operator.getByRole('button', { name: new RegExp(id) }).click();
  const operatorDetail = operator.getByRole('region', { name: 'Szczegóły sprawy' });
  await operatorDetail.getByText('Potwierdzenie zwrotu jeszcze nie dotarło.').waitFor();
  await operatorDetail.getByText('Osoba wynajmująca prosi o odpowiedź jutro.').waitFor();
  await operatorDetail.getByText('Status finansowy: Zwrot środków oczekuje na potwierdzenie').waitFor();
});
