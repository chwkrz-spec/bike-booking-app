import { OperationError } from './operation-error.js';

export function createPaymentSimulator(db, get) {
  const legacy = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'simulated_full_refunds'");
  if (legacy.get()) {
    db.exec(`
      INSERT OR IGNORE INTO refund_requests
        (id, payment_id, request_key, amount, original_amount, original_commission,
         platform_debit, reason, requested_at, status)
      SELECT id, payment_id, 'unfulfilled-checkout', amount, amount, (amount + 10) / 20,
        (amount + 10) / 20, 'unfulfilled-checkout', started_at, 'completed'
      FROM simulated_full_refunds
    `);
  }
  const record = db.prepare(`
    UPDATE payments SET simulated_amount = ?, simulated_at = ?
    WHERE id = ? AND (simulated_amount IS NULL OR simulated_amount != ?)
  `);
  return {
    pay(id, time, input) {
      const payment = get(id);
      const amount = input.amount ?? payment.total;
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > payment.total) {
        throw new OperationError(400, 'Nieprawidłowa kwota symulowanej płatności.');
      }
      if (payment.simulated_amount === payment.total) return { status: 'paid' };
      if (payment.deadline <= time) throw new OperationError(409, 'Okno płatności wygasło.');
      record.run(amount, time, id, payment.total);
      return { status: amount === payment.total ? 'paid' : 'partial' };
    },
  };
}
