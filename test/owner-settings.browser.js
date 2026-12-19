import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { staffAuthorization, startTestApp } from './support.js';

test('Właściciel zmienia godziny wybranego punktu i wraca do tej samej daty Planu dnia', async (t) => {
  const app = await startTestApp(t);
  const headers = { Authorization: staffAuthorization };
  const alternate = await app.request('/api/staff/shops', { method: 'POST', body: { name: 'Drugi punkt' }, headers });
  assert.equal(alternate.status, 201);
  const getSettings = (id) => app.request('/api/staff/shops/' + id + '/settings', { headers });
  const otherShopBefore = await getSettings(alternate.body.id);
  const post = (path, body = {}) => app.request(path, { method: 'POST', body });
  const hold = await post('/api/checkouts', {
    shopId: 'warszawa-demo', slotId: '2027-01-16T14:00:00.000Z', returnAt: '2027-01-16T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'owner-settings@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  assert.equal((await post('/api/payment-notifications', { paymentId })).body.status, 'confirmed');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  const owner = await context.newPage();
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const shop = owner.getByLabel('Punkt', { exact: true });
  await shop.selectOption(alternate.body.id);
  await owner.getByText('Brak odbiorów i przyjęć.').waitFor();
  await shop.selectOption('warszawa-demo');
  await owner.getByRole('button', { name: 'Następny dzień' }).click();
  const selectedDate = '2027-01-16';
  await owner.locator('#day-date[datetime="' + selectedDate + '"]').waitFor();

  await owner.getByRole('link', { name: 'Godziny otwarcia', exact: true }).click();
  const monday = owner.getByLabel('Poniedziałek', { exact: true });
  await monday.waitFor();
  assert.equal(await owner.evaluate(() => document.activeElement.id), 'opening-hours-settings');
  assert.equal(await shop.inputValue(), 'warszawa-demo');
  await monday.fill('10:30–16:30');
  await owner.getByRole('button', { name: 'Zapisz ustawienia punktu' }).click();
  await owner.getByText('Zapisano ustawienia punktu.').waitFor();
  assert.deepEqual((await getSettings('warszawa-demo')).body.weeklyHours.mon, [['10:30', '16:30']]);
  assert.deepEqual((await getSettings(alternate.body.id)).body, otherShopBefore.body);

  const otherTab = await context.newPage();
  await otherTab.goto(app.origin + '/staff');
  await otherTab.getByLabel('Punkt', { exact: true }).selectOption(alternate.body.id);
  await otherTab.getByText('Brak odbiorów i przyjęć.').waitFor();
  await otherTab.close();

  await owner.getByRole('link', { name: 'Wróć do Planu dnia' }).click();
  await owner.locator('#day-date[datetime="' + selectedDate + '"]').waitFor();
  assert.equal(await shop.inputValue(), 'warszawa-demo');
});

test('Wyszukiwarka działań otwiera ustawienia godzin wybranego punktu', async (t) => {
  const app = await startTestApp(t);
  const alternate = await app.request('/api/staff/shops', {
    method: 'POST', body: { name: 'Warsztat nad Wisłą' }, headers: { Authorization: staffAuthorization },
  });
  assert.equal(alternate.status, 201);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  owner.setDefaultTimeout(4000);
  await owner.goto(app.origin + '/staff');
  const shop = owner.getByLabel('Punkt', { exact: true });
  await shop.selectOption(alternate.body.id);
  await owner.getByRole('link', { name: 'Godziny otwarcia', exact: true }).waitFor();

  const search = owner.getByRole('button', { name: 'Szukaj', exact: true });
  const dialog = owner.getByRole('dialog', { name: 'Znajdź zadanie' });
  await search.click();
  await dialog.getByRole('searchbox').fill('platnosci');
  await dialog.getByRole('link', { name: 'Płatności', exact: true }).waitFor();
  await owner.keyboard.press('Escape');
  await owner.waitForFunction(() => document.activeElement?.textContent === 'Szukaj');
  await owner.keyboard.press('Control+k');
  await dialog.getByRole('searchbox').fill('godziny');
  await dialog.getByRole('link', { name: 'Godziny otwarcia' }).click();

  await owner.getByLabel('Poniedziałek', { exact: true }).waitFor();
  assert.equal(await shop.inputValue(), alternate.body.id);
  await owner.getByRole('link', { name: 'Wróć do Planu dnia' }).click();
  await owner.locator('#day-date[datetime="2027-01-15"]').waitFor();
  assert.equal(await shop.inputValue(), alternate.body.id);

  await search.click();
  await dialog.getByRole('searchbox').fill('platnosci');
  await dialog.getByRole('link', { name: 'Płatności', exact: true }).click();
  await owner.getByRole('heading', { name: 'Płatności online' }).waitFor();
  assert.equal(await shop.inputValue(), alternate.body.id);
});
