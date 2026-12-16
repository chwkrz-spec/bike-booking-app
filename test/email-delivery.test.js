import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startTestApp } from './support.js';
import { createEmailSimulator, openEmailOutbox } from '../src/email-delivery.js';

test('Nieaktualna wiadomość przed pierwszą próbą zostaje trwale wycofana z kolejki', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE bookings (id TEXT PRIMARY KEY) STRICT');
  const delivery = createEmailSimulator();
  let eligible = false;
  const outbox = openEmailOutbox(db, { delivery, origin: 'https://example.test', now: () => 1, eligible: () => eligible });
  outbox.enqueueMessage({ key: 'checkout-resume/test', recipient: 'renter@example.test', subject: 'Test', content: '/checkout-resume/test', usefulUntil: 100 });

  await outbox.flush();
  eligible = true;
  await outbox.flush();

  assert.equal(delivery.attempts.length, 0);
});

test('zweryfikowana płatność kolejkuje jedno potwierdzenie, a utracona odpowiedź pozwala na bezpieczne ponowienie', async (t) => {
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  assert.equal(delivery.accepted.length, 0);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await Promise.all([1, 2, 3].map(() => app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } })));
  await app.flushEmail();
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  assert.equal(delivery.attempts.length, 2);
  assert.deepEqual(delivery.attempts[0], delivery.attempts[1]);
  const confirmation = (await app.request(`/api/checkouts/${hold.id}/confirmation`)).body;
  assert.equal(delivery.accepted[0].to, confirmation.to);
  assert.match(delivery.accepted[0].text, /https:\/\/example\.test\/booking\//);
});

test('adapter Resend blokuje innych odbiorców i rozróżnia wyniki dostawcy', async () => {
  const { createResendDelivery } = await import('../src/email-delivery.js');
  let calls = 0;
  let status = 200;
  const adapter = createResendDelivery({ apiKey: 'test', account: 'test', recipient: 'pilot@example.test', fetchImpl: async () => {
    calls++;
    return { ok: status === 200, status, json: async () => ({ id: 'accepted-1' }) };
  } });
  const message = { to: 'pilot@example.test', key: 'booking-confirmation/1', from: 'onboarding@resend.dev', subject: 'Test', text: 'Test' };
  assert.equal((await adapter.send({ ...message, to: 'other@example.test' })).status, 'rejected');
  assert.equal(calls, 0);
  assert.deepEqual(await adapter.send(message), { status: 'accepted', reference: 'accepted-1' });
  status = 429;
  assert.equal((await adapter.send(message)).status, 'temporary');
  status = 400;
  assert.equal((await adapter.send(message)).status, 'rejected');
  status = 500;
  assert.equal((await adapter.send(message)).status, 'unknown');
});

test('oczekujące potwierdzenie przetrwa ponowne otwarcie bazy, a błąd dostawcy nie cofa rezerwacji', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'bike24-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'booking.sqlite');
  const failedDelivery = createEmailSimulator({ outcome: 'temporary' });
  const app = await startTestApp(t, { databasePath, emailDelivery: failedDelivery, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  await app.flushEmail();
  assert.equal(failedDelivery.attempts.length, 1);
  const delivery = createEmailSimulator({ outcome: 'temporary' });
  const reopened = await startTestApp(t, { databasePath, emailDelivery: delivery, publicOrigin: 'https://example.test' });
  await reopened.flushEmail();
  assert.equal(delivery.attempts.length, 1);
  assert.equal((await reopened.request(`/api/checkouts/${hold.id}`)).body.status, 'confirmed');
  assert.equal((await reopened.request(`/api/checkouts/${hold.id}/confirmation`)).body.to, 'renter@example.test');
});

test('spóźniona płatność skutkuje jedną wiadomością o pełnym zwrocie mimo ponowień powiadomienia', async (t) => {
  const delivery = createEmailSimulator();
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  app.advance(120);
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 0);
  const responses = await Promise.all([1, 2, 3].map(() => app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } })));
  assert.equal(responses[0].body.status, 'refund_started');
  assert.deepEqual(responses[1].body, responses[0].body);
  assert.deepEqual(responses[2].body, responses[0].body);
  await app.flushEmail();
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  assert.equal(delivery.accepted[0].to, 'renter@example.test');
  assert.equal(delivery.accepted[0].subject, 'Zwrot płatności za rezerwację');
  assert.match(delivery.accepted[0].text, /Zleciliśmy pełny zwrot płatności/);
});

test('osoba wynajmująca z formularza EN otrzymuje informację o zwrocie po angielsku', async (t) => {
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const { staffAuthorization } = await import('./support.js');
  await app.request(`/api/staff/shops/${offer.shop.id}/renter-copy`, { method: 'POST', headers: { authorization: staffAuthorization }, body: { termsEn: 'Please return the bikes before closing.' } });
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: { ...app.selection(offer), language: 'en' } })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'english@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  app.advance(120);
  const result = await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  assert.equal(result.body.status, 'refund_started');
  await app.flushEmail();
  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  assert.equal(delivery.attempts.length, 2);
  assert.deepEqual(delivery.attempts[0], delivery.attempts[1]);
  assert.equal(delivery.accepted[0].to, 'english@example.test');
  assert.equal(delivery.accepted[0].subject, 'Booking payment refund');
  assert.match(delivery.accepted[0].text, /initiated a full refund/);
});

test('operator widzi nieznaną próbę i zapisuje akceptację tylko po podaniu dowodu', async (t) => {
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://example.test', operatorToken: 'operator-secret' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  await app.flushEmail();
  const path = '/api/operator/email-attempts';
  assert.equal((await app.request(path)).status, 401);
  assert.equal((await app.request(path, { headers: { Authorization: 'Basic ' + Buffer.from('obsluga:showcase-credentials').toString('base64') } })).status, 401);
  const headers = { Authorization: 'Bearer operator-secret' };
  const attempts = (await app.request(path, { headers })).body;
  assert.equal(attempts.length, 1);
  assert.match(attempts[0].messageId, /^booking-confirmation\//);
  assert.equal(attempts[0].provider, 'simulator');
  assert.ok(attempts[0].attemptedAt);
  const resolve = `${path}/${encodeURIComponent(attempts[0].messageId)}/accept`;
  assert.equal((await app.request(resolve, { method: 'POST', headers, body: {} })).status, 400);
  assert.equal((await app.request(resolve, { method: 'POST', headers, body: { evidence: 'provider receipt 123' } })).status, 200);
  assert.deepEqual((await app.request(path, { headers })).body, []);
  await app.flushEmail();
  assert.equal(delivery.attempts.length, 1);
});

test('brak gwarancji deduplikacji zatrzymuje automatyczne ponawianie nieznanej próby', async (t) => {
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  delete delivery.deduplicationWindowMs;
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://example.test', operatorToken: 'operator-secret' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  await app.flushEmail();
  await app.flushEmail();
  assert.equal(delivery.attempts.length, 1);
  assert.equal((await app.request('/api/operator/email-attempts', { headers: { Authorization: 'Bearer operator-secret' } })).body.length, 1);
});

test('dostęp operatora jest domyślnie wyłączony', async (t) => {
  const app = await startTestApp(t);
  assert.equal((await app.request('/api/operator/email-attempts', { headers: { Authorization: 'Bearer ' } })).status, 401);
});

test('wygasłe roszczenie po przerwaniu wysyłki pozwala odzyskać tę samą wiadomość', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const directory = mkdtempSync(join(tmpdir(), 'email-claim-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'db.sqlite');
  const simulator = createEmailSimulator();
  let release;
  const stalled = { ...simulator, async send(message) { await simulator.send(message); return new Promise(resolve => { release = resolve; }); } };
  const app = await startTestApp(t, { databasePath, emailDelivery: stalled, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  const pending = app.flushEmail();
  const reopened = await startTestApp(t, { databasePath, emailDelivery: simulator, publicOrigin: 'https://example.test', operatorToken: 'operator-secret' });
  assert.deepEqual((await reopened.request('/api/operator/email-attempts', { headers: { Authorization: 'Bearer operator-secret' } })).body, []);
  reopened.advance(1);
  await reopened.flushEmail();
  assert.equal(simulator.attempts.length, 2);
  assert.equal(simulator.accepted.length, 1);
  assert.deepEqual(simulator.attempts[0], simulator.attempts[1]);
  release({ status: 'unknown' });
  await pending;
  assert.deepEqual((await reopened.request('/api/operator/email-attempts', { headers: { Authorization: 'Bearer operator-secret' } })).body, []);
});

test('zweryfikowany nadawca wysyła potwierdzenie na adres osoby wynajmującej', async (t) => {
  const { createResendDelivery } = await import('../src/email-delivery.js');
  const requests = [];
  const delivery = createResendDelivery({ apiKey: 'test', account: 'pilot', sender: 'bookings@example.com', fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ id: 'accepted-1' }) };
  } });
  const partnerAuth = 'Basic ' + Buffer.from('partner-owner:partner-password').toString('base64');
  const app = await startTestApp(t, {
    emailDelivery: delivery,
    publicOrigin: 'https://rental.example.com',
    demoOwners: [{ username: 'partner-owner', password: 'partner-password', partnerId: 'partner-1' }],
    verifyPayment: () => true,
  });
  const shop = (await app.request('/api/staff/shops', { method: 'POST', headers: { Authorization: partnerAuth }, body: { name: 'Punkt Partnera' } })).body;
  await app.request(`/api/staff/shops/${shop.id}/stock`, { method: 'POST', headers: { Authorization: partnerAuth }, body: { itemId: 'rower-turystyczny', quantity: 1 } });
  const offer = (await app.request(`/api/offer?shopId=${shop.id}`)).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  assert.equal(checkout.paymentUrl, undefined);
  assert.ok(checkout.paymentId);
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId: checkout.paymentId } });
  await app.flushEmail();
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.from, 'bookings@example.com');
  assert.deepEqual(body.to, ['renter@example.test']);
  assert.match(body.text, /https:\/\/rental\.example\.com\/booking\/[A-Za-z0-9_-]{43}/);
});

test('konfiguracja nadawcy i adresu publicznego odrzuca niebezpieczne wartości', async () => {
  const { createResendDelivery, validateEmailOrigin } = await import('../src/email-delivery.js');
  const config = { apiKey: 'test', account: 'pilot' };
  assert.throws(() => createResendDelivery(config));
  assert.throws(() => createResendDelivery({ ...config, sender: 'invalid' }));
  assert.throws(() => createResendDelivery({ ...config, sender: 'mail@example.com', recipient: 'pilot@example.com' }));
  assert.throws(() => validateEmailOrigin('http://rental.example.com', false));
  assert.throws(() => validateEmailOrigin('https://localhost', false));
  assert.throws(() => validateEmailOrigin('https://user:pass@example.com/path', false));
  assert.equal(validateEmailOrigin('https://rental.example.com/', false), 'https://rental.example.com');
  assert.equal(validateEmailOrigin('http://127.0.0.1:3000', true), 'http://127.0.0.1:3000');
});

test('ponowienie zachowuje nadawcę i link mimo zmiany konfiguracji', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createResendDelivery } = await import('../src/email-delivery.js');
  const directory = mkdtempSync(join(tmpdir(), 'bike29-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'booking.sqlite');
  const requests = [];
  const fetchImpl = async (_, options) => { requests.push(options); return { ok: true, json: async () => ({ id: 'one' }) }; };
  const partnerAuth = 'Basic ' + Buffer.from('partner-owner:partner-password').toString('base64');
  const demoOwners = [{ username: 'partner-owner', password: 'partner-password', partnerId: 'partner-1' }];
  const first = createResendDelivery({ apiKey: 'test', account: 'pilot', sender: 'first@example.com', fetchImpl, loseFirstResponse: true });
  const app = await startTestApp(t, { databasePath, emailDelivery: first, publicOrigin: 'https://first.example.com', demoOwners, verifyPayment: () => true });
  const shop = (await app.request('/api/staff/shops', { method: 'POST', headers: { Authorization: partnerAuth }, body: { name: 'Punkt Partnera' } })).body;
  await app.request(`/api/staff/shops/${shop.id}/stock`, { method: 'POST', headers: { Authorization: partnerAuth }, body: { itemId: 'rower-turystyczny', quantity: 1 } });
  const offer = (await app.request(`/api/offer?shopId=${shop.id}`)).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId: checkout.paymentId } });
  await app.flushEmail();
  const second = createResendDelivery({ apiKey: 'test', account: 'pilot', sender: 'second@example.com', fetchImpl });
  const reopened = await startTestApp(t, { databasePath, emailDelivery: second, publicOrigin: 'https://second.example.com', demoOwners, verifyPayment: () => true });
  await reopened.flushEmail();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
});

test('wiadomości wygenerowane dla demo nigdy nie trafiają do Resend', async (t) => {
  const { createResendDelivery } = await import('../src/email-delivery.js');
  const { staffAuthorization } = await import('./support.js');
  const requests = [];
  const delivery = createResendDelivery({
    apiKey: 'test',
    account: 'pilot',
    sender: 'bookings@example.com',
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({ id: 'should-not-send' }) };
    },
  });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://rental.example.com' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, {
    method: 'POST',
    body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true, requestResumeLink: true },
  })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });

  const hold2 = (await app.request('/api/checkouts', {
    method: 'POST',
    body: { shopId: offer.shop.id, categoryId: offer.category.id, slotId: offer.slots[1].id, returnAt: offer.slots[1].returnAt },
  })).body;
  await app.request(`/api/checkouts/${hold2.id}/payment`, {
    method: 'POST',
    body: { email: 'resume@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true, requestResumeLink: true },
  });
  app.advance(15);

  await app.request(`/api/staff/shops/${offer.shop.id}/payment-links`, {
    method: 'POST',
    headers: { Authorization: staffAuthorization },
    body: { shopId: offer.shop.id, categoryId: offer.category.id, slotId: offer.slots[2].id, email: 'staff@example.test' },
  });

  await app.flushEmail();
  assert.equal(requests.length, 0);
});

test('nieznany wynik pozostaje do wyjaśnienia po późniejszym błędzie dostawcy', async (t) => {
  for (const failure of ['temporary', 'rejected']) {
    const db = new DatabaseSync(':memory:');
    const attempts = [];
    let time = 100;
    const delivery = { provider: 'test', account: 'one', deduplicationWindowMs: 100, async send(message) {
      attempts.push(message); return { status: attempts.length === 1 ? 'unknown' : failure };
    } };
    const outbox = openEmailOutbox(db, { delivery, origin: 'https://example.test', now: () => time });
    outbox.enqueueMessage({ key: 'test', recipient: 'renter@example.test', subject: 'Test', content: 'Test', usefulUntil: 10000 });
    await outbox.flush();
    await outbox.flush();
    time = 201;
    await outbox.flush();
    assert.equal(attempts.length, 2);
    assert.equal(outbox.review().length, 1);
    db.close();
  }
});


test('potwierdzenia sprzed konfiguracji dostawcy nie są wysyłane po jego włączeniu', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'email-no-backfill-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'db.sqlite');
  const app = await startTestApp(t, { databasePath, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  const delivery = createEmailSimulator();
  const reopened = await startTestApp(t, { databasePath, emailDelivery: delivery, publicOrigin: 'https://example.test' });
  await reopened.flushEmail();
  assert.equal(delivery.attempts.length, 0);
  assert.equal((await reopened.request(`/api/checkouts/${hold.id}/confirmation`)).body.to, 'renter@example.test');
});


test('zamknięcie serwera czeka na wynik aktywnej wysyłki', async (t) => {
  let release;
  const delivery = { provider: 'test', account: 'one', deduplicationWindowMs: 86400000,
    send: () => new Promise(resolve => { release = resolve; }) };
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  const pending = app.flushEmail();
  await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
  release({ status: 'accepted', reference: 'receipt' });
  await assert.doesNotReject(pending);
});
