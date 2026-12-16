import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { stripeFixture } from './support-stripe.js';

test('Powrót ze Stripe pokazuje oczekiwanie i potwierdzenie spóźnionej wpłaty bez odświeżania', async t => {
  const { app, advance, calls, id, notify } = await stripeFixture(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.goto(calls[0].body.get('success_url').replace('http://127.0.0.1:3000', app.origin));
  await page.getByText('Czekamy na potwierdzenie płatności.').waitFor();
  assert.equal((await app.request('/stripe/status/' + id)).body.status, 'payment');

  advance(15);
  await page.getByText('Okno płatności wygasło.').waitFor({ timeout: 5000 });
  assert.equal((await notify()).status, 200);
  await page.getByText('Płatność zweryfikowana').waitFor({ timeout: 5000 });
});

test('Przerwany Stripe Checkout pozwala wrócić do tej samej sesji z tym samym terminem', async t => {
  const { app, calls, id } = await stripeFixture(t, true);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL' });
  await page.route('https://checkout.stripe.com/**', route => route.fulfill({ body: 'Test Stripe Checkout' }));
  const status = '/stripe/status/' + id;
  const before = (await app.request(status)).body;
  await page.goto(calls[0].body.get('cancel_url').replace('http://127.0.0.1:3000', app.origin));
  await page.getByText('Płatność przerwana.').waitFor();
  await page.getByRole('button', { name: 'Wróć do Stripe' }).click();
  await page.waitForURL('https://checkout.stripe.com/c/pay/test');
  assert.equal((await app.request(status)).body.expiresAt, before.expiresAt);
  assert.equal(calls.length, 1);
});
