import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startTestApp } from './support.js';

function runAdmin(args, { input, env } = {}) {
  return spawnSync(process.execPath, ['tools/partner-admin.js', ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('CLI partner:admin tworzy Partnera i wielu Właścicieli na świeżej bazie SQLite oraz współdzieli punkty w aplikacji', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-partner-admin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');

  const createPartner = runAdmin([
    'upsert-partner',
    '--database', databasePath,
    '--partner', 'tatry-bikes',
    '--legal-name', 'Tatry Bikes sp. z o.o.',
    '--address', 'ul. Krupówki 10, 34-500 Zakopane',
    '--nip', '1234567890',
  ]);
  assert.equal(createPartner.status, 0, createPartner.stderr);
  assert.deepEqual(JSON.parse(createPartner.stdout), {
    partnerId: 'tatry-bikes',
    seller: {
      legalName: 'Tatry Bikes sp. z o.o.',
      address: 'ul. Krupówki 10, 34-500 Zakopane',
      nip: '1234567890',
    },
  });

  const owner1 = runAdmin([
    'add-owner',
    '--database', databasePath,
    '--partner', 'tatry-bikes',
    '--username', 'anna',
    '--password-stdin',
  ], { input: 'owner-anna-secret-12\n' });
  assert.equal(owner1.status, 0, owner1.stderr);

  const owner2 = runAdmin([
    'add-owner',
    '--database', databasePath,
    '--partner', 'tatry-bikes',
    '--username', 'marek',
    '--password-stdin',
  ], { input: 'owner-marek-secret-12\n' });
  assert.equal(owner2.status, 0, owner2.stderr);

  const list = spawnSync('npm', ['run', 'partner:admin', '--silent', '--', 'list', '--database', databasePath], {
    encoding: 'utf8',
  });
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout.includes('salt'), false);
  assert.equal(list.stdout.includes('password_hash'), false);
  const partners = JSON.parse(list.stdout);
  const tatry = partners.find(({ partnerId }) => partnerId === 'tatry-bikes');
  assert.deepEqual(tatry, {
    partnerId: 'tatry-bikes',
    seller: {
      legalName: 'Tatry Bikes sp. z o.o.',
      address: 'ul. Krupówki 10, 34-500 Zakopane',
      nip: '1234567890',
    },
    owners: [
      { username: 'anna', disabled: false },
      { username: 'marek', disabled: false },
    ],
  });

  // Po starcie aplikacji obaj Właściciele logują się i zarządzają wspólnym punktem
  const app = await startTestApp(t, { databasePath, allowBasicAuth: false, staffPassword: undefined });
  const login = async (username, password) => {
    const res = await fetch(app.origin + '/api/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.origin },
      body: JSON.stringify({ partnerId: 'tatry-bikes', username, password }),
    });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';', 1)[0];
  };

  const annaCookie = await login('anna', 'owner-anna-secret-12');
  const marekCookie = await login('marek', 'owner-marek-secret-12');

  const createdShop = await app.request('/api/staff/shops', {
    method: 'POST',
    headers: { Cookie: annaCookie, Origin: app.origin },
    body: { name: 'Zakopane Centrum' },
  });
  assert.equal(createdShop.status, 201);

  const marekShops = await app.request('/api/staff/shops', { headers: { Cookie: marekCookie } });
  assert.equal(marekShops.status, 200);
  assert.deepEqual(marekShops.body.map(({ id, name }) => ({ id, name })), [
    { id: createdShop.body.id, name: 'Zakopane Centrum' },
  ]);
});

test('CLI partner:admin waliduje dane, egzekwuje unikalność w obrębie Partnera oraz obsługuje reset hasła i disable/enable z unieważnieniem sesji', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-partner-admin-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');
  const env = { BOOKING_DATABASE: databasePath };

  // Walidacja partnerId, nip, hasła i zakaz --password w argv
  assert.notEqual(runAdmin([
    'upsert-partner', '--partner', 'AB', '--legal-name', 'Firma', '--address', 'Adres', '--nip', '1234567890',
  ], { env }).status, 0);
  assert.notEqual(runAdmin([
    'upsert-partner', '--partner', 'firma-ok', '--legal-name', 'Firma', '--address', 'Adres', '--nip', '12345',
  ], { env }).status, 0);

  assert.equal(runAdmin([
    'upsert-partner', '--partner', 'firma-ok', '--legal-name', 'Firma OK', '--address', 'ul. Długa 1', '--nip', '1112223344',
  ], { env }).status, 0);
  assert.equal(runAdmin([
    'upsert-partner', '--partner', 'firma-ok', '--legal-name', 'Firma OK Sp. k.',
  ], { env }).status, 0);

  assert.notEqual(runAdmin([
    'add-owner', '--partner', 'firma-ok', '--username', 'szef', '--password', 'plain-in-argv-12',
  ], { env }).status, 0);
  assert.notEqual(runAdmin([
    'add-owner', '--partner', 'firma-ok', '--username', 'szef', '--password-stdin',
  ], { env, input: 'za-krotkie\n' }).status, 0);

  assert.equal(runAdmin([
    'add-owner', '--partner', 'firma-ok', '--username', 'szef', '--password-stdin',
  ], { env, input: 'initial-owner-secret-12\n' }).status, 0);
  assert.equal(runAdmin([
    'add-owner', '--partner', 'firma-ok', '--username', 'wspolnik', '--password-stdin',
  ], { env, input: 'second-owner-secret-12\n' }).status, 0);

  // Duplikat właściciela u tego samego Partnera zostaje odrzucony
  assert.notEqual(runAdmin([
    'add-owner', '--partner', 'firma-ok', '--username', 'szef', '--password-stdin',
  ], { env, input: 'another-secret-password\n' }).status, 0);

  const app = await startTestApp(t, { databasePath, allowBasicAuth: false, staffPassword: undefined });
  const login = async (username, password) => fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ partnerId: 'firma-ok', username, password }),
  });

  const szefLogin = await login('szef', 'initial-owner-secret-12');
  assert.equal(szefLogin.status, 200);
  const szefCookie = szefLogin.headers.get('set-cookie').split(';', 1)[0];

  const wspolnikLogin = await login('wspolnik', 'second-owner-secret-12');
  assert.equal(wspolnikLogin.status, 200);
  const wspolnikCookie = wspolnikLogin.headers.get('set-cookie').split(';', 1)[0];

  // Utwórz pracownika kasjer, a następnie sprawdź kolizję nazwy w add-owner
  const createStaff = await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: szefCookie, Origin: app.origin },
    body: { username: 'kasjer', password: 'kasjer-secret-password-12' },
  });
  assert.equal(createStaff.status, 201);
  assert.notEqual(runAdmin([
    'add-owner', '--partner', 'firma-ok', '--username', 'kasjer', '--password-stdin',
  ], { env, input: 'owner-collision-secret-12\n' }).status, 0);

  // Reset hasła Właściciela natychmiast usuwa jego sesje w SQLite i blokuje stare hasło
  const reset = runAdmin([
    'reset-owner-password', '--partner', 'firma-ok', '--username', 'szef', '--password-stdin',
  ], { env, input: 'rotated-owner-secret-12\n' });
  assert.equal(reset.status, 0, reset.stderr);

  const db = new DatabaseSync(databasePath, { readOnly: true });
  t.after(() => db.close());
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM staff_sessions WHERE partner_id = ? AND username = ?').get('firma-ok', 'szef').count,
    0,
  );
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: szefCookie } })).status, 401);
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: wspolnikCookie } })).status, 200);
  assert.equal((await login('szef', 'initial-owner-secret-12')).status, 401);

  const szefRelogin = await login('szef', 'rotated-owner-secret-12');
  assert.equal(szefRelogin.status, 200);
  const szefCookie2 = szefRelogin.headers.get('set-cookie').split(';', 1)[0];

  // Disable natychmiast usuwa sesje i blokuje logowanie; enable przywraca możliwość logowania
  const disable = runAdmin(['disable-owner', '--partner', 'firma-ok', '--username', 'szef'], { env });
  assert.equal(disable.status, 0, disable.stderr);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM staff_sessions WHERE partner_id = ? AND username = ?').get('firma-ok', 'szef').count,
    0,
  );
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: szefCookie2 } })).status, 401);
  assert.equal((await login('szef', 'rotated-owner-secret-12')).status, 401);

  const listedDisabled = JSON.parse(runAdmin(['list', '--database', databasePath, '--partner', 'firma-ok']).stdout);
  assert.deepEqual(listedDisabled[0].owners.find(({ username }) => username === 'szef'), {
    username: 'szef',
    disabled: true,
  });
  assert.equal(listedDisabled[0].seller.legalName, 'Firma OK Sp. k.');

  const enable = runAdmin(['enable-owner', '--partner', 'firma-ok', '--username', 'szef'], { env });
  assert.equal(enable.status, 0, enable.stderr);
  assert.equal((await login('szef', 'rotated-owner-secret-12')).status, 200);
});

test('Właściciel resetuje hasło i dezaktywuje Pracownika obsługi w obrębie swojego Partnera bez utraty historii i przypisań', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-staff-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');
  const publicOrigin = 'https://wynajem.example.com';

  const app = await startTestApp(t, {
    databasePath,
    date: '2027-01-15T10:00:00.000Z',
    allowBasicAuth: false,
    allowPartnerSimulator: true,
    publicOrigin,
    staffPassword: undefined,
    demoOwners: [
      { partnerId: 'partner-a', username: 'szef-a', password: 'owner-a-secret-password' },
      { partnerId: 'partner-b', username: 'szef-b', password: 'owner-b-secret-password' },
    ],
  });

  const login = async (partnerId, username, password) => {
    const res = await fetch(app.origin + '/api/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
      body: JSON.stringify({ partnerId, username, password }),
    });
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';', 1)[0] };
  };

  const ownerA = (await login('partner-a', 'szef-a', 'owner-a-secret-password')).cookie;
  const ownerB = (await login('partner-b', 'szef-b', 'owner-b-secret-password')).cookie;

  const shop = await app.request('/api/staff/shops', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { name: 'Punkt A' },
  });
  assert.equal(shop.status, 201);
  const shopId = shop.body.id;

  const offer = await app.request('/api/offer?shopId=' + shopId);
  const bikeId = offer.body.category.id;
  assert.equal((await app.request(`/api/staff/shops/${shopId}/stock`, {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { itemId: bikeId, quantity: 2 },
  })).status, 200);

  assert.equal((await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { username: 'kasjer', password: 'kasjer-initial-secret-12' },
  })).status, 201);
  assert.equal((await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { username: 'tylko-a', password: 'tylko-a-initial-secret-12' },
  })).status, 201);
  assert.equal((await app.request('/api/staff/members/kasjer/assignments', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { shopId, canRefund: true, assigned: true },
  })).status, 200);

  const staffSession1 = await login('partner-a', 'kasjer', 'kasjer-initial-secret-12');
  assert.equal(staffSession1.status, 200);

  // Pracownik wykonuje operacje historyczne: wydanie, zmianę rezerwacji, zwrot i link płatniczy
  const shopOffer = (await app.request('/api/offer?shopId=' + shopId)).body;
  const hold = (await app.request('/api/checkouts', {
    method: 'POST',
    body: { shopId, categoryId: bikeId, slotId: shopOffer.slots[0].id, returnAt: '2027-01-15T12:00:00.000Z' },
  })).body;
  const payment = (await app.request(`/api/checkouts/${hold.id}/payment`, {
    method: 'POST',
    body: { email: 'klient@example.test', phone: '+48 500 123 456', riderHeight: 175, acceptedTerms: true },
  })).body;
  const paymentId = payment.paymentUrl.split('/').at(-1);
  await app.request(`/api/simulator/payments/${paymentId}/pay`, { method: 'POST', body: { amount: hold.total } });
  const { bookingId } = (await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } })).body;

  app.advance(30);
  assert.equal((await app.request(`/api/staff/shops/${shopId}/bookings/${bookingId}/pickup`, {
    method: 'POST',
    headers: { Cookie: staffSession1.cookie, Origin: publicOrigin },
    body: { items: [{ itemId: bikeId, units: ['BIKE-1'] }] },
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shopId}/bookings/${bookingId}/return`, {
    method: 'POST',
    headers: { Cookie: staffSession1.cookie, Origin: publicOrigin },
    body: {},
  })).status, 200);
  assert.equal((await app.request(`/api/staff/shops/${shopId}/payment-links`, {
    method: 'POST',
    headers: { Cookie: staffSession1.cookie, Origin: publicOrigin },
    body: {
      slotId: '2027-01-15T14:00:00.000Z',
      returnAt: '2027-01-15T15:00:00.000Z',
      items: [{ itemId: bikeId, quantity: 1 }],
      email: 'asysta@example.test',
      requestId: randomUUID(),
    },
  })).status, 201);

  // GET /api/staff/members zwraca disabled: false
  const membersInitial = await app.request('/api/staff/members', { headers: { Cookie: ownerA } });
  assert.equal(membersInitial.status, 200);
  assert.deepEqual(membersInitial.body.find(({ username }) => username === 'kasjer'), {
    username: 'kasjer',
    disabled: false,
    assignments: [{ shopId, canRefund: true }],
  });

  // Uprawnienia, izolacja Partnera i CSRF
  assert.equal((await app.request('/api/staff/members/kasjer/password', {
    method: 'POST',
    headers: { Cookie: staffSession1.cookie, Origin: publicOrigin },
    body: { password: 'another-valid-password-12' },
  })).status, 403);
  assert.equal((await app.request('/api/staff/members/kasjer/status', {
    method: 'POST',
    headers: { Cookie: staffSession1.cookie, Origin: publicOrigin },
    body: { disabled: true },
  })).status, 403);

  assert.equal((await app.request('/api/staff/members/tylko-a/password', {
    method: 'POST',
    headers: { Cookie: ownerB, Origin: publicOrigin },
    body: { password: 'another-valid-password-12' },
  })).status, 404);
  assert.equal((await app.request('/api/staff/members/tylko-a/status', {
    method: 'POST',
    headers: { Cookie: ownerB, Origin: publicOrigin },
    body: { disabled: true },
  })).status, 404);

  assert.equal((await fetch(app.origin + '/api/staff/members/kasjer/password', {
    method: 'POST',
    headers: { Cookie: ownerA, 'Content-Type': 'text/plain', Origin: publicOrigin },
    body: JSON.stringify({ password: 'another-valid-password-12' }),
  })).status, 415);
  assert.equal((await app.request('/api/staff/members/kasjer/status', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: 'https://evil.example' },
    body: { disabled: true },
  })).status, 403);

  assert.equal((await app.request('/api/staff/members/kasjer/password', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { password: 'short' },
  })).status, 400);
  assert.equal((await app.request('/api/staff/members/kasjer/status', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { disabled: 'yes' },
  })).status, 400);

  // Reset hasła Pracownika w tej samej transakcji usuwa jego sesje i blokuje stare hasło
  const resetRes = await app.request('/api/staff/members/kasjer/password', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { password: 'kasjer-rotated-secret-12' },
  });
  assert.equal(resetRes.status, 200);

  const db = new DatabaseSync(databasePath, { readOnly: true });
  t.after(() => db.close());
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM staff_sessions WHERE partner_id = ? AND username = ?').get('partner-a', 'kasjer').count,
    0,
  );
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: staffSession1.cookie } })).status, 401);
  assert.equal((await login('partner-a', 'kasjer', 'kasjer-initial-secret-12')).status, 401);

  const staffSession2 = await login('partner-a', 'kasjer', 'kasjer-rotated-secret-12');
  assert.equal(staffSession2.status, 200);

  // Dezaktywacja Pracownika usuwa sesje, blokuje logowanie i zachowuje historię oraz przypisania
  const disableRes = await app.request('/api/staff/members/kasjer/status', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { disabled: true },
  });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.body.disabled, true);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM staff_sessions WHERE partner_id = ? AND username = ?').get('partner-a', 'kasjer').count,
    0,
  );
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: staffSession2.cookie } })).status, 401);
  assert.equal((await login('partner-a', 'kasjer', 'kasjer-rotated-secret-12')).status, 401);

  const membersDisabled = await app.request('/api/staff/members', { headers: { Cookie: ownerA } });
  assert.equal(membersDisabled.body.find(({ username }) => username === 'kasjer').disabled, true);
  assert.deepEqual(membersDisabled.body.find(({ username }) => username === 'kasjer').assignments, [{ shopId, canRefund: true }]);

  const bookings = (await app.request(`/api/staff/shops/${shopId}/bookings`, { headers: { Cookie: ownerA } })).body;
  const booking = bookings.find(({ id }) => id === bookingId);
  assert.equal(booking.pickupAssignment.assignedBy, 'kasjer');
  assert.equal(booking.equipmentReturn.returnedBy, 'kasjer');
  assert.equal((await app.request(`/api/staff/shops/${shopId}/payment-links`, { headers: { Cookie: ownerA } })).body.length, 1);

  // Ponowna aktywacja przywraca dostęp z zachowanymi przypisaniami
  const enableRes = await app.request('/api/staff/members/kasjer/status', {
    method: 'POST',
    headers: { Cookie: ownerA, Origin: publicOrigin },
    body: { disabled: false },
  });
  assert.equal(enableRes.status, 200);
  assert.equal(enableRes.body.disabled, false);

  const staffSession3 = await login('partner-a', 'kasjer', 'kasjer-rotated-secret-12');
  assert.equal(staffSession3.status, 200);
  const staffShops = await app.request('/api/staff/shops', { headers: { Cookie: staffSession3.cookie } });
  assert.deepEqual(staffShops.body.map(({ id, canRefund }) => ({ id, canRefund })), [{ id: shopId, canRefund: true }]);
});
