import { OperationError } from './operation-error.js';

const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function warsawDateFilter({ from, to }) {
  return (timestamp) => {
    if (!from && !to) return true;
    const date = dateFormat.format(timestamp);
    return (!from || date >= from) && (!to || date <= to);
  };
}

export function weeklyPaymentPeriod(time) {
  const to = dateFormat.format(time);
  const start = new Date(to);
  start.setUTCDate(start.getUTCDate() - 6);
  return { from: start.toISOString().slice(0, 10), to };
}

export function openPaymentFinances(db, refunds) {
  const capturedPayments = db.prepare(`
    SELECT p.id, coalesce(p.paid_at,p.simulated_at) AS paid_at, coalesce(p.simulated_amount,c.total) AS amount
    FROM checkouts c JOIN payments p ON p.checkout_id = c.id
    WHERE c.shop_id = ? AND coalesce(p.paid_at,p.simulated_at) IS NOT NULL AND (
      p.status = 'verified' OR EXISTS (SELECT 1 FROM refund_requests r WHERE r.payment_id = p.id)
    )
  `);
  return function paymentFinances(shopId, inDateRange) {
    const finances = { collected: 0, refunded: 0, currency: 'PLN' };
    for (const payment of capturedPayments.all(shopId)) {
      if (inDateRange(payment.paid_at)) finances.collected += payment.amount;
      for (const refund of refunds.history(payment.id)) {
        if (refund.status === 'completed' && inDateRange(Date.parse(refund.resolvedAt ?? refund.requestedAt))) {
          finances.refunded += refund.amount;
        }
      }
    }
    return finances;
  };
}

export function openOwnerPayments({ management, paymentFinances, activeRefundCasesFor, now }) {
  return function ownerPayments(actor, requestedShopId) {
    if (actor.role !== 'owner') throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
    const shopId = requestedShopId ?? management.shops(actor)[0]?.id ?? null;
    if (shopId !== null) management.accessible(actor, shopId);
    const period = weeklyPaymentPeriod(now());
    const finances = shopId === null
      ? { collected: 0, refunded: 0, currency: 'PLN' }
      : paymentFinances(shopId, warsawDateFilter(period));
    const refundCases = shopId === null ? [] : activeRefundCasesFor(shopId);
    return { shopId, period, finances, refundCases };
  };
}
