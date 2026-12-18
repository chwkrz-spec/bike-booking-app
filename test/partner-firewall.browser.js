import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { createEmailSimulator } from '../src/email-delivery.js';
import { createApp } from '../src/server.js';

const demoOwners = [{ username: 'partner-owner', password: 'partner-password', partnerId: 'partner-one' }];
const partnerAuth = { Authorization: 'Basic ' + Buffer.from('partner-owner:partner-password').toString('base64') };
const post = (app, path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startBrowserPartnerApp(t, options = {}) {
  let now = Date.parse('2027-01-15T13:03:00.000Z');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = createApp({
    now: () => now,
    databasePath: ':memory:',
    staffPassword: 'showcase-credentials',
    allowBasicAuth: true,
    publicOrigin: origin,
    demoOwners,
    ...options,
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return {
    origin,
    flushEmail: () => server.flushEmail(),
    advance(minutes) { now += minutes * 60_000; },
    async request(path, { body, headers, ...init } = {}) {
      const response = await fetch(origin + path, {
        ...init,
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

async function createPartnerShop(app) {
  const shop = await post(app, '/api/staff/shops', { name: 'Punkt Realny' }, partnerAuth);
  assert.equal(shop.status, 201);
  assert.equal((await post(app, `/api/staff/shops/${shop.body.id}/stock`, {
    itemId: 'rower-turystyczny', quantity: 2,
  }, partnerAuth)).status, 200);
  return shop.body;
}

test('Widżet prawdziwego Partnera ukrywa kontrolki symulatora i realizuje wznowienie oraz anulowanie z e-maila', async (t) => {
  const delivery = createEmailSimulator();
  const settled = new Set();
  const app = await startBrowserPartnerApp(t, {
    emailDelivery: delivery,
    verifyPayment: (paymentId) => settled.has(paymentId),
  });
  const shop = await createPartnerShop(app);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  page.setDefaultTimeout(5000);

  await page.goto(`${app.origin}/?shopId=${shop.id}`);
  await page.getByRole('button', { name: 'Sprawdź dostępność' }).click();
  await page.getByLabel('Rower turystyczny', { exact: true }).fill('1');
  await page.getByRole('button', { name: 'Kontynuuj' }).click();

  await page.getByLabel('Adres e-mail').fill('widget-real@example.test');
  await page.getByLabel('Numer telefonu').fill('500 123 456');
  await page.getByLabel('Uczestnik 1', { exact: true }).fill('177');
  await page.locator('#accept-terms').check();
  await page.locator('#request-resume-link').check();
  assert.equal(await page.getByText('Symulator płatności otworzy się w osobnym oknie.').isVisible(), false);

  let popupOpened = false;
  page.on('popup', () => { popupOpened = true; });
  await page.evaluate(() => {
    window.__windowOpenCalls = 0;
    const originalOpen = window.open;
    window.open = (...args) => {
      window.__windowOpenCalls += 1;
      return originalOpen.apply(window, args);
    };
  });

  await page.getByRole('button', { name: 'Przejdź do płatności' }).click();
  await page.locator('#payment-pending').waitFor();
  assert.equal(popupOpened, false);
  assert.equal(await page.evaluate(() => window.__windowOpenCalls), 0);
  assert.equal(await page.locator('#reopen-payment').isVisible(), false);
  await page.getByText('Płatność oczekuje na potwierdzenie.').waitFor();

  // Po 15 minutach bez płatności pojawia się komunikat o wysyłce na e-mail bez linku podglądu
  app.advance(15);
  await page.reload();
  await page.locator('#resume-dispatched').waitFor();
  assert.equal(await page.locator('#resume-message-link').isVisible(), false);
  await page.getByText('został wysłany na Twój adres e-mail.').waitFor();
  await page.close();

  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  const resumeToken = delivery.accepted[0].text.match(/\/checkout-resume\/([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(resumeToken);

  const resumed = await browser.newPage({ locale: 'pl-PL' });
  resumed.setDefaultTimeout(5000);
  await resumed.goto(`${app.origin}/checkout-resume/${resumeToken}`);
  await resumed.getByRole('button', { name: 'Potwierdź aktualny wybór' }).click();
  await resumed.locator('#accept-terms').check();
  assert.equal(await resumed.getByText('Symulator płatności otworzy się w osobnym oknie.').isVisible(), false);

  let resumedPopupOpened = false;
  resumed.on('popup', () => { resumedPopupOpened = true; });
  await resumed.evaluate(() => {
    window.__windowOpenCalls = 0;
    const originalOpen = window.open;
    window.open = (...args) => {
      window.__windowOpenCalls += 1;
      return originalOpen.apply(window, args);
    };
  });

  const [paymentResponse] = await Promise.all([
    resumed.waitForResponse((res) => /\/api\/checkouts\/[^/]+\/payment$/.test(res.url()) && res.request().method() === 'POST'),
    resumed.getByRole('button', { name: 'Przejdź do płatności' }).click(),
  ]);
  assert.equal(resumedPopupOpened, false);
  assert.equal(await resumed.evaluate(() => window.__windowOpenCalls), 0);
  const paymentBody = await paymentResponse.json();
  assert.equal(paymentBody.paymentUrl, undefined);
  assert.ok(paymentBody.paymentId);
  assert.equal(await resumed.locator('#reopen-payment').isVisible(), false);

  settled.add(paymentBody.paymentId);
  await post(app, '/api/payment-notifications', { paymentId: paymentBody.paymentId });
  await resumed.locator('#confirmation').waitFor();
  assert.equal(await resumed.locator('#manage-booking').isVisible(), false);
  await resumed.getByText('Wysłano prywatny link z potwierdzeniem na adres').waitFor();
  await resumed.getByText('widget-real@example.test').waitFor();
  await resumed.close();

  await app.flushEmail();
  assert.equal(delivery.accepted.length, 2);
  const bookingToken = delivery.accepted[1].text.match(/\/booking\/([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(bookingToken);

  const bookingPage = await browser.newPage({ locale: 'pl-PL' });
  bookingPage.setDefaultTimeout(5000);
  await bookingPage.goto(`${app.origin}/booking/${bookingToken}`);
  await bookingPage.getByRole('button', { name: 'Anuluj całą rezerwację' }).click();
  await bookingPage.getByText('Rezerwacja anulowana', { exact: true }).waitFor();
});

test('Panel /staff i /staff-checkout dla prawdziwego Partnera działają bez symulatora przez token z e-maila', async (t) => {
  const delivery = createEmailSimulator();
  const settled = new Set();
  const app = await startBrowserPartnerApp(t, {
    emailDelivery: delivery,
    verifyPayment: (paymentId) => settled.has(paymentId),
  });
  await createPartnerShop(app);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const staff = await browser.newPage({ httpCredentials: { username: 'partner-owner', password: 'partner-password' } });
  staff.setDefaultTimeout(5000);

  await staff.goto(`${app.origin}/staff?view=operations`);
  const form = staff.getByRole('region', { name: 'Rezerwacja przygotowana przez obsługę' });
  await form.getByLabel('Termin odbioru').selectOption('2027-01-15T14:00:00.000Z');
  await form.getByLabel('Termin zwrotu').selectOption('2027-01-15T15:30:00.000Z');
  await form.getByLabel('Rower turystyczny').fill('1');
  await form.getByLabel('Adres e-mail klienta').fill('staff-real@example.test');
  await form.getByRole('button', { name: 'Wyślij link do płatności' }).click();

  await staff.getByText('Wysłano prywatny link na e-mail').waitFor();
  assert.equal(await form.locator('#staff-message-link').isVisible(), false);
  await staff.getByText('Wysłano link do płatności na e-mail.').waitFor();

  await app.flushEmail();
  assert.equal(delivery.accepted.length, 1);
  const staffToken = delivery.accepted[0].text.match(/\/staff-checkout\/([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(staffToken);

  const renter = await browser.newPage();
  renter.setDefaultTimeout(5000);
  await renter.goto(`${app.origin}/staff-checkout/${staffToken}`);
  await renter.getByText('Rower turystyczny × 1').waitFor();
  await renter.getByLabel('Wzrost 1. uczestnika').fill('180');
  await renter.getByLabel('Akceptuję warunki najmu').check();

  const [staffPayResponse] = await Promise.all([
    renter.waitForResponse((res) => res.url().endsWith(`/api/staff-checkout/${staffToken}/payment`) && res.request().method() === 'POST'),
    renter.getByRole('button', { name: 'Zapłać', exact: true }).click(),
  ]);
  const staffPayBody = await staffPayResponse.json();
  assert.equal(staffPayBody.paymentUrl, undefined);
  assert.ok(staffPayBody.paymentId);
  assert.equal(await renter.locator('#payment-link').isVisible(), false);
  await renter.getByText('Płatność została rozpoczęta i oczekuje na potwierdzenie.').waitFor();

  settled.add(staffPayBody.paymentId);
  await post(app, '/api/payment-notifications', { paymentId: staffPayBody.paymentId });
  await renter.reload();
  await renter.getByText('Rezerwacja potwierdzona.', { exact: false }).waitFor();
  await renter.getByText('staff-real@example.test', { exact: false }).waitFor();
  assert.equal(await renter.locator('#booking-link').isVisible(), false);
});
