import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/server.js';
import { staffAuthorization, startTestApp } from './support.js';

const loginHeaders = (origin, extra = {}) => ({
  'Content-Type': 'application/json',
  Origin: origin,
  ...extra,
});

test('POST /api/staff/login zwraca 429 z Retry-After po 5 nieudanych próbach z tego samego IP i odblokowuje się po 15 minutach', async (t) => {
  const app = await startTestApp(t, {
    allowBasicAuth: false,
    staffPassword: undefined,
    demoOwners: [
      { partnerId: 'firma-a', username: 'wlasciciel', password: 'correct-owner-password' },
    ],
  });

  const login = (password, headers = {}) => fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: loginHeaders(app.origin, headers),
    body: JSON.stringify({ partnerId: 'firma-a', username: 'wlasciciel', password }),
  });

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const res = await login(`wrong-password-${attempt}`);
    assert.equal(res.status, 401);
  }

  app.advance(5);
  const blocked = await login('correct-owner-password');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '600');
  const blockedBody = await blocked.json();
  assert.match(blockedBody.error, /zbyt wiele|prób/i);

  app.advance(10);
  const recovered = await login('correct-owner-password');
  assert.equal(recovered.status, 200);
});

test('POST /api/staff/login ogranicza próby na konto (partnerId, username) niezależnie od IP przy trustProxy=true i nie zlicza udanych logowań', async (t) => {
  const app = await startTestApp(t, {
    allowBasicAuth: false,
    staffPassword: undefined,
    trustProxy: true,
    demoOwners: [
      { partnerId: 'partner-a', username: 'anna', password: 'anna-a-strong-password' },
      { partnerId: 'partner-a', username: 'marek', password: 'marek-a-strong-password' },
      { partnerId: 'partner-b', username: 'anna', password: 'anna-b-strong-password' },
    ],
  });

  const login = (partnerId, username, password, forwardedFor) => fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: loginHeaders(app.origin, forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}),
    body: JSON.stringify({ partnerId, username, password }),
  });

  // Udane logowania nie zużywają limitu błędnych prób
  for (let i = 0; i < 7; i += 1) {
    const ok = await login('partner-a', 'anna', 'anna-a-strong-password', '198.51.100.10, 10.0.0.1');
    assert.equal(ok.status, 200);
  }

  // 5 nieudanych prób na (partner-a, anna) z 5 różnych adresów IP
  for (let i = 1; i <= 5; i += 1) {
    const fail = await login('partner-a', 'anna', 'zle-haslo', `203.0.113.${i}, 10.0.0.${i}`);
    assert.equal(fail.status, 401);
  }

  // 6. próba na to samo konto z kolejnego IP -> 429 z Retry-After
  const accountBlocked = await login('partner-a', 'anna', 'anna-a-strong-password', '203.0.113.99');
  assert.equal(accountBlocked.status, 429);
  assert.ok(Number(accountBlocked.headers.get('retry-after')) >= 1);

  // Inne konto tego samego Partnera oraz konto o tej samej nazwie u innego Partnera z innego IP działają normalnie
  const samePartnerOtherUser = await login('partner-a', 'marek', 'marek-a-strong-password', '203.0.113.99');
  const otherPartnerSameUser = await login('partner-b', 'anna', 'anna-b-strong-password', '203.0.113.100');
  assert.equal(samePartnerOtherUser.status, 200);
  assert.equal(otherPartnerSameUser.status, 200);

  // Po 15 minutach konto (partner-a, anna) znów może się zalogować
  app.advance(15);
  const unblocked = await login('partner-a', 'anna', 'anna-a-strong-password', '203.0.113.99');
  assert.equal(unblocked.status, 200);
});

test('POST /api/checkouts i POST /api/widgets/:id/checkouts współdzielą limit 10 nowych blokad na IP, przepuszczają idempotentne requestId i nie zliczają błędów', async (t) => {
  const app = await startTestApp(t, { trustProxy: true });
  const { body: offer } = await app.request('/api/offer');
  const stockRes = await app.request(`/api/staff/shops/${offer.shop.id}/stock`, {
    method: 'POST',
    headers: { Authorization: staffAuthorization },
    body: { itemId: offer.category.id, quantity: 30 },
  });
  assert.equal(stockRes.status, 200);

  const widgetRes = await app.request('/api/staff/widgets', {
    method: 'POST',
    headers: { Authorization: staffAuthorization },
    body: { name: 'Widżet testowy', delivery: 'hosted', shopId: offer.shop.id },
  });
  assert.equal(widgetRes.status, 201);
  const widgetId = widgetRes.body.id;

  const baseSelection = app.selection(offer);
  const postHold = (path, payload, ip) => fetch(app.origin + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(ip && { 'X-Forwarded-For': ip }),
    },
    body: JSON.stringify(payload),
  });

  // Błędne żądanie (brak dostępności) nie zużywa limitu
  const failedHold = await postHold('/api/checkouts', {
    ...baseSelection,
    items: [{ itemId: offer.category.id, quantity: 999 }],
    requestId: randomUUID(),
  }, '198.51.100.50');
  assert.equal(failedHold.status, 409);

  // 5 blokad przez /api/checkouts oraz 5 blokad przez /api/widgets/:id/checkouts
  const requestIds = [];
  const checkoutIds = [];
  for (let i = 0; i < 10; i += 1) {
    const requestId = randomUUID();
    requestIds.push(requestId);
    const path = i < 5 ? '/api/checkouts' : `/api/widgets/${widgetId}/checkouts`;
    const res = await postHold(path, { ...baseSelection, requestId }, '198.51.100.50');
    assert.equal(res.status, 201);
    const body = await res.json();
    checkoutIds.push(body.id);

    // Idempotentne ponowienie nie zużywa limitu
    const retry = await postHold(path, { ...baseSelection, requestId }, '198.51.100.50');
    assert.equal(retry.status, 201);
    assert.equal((await retry.json()).id, body.id);
  }

  // 11. nowa blokada z tego samego IP jest blokowana na obu endpointach
  app.advance(5);
  const eleventhDirect = await postHold('/api/checkouts', { ...baseSelection, requestId: randomUUID() }, '198.51.100.50');
  assert.equal(eleventhDirect.status, 429);
  assert.equal(eleventhDirect.headers.get('retry-after'), '600');
  assert.match((await eleventhDirect.json()).error, /zbyt wiele|blokad/i);

  const eleventhWidget = await postHold(`/api/widgets/${widgetId}/checkouts`, { ...baseSelection, requestId: randomUUID() }, '198.51.100.50');
  assert.equal(eleventhWidget.status, 429);
  assert.equal(eleventhWidget.headers.get('retry-after'), '600');

  // Krytyczne: idempotentne ponowienie wcześniejszego requestId nadal działa mimo osiągniętego limitu 10/10
  const retryDirectAtLimit = await postHold('/api/checkouts', { ...baseSelection, requestId: requestIds[0] }, '198.51.100.50');
  assert.equal(retryDirectAtLimit.status, 201);
  assert.equal((await retryDirectAtLimit.json()).id, checkoutIds[0]);

  const retryWidgetAtLimit = await postHold(`/api/widgets/${widgetId}/checkouts`, { ...baseSelection, requestId: requestIds[5] }, '198.51.100.50');
  assert.equal(retryWidgetAtLimit.status, 201);
  assert.equal((await retryWidgetAtLimit.json()).id, checkoutIds[5]);

  // Inny adres IP może normalnie utworzyć nową blokadę
  const otherIp = await postHold('/api/checkouts', { ...baseSelection, requestId: randomUUID() }, '198.51.100.51');
  assert.equal(otherIp.status, 201);

  // Po upływie 15 minut pierwsze IP odzyskuje możliwość tworzenia nowych blokad
  app.advance(10);
  const afterWindow = await postHold('/api/checkouts', { ...baseSelection, requestId: randomUUID() }, '198.51.100.50');
  assert.equal(afterWindow.status, 201);
});

test('Gdy TRUST_PROXY nie ma wartości 1, X-Forwarded-For jest ignorowane dla logowania i tworzenia blokad', async (t) => {
  const previousTrustProxy = process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY;
  t.after(() => {
    if (previousTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previousTrustProxy;
  });

  const app = await startTestApp(t, {
    staffPassword: 'showcase-credentials',
    demoOwners: [
      { partnerId: 'firma-x', username: 'owner', password: 'owner-strong-password-1' },
    ],
  });

  for (let i = 1; i <= 5; i += 1) {
    const res = await fetch(app.origin + '/api/staff/login', {
      method: 'POST',
      headers: loginHeaders(app.origin, { 'X-Forwarded-For': `198.51.100.${i}` }),
      body: JSON.stringify({ partnerId: 'firma-x', username: `user-${i}`, password: 'wrong-password' }),
    });
    assert.equal(res.status, 401);
  }

  const sixthLogin = await fetch(app.origin + '/api/staff/login', {
    method: 'POST',
    headers: loginHeaders(app.origin, { 'X-Forwarded-For': '198.51.100.250' }),
    body: JSON.stringify({ partnerId: 'firma-x', username: 'owner', password: 'owner-strong-password-1' }),
  });
  assert.equal(sixthLogin.status, 429);
  assert.ok(Number(sixthLogin.headers.get('retry-after')) >= 1);

  const { body: offer } = await app.request('/api/offer');
  const stockRes = await app.request(`/api/staff/shops/${offer.shop.id}/stock`, {
    method: 'POST',
    headers: { Authorization: staffAuthorization },
    body: { itemId: offer.category.id, quantity: 20 },
  });
  assert.equal(stockRes.status, 200);
  const baseSelection = app.selection(offer);

  for (let i = 1; i <= 10; i += 1) {
    const res = await fetch(app.origin + '/api/checkouts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': `203.0.113.${i}`,
      },
      body: JSON.stringify({ ...baseSelection, requestId: randomUUID() }),
    });
    assert.equal(res.status, 201);
  }

  const eleventhHold = await fetch(app.origin + '/api/checkouts', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.250',
    },
    body: JSON.stringify({ ...baseSelection, requestId: randomUUID() }),
  });
  assert.equal(eleventhHold.status, 429);
  assert.ok(Number(eleventhHold.headers.get('retry-after')) >= 1);
});

test('createApp domyślnie czyta TRUST_PROXY=1 z env i okno przesuwne wygasza najstarsze próby po 15 minutach', async (t) => {
  const previousTrustProxy = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = '1';
  t.after(() => {
    if (previousTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previousTrustProxy;
  });

  let now = Date.parse('2027-01-15T13:00:00.000Z');
  const server = createApp({
    now: () => now,
    databasePath: ':memory:',
    demoOwners: [
      { partnerId: 'firma-env', username: 'owner', password: 'owner-env-password-12' },
    ],
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const login = (password, forwardedFor) => fetch(origin + '/api/staff/login', {
    method: 'POST',
    headers: loginHeaders(origin, { 'X-Forwarded-For': forwardedFor }),
    body: JSON.stringify({ partnerId: 'firma-env', username: 'owner', password }),
  });

  // 3 nieudane próby w t = 0
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await login('wrong', '192.0.2.1')).status, 401);
  }
  // 2 nieudane próby w t = 10 min
  now += 10 * 60_000;
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await login('wrong', '192.0.2.1')).status, 401);
  }
  // W t = 11 min najstarsza próba z t = 0 wygasa za 4 minuty (240 s)
  now += 1 * 60_000;
  const limited = await login('owner-env-password-12', '192.0.2.1');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '240');

  // W t = 15 min 3 próby z t = 0 wygasły, zostają 2 próby z t = 10 min
  now += 4 * 60_000;
  const allowed = await login('owner-env-password-12', '192.0.2.1');
  assert.equal(allowed.status, 200);
});
