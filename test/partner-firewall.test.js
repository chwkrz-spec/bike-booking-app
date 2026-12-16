import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createEmailSimulator, openEmailOutbox } from '../src/email-delivery.js';
import { staffAuthorization, startTestApp } from './support.js';

const partnerAuth = { Authorization: 'Basic ' + Buffer.from('partner-owner:partner-password').toString('base64') };
const demoAuth = { Authorization: staffAuthorization };
const demoOwners = [{ username: 'partner-owner', password: 'partner-password', partnerId: 'partner-one' }];
const post = (app, path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

async function createPartnerShop(app, name = 'Punkt Partnera') {
  const shop = await post(app, '/api/staff/shops', { name }, partnerAuth);
  assert.equal(shop.status, 201);
  assert.equal((await post(app, `/api/staff/shops/${shop.body.id}/stock`, {
    itemId: 'rower-turystyczny', quantity: 2,
  }, partnerAuth)).status, 200);
  assert.equal((await post(app, `/api/staff/shops/${shop.body.id}/stock`, {
    itemId: 'kask', quantity: 2,
  }, partnerAuth)).status, 200);
  return shop.body;
}

function assertNoPrivateLinksOrTokens(value, tokens = []) {
  const serialized = JSON.stringify(value);
  for (const forbidden of ['bookingUrl', 'resumeUrl', 'checkoutUrl', 'paymentUrl', '/payment-simulator/']) {
    assert.equal(serialized.includes(forbidden), false, `Unexpected "${forbidden}" in ${serialized}`);
  }
  for (const token of tokens) {
    assert.equal(serialized.includes(token), false, `Unexpected raw token in ${serialized}`);
  }
}

test('Ściana ogniowa blokuje symulator płatności i zwrotów dla prawdziwej Wypożyczalni rowerów', async (t) => {
  const settled = new Set();
  const app = await startTestApp(t, {
    demoOwners,
    allowSimulatedRefunds: true,
    verifyPayment: (paymentId) => settled.has(paymentId),
  });
  const shop = await createPartnerShop(app);
  const { body: offer } = await app.request(`/api/offer?shopId=${shop.id}`);
  const hold = await post(app, '/api/checkouts', { ...app.selection(offer), slotId: offer.slots[0].id });
  assert.equal(hold.status, 201);

  const started = await post(app, `/api/checkouts/${hold.body.id}/payment`, {
    email: 'klient@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.id, hold.body.id);
  assert.ok(started.body.paymentId);
  assertNoPrivateLinksOrTokens(started.body);
  assertNoPrivateLinksOrTokens((await app.request(`/api/checkouts/${hold.body.id}`)).body);

  const paymentId = started.body.paymentId;
  const missingId = randomUUID();

  // Brakujący zasób -> 404, zasób prawdziwego Partnera -> 403
  for (const path of [
    `/payment-simulator/${missingId}`,
    `/api/simulator/payments/${missingId}`,
  ]) {
    assert.equal((await fetch(app.origin + path)).status, 404);
  }
  for (const path of [
    `/api/simulator/payments/${missingId}/pay`,
    `/api/simulator/payments/${missingId}/complete`,
    `/api/simulator/payments/${missingId}/refund`,
    `/api/simulator/refunds/${missingId}`,
  ]) {
    assert.equal((await post(app, path)).status, 404);
  }

  assert.equal((await fetch(app.origin + `/payment-simulator/${paymentId}`)).status, 403);
  assert.equal((await app.request(`/api/simulator/payments/${paymentId}`)).status, 403);
  for (const path of [
    `/api/simulator/payments/${paymentId}/pay`,
    `/api/simulator/payments/${paymentId}/complete`,
    `/api/simulator/payments/${paymentId}/refund`,
  ]) {
    assert.equal((await post(app, path)).status, 403);
  }

  // Potwierdzenie płatności przez verifyPayment + powiadomienie, a potem zwrot z amendmentu zablokowany w symulatorze
  settled.add(paymentId);
  const confirmed = await post(app, '/api/payment-notifications', { paymentId });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, 'confirmed');

  const slot2 = offer.slots[1];
  const holdWithHelmet = await post(app, '/api/checkouts', {
    shopId: shop.id,
    slotId: slot2.id,
    returnAt: slot2.returnAt,
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }, { itemId: 'kask', quantity: 1 }],
  });
  const payHelmet = await post(app, `/api/checkouts/${holdWithHelmet.body.id}/payment`, {
    email: 'klient2@example.test', phone: '+48 500 123 456', riderHeights: [176], acceptedTerms: true,
  });
  settled.add(payHelmet.body.paymentId);
  const confirmedHelmet = await post(app, '/api/payment-notifications', { paymentId: payHelmet.body.paymentId });
  app.advance(87);
  const amend2Path = `/api/staff/shops/${shop.id}/bookings/${confirmedHelmet.body.bookingId}/amendment`;
  const prev2 = await post(app, amend2Path + '/preview', {
    removedItems: [{ itemId: 'kask', quantity: 1 }],
  }, partnerAuth);
  assert.equal(prev2.status, 200);
  const approved = await post(app, amend2Path, {
    removedItems: [{ itemId: 'kask', quantity: 1 }],
    charges: prev2.body.eligibleCharges.map(({ id, quantity }) => ({ id, quantity })),
    revision: prev2.body.revision,
    expectedRefund: prev2.body.eligibleCharges.reduce((sum, charge) => sum + charge.amount, 0),
    renterAgreed: true,
  }, partnerAuth);
  assert.equal(approved.status, 200);
  assert.equal((await post(app, `/api/simulator/refunds/${approved.body.refund.id}`, { status: 'completed' })).status, 403);

  // Demo nadal działa w symulatorze
  const demoOffer = (await app.request('/api/offer')).body;
  const demoHold = await post(app, '/api/checkouts', app.selection(demoOffer));
  const demoPay = await post(app, `/api/checkouts/${demoHold.body.id}/payment`, {
    email: 'demo@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.match(demoPay.body.paymentUrl, /^\/payment-simulator\/[\w-]+$/);
  const demoPaymentId = demoPay.body.paymentUrl.split('/').at(-1);
  assert.equal((await fetch(app.origin + `/payment-simulator/${demoPaymentId}`)).status, 200);
  assert.equal((await post(app, `/api/simulator/payments/${demoPaymentId}/pay`)).status, 200);
});

test('Prywatne linki prawdziwej Wypożyczalni używają 256-bitowych tokenów, nie wyciekają w JSON, zwracają X-Robots-Tag i nie zostają w SQLite at-rest', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'partner-firewall-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'booking.sqlite');
  const delivery = createEmailSimulator();
  const settled = new Set();

  const app = await startTestApp(t, {
    databasePath,
    demoOwners,
    emailDelivery: delivery,
    publicOrigin: 'https://rental.example.com',
    verifyPayment: (paymentId) => settled.has(paymentId),
  });
  const shop = await createPartnerShop(app);
  const { body: offer } = await app.request(`/api/offer?shopId=${shop.id}`);

  // 1. Przepływ /booking/<token>
  const bookingHold = await post(app, '/api/checkouts', { ...app.selection(offer), slotId: offer.slots[0].id });
  const bookingPay = await post(app, `/api/checkouts/${bookingHold.body.id}/payment`, {
    email: 'booking@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  settled.add(bookingPay.body.paymentId);
  const confirmed = await post(app, '/api/payment-notifications', { paymentId: bookingPay.body.paymentId });
  assert.equal(confirmed.body.status, 'confirmed');
  const confirmationJson = await app.request(`/api/checkouts/${bookingHold.body.id}/confirmation`);
  assert.equal(confirmationJson.status, 200);
  assert.deepEqual(confirmationJson.body, {
    bookingId: confirmed.body.bookingId,
    to: 'booking@example.test',
    emailSent: true,
  });
  assert.equal((await app.request(`/api/checkouts/${bookingHold.body.id}/resume-message`)).status, 403);

  // 2. Przepływ /checkout-resume/<token>
  const resumeHold = await post(app, '/api/checkouts', {
    shopId: shop.id, categoryId: offer.category.id, slotId: offer.slots[1].id, returnAt: offer.slots[1].returnAt,
  });
  await post(app, `/api/checkouts/${resumeHold.body.id}/payment`, {
    email: 'resume@example.test', phone: '+48 500 123 456', riderHeight: 178, acceptedTerms: true, requestResumeLink: true,
  });
  app.advance(15);
  const expiredResumeCheckout = await app.request(`/api/checkouts/${resumeHold.body.id}`);
  assert.equal(expiredResumeCheckout.body.status, 'expired');
  assert.equal(expiredResumeCheckout.body.resumeDispatched, true);
  assertNoPrivateLinksOrTokens(expiredResumeCheckout.body);
  assert.equal((await app.request(`/api/checkouts/${resumeHold.body.id}/resume-message`)).status, 403);

  // 3. Przepływ /staff-checkout/<token> (wysłanie i podmiana)
  const sentStaff = await post(app, `/api/staff/shops/${shop.id}/payment-links`, {
    shopId: shop.id,
    categoryId: offer.category.id,
    slotId: offer.slots[2].id,
    returnAt: offer.slots[2].returnAt,
    email: 'staff-renter@example.test',
    requestId: randomUUID(),
  }, partnerAuth);
  assert.equal(sentStaff.status, 201);
  assert.equal(sentStaff.body.emailSent, true);
  assert.equal(sentStaff.body.message.to, 'staff-renter@example.test');
  assertNoPrivateLinksOrTokens(sentStaff.body);

  const staffLinksList = await app.request(`/api/staff/shops/${shop.id}/payment-links`, { headers: partnerAuth });
  assert.equal(staffLinksList.status, 200);
  assertNoPrivateLinksOrTokens(staffLinksList.body);

  await app.flushEmail();
  assert.equal(delivery.accepted.length, 3);

  // Podmiana linku Staff-Assisted dla prawdziwego Partnera (bez wycieku URL w JSON)
  const replacedStaff = await post(app, `/api/staff/shops/${shop.id}/payment-links/${sentStaff.body.checkout.id}/replace`, {
    shopId: shop.id,
    categoryId: offer.category.id,
    slotId: offer.slots[3].id,
    returnAt: offer.slots[3].returnAt,
    email: 'staff-renter@example.test',
    requestId: randomUUID(),
  }, partnerAuth);
  assert.equal(replacedStaff.status, 201);
  assert.equal(replacedStaff.body.emailSent, true);
  assertNoPrivateLinksOrTokens(replacedStaff.body);

  await app.flushEmail();
  assert.equal(delivery.accepted.length, 4);

  const bookingToken = delivery.accepted[0].text.match(/https:\/\/rental\.example\.com\/booking\/([A-Za-z0-9_-]{43})/)?.[1];
  const resumeToken = delivery.accepted[1].text.match(/https:\/\/rental\.example\.com\/checkout-resume\/([A-Za-z0-9_-]{43})/)?.[1];
  const oldStaffToken = delivery.accepted[2].text.match(/https:\/\/rental\.example\.com\/staff-checkout\/([A-Za-z0-9_-]{43})/)?.[1];
  const staffToken = delivery.accepted[3].text.match(/https:\/\/rental\.example\.com\/staff-checkout\/([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(bookingToken);
  assert.ok(resumeToken);
  assert.ok(oldStaffToken);
  assert.ok(staffToken);
  assert.notEqual(oldStaffToken, staffToken);

  assertNoPrivateLinksOrTokens(confirmationJson.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);
  assertNoPrivateLinksOrTokens(sentStaff.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);
  assertNoPrivateLinksOrTokens(replacedStaff.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);
  assertNoPrivateLinksOrTokens(staffLinksList.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);

  // Nagłówki bezpieczeństwa na prywatnych stronach HTML
  for (const htmlPath of [`/booking/${bookingToken}`, `/checkout-resume/${resumeToken}`, `/staff-checkout/${staffToken}`]) {
    const res = await fetch(app.origin + htmlPath);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  // Weryfikacja działania wszystkich 3 prywatnych linków przez tokeny z e-maila
  const renterView = await app.request(`/api/bookings/${bookingToken}`);
  assert.equal(renterView.status, 200);
  const cancelled = await post(app, `/api/bookings/${bookingToken}/cancel`, { expectedRefund: renterView.body.cancellationRefund });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');

  const resumed = await app.request(`/api/checkout-resume/${resumeToken}`);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.checkout.status, 'reconfirm');
  assertNoPrivateLinksOrTokens(resumed.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);
  const reconfirmed = await post(app, `/api/checkout-resume/${resumeToken}/confirm`, { quoteVersion: resumed.body.checkout.quoteVersion });
  assert.equal(reconfirmed.status, 200);
  assert.equal(reconfirmed.body.checkout.status, 'held');
  assertNoPrivateLinksOrTokens(reconfirmed.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);

  // Stary token Staff-Assisted ma status replaced; bezpośredni POST /api/checkouts/:id/payment zablokowany; działa /api/staff-checkout/:token/payment
  assert.equal((await app.request(`/api/staff-checkout/${oldStaffToken}`)).body.status, 'replaced');
  assert.equal((await post(app, `/api/checkouts/${replacedStaff.body.checkout.id}/payment`, {
    riderHeights: [175], acceptedTerms: true,
  })).status, 404);
  const staffCheckoutView = await app.request(`/api/staff-checkout/${staffToken}`);
  assert.equal(staffCheckoutView.status, 200);
  assertNoPrivateLinksOrTokens(staffCheckoutView.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);

  const staffPay = await post(app, `/api/staff-checkout/${staffToken}/payment`, {
    riderHeights: [175], acceptedTerms: true, termsVersion: staffCheckoutView.body.termsVersion,
  });
  assert.equal(staffPay.status, 200);
  assert.ok(staffPay.body.paymentId);
  assertNoPrivateLinksOrTokens(staffPay.body, [bookingToken, resumeToken, oldStaffToken, staffToken]);
  settled.add(staffPay.body.paymentId);
  const staffConfirmed = await post(app, '/api/payment-notifications', { paymentId: staffPay.body.paymentId });
  assert.equal(staffConfirmed.body.status, 'confirmed');
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 5);
  const staffBookingToken = delivery.accepted[4].text.match(/https:\/\/rental\.example\.com\/booking\/([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(staffBookingToken);

  // Zamknięcie aplikacji i asercja at-rest na pliku SQLite
  await new Promise((resolve) => { app.server.close(resolve); app.server.closeAllConnections(); });

  const inspectDb = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const bookingHashes = inspectDb.prepare('SELECT token_hash FROM booking_links').all().map((row) => row.token_hash);
    assert.ok(bookingHashes.includes(sha256Hex(bookingToken)));
    assert.ok(bookingHashes.includes(sha256Hex(staffBookingToken)));
    const resumeRow = inspectDb.prepare('SELECT token_hash, demo_url FROM checkout_resume_messages').get();
    assert.equal(resumeRow.token_hash, sha256Hex(resumeToken));
    assert.equal(resumeRow.demo_url, null);
    const staffHashes = inspectDb.prepare('SELECT token_hash, content FROM staff_payment_links').all();
    assert.ok(staffHashes.some((row) => row.token_hash === sha256Hex(oldStaffToken)));
    assert.ok(staffHashes.some((row) => row.token_hash === sha256Hex(staffToken)));
    for (const row of staffHashes) {
      assert.equal(row.content.includes(oldStaffToken), false);
      assert.equal(row.content.includes(staffToken), false);
    }
    for (const row of inspectDb.prepare('SELECT state, payload FROM email_outbox').all()) {
      assert.equal(row.state, 'accepted');
      assert.doesNotMatch(row.payload, /\/(?:booking|checkout-resume|staff-checkout)\/[A-Za-z0-9_-]{43}/);
    }
  } finally {
    inspectDb.close();
  }

  const rawDb = readFileSync(databasePath);
  const rawWal = existsSync(databasePath + '-wal') ? readFileSync(databasePath + '-wal') : Buffer.alloc(0);
  for (const token of [bookingToken, resumeToken, oldStaffToken, staffToken, staffBookingToken]) {
    assert.equal(rawDb.includes(Buffer.from(token)), false, `Raw token ${token} leaked in SQLite file at rest`);
    assert.equal(rawWal.includes(Buffer.from(token)), false, `Raw token ${token} leaked in SQLite WAL at rest`);
  }
});

test('Outbox redaguje tokeny również przy przejściu do cancelled i rejected at-rest', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'outbox-redact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'db.sqlite');
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA secure_delete = ON; CREATE TABLE bookings (id TEXT PRIMARY KEY) STRICT');

  let eligible = false;
  const delivery = createEmailSimulator({ outcome: 'rejected' });
  const outbox = openEmailOutbox(db, {
    delivery,
    origin: 'https://rental.example.com',
    now: () => 100,
    eligible: () => eligible,
  });

  const cancelledToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
  const rejectedToken = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-fghij';
  outbox.enqueueMessage({
    key: 'checkout-resume/cancelled-1',
    recipient: 'a@example.test',
    subject: 'Resume',
    content: 'Link: /checkout-resume/' + cancelledToken,
    usefulUntil: 1000,
  });
  await outbox.flush();

  eligible = true;
  outbox.enqueueMessage({
    key: 'staff-payment-link/rejected-1',
    recipient: 'b@example.test',
    subject: 'Pay',
    content: 'Link: /staff-checkout/' + rejectedToken,
    usefulUntil: 1000,
  });
  await outbox.flush();
  db.close();

  const rawDb = readFileSync(databasePath);
  assert.equal(rawDb.includes(Buffer.from(cancelledToken)), false);
  assert.equal(rawDb.includes(Buffer.from(rejectedToken)), false);
});
