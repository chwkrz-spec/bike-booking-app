import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startTestApp } from './support.js';

const shopId = 'warszawa-demo';
const scheduledDate = '2027-01-15';
const actualReturn = '2027-01-16T14:00:00.000Z';
const credentials = { username: 'obsluga', password: 'showcase-credentials' };

async function issuedBooking(t) {
  const app = await startTestApp(t);
  const post = (path, body = {}) => app.request(path, { method: 'POST', body });
  const hold = await post('/api/checkouts', {
    shopId, slotId: scheduledDate + 'T14:00:00.000Z', returnAt: scheduledDate + 'T15:00:00.000Z',
    items: [{ itemId: 'rower-turystyczny', quantity: 1 }],
  });
  assert.equal(hold.status, 201);
  const payment = await post('/api/checkouts/' + hold.body.id + '/payment', {
    email: 'return@example.test', phone: '+48 500 123 456', riderHeight: 176, acceptedTerms: true,
  });
  assert.equal(payment.status, 200);
  const paymentId = payment.body.paymentUrl.split('/').at(-1);
  await post('/api/simulator/payments/' + paymentId + '/pay');
  const booking = await post('/api/payment-notifications', { paymentId });
  assert.equal(booking.body.status, 'confirmed');

  const browser = await chromium.launch();
  t.after(() => browser.close());
  async function open(path) {
    const page = await browser.newPage({ httpCredentials: credentials, viewport: { width: 360, height: 800 } });
    page.setDefaultTimeout(4000);
    page.on('dialog', (dialog) => dialog.accept());
    await page.goto(app.origin + path);
    return page;
  }

  app.advance(57);
  const staff = await open('/staff?view=operations');
  const row = staff.getByRole('row').filter({ hasText: booking.body.bookingId });
  await row.getByText('Przydziel rowery').click();
  await row.getByLabel('Rower turystyczny 1').fill('TOUR-12');
  await row.getByRole('button', { name: 'Zapisz przydział' }).click();
  await row.getByText('Wydane rowery: TOUR-12').waitFor();
  app.advance(24 * 60);

  const owner = await open('/staff');
  return { app, owner, row };
}

test('Właściciel potwierdza przyjęcie na zaplanowanej dacie po wydaniu sprzętu w panelu obsługi', async (t) => {
  const { owner } = await issuedBooking(t);
  await owner.getByRole('button', { name: 'Poprzedni dzień' }).click();
  await owner.locator('#day-date[datetime="' + scheduledDate + '"]').waitFor();
  const schedule = owner.getByRole('region', { name: 'Odbiory i przyjęcia' });
  const operation = schedule.getByRole('listitem').filter({ hasText: 'Spóźnione przyjęcie' });
  const count = owner.getByRole('group', { name: 'Spóźnione przyjęcia' });
  assert.equal(await count.innerText(), 'Spóźnione przyjęcia\n1');
  await operation.getByRole('button', { name: 'Szczegóły' }).click();

  const details = owner.getByRole('dialog', { name: 'Przyjęcie · 16:00' });
  await details.getByRole('button', { name: 'Potwierdź przyjęcie' }).click();
  await details.getByText('Przyjęcie potwierdzone', { exact: true }).waitFor();
  await details.locator('time[datetime="' + actualReturn + '"]').waitFor();
  assert.equal(await count.innerText(), 'Spóźnione przyjęcia\n0');
  assert.equal(await owner.locator('#day-date').getAttribute('datetime'), scheduledDate);
  assert.equal(await owner.getByLabel('Punkt', { exact: true }).inputValue(), shopId);
});

test('Ponowne potwierdzenie przyjęcia z sekcji Wymaga uwagi pokazuje zapisany wynik', async (t) => {
  const { app, owner, row } = await issuedBooking(t);
  const attention = owner.getByRole('region', { name: 'Wymaga uwagi' });
  await attention.getByRole('button', { name: 'Szczegóły' }).click();
  const details = owner.getByRole('dialog', { name: 'Przyjęcie · 16:00' });
  const confirm = details.getByRole('button', { name: 'Potwierdź przyjęcie' });
  await confirm.waitFor();

  await row.getByRole('button', { name: 'Potwierdź zwrot sprzętu' }).click();
  await row.getByText(/Sprzęt zwrócony/).waitFor();
  app.advance(5);

  await confirm.click();
  await details.getByText('Przyjęcie już potwierdzone', { exact: true }).waitFor();
  await details.getByText('Przyjęcie potwierdzone', { exact: true }).waitFor();
  await details.locator('time[datetime="' + actualReturn + '"]').waitFor();
  assert.equal(await confirm.count(), 0);
  assert.equal(await owner.locator('#day-date').getAttribute('datetime'), '2027-01-16');
  assert.equal(await owner.getByLabel('Punkt', { exact: true }).inputValue(), shopId);
  await details.getByRole('button', { name: 'Zamknij' }).click();
  await attention.getByText('Brak pilnych spraw.').waitFor();
});
