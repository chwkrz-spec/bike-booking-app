import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTestApp } from './support.js';
import { createEmailSimulator } from '../src/email-delivery.js';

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
  const app = await startTestApp(t, { databasePath, publicOrigin: 'https://example.test' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  const delivery = createEmailSimulator({ outcome: 'temporary' });
  const reopened = await startTestApp(t, { databasePath, emailDelivery: delivery, publicOrigin: 'https://example.test' });
  await reopened.flushEmail();
  assert.equal(delivery.attempts.length, 1);
  assert.equal((await reopened.request(`/api/checkouts/${hold.id}`)).body.status, 'confirmed');
  assert.equal((await reopened.request(`/api/checkouts/${hold.id}/confirmation`)).body.to, 'renter@example.test');
});

test('zweryfikowany nadawca wysyła potwierdzenie na adres osoby wynajmującej', async (t) => {
  const { createResendDelivery } = await import('../src/email-delivery.js');
  const requests = [];
  const delivery = createResendDelivery({ apiKey: 'test', account: 'pilot', sender: 'bookings@example.com', fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => ({ id: 'accepted-1' }) };
  } });
  const app = await startTestApp(t, { emailDelivery: delivery, publicOrigin: 'https://rental.example.com' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  await app.flushEmail();
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.from, 'bookings@example.com');
  assert.deepEqual(body.to, ['renter@example.test']);
  assert.match(body.text, /https:\/\/rental\.example\.com\/booking\//);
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
  const first = createResendDelivery({ apiKey: 'test', account: 'pilot', sender: 'first@example.com', fetchImpl, loseFirstResponse: true });
  const app = await startTestApp(t, { databasePath, emailDelivery: first, publicOrigin: 'https://first.example.com' });
  const offer = (await app.request('/api/offer')).body;
  const hold = (await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) })).body;
  const checkout = (await app.request(`/api/checkouts/${hold.id}/payment`, { method: 'POST', body: { email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true } })).body;
  const paymentId = checkout.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: {} });
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });
  await app.flushEmail();
  const second = createResendDelivery({ apiKey: 'test', account: 'pilot', sender: 'second@example.com', fetchImpl });
  const reopened = await startTestApp(t, { databasePath, emailDelivery: second, publicOrigin: 'https://second.example.com' });
  await reopened.flushEmail();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(requests[0].headers['Idempotency-Key'], requests[1].headers['Idempotency-Key']);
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
