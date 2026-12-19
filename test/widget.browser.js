import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

test('Gość przechodzi 4 kroki akordeonu, widzi skrócone i pełne warunki oraz kończy płatność', async (t) => {
  const app = await startTestApp(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.goto(app.origin);
  await page.getByRole('heading', { name: 'Zarezerwuj rower' }).waitFor();

  // Jednowierszowy pasek sprzedawcy nad kartą (tylko nazwa i NIP)
  const sellerBar = page.locator('#seller');
  await sellerBar.waitFor();
  assert.match(await sellerBar.textContent(), /Rowerowy Punkt Testowy sp\. z o\.o\./);
  assert.match(await sellerBar.textContent(), /NIP 0000000000/);
  assert.doesNotMatch(await sellerBar.textContent(), /Przykładowa/);

  // Krok 1: odbiór i zwrot obok siebie w poziomie dokładnie przy 496 px (31rem) oraz przewijana lista godzin co 30 minut
  await page.setViewportSize({ width: 496, height: 800 });
  const [pickupBox, returnBox] = await Promise.all([
    page.locator('#pickup-date-btn').boundingBox(),
    page.locator('#return-date-btn').boundingBox(),
  ]);
  assert.equal(Math.abs(pickupBox.y - returnBox.y) < 8, true);
  assert.equal(pickupBox.x < returnBox.x, true);

  await page.locator('#pickup-time-btn').click();
  const timePopover = page.locator('#pickup-time-popover');
  await timePopover.waitFor({ state: 'visible' });
  assert.equal(await timePopover.locator('[role="option"][aria-selected="true"]').count(), 1);
  await timePopover.locator('[role="option"][aria-selected="true"]').click();

  // Krok 1: sprawdzenie dostępności dla domyślnego terminu
  await page.getByRole('button', { name: 'Sprawdź dostępność' }).click();

  // Krok 2: zakładki grup sprzętu, brak "Dostępne:", wąskie pole 0–99 startujące od 0
  await page.getByRole('tab', { name: 'Rowery' }).waitFor();
  await page.getByRole('tab', { name: 'Akcesoria' }).waitFor();
  assert.equal(await page.getByText(/Dostępne:/).count(), 0);
  const touring = page.getByLabel('Rower turystyczny', { exact: true });
  assert.equal(await touring.inputValue(), '0');
  assert.equal(await touring.getAttribute('max'), '99');
  await touring.fill('1');
  assert.match(await page.getByTestId('total').textContent(), /20,00\sPLN/);
  await page.getByRole('button', { name: 'Kontynuuj' }).click();

  // Krok 3: 15-minutowy Checkout Hold, dwuczęściowy telefon bez wiodącego zera, warunki skrócone + modal
  const deadline = page.locator('time#hold-deadline');
  await deadline.waitFor();
  assert.equal(await deadline.getAttribute('datetime'), '2027-01-15T13:18:00.000Z');
  await page.reload();
  await deadline.waitFor();
  assert.equal(await deadline.getAttribute('datetime'), '2027-01-15T13:18:00.000Z');

  await page.getByLabel('Adres e-mail').fill('pilot@example.test');
  const phonePrefix = page.getByLabel('Numer kierunkowy kraju');
  assert.equal(await phonePrefix.inputValue(), '+48');
  const prefixBox = await page.locator('.phone-prefix-wrap').boundingBox();
  assert.equal(prefixBox.width < 90, true);
  assert.match(await phonePrefix.locator('option[value="+48"]').textContent(), /\+48\s+Polska/);
  await page.getByLabel('Numer telefonu').fill('0500 123 456');
  assert.equal(await page.getByLabel('Numer telefonu').inputValue(), '500 123 456');

  assert.equal(await page.locator('#prototype-switcher').count(), 0);
  assert.match(await page.locator('#step-2-summary-text').textContent(), /Rower turystyczny × 1 · 20,00\sPLN/);
  const heightsGroup = page.getByRole('group', { name: 'Wzrost uczestników' });
  await heightsGroup.waitFor();
  assert.match(await heightsGroup.locator('.bike-category-header').textContent(), /Rower turystyczny.*1 szt\./);
  await heightsGroup.getByLabel('Uczestnik 1', { exact: true }).fill('176');

  await page.getByText('Skrócone warunki najmu i dane sprzedawcy').click();
  await page.locator('#terms-summary-details').getByText(/ul\. Przykładowa 1, 00-001 Warszawa/).waitFor();

  await page.getByRole('link', { name: 'szczegółowe warunki najmu i politykę anulowania' }).click();
  const dialog = page.locator('#full-terms-dialog');
  assert.equal(await dialog.evaluate((el) => el.open), true);
  assert.equal(await page.locator('#accept-terms').isChecked(), false);
  await page.getByRole('button', { name: 'Zamknij' }).click();
  assert.equal(await dialog.evaluate((el) => el.open), false);

  await page.getByText('Symulator płatności otworzy się w osobnym oknie.').waitFor();
  await page.locator('#accept-terms').check();
  app.advance(8);
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: 'Przejdź do płatności' }).click(),
  ]);
  await popup.getByRole('heading', { name: 'Symulator płatności' }).waitFor();
  const paymentDeadline = popup.locator('time#payment-deadline');
  await paymentDeadline.waitFor();
  assert.equal(await paymentDeadline.getAttribute('datetime'), '2027-01-15T13:26:00.000Z');
  await popup.reload();
  await paymentDeadline.waitFor();
  assert.equal(await paymentDeadline.getAttribute('datetime'), '2027-01-15T13:26:00.000Z');
  await popup.getByRole('button', { name: 'Zasymuluj płatność' }).click();
  await popup.getByText('Płatność zweryfikowana', { exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Rezerwacja potwierdzona' }).waitFor();
  await page.getByText('pilot@example.test', { exact: true }).waitFor();

  const staff = await browser.newPage({
    httpCredentials: { username: 'obsluga', password: 'showcase-credentials' },
  });
  await staff.goto(app.origin + '/staff?view=operations');
  const row = staff.getByRole('row').filter({ hasText: 'pilot@example.test' });
  await row.waitFor();
  assert.match(await row.textContent(), /\+48 500 123 456/);
  assert.match(await row.textContent(), /176 cm/);
  assert.match(await row.textContent(), /Potwierdzona/);
});

test('Odświeżenie po przerwanym połączeniu odzyskuje ten sam termin rozpoczętej blokady', async (t) => {
  const app = await startTestApp(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.goto(app.origin);
  await page.getByRole('button', { name: 'Sprawdź dostępność' }).click();
  await page.getByLabel('Rower turystyczny', { exact: true }).fill('1');

  let firstDeadline;
  await page.route('**/api/checkouts', async (route) => {
    const response = await route.fetch();
    firstDeadline = (await response.json()).expiresAt;
    await route.abort('failed');
  }, { times: 1 });
  const failed = page.waitForEvent('requestfailed', (request) => request.url() === app.origin + '/api/checkouts');
  await page.getByRole('button', { name: 'Kontynuuj' }).click();
  await failed;
  app.advance(4);

  await page.reload();
  const deadline = page.locator('time#hold-deadline');
  await deadline.waitFor({ timeout: 3000 });
  assert.equal(firstDeadline, '2027-01-15T13:18:00.000Z');
  assert.equal(await deadline.getAttribute('datetime'), firstDeadline);
});

test('Okno płatności pokazuje informację o pełnym zwrocie po spóźnionej weryfikacji', async (t) => {
  const app = await startTestApp(t);
  const { body: offer } = await app.request('/api/offer');
  const selection = app.selection(offer);
  const { body: hold } = await app.request('/api/checkouts', { method: 'POST', body: selection });
  const { body: payment } = await app.request('/api/checkouts/' + hold.id + '/payment', {
    method: 'POST',
    body: { email: 'pilot@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true },
  });
  const paymentId = payment.paymentUrl.split('/').at(-1);
  await app.request('/api/simulator/payments/' + paymentId + '/pay', { method: 'POST', body: {} });
  app.advance(15);
  const competingHold = await app.request('/api/checkouts', { method: 'POST', body: selection });
  assert.equal(competingHold.status, 201);
  await app.request('/api/payment-notifications', { method: 'POST', body: { paymentId } });

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.goto(app.origin + payment.paymentUrl);
  await page.getByRole('status').filter({ hasText: 'Zleciliśmy pełny zwrot płatności.' }).waitFor({ timeout: 3000 });
  assert.equal(await page.getByRole('button', { name: 'Zasymuluj płatność' }).isVisible(), false);
});

test('Odświeżenie symulatora po utracie odpowiedzi pokazuje potwierdzoną płatność', async (t) => {
  const app = await startTestApp(t);
  const { body: offer } = await app.request('/api/offer');
  const { body: hold } = await app.request('/api/checkouts', { method: 'POST', body: app.selection(offer) });
  const checkoutPath = '/api/checkouts/' + hold.id;
  const { body: payment } = await app.request(checkoutPath + '/payment', {
    method: 'POST',
    body: { email: 'pilot@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true },
  });

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.goto(app.origin + payment.paymentUrl);
  const simulatorAction = /\/api\/simulator\/payments\/[\w-]+\/(?:pay|complete)$/;
  await page.route(simulatorAction, async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort('failed');
  }, { times: 1 });
  const interrupted = page.waitForEvent('requestfailed', (request) => simulatorAction.test(request.url()));
  await page.getByRole('button', { name: 'Zasymuluj płatność' }).click();
  await interrupted;

  await page.reload();
  await page.getByText('Płatność zweryfikowana', { exact: true }).waitFor({ timeout: 3000 });
  const confirmation = await app.request(checkoutPath + '/confirmation');
  assert.equal(confirmation.status, 200);
  assert.equal(confirmation.body.to, 'pilot@example.test');
});
