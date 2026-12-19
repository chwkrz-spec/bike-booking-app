import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';

test('Właściciel zaczyna w Planie dnia, a pracownik w rezerwacjach punktu', async (t) => {
  const app = await startTestApp(t, {
    date: '2027-01-15T23:15:00.000Z',
    allowBasicAuth: false,
    demoOwners: [{ partnerId: 'owner-day-test', username: 'szef', password: 'owner-day-password' }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function login(page, username, password) {
    await page.goto(app.origin + '/staff');
    await page.getByLabel('Identyfikator wypożyczalni').fill('owner-day-test');
    await page.getByLabel('Login', { exact: true }).fill(username);
    await page.getByLabel('Hasło', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Zaloguj' }).click();
  }

  const owner = await browser.newPage({ viewport: { width: 360, height: 800 }, timezoneId: 'UTC' });
  owner.setDefaultTimeout(4000);
  await login(owner, 'szef', 'owner-day-password');
  await owner.getByRole('heading', { name: 'Plan dnia' }).waitFor();
  await owner.getByText('sobota, 16 stycznia 2027').waitFor();
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await owner.getByRole('link', { name: 'Wyniki Partnera' }).click();
  await owner.getByRole('heading', { name: 'Wyniki Partnera' }).waitFor();
  await owner.getByRole('link', { name: 'Rezerwacje punktu' }).click();
  await owner.getByLabel('Login pracownika').fill('mechanik');
  await owner.getByLabel('Hasło początkowe').fill('mechanik-initial-password');
  await owner.getByRole('button', { name: 'Dodaj pracownika' }).click();
  await owner.getByText('Dodano pracownika.').waitFor();

  const staff = await browser.newPage();
  staff.setDefaultTimeout(4000);
  await login(staff, 'mechanik', 'mechanik-initial-password');
  await staff.getByRole('heading', { name: 'Rezerwacje punktu' }).waitFor();
  assert.equal(new URL(staff.url()).pathname, '/staff');
  assert.equal((await staff.goto(app.origin + '/staff/owner-day')).status(), 403);
});

test('Właściciel widzi dzisiejsze operacje i kontakt oraz wraca do ostatniego punktu', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const alternate = await post('/api/staff/shops', { name: 'Drugi punkt' }, { Authorization: staffAuthorization });
  assert.equal(alternate.status, 201);

  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: '2027-01-15T14:00:00.000Z', returnAt: '2027-01-15T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }, { itemId: 'kask', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'renter@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  assert.equal((await post('/api/payment-notifications', { paymentId })).body.status, 'confirmed');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    viewport: { width: 360, height: 800 },
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const shop = owner.getByLabel('Punkt', { exact: true });
  await shop.selectOption('warszawa-demo');
  const pickups = owner.getByRole('group', { name: 'Planowane odbiory' });
  assert.equal(await pickups.innerText(), 'Planowane odbiory\n1');
  const schedule = owner.getByRole('region', { name: 'Odbiory i przyjęcia' });
  const pickup = schedule.getByRole('listitem').filter({ hasText: '15:00' });
  await pickup.getByText('renter@example.test').waitFor();
  await pickup.getByText('Rower turystyczny × 1').waitFor();
  await pickup.getByText('Kask × 1').waitFor();
  await pickup.getByText('Planowany odbiór').waitFor();
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await pickup.getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog');
  await details.getByText('renter@example.test').waitFor();
  await details.getByText('+48 500 123 456').waitFor();
  await details.getByRole('button', { name: 'Zamknij' }).click();

  await shop.selectOption(alternate.body.id);
  await schedule.getByText('Brak odbiorów i przyjęć.').waitFor();
  await shop.selectOption('warszawa-demo');
  await pickup.waitFor();
  await owner.reload();
  await pickup.waitFor();
  assert.equal(await shop.inputValue(), 'warszawa-demo');
});

test('Właściciel wybiera pusty dzień w kalendarzu i wraca do dziś po zmianie na pusty punkt', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-30T13:03:00.000Z' });
  const headers = { Authorization: staffAuthorization };
  const post = (path, body = {}, authenticated = false) => app.request(path, {
    method: 'POST', body, ...(authenticated && { headers }),
  });
  const emptyShop = await post('/api/staff/shops', { name: 'Pusty punkt' }, true);
  assert.equal(emptyShop.status, 201);
  const weeklyHours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .map((day) => [day, [['00:00', '24:00']]]));
  assert.equal((await post('/api/staff/shops/warszawa-demo/settings', {
    weeklyHours, bookingHorizonMinutes: 10_080,
  }, true)).status, 200);

  for (const date of ['2027-01-31', '2027-02-02']) {
    const hold = await post('/api/checkouts', {
      shopId: 'warszawa-demo', slotId: date + 'T14:00:00.000Z', returnAt: date + 'T15:00:00.000Z',
      items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
    });
    assert.equal(hold.status, 201);
    const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
      email: 'calendar@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
    });
    assert.equal(payment.status, 200);
    const paymentId = payment.body.paymentUrl.split('/').at(-1);
    await post('/api/simulator/payments/' + paymentId + '/pay');
    assert.equal((await post('/api/payment-notifications', { paymentId })).body.status, 'confirmed');
  }

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    viewport: { width: 360, height: 800 }, timezoneId: 'America/Los_Angeles',
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const shop = owner.getByLabel('Punkt', { exact: true });
  await shop.selectOption('warszawa-demo');
  await owner.getByRole('button', { name: 'Kalendarz' }).click();
  const calendar = owner.getByRole('dialog', { name: 'Kalendarz' });
  await calendar.getByRole('button', { name: 'Następny miesiąc' }).click();
  assert.ok(await calendar.getByRole('button', { name: 'środa, 3 lutego 2027' }).isDisabled());
  await calendar.getByRole('button', { name: 'poniedziałek, 1 lutego 2027' }).click();
  await owner.locator('time[datetime="2027-02-01"]').waitFor();
  await owner.getByText('Brak odbiorów i przyjęć.').waitFor();
  await owner.getByRole('button', { name: 'Poprzedni dzień' }).click();
  await owner.locator('time[datetime="2027-01-31"]').waitFor();
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  await owner.locator('time[datetime="2027-02-01"]').waitFor();
  await owner.getByRole('button', { name: 'Dzisiaj', exact: true }).click();
  await owner.locator('time[datetime="2027-01-30"]').waitFor();
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  await owner.locator('time[datetime="2027-01-31"]').waitFor();
  await shop.selectOption(emptyShop.body.id);
  await owner.locator('time[datetime="2027-01-30"]').waitFor();
  assert.ok(await owner.getByRole('button', { name: 'Następny dzień' }).isDisabled());
  await owner.getByRole('button', { name: 'Kalendarz' }).click();
  assert.ok(await calendar.getByRole('button', { name: 'sobota, 30 stycznia 2027' }).isEnabled());
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('Wczorajsze spóźnione przyjęcie wymaga uwagi do czasu zapisania przyjęcia', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const headers = { Authorization: staffAuthorization };
  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: '2027-01-15T14:00:00.000Z', returnAt: '2027-01-15T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'overdue@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  const booking = await post('/api/payment-notifications', { paymentId });
  assert.equal(booking.body.status, 'confirmed');
  const bookingPath = '/api/staff/shops/warszawa-demo/bookings/' + booking.body.bookingId;
  app.advance(57);
  assert.equal((await post(bookingPath + '/pickup', {
    items: [{ itemId: 'rower-turystyczny', units: ['TOUR-1'] }],
  }, headers)).status, 200);
  app.advance(24 * 60);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    viewport: { width: 360, height: 800 },
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const attention = owner.getByRole('region', { name: 'Wymaga uwagi' });
  await attention.getByText('Spóźnione przyjęcie').waitFor();
  const lateReturns = owner.getByRole('group', { name: 'Spóźnione przyjęcia' });
  assert.equal(await lateReturns.innerText(), 'Spóźnione przyjęcia\n0');

  await owner.getByRole('button', { name: 'Poprzedni dzień' }).click();
  await owner.locator('time[datetime="2027-01-15"]').waitFor();
  await attention.getByText('Spóźnione przyjęcie').waitFor();
  assert.equal(await lateReturns.innerText(), 'Spóźnione przyjęcia\n1');
  await attention.getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog', { name: 'Przyjęcie · 16:00' });
  await details.getByText('Spóźnione przyjęcie').waitFor();
  await details.getByText('overdue@example.test').waitFor();
  await details.locator('time[datetime="2027-01-15T15:00:00.000Z"]').waitFor();
  await details.getByRole('button', { name: 'Zamknij' }).click();

  assert.equal((await post(bookingPath + '/return', {}, headers)).status, 200);
  await owner.getByRole('button', { name: 'Dzisiaj', exact: true }).click();
  await attention.getByText('Brak pilnych spraw.').waitFor();
  await owner.getByRole('button', { name: 'Poprzedni dzień' }).click();
  await owner.getByRole('region', { name: 'Odbiory i przyjęcia' }).getByText('Przyjęcie potwierdzone').waitFor();
});

async function confirmCalendarBooking(post, date, email = 'seed@example.test') {
  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: date + 'T14:00:00.000Z', returnAt: date + 'T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email, phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  const booking = await post('/api/payment-notifications', { paymentId });
  assert.equal(booking.body.status, 'confirmed');
  return booking.body.bookingId;
}

test('Właściciel wysyła link z przyszłej daty i widzi odbiór oraz przyjęcie po płatności', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, authenticated = false) => app.request(path, {
    method: 'POST', body, ...(authenticated && { headers: { Authorization: staffAuthorization } }),
  });
  const alternate = await post('/api/staff/shops', { name: 'Drugi punkt' }, true);
  assert.equal(alternate.status, 201);
  await confirmCalendarBooking(post, '2027-01-16');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
    timezoneId: 'America/Los_Angeles',
  });
  owner.setDefaultTimeout(5000);
  await owner.goto(app.origin + '/staff');
  await owner.getByLabel('Punkt', { exact: true }).selectOption(alternate.body.id);
  await owner.getByText('Brak odbiorów i przyjęć.').waitFor();
  await owner.getByLabel('Punkt', { exact: true }).selectOption('warszawa-demo');
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  await owner.getByRole('link', { name: 'Nowa rezerwacja', exact: true }).click();

  const form = owner.getByRole('region', { name: 'Rezerwacja przygotowana przez obsługę' });
  const date = form.getByLabel('Data odbioru');
  const pickup = form.getByLabel('Termin odbioru');
  await form.waitFor();
  await pickup.locator('option').first().waitFor({ state: 'attached' });
  assert.equal(await owner.getByLabel('Punkt', { exact: true }).inputValue(), 'warszawa-demo');
  assert.equal(await date.inputValue(), '2027-01-16');
  assert.ok((await pickup.locator('option').evaluateAll((options) => options.map(({ value }) => value)))
    .every((value) => value.startsWith('2027-01-16T')));
  await date.fill('2027-01-15');
  await pickup.selectOption('2027-01-15T14:00:00.000Z');
  await date.fill('2027-01-16');
  await pickup.selectOption('2027-01-16T12:00:00.000Z');
  await form.getByLabel('Termin zwrotu').selectOption('2027-01-16T13:00:00.000Z');
  await form.getByLabel('Rower turystyczny').fill('1');
  await form.getByLabel('Adres e-mail klienta').fill('owner-day@example.test');
  await form.getByRole('button', { name: 'Wyślij link do płatności' }).click();
  const link = form.getByRole('link', { name: 'Otwórz prywatny link' });
  await link.waitFor();
  await form.getByLabel('Link do poprawienia').locator('option', { hasText: 'owner-day@example.test' }).waitFor({ state: 'attached' });
  const checkoutUrl = await link.getAttribute('href');

  await owner.getByRole('link', { name: 'Plan dnia', exact: true }).click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  const schedule = owner.getByRole('region', { name: 'Odbiory i przyjęcia' });
  await schedule.getByText('seed@example.test').first().waitFor();
  assert.equal(await schedule.getByText('owner-day@example.test').count(), 0);

  const renter = await browser.newPage();
  renter.setDefaultTimeout(5000);
  await renter.goto(app.origin + checkoutUrl);
  await renter.getByLabel('Wzrost 1. uczestnika').fill('178');
  await renter.getByLabel('Akceptuję warunki najmu').check();
  await renter.getByRole('button', { name: 'Zapłać', exact: true }).click();
  await renter.getByRole('button', { name: 'Zasymuluj płatność' }).click();
  await renter.getByRole('link', { name: 'Wróć do rezerwacji' }).click();
  await renter.getByText('Rezerwacja potwierdzona.').waitFor();

  await owner.reload();
  const operations = schedule.getByRole('listitem').filter({ hasText: 'owner-day@example.test' });
  await operations.getByText('Planowany odbiór').waitFor();
  await operations.getByText('Planowane przyjęcie').waitFor();
});

test('Historyczny Plan dnia proponuje najbliższy termin, a zamknięty dzień pozwala zmienić datę', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, authenticated = false) => app.request(path, {
    method: 'POST', body, ...(authenticated && { headers: { Authorization: staffAuthorization } }),
  });
  const settings = '/api/staff/shops/warszawa-demo/settings';
  assert.equal((await post(settings, { bookingHorizonMinutes: 10_080 }, true)).status, 200);
  await confirmCalendarBooking(post, '2027-01-16');
  await confirmCalendarBooking(post, '2027-01-18');
  assert.equal((await post(settings, { holidayHours: { '2027-01-17': [], '2027-01-18': [] } }, true)).status, 200);
  app.advance(2 * 24 * 60);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(5000);
  await owner.goto(app.origin + '/staff');
  await owner.getByRole('button', { name: 'Poprzedni dzień' }).click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  await owner.getByRole('link', { name: 'Nowa rezerwacja', exact: true }).click();

  const form = owner.getByRole('region', { name: 'Rezerwacja przygotowana przez obsługę' });
  const date = form.getByLabel('Data odbioru');
  const pickup = form.getByLabel('Termin odbioru');
  await pickup.locator('option').first().waitFor({ state: 'attached' });
  assert.equal(await date.inputValue(), '2027-01-19');

  await owner.getByRole('link', { name: 'Plan dnia', exact: true }).click();
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  await owner.locator('#day-date[datetime="2027-01-18"]').waitFor();
  await owner.getByRole('link', { name: 'Nowa rezerwacja', exact: true }).click();
  await form.getByText('Brak dostępnych terminów w tym dniu. Wybierz inną datę.').waitFor();
  assert.equal(await date.inputValue(), '2027-01-18');
  await date.fill('2027-01-19');
  await pickup.selectOption('2027-01-19T10:00:00.000Z');
  await form.getByLabel('Termin zwrotu').selectOption('2027-01-19T11:00:00.000Z');
});

test('Właściciel potwierdza odbiór w Planie dnia i zachowuje wybrany dzień i punkt', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, authenticated = false) => app.request(path, {
    method: 'POST', body, ...(authenticated && { headers: { Authorization: staffAuthorization } }),
  });
  await confirmCalendarBooking(post, '2027-01-16');
  app.advance(24 * 60 + 58);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    viewport: { width: 360, height: 800 },
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const pickup = owner.getByRole('region', { name: 'Odbiory i przyjęcia' })
    .getByRole('listitem').filter({ hasText: 'Spóźniony odbiór' });
  const count = owner.getByRole('group', { name: 'Spóźnione odbiory' });
  await pickup.waitFor();
  assert.equal(await count.innerText(), 'Spóźnione odbiory\n1');
  await pickup.getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog', { name: 'Odbiór · 15:00' });
  await details.getByText('Przydziel rowery').click();
  await details.getByLabel('Rower turystyczny 1').fill('TOUR-12');
  await details.getByRole('button', { name: 'Zapisz przydział' }).click();
  await details.getByText('Odbiór potwierdzony', { exact: true }).waitFor();
  await details.getByText('Wydane rowery: TOUR-12').waitFor();
  assert.equal(await count.innerText(), 'Spóźnione odbiory\n0');
  assert.equal(await owner.locator('#day-date').getAttribute('datetime'), '2027-01-16');
  assert.equal(await owner.getByLabel('Punkt', { exact: true }).inputValue(), 'warszawa-demo');
  await owner.reload();
  await owner.getByRole('region', { name: 'Odbiory i przyjęcia' }).getByText('Odbiór potwierdzony').waitFor();
});

test('Próba zapisania odbioru po wydaniu przez inną osobę pokazuje zapisany wynik', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const bookingId = await confirmCalendarBooking(post, '2027-01-15');
  app.advance(58);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const count = owner.getByRole('group', { name: 'Spóźnione odbiory' });
  await owner.getByRole('region', { name: 'Wymaga uwagi' }).getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog', { name: 'Odbiór · 15:00' });
  await details.getByText('Przydziel rowery').click();
  await details.getByLabel('Rower turystyczny 1').fill('TOUR-12');

  const pickupPath = '/api/staff/shops/warszawa-demo/bookings/' + bookingId + '/pickup';
  assert.equal((await post(pickupPath, {
    items: [{ itemId: 'rower-turystyczny', units: ['TOUR-42'] }],
  }, { Authorization: staffAuthorization })).status, 200);
  await details.getByRole('button', { name: 'Zapisz przydział' }).click();
  await details.getByText('Odbiór potwierdzony', { exact: true }).waitFor();
  await details.getByText('Wydane rowery: TOUR-42').waitFor();
  assert.equal(await count.innerText(), 'Spóźnione odbiory\n0');
  assert.equal(await details.getByLabel('Rower turystyczny 1').count(), 0);
});

test('Otwarty Plan dnia aktualizuje spóźnienia i zapis obsługi, zachowując rozpoczęty przydział', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}) => app.request(path, { method: 'POST', body });
  assert.equal((await app.request('/api/staff/shops/warszawa-demo/stock', {
    method: 'POST', headers: { Authorization: staffAuthorization },
    body: { itemId: 'rower-turystyczny', quantity: 2 },
  })).status, 200);
  const draftBooking = await confirmCalendarBooking(post, '2027-01-15', 'draft@example.test');
  const otherBooking = await confirmCalendarBooking(post, '2027-01-15', 'staff@example.test');
  app.advance(57);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const httpCredentials = { username: 'obsluga', password: 'showcase-credentials' };
  const staff = await browser.newPage({ httpCredentials });
  const owner = await browser.newPage({ httpCredentials });
  staff.setDefaultTimeout(4000);
  owner.setDefaultTimeout(4000);
  await owner.clock.install();
  await staff.goto(app.origin + '/staff?view=operations');
  await owner.goto(app.origin + '/staff/owner-day?date=2027-01-15');

  const schedule = owner.getByRole('region', { name: 'Odbiory i przyjęcia' });
  const draft = schedule.getByRole('listitem').filter({ hasText: 'draft@example.test' });
  const other = schedule.getByRole('listitem').filter({ hasText: 'staff@example.test' });
  await draft.filter({ hasText: 'Planowany odbiór' }).getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog', { name: 'Odbiór · 15:00' });
  await details.getByText('Przydziel rowery').click();
  const field = details.getByLabel('Rower turystyczny 1');
  await field.fill('TOUR-12');

  app.advance(1);
  await owner.clock.fastForward(60_000);
  await details.getByText('Spóźniony odbiór', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), 'TOUR-12');
  await other.getByText('Spóźniony odbiór').waitFor({ state: 'attached' });

  const row = staff.getByRole('row').filter({ hasText: otherBooking });
  await row.getByText('Przydziel rowery').click();
  await row.getByLabel('Rower turystyczny 1').fill('TOUR-34');
  await row.getByRole('button', { name: 'Zapisz przydział' }).click();
  await row.getByText('Wydane rowery: TOUR-34').waitFor();
  await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await other.getByText('Odbiór potwierdzony').waitFor({ state: 'attached' });
  assert.equal(await field.inputValue(), 'TOUR-12');
  assert.equal(await owner.locator('#day-date').getAttribute('datetime'), '2027-01-15');
  assert.equal(await owner.getByLabel('Punkt', { exact: true }).inputValue(), 'warszawa-demo');

  const savePath = '/api/staff/shops/warszawa-demo/bookings/' + draftBooking + '/pickup';
  const releaseSave = Promise.withResolvers();
  await owner.route((url) => url.pathname === savePath, async (route) => {
    await releaseSave.promise;
    await route.continue();
  }, { times: 1 });
  try {
    const saving = owner.waitForRequest((request) => new URL(request.url()).pathname === savePath);
    await details.getByRole('button', { name: 'Zapisz przydział' }).click();
    await saving;
    await owner.clock.fastForward(60_000);
    await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  } finally {
    releaseSave.resolve();
  }
  await details.getByText('Wydane rowery: TOUR-12').waitFor();
  await draft.getByText('Odbiór potwierdzony').waitFor({ state: 'attached' });
});

test('Opóźnione odświeżenie nie cofa wybranego dnia, a Dzisiaj przechodzi przez północ w Warszawie', async (t) => {
  const app = await startTestApp(t);
  const post = (path, body = {}) => app.request(path, { method: 'POST', body });
  await confirmCalendarBooking(post, '2027-01-15');
  await confirmCalendarBooking(post, '2027-01-16');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
    timezoneId: 'America/Los_Angeles',
  });
  owner.setDefaultTimeout(4000);
  await owner.clock.install();
  await owner.goto(app.origin + '/staff');
  const day = (date) => owner.locator('#day-date[datetime="' + date + '"]');
  await day('2027-01-15').waitFor();

  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const isDay = (url) => new URL(url).pathname === '/api/staff/owner-day';
  await owner.route((url) => isDay(url), async (route) => {
    try {
      const response = await route.fetch();
      captured.resolve();
      await release.promise;
      await route.fulfill({ response });
    } catch (error) {
      captured.reject(error);
      throw error;
    } finally {
      delivered.resolve();
    }
  }, { times: 1 });
  try {
    const periodic = owner.waitForRequest((request) => isDay(request.url()));
    await owner.clock.fastForward(60_000);
    await periodic;
    await captured.promise;
    await owner.getByRole('button', { name: 'Następny dzień' }).click();
    await day('2027-01-16').waitFor();
  } finally {
    release.resolve();
  }
  await delivered.promise;
  await owner.evaluate(() => new Promise(requestAnimationFrame));
  assert.ok(await day('2027-01-16').isVisible());

  await owner.getByRole('button', { name: 'Kalendarz' }).click();
  const calendar = owner.getByRole('dialog', { name: 'Kalendarz' });
  app.advance(24 * 60 + 10 * 60);
  await owner.clock.fastForward(60_000);
  await calendar.locator('[aria-current=date]').getByText('17', { exact: true }).waitFor();
  assert.equal(await calendar.locator('[aria-pressed=true]').textContent(), '16');
  await owner.keyboard.press('Escape');
  await owner.getByRole('button', { name: 'Dzisiaj', exact: true }).click();
  await day('2027-01-17').waitFor();
  app.advance(24 * 60);
  await owner.clock.fastForward(60_000);
  await day('2027-01-18').waitFor();
});

test('Otwarty odbiór pokazuje nowy termin po przeniesieniu na inną datę', async (t) => {
  const app = await startTestApp(t);
  const headers = { Authorization: staffAuthorization };
  const post = (path, body = {}, authenticated = false) => app.request(path, {
    method: 'POST', body, ...(authenticated && { headers }),
  });
  const shop = '/api/staff/shops/warszawa-demo';
  const weeklyHours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .map((day) => [day, [['00:00', '24:00']]]));
  assert.equal((await post(shop + '/settings', { weeklyHours, bookingHorizonMinutes: 10_080 }, true)).status, 200);
  const id = await confirmCalendarBooking(post, '2027-01-16');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.clock.install();
  await owner.goto(app.origin + '/staff');
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  await owner.getByRole('listitem').filter({ hasText: 'Planowany odbiór' })
    .getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog');
  await details.getByRole('heading', { name: 'Odbiór · 15:00' }).waitFor();

  const operation = shop + '/bookings/' + id + '/change';
  const proposed = {
    pickupAt: '2027-01-17T16:00:00.000Z', returnAt: '2027-01-17T17:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  };
  const preview = await post(operation + '/preview', proposed, true);
  assert.equal(preview.status, 200);
  const { revision, quoteVersion } = preview.body;
  assert.equal((await post(operation, { ...proposed, revision, quoteVersion, renterAgreed: true }, true)).status, 200);
  await owner.clock.fastForward(60_000);

  await details.getByRole('heading', { name: 'Odbiór · 17:00' }).waitFor();
  await details.locator('#day-details-changes time[datetime="2027-01-16T14:00:00.000Z"]').waitFor();
  await details.locator('#day-details-changes time[datetime="2027-01-17T16:00:00.000Z"]').waitFor();
  assert.equal(await owner.locator('#day-date').getAttribute('datetime'), '2027-01-16');
  await details.getByRole('button', { name: 'Zamknij' }).click();
  await owner.getByText('Brak odbiorów i przyjęć.').waitFor();
});
