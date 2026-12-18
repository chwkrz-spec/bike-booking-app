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

function requiredText(value, error) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) {
    throw new OperationError(400, error);
  }
  return value.trim();
}

export function openRefundCases(db, attemptsForObligation, transaction) {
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
    CREATE TABLE IF NOT EXISTS refund_case_partner_events (
      sequence INTEGER PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES refund_cases(id),
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      message TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS refund_case_partner_events_case ON refund_case_partner_events(case_id);
  `);
  const insert = db.prepare(`
    INSERT INTO refund_cases(id, opened_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const obligations = `
    FROM refund_requests refund
    JOIN refund_request_obligations obligation ON obligation.refund_id = refund.id AND obligation.obligation_id = refund.id
    JOIN payments payment ON payment.id = refund.payment_id
    JOIN checkouts checkout ON checkout.id = payment.checkout_id
    JOIN shops shop ON shop.id = checkout.shop_id
    LEFT JOIN bookings booking ON booking.payment_id = payment.id
  `;
  const shopScope = '($shopIds IS NULL OR checkout.shop_id IN (SELECT value FROM json_each($shopIds)))';
  const projection = `
    SELECT cases.*, obligation.amount, refund.payment_id, checkout.shop_id, shop.partner_id, booking.id AS booking_id
    ${obligations}
    JOIN refund_cases cases ON cases.id = refund.id
  `;
  const list = db.prepare(projection + `
    WHERE ${shopScope} AND (NOT $activeOnly OR cases.status IN ('open', 'in_progress'))
    ORDER BY cases.opened_at DESC, cases.id
  `);
  const find = db.prepare(projection + ` WHERE cases.id = $id AND ${shopScope}`);
  const pending = `
    SELECT refund.id, refund.payment_id, obligation.amount, checkout.shop_id, booking.id AS booking_id
    ${obligations}
    WHERE ${shopScope} AND obligation.amount > 0
      AND NOT EXISTS (SELECT 1 FROM refund_cases cases WHERE cases.id = refund.id)
      AND EXISTS (
        SELECT 1 FROM refund_request_obligations allocation
        JOIN refund_requests attempt ON attempt.id = allocation.refund_id
        LEFT JOIN refund_resolutions resolution ON resolution.refund_id = attempt.id
        WHERE allocation.obligation_id = refund.id AND allocation.amount > 0
          AND attempt.payment_id = refund.payment_id
          AND COALESCE(resolution.status, attempt.status) = 'pending'
      )
  `;
  const listPending = db.prepare(pending + ' ORDER BY refund.requested_at DESC, refund.id');
  const findPending = db.prepare(pending + ' AND refund.id = $id');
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

  const recordPartnerEvent = db.prepare(`
    INSERT INTO refund_case_partner_events(case_id, type, actor, created_at, message)
    VALUES (?, ?, ?, ?, ?)
  `);
  const partnerEvents = db.prepare(`
    SELECT type, actor, created_at, message FROM refund_case_partner_events WHERE case_id = ? ORDER BY sequence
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
    const timeline = partnerEvents.all(id).map(({ type, actor, created_at, message }) => ({
      type, actor, createdAt: new Date(created_at).toISOString(), message,
    }));
    if (shopIds === null) {
      for (const { type, actor, created_at, verification, evidence, reason } of events.all(id)) {
        timeline.push({ type, actor, createdAt: new Date(created_at).toISOString(),
          ...(verification && { verification, evidence, reason }) });
      }
      timeline.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    }
    return { ...summary(row, remaining), financialStatus, attempts, timeline };
  }

  function addPartnerEvent(id, shopIds, actor, time, type, message) {
    return transaction(() => {
      const scope = { id, shopIds: JSON.stringify(shopIds) };
      if (type === 'reported' && !find.get(scope) && findPending.get(scope)) insert.run(id, time);
      requireCase(id, shopIds);
      const text = requiredText(message, 'Wpisz wiadomość (do 2000 znaków).');
      recordPartnerEvent.run(id, type, actor, time, text);
      return detail(id, shopIds);
    });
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
    list(shopIds = null, { activeOnly = false } = {}) {
      const rows = list.all({ shopIds: shopIds === null ? null : JSON.stringify(shopIds), activeOnly: Number(activeOnly) });
      return rows.map(row => summary(row, remainingAmount(row, attemptsForObligation(row.id, row.payment_id))));
    },
    listPending(shopIds) {
      return listPending.all({ shopIds: JSON.stringify(shopIds) })
        .map(({ id, payment_id: paymentId, amount, shop_id: shopId, booking_id: bookingId }) => ({
          id, paymentId, amount, shopId, ...(bookingId && { bookingId }),
        }));
    },
    report(id, shopIds, actor, time, message) {
      return addPartnerEvent(id, shopIds, actor, time, 'reported', message);
    },
    addNote(id, shopIds, actor, time, message) {
      return addPartnerEvent(id, shopIds, actor, time, 'noted', message);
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
        requiredText(evidence, 'Podaj podstawę weryfikacji (do 2000 znaków).'),
        requiredText(reason, 'Podaj uzasadnienie zamknięcia (do 2000 znaków).'));
    },
  };
}
