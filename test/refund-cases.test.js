import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failedBookingRefund, owner, post, registry } from './support-refund-cases.js';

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
  const { status, financialStatus, attempts, ...summary } = ownerDetail.body;
  assert.deepEqual({ ...summary, status }, ownerList.body[0]);
  assert.deepEqual(summary, { id, bookingId, shopId, paymentId, amount, remainingAmount: amount, partnerId: 'demo', openedAt });
  assert.equal(status, 'open');
  assert.equal(financialStatus, 'failed');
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
