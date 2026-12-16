import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createEmailSimulator } from '../src/email-delivery.js';
import { startTestApp } from './support.js';

const operatorToken = 'operator-audit-secret-token';
const operatorHeaders = { Authorization: `Bearer ${operatorToken}` };

function runAdmin(args, { input, env } = {}) {
  return spawnSync(process.execPath, ['tools/partner-admin.js', ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('GET /api/operator/audit-log wymaga tokenu Operatora, waliduje parametry i wspiera filtrowanie oraz stronicowanie kursorowe', async (t) => {
  const app = await startTestApp(t, {
    operatorToken,
    allowBasicAuth: false,
    staffPassword: undefined,
    demoOwners: [
      { partnerId: 'partner-a', username: 'szef-a', password: 'owner-a-secret-password' },
      { partnerId: 'partner-b', username: 'szef-b', password: 'owner-b-secret-password' },
    ],
  });

  // Brak lub błędny token -> 401
  assert.equal((await app.request('/api/operator/audit-log')).status, 401);
  assert.equal((await app.request('/api/operator/audit-log', { headers: { Authorization: 'Bearer wrong-token' } })).status, 401);
  assert.equal((await app.request('/api/operator/audit-log', { headers: { Authorization: 'Bearer ' } })).status, 401);

  const empty = await app.request('/api/operator/audit-log', { headers: operatorHeaders });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { entries: [], nextBeforeId: null });

  // Nieprawidłowe beforeId i limit -> 400
  for (const invalidQuery of [
    'limit=0',
    'limit=-1',
    'limit=201',
    'limit=abc',
    'limit=1.5',
    'limit=',
    'beforeId=0',
    'beforeId=-5',
    'beforeId=abc',
    'beforeId=',
  ]) {
    const res = await app.request(`/api/operator/audit-log?${invalidQuery}`, { headers: operatorHeaders });
    assert.equal(res.status, 400, `Expected 400 for query: ${invalidQuery}`);
  }

  // Wygeneruj 4 zdarzenia logowania (2 dla partner-a, 1 błędne dla partner-a, 1 dla partner-b)
  const login = (partnerId, username, password) => fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ partnerId, username, password }),
  });

  assert.equal((await login('partner-a', 'szef-a', 'owner-a-secret-password')).status, 200);
  app.advance(1);
  assert.equal((await login('partner-a', 'szef-a', 'wrong-password-123')).status, 401);
  app.advance(1);
  assert.equal((await login('partner-b', 'szef-b', 'owner-b-secret-password')).status, 200);
  app.advance(1);
  assert.equal((await login('partner-a', 'szef-a', 'owner-a-secret-password')).status, 200);

  // Stronicowanie kursorowe od najnowszych (limit=2)
  const page1 = await app.request('/api/operator/audit-log?limit=2', { headers: operatorHeaders });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.entries.length, 2);
  assert.ok(page1.body.entries[0].id > page1.body.entries[1].id);
  assert.equal(page1.body.nextBeforeId, page1.body.entries[1].id);
  assert.equal(page1.body.entries[0].partnerId, 'partner-a');
  assert.equal(page1.body.entries[1].partnerId, 'partner-b');

  const page2 = await app.request(`/api/operator/audit-log?limit=2&beforeId=${page1.body.nextBeforeId}`, { headers: operatorHeaders });
  assert.equal(page2.status, 200);
  assert.equal(page2.body.entries.length, 2);
  assert.ok(page2.body.entries[0].id < page1.body.entries[1].id);
  assert.equal(page2.body.nextBeforeId, null);
  assert.equal(page2.body.entries[0].action, 'auth.login.failed');
  assert.equal(page2.body.entries[1].action, 'auth.login.succeeded');

  // Filtrowanie po partnerId i action
  const byPartnerB = await app.request('/api/operator/audit-log?partnerId=partner-b', { headers: operatorHeaders });
  assert.equal(byPartnerB.status, 200);
  assert.equal(byPartnerB.body.entries.length, 1);
  assert.equal(byPartnerB.body.entries[0].actorUsername, 'szef-b');

  const byFailedAction = await app.request('/api/operator/audit-log?action=auth.login.failed', { headers: operatorHeaders });
  assert.equal(byFailedAction.status, 200);
  assert.equal(byFailedAction.body.entries.length, 1);
  assert.equal(byFailedAction.body.entries[0].partnerId, 'partner-a');
});

test('Rejestr audit_log zapisuje logowania z IP, blokadę 429, wylogowanie oraz wszystkie operacje CLI partner:admin', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-cli-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');

  const ownerInitialPw = 'cli-owner-initial-secret-12';
  const ownerResetPw = 'cli-owner-rotated-secret-12';

  assert.equal(runAdmin([
    'upsert-partner', '--database', databasePath, '--partner', 'tatry-bikes',
    '--legal-name', 'Tatry Bikes sp. z o.o.', '--address', 'ul. Krupówki 10', '--nip', '1234567890',
  ]).status, 0);
  assert.equal(runAdmin([
    'upsert-partner', '--database', databasePath, '--partner', 'tatry-bikes',
    '--legal-name', 'Tatry Bikes S.A.',
  ]).status, 0);
  assert.equal(runAdmin([
    'add-owner', '--database', databasePath, '--partner', 'tatry-bikes',
    '--username', 'anna', '--password-stdin',
  ], { input: ownerInitialPw + '\n' }).status, 0);

  const app = await startTestApp(t, {
    databasePath,
    operatorToken,
    allowBasicAuth: false,
    staffPassword: undefined,
    trustProxy: true,
  });

  // Zresetuj hasło, zablokuj i odblokuj właściciela przez CLI (mając otwartą sesję)
  const login = (password, ip = '198.51.100.7') => fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Forwarded-For': `${ip}, 10.0.0.1` },
    body: JSON.stringify({ partnerId: 'tatry-bikes', username: 'anna', password }),
  });

  const firstLogin = await login(ownerInitialPw, '198.51.100.10');
  assert.equal(firstLogin.status, 200);
  const firstCookie = firstLogin.headers.get('set-cookie').split(';', 1)[0];

  assert.equal(runAdmin([
    'reset-owner-password', '--database', databasePath, '--partner', 'tatry-bikes',
    '--username', 'anna', '--password-stdin',
  ], { input: ownerResetPw + '\n' }).status, 0);
  assert.equal(runAdmin([
    'disable-owner', '--database', databasePath, '--partner', 'tatry-bikes', '--username', 'anna',
  ]).status, 0);
  assert.equal(runAdmin([
    'enable-owner', '--database', databasePath, '--partner', 'tatry-bikes', '--username', 'anna',
  ]).status, 0);

  // Wylogowanie
  const secondLogin = await login(ownerResetPw, '198.51.100.11');
  assert.equal(secondLogin.status, 200);
  const secondCookie = secondLogin.headers.get('set-cookie').split(';', 1)[0];
  const logout = await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, Cookie: secondCookie, 'X-Forwarded-For': '198.51.100.12' },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: firstCookie } })).status, 401);

  // 5 nieudanych prób logowania + 6. próba odrzucona 429
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await login('zle-haslo-testowe', '203.0.113.55')).status, 401);
  }
  assert.equal((await login(ownerResetPw, '203.0.113.55')).status, 429);

  const logRes = await app.request('/api/operator/audit-log?limit=50', { headers: operatorHeaders });
  assert.equal(logRes.status, 200);
  const serialized = JSON.stringify(logRes.body);
  assert.equal(serialized.includes(ownerInitialPw), false);
  assert.equal(serialized.includes(ownerResetPw), false);

  const actions = logRes.body.entries.map((entry) => entry.action);
  assert.deepEqual(actions, [
    'auth.login.rate_limited',
    'auth.login.failed',
    'auth.login.failed',
    'auth.login.failed',
    'auth.login.failed',
    'auth.login.failed',
    'auth.logout',
    'auth.login.succeeded',
    'owner.enabled',
    'owner.disabled',
    'owner.password_reset',
    'auth.login.succeeded',
    'owner.created',
    'partner.upserted',
    'partner.upserted',
  ]);

  const rateLimitedEntry = logRes.body.entries[0];
  assert.equal(rateLimitedEntry.actorRole, 'anonymous');
  assert.equal(rateLimitedEntry.ip, '203.0.113.55');
  assert.equal(rateLimitedEntry.partnerId, 'tatry-bikes');

  const logoutEntry = logRes.body.entries[6];
  assert.equal(logoutEntry.actorRole, 'owner');
  assert.equal(logoutEntry.actorUsername, 'anna');
  assert.equal(logoutEntry.ip, '198.51.100.12');

  const cliEntries = logRes.body.entries.filter((entry) => entry.actorRole === 'operator');
  assert.equal(cliEntries.length, 6);
  assert.equal(cliEntries.at(-1).details.created, true);
  assert.equal(cliEntries.at(-2).details.created, false);
});

test('Rejestr audit_log zapisuje operacje /staff: zarządzanie zespołem, konfigurację, cennik, stock, politykę i widżety', async (t) => {
  const app = await startTestApp(t, {
    operatorToken,
    allowBasicAuth: false,
    staffPassword: undefined,
    trustProxy: true,
    demoOwners: [
      { partnerId: 'firma-a', username: 'szef', password: 'owner-strong-password-12' },
    ],
  });

  const loginRes = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-Forwarded-For': '198.51.100.20' },
    body: JSON.stringify({ partnerId: 'firma-a', username: 'szef', password: 'owner-strong-password-12' }),
  });
  assert.equal(loginRes.status, 200);
  const ownerCookie = loginRes.headers.get('set-cookie').split(';', 1)[0];
  const staffHeaders = { Cookie: ownerCookie, Origin: app.origin, 'X-Forwarded-For': '198.51.100.21' };
  const staffPw1 = 'staff-initial-secret-12';
  const staffPw2 = 'staff-rotated-secret-12';

  // 1. Utwórz dwa punkty wypożyczalni i zaktualizuj dane sprzedawcy/NIP
  const shop1 = await app.request('/api/staff/shops', {
    method: 'POST', headers: staffHeaders, body: { name: 'Punkt Główny' },
  });
  assert.equal(shop1.status, 201);
  const shop2 = await app.request('/api/staff/shops', {
    method: 'POST', headers: staffHeaders, body: { name: 'Punkt Drugi' },
  });
  assert.equal(shop2.status, 201);
  assert.equal((await app.request('/api/staff/partner', {
    method: 'POST', headers: staffHeaders, body: { legalName: 'Firma A Sp. z o.o.', nip: '9876543210' },
  })).status, 200);

  // 2. Zarządzanie zespołem: utworzenie, przypisanie + can_refund, zdjęcie, reset hasła, blokada/odblokowanie
  assert.equal((await app.request('/api/staff/members', {
    method: 'POST', headers: staffHeaders, body: { username: 'kasjer', password: staffPw1 },
  })).status, 201);
  assert.equal((await app.request('/api/staff/members/kasjer/assignments', {
    method: 'POST', headers: staffHeaders, body: { shopId: shop1.body.id, canRefund: true, assigned: true },
  })).status, 200);
  assert.equal((await app.request('/api/staff/members/kasjer/assignments', {
    method: 'POST', headers: staffHeaders, body: { shopId: shop1.body.id, canRefund: false, assigned: false },
  })).status, 200);
  assert.equal((await app.request('/api/staff/members/kasjer/password', {
    method: 'POST', headers: staffHeaders, body: { password: staffPw2 },
  })).status, 200);
  assert.equal((await app.request('/api/staff/members/kasjer/status', {
    method: 'POST', headers: staffHeaders, body: { disabled: true },
  })).status, 200);
  assert.equal((await app.request('/api/staff/members/kasjer/status', {
    method: 'POST', headers: staffHeaders, body: { disabled: false },
  })).status, 200);

  // 3. Konfiguracja punktu, teksty dla wynajmujących, katalog/cennik, stock i kopiowanie konfiguracji
  assert.equal((await app.request(`/api/staff/shops/${shop1.body.id}/settings`, {
    method: 'POST', headers: staffHeaders, body: { minimumNoticeMinutes: 60 },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop1.body.id}/renter-copy`, {
    method: 'POST', headers: staffHeaders, body: { description: 'Opis punktu' },
  })).status, 200);
  const createdItem = await app.request(`/api/staff/shops/${shop1.body.id}/catalog`, {
    method: 'POST', headers: staffHeaders, body: { name: 'Rower miejski', kind: 'bike', hourlyRate: 2500 },
  });
  assert.equal(createdItem.status, 201);
  assert.equal((await app.request(`/api/staff/shops/${shop1.body.id}/catalog`, {
    method: 'POST', headers: staffHeaders, body: { id: createdItem.body.id, name: 'Rower miejski Plus', kind: 'bike', hourlyRate: 3000 },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop1.body.id}/stock`, {
    method: 'POST', headers: staffHeaders, body: { itemId: createdItem.body.id, quantity: 5 },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop2.body.id}/copy-configuration`, {
    method: 'POST', headers: staffHeaders, body: { sourceShopId: shop1.body.id },
  })).status, 200);

  // 4. Polityka anulowania i widżety rezerwacji
  assert.equal((await app.request('/api/staff/cancellation-policy', {
    method: 'POST', headers: staffHeaders, body: { freeCancellationMinutes: 720, lateRefundPercent: 25 },
  })).status, 200);
  assert.equal((await app.request('/api/staff/widget-branding', {
    method: 'POST', headers: staffHeaders,
    body: { logoUrl: 'https://cdn.example.com/logo.png', accentColor: '#123456', backgroundColor: '#abcdef' },
  })).status, 200);
  const createdWidget = await app.request('/api/staff/widgets', {
    method: 'POST', headers: staffHeaders, body: { name: 'Widżet główny', delivery: 'hosted', shopId: shop1.body.id },
  });
  assert.equal(createdWidget.status, 201);

  const logRes = await app.request('/api/operator/audit-log?partnerId=firma-a&limit=50', { headers: operatorHeaders });
  assert.equal(logRes.status, 200);
  const serialized = JSON.stringify(logRes.body);
  assert.equal(serialized.includes(staffPw1), false);
  assert.equal(serialized.includes(staffPw2), false);

  assert.deepEqual(logRes.body.entries.map((entry) => entry.action), [
    'widget.created',
    'widget.branding_updated',
    'cancellation_policy.updated',
    'shop.configuration_copied',
    'shop.stock_updated',
    'shop.catalog_item_updated',
    'shop.catalog_item_created',
    'shop.renter_copy_updated',
    'shop.settings_updated',
    'staff_member.enabled',
    'staff_member.disabled',
    'staff_member.password_reset',
    'staff_member.assignment_updated',
    'staff_member.assignment_updated',
    'staff_member.created',
    'partner.seller_updated',
    'shop.created',
    'shop.created',
    'auth.login.succeeded',
  ]);

  const widgetEntry = logRes.body.entries[0];
  assert.equal(widgetEntry.actorRole, 'owner');
  assert.equal(widgetEntry.actorUsername, 'szef');
  assert.equal(widgetEntry.ip, '198.51.100.21');
  assert.equal(widgetEntry.targetId, createdWidget.body.id);
  assert.equal(widgetEntry.shopId, shop1.body.id);

  const stockEntry = logRes.body.entries[4];
  assert.equal(stockEntry.shopId, shop1.body.id);
  assert.deepEqual(stockEntry.details, { itemId: createdItem.body.id, quantity: 5, previousQuantity: 0 });
});

test('Rejestr audit_log zapisuje operacje na rezerwacjach (/staff) oraz akceptację email-attempts Operatora bez duplikacji przy retry', async (t) => {
  const delivery = createEmailSimulator({ loseFirstResponse: true });
  const settled = new Set();
  const app = await startTestApp(t, {
    date: '2027-01-16T08:00:00.000Z',
    operatorToken,
    allowBasicAuth: false,
    allowPartnerSimulator: false,
    allowSimulatedRefunds: false,
    staffPassword: undefined,
    emailDelivery: delivery,
    publicOrigin: 'https://rental.example.com',
    trustProxy: true,
    verifyPayment: (paymentId) => settled.has(paymentId),
    demoOwners: [{ partnerId: 'firma-op', username: 'szef', password: 'owner-strong-password-12' }],
  });

  const origin = 'https://rental.example.com';
  const ownerLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ partnerId: 'firma-op', username: 'szef', password: 'owner-strong-password-12' }),
  });
  assert.equal(ownerLogin.status, 200);
  const ownerCookie = ownerLogin.headers.get('set-cookie').split(';', 1)[0];
  const ownerHeaders = { Cookie: ownerCookie, Origin: origin };

  const shop = (await app.request('/api/staff/shops', {
    method: 'POST', headers: ownerHeaders, body: { name: 'Punkt Rezerwacji' },
  })).body;
  const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const allDay = Object.fromEntries(days.map((day) => [day, [['00:00', '24:00']]]));
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/settings`, {
    method: 'POST', headers: ownerHeaders, body: { maxRentalMinutes: 4500, weeklyHours: allDay },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/catalog`, {
    method: 'POST', headers: ownerHeaders, body: { id: 'rower-turystyczny', name: 'Rower turystyczny', kind: 'bike', hourlyRate: 2000, dayRate: null, fullDayRate: 10000 },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/stock`, {
    method: 'POST', headers: ownerHeaders, body: { itemId: 'rower-turystyczny', quantity: 5 },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/stock`, {
    method: 'POST', headers: ownerHeaders, body: { itemId: 'rower-dzieciecy', quantity: 5 },
  })).status, 200);

  // Utwórz pracownika z uprawnieniem can_refund
  assert.equal((await app.request('/api/staff/members', {
    method: 'POST', headers: ownerHeaders, body: { username: 'kasjer', password: 'kasjer-strong-password-12' },
  })).status, 201);
  assert.equal((await app.request('/api/staff/members/kasjer/assignments', {
    method: 'POST', headers: ownerHeaders, body: { shopId: shop.id, canRefund: true, assigned: true },
  })).status, 200);

  const staffLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Forwarded-For': '198.51.100.30' },
    body: JSON.stringify({ partnerId: 'firma-op', username: 'kasjer', password: 'kasjer-strong-password-12' }),
  });
  assert.equal(staffLogin.status, 200);
  const staffCookie = staffLogin.headers.get('set-cookie').split(';', 1)[0];
  const staffHeaders = { Cookie: staffCookie, Origin: origin, 'X-Forwarded-For': '198.51.100.31' };

  async function createBooking(items, slotId = '2027-01-16T09:00:00.000Z', returnAt = '2027-01-19T11:00:00.000Z') {
    const held = (await app.request('/api/checkouts', {
      method: 'POST', body: { shopId: shop.id, slotId, returnAt, items },
    })).body;
    const bikeCount = items.filter(({ itemId }) => itemId !== 'kask').reduce((sum, { quantity }) => sum + quantity, 0);
    const pay = (await app.request(`/api/checkouts/${held.id}/payment`, {
      method: 'POST', body: { email: 'klient@example.test', phone: '+48 500 123 456', riderHeights: Array(bikeCount).fill(175), acceptedTerms: true },
    })).body;
    settled.add(pay.paymentId);
    const confirmed = (await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId: pay.paymentId } })).body;
    assert.equal(confirmed.status, 'confirmed');
    return confirmed.bookingId;
  }

  // 1. Pre-pickup Booking Change + idempotentne powtórzenie
  const changeItems = [{ itemId: 'rower-turystyczny', quantity: 1 }];
  const bChange = await createBooking(changeItems, '2027-01-16T09:00:00.000Z', '2027-01-16T10:00:00.000Z');
  const changePath = `/api/staff/shops/${shop.id}/bookings/${bChange}/change`;
  const proposed = { items: changeItems, pickupAt: '2027-01-16T10:30:00.000Z', returnAt: '2027-01-16T11:30:00.000Z' };
  const changePreview = (await app.request(changePath + '/preview', { method: 'POST', headers: staffHeaders, body: proposed })).body;
  const changeInput = { ...proposed, revision: changePreview.revision, quoteVersion: changePreview.quoteVersion, renterAgreed: true };
  assert.equal((await app.request(changePath, { method: 'POST', headers: staffHeaders, body: changeInput })).status, 200);
  assert.equal((await app.request(changePath, { method: 'POST', headers: staffHeaders, body: changeInput })).status, 200);

  // Wyślij pierwszy e-mail (utknie w stanie unknown przez loseFirstResponse: true) i zaakceptuj jako Operator
  await app.flushEmail();
  const attempts = (await app.request('/api/operator/email-attempts', { headers: operatorHeaders })).body;
  assert.equal(attempts.length, 1);
  const acceptRes = await app.request(`/api/operator/email-attempts/${encodeURIComponent(attempts[0].messageId)}/accept`, {
    method: 'POST',
    headers: { ...operatorHeaders, 'X-Forwarded-For': '203.0.113.88' },
    body: { evidence: 'resend-msg-999' },
  });
  assert.equal(acceptRes.status, 200);

  // 2. Pickup Amendment + idempotentne powtórzenie (z drugim bookingiem + no-show + partner cancel)
  const bAmend = await createBooking([{ itemId: 'rower-turystyczny', quantity: 1 }, { itemId: 'rower-dzieciecy', quantity: 1 }]);
  const bCancel = await createBooking([{ itemId: 'rower-turystyczny', quantity: 1 }], '2027-01-16T12:00:00.000Z', '2027-01-16T13:00:00.000Z');
  const bNoShow = await createBooking([{ itemId: 'rower-dzieciecy', quantity: 1 }], '2027-01-16T09:00:00.000Z', '2027-01-16T11:00:00.000Z');

  // Przesuń czas do odbioru (09:30): bAmend przy odbiorze, bNoShow po 30-min grace period
  app.advance(95);
  const amendPath = `/api/staff/shops/${shop.id}/bookings/${bAmend}/amendment`;
  const removedItems = [{ itemId: 'rower-turystyczny', quantity: 1 }];
  const amendPreview = (await app.request(amendPath + '/preview', { method: 'POST', headers: staffHeaders, body: { removedItems } })).body;
  const amendInput = {
    removedItems,
    charges: amendPreview.eligibleCharges.map(({ id, quantity }) => ({ id, quantity })),
    revision: amendPreview.revision,
    expectedRefund: amendPreview.eligibleCharges.reduce((sum, charge) => sum + charge.amount, 0),
    renterAgreed: true,
  };
  assert.equal((await app.request(amendPath, { method: 'POST', headers: staffHeaders, body: amendInput })).status, 200);
  assert.equal((await app.request(amendPath, { method: 'POST', headers: staffHeaders, body: amendInput })).status, 200);

  // 3. Partner cancel + idempotentne powtórzenie
  assert.equal((await app.request(`/api/staff/bookings/${bCancel}/cancel`, { method: 'POST', headers: staffHeaders, body: {} })).status, 200);
  assert.equal((await app.request(`/api/staff/bookings/${bCancel}/cancel`, { method: 'POST', headers: staffHeaders, body: {} })).status, 200);

  // 4. Mark No-Show + idempotentne powtórzenie
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/bookings/${bNoShow}/no-show`, { method: 'POST', headers: staffHeaders, body: {} })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/bookings/${bNoShow}/no-show`, { method: 'POST', headers: staffHeaders, body: {} })).status, 200);

  const logRes = await app.request('/api/operator/audit-log?partnerId=firma-op&limit=50', { headers: operatorHeaders });
  assert.equal(logRes.status, 200);
  const bookingAndOpActions = logRes.body.entries
    .filter((entry) => entry.action.startsWith('booking.') || entry.action.startsWith('operator.'))
    .map((entry) => ({
      action: entry.action,
      actorRole: entry.actorRole,
      actorUsername: entry.actorUsername,
      ip: entry.ip,
      targetId: entry.targetId,
      shopId: entry.shopId,
    }));

  assert.deepEqual(bookingAndOpActions, [
    { action: 'booking.marked_no_show', actorRole: 'staff', actorUsername: 'kasjer', ip: '198.51.100.31', targetId: bNoShow, shopId: shop.id },
    { action: 'booking.cancelled_by_partner', actorRole: 'staff', actorUsername: 'kasjer', ip: '198.51.100.31', targetId: bCancel, shopId: shop.id },
    { action: 'booking.pickup_amendment_approved', actorRole: 'staff', actorUsername: 'kasjer', ip: '198.51.100.31', targetId: bAmend, shopId: shop.id },
    { action: 'operator.email_attempt_accepted', actorRole: 'operator', actorUsername: null, ip: '203.0.113.88', targetId: attempts[0].messageId, shopId: null },
    { action: 'booking.change_approved', actorRole: 'staff', actorUsername: 'kasjer', ip: '198.51.100.31', targetId: bChange, shopId: shop.id },
  ]);
});

test('Połączona asercja at-rest: hasła, sole, sesje, wszystkie 3 prywatne linki i audit_log na jednym pliku SQLite oraz w GET /api/operator/audit-log', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-at-rest-combined-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');
  const publicOrigin = 'https://rental.example.com';

  const ownerPw1 = 'combined-owner-initial-pw-1';
  const ownerPw2 = 'combined-owner-rotated-pw-2';
  const staffPw = 'combined-staff-secret-pw-3';

  assert.equal(runAdmin([
    'upsert-partner', '--database', databasePath, '--partner', 'real-partner',
    '--legal-name', 'Real Bikes sp. z o.o.', '--address', 'ul. Marszałkowska 1', '--nip', '5556667788',
  ]).status, 0);
  assert.equal(runAdmin([
    'add-owner', '--database', databasePath, '--partner', 'real-partner',
    '--username', 'wlasciciel', '--password-stdin',
  ], { input: ownerPw1 + '\n' }).status, 0);
  assert.equal(runAdmin([
    'reset-owner-password', '--database', databasePath, '--partner', 'real-partner',
    '--username', 'wlasciciel', '--password-stdin',
  ], { input: ownerPw2 + '\n' }).status, 0);

  const delivery = createEmailSimulator();
  const settled = new Set();
  const app = await startTestApp(t, {
    databasePath,
    publicOrigin,
    operatorToken,
    emailDelivery: delivery,
    allowBasicAuth: false,
    staffPassword: undefined,
    verifyPayment: (paymentId) => settled.has(paymentId),
  });

  const login = async (username, password) => {
    const res = await fetch(app.origin + '/api/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
      body: JSON.stringify({ partnerId: 'real-partner', username, password }),
    });
    assert.equal(res.status, 200);
    const cookiePair = res.headers.get('set-cookie').split(';', 1)[0];
    const token = cookiePair.slice(cookiePair.indexOf('=') + 1);
    return { cookiePair, token };
  };

  const ownerSession = await login('wlasciciel', ownerPw2);
  const ownerHeaders = { Cookie: ownerSession.cookiePair, Origin: publicOrigin };

  const shop = (await app.request('/api/staff/shops', {
    method: 'POST', headers: ownerHeaders, body: { name: 'Punkt Real' },
  })).body;
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/stock`, {
    method: 'POST', headers: ownerHeaders, body: { itemId: 'rower-turystyczny', quantity: 5 },
  })).status, 200);
  assert.equal((await app.request('/api/staff/members', {
    method: 'POST', headers: ownerHeaders, body: { username: 'kasjer', password: staffPw },
  })).status, 201);
  assert.equal((await app.request('/api/staff/members/kasjer/assignments', {
    method: 'POST', headers: ownerHeaders, body: { shopId: shop.id, canRefund: true, assigned: true },
  })).status, 200);

  const staffSession = await login('kasjer', staffPw);
  const staffHeaders = { Cookie: staffSession.cookiePair, Origin: publicOrigin };

  const offer = (await app.request(`/api/offer?shopId=${shop.id}`)).body;

  // 1. /booking/<token>
  const bookingHold = (await app.request('/api/checkouts', {
    method: 'POST', body: { ...app.selection(offer), slotId: offer.slots[0].id },
  })).body;
  const bookingPay = (await app.request(`/api/checkouts/${bookingHold.id}/payment`, {
    method: 'POST',
    body: { email: 'booking@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true },
  })).body;
  settled.add(bookingPay.paymentId);
  const confirmed = (await app.request('/api/payment-notifications', {
    method: 'POST', body: { paymentId: bookingPay.paymentId },
  })).body;
  assert.equal(confirmed.status, 'confirmed');

  // 2. /checkout-resume/<token>
  const resumeHold = (await app.request('/api/checkouts', {
    method: 'POST', body: { ...app.selection(offer), slotId: offer.slots[1].id, returnAt: offer.slots[1].returnAt },
  })).body;
  assert.equal((await app.request(`/api/checkouts/${resumeHold.id}/payment`, {
    method: 'POST',
    body: { email: 'resume@example.test', phone: '+48 500 123 456', riderHeight: 178, acceptedTerms: true, requestResumeLink: true },
  })).status, 200);
  app.advance(15);
  assert.equal((await app.request(`/api/checkouts/${resumeHold.id}`)).body.status, 'expired');

  // 3. /staff-checkout/<token>
  assert.equal((await app.request(`/api/staff/shops/${shop.id}/payment-links`, {
    method: 'POST',
    headers: staffHeaders,
    body: {
      shopId: shop.id,
      categoryId: offer.category.id,
      slotId: offer.slots[2].id,
      returnAt: offer.slots[2].returnAt,
      email: 'staff-assisted@example.test',
      requestId: randomUUID(),
    },
  })).status, 201);

  await app.flushEmail();
  assert.equal(delivery.accepted.length, 3);
  const bookingToken = delivery.accepted[0].text.match(/https:\/\/rental\.example\.com\/booking\/([A-Za-z0-9_-]{43})/)?.[1];
  const resumeToken = delivery.accepted[1].text.match(/https:\/\/rental\.example\.com\/checkout-resume\/([A-Za-z0-9_-]{43})/)?.[1];
  const staffLinkToken = delivery.accepted[2].text.match(/https:\/\/rental\.example\.com\/staff-checkout\/([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(bookingToken && resumeToken && staffLinkToken);

  // Operacje administracyjne i wylogowanie do audit_log
  assert.equal((await app.request('/api/staff/cancellation-policy', {
    method: 'POST', headers: ownerHeaders, body: { freeCancellationMinutes: 1440 },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/bookings/${confirmed.bookingId}/cancel`, {
    method: 'POST', headers: staffHeaders, body: {},
  })).status, 200);
  assert.equal((await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin, Cookie: ownerSession.cookiePair },
    body: '{}',
  })).status, 200);

  // Pobierz cały audit_log i sprawdź brak jakichkolwiek sekretów
  const auditRes = await app.request('/api/operator/audit-log?limit=200', { headers: operatorHeaders });
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.body.entries.length >= 12);
  const auditJson = JSON.stringify(auditRes.body);

  // Zamknij aplikację i odczytaj sole/skróty oraz surowe bajty pliku SQLite + -wal
  await new Promise((resolve) => { app.server.close(resolve); app.server.closeAllConnections(); });

  const inspectDb = new DatabaseSync(databasePath, { readOnly: true });
  let saltsAndHashes = [];
  let auditRows = [];
  try {
    const ownerSecrets = inspectDb.prepare('SELECT salt, password_hash FROM partner_owners').all();
    const staffSecrets = inspectDb.prepare('SELECT salt, password_hash FROM staff_members').all();
    saltsAndHashes = [...ownerSecrets, ...staffSecrets].flatMap((row) => [row.salt, row.password_hash]);
    auditRows = inspectDb.prepare('SELECT * FROM audit_log').all();
  } finally {
    inspectDb.close();
  }
  assert.ok(saltsAndHashes.length >= 4);
  assert.equal(auditRows.length, auditRes.body.entries.length);

  for (const secret of [
    ownerPw1, ownerPw2, staffPw,
    ownerSession.token, staffSession.token,
    bookingToken, resumeToken, staffLinkToken,
    ...saltsAndHashes,
  ]) {
    assert.equal(auditJson.includes(secret), false, `Secret leaked in GET /api/operator/audit-log: ${secret}`);
    for (const row of auditRows) {
      assert.equal(JSON.stringify(row).includes(secret), false, `Secret leaked in audit_log row ${row.id}`);
    }
  }

  const rawDb = readFileSync(databasePath);
  const rawWal = existsSync(databasePath + '-wal') ? readFileSync(databasePath + '-wal') : Buffer.alloc(0);
  for (const rawSecret of [
    ownerPw1, ownerPw2, staffPw,
    ownerSession.token, staffSession.token,
    bookingToken, resumeToken, staffLinkToken,
  ]) {
    for (const encoding of ['utf8', 'base64url']) {
      if (encoding === 'base64url' && [ownerPw1, ownerPw2, staffPw].includes(rawSecret)) continue;
      const needle = Buffer.from(rawSecret, encoding);
      assert.equal(rawDb.includes(needle), false, `Raw secret (${encoding}) leaked in SQLite file at rest`);
      assert.equal(rawWal.includes(needle), false, `Raw secret (${encoding}) leaked in SQLite WAL at rest`);
    }
  }
});
