import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';

test('Punkty porównują dzisiejsze dane i otwierają Plan dnia lub ustawienia wybranego punktu', async (t) => {
  const app = await startTestApp(t, { date: '2027-01-15T23:15:00.000Z' });
  const headers = { Authorization: staffAuthorization };
  const post = (path, body = {}, headers) => app.request(path, { method: 'POST', body, headers });
  const other = await post('/api/staff/shops', { name: 'Drugi punkt' }, headers);
  assert.equal(other.status, 201);
  const demo = '/api/staff/shops/warszawa-demo';
  const alternate = '/api/staff/shops/' + other.body.id;
  assert.equal((await post(demo + '/settings', {
    holidayHours: { '2027-01-16': [['10:30', '12:00'], ['13:00', '17:00']] },
  }, headers)).status, 200);
  assert.equal((await post(alternate + '/settings', { holidayHours: { '2027-01-16': [] } }, headers)).status, 200);
  assert.equal((await post(alternate + '/stock', { itemId: 'rower-turystyczny', quantity: 8 }, headers)).status, 200);
  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: '2027-01-16T14:00:00.000Z', returnAt: '2027-01-16T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'owner-shops@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  assert.equal((await post('/api/payment-notifications', { paymentId })).body.status, 'confirmed');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    locale: 'pl-PL', timezoneId: 'America/Los_Angeles', viewport: { width: 360, height: 800 },
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  await owner.getByRole('link', { name: 'Punkty', exact: true }).click();

  const first = owner.getByRole('region', { name: 'Warszawa – punkt pokazowy' });
  const second = owner.getByRole('region', { name: 'Drugi punkt' });
  await first.getByText('10:30–12:00, 13:00–17:00', { exact: true }).waitFor();
  await second.getByText('Zamknięte', { exact: true }).waitFor();
  const metric = (card, name, value) => card.getByRole('group', { name }).getByText(value, { exact: true }).waitFor();
  for (const [card, pickups, returns, bikes, paid] of [[first, '1', '1', '3', '20,00 zł'], [second, '0', '0', '8', '0,00 zł']]) {
    await metric(card, 'Otwarte odbiory', pickups);
    await metric(card, 'Otwarte przyjęcia', returns);
    await metric(card, 'Rowery w puli online', bikes);
    await metric(card, 'Przedpłaty z ostatnich 7 dni', paid);
  }
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await second.getByRole('link', { name: 'Godziny otwarcia' }).click();
  await owner.getByLabel('Poniedziałek', { exact: true }).waitFor();
  const shop = owner.getByLabel('Punkt', { exact: true });
  assert.equal(await shop.inputValue(), other.body.id);
  await owner.getByRole('link', { name: 'Wróć do punktów' }).click();
  await second.getByRole('link', { name: 'Otwórz dzień' }).click();
  await owner.locator('#day-date[datetime="2027-01-16"]').waitFor();
  assert.equal(await shop.inputValue(), other.body.id);
  await metric(owner, 'Rowery w puli online', '8');

  const operations = owner.getByRole('region', { name: 'Odbiory i przyjęcia' });
  const attention = owner.getByRole('region', { name: 'Wymaga uwagi' });
  assert.equal((await operations.boundingBox()).x, (await attention.boundingBox()).x);
  await owner.setViewportSize({ width: 1200, height: 800 });
  assert.ok((await operations.boundingBox()).x < (await attention.boundingBox()).x);
  assert.equal((await operations.boundingBox()).y, (await attention.boundingBox()).y);
  await owner.getByRole('region', { name: 'Ten punkt' }).getByRole('link', { name: 'Pula online', exact: true }).waitFor();
});
