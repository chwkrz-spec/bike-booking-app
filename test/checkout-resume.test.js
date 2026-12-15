import assert from 'node:assert/strict';
import { test } from 'node:test';
import { staffAuthorization, startTestApp } from './support.js';

const renterDetails = {
  email: 'powrot@example.test',
  phone: '+48 500 123 456',
  riderHeights: [179],
  acceptedTerms: true,
  requestResumeLink: true,
};
const post = (app, path, body, headers) => app.request(path, { method: 'POST', body, headers });
const staffHeaders = { Authorization: staffAuthorization };
const checkoutPath = (checkout) => '/api/checkouts/' + checkout.id;
const privateApi = (message) => '/api' + message.resumeUrl;

async function begin(app) {
  const { body: offer } = await app.request('/api/offer');
  const { body: checkout, status } = await post(app, '/api/checkouts', {
    shopId: offer.shop.id,
    categoryId: offer.category.id,
    slotId: '2027-01-15T16:00:00.000Z',
    returnAt: '2027-01-15T17:00:00.000Z',
  });
  assert.equal(status, 201);
  return checkout;
}

async function expireIntoResumeLink(app, checkout, overrides = {}) {
  const payment = await post(app, checkoutPath(checkout) + '/payment', { ...renterDetails, ...overrides });
  assert.equal(payment.status, 200);
  assert.equal(payment.body.resumeRequested, true);
  assert.equal((await app.request(checkoutPath(checkout) + '/resume-message')).status, 404);
  app.advance(15);
  const message = await app.request(checkoutPath(checkout) + '/resume-message');
  assert.equal(message.status, 200);
  return message.body;
}

test('Link wysyła się dopiero po 15 minutach bez zapłaty, a opłacona lub niezamówiona sesja go nie wysyła', async (t) => {
  const app = await startTestApp(t);

  // Opłacona w ciągu 15 minut -> brak linku do wznowienia
  const paidCheckout = await begin(app);
  const { body: paidPayment } = await post(app, checkoutPath(paidCheckout) + '/payment', renterDetails);
  const paidId = paidPayment.paymentUrl.split('/').at(-1);
  app.advance(5);
  await post(app, '/api/simulator/payments/' + paidId + '/pay', {});
  assert.equal((await post(app, '/api/payment-notifications', { paymentId: paidId })).body.status, 'confirmed');
  app.advance(20);
  assert.equal((await app.request(checkoutPath(paidCheckout) + '/resume-message')).status, 404);

  // Bez zaznaczonego pola wyboru -> brak linku po wygaśnięciu okna płatności
  const optOutCheckout = await app.request('/api/checkouts', {
    method: 'POST',
    body: {
      shopId: paidCheckout.shopId,
      categoryId: paidCheckout.categoryId,
      slotId: '2027-01-15T17:00:00.000Z',
      returnAt: '2027-01-15T18:00:00.000Z',
    },
  });
  await post(app, checkoutPath(optOutCheckout.body) + '/payment', { ...renterDetails, requestResumeLink: false });
  app.advance(15);
  assert.equal((await app.request(checkoutPath(optOutCheckout.body) + '/resume-message')).status, 404);
});

test('Po nieopłaconych 15 minutach link działa 24h od wysłania, wymaga potwierdzenia ceny i angażuje zapas raz', async (t) => {
  const app = await startTestApp(t);
  const checkout = await begin(app);
  app.advance(3);
  const payment = await post(app, checkoutPath(checkout) + '/payment', renterDetails);
  assert.equal(payment.status, 200);
  assert.equal(payment.body.resumeRequested, true);
  assert.equal((await app.request(checkoutPath(checkout) + '/resume-message')).status, 404);
  // Nawet jeśli odpytanie/wysyłka nastąpi 4 minuty po upływie 15-minutowego okna, link działa pełne 24h od wysłania
  app.advance(19);
  const messageResponse = await app.request(checkoutPath(checkout) + '/resume-message');
  assert.equal(messageResponse.status, 200);
  const message = messageResponse.body;
  assert.equal(message.to, renterDetails.email);
  assert.match(message.resumeUrl, /^\/checkout-resume\/[a-zA-Z0-9_-]{43}$/);
  assert.match(message.subject, /dokończ/i);
  assert.ok(message.content.includes(message.resumeUrl));
  assert.equal(message.expiresAt, '2027-01-16T13:25:00.000Z');

  const path = privateApi(message);
  const before = await app.request(path);
  assert.equal(before.body.checkout.status, 'reconfirm');
  assert.equal(before.body.checkout.total, checkout.total);

  const catalog = '/api/staff/shops/' + checkout.shopId + '/catalog';
  const rates = { hourlyRate: 3500, dayRate: 8000, fullDayRate: 10000 };
  assert.equal((await post(app, catalog, { id: checkout.categoryId, kind: 'bike', name: 'Rower turystyczny', ...rates }, staffHeaders)).status, 200);
  const confirm = (quoteVersion) => post(app, path + '/confirm', { quoteVersion });
  assert.equal((await confirm(before.body.checkout.quoteVersion)).status, 409);

  const updated = await app.request(path);
  assert.equal(updated.body.checkout.total, 3500);
  const attempts = await Promise.all([confirm(updated.body.checkout.quoteVersion), confirm(updated.body.checkout.quoteVersion)]);
  assert.deepEqual(attempts.map(({ status }) => status), [200, 200]);
  assert.equal(attempts[0].body.checkout.id, attempts[1].body.checkout.id);
  assert.notEqual(attempts[0].body.checkout.id, checkout.id);
  assert.equal(attempts[0].body.checkout.expiresAt, '2027-01-15T13:40:00.000Z');
  assert.equal(attempts[0].body.draft.email, renterDetails.email);
  assert.equal(attempts[0].body.draft.phone, renterDetails.phone);
  assert.deepEqual(attempts[0].body.draft.riderHeights, [179]);
  assert.equal(attempts[0].body.draft.acceptedTerms, false);
});

test('Link w ciągu 24 godzin od wysłania pokazuje utratę dostępności, a potem wygasa', async (t) => {
  const app = await startTestApp(t);
  const checkout = await begin(app);
  const message = await expireIntoResumeLink(app, checkout);
  const path = privateApi(message);
  const { body: preview } = await app.request(path);
  await post(app, '/api/staff/shops/' + checkout.shopId + '/stock',
    { itemId: checkout.categoryId, quantity: 0 }, staffHeaders);
  assert.equal((await post(app, path + '/confirm', { quoteVersion: preview.checkout.quoteVersion })).status, 409);
  const unavailable = await app.request(path);
  assert.equal(unavailable.body.checkout.status, 'unavailable');
  assert.match(unavailable.body.checkout.reason, /sprzęt/i);

  app.advance(1439);
  assert.equal((await app.request(path)).status, 200);
  app.advance(1);
  assert.equal((await app.request(path)).status, 410);
  assert.equal((await post(app, path + '/confirm', { quoteVersion: preview.checkout.quoteVersion })).status, 410);
});

test('Spóźniona weryfikacja płatności ze wznowionego linku wstrzymuje nową próbę i pokazuje wynik', async (t) => {
  const app = await startTestApp(t);
  const checkout = await begin(app);
  const message = await expireIntoResumeLink(app, checkout);
  const path = privateApi(message);
  const { body: preview } = await app.request(path);
  const { body: reconfirmed } = await post(app, path + '/confirm', { quoteVersion: preview.checkout.quoteVersion });

  const { body: payment } = await post(app, checkoutPath(reconfirmed.checkout) + '/payment', {
    email: renterDetails.email, phone: '+48 500 123 456', riderHeights: [182], acceptedTerms: true,
  });
  assert.equal(payment.status, 'payment');
  assert.equal((await app.request(path)).body.checkout.status, 'payment');
  const paymentId = payment.paymentUrl.split('/').at(-1);
  await post(app, '/api/simulator/payments/' + paymentId + '/pay', {});
  app.advance(15);
  assert.equal((await app.request(path)).body.checkout.status, 'processing');
  assert.equal((await post(app, path + '/confirm', {})).status, 409);
  assert.equal((await post(app, '/api/payment-notifications', { paymentId })).body.status, 'confirmed');
  const { body: confirmation } = await app.request(path);
  assert.equal(confirmation.checkout.status, 'confirmed');
  assert.deepEqual(confirmation.draft.riderHeights, [182]);
});

test('Zamówiony link jest wysyłany po wygaśnięciu i ponawiany bez duplikatu', async (t) => {
  const { createEmailSimulator } = await import('../src/email-delivery.js');
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://booking.example.test' });
  const checkout = await begin(app);
  await post(app, checkoutPath(checkout) + '/payment', renterDetails);
  await app.flushEmail();
  assert.equal(delivery.attempts.length, 0);
  app.advance(15);
  await app.flushEmail();
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  assert.equal(delivery.attempts.length, 2);
  assert.deepEqual(delivery.attempts[0], delivery.attempts[1]);
  const message = (await app.request(checkoutPath(checkout) + '/resume-message')).body;
  assert.equal(delivery.accepted[0].to, renterDetails.email);
  assert.ok(delivery.accepted[0].text.includes('https://booking.example.test' + message.resumeUrl));
});

test('Płatność przed pierwszą próbą wstrzymuje wysyłkę oczekującego linku', async (t) => {
  const { createEmailSimulator } = await import('../src/email-delivery.js');
  const delivery = createEmailSimulator();
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://booking.example.test' });
  const checkout = await begin(app);
  const payment = await post(app, checkoutPath(checkout) + '/payment', renterDetails);
  const id = payment.body.paymentUrl.split('/').at(-1);
  app.advance(15);
  assert.equal((await app.request(checkoutPath(checkout) + '/resume-message')).status, 200);
  app.advance(-1); // Symuluj późne nadejście informacji o płatności dokonanej przed końcem okna.
  assert.equal((await post(app, '/api/simulator/payments/' + id + '/pay', {})).status, 200);
  app.advance(1);
  await app.flushEmail();
  assert.equal(delivery.attempts.length, 0);
});

test('Wiadomość ze wznowieniem jest w języku angielskim formularza', async (t) => {
  const { createEmailSimulator } = await import('../src/email-delivery.js');
  const delivery = createEmailSimulator();
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://booking.example.test' });
  const { body: offer } = await app.request('/api/offer');
  await post(app, '/api/staff/shops/' + offer.shop.id + '/renter-copy', { termsEn: 'Please return bikes on time.' }, staffHeaders);
  const created = await post(app, '/api/checkouts', { shopId: offer.shop.id, categoryId: offer.category.id, slotId: '2027-01-15T16:00:00.000Z', returnAt: '2027-01-15T17:00:00.000Z', language: 'en' });
  assert.equal(created.status, 201);
  await post(app, checkoutPath(created.body) + '/payment', renterDetails);
  app.advance(15);
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  assert.equal(delivery.accepted[0].subject, 'Finish your bike booking');
  assert.match(delivery.accepted[0].text, /Your private checkout link/);
});

test('Opóźniona pierwsza wysyłka rozpoczyna 24 godziny ważności, a ponowienie nie zmienia terminu', async (t) => {
  const { createEmailSimulator } = await import('../src/email-delivery.js');
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://booking.example.test' });
  const checkout = await begin(app);
  await post(app, checkoutPath(checkout) + '/payment', renterDetails);
  app.advance(15);
  const queued = (await app.request(checkoutPath(checkout) + '/resume-message')).body;
  app.advance(24 * 60 + 10);
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  const sent = (await app.request(checkoutPath(checkout) + '/resume-message')).body;
  assert.equal(sent.resumeUrl, queued.resumeUrl);
  assert.equal(sent.expiresAt, '2027-01-17T13:28:00.000Z');
  assert.equal((await app.request(privateApi(sent))).status, 200);
  app.advance(1);
  await app.flushEmail();
  assert.deepEqual(delivery.attempts[0], delivery.attempts[1]);
  assert.equal((await app.request(checkoutPath(checkout) + '/resume-message')).body.expiresAt, sent.expiresAt);
});

test('Odrzucona tymczasowo próba przesuwa ważność linku przy kolejnym wysłaniu', async (t) => {
  const attempts = [];
  const delivery = { provider: 'test', account: 'one', deduplicationWindowMs: 86400000, async send(message) {
    attempts.push(structuredClone(message));
    return attempts.length === 1 ? { status: 'temporary' } : { status: 'accepted', reference: 'receipt' };
  } };
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://booking.example.test' });
  const checkout = await begin(app);
  await post(app, checkoutPath(checkout) + '/payment', renterDetails);
  app.advance(15);
  await app.flushEmail();
  const first = (await app.request(checkoutPath(checkout) + '/resume-message')).body;
  app.advance(60);
  await app.flushEmail();
  const sent = (await app.request(checkoutPath(checkout) + '/resume-message')).body;
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(Date.parse(sent.expiresAt) - Date.parse(first.expiresAt), 3600000);
});
