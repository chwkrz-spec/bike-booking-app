import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operator, date, post, staff, staffBookings, refundHistory, stripeFixture } from './support-stripe.js';

async function verifySettlement({ app, id, calls }, booking, amount, partnerDebit, platformDebit) {
  const history = () => refundHistory(app, booking);
  const finances = async () => (await app.request('/api/staff/owner-dashboard?shopId=warszawa-demo', { headers: staff })).body.finances;
  assert.equal(calls[0].body.get('payment_intent_data[application_fee_amount]'), '500');
  assert.equal((await history())[0].status, 'pending');
  assert.equal((await finances()).refunded, 0);
  await app.server.flushPayments();
  await app.server.flushPayments();
  assert.deepEqual(calls.filter(({ url }) => url.endsWith('/refunds')).map(({ body }) =>
    [body.get('amount'), body.get('refund_application_fee')]), [[String(amount), 'true']]);
  assert.deepEqual((await history()).map(r => [r.paymentId, r.amount, r.partnerDebit, r.platformDebit, r.status]),
    [[id, amount, partnerDebit, platformDebit, 'completed']]);
  assert.deepEqual(await finances(), { collected: 10000, refunded: amount, currency: 'PLN' });
}

test('Anulowanie przez obsługę zwraca całe 100 PLN mimo późnego terminu', async t => {
  const trial = await stripeFixture(t);
  const { app, notify } = trial;
  assert.equal((await notify()).status, 200);
  const [booking] = await staffBookings(app);
  assert.equal((await post(app, '/api/staff/bookings/' + booking.id + '/cancel', {}, staff)).status, 200);
  await verifySettlement(trial, booking, 10000, 9500, 500);
});

test('Usunięcie jednego z dwóch kasków przy odbiorze zwraca 10 PLN z wpłaty 100 PLN', async t => {
  const trial = await stripeFixture(t, false, undefined, { hourlyRate: 8000, accessoryRate: 1000 });
  const booking = await removeHelmet(trial);
  await verifySettlement(trial, booking, 1000, 950, 50);
});

async function removeHelmet({ app, notify, advance }) {
  assert.equal((await notify()).status, 200);
  const [booking] = await staffBookings(app);
  advance((Date.parse(booking.pickupAt) - Date.parse(date)) / 60000);
  const amendment = '/api/staff/shops/warszawa-demo/bookings/' + booking.id + '/amendment';
  const removedItems = [{ itemId: 'kask', quantity: 1 }];
  const { body: { eligibleCharges, revision } } = await post(app, amendment + '/preview', { removedItems }, staff);
  const amended = await post(app, amendment, {
    removedItems, charges: [{ id: eligibleCharges[0].id, quantity: 1 }],
    revision, expectedRefund: 1000, renterAgreed: true,
  }, staff);
  assert.equal(amended.status, 200);
  return booking;
}

test('Dodatkowy zwrot po zmianie rezerwacji nie ukrywa oczekującego ani nieudanego zwrotu za anulowanie', async t => {
  const trial = await stripeFixture(t, false, undefined, { hourlyRate: 8000, accessoryRate: 1000 });
  const { app, path, refundStatuses } = trial;
  const booking = await removeHelmet(trial);
  const message = (await app.request(path + '/confirmation')).body;
  const manage = '/api' + message.bookingUrl.replace('/booking/', '/bookings/');
  await post(app, '/api/staff/bookings/' + booking.id + '/cancel', {}, staff);
  refundStatuses.push('failed', 'pending', 'pending', 'pending', 'succeeded', 'failed');
  for (let i = 0; i < 4; i++) await app.server.flushPayments();
  for (const status of ['pending', 'failed']) {
    assert.equal((await app.request(manage)).body.refundStatus, status);
    assert.equal((await staffBookings(app))[0].refundStatus, status);
    await app.server.flushPayments();
  }
});

test('Rejestr grupuje próby tej samej należności i zachowuje drugą sprawę tej samej płatności', async t => {
  const trial = await stripeFixture(t, false, undefined, { hourlyRate: 8000, accessoryRate: 1000 });
  const { app, id, refundStatuses } = trial;
  const booking = await removeHelmet(trial);
  assert.equal((await post(app, '/api/staff/bookings/' + booking.id + '/cancel', {}, staff)).status, 200);

  await app.server.flushPayments();
  refundStatuses.push('failed', 'failed', 'failed');
  for (let i = 0; i < 3; i++) await app.server.flushPayments();

  const registry = '/api/operator/refund-cases';
  const read = path => app.request(path, { headers: operator });
  const { status, body: entries } = await read(registry);
  assert.equal(status, 200);
  assert.deepEqual(entries.map(entry => entry.amount).sort((a, b) => a - b), [1000, 9000]);
  for (const entry of entries) {
    assert.equal(entry.paymentId, id);
    assert.equal(entry.bookingId, booking.id);
    assert.equal(entry.status, 'open');
  }

  const amendment = await read(registry + '/' + entries.find(entry => entry.amount === 1000).id);
  assert.equal(amendment.status, 200);
  assert.deepEqual(amendment.body.attempts.map(({ amount, reason, status }) => [amount, reason, status]), [
    [1000, 'pickup-amendment', 'failed'],
    [1000, 'partner-cancellation', 'failed'],
  ]);
  const cancellation = await read(registry + '/' + entries.find(entry => entry.amount === 9000).id);
  assert.equal(cancellation.status, 200);
  assert.deepEqual(cancellation.body.attempts.map(({ amount, reason, status }) => [amount, reason, status]), [
    [9000, 'partner-cancellation', 'failed'],
  ]);
});
