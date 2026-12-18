import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failedBookingRefund, pendingBookingRefund, owner, post, registry } from './support-refund-cases.js';

function basic(username, password) {
  return { Authorization: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') };
}

test('Odczyt sprawy zwrotu zależy od wypożyczalni i przypisania do punktu', async t => {
  const demoOwners = [{ username: 'other-owner', password: 'other-password', partnerId: 'other-partner' }];
  const { app, id, bookingId, shopId, paymentId, amount, openedAt } = await failedBookingRefund(t, { demoOwners });
  const otherOwner = basic('other-owner', 'other-password');
  const worker = basic('refund-reader', 'worker-password');
  const path = `${registry}/${id}`;
  const read = (url, headers) => app.request(url, { headers });

  assert.equal((await read(registry)).status, 401);
  assert.equal((await read(path)).status, 401);
  const ownerList = await read(registry, owner);
  assert.equal(ownerList.status, 200);
  assert.deepEqual(ownerList.body.map(entry => entry.id), [id]);
  const ownerDetail = await read(path, owner);
  assert.equal(ownerDetail.status, 200);
  const { status, financialStatus, attempts, timeline, ...summary } = ownerDetail.body;
  assert.deepEqual({ ...summary, status }, ownerList.body[0]);
  assert.deepEqual(summary, { id, bookingId, shopId, paymentId, amount, remainingAmount: amount, partnerId: 'demo', openedAt });
  assert.equal(status, 'open');
  assert.equal(financialStatus, 'failed');
  assert.deepEqual(timeline, []);
  assert.deepEqual(attempts.map(({ amount, status }) => ({ amount, status })), [{ amount, status: 'failed' }]);

  assert.deepEqual(await read(registry, otherOwner), { status: 200, body: [] });
  const missing = await read(registry + '/missing', otherOwner);
  assert.equal(missing.status, 404);
  assert.deepEqual(await read(path, otherOwner), missing);

  const otherShop = await post(app, '/api/staff/shops', { name: 'Drugi Punkt' }, owner);
  assert.equal(otherShop.status, 201);
  assert.equal((await post(app, '/api/staff/members', {
    username: 'refund-reader', password: 'worker-password',
  }, owner)).status, 201);
  const assign = async (targetShop, assigned) => {
    assert.equal((await post(app, '/api/staff/members/refund-reader/assignments', {
      shopId: targetShop, assigned, canRefund: false,
    }, owner)).status, 200);
  };
  await assign(otherShop.body.id, true);
  assert.deepEqual(await read(registry, worker), { status: 200, body: [] });
  assert.deepEqual(await read(path, worker), missing);
  await assign(shopId, true);
  assert.deepEqual(await read(registry, worker), ownerList);
  assert.deepEqual(await read(path, worker), ownerDetail);
  const cancelled = await post(app, `/api/staff/bookings/${bookingId}/cancel`, {}, owner);
  assert.equal(cancelled.status, 200);
  const afterCancellation = await read(path, worker);
  assert.equal(afterCancellation.status, 200);
  assert.equal(afterCancellation.body.status, 'closed');
  assert.equal(afterCancellation.body.financialStatus, 'completed');
  assert.equal(afterCancellation.body.remainingAmount, 0);
  await assign(shopId, false);
  assert.deepEqual(await read(path, worker), missing);
});

test('Zgłoszenie i notatka są dostępne w przypisanym punkcie bez uprawnienia do zwrotów', async t => {
  const { app, id, bookingId, shopId } = await pendingBookingRefund(t, {
    demoOwners: [{ username: 'other-owner', password: 'other-password', partnerId: 'other-partner' }],
  });
  const worker = basic('refund-writer', 'worker-password');
  const otherOwner = basic('other-owner', 'other-password');
  const path = registry + '/' + id;
  const report = { message: 'Zwrot nadal oczekuje.' };
  const notes = { message: 'Osoba wynajmująca prosi o aktualizację.' };
  const read = (url, headers) => app.request(url, { headers });
  const pending = registry + '/pending';
  assert.equal((await post(app, '/api/staff/members', {
    username: 'refund-writer', password: 'worker-password',
  }, owner)).status, 201);
  assert.equal((await post(app, path + '/report', report)).status, 401);
  assert.equal((await post(app, path + '/notes', notes)).status, 401);
  assert.equal((await post(app, path + '/report', report, otherOwner)).status, 404);
  assert.equal((await post(app, path + '/report', report, worker)).status, 404);
  assert.deepEqual(await read(pending, worker), { status: 200, body: [] });
  assert.equal((await post(app, '/api/staff/members/refund-writer/assignments', {
    shopId, assigned: true, canRefund: false,
  }, owner)).status, 200);
  assert.deepEqual((await read(pending, worker)).body.map(entry => entry.id), [id]);
  assert.equal((await post(app, path + '/notes', notes, worker)).status, 404);
  assert.equal((await post(app, path + '/report', { message: ' ' }, worker)).status, 400);
  const refundHistory = '/api/staff/bookings/' + bookingId + '/refunds';
  const before = await read(refundHistory, owner);
  assert.equal(before.body[0].status, 'pending');
  assert.equal((await post(app, path + '/report', report, worker)).status, 200);
  assert.equal((await post(app, path + '/report', { message: 'Ponowne zgłoszenie.' }, owner)).status, 200);
  assert.equal((await post(app, path + '/notes', notes, otherOwner)).status, 404);
  const appended = await post(app, path + '/notes', notes, worker);
  assert.equal(appended.status, 200);
  assert.equal(appended.body.status, 'open');
  assert.equal(appended.body.financialStatus, 'pending');
  assert.deepEqual(appended.body.timeline.map(({ type, message }) => ({ type, message })), [
    { type: 'reported', message: report.message },
    { type: 'reported', message: 'Ponowne zgłoszenie.' },
    { type: 'noted', message: notes.message },
  ]);
  assert.equal(appended.body.timeline[2].actor, 'refund-writer');
  assert.deepEqual((await read(registry, owner)).body.map(entry => entry.id), [id]);
  assert.deepEqual(await read(pending, worker), { status: 200, body: [] });
  assert.deepEqual(await read(refundHistory, owner), before);

  const settled = await post(app, '/api/simulator/refunds/' + id, { status: 'completed' });
  assert.equal(settled.status, 200);
  const closed = await read(path, worker);
  assert.equal(closed.body.status, 'closed');
  assert.equal(closed.body.financialStatus, 'completed');
  assert.deepEqual(closed.body.timeline, appended.body.timeline);
});
