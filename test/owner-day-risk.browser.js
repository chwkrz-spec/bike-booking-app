import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';

test('Właściciel widzi braki jednej przyszłej rezerwacji i zapisuje uzgodnione zamienniki bez zmiany dnia', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const shopId = 'warszawa-demo';
  const headers = { Authorization: staffAuthorization };
  const weeklyHours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .map((day) => [day, [['00:00', '24:00']]]));
  assert.equal((await post('/api/staff/shops/' + shopId + '/settings', {
    weeklyHours, bookingHorizonMinutes: 10_080,
  }, headers)).status, 200);
  async function book(date, email, items) {
    const hold = await post('/api/checkouts', {
      shopId, slotId: date + 'T14:00:00.000Z', returnAt: date + 'T15:00:00.000Z', items,
    });
    assert.equal(hold.status, 201, JSON.stringify(hold.body));
    const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
      email, phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
    });
    const paymentId = payment.body.paymentUrl.split('/').at(-1);
    await post('/api/simulator/payments/' + paymentId + '/pay');
    assert.equal((await post('/api/payment-notifications', { paymentId })).body.status, 'confirmed');
  }
  await book('2027-01-16', 'shortage@example.test', [
    { itemId: 'rower-turystyczny', quantity: 1 }, { itemId: 'kask', quantity: 1 },
  ]);
  await book('2027-01-17', 'unaffected@example.test', [{ itemId: 'rower-dzieciecy', quantity: 1 }]);

  const stockPath = '/api/staff/shops/' + shopId + '/stock';
  assert.equal((await post(stockPath, { itemId: 'rower-turystyczny', quantity: 0 }, headers)).status, 200);
  assert.equal((await post(stockPath, { itemId: 'kask', quantity: 0 }, headers)).status, 200);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.clock.install();
  await owner.goto(app.origin + '/staff');
  const nextDay = owner.getByRole('button', { name: 'Następny dzień' });
  await nextDay.click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  await nextDay.click();
  await owner.locator('#day-date[datetime="2027-01-17"]').waitFor();
  const attention = owner.getByRole('region', { name: 'Wymaga uwagi' });
  const warning = attention.getByRole('listitem').filter({ hasText: 'Zagrożona rezerwacja' });
  await warning.getByText('Rower turystyczny · brakuje 1 szt.').waitFor();
  await warning.getByText('Kask · brakuje 1 szt.').waitFor();
  assert.equal(await warning.count(), 1);
  await warning.getByRole('button', { name: 'Sprawdź', exact: true }).click();

  const details = owner.getByRole('dialog', { name: 'Odbiór · 15:00' });
  await details.getByText('shortage@example.test').waitFor();
  await details.getByText('+48 500 123 456').waitFor();
  const replacement = details.locator('details').filter({ has: owner.locator('option[value=rower-dzieciecy]') });
  await replacement.getByText('Uzgodnij zamiennik', { exact: true }).click();
  const bikeSelect = replacement.getByLabel('Zamiennik');
  await bikeSelect.selectOption('rower-dzieciecy');
  await bikeSelect.focus();
  await Promise.all([
    owner.waitForResponse((response) => response.url().endsWith(stockPath) && response.ok()),
    owner.clock.fastForward(60_000),
  ]);
  assert.equal(await bikeSelect.evaluate((select) => select === document.activeElement), true);
  const created = await post('/api/staff/shops/' + shopId + '/catalog', {
    kind: 'bike', name: 'Rower zapasowy', hourlyRate: 2400,
  }, headers);
  assert.equal(created.status, 201);
  const newOption = created.body.id;
  assert.equal((await post(stockPath, { itemId: newOption, quantity: 1 }, headers)).status, 200);
  await owner.clock.fastForward(60_000);
  await bikeSelect.locator('option[value="' + newOption + '"]').waitFor({ state: 'attached' });
  assert.equal(await bikeSelect.inputValue(), 'rower-dzieciecy');
  assert.equal(await bikeSelect.evaluate((select) => select === document.activeElement), true);
  assert.equal(await replacement.getAttribute('open'), '');
  await bikeSelect.selectOption(newOption);
  assert.equal((await post(stockPath, { itemId: newOption, quantity: 0 }, headers)).status, 200);
  await owner.clock.fastForward(60_000);
  await details.getByText('Dostępne działania lub wybory zmieniły się. Sprawdź formularz przed zapisem.').waitFor();
  assert.equal(await bikeSelect.inputValue(), '');
  await bikeSelect.selectOption('rower-dzieciecy');
  owner.once('dialog', (confirmation) => confirmation.accept());
  await replacement.getByRole('button', { name: 'Zapisz uzgodniony zamiennik' }).click();
  await details.getByText('Zapisano uzgodniony zamiennik.').waitFor();

  await details.getByRole('button', { name: 'Zamknij' }).click();
  await warning.getByText('Kask · brakuje 1 szt.').waitFor();
  assert.equal(await warning.getByText(/Rower turystyczny/).count(), 0);
  await warning.getByRole('button', { name: 'Sprawdź', exact: true }).click();
  await details.getByText('Uzgodnij zamiennik', { exact: true }).click();
  await details.getByLabel('Zamiennik').selectOption('zapiecie');
  owner.once('dialog', (confirmation) => confirmation.accept());
  await details.getByRole('button', { name: 'Zapisz uzgodniony zamiennik' }).click();
  await details.getByText('Zapisano uzgodniony zamiennik.').waitFor();
  await details.getByRole('button', { name: 'Zamknij' }).click();
  await attention.getByText('Brak pilnych spraw.').waitFor();
  assert.equal(await owner.locator('#day-date').getAttribute('datetime'), '2027-01-17');
  assert.equal(await owner.getByLabel('Punkt', { exact: true }).inputValue(), shopId);
  await owner.getByRole('button', { name: 'Poprzedni dzień' }).click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  const pickup = owner.getByRole('region', { name: 'Odbiory i przyjęcia' })
    .getByRole('listitem').filter({ hasText: 'Planowany odbiór' });
  await pickup.getByText('Rower dziecięcy × 1').waitFor();
  await pickup.getByText('Zapięcie × 1').waitFor();
});
