import { OperationError } from './operation-error.js';

function summary(row) {
  return {
    id: row.id,
    paymentId: row.payment_id,
    shopId: row.shop_id,
    partnerId: row.partner_id,
    ...(row.booking_id && { bookingId: row.booking_id }),
    amount: row.amount,
    status: row.status,
    openedAt: new Date(row.opened_at).toISOString(),
  };
}

export function openRefundCases(db, attemptsForObligation) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS refund_cases (
      id TEXT PRIMARY KEY NOT NULL REFERENCES refund_requests(id),
      status TEXT NOT NULL DEFAULT 'open',
      opened_at INTEGER NOT NULL
    ) STRICT;
  `);
  const insert = db.prepare(`
    INSERT INTO refund_cases(id, opened_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const projection = `
    SELECT cases.*, refund.amount, refund.payment_id, checkout.shop_id, shop.partner_id, booking.id AS booking_id
    FROM refund_cases cases
    JOIN refund_requests refund ON refund.id = cases.id
    JOIN payments payment ON payment.id = refund.payment_id
    JOIN checkouts checkout ON checkout.id = payment.checkout_id
    JOIN shops shop ON shop.id = checkout.shop_id
    LEFT JOIN bookings booking ON booking.payment_id = payment.id
  `;
  const shopScope = '($shopIds IS NULL OR checkout.shop_id IN (SELECT value FROM json_each($shopIds)))';
  const list = db.prepare(projection + ` WHERE ${shopScope} ORDER BY cases.opened_at DESC, cases.id`);
  const find = db.prepare(projection + ` WHERE cases.id = $id AND ${shopScope}`);

  return {
    recordFailure(obligationId, time) {
      insert.run(obligationId, time);
    },
    list(shopIds = null) {
      return list.all({ shopIds: shopIds === null ? null : JSON.stringify(shopIds) }).map(summary);
    },
    detail(id, shopIds = null) {
      const row = find.get({ id, shopIds: shopIds === null ? null : JSON.stringify(shopIds) });
      if (!row) throw new OperationError(404, 'Nie znaleziono sprawy zwrotu środków.');
      const attempts = attemptsForObligation(row.id, row.payment_id);
      const refunded = attempts.filter(attempt => attempt.status === 'completed')
        .reduce((total, attempt) => total + attempt.amount, 0);
      let financialStatus = attempts.some(attempt => attempt.status === 'pending') ? 'pending' : 'failed';
      if (refunded >= row.amount) financialStatus = 'completed';
      return { ...summary(row), financialStatus, attempts };
    },
  };
}
