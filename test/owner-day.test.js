import assert from 'node:assert/strict';
import { test } from 'node:test';
import { staffAuthorization, startTestApp } from './support.js';

const owner = { Authorization: staffAuthorization };
const shop = '/api/staff/shops/warszawa-demo';
const path = '/api/staff/owner-day?shopId=warszawa-demo';
const bike = 'rower-turystyczny';

test('Plan dnia liczy operacje i pokazuje spóźnione przyjęcie wyłącznie po wydaniu sprzętu', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const timestamp = (time) => '2027-01-15T' + time + ':00.000Z';

  async function book(pickup, intake, items, renter) {
    const hold = await post('/api/checkouts', {
      shopId: 'warszawa-demo', slotId: timestamp(pickup), returnAt: timestamp(intake), items,
    });
    assert.equal(hold.status, 201);
    const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
      ...renter, phone: '+48 500 123 456', acceptedTerms: true,
    });
    assert.equal(payment.status, 200);
    const paymentId = payment.body.paymentUrl.split('/').at(-1);
    await post('/api/simulator/payments/' + paymentId + '/pay');
    const { body } = await post('/api/payment-notifications', { paymentId });
    assert.equal(body.status, 'confirmed');
    return body.bookingId;
  }

  assert.equal((await post(shop + '/stock', { itemId: bike, quantity: 3 }, owner)).status, 200);

  const singleBike = [{ itemId: bike, quantity: 1 }];
  const issued = await book('14:00', '15:00', singleBike, { email: 'issued@example.test', riderHeight: 176 });
  const missed = await book('15:00', '15:30', singleBike, { email: 'missed@example.test', riderHeight: 176 });
  const planned = await book('16:00', '16:30', [
    { itemId: bike, quantity: 2 },
    { itemId: 'kask', quantity: 2 },
  ], { email: 'planned@example.test', riderHeights: [176, 180] });

  app.advance(57);
  assert.equal((await post(shop + '/bookings/' + issued + '/pickup', {
    items: [{ itemId: bike, units: ['TOUR-1'] }],
  }, owner)).status, 200);
  app.advance(91);

  const response = await app.request(path, { headers: owner });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.counts, { plannedPickups: 1, plannedReturns: 1, latePickups: 1, lateReturns: 1 });
  const outcomes = response.body.operations.map(({ bookingId, type, status }) => [bookingId, type, status]);
  assert.deepEqual(outcomes.sort(), [
    [issued, 'pickup', 'completed'],
    [issued, 'return', 'late'],
    [missed, 'pickup', 'late'],
    [missed, 'return', 'unissued'],
    [planned, 'pickup', 'planned'],
    [planned, 'return', 'planned'],
  ].sort());
  const pickup = response.body.operations.find(({ type, bookingId }) => type === 'pickup' && bookingId === planned);
  assert.equal(pickup.scheduledAt, timestamp('16:00'));
  assert.deepEqual(pickup.renter, { email: 'planned@example.test', phone: '+48 500 123 456' });
  assert.deepEqual(pickup.items, [
    { kind: 'bike', name: 'Rower turystyczny', quantity: 2 },
    { kind: 'accessory', name: 'Kask', quantity: 2 },
  ]);
});

test('Plan dnia wymaga uprawnień właściciela do wybranego punktu', async (t) => {
  const app = await startTestApp(t, {
    demoOwners: [{ username: 'other-owner', password: 'owner-day-other', partnerId: 'other-partner' }],
  });
  const otherOwner = { Authorization: 'Basic ' + Buffer.from('other-owner:owner-day-other').toString('base64') };
  const employee = { Authorization: 'Basic ' + Buffer.from('mechanik:owner-day-employee').toString('base64') };
  const post = (path, body, headers) => app.request(path, { method: 'POST', body, headers });

  const otherShop = await post('/api/staff/shops', { name: 'Punkt innej wypożyczalni' }, otherOwner);
  assert.equal(otherShop.status, 201);
  assert.equal((await app.request('/api/staff/owner-day?shopId=' + otherShop.body.id, { headers: owner })).status, 404);
  assert.equal((await app.request(path, { headers: otherOwner })).status, 404);
  assert.equal((await app.request(path)).status, 401);

  assert.equal((await post('/api/staff/members', { username: 'mechanik', password: 'owner-day-employee' }, owner)).status, 201);
  assert.equal((await post('/api/staff/members/mechanik/assignments', { shopId: 'warszawa-demo', canRefund: false }, owner)).status, 200);
  assert.equal((await app.request(path, { headers: employee })).status, 403);
});
