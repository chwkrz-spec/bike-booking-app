import assert from 'node:assert/strict';
import { staffAuthorization, startTestApp } from './support.js';

export const owner = { Authorization: staffAuthorization };
export const registry = '/api/staff/refund-cases';
export const post = (app, path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });

export async function pendingBookingRefund(t, options = {}) {
  const date = '2027-01-15T13:03:00.000Z';
  const app = await startTestApp(t, { ...options, date, allowSimulatedRefunds: true });
  const { body: offer } = await app.request('/api/offer');
  const { shopId, categoryId, slotId } = app.selection(offer);
  const accessory = 'kask';
  const held = await post(app, '/api/checkouts', {
    shopId, slotId, returnAt: offer.slots[0].returnAt,
    items: [{ itemId: categoryId, quantity: 1 }, { itemId: accessory, quantity: 1 }],
  });
  assert.equal(held.status, 201);
  const payment = await post(app, `/api/checkouts/${held.body.id}/payment`, {
    email: 'renter@example.test', phone: '+48 500 123 456', riderHeights: [176], acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  assert.equal((await post(app, `/api/simulator/payments/${paymentId}/pay`)).status, 200);
  const confirmed = await post(app, '/api/payment-notifications', { paymentId });
  assert.equal(confirmed.body.status, 'confirmed');
  const { bookingId } = confirmed.body;
  app.advance((Date.parse(slotId) - Date.parse(date)) / 60000);
  const amendment = `/api/staff/shops/${shopId}/bookings/${bookingId}/amendment`;
  const removedItems = [{ itemId: accessory, quantity: 1 }];
  const preview = await post(app, amendment + '/preview', { removedItems }, owner);
  assert.equal(preview.status, 200);
  const { revision, eligibleCharges: [{ id: chargeId, amount }] } = preview.body;
  const approval = await post(app, amendment, {
    removedItems, revision, charges: [{ id: chargeId, quantity: 1 }], expectedRefund: amount, renterAgreed: true,
  }, owner);
  assert.equal(approval.status, 200);
  const { id } = approval.body.refund;
  return { app, id, bookingId, shopId, paymentId, amount, openedAt: slotId };
}

export async function failedBookingRefund(t, options = {}) {
  const scenario = await pendingBookingRefund(t, options);
  const { app, id } = scenario;
  const failed = await post(app, `/api/simulator/refunds/${id}`, { status: 'failed' });
  assert.equal(failed.body.status, 'failed');
  return scenario;
}
