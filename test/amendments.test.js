import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { staffAuthorization, startTestApp } from './support.js';

const owner = { Authorization: staffAuthorization };
const shopId = 'warszawa-demo';
const tour = 'rower-turystyczny';
const child = 'rower-dzieciecy';
const helmet = 'kask';
const shop = '/api/staff/shops/' + shopId;
const pickupAt = '2027-01-16T09:00:00.000Z';
const returnAt = '2027-01-19T11:00:00.000Z';
const post = (app, path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });

async function configure(app, weeklyHours, rates) {
  assert.equal((await post(app, shop + '/settings', { maxRentalMinutes: 4_500, weeklyHours }, owner)).status, 200);
  assert.equal((await post(app, shop + '/catalog', { id: tour, kind: 'bike', name: 'Rower turystyczny', ...rates }, owner)).status, 200);
}

async function book(app, items, start = pickupAt, end = returnAt) {
  const held = await post(app, '/api/checkouts', { shopId, slotId: start, returnAt: end, items });
  assert.equal(held.status, 201);
  const checkout = '/api/checkouts/' + held.body.id;
  const bikeCount = held.body.items.filter(({ kind }) => kind === 'bike').reduce((sum, { quantity }) => sum + quantity, 0);
  const payment = await post(app, checkout + '/payment', {
    email: 'renter@example.test', phone: '+48 500 123 456', riderHeights: Array(bikeCount).fill(176), acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  assert.equal((await post(app, '/api/simulator/payments/' + paymentId + '/pay')).body.status, 'paid');
  const confirmation = await post(app, '/api/payment-notifications', { paymentId });
  assert.equal(confirmation.body.status, 'confirmed');
  return { ...confirmation.body, checkout, paymentId };
}

const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const allDay = Object.fromEntries(days.map((day) => [day, [['00:00', '24:00']]]));
const twoBikes = [{ itemId: tour, quantity: 1 }, { itemId: child, quantity: 1 }];
const amendment = (id) => shop + '/bookings/' + id + '/amendment';
const historyPath = (id) => '/api/staff/bookings/' + id + '/refunds';

test('Zmiana 74-godzinnej rezerwacji zwraca 240 PLN za zdjęty rower i od razu zwalnia jego dostępność', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-16T08:00:00.000Z', allowSimulatedRefunds: true });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: 10_000 });
  const booking = await book(app, twoBikes);
  const path = amendment(booking.bookingId);
  const removedItems = [{ itemId: tour, quantity: 1 }];
  app.advance(60);
  const review = await post(app, path + '/preview', { removedItems }, owner);
  assert.equal(review.status, 200);
  assert.equal(review.body.eligibleCharges.reduce((total, charge) => total + charge.amount, 0), 24_000);

  const freedPeriod = { shopId, slotId: '2027-01-16T09:30:00.000Z', returnAt: '2027-01-19T10:30:00.000Z', items: removedItems };
  assert.equal((await post(app, '/api/checkouts', freedPeriod)).status, 409);
  const input = {
    removedItems, charges: review.body.eligibleCharges.map(({ id, quantity }) => ({ id, quantity })),
    revision: review.body.revision, expectedRefund: 24_000, renterAgreed: true,
  };
  assert.equal((await post(app, path, { ...input, expectedRefund: 25_000 }, owner)).status, 409);
  const [result, retry] = await Promise.all([post(app, path, input, owner), post(app, path, input, owner)]);
  assert.equal(result.status, 200);
  assert.deepEqual(retry, result);
  assert.equal(result.body.refund.amount, 24_000);
  assert.equal(result.body.refund.status, 'pending');
  assert.equal(result.body.approvedBy, 'obsluga');
  assert.equal((await post(app, '/api/checkouts', freedPeriod)).status, 201);

  const simulator = '/api/simulator/refunds/' + result.body.refund.id;
  assert.equal((await post(app, simulator, { status: 'completed' })).body.status, 'completed');
  assert.equal((await post(app, simulator, { status: 'completed' })).status, 200);
  assert.equal((await post(app, simulator, { status: 'failed' })).status, 409);
  const { body: history } = await app.request(historyPath(booking.bookingId), { headers: owner });
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'completed');
  assert.equal(history[0].details.charges.reduce((total, charge) => total + charge.amount, 0), 24_000);
});

test('Zmiana rozlicza część opłaty po 24 godzinach i pokazuje odrzucony zwrot wybranych opłat', async (t) => {
  const operatorToken = 'refund-operator-test';
  const app = await startTestApp(t, { date: '2027-01-16T08:00:00.000Z', allowSimulatedRefunds: true, operatorToken });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: null });
  const booking = await book(app, [...twoBikes, { itemId: helmet, quantity: 2 }], pickupAt, '2027-01-17T10:00:00.000Z');
  const path = amendment(booking.bookingId);
  const removedItems = [{ itemId: tour, quantity: 1 }, { itemId: helmet, quantity: 2 }];
  app.advance(60);
  const { body: review } = await post(app, path + '/preview', { removedItems }, owner);
  const bikeCharge = review.eligibleCharges.find(({ itemId }) => itemId === tour);
  const helmetCharge = review.eligibleCharges.find(({ itemId }) => itemId === helmet);
  assert.equal(bikeCharge.originalAmount, 50_000);
  assert.equal(bikeCharge.amount, 2_000);
  assert.equal(helmetCharge.amount, 1_000);

  const input = { removedItems, charges: [{ id: helmetCharge.id, quantity: 1 }], revision: review.revision, expectedRefund: 500, renterAgreed: true };
  const { body: approved } = await post(app, path, input, owner);
  assert.equal(approved.refund.amount, 500);
  assert.deepEqual(approved.charges.map(({ itemId, quantity }) => ({ itemId, quantity })), [{ itemId: helmet, quantity: 1 }]);
  assert.equal((await post(app, '/api/simulator/refunds/' + approved.refund.id, { status: 'failed' })).body.status, 'failed');
  assert.equal((await post(app, path, input, owner)).body.refund.status, 'failed');
  const { body: [updated] } = await app.request(shop + '/bookings', { headers: owner });
  assert.equal(updated.amendments[0].refund.status, 'failed');
  assert.deepEqual(updated.allocatedItems.map(({ itemId }) => itemId), [child]);
  assert.equal(updated.partnerCancellationRefund, updated.total);
  const cancellation = await post(app, '/api/staff/bookings/' + booking.bookingId + '/cancel', {}, owner);
  assert.equal(cancellation.body.cancellationRefund, updated.total);
  const { body: history } = await app.request(historyPath(booking.bookingId), { headers: owner });
  assert.deepEqual(history.map(({ status, amount }) => [status, amount]), [['failed', 500], ['completed', updated.total]]);
  const refundCase = await app.request('/api/operator/refund-cases/' + approved.refund.id, {
    headers: { Authorization: 'Bearer ' + operatorToken },
  });
  assert.equal(refundCase.body.status, 'closed');
  assert.equal(refundCase.body.remainingAmount, 0);
  assert.equal(refundCase.body.financialStatus, 'completed');
  assert.equal(refundCase.body.attempts[1].appliedAmount, 500);
});

test('Tylko obsługa z uprawnieniem do zwrotów w punkcie zatwierdza zmianę przy odbiorze', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-16T08:00:00.000Z' });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: 10_000 });
  const worker = { Authorization: 'Basic ' + Buffer.from('zmiana:syntetyczne-haslo').toString('base64') };
  assert.equal((await post(app, '/api/staff/members', { username: 'zmiana', password: 'syntetyczne-haslo' }, owner)).status, 201);
  const assignments = '/api/staff/members/zmiana/assignments';
  assert.equal((await post(app, assignments, { shopId, canRefund: false }, owner)).status, 200);
  const booking = await book(app, twoBikes);
  app.advance(60);
  const path = amendment(booking.bookingId);
  const removedItems = [{ itemId: tour, quantity: 1 }];
  assert.equal((await post(app, path + '/preview', { removedItems }, worker)).status, 403);
  assert.equal((await post(app, path, { removedItems }, worker)).status, 403);
  assert.equal((await post(app, assignments, { shopId, canRefund: true }, owner)).status, 200);
  const { body: review } = await post(app, path + '/preview', { removedItems }, worker);
  const input = { removedItems, charges: [], revision: review.revision, expectedRefund: 0, renterAgreed: true };
  const approved = await post(app, path, input, worker);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.approvedBy, 'zmiana');
});

test('Przed odbiorem obsługa potwierdza dostępność i uzgodnioną cenę przed zmianą terminu', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-16T08:00:00.000Z' });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: null });
  const initialReturn = '2027-01-16T10:00:00.000Z';
  const items = [{ itemId: tour, quantity: 1 }];
  const booking = await book(app, items, pickupAt, initialReturn);
  await book(app, items, '2027-01-16T10:30:00.000Z', '2027-01-16T11:30:00.000Z');
  const path = shop + '/bookings/' + booking.bookingId + '/change';
  const proposed = { items, pickupAt: '2027-01-16T11:30:00.000Z', returnAt: '2027-01-16T12:30:00.000Z' };
  assert.equal((await post(app, path + '/preview', { ...proposed, pickupAt: '2027-01-16T11:00:00.000Z' }, owner)).status, 409);
  const adjusted = { ...proposed, returnAt: '2027-01-16T13:30:00.000Z' };
  const adjustedPreview = await post(app, path + '/preview', adjusted, owner);
  assert.equal(adjustedPreview.body.priceDifference, 2_000);
  assert.equal(adjustedPreview.body.canApprove, false);
  assert.equal((await post(app, path, { ...adjusted, ...adjustedPreview.body, renterAgreed: true }, owner)).status, 409);

  const preview = await post(app, path + '/preview', proposed, owner);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.priceDifference, 0);
  const approval = { ...proposed, revision: preview.body.revision, quoteVersion: preview.body.quoteVersion };
  assert.equal((await post(app, path, approval, owner)).status, 400);
  assert.equal((await post(app, path, { ...approval, renterAgreed: true }, owner)).status, 200);
  assert.equal((await post(app, '/api/checkouts', { shopId, slotId: pickupAt, returnAt: initialReturn, items })).status, 201);
  assert.equal((await post(app, '/api/checkouts', { shopId, slotId: proposed.pickupAt, returnAt: proposed.returnAt, items })).status, 409);

  const { body: confirmation } = await app.request(booking.checkout + '/confirmation');
  const { body: renterView } = await app.request('/api' + confirmation.bookingUrl.replace('/booking/', '/bookings/'));
  assert.equal(renterView.id, booking.bookingId);
  assert.equal(renterView.pickupAt, proposed.pickupAt);
  assert.equal(renterView.returnAt, proposed.returnAt);
  assert.equal(renterView.total, 2_000);
});

test('Po zamianie roweru przy odbiorze zwrot nadal odnosi się do pierwotnie opłaconej kategorii', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-16T08:00:00.000Z' });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: 10_000 });
  const booking = await book(app, twoBikes);
  assert.equal((await post(app, shop + '/stock', { itemId: tour, quantity: 0 }, owner)).status, 200);
  const base = shop + '/bookings/' + booking.bookingId;
  assert.equal((await post(app, base + '/substitute', { fromItemId: tour, toItemId: child, quantity: 1, revision: 0 }, owner)).status, 200);
  app.advance(60);
  const removedItems = [{ itemId: tour, quantity: 1 }];
  const review = await post(app, base + '/amendment/preview', { removedItems }, owner);
  assert.equal(review.status, 200);
  const { eligibleCharges, revision, substitutionRevision } = review.body;
  assert.deepEqual(new Set(eligibleCharges.map(({ itemId }) => itemId)), new Set([tour]));
  const charges = eligibleCharges.map(({ id, quantity }) => ({ id, quantity }));
  const approval = await post(app, base + '/amendment', {
    removedItems, charges, revision, substitutionRevision, expectedRefund: 24_000, renterAgreed: true,
  }, owner);
  assert.equal(approval.status, 200);
  assert.equal(approval.body.refund.amount, 24_000);
  const { body: [updated] } = await app.request(shop + '/bookings', { headers: owner });
  assert.deepEqual(updated.allocatedItems.map(({ itemId, quantity }) => [itemId, quantity]), [[child, 1]]);
});

test('Anulowanie przez Partnera uzupełnia pełny zwrot po odrzuceniu oczekującego zwrotu przy odbiorze', async (t) => {
  const operatorToken = 'refund-operator-test';
  const app = await startTestApp(t, { date: '2027-01-16T08:00:00.000Z', allowSimulatedRefunds: true, operatorToken });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: 10_000 });
  const booking = await book(app, twoBikes);
  app.advance(60);
  const path = amendment(booking.bookingId);
  const removedItems = [{ itemId: tour, quantity: 1 }];
  const { body: review } = await post(app, path + '/preview', { removedItems }, owner);
  const approval = await post(app, path, {
    removedItems, charges: review.eligibleCharges.map(({ id, quantity }) => ({ id, quantity })),
    revision: review.revision, expectedRefund: 24_000, renterAgreed: true,
  }, owner);
  assert.equal(approval.status, 200);
  assert.equal(approval.body.refund.status, 'pending');
  const cancelPath = '/api/staff/bookings/' + booking.bookingId + '/cancel';
  const initial = await post(app, cancelPath, {}, owner);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.cancellationRefund, initial.body.total - 24_000);

  const resolvePath = '/api/simulator/refunds/' + approval.body.refund.id;
  const resolutions = await Promise.all([
    post(app, resolvePath, { status: 'failed' }), post(app, resolvePath, { status: 'failed' }),
  ]);
  assert.deepEqual(resolutions.map(({ body }) => body.status), ['failed', 'failed']);
  const registryPath = '/api/operator/refund-cases';
  const headers = { Authorization: 'Bearer ' + operatorToken };
  const registry = await app.request(registryPath, { headers });
  assert.equal(registry.status, 200);
  assert.deepEqual(registry.body.map(({ bookingId, amount, remainingAmount, status }) => ({ bookingId, amount, remainingAmount, status })), [
    { bookingId: booking.bookingId, amount: 24_000, remainingAmount: 0, status: 'closed' },
  ]);
  const detail = await app.request(registryPath + '/' + approval.body.refund.id, { headers });
  assert.equal(detail.body.financialStatus, 'completed');
  assert.equal(detail.body.remainingAmount, 0);
  assert.equal((await post(app, resolvePath, { status: 'failed' })).status, 200);
  assert.deepEqual(await app.request(registryPath + '/' + approval.body.refund.id, { headers }), detail);

  const { body: history } = await app.request(historyPath(booking.bookingId), { headers: owner });
  assert.deepEqual(history.map(({ reason, status, amount }) => [reason, status, amount]), [
    ['pickup-amendment', 'failed', 24_000],
    ['partner-cancellation', 'completed', initial.body.total - 24_000],
    ['partner-cancellation', 'completed', 24_000],
  ]);
  const completed = history.filter(({ status }) => status === 'completed');
  assert.equal(completed.reduce((sum, entry) => sum + entry.platformDebit, 0), completed[0].originalCommission);
  assert.equal((await post(app, cancelPath, {}, owner)).body.cancellationRefund, initial.body.total);
  const { body: confirmation } = await app.request(booking.checkout + '/confirmation');
  const { body: renterView } = await app.request('/api' + confirmation.bookingUrl.replace('/booking/', '/bookings/'));
  assert.equal(renterView.cancellationRefund, initial.body.total);
});

test('Potwierdzenia częściowe rozliczają właściwą sprawę tylko raz', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'refund-case-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'booking.db');
  const operatorToken = 'refund-operator-test';
  const app = await startTestApp(t, {
    databasePath, date: '2027-01-16T08:00:00.000Z', allowSimulatedRefunds: true, operatorToken,
  });
  await configure(app, allDay, { hourlyRate: 2_000, dayRate: null, fullDayRate: 10_000 });
  const { paymentId } = await book(app, twoBikes);

  // The simulator confirms outcomes through HTTP. Seed the prior payout requests because
  // the register itself does not initiate a partial retry.
  const db = new DatabaseSync(databasePath);
  try {
    const seedRequest = db.prepare(`INSERT INTO refund_requests
      (id, payment_id, request_key, amount, original_amount, original_commission, platform_debit, reason, requested_at, status)
      SELECT ?, p.id, ?, ?, c.total, ROUND(c.total / 20.0), ?, 'pickup-amendment', ?, 'pending'
      FROM payments p JOIN checkouts c ON c.id = p.checkout_id WHERE p.id = ?`);
    const time = Date.parse(pickupAt);
    for (const [id, amount] of [['first', 12_000], ['independent', 9_000], ['partial', 8_000], ['balance', 4_000]]) {
      seedRequest.run(id, id, amount, amount / 20, time, paymentId);
    }
    db.prepare('INSERT INTO refund_allocations VALUES (?, ?, ?), (?, ?, ?)')
      .run('partial', 'first', 8_000, 'balance', 'first', 4_000);
  } finally {
    db.close();
  }

  const resolve = async (id, status) => {
    assert.equal((await post(app, '/api/simulator/refunds/' + id, { status })).status, 200);
  };
  const registry = '/api/operator/refund-cases';
  const read = path => app.request(path, { headers: { Authorization: 'Bearer ' + operatorToken } });
  const detail = async id => {
    const result = await read(registry + '/' + id);
    assert.equal(result.status, 200);
    return result.body;
  };

  await resolve('first', 'failed');
  await resolve('independent', 'failed');
  const independent = await detail('independent');
  assert.equal(independent.status, 'open');
  assert.equal(independent.remainingAmount, 9_000);
  await resolve('partial', 'completed');
  const partial = await detail('first');
  assert.equal(partial.amount, 12_000);
  assert.equal(partial.remainingAmount, 4_000);
  assert.equal(partial.status, 'open');
  await resolve('partial', 'completed');
  assert.deepEqual(await detail('first'), partial);
  await resolve('balance', 'completed');
  const settled = await detail('first');
  assert.equal(settled.status, 'closed');
  assert.equal(settled.financialStatus, 'completed');
  assert.equal(settled.remainingAmount, 0);
  assert.deepEqual(await detail('independent'), independent);
  assert.deepEqual((await read(registry)).body.map(({ id, status, remainingAmount }) => [id, status, remainingAmount]), [
    ['first', 'closed', 0], ['independent', 'open', 9_000],
  ]);
});
