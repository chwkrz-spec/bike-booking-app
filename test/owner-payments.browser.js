import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';

test('Zakładka Płatności zachowuje punkt i pokazuje okres niezależny od daty oglądanej w Planie dnia', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-15T23:15:00.000Z' });
  const headers = { Authorization: staffAuthorization };
  const post = (path, body = {}, authenticated = false) => app.request(path, {
    method: 'POST', body, ...(authenticated && { headers }),
  });
  const other = await post('/api/staff/shops', { name: 'Drugi punkt' }, true);
  assert.equal(other.status, 201);
  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: '2027-01-17T14:00:00.000Z', returnAt: '2027-01-17T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  const confirmed = await post('/api/payment-notifications', { paymentId });
  assert.equal(confirmed.body.status, 'confirmed');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    viewport: { width: 360, height: 800 }, timezoneId: 'America/Los_Angeles',
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const shop = owner.getByLabel('Punkt', { exact: true });
  await shop.selectOption('warszawa-demo');
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  await owner.locator('time[datetime="2027-01-17"]').waitFor();

  await owner.getByRole('link', { name: 'Płatności', exact: true }).click();
  await owner.getByRole('heading', { name: 'Płatności online' }).waitFor();
  await owner.getByText('10.01.2027 – 16.01.2027', { exact: true }).waitFor();
  assert.equal(await shop.inputValue(), 'warszawa-demo');
  const collected = owner.getByRole('group', { name: 'Pobrane przedpłaty' });
  const refunded = owner.getByRole('group', { name: 'Zrealizowane zwroty' });
  await collected.getByText('20,00 zł', { exact: true }).waitFor();
  await refunded.getByText('0,00 zł', { exact: true }).waitFor();
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await shop.selectOption(other.body.id);
  await collected.getByText('0,00 zł', { exact: true }).waitFor();
  await owner.getByRole('link', { name: 'Plan dnia', exact: true }).click();
  await owner.getByRole('heading', { name: 'Plan dnia' }).waitFor();
  await owner.getByRole('option', { name: 'Drugi punkt' }).waitFor({ state: 'attached' });
  assert.equal(await shop.inputValue(), other.body.id);
});
