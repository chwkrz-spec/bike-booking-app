import assert from 'node:assert/strict';
import { staffAuthorization, startTestApp } from './support.js';

export const operatorToken = 'refund-operator-test';
export const operatorActor = 'operator-anna';
export const registry = '/api/operator/refund-cases';
export const operatorHeaders = { Authorization: 'Bearer ' + operatorToken };
export const ownerHeaders = { Authorization: staffAuthorization };

export async function failedRefundCase(t, options) {
  const app = await startTestApp(t, { allowSimulatedRefunds: true, operatorToken, operatorActor, ...options });
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const held = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: '2027-01-15T14:00:00.000Z', returnAt: '2027-01-15T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }, { itemId: 'kask', quantity: 1 }],
  });
  assert.equal(held.status, 201);
  const payment = await post('/api/checkouts/' + held.body.id + '/payment', {
    email: 'renter@example.test', phone: '+48 500 123 456', riderHeights: [176], acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  assert.equal((await post('/api/simulator/payments/' + paymentId + '/pay')).body.status, 'paid');
  const booking = await post('/api/payment-notifications', { paymentId });
  assert.equal(booking.body.status, 'confirmed');
  const bookingId = booking.body.bookingId;
  app.advance(57);
  const amendment = '/api/staff/shops/warszawa-demo/bookings/' + bookingId + '/amendment';
  const removedItems = [{ itemId: 'kask', quantity: 1 }];
  const { body: review } = await post(amendment + '/preview', { removedItems }, ownerHeaders);
  const changed = await post(amendment, {
    removedItems, charges: [{ id: review.eligibleCharges[0].id, quantity: 1 }],
    revision: review.revision, expectedRefund: 500, renterAgreed: true,
  }, ownerHeaders);
  assert.equal(changed.status, 200);
  const history = () => app.request('/api/staff/bookings/' + bookingId + '/refunds', { headers: ownerHeaders });
  const [refund] = (await history()).body;
  assert.equal(refund.status, 'pending');
  assert.equal((await post('/api/simulator/refunds/' + refund.id, { status: 'failed' })).status, 200);
  return { app, post, bookingId, refund, history, casePath: registry + '/' + refund.id };
}
