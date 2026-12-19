import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { staffAuthorization, startTestApp } from './support.js';

export const staff = { Authorization: staffAuthorization };
export const account = 'acct_test';
export const operator = { Authorization: 'Bearer refund-operator-test' };
export const secret = 'whsec_fixture';
export const date = '2027-01-15T13:03:00.000Z';
export const post = (app, path, body, headers) => app.request(path, { method: 'POST', body, headers });

export async function staffBookings(app) {
  return (await app.request('/api/staff/bookings', { headers: staff })).body;
}

export async function refundHistory(app, booking) {
  return (await app.request('/api/staff/bookings/' + booking.id + '/refunds', { headers: staff })).body;
}

export async function stripeHarness(t, { assisted = false, databasePath, operatorActor, clockDate = date } = {}) {
  let elapsed = 0;
  const calls = [];
  let session;
  const network = {};
  const refunds = new Map();
  const refundKeys = new Map();
  const refundStatuses = [];
  let checkoutCount = 0;
  const stripe = {
    active: true, account, key: 'sk_test_fixture', secret, blik: !assisted, origin: 'http://127.0.0.1:3000',
    async transport(url, { headers, body }) {
      assert.equal(headers['Stripe-Account'], account);
      calls.push({ url, headers, body });
      if (url.endsWith('sessions')) {
        const id = ++checkoutCount === 1 ? 'cs_test_fixture' : 'cs_test_fixture_' + checkoutCount;
        session = { id, url: 'https://checkout.stripe.com/c/pay/test',
          livemode: false, status: 'open', currency: 'pln', client_reference_id: body.get('client_reference_id'),
          amount_total: Number(body.get('line_items[0][price_data][unit_amount]')) };
        return Response.json(session);
      }
      if (url.endsWith('refunds')) {
        if (network.rejectRefund) return Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 });
        const token = headers['Idempotency-Key'];
        if (refundKeys.has(token)) return Response.json(refundKeys.get(token));
        const refund = { id: 're_test_' + (refunds.size + 1), payment_intent: 'pi_demo', amount: Number(body.get('amount')),
          metadata: { request_id: body.get('metadata[request_id]') }, currency: 'pln', status: 'pending' };
        refunds.set(refund.id, refund);
        refundKeys.set(token, { ...refund });
        return Response.json(refund);
      }
      const refund = refunds.get(url.split('/').at(-1));
      if (refund) {
        if (refund.status === 'pending') refund.status = refundStatuses.shift() ?? 'succeeded';
        return Response.json(refund);
      }
      if (network.offline) throw new Error('Stripe unavailable');
      if (url.endsWith('/expire')) Object.assign(session, { status: 'expired', payment_status: 'unpaid' });
      return Response.json(session);
    },
  };
  const app = await startTestApp(t, { stripe, date: clockDate, allowSimulatedRefunds: true, operatorToken: 'refund-operator-test', operatorActor, ...(databasePath && { databasePath }) });
  function notify(change = {}, owner = account, signature, { previousAttributes, ...event } = {}) {
    const body = { account: owner, type: 'checkout.session.completed', livemode: false, ...event,
      data: { object: { ...session, payment_status: 'paid', payment_intent: 'pi_demo', ...change },
        ...(previousAttributes && { previous_attributes: previousAttributes }) } };
    const ts = Date.parse(clockDate) / 1000 + elapsed * 60;
    const hmac = createHmac('sha256', secret).update(ts + '.' + JSON.stringify(body)).digest('hex');
    return post(app, '/api/stripe/webhook', body, { 'stripe-signature': signature ?? 't=' + ts + ',v1=' + hmac });
  }
  const advance = minutes => { elapsed += minutes; app.advance(minutes); };
  return { app, notify, calls, stripe, refundStatuses, advance, settle, network };

  function settle(payment_status = 'paid') {
    Object.assign(session, { status: 'complete', payment_status, payment_intent: 'pi_demo' });
  }
}

export async function stripeFixture(t, assisted = false, databasePath, { hourlyRate = 10000, accessoryRate, language = 'pl', operatorActor, clockDate } = {}) {
  const { app, notify, calls, stripe, refundStatuses, advance, settle, network } = await stripeHarness(t, { assisted, databasePath, operatorActor, clockDate });
  const shop = '/api/staff/shops/warszawa-demo';
  await post(app, shop + '/catalog', { id: 'rower-turystyczny', kind: 'bike', name: 'Rower turystyczny',
    hourlyRate, dayRate: null, fullDayRate: null }, staff);
  await post(app, '/api/staff/cancellation-policy', {
    freeCancellationMinutes: 1440, lateRefundPercent: 40, noShowGraceMinutes: 45,
  }, staff);
  const selection = app.selection((await app.request('/api/offer')).body);
  if (language === 'en') {
    await post(app, shop + '/renter-copy', { termsEn: 'Return the equipment on time.' }, staff);
    selection.language = language;
  }
  if (accessoryRate !== undefined) {
    await post(app, shop + '/catalog', { id: 'kask', kind: 'accessory', name: 'Kask', bookingRate: accessoryRate }, staff);
    selection.items = [{ itemId: selection.categoryId, quantity: 1 }, { itemId: 'kask', quantity: 2 }];
  }
  const email = 'renter@example.test';
  const hold = assisted ? (await post(app, shop + '/payment-links', { ...selection, email, requestId: randomUUID() }, staff)).body.checkout
    : (await post(app, '/api/checkouts', selection)).body;
  const path = '/api/checkouts/' + hold.id;
  if (assisted) advance(8);
  const details = assisted ? { termsVersion: hold.termsVersion } : { requestResumeLink: true, email, phone: '+48 500 123 456' };
  const payment = await post(app, path + '/payment', { ...details, acceptedTerms: true, riderHeights: [176] });
  assert.equal(payment.status, 200, JSON.stringify(payment.body));
  const open = () => fetch(app.origin + payment.body.paymentUrl, { redirect: 'manual' });
  assert.equal((await open()).headers.get('location'), 'https://checkout.stripe.com/c/pay/test');
  await open();
  assert.equal(calls.length, 1);
  return { app, path, selection, notify, calls, stripe, refundStatuses, advance, settle, network, open, id: calls[0].body.get('client_reference_id') };
}
