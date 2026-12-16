import { test } from 'node:test';
import assert from 'node:assert/strict';
import { date, post, staff, stripeFixture } from './support-stripe.js';

for (const assisted of [false, true]) {
  const channel = assisted ? 'Link obsługi' : 'Widżet';
  test(channel + ' potwierdza wpłatę odczytaną po terminie przed spóźnionym powiadomieniem', async t => {
    const { app, advance, settle, path, notify } = await stripeFixture(t, assisted);
    settle();
    advance(assisted ? 7 : 15);
    await app.server.flushPayments();
    assert.equal((await app.request(path)).body.status, 'confirmed');
    assert.equal((await notify()).status, 200);
    assert.equal((await notify({ payment_status: 'unpaid' })).status, 200);
    assert.equal((await app.request('/api/staff/bookings', { headers: staff })).body.length, 1);
  });

  test(channel + ' zwraca wpłatę odczytaną dokładnie w chwili odbioru', async t => {
    const fixture = await stripeFixture(t, assisted);
    const { app, selection, advance, settle, path } = fixture;
    settle();
    advance((Date.parse(selection.slotId) - Date.parse(date)) / 60000 - (assisted ? 8 : 0));
    await app.server.flushPayments();
    assert.equal((await app.request(path)).body.status, 'refund_started');
    await checkFullRefund(fixture);
  });

  test(channel + ' zwalnia ostatnią sztukę i zwraca jedną późną wpłatę po konflikcie', async t => {
    const fixture = await stripeFixture(t, assisted);
    const { app, selection, advance, calls } = fixture;
    advance(assisted ? 7 : 15);
    await app.server.flushPayments();
    assert.match(calls.at(-1).url, /sessions\/cs_test_fixture\/expire$/);
    const rival = await post(app, '/api/checkouts', selection);
    assert.equal(rival.status, 201);
    await checkFullRefund(fixture);
  });
}

test('Wpłata odczytana po zastąpieniu linku obsługi powoduje jeden pełny zwrot', async t => {
  const fixture = await stripeFixture(t, true);
  const { app, selection, path, settle } = fixture;
  const replace = '/api/staff/shops/' + selection.shopId + '/payment-links/' + path.split('/').at(-1) + '/replace';
  const corrected = await post(app, replace, { ...selection, email: 'corrected@example.test',
    slotId: '2027-01-15T15:00:00.000Z', returnAt: '2027-01-15T16:30:00.000Z' }, staff);
  assert.equal(corrected.status, 201);
  settle();
  await app.server.flushPayments();
  assert.equal((await app.request(path)).body.status, 'refund_started');
  await checkFullRefund(fixture);
});

async function checkFullRefund({ app, path, calls, notify }) {
  for (let i = 0; i < 3; i++) {
    assert.equal((await notify()).status, 200);
    await app.server.flushPayments();
  }
  assert.equal((await app.request(path + '/payment-failure')).body.to, 'renter@example.test');
  assert.deepEqual((await app.request('/api/staff/bookings', { headers: staff })).body, []);
  const refunds = calls.filter(call => call.url.endsWith('/refunds'));
  assert.deepEqual(refunds.map(call => call.body.get('amount')), ['10000']);
}

test('Link do dokończenia rezerwacji czeka na wynik Stripe mimo wolnych rowerów i awarii odczytu', async t => {
  const { app, selection, advance, settle, path, notify, network } = await stripeFixture(t);
  const stock = await post(app, '/api/staff/shops/warszawa-demo/stock',
    { itemId: selection.categoryId, quantity: 2 }, staff);
  assert.equal(stock.status, 200);
  settle('unpaid');
  network.offline = true;
  advance(15);
  await assert.rejects(app.server.flushPayments());
  const resume = '/api' + (await app.request(path + '/resume-message')).body.resumeUrl;
  const state = async () => (await app.request(resume)).body.checkout.status;
  assert.equal(await state(), 'processing');
  assert.equal((await post(app, resume + '/confirm', {})).status, 409);
  network.offline = false;
  await app.server.flushPayments();
  assert.equal(await state(), 'processing');
  settle();
  await app.server.flushPayments();
  assert.equal(await state(), 'confirmed');
  await notify({}, undefined, undefined, { type: 'checkout.session.async_payment_succeeded' });
  assert.equal((await app.request('/api/staff/bookings', { headers: staff })).body.length, 1);
});

test('Ostateczna odmowa Stripe pozwala ponowić wybór, a późna wpłata za poprzedni wybór wraca do osoby wynajmującej', async t => {
  const { app, advance, settle, path, notify } = await stripeFixture(t);
  settle('unpaid');
  advance(15);
  const resume = '/api' + (await app.request(path + '/resume-message')).body.resumeUrl;
  await notify({ payment_status: 'unpaid' }, undefined, undefined, { type: 'checkout.session.async_payment_failed' });
  await notify({ payment_status: 'unpaid' });
  const { status, quoteVersion } = (await app.request(resume)).body.checkout;
  assert.equal(status, 'reconfirm');
  assert.equal((await post(app, resume + '/confirm', { quoteVersion })).body.checkout.status, 'held');
  await notify();
  assert.equal((await app.request(path)).body.status, 'refund_started');
});

test('Odrzucony zwrot po spóźnionej wpłacie jest widoczny dla obsługi i osoby wynajmującej', async t => {
  const { app, selection, advance, settle, id, calls, network } = await stripeFixture(t);
  settle();
  advance((Date.parse(selection.slotId) - Date.parse(date)) / 60000);
  await app.server.flushPayments();
  const status = async () => (await app.request('/stripe/status/' + id)).body.refund.status;
  assert.equal(await status(), 'pending');
  network.rejectRefund = true;
  await app.server.flushPayments();
  await app.server.flushPayments();
  assert.equal(await status(), 'failed');
  assert.equal(calls.filter(call => call.url.endsWith('/refunds')).length, 1);
  const route = '/api/staff/shops/warszawa-demo/unfulfilled-refunds';
  assert.equal((await app.request(route)).status, 401);
  const { body: [refund] } = await app.request(route, { headers: staff });
  assert.equal(refund.status, 'failed');
  assert.equal(refund.amount, 10000);
});
