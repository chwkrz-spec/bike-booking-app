import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { failedBookingRefund } from './support-refund-cases.js';
import { startTestApp } from './support.js';

const operatorToken = 'refund-import-operator';
const casesPath = '/api/operator/refund-cases';
const operator = { headers: { Authorization: 'Bearer ' + operatorToken } };

async function historicalPayment(t) {
  const directory = mkdtempSync(join(tmpdir(), 'refund-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'booking.db');
  let payment;
  await t.test('Zapis przed wdrożeniem rejestru', async fixture => {
    payment = await failedBookingRefund(fixture, { databasePath, operatorToken });
  });
  assert.ok(payment);
  using db = new DatabaseSync(databasePath);
  db.exec('DROP TABLE refund_cases');
  return { ...payment, databasePath };
}

function addHistoricalRefund(db, paymentId, { id, key, amount, time, status, reason = 'partner-cancellation' }) {
  db.prepare(`INSERT INTO refund_requests
    (id, payment_id, request_key, amount, original_amount, original_commission, platform_debit, reason, requested_at, status)
    SELECT ?, p.id, ?, ?, c.total, ROUND(c.total / 20.0), ROUND(? / 20.0), ?, ?, ?
    FROM payments p JOIN checkouts c ON c.id = p.checkout_id WHERE p.id = ?`)
    .run(id, key ?? id, amount, amount, reason, time, status, paymentId);
}

async function readRegister(t, databasePath) {
  const app = await startTestApp(t, { databasePath, operatorToken });
  const result = await app.request(casesPath, operator);
  assert.equal(result.status, 200);
  return result.body;
}

test('Import zachowuje odrębne należności na tej samej płatności i wynik po ponownym uruchomieniu', async t => {
  const { databasePath, id, paymentId, amount, openedAt } = await historicalPayment(t);
  const time = Date.parse(openedAt);
  const relatedKey = 'partner-cancellation-after-failure:' + id;
  {
    using db = new DatabaseSync(databasePath);
    addHistoricalRefund(db, paymentId, { id: 'legacy-retry', key: relatedKey, amount, time: time + 1, status: 'failed' });
    addHistoricalRefund(db, paymentId, { id: 'legacy-partial', amount: amount - 100, time: time + 2, status: 'completed' });
    addHistoricalRefund(db, paymentId, { id: 'legacy-balance', amount: 100, time: time + 3, status: 'pending' });
    db.prepare('INSERT INTO refund_resolutions(refund_id, status, resolved_at) VALUES (?, ?, ?)').run('legacy-balance', 'completed', time + 4);
    db.prepare('INSERT INTO refund_allocations VALUES (?, ?, ?), (?, ?, ?)')
      .run('legacy-partial', id, amount - 100, 'legacy-balance', id, 100);
    addHistoricalRefund(db, paymentId, {
      id: 'independent', amount: 300, time: time + 5, status: 'failed', reason: 'pickup-amendment',
    });
  }

  let firstRegister;
  await t.test('Pierwsze uruchomienie', async startup => {
    firstRegister = await readRegister(startup, databasePath);
    assert.deepEqual(firstRegister.map(({ id, paymentId, status, remainingAmount, openedAt }) =>
      ({ id, paymentId, status, remainingAmount, openedAt })), [
      { id: 'independent', paymentId, status: 'open', remainingAmount: 300, openedAt: new Date(time + 5).toISOString() },
      { id, paymentId, status: 'closed', remainingAmount: 0, openedAt },
    ]);
  });
  await t.test('Ponowne uruchomienie tej samej bazy', async restart => {
    assert.deepEqual(await readRegister(restart, databasePath), firstRegister);
  });
});

test('Import przypisuje historyczne anulowanie tylko wtedy, gdy wypłata pokrywa wszystkie wcześniejsze należności', async t => {
  for (const enough of [true, false]) {
    const name = enough ? 'Potwierdzona pełna wypłata' : 'Wypłata z niejednoznacznym przypisaniem';
    await t.test(name, async scenario => {
      const { databasePath, id, paymentId, amount, openedAt } = await historicalPayment(scenario);
      const time = Date.parse(openedAt);
      {
        using db = new DatabaseSync(databasePath);
        db.exec('DROP VIEW refund_request_obligations; DROP TABLE refund_allocations');
        const { total } = db.prepare(`SELECT c.total FROM payments p
          JOIN checkouts c ON c.id = p.checkout_id WHERE p.id = ?`).get(paymentId);
        addHistoricalRefund(db, paymentId, {
          id: 'independent', amount: 300, time: time + 1, status: 'failed', reason: 'pickup-amendment',
        });
        if (!enough) {
          addHistoricalRefund(db, paymentId, {
            id: 'pending-at-cancellation', amount: total - amount, time: time + 2, status: 'pending', reason: 'pickup-amendment',
          });
        }
        addHistoricalRefund(db, paymentId, {
          id: 'historical-cancellation', key: 'whole-booking-cancellation',
          amount: enough ? total : amount, time: time + 3, status: 'completed',
        });
      }
      const result = await readRegister(scenario, databasePath);
      assert.deepEqual(result.map(({ id, status, remainingAmount }) => ({ id, status, remainingAmount })), [
        { id: 'independent', status: enough ? 'closed' : 'open', remainingAmount: enough ? 0 : 300 },
        { id, status: enough ? 'closed' : 'open', remainingAmount: enough ? 0 : amount },
      ]);
    });
  }
});

test('Import zostawia sprawę otwartą przy niepełnej wartości wcześniejszego anulowania', async t => {
  const { databasePath, id, paymentId, amount, openedAt } = await historicalPayment(t);
  using db = new DatabaseSync(databasePath);
  addHistoricalRefund(db, paymentId, {
    id: 'legacy-incomplete-cancellation', key: 'whole-booking-cancellation',
    amount, time: Date.parse(openedAt) + 1, status: 'completed',
  });
  const result = await readRegister(t, databasePath);
  assert.deepEqual(result.map(({ id, status, remainingAmount }) => ({ id, status, remainingAmount })), [
    { id, status: 'open', remainingAmount: amount },
  ]);
});

test('Potwierdzenie wcześniejszego oczekującego anulowania rozlicza należność bez restartu', async t => {
  const { databasePath, id, paymentId, openedAt } = await historicalPayment(t);
  const time = Date.parse(openedAt);
  const cancellation = 'pending-historical-cancellation';
  let total;
  {
    using db = new DatabaseSync(databasePath);
    db.exec('DROP VIEW refund_request_obligations; DROP TABLE refund_allocations');
    total = db.prepare(`SELECT c.total FROM payments p
      JOIN checkouts c ON c.id = p.checkout_id WHERE p.id = ?`).get(paymentId).total;
    db.prepare(`UPDATE payments SET provider='stripe', account='acct_test', intent='pi_demo' WHERE id=?`).run(paymentId);
    addHistoricalRefund(db, paymentId, {
      id: cancellation, key: 'whole-booking-cancellation', amount: total, time: time + 1, status: 'pending',
    });
  }
  let providerStatus = 'pending';
  const app = await startTestApp(t, {
    databasePath, operatorToken, date: new Date(time + 120_000).toISOString(),
    stripe: {
      active: true, account: 'acct_test', key: 'sk_test_fixture', secret: 'whsec_fixture',
      origin: 'http://127.0.0.1:3000',
      async transport() {
        return Response.json({ id: 're_historical', payment_intent: 'pi_demo', amount: total,
          currency: 'pln', metadata: { request_id: cancellation }, status: providerStatus });
      },
    },
  });
  const readCase = async () => {
    const result = await app.request(casesPath + '/' + id, operator);
    assert.equal(result.status, 200);
    return result.body;
  };
  await app.server.flushPayments();
  assert.equal((await readCase()).status, 'open');
  providerStatus = 'succeeded';
  await app.server.flushPayments();
  const settled = await readCase();
  assert.equal(settled.status, 'closed');
  assert.equal(settled.remainingAmount, 0);
  await app.server.flushPayments();
  assert.deepEqual(await readCase(), settled);
});
