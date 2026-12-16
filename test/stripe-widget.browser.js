import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp, staffAuthorization } from './support.js';
import { account, secret, date } from './support-stripe.js';

test('Widżet potwierdza rezerwację 100 PLN tylko po zweryfikowanym zdarzeniu Stripe', async t => {
  let session, params;
  const stripe = { active: true, account, key: 'sk_test_fixture', secret, blik: false, origin: 'http://127.0.0.1:3000',
    async transport(url, { headers, body }) {
      assert.equal(headers['Stripe-Account'], account);
      params = body;
      session = { id: 'cs_test_widget', url: 'https://checkout.stripe.com/c/pay/test', livemode: false,
        status: 'open', currency: 'pln', client_reference_id: body.get('client_reference_id'),
        amount_total: Number(body.get('line_items[0][price_data][unit_amount]')) };
      return Response.json(session);
    } };
  const app = await startTestApp(t, { stripe, date });
  const post = (path, body) => app.request(path, { method: 'POST', body, headers: { Authorization: staffAuthorization } });
  await post('/api/staff/shops/warszawa-demo/catalog', { id: 'rower-turystyczny', kind: 'bike', name: 'Rower turystyczny', hourlyRate: 10000, dayRate: null, fullDayRate: null });
  await post('/api/staff/cancellation-policy', { freeCancellationMinutes: 1440, lateRefundPercent: 40, noShowGraceMinutes: 45 });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.route('https://checkout.stripe.com/**', route => route.fulfill({ body: 'Test Stripe Checkout' }));
  await page.goto(app.origin);
  await page.getByRole('button', { name: 'Sprawdź dostępność' }).click();
  await page.getByLabel('Rower turystyczny', { exact: true }).fill('1');
  assert.match(await page.getByTestId('total').textContent(), /100,00\sPLN/);
  const holdResponse = page.waitForResponse(response => response.url().endsWith('/api/checkouts') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Kontynuuj' }).click();
  const hold = await (await holdResponse).json();
  await page.getByLabel('Adres e-mail').fill('widget@example.test');
  await page.getByLabel('Numer telefonu').fill('500 123 456');
  await page.getByLabel('Uczestnik 1', { exact: true }).fill('176');
  await page.locator('#accept-terms').check();
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button', { name: 'Przejdź do płatności' }).click()]);
  await popup.waitForURL('https://checkout.stripe.com/c/pay/test');
  assert.equal(session.amount_total, 10000);
  assert.equal(params.get('payment_intent_data[application_fee_amount]'), '500');
  await popup.goto(params.get('success_url').replace('http://127.0.0.1:3000', app.origin));
  await popup.getByText('Czekamy na potwierdzenie płatności.').waitFor();
  assert.equal((await app.request('/stripe/status/' + session.client_reference_id)).body.status, 'payment');
  const body = { account, type: 'checkout.session.completed', livemode: false, data: { object: { ...session, payment_status: 'paid', payment_intent: 'pi_demo' } } };
  const ts = Date.parse(date) / 1000;
  const signature = createHmac('sha256', secret).update(ts + '.' + JSON.stringify(body)).digest('hex');
  const notify = () => app.request('/api/stripe/webhook', { method: 'POST', body, headers: { 'stripe-signature': 't=' + ts + ',v1=' + signature } });
  assert.equal((await notify()).status, 200);
  assert.equal((await notify()).status, 200);
  await page.getByRole('heading', { name: 'Rezerwacja potwierdzona' }).waitFor();
  const confirmation = (await app.request('/api/checkouts/' + hold.id + '/confirmation')).body;
  const management = await browser.newPage();
  await management.goto(app.origin + confirmation.bookingUrl);
  await management.getByText('Rezerwacja potwierdzona', { exact: true }).waitFor();
  assert.match(await management.getByTestId('cancellation-refund').textContent(), /40,00\sPLN/);
  const staffPage = await browser.newPage({ httpCredentials: { username: 'obsluga', password: 'showcase-credentials' } });
  await staffPage.goto(app.origin + '/staff');
  const rows = staffPage.getByRole('row').filter({ hasText: 'widget@example.test' });
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().textContent(), /Potwierdzona/);
});
