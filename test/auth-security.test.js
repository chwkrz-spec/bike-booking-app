import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createApp, validateServerPublicOrigin } from '../src/server.js';
import { startTestApp } from './support.js';

test('validateServerPublicOrigin wymaga publicznego HTTPS w produkcji i zezwala na loopback wyłącznie lokalnie', () => {
  assert.equal(validateServerPublicOrigin('https://wynajem.example.com'), 'https://wynajem.example.com');
  assert.equal(validateServerPublicOrigin('https://wynajem.example.com/'), 'https://wynajem.example.com');

  for (const invalid of [
    undefined,
    '',
    'not-a-url',
    'http://wynajem.example.com',
    'https://wynajem.example.com/staff',
    'https://wynajem.example.com?foo=bar',
    'https://wynajem.example.com#hash',
    'https://user:pass@wynajem.example.com',
    'http://127.0.0.1:3000',
    'http://localhost:3000',
    'https://127.0.0.1:3000',
    'https://localhost:3000',
  ]) {
    assert.throws(() => validateServerPublicOrigin(invalid), /PUBLIC_ORIGIN/i);
  }

  assert.equal(
    validateServerPublicOrigin('http://127.0.0.1:3000', { allowInsecureLocal: true }),
    'http://127.0.0.1:3000',
  );
  assert.equal(
    validateServerPublicOrigin('http://localhost:3000', { allowInsecureLocal: true }),
    'http://localhost:3000',
  );
  assert.throws(
    () => validateServerPublicOrigin('http://wynajem.example.com', { allowInsecureLocal: true }),
    /PUBLIC_ORIGIN/i,
  );
  assert.throws(
    () => createApp({ requireHttpsOrigin: true, publicOrigin: 'http://127.0.0.1:3000' }),
    /PUBLIC_ORIGIN/i,
  );
});

test('Domyślna konfiguracja produkcyjna odrzuca Basic Auth, nie wysyła WWW-Authenticate i nie tworzy domyślnego konta obsluga', async (t) => {
  const server = createApp({ databasePath: ':memory:' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const basicHeader = `Basic ${Buffer.from('obsluga:showcase-credentials').toString('base64')}`;
  const sessionRes = await fetch(origin + '/api/staff/session', {
    headers: { Authorization: basicHeader },
  });
  assert.equal(sessionRes.status, 401);
  assert.equal(sessionRes.headers.get('www-authenticate'), null);

  const loginRes = await fetch(origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ partnerId: 'demo', username: 'obsluga', password: 'showcase-credentials' }),
  });
  assert.equal(loginRes.status, 401);

  const staffPage = await fetch(origin + '/staff');
  assert.equal(staffPage.status, 200);
  assert.equal(staffPage.headers.get('www-authenticate'), null);
  const staffHtml = await staffPage.text();
  assert.match(staffHtml, /name="partnerId"/);
  assert.match(staffHtml, /name="username"/);
  assert.match(staffHtml, /name="password"/);
});

function parseSetCookie(header) {
  const parts = header.split(';').map((part) => part.trim());
  const [nameValue, ...attrs] = parts;
  const eq = nameValue.indexOf('=');
  return {
    name: nameValue.slice(0, eq),
    value: nameValue.slice(eq + 1),
    attrs,
  };
}

test('Izolacja przestrzeni nazw (partner_id, username) pozwala współdzielić loginy między Partnerami i zwraca jednolity błąd 401', async (t) => {
  const app = await startTestApp(t, {
    allowBasicAuth: false,
    staffPassword: undefined,
    demoOwners: [
      { partnerId: 'partner-a', username: 'wlasciciel', password: 'owner-a-secret-password' },
      { partnerId: 'partner-b', username: 'wlasciciel', password: 'owner-b-secret-password' },
    ],
  });

  const login = (partnerId, username, password) => fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ partnerId, username, password }),
  });

  const wrongPartner = await login('nieistniejacy', 'wlasciciel', 'owner-a-secret-password');
  const wrongPassword = await login('partner-a', 'wlasciciel', 'złe-hasło-testowe-123');
  const wrongUser = await login('partner-a', 'brak-takiego', 'owner-a-secret-password');
  assert.equal(wrongPartner.status, 401);
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongUser.status, 401);
  const wrongPartnerBody = await wrongPartner.json();
  const wrongPasswordBody = await wrongPassword.json();
  const wrongUserBody = await wrongUser.json();
  assert.deepEqual(wrongPartnerBody, wrongPasswordBody);
  assert.deepEqual(wrongPasswordBody, wrongUserBody);

  const resA = await login('partner-a', 'wlasciciel', 'owner-a-secret-password');
  const resB = await login('partner-b', 'wlasciciel', 'owner-b-secret-password');
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.deepEqual(await resA.json(), { partnerId: 'partner-a', username: 'wlasciciel', role: 'owner' });
  assert.deepEqual(await resB.json(), { partnerId: 'partner-b', username: 'wlasciciel', role: 'owner' });

  const cookieA = parseSetCookie(resA.headers.get('set-cookie'));
  const cookieB = parseSetCookie(resB.headers.get('set-cookie'));
  const headerA = `${cookieA.name}=${cookieA.value}`;
  const headerB = `${cookieB.name}=${cookieB.value}`;

  const shopA = await app.request('/api/staff/shops', {
    method: 'POST',
    headers: { Cookie: headerA, Origin: app.origin },
    body: { name: 'Punkt A' },
  });
  assert.equal(shopA.status, 201);
  assert.deepEqual((await app.request('/api/staff/shops', { headers: { Cookie: headerB } })).body, []);

  // Identyczny login pracownika u dwóch różnych Partnerów -> 201, duplikat u tego samego -> 409
  const staffA = await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: headerA, Origin: app.origin },
    body: { username: 'anna', password: 'anna-a-secret-password' },
  });
  const staffB = await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: headerB, Origin: app.origin },
    body: { username: 'anna', password: 'anna-b-secret-password' },
  });
  assert.equal(staffA.status, 201);
  assert.equal(staffB.status, 201);

  const dupStaff = await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: headerA, Origin: app.origin },
    body: { username: 'anna', password: 'anna-a-other-password' },
  });
  assert.equal(dupStaff.status, 409);

  // Kolizja nazwy pracownika z właścicielem tego samego Partnera -> 409
  const ownerCollision = await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: headerA, Origin: app.origin },
    body: { username: 'wlasciciel', password: 'staff-secret-password' },
  });
  assert.equal(ownerCollision.status, 409);

  // Obie anki logują się do swoich niezależnych kont
  const loginAnnaA = await login('partner-a', 'anna', 'anna-a-secret-password');
  const loginAnnaB = await login('partner-b', 'anna', 'anna-b-secret-password');
  const wrongCross = await login('partner-a', 'anna', 'anna-b-secret-password');
  assert.equal(loginAnnaA.status, 200);
  assert.equal(loginAnnaB.status, 200);
  assert.equal(wrongCross.status, 401);
});

test('Sesja ciasteczkowa używa __Host-staff_session na HTTPS, wygasa po 12h, wylogowuje i blokuje disabled=1 oraz rolę staff w dashboardzie', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');
  const publicOrigin = 'https://wynajem.example.com';

  const app = await startTestApp(t, {
    databasePath,
    allowBasicAuth: false,
    publicOrigin,
    staffPassword: undefined,
    demoOwners: [
      { partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' },
    ],
  });

  const loginRes = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = parseSetCookie(loginRes.headers.get('set-cookie'));
  assert.equal(cookie.name, '__Host-staff_session');
  assert.equal(Buffer.from(cookie.value, 'base64url').length, 32);
  assert.ok(cookie.attrs.includes('Path=/'));
  assert.ok(cookie.attrs.includes('HttpOnly'));
  assert.ok(cookie.attrs.includes('Secure'));
  assert.ok(cookie.attrs.includes('SameSite=Lax'));
  assert.ok(cookie.attrs.includes('Max-Age=43200'));

  const cookieHeader = `${cookie.name}=${cookie.value}`;
  const sessionOk = await app.request('/api/staff/session', { headers: { Cookie: cookieHeader } });
  assert.equal(sessionOk.status, 200);
  assert.deepEqual(sessionOk.body, { partnerId: 'firma', username: 'szef', role: 'owner' });

  // Utwórz pracownika i sprawdź 403 dla roli staff na owner-dashboard
  assert.equal((await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: cookieHeader, Origin: publicOrigin },
    body: { username: 'pracownik', password: 'staff-strong-password-12' },
  })).status, 201);

  const staffLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
    body: JSON.stringify({ partnerId: 'firma', username: 'pracownik', password: 'staff-strong-password-12' }),
  });
  assert.equal(staffLogin.status, 200);
  const staffCookie = parseSetCookie(staffLogin.headers.get('set-cookie'));
  const staffCookieHeader = `${staffCookie.name}=${staffCookie.value}`;

  const dashHtml = await fetch(app.origin + '/staff/owner-dashboard', { headers: { Cookie: staffCookieHeader } });
  assert.equal(dashHtml.status, 403);
  const dashApi = await app.request('/api/staff/owner-dashboard', { headers: { Cookie: staffCookieHeader } });
  assert.equal(dashApi.status, 403);

  // Wylogowanie czyści ciasteczko i usuwa sesję
  const logoutRes = await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin, Cookie: staffCookieHeader },
    body: JSON.stringify({}),
  });
  assert.equal(logoutRes.status, 200);
  const cleared = parseSetCookie(logoutRes.headers.get('set-cookie'));
  assert.equal(cleared.name, '__Host-staff_session');
  assert.equal(cleared.value, '');
  assert.ok(cleared.attrs.includes('Max-Age=0'));
  assert.ok(cleared.attrs.includes('Secure'));
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: staffCookieHeader } })).status, 401);

  // Wygaśnięcie sesji po 12 godzinach
  app.advance(11 * 60 + 59);
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: cookieHeader } })).status, 200);
  app.advance(1);
  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: cookieHeader } })).status, 401);

  // Ponowne logowanie i blokada disabled = 1 unieważnia sesję oraz blokuje logowanie
  const relogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  });
  const activeCookie = parseSetCookie(relogin.headers.get('set-cookie'));
  const activeHeader = `${activeCookie.name}=${activeCookie.value}`;

  const db = new DatabaseSync(databasePath);
  db.prepare('UPDATE partner_owners SET disabled = 1 WHERE partner_id = ? AND username = ?').run('firma', 'szef');
  db.prepare('UPDATE staff_members SET disabled = 1 WHERE partner_id = ? AND username = ?').run('firma', 'pracownik');
  db.close();

  assert.equal((await app.request('/api/staff/session', { headers: { Cookie: activeHeader } })).status, 401);
  const blockedLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
    body: JSON.stringify({ partnerId: 'firma', username: 'pracownik', password: 'staff-strong-password-12' }),
  });
  assert.equal(blockedLogin.status, 401);
});

test('disabled = 1 blokuje również testowe Basic Auth przy allowBasicAuth: true', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-basic-disabled-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');
  const app = await startTestApp(t, {
    databasePath,
    demoOwners: [{ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }],
  });
  const auth = { Authorization: `Basic ${Buffer.from('szef:owner-strong-password-12').toString('base64')}` };
  assert.equal((await app.request('/api/staff/session', { headers: auth })).status, 200);

  const db = new DatabaseSync(databasePath);
  db.prepare('UPDATE partner_owners SET disabled = 1 WHERE partner_id = ? AND username = ?').run('firma', 'szef');
  db.close();

  assert.equal((await app.request('/api/staff/session', { headers: auth })).status, 401);
});

test('Ochrona CSRF odrzuca błędny Content-Type (415), obcy/brakujący Origin oraz Sec-Fetch-Site: cross-site (403) na wszystkich mutujących /api/staff/*', async (t) => {
  const publicOrigin = 'https://wynajem.example.com';
  const app = await startTestApp(t, {
    allowBasicAuth: false,
    publicOrigin,
    staffPassword: undefined,
    demoOwners: [{ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }],
  });

  // Login CSRF checks
  assert.equal((await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: publicOrigin },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  })).status, 415);
  assert.equal((await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin, 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  })).status, 403);
  assert.equal((await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  })).status, 403);
  assert.equal((await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  })).status, 403);

  const loginRes = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
    body: JSON.stringify({ partnerId: 'firma', username: 'szef', password: 'owner-strong-password-12' }),
  });
  const cookie = parseSetCookie(loginRes.headers.get('set-cookie'));
  const cookieHeader = `${cookie.name}=${cookie.value}`;

  // Mutating endpoints with POST/PUT/PATCH/DELETE
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal((await fetch(app.origin + '/api/staff/shops', {
      method,
      headers: { Cookie: cookieHeader, 'Content-Type': 'text/plain', Origin: publicOrigin },
      body: JSON.stringify({ name: 'Test' }),
    })).status, 415);
    assert.equal((await fetch(app.origin + '/api/staff/shops', {
      method,
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', Origin: publicOrigin, 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ name: 'Test' }),
    })).status, 403);
    assert.equal((await fetch(app.origin + '/api/staff/shops', {
      method,
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test' }),
    })).status, 403);
    assert.equal((await fetch(app.origin + '/api/staff/shops', {
      method,
      headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ name: 'Test' }),
    })).status, 403);
  }

  // Logout CSRF checks
  assert.equal((await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: { Cookie: cookieHeader, Origin: publicOrigin },
  })).status, 415);
  assert.equal((await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: '{}',
  })).status, 403);
  assert.equal((await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: '{}',
  })).status, 403);
});

test('Asercja at-rest na pliku SQLite potwierdza PRAGMA secure_delete = ON oraz brak jawnych haseł i surowego tokenu sesji', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bike-at-rest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'booking.sqlite');
  const ownerPassword = 'at-rest-owner-password-9876';
  const staffPassword = 'at-rest-staff-password-5432';

  const app = await startTestApp(t, {
    databasePath,
    allowBasicAuth: false,
    staffPassword: undefined,
    demoOwners: [{ partnerId: 'partner-x', username: 'wlasciciel', password: ownerPassword }],
  });

  const ownerLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ partnerId: 'partner-x', username: 'wlasciciel', password: ownerPassword }),
  });
  assert.equal(ownerLogin.status, 200);
  const ownerCookie = parseSetCookie(ownerLogin.headers.get('set-cookie'));

  const createStaff = await app.request('/api/staff/members', {
    method: 'POST',
    headers: { Cookie: `${ownerCookie.name}=${ownerCookie.value}`, Origin: app.origin },
    body: { username: 'kasjer', password: staffPassword },
  });
  assert.equal(createStaff.status, 201);

  const staffLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ partnerId: 'partner-x', username: 'kasjer', password: staffPassword }),
  });
  assert.equal(staffLogin.status, 200);
  const staffCookie = parseSetCookie(staffLogin.headers.get('set-cookie'));

  const rawBytes = readFileSync(databasePath);
  assert.equal(rawBytes.includes(Buffer.from(ownerPassword, 'utf8')), false);
  assert.equal(rawBytes.includes(Buffer.from(staffPassword, 'utf8')), false);
  assert.equal(rawBytes.includes(Buffer.from(ownerCookie.value, 'utf8')), false);
  assert.equal(rawBytes.includes(Buffer.from(staffCookie.value, 'utf8')), false);
  assert.equal(rawBytes.includes(Buffer.from(ownerCookie.value, 'base64url')), false);
  assert.equal(rawBytes.includes(Buffer.from(staffCookie.value, 'base64url')), false);

  // Po wylogowaniu PRAGMA secure_delete = ON nadpisuje usunięty wpis sesji zerami na dysku
  const staffTokenHash = createHash('sha256').update(staffCookie.value).digest('hex');
  assert.equal(rawBytes.includes(Buffer.from(staffTokenHash, 'utf8')), true);
  const logoutRes = await fetch(app.origin + '/api/staff/logout', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: app.origin,
      Cookie: `${staffCookie.name}=${staffCookie.value}`,
    },
    body: '{}',
  });
  assert.equal(logoutRes.status, 200);
  const afterLogoutBytes = readFileSync(databasePath);
  assert.equal(afterLogoutBytes.includes(Buffer.from(staffTokenHash, 'utf8')), false);
});

test('Punkt startowy CLI src/server.js odmawia uruchomienia bez poprawnego HTTPS PUBLIC_ORIGIN', () => {
  assert.throws(() => execFileSync(process.execPath, ['src/server.js'], {
    env: { ...process.env, PUBLIC_ORIGIN: '' },
    stdio: 'pipe',
  }));
  assert.throws(() => execFileSync(process.execPath, ['src/server.js'], {
    env: { ...process.env, PUBLIC_ORIGIN: 'http://127.0.0.1:3000' },
    stdio: 'pipe',
  }));
});
