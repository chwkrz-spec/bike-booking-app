import assert from 'node:assert/strict';
import { test } from 'node:test';
import { staffAuthorization, startTestApp } from './support.js';

const owner = { Authorization: staffAuthorization };
const shop = '/api/staff/shops/warszawa-demo';
const path = '/api/staff/owner-day?shopId=warszawa-demo';
const bike = 'rower-turystyczny';
const singleBike = [{ itemId: bike, quantity: 1 }];

async function configureCalendar(app) {
  const weeklyHours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .map((day) => [day, [['00:00', '24:00']]]));
  const result = await app.request(shop + '/settings', {
    method: 'POST', headers: owner, body: { weeklyHours, bookingHorizonMinutes: 10_080 },
  });
  assert.equal(result.status, 200);
}

async function book(app, pickup, intake, items = singleBike, renter = { email: 'renter@example.test', riderHeight: 176 }) {
  const post = (path, body = {}) => app.request(path, { method: 'POST', body });
  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: pickup, returnAt: intake, items,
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

test('Plan dnia liczy operacje i pokazuje spóźnione przyjęcie wyłącznie po wydaniu sprzętu', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const timestamp = (time) => '2027-01-15T' + time + ':00.000Z';


  assert.equal((await post(shop + '/stock', { itemId: bike, quantity: 3 }, owner)).status, 200);

  const issued = await book(app, timestamp('14:00'), timestamp('15:00'), singleBike, { email: 'issued@example.test', riderHeight: 176 });
  const missed = await book(app, timestamp('15:00'), timestamp('15:30'), singleBike, { email: 'missed@example.test', riderHeight: 176 });
  const planned = await book(app, timestamp('16:00'), timestamp('16:30'), [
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

  const bookingId = await book(app, '2027-01-15T14:00:00.000Z', '2027-01-15T15:00:00.000Z');
  const scope = '&bookingId=' + bookingId + '&operationType=pickup';
  const foreignDetail = await app.request('/api/staff/owner-day?shopId=' + otherShop.body.id + scope,
    { headers: otherOwner });
  assert.equal(foreignDetail.status, 200);
  assert.equal(foreignDetail.body.detail, null);
  const ownDetail = await app.request(path + scope, { headers: owner });
  assert.equal(ownDetail.body.detail.bookingId, bookingId);

  assert.equal((await post('/api/staff/members', { username: 'mechanik', password: 'owner-day-employee' }, owner)).status, 201);
  assert.equal((await post('/api/staff/members/mechanik/assignments', { shopId: 'warszawa-demo', canRefund: false }, owner)).status, 200);
  assert.equal((await app.request(path, { headers: employee })).status, 403);
});

test('Plan dnia zwraca pusty dzień w kalendarzu i używa dzisiejszej daty poza zakresem punktu', async (t) => {
  const app = await startTestApp(t);
  await configureCalendar(app);
  const load = (date) => app.request(path + '&date=' + date, { headers: owner });
  await book(app, '2027-01-16T14:00:00.000Z', '2027-01-16T15:00:00.000Z');
  await book(app, '2027-01-18T14:00:00.000Z', '2027-01-18T15:00:00.000Z');

  const empty = await load('2027-01-17');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.date, '2027-01-17');
  assert.equal(empty.body.today, '2027-01-15');
  assert.deepEqual(empty.body.calendar, { minDate: '2027-01-16', maxDate: '2027-01-18' });
  assert.deepEqual(empty.body.operations, []);
  assert.equal((await load('2027-01-19')).body.date, '2027-01-15');
  assert.equal((await load('2027-02-30')).status, 400);
});

test('Plan dnia zachowuje poprzedni termin w historii i datuje wykonanie pod planowanym dniem', async (t) => {
  const app = await startTestApp(t);
  await configureCalendar(app);
  const post = (path, body = {}) => app.request(path, { method: 'POST', body, headers: owner });
  const load = async (date) => (await app.request(path + '&date=' + date, { headers: owner })).body;
  const previousPickup = '2027-01-16T14:00:00.000Z';
  const bookingId = await book(app, previousPickup, '2027-01-16T15:00:00.000Z');
  const bookingPath = shop + '/bookings/' + bookingId;
  const missedId = await book(app, '2027-01-16T16:00:00.000Z', '2027-01-16T17:00:00.000Z');
  const cancelledId = await book(app, '2027-01-16T18:00:00.000Z', '2027-01-16T19:00:00.000Z');
  assert.equal((await post('/api/staff/bookings/' + cancelledId + '/cancel')).status, 200);
  const proposed = {
    pickupAt: '2027-01-17T14:00:00.000Z', returnAt: '2027-01-17T15:00:00.000Z', items: singleBike,
  };
  const preview = await post(bookingPath + '/change/preview', proposed);
  assert.equal(preview.status, 200);
  const { revision, quoteVersion } = preview.body;
  assert.equal((await post(bookingPath + '/change', { ...proposed, revision, quoteVersion, renterAgreed: true })).status, 200);

  const oldDay = await load('2027-01-16');
  assert.equal(oldDay.counts.plannedPickups, 1);
  assert.deepEqual(oldDay.operations.map(({ bookingId, status }) => [bookingId, status]), [
    [missedId, 'planned'], [missedId, 'planned'], [cancelledId, 'cancelled'], [cancelledId, 'cancelled'],
  ]);
  const newDay = await load('2027-01-17');
  assert.deepEqual(newDay.counts, { plannedPickups: 1, plannedReturns: 1, latePickups: 0, lateReturns: 0 });
  assert.deepEqual(newDay.operations[0].scheduleHistory, [
    { previousScheduledAt: previousPickup, scheduledAt: proposed.pickupAt, approvedAt: '2027-01-15T13:03:00.000Z' },
  ]);

  app.advance(24 * 60 + 4 * 60);
  const noShow = await post(shop + '/bookings/' + missedId + '/no-show');
  assert.equal(noShow.status, 200);
  const missedDay = await load('2027-01-16');
  assert.deepEqual(missedDay.counts, { plannedPickups: 0, plannedReturns: 0, latePickups: 0, lateReturns: 0 });
  assert.deepEqual(missedDay.operations.map(({ status, actualAt }) => [status, actualAt]), [
    ['no_show', '2027-01-16T17:03:00.000Z'], ['no_show', '2027-01-16T17:03:00.000Z'],
    ['cancelled', '2027-01-15T13:03:00.000Z'], ['cancelled', '2027-01-15T13:03:00.000Z'],
  ]);

  app.advance(21 * 60);
  assert.equal((await post(bookingPath + '/pickup', { items: [{ itemId: bike, units: ['TOUR-1'] }] })).status, 200);
  app.advance(10 * 60);
  assert.equal((await post(bookingPath + '/return')).status, 200);
  const history = await load('2027-01-17');
  assert.deepEqual(history.counts, { plannedPickups: 0, plannedReturns: 0, latePickups: 0, lateReturns: 0 });
  assert.deepEqual(history.operations.map(({ status, actualAt }) => [status, actualAt]), [
    ['completed', '2027-01-17T14:03:00.000Z'], ['completed', '2027-01-18T00:03:00.000Z'],
  ]);
  assert.deepEqual((await load('2027-01-18')).operations, []);
});

test('Bieżące zaległości punktu są niezależne od daty kalendarza i znikają po rozwiązaniu', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}) => app.request(path, { method: 'POST', body, headers: owner });
  const load = async (url = path) => {
    const response = await app.request(url, { headers: owner });
    assert.equal(response.status, 200);
    return response.body;
  };
  const alternate = await post('/api/staff/shops', { name: 'Drugi punkt' });
  assert.equal(alternate.status, 201);
  const issued = await book(app, '2027-01-15T14:00:00.000Z', '2027-01-15T15:00:00.000Z');
  const missed = await book(app, '2027-01-15T15:30:00.000Z', '2027-01-15T16:00:00.000Z');
  app.advance(57);
  assert.equal((await post(shop + '/bookings/' + issued + '/pickup', {
    items: [{ itemId: bike, units: ['TOUR-1'] }],
  })).status, 200);
  app.advance(24 * 60);

  const today = await load();
  const yesterday = await load(path + '&date=2027-01-15');
  assert.equal(today.date, '2027-01-16');
  assert.deepEqual(today.operations, []);
  assert.deepEqual(today.counts, { plannedPickups: 0, plannedReturns: 0, latePickups: 0, lateReturns: 0 });
  assert.deepEqual(today.attention.map(({ kind, operation }) => [kind, operation.bookingId, operation.type]), [
    ['overdue-operation', issued, 'return'],
    ['overdue-operation', missed, 'pickup'],
  ]);
  assert.deepEqual(today.attention, yesterday.attention);
  assert.deepEqual(today.attention[0].operation, yesterday.operations.find(
    ({ bookingId, type }) => bookingId === issued && type === 'return',
  ));
  assert.deepEqual((await load('/api/staff/owner-day?shopId=' + alternate.body.id)).attention, []);

  assert.equal((await post(shop + '/bookings/' + issued + '/return')).status, 200);
  assert.deepEqual((await load()).attention.map(({ operation }) => operation.bookingId), [missed]);
  assert.equal((await post(shop + '/bookings/' + missed + '/no-show')).status, 200);
  assert.deepEqual((await load()).attention, []);
});
