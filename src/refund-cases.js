import { OperationError } from './operation-error.js';

function summary(row, remainingAmount) {
  return {
    id: row.id,
    paymentId: row.payment_id,
    shopId: row.shop_id,
    partnerId: row.partner_id,
    ...(row.booking_id && { bookingId: row.booking_id }),
    amount: row.amount,
    remainingAmount,
    status: row.status,
    openedAt: new Date(row.opened_at).toISOString(),
  };
}

const verificationMethods = new Set(['paid-in-full', 'no-remaining-due']);

function verificationText(value, error) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) {
    throw new OperationError(400, error);
  }
  return value.trim();
}

export function openRefundCases(db, attemptsForObligation) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS refund_cases (
      id TEXT PRIMARY KEY NOT NULL REFERENCES refund_requests(id),
      status TEXT NOT NULL DEFAULT 'open',
      opened_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS refund_case_operator_events (
      sequence INTEGER PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES refund_cases(id),
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      verification TEXT,
      evidence TEXT,
      reason TEXT
    ) STRICT;
  `);
  const insert = db.prepare(`
    INSERT INTO refund_cases(id, opened_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const projection = `
    SELECT cases.*, obligation.amount, refund.payment_id, checkout.shop_id, shop.partner_id, booking.id AS booking_id
    FROM refund_cases cases
    JOIN refund_requests refund ON refund.id = cases.id
    JOIN refund_request_obligations obligation ON obligation.refund_id = cases.id AND obligation.obligation_id = cases.id
    JOIN payments payment ON payment.id = refund.payment_id
    JOIN checkouts checkout ON checkout.id = payment.checkout_id
    JOIN shops shop ON shop.id = checkout.shop_id
    LEFT JOIN bookings booking ON booking.payment_id = payment.id
  `;
  const shopScope = '($shopIds IS NULL OR checkout.shop_id IN (SELECT value FROM json_each($shopIds)))';
  const list = db.prepare(projection + ` WHERE ${shopScope} ORDER BY cases.opened_at DESC, cases.id`);
  const find = db.prepare(projection + ` WHERE cases.id = $id AND ${shopScope}`);
  const close = db.prepare("UPDATE refund_cases SET status = 'closed' WHERE id = ? AND status <> 'closed'");

  const updateStatus = db.prepare('UPDATE refund_cases SET status = ? WHERE id = ?');
  const recordEvent = db.prepare(`
    INSERT INTO refund_case_operator_events(case_id, type, actor, created_at, verification, evidence, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const events = db.prepare(`
    SELECT type, actor, created_at, verification, evidence, reason
    FROM refund_case_operator_events WHERE case_id = ? ORDER BY sequence
  `);

  function requireCase(id, shopIds = null) {
    const row = find.get({ id, shopIds: shopIds === null ? null : JSON.stringify(shopIds) });
    if (!row) throw new OperationError(404, 'Nie znaleziono sprawy zwrotu środków.');
    return row;
  }

  function detail(id, shopIds = null) {
    const row = requireCase(id, shopIds);
    const attempts = attemptsForObligation(row.id, row.payment_id);
    const remaining = remainingAmount(row, attempts);
    let financialStatus = attempts.some(attempt => attempt.status === 'pending') ? 'pending' : 'failed';
    if (remaining === 0) financialStatus = 'completed';
    const result = { ...summary(row, remaining), financialStatus, attempts };
    if (shopIds !== null) return result;
    const timeline = events.all(id).map(({ type, actor, created_at, verification, evidence, reason }) => ({
      type, actor, createdAt: new Date(created_at).toISOString(),
      ...(verification && { verification, evidence, reason }),
    }));
    return { ...result, timeline };
  }

  function changeStatus(id, status, event, actor, time, verification = null, evidence = null, reason = null) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = requireCase(id);
      if (row.status === 'closed') throw new OperationError(409, 'Sprawa jest już zamknięta.');
      if (row.status !== status) {
        updateStatus.run(status, id);
        recordEvent.run(id, event, actor, time, verification, evidence, reason);
      }
      const result = detail(id);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function remainingAmount(row, attempts) {
    const refunded = attempts.filter(attempt => attempt.status === 'completed')
      .reduce((total, attempt) => total + (attempt.appliedAmount ?? attempt.amount), 0);
    return Math.max(0, row.amount - refunded);
  }

  function refreshSettlement(id) {
    const row = find.get({ id, shopIds: null });
    if (row && remainingAmount(row, attemptsForObligation(id, row.payment_id)) === 0) close.run(id);
  }

  return {
    recordFailure(obligationId, time) {
      insert.run(obligationId, time);
      refreshSettlement(obligationId);
    },
    refreshSettlement,
    list(shopIds = null) {
      const rows = list.all({ shopIds: shopIds === null ? null : JSON.stringify(shopIds) });
      return rows.map(row => summary(row, remainingAmount(row, attemptsForObligation(row.id, row.payment_id))));
    },
    detail,
    startReview(id, actor, time) {
      return changeStatus(id, 'in_progress', 'started', actor, time);
    },
    closeManually(id, actor, time, { verification, evidence, reason }) {
      if (!verificationMethods.has(verification)) {
        throw new OperationError(400, 'Wybierz wynik weryfikacji zwrotu środków.');
      }
      return changeStatus(id, 'closed', 'manually-closed', actor, time, verification,
        verificationText(evidence, 'Podaj podstawę weryfikacji (do 2000 znaków).'),
        verificationText(reason, 'Podaj uzasadnienie zamknięcia (do 2000 znaków).'));
    },
  };
}
