import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';

test('Właściciel oznacza Nieodebranie sprzętu od upływu uzgodnionego czasu oczekiwania', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const owner = { Authorization: staffAuthorization };
  const shopId = 'warszawa-demo';
  const date = '2027-01-15';
  const pickupAt = date + 'T14:00:00.000Z';
  const selection = {
    shopId, slotId: pickupAt, returnAt: date + 'T16:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  };
  const policy = '/api/staff/cancellation-policy';
  assert.equal((await post(policy, { noShowGraceMinutes: 30 }, owner)).status, 200);
  const hold = await post('/api/checkouts', selection);
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'no-show@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  assert.equal((await post('/api/simulator/payments/' + paymentId + '/pay')).body.status, 'paid');
  const booking = await post('/api/payment-notifications', { paymentId });
  assert.equal(booking.body.status, 'confirmed');
  assert.equal((await post(policy, { noShowGraceMinutes: 45 }, owner)).status, 200);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  page.setDefaultTimeout(4000);
  app.advance(86);
  const overlapping = { ...selection, slotId: date + 'T15:00:00.000Z', returnAt: date + 'T15:30:00.000Z' };
  assert.equal((await post('/api/checkouts', overlapping)).status, 409);
  await page.goto(app.origin + '/staff');
  const schedule = page.getByRole('region', { name: 'Odbiory i przyjęcia' });
  const pickup = schedule.getByRole('listitem').filter({ has: page.locator('time[datetime="' + pickupAt + '"]') });
  const lateCount = page.getByRole('group', { name: 'Spóźnione odbiory' });
  await pickup.getByText('Spóźniony odbiór', { exact: true }).waitFor();
  assert.equal(await lateCount.innerText(), 'Spóźnione odbiory\n1');
  await pickup.getByRole('button', { name: 'Szczegóły' }).click();
  const details = page.getByRole('dialog', { name: 'Odbiór · 15:00' });
  const noShow = details.getByRole('button', { name: 'Oznacz nieodebranie sprzętu' });
  await details.getByText('Przydziel rowery').waitFor();
  assert.equal(await noShow.count(), 0);

  app.advance(1);
  await details.getByRole('button', { name: 'Zamknij' }).click();
  await pickup.getByRole('button', { name: 'Szczegóły' }).click();
  await noShow.waitFor();
  page.once('dialog', (confirmation) => confirmation.dismiss());
  await noShow.click();
  await noShow.waitFor();
  await details.getByText('Spóźniony odbiór', { exact: true }).waitFor();

  page.once('dialog', (confirmation) => confirmation.accept());
  await noShow.click();
  await details.getByText('Zapisano nieodebranie sprzętu.', { exact: true }).waitFor();
  await details.getByText('Nieodebranie sprzętu', { exact: true }).waitFor();
  await details.locator('time[datetime="' + date + 'T14:30:00.000Z"]').waitFor();
  assert.equal(await noShow.count(), 0);
  assert.equal(await lateCount.innerText(), 'Spóźnione odbiory\n0');
  assert.equal(await page.getByRole('group', { name: 'Planowane przyjęcia' }).innerText(), 'Planowane przyjęcia\n0');
  assert.equal(await page.locator('#day-date').getAttribute('datetime'), date);
  assert.equal(await page.getByLabel('Punkt', { exact: true }).inputValue(), shopId);
  assert.equal((await post('/api/checkouts', overlapping)).status, 201);
});
