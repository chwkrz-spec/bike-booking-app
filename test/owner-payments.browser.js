import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';
import { operatorActor, operatorHeaders, registry } from './support-operator-refund-cases.js';
import { date, stripeFixture } from './support-stripe.js';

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

test('Plan dnia i Płatności otwierają starszą sprawę bez rezerwacji i usuwają ją po zamknięciu', async (t) => {
  const { app, selection, advance, notify, id: paymentId, network } =
    await stripeFixture(t, false, undefined, { operatorActor });
  const headers = { Authorization: staffAuthorization };
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const other = await post('/api/staff/shops', { name: 'Drugi punkt' }, headers);
  assert.equal(other.status, 201);
  advance((Date.parse(selection.slotId) - Date.parse(date)) / 60000);
  assert.equal((await notify()).status, 200);
  network.rejectRefund = true;
  await app.server.flushPayments();
  const cases = await app.request(registry, { headers: operatorHeaders });
  assert.equal(cases.status, 200);
  assert.equal(cases.body.length, 1);
  const [{ id, bookingId }] = cases.body;
  assert.equal(bookingId, undefined);
  advance(8 * 24 * 60);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({ locale: 'pl-PL', extraHTTPHeaders: headers });
  owner.setDefaultTimeout(4000);
  const review = owner.getByRole('link', { name: 'Sprawdź zwrot' });
  const detail = owner.getByRole('region', { name: 'Sprawa zwrotu środków' });
  const period = owner.getByText('17.01.2027 – 23.01.2027', { exact: true });

  await owner.goto(app.origin + '/staff/owner-day?shop=' + other.body.id);
  await owner.getByText('Brak pilnych spraw.').waitFor();
  assert.equal(await review.count(), 0);
  await owner.goto(app.origin + '/staff/owner-day?shop=warszawa-demo');
  await owner.getByRole('region', { name: 'Wymaga uwagi' }).getByRole('link', { name: 'Sprawdź zwrot' }).click();
  await owner.waitForURL(app.origin + '/staff?refundCase=' + id);
  await detail.getByText(paymentId, { exact: true }).waitFor();
  await detail.getByText('Otwarta', { exact: true }).waitFor();
  await detail.getByText('Nieudany', { exact: true }).first().waitFor();
  assert.equal(await detail.getByRole('link', { name: 'Przejdź do rezerwacji' }).count(), 0);

  const casePath = '/api/operator/refund-cases/' + id;
  assert.equal((await post(casePath + '/start', {}, operatorHeaders)).body.status, 'in_progress');
  await owner.goto(app.origin + '/staff/owner-payments?shopId=warszawa-demo');
  await period.waitFor();
  await owner.getByRole('group', { name: 'Pobrane przedpłaty' }).getByText('0,00 zł', { exact: true }).waitFor();
  const shop = owner.getByLabel('Punkt', { exact: true });
  await shop.selectOption(other.body.id);
  await owner.waitForURL(url => url.searchParams.get('shopId') === other.body.id);
  assert.equal(await review.count(), 0);
  await shop.selectOption('warszawa-demo');
  await review.click();
  await owner.waitForURL(app.origin + '/staff?refundCase=' + id);
  await detail.getByText(paymentId, { exact: true }).waitFor();
  await detail.getByText('W obsłudze', { exact: true }).waitFor();
  assert.equal(await detail.getByRole('link', { name: 'Przejdź do rezerwacji' }).count(), 0);

  const closed = await post(casePath + '/close', {
    verification: 'paid-in-full', evidence: 'Potwierdzenie przelewu na pełną kwotę.',
    reason: 'Wypożyczalnia zwróciła środki przelewem.',
  }, operatorHeaders);
  assert.equal(closed.body.status, 'closed');

  await owner.goto(app.origin + '/staff/owner-day?shop=warszawa-demo');
  await owner.getByText('Brak pilnych spraw.').waitFor();
  assert.equal(await review.count(), 0);
  await owner.goto(app.origin + '/staff/owner-payments?shopId=warszawa-demo');
  await period.waitFor();
  assert.equal(await review.count(), 0);
});
