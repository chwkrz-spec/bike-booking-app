import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { startTestApp } from './support.js';
import { account, date, post, secret, staff, stripeFixture as fixture } from './support-stripe.js';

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
  assert.deepEqual((await history()).map(r => [r.paymentId, r.amount, r.partnerDebit, r.platformDebit, r.status]),
    [[id, 4000, 3800, 200, 'completed']]);
  assert.equal((await app.request(manage)).body.refundStatus, 'completed');
  const { body: { finances } } = await app.request('/api/staff/owner-dashboard?shopId=warszawa-demo', { headers: staff });
  assert.deepEqual(finances, { collected: 10000, refunded: 4000, currency: 'PLN' });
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
  assert.match(calls[3].url, /refunds\/re_test_1$/);
  const { body: [booking] } = await next.request('/api/staff/bookings', { headers: staff });
  const { body: history } = await next.request('/api/staff/bookings/' + booking.id + '/refunds', { headers: staff });
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'completed');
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

test('Brak konfiguracji Stripe i klucz trybu rzeczywistego zatrzymują start aplikacji', () => {
  for (const stripeEnv of [
    {},
    { STRIPE_SECRET_KEY: 'sk_live_fixture', STRIPE_CONNECTED_ACCOUNT: account, STRIPE_WEBHOOK_SECRET: secret },
  ]) {
    const result = spawnSync(process.execPath, ['src/server.js'], {
      env: { PAYMENT_PROVIDER: 'stripe', BOOKING_DATABASE: ':memory:', ...stripeEnv },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 1, result.error?.message);
    assert.match(result.stderr, /Wymagane są testowy klucz Stripe/);
  }
});

test('Brak konfiguracji zapisanej płatności Stripe daje błąd bez zmiany jej terminu', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stripe-unconfigured-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'test.sqlite');
  const { app, id, stripe } = await fixture(t, false, databasePath);
  const status = '/stripe/status/' + id;
  const before = (await app.request(status)).body;
  await new Promise(resolve => app.server.close(resolve));

  const missing = await startTestApp(t, { date, databasePath });
  assert.equal((await missing.request('/stripe/pay/' + id)).status, 503);
  assert.deepEqual((await missing.request(status)).body, before);
  await new Promise(resolve => missing.server.close(resolve));

  const restored = await startTestApp(t, { date, databasePath, stripe });
  const retry = await fetch(restored.origin + '/stripe/pay/' + id, { redirect: 'manual' });
  assert.equal(retry.headers.get('location'), 'https://checkout.stripe.com/c/pay/test');
  assert.deepEqual((await restored.request(status)).body, before);
});

test('Stripe odrzuca tryb rzeczywisty i nie cofa potwierdzenia po zdarzeniu nieopłaconym', async t => {
  const { app, id, notify } = await fixture(t);
  const status = '/stripe/status/' + id;
  assert.equal((await notify({}, account, undefined, { livemode: true })).status, 400);
  assert.equal((await notify({ livemode: true })).status, 400);
  assert.equal((await notify({ id: 'cs_live_fixture' })).status, 400);
  assert.equal((await notify({ payment_status: 'unpaid' })).status, 200);
  assert.equal((await app.request(status)).body.status, 'payment');

  assert.equal((await notify({}, account, undefined, { type: 'checkout.session.async_payment_succeeded' })).status, 200);
  assert.equal((await notify({ payment_status: 'unpaid' })).status, 200);
  assert.equal((await app.request(status)).body.status, 'confirmed');
  assert.equal((await app.request('/api/staff/bookings', { headers: staff })).body.length, 1);
});

test('Stripe odrzuca tę samą transakcję przypisaną do drugiej sesji płatności', async t => {
  const { app, notify } = await fixture(t);
  assert.equal((await notify()).status, 200);
  const offer = (await app.request('/api/offer')).body;
  const selection = app.selection(offer);
  selection.slotId = offer.slots.find(slot => slot.availableItems[selection.categoryId]).id;
  const hold = await post(app, '/api/checkouts', selection);
  assert.equal(hold.status, 201);
  const payment = await post(app, '/api/checkouts/' + hold.body.id + '/payment', {
    email: 'second@example.test', phone: '+48 500 123 456', acceptedTerms: true, riderHeights: [176],
  });
  assert.equal(payment.status, 200);
  const open = await fetch(app.origin + payment.body.paymentUrl, { redirect: 'manual' });
  assert.equal(open.status, 303);
  assert.equal((await notify()).status, 400);
  const id = payment.body.paymentUrl.split('/').at(-1);
  assert.equal((await app.request('/stripe/status/' + id)).body.status, 'payment');
  assert.equal((await notify({ payment_intent: 'pi_second' })).status, 200);
});

test('Kolejne zmiany i pełny zwrot Stripe rozliczają pierwotną prowizję w groszach', async t => {
  const { app, calls, notify, advance, id } = await fixture(t, false, undefined, { hourlyRate: 9989, accessoryRate: 10 });
  assert.equal((await notify()).status, 200);
  assert.equal(calls[0].body.get('payment_intent_data[application_fee_amount]'), '500');
  const { body: [booking] } = await app.request('/api/staff/bookings', { headers: staff });
  assert.equal(booking.total, 10009);
  advance((Date.parse(booking.pickupAt) - Date.parse(date)) / 60000);

  const base = '/api/staff/bookings/' + booking.id;
  const amendment = '/api/staff/shops/warszawa-demo/bookings/' + booking.id + '/amendment';
  const history = async () => (await app.request(base + '/refunds', { headers: staff })).body;
  const finances = async () => (await app.request('/api/staff/owner-dashboard?shopId=warszawa-demo', { headers: staff })).body.finances;
  for (const [platformDebit, completedBefore] of [[0, 0], [1, 10]]) {
    const removedItems = [{ itemId: 'kask', quantity: 1 }];
    const preview = await post(app, amendment + '/preview', { removedItems }, staff);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const { eligibleCharges, revision } = preview.body;
    const amended = await post(app, amendment, {
      removedItems, charges: [{ id: eligibleCharges[0].id, quantity: 1 }],
      revision, expectedRefund: 10, renterAgreed: true,
    }, staff);
    assert.equal(amended.status, 200, JSON.stringify(amended.body));
    assert.equal(amended.body.refund.status, 'pending');
    assert.equal(amended.body.refund.platformDebit, platformDebit);
    assert.equal((await finances()).refunded, completedBefore);
    await app.server.flushPayments();
    await app.server.flushPayments();
  }
  assert.equal((await post(app, base + '/cancel', {}, staff)).body.refundStatus, 'pending');
  assert.equal((await finances()).refunded, 20);
  await app.server.flushPayments();
  await app.server.flushPayments();
  assert.deepEqual((await history()).map(({ paymentId, amount, platformDebit, partnerDebit, status }) =>
    [paymentId, amount, platformDebit, partnerDebit, status]), [
    [id, 10, 0, 10, 'completed'],
    [id, 10, 1, 9, 'completed'],
    [id, 9989, 499, 9490, 'completed'],
  ]);
  assert.deepEqual(await finances(), { collected: 10009, refunded: 10009, currency: 'PLN' });
  assert.deepEqual(calls.filter(({ url }) => url.endsWith('/refunds')).map(({ body }) =>
    [body.get('amount'), body.get('refund_application_fee')]), [['10', 'true'], ['10', 'true'], ['9989', 'true']]);
});

test('Nieudany pełny zwrot Stripe jest widoczny w historii i nie zwiększa zwrotów w panelu właściciela', async t => {
  const { app, notify, calls, refundStatuses, id } = await fixture(t);
  assert.equal((await notify()).status, 200);
  const { body: [booking] } = await app.request('/api/staff/bookings', { headers: staff });
  const base = '/api/staff/bookings/' + booking.id;
  refundStatuses.push('failed');
  assert.equal((await post(app, base + '/cancel', {}, staff)).body.refundStatus, 'pending');
  await app.server.flushPayments();
  await app.server.flushPayments();
  await app.server.flushPayments();
  assert.equal(calls.filter(({ url }) => url.endsWith('/refunds')).length, 1);
  assert.equal(calls[1].body.get('amount'), '10000');
  const { body: [refund] } = await app.request(base + '/refunds', { headers: staff });
  assert.equal(refund.paymentId, id);
  assert.equal(refund.status, 'failed');
  assert.equal(refund.platformDebit, 500);
  const { body: { finances } } = await app.request('/api/staff/owner-dashboard?shopId=warszawa-demo', { headers: staff });
  assert.deepEqual(finances, { collected: 10000, refunded: 0, currency: 'PLN' });
});

test('Stripe Checkout zachowuje język rezerwacji i nazwę usługi', async t => {
  for (const [language, title] of [['en', 'Equipment booking'], ['pl', 'Rezerwacja sprzętu']]) {
    const { calls } = await fixture(t, false, undefined, { language });
    assert.equal(calls[0].body.get('locale'), language);
    assert.equal(calls[0].body.get('line_items[0][price_data][product_data][name]'), title);
  }
});
