import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { failedBookingRefund, owner } from './support-refund-cases.js';

test('W panelu obsługi można otworzyć sprawę zwrotu i przejść do jej rezerwacji', async t => {
  const { app, id, bookingId, paymentId } = await failedBookingRefund(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'pl-PL', extraHTTPHeaders: owner });
  await page.goto(app.origin + '/staff?view=operations');
  await page.getByRole('link', { name: 'Sprawdź zwrot' }).click({ timeout: 5000 });
  assert.equal(new URL(page.url()).searchParams.get('refundCase'), id);
  const detail = page.getByRole('region', { name: 'Sprawa zwrotu środków' });
  await detail.getByText(paymentId, { exact: true }).waitFor();
  await detail.getByText(/5,00\s+PLN/, { exact: true }).first().waitFor();
  await detail.getByText('Otwarta', { exact: true }).waitFor();
  await detail.getByText('Nieudany', { exact: true }).waitFor();
  assert.match(await detail.getByRole('list', { name: 'Próby zwrotu' }).innerText(), /nieudany/i);
  await detail.getByRole('link', { name: 'Przejdź do rezerwacji' }).click();
  const row = page.getByRole('row').filter({ hasText: bookingId });
  await row.waitFor();
  assert.equal(await row.evaluate(node => node === document.activeElement), true);
});
