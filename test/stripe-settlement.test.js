import { test } from 'node:test';
import assert from 'node:assert/strict';
import { date, post, staff, stripeFixture } from './support-stripe.js';

async function verifySettlement({ app, id, calls }, booking, amount, partnerDebit, platformDebit) {
  const history = async () => (await app.request('/api/staff/bookings/' + booking.id + '/refunds', { headers: staff })).body;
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
  const { body: [booking] } = await app.request('/api/staff/bookings', { headers: staff });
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
  const { body: [booking] } = await app.request('/api/staff/bookings', { headers: staff });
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
    assert.equal((await app.request('/api/staff/bookings', { headers: staff })).body[0].refundStatus, status);
    await app.server.flushPayments();
  }
});
