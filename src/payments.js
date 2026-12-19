import { OperationError } from './operation-error.js';
import { createPaymentSimulator } from './payment-simulator.js';
import { openStripe } from './stripe.js';

const lateRefundKey = 'unfulfilled-checkout';

export function paymentUrl(payment) {
  return (payment.provider === 'stripe' ? '/stripe/pay/' : '/payment-simulator/') + payment.id;
}

export function openPayments(db, refunds, stripe, now, transaction, reconcile, coverFailed) {
  const columns = db.prepare('PRAGMA table_info(payments)').all();
  const fields = {
    provider: "TEXT NOT NULL DEFAULT 'simulator'", account: 'TEXT', session_id: 'TEXT',
    session_url: 'TEXT', intent: 'TEXT', paid_at: 'INTEGER', provider_paid_at: 'INTEGER', blik: 'INTEGER',
    session_closed: 'INTEGER NOT NULL DEFAULT 0',
  };
  transaction(() => {
    for (const [name, type] of Object.entries(fields)) {
      if (!columns.some(c => c.name === name)) db.exec('ALTER TABLE payments ADD COLUMN ' + name + ' ' + type);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS unique_intent ON payments(intent)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS unique_session ON payments(session_id)');
  });
  const insert = db.prepare(`INSERT INTO payments(id,checkout_id,status,provider,account,blik)
    VALUES (?,?,'pending',?,?,?)`);
  const intentOwner = db.prepare('SELECT id FROM payments WHERE intent=?');
  const capture = db.prepare('UPDATE payments SET paid_at=?,intent=? WHERE id=? AND intent IS NULL');
  const confirmCaptureTime = db.prepare(`UPDATE payments
    SET provider_paid_at = MIN(COALESCE(provider_paid_at, ?), ?) WHERE id=?`);
  function accept(id, intent, providerPaidAt) {
    transaction(() => {
      const owner = intentOwner.get(intent);
      if (owner && owner.id !== id) {
        throw new OperationError(400, 'Nieprawidłowe powiadomienie Stripe.');
      }
      capture.run(now(), intent, id);
      if (providerPaidAt !== undefined) confirmCaptureTime.run(providerPaidAt, providerPaidAt, id);
      reconcile(id, now());
    });
  }
  function resolve(id, status, providerCompletedAt) {
    transaction(() => {
      const result = refunds.resolve(id, status, now(), 'stripe', providerCompletedAt);
      if (status === 'failed' && result.reason === 'pickup-amendment') coverFailed(result, now());
    });
  }
  const session = db.prepare(`
    SELECT p.*, c.total, c.deadline FROM payments p
    JOIN checkouts c ON c.id = p.checkout_id WHERE p.id = ?
  `);
  function get(id, provider) {
    const payment = session.get(id);
    if (!payment || (provider && payment.provider !== provider)) throw new OperationError(404, 'Nie znaleziono płatności.');
    return payment;
  }

  const simulator = createPaymentSimulator(db, id => get(id, 'simulator'));
  function paid(p) {
    return p.provider === 'stripe' ? Boolean(p.intent) : p.simulated_amount === p.total;
  }
  return {
    stripe: stripe && openStripe(db, stripe, now, accept, resolve),
    create(id, checkoutId) {
      insert.run(id, checkoutId, stripe?.active ? 'stripe' : 'simulator',
        stripe?.active ? stripe.account : null, Number(Boolean(stripe?.blik)));
    },
    get,
    pay: simulator.pay,
    processing(payment) {
      return payment.provider === 'stripe'
        ? Boolean(payment.session_id && !payment.session_closed)
        : paid(get(payment.id));
    },
    verify(id) {
      return paid(get(id));
    },
    refund(id, provider) {
      const refund = refunds.getByKey(id, lateRefundKey);
      return refund && { id: refund.id, amount: refund.amount, ...(provider !== 'simulator' && { status: refund.status }) };
    },
    startFullRefund(id, time) {
      const payment = get(id);
      if (payment.status === 'verified' || !paid(payment)) {
        throw new OperationError(409, 'Brak pełnej płatności do zwrotu.');
      }
      const refund = refunds.start(payment, {
        key: lateRefundKey, amount: payment.total, reason: lateRefundKey, time,
      });
      return { id: refund.id, amount: refund.amount };
    },
  };
}
