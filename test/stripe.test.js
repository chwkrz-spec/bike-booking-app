import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { staffAuthorization, startTestApp } from './support.js';

const staff = { Authorization: staffAuthorization };
const account = 'acct_test';
const secret = 'whsec_fixture';
const date = '2027-01-15T13:03:00.000Z';
const post = (app, path, body, headers) => app.request(path, { method: 'POST', body, headers });

async function fixture(t, assisted = false, databasePath) {
  const calls = [];
  let session, refund;
  const stripe = {
    active: true, account, key: 'sk_test_fixture', secret, blik: !assisted, origin: 'http://127.0.0.1:3000',
    async transport(url, { headers, body }) {
      assert.equal(headers['Stripe-Account'], account);
      calls.push({ url, headers, body });
      if (url.endsWith('sessions')) {
        session = { id: 'cs_test_fixture', url: 'https://checkout.stripe.com/c/pay/test',
          livemode: false, status: 'open', currency: 'pln', client_reference_id: body.get('client_reference_id'),
          amount_total: Number(body.get('line_items[0][price_data][unit_amount]')) };
        return Response.json(session);
      }
      if (url.endsWith('refunds')) {
        refund = { id: 're_test', payment_intent: 'pi_demo', amount: Number(body.get('amount')),
          metadata: { request_id: body.get('metadata[request_id]') }, currency: 'pln', status: 'pending' };
        return Response.json(refund);
      }
      if (url.endsWith('re_test')) return Response.json({ ...refund, status: 'succeeded' });
      return Response.json(session);
    },
  };
  const app = await startTestApp(t, { stripe, date, allowSimulatedRefunds: true, ...(databasePath && { databasePath }) });
  const shop = '/api/staff/shops/warszawa-demo';
  await post(app, shop + '/catalog', { id: 'rower-turystyczny', kind: 'bike', name: 'Rower turystyczny',
    hourlyRate: 10000, dayRate: null, fullDayRate: null }, staff);
  await post(app, '/api/staff/cancellation-policy', {
    freeCancellationMinutes: 1440, lateRefundPercent: 40, noShowGraceMinutes: 45,
  }, staff);
  const selection = app.selection((await app.request('/api/offer')).body);
  const email = 'renter@example.test';
  const hold = assisted ? (await post(app, shop + '/payment-links', { ...selection, email, requestId: randomUUID() }, staff)).body.checkout
    : (await post(app, '/api/checkouts', selection)).body;
  const path = '/api/checkouts/' + hold.id;
  if (assisted) app.advance(8);
  const details = assisted ? { termsVersion: hold.termsVersion } : { email, phone: '+48 500 123 456' };
  const payment = await post(app, path + '/payment', { ...details, acceptedTerms: true, riderHeights: [176] });
  assert.equal(payment.status, 200, JSON.stringify(payment.body));
  const open = () => fetch(app.origin + payment.body.paymentUrl, { redirect: 'manual' });
  assert.equal((await open()).headers.get('location'), 'https://checkout.stripe.com/c/pay/test');
  await open();
  assert.equal(calls.length, 1);
  function notify(change = {}, owner = account, signature) {
    const body = { account: owner, type: 'checkout.session.completed', livemode: false,
      data: { object: { ...session, payment_status: 'paid', payment_intent: 'pi_demo', ...change } } };
    const ts = Date.parse(date) / 1000;
    const hmac = createHmac('sha256', secret).update(ts + '.' + JSON.stringify(body)).digest('hex');
    return post(app, '/api/stripe/webhook', body, { 'stripe-signature': signature ?? 't=' + ts + ',v1=' + hmac });
  }
  return { app, path, notify, calls, stripe, id: session.client_reference_id };
}

test('Stripe weryfikuje wpłatę 100 PLN i rozlicza zwrot 40 PLN raz', async t => {
  const { app, path, calls, notify, id } = await fixture(t);
  const params = calls[0].body;
  assert.equal(params.get('payment_method_types[1]'), 'blik');
  assert.equal(params.get('payment_intent_data[application_fee_amount]'), '500');
  const simulator = '/api/simulator/payments/' + id;
  assert.equal((await app.request(simulator)).status, 404);
  for (const action of ['pay', 'complete', 'refund']) {
    assert.equal((await post(app, simulator + '/' + action, {})).status, 404);
  }
  assert.equal((await post(app, '/api/payment-notifications', { paymentId: id })).status, 404);
  assert.equal((await notify({}, account, 'invalid')).status, 400);
  assert.equal((await notify({}, 'acct_other')).status, 400);
  assert.equal((await notify({ amount_total: 1 })).status, 400);
  assert.equal((await notify({ currency: 'eur' })).status, 400);
  assert.equal((await app.request(path)).body.status, 'payment');
  assert.equal((await notify()).status, 200);
  assert.equal((await notify()).status, 200);
  assert.equal((await post(app, simulator + '/refund', {})).status, 404);
  const { body: bookings } = await app.request('/api/staff/bookings', { headers: staff });
  assert.equal(bookings.length, 1);
  const message = (await app.request(path + '/confirmation')).body;
  const manage = '/api' + message.bookingUrl.replace('/booking/', '/bookings/');
  assert.equal((await post(app, manage + '/cancel', {})).status, 200);
  const history = async () => (await app.request('/api/staff/bookings/' + bookings[0].id + '/refunds', { headers: staff })).body;
  assert.equal((await history())[0].status, 'pending');
  await app.server.flushPayments();
  await app.server.flushPayments();
  await app.server.flushPayments();
  assert.equal(calls.length, 3);
  assert.equal(calls[1].body.get('amount'), '4000');
  assert.equal(calls[1].body.get('refund_application_fee'), 'true');
  assert.equal((await history())[0].platformDebit, 200);
  assert.equal((await history())[0].status, 'completed');
});

test('Link obsługi zachowuje termin i zamyka sesję Stripe bez BLIKA', async t => {
  const { app, calls } = await fixture(t, true);
  assert.equal(calls[0].body.has('payment_method_types[1]'), false);
  app.advance(7);
  await app.server.flushPayments();
  await app.server.flushPayments();
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /sessions\/cs_test_fixture\/expire$/);
});

test('Po utracie odpowiedzi i zmianie operatora zwrot wraca do Stripe z tym samym kluczem', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stripe-restart-'));
  const databasePath = join(directory, 'test.sqlite');
  const { app, notify, path, calls, stripe } = await fixture(t, false, databasePath);
  await notify();
  const message = (await app.request(path + '/confirmation')).body;
  const manage = '/api' + message.bookingUrl.replace('/booking/', '/bookings/');
  await post(app, manage + '/cancel', {});
  const transport = stripe.transport;
  const retry = await startTestApp(t, { databasePath, date, stripe: { ...stripe, active: false,
    async transport(...args) {
      await transport(...args);
      throw new Error('lost response');
    } } });
  await assert.rejects(retry.server.flushPayments());
  await new Promise(resolve => retry.server.close(resolve));
  await new Promise(resolve => app.server.close(resolve));
  const next = await startTestApp(t, { databasePath, date, stripe: { ...stripe, active: false } });
  await next.server.flushPayments();
  await next.server.flushPayments();
  assert.ok(calls[1].headers['Idempotency-Key']);
  assert.equal(calls[1].headers['Idempotency-Key'], calls[2].headers['Idempotency-Key']);
  assert.equal((await next.request(manage)).body.refundStatus, 'completed');
  t.after(() => rm(directory, { recursive: true, force: true }));
});

test('Płatność zapisana w starszej bazie symulatora nadal obsługuje potwierdzenie i zwrot po włączeniu Stripe', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'legacy-simulator-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'test.sqlite');
  const before = await startTestApp(t, { databasePath, date });
  const selection = before.selection((await before.request('/api/offer')).body);
  const hold = await post(before, '/api/checkouts', selection);
  assert.equal(hold.status, 201);
  const path = '/api/checkouts/' + hold.body.id;
  const payment = await post(before, path + '/payment', {
    email: 'legacy-renter@example.test', phone: '+48 500 123 456',
    acceptedTerms: true, riderHeights: [176],
  });
  assert.equal(payment.status, 200);
  assert.match(payment.body.paymentUrl, /^\/payment-simulator\//);
  const id = payment.body.paymentUrl.split('/').at(-1);
  assert.equal((await post(before, '/api/simulator/payments/' + id + '/pay', {})).body.status, 'paid');
  await new Promise(resolve => before.server.close(resolve));

  // Restore the payments table shape used before Stripe Connect (d62246f).
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      DROP INDEX unique_intent;
      DROP INDEX unique_session;
      ALTER TABLE payments DROP COLUMN provider;
      ALTER TABLE payments DROP COLUMN account;
      ALTER TABLE payments DROP COLUMN session_id;
      ALTER TABLE payments DROP COLUMN session_url;
      ALTER TABLE payments DROP COLUMN intent;
      ALTER TABLE payments DROP COLUMN paid_at;
      ALTER TABLE payments DROP COLUMN blik;
      ALTER TABLE payments DROP COLUMN session_closed;
    `);
  } finally {
    db.close();
  }

  let stripeCalls = 0;
  const after = await startTestApp(t, { databasePath, date, stripe: {
    active: true, account, key: 'sk_test_fixture', secret,
    async transport() { stripeCalls++; throw new Error('Unexpected Stripe call'); },
  } });
  assert.equal((await after.request(path)).body.paymentUrl, payment.body.paymentUrl);
  const confirmation = await post(after, '/api/payment-notifications', { paymentId: id });
  assert.equal(confirmation.body.status, 'confirmed');
  const message = (await after.request(path + '/confirmation')).body;
  const manage = '/api' + message.bookingUrl.replace('/booking/', '/bookings/');
  const cancellation = await post(after, manage + '/cancel', {});
  assert.equal(cancellation.status, 200);
  assert.equal(cancellation.body.refundStatus, 'completed');
  assert.equal(stripeCalls, 0);
});
