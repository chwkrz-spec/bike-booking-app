import { randomUUID } from 'node:crypto';
import { OperationError } from './operation-error.js';
import { openRefundCases } from './refund-cases.js';

const failedRefundCoveragePrefix = 'partner-cancellation-after-failure:';

export function failedRefundCoverageKey(refundId) {
  return failedRefundCoveragePrefix + refundId;
}

export function commission(amount) {
  return Math.round(amount / 20);
}

function describe(row) {
  return {
    id: row.id,
    paymentId: row.payment_id,
    amount: row.amount,
    originalAmount: row.original_amount,
    originalCommission: row.original_commission,
    partnerDebit: row.amount - row.platform_debit,
    platformDebit: row.platform_debit,
    reason: row.reason,
    requestedAt: new Date(row.requested_at).toISOString(),
    status: row.effective_status,
    ...(row.resolved_at !== null && { resolvedAt: new Date(row.resolved_at).toISOString() }),
    ...(row.approved_by && { approvedBy: row.approved_by }),
    ...(row.details && { details: JSON.parse(row.details) }),
  };
}

export function openRefunds(db, transaction) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS refund_requests (
      id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL REFERENCES payments(id),
      request_key TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK (amount > 0),
      original_amount INTEGER NOT NULL,
      original_commission INTEGER NOT NULL,
      platform_debit INTEGER NOT NULL,
      reason TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      approved_by TEXT,
      details TEXT,
      UNIQUE (payment_id, request_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS refund_resolutions (
      refund_id TEXT PRIMARY KEY REFERENCES refund_requests(id),
      status TEXT NOT NULL,
      resolved_at INTEGER NOT NULL,
      provider_completed_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS refund_allocations (
      refund_id TEXT NOT NULL REFERENCES refund_requests(id),
      obligation_id TEXT NOT NULL REFERENCES refund_requests(id),
      amount INTEGER NOT NULL CHECK (amount > 0),
      PRIMARY KEY (refund_id, obligation_id),
      CHECK (refund_id <> obligation_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS refund_allocations_obligation ON refund_allocations(obligation_id);
    CREATE VIEW IF NOT EXISTS refund_request_obligations AS
      SELECT refund_id, obligation_id, amount FROM refund_allocations
      UNION ALL
      SELECT request.id,
        CASE WHEN instr(request.request_key, '${failedRefundCoveragePrefix}') = 1
          THEN substr(request.request_key, ${failedRefundCoveragePrefix.length + 1}) ELSE request.id END,
        request.amount - COALESCE((SELECT SUM(a.amount) FROM refund_allocations a WHERE a.refund_id = request.id), 0)
      FROM refund_requests request;
  `);
  if (!db.prepare('PRAGMA table_info(refund_resolutions)').all().some(({ name }) => name === 'provider_completed_at')) {
    db.exec('ALTER TABLE refund_resolutions ADD COLUMN provider_completed_at INTEGER');
  }
  const projection = `
    SELECT request.*, request.rowid AS sequence,
      COALESCE(resolution.status, request.status) AS effective_status, resolution.resolved_at, resolution.provider_completed_at
    FROM refund_requests request LEFT JOIN refund_resolutions resolution ON resolution.refund_id = request.id
  `;

  const find = db.prepare(projection + ' WHERE request.payment_id = ? AND request.request_key = ?');
  const list = db.prepare(projection + ' WHERE request.payment_id = ? ORDER BY request.rowid');
  const byId = db.prepare(projection + ' WHERE request.id = ?');
  const saveResolution = db.prepare('INSERT INTO refund_resolutions(refund_id, status, resolved_at) VALUES (?, ?, ?)');
  const confirmCompletionTime = db.prepare(`UPDATE refund_resolutions
    SET provider_completed_at = MIN(COALESCE(provider_completed_at, ?), ?) WHERE refund_id = ?`);
  const save = db.prepare('INSERT INTO refund_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');

  const obligationAttempts = db.prepare(`
    SELECT request.*, request.rowid AS sequence, COALESCE(resolution.status, request.status) AS effective_status,
      resolution.resolved_at, obligation.amount AS applied_amount
    FROM refund_request_obligations obligation
    JOIN refund_requests request ON request.id = obligation.refund_id
    LEFT JOIN refund_resolutions resolution ON resolution.refund_id = request.id
    WHERE request.payment_id = ? AND obligation.obligation_id = ? AND obligation.amount > 0
    ORDER BY request.rowid
  `);
  function attemptsForObligation(id, paymentId) {
    return obligationAttempts.all(paymentId, id).map(row => ({
      ...describe(row),
      ...(row.applied_amount !== row.amount && { appliedAmount: row.applied_amount }),
    }));
  }
  const allocatedObligations = db.prepare(`SELECT obligation_id FROM refund_request_obligations
    WHERE refund_id = ? AND amount > 0`);
  const assign = db.prepare('INSERT INTO refund_allocations VALUES (?, ?, ?)');
  const cases = openRefundCases(db, attemptsForObligation, transaction);

  const historicalFailures = db.prepare(`
    SELECT obligation.obligation_id, MIN(COALESCE(resolution.resolved_at, request.requested_at)) AS failed_at
    FROM refund_request_obligations obligation
    JOIN refund_requests request ON request.id = obligation.refund_id
    JOIN refund_requests origin ON origin.id = obligation.obligation_id AND origin.payment_id = request.payment_id
    LEFT JOIN refund_resolutions resolution ON resolution.refund_id = request.id
    WHERE obligation.amount > 0 AND COALESCE(resolution.status, request.status) = 'failed'
    GROUP BY obligation.obligation_id
  `);
  const historicalCancellations = db.prepare(projection + `
    WHERE request.request_key = 'whole-booking-cancellation'
      AND request.reason = 'partner-cancellation'
      AND COALESCE(resolution.status, request.status) IN ('pending', 'completed')
      AND NOT EXISTS (SELECT 1 FROM refund_allocations WHERE refund_id = request.id)
  `);

  function failedBy(refund, time) {
    return refund.effective_status === 'failed' && (refund.resolved_at ?? refund.requested_at) <= time;
  }

  function outstandingAmount(refund, before) {
    const attempts = obligationAttempts.all(refund.payment_id, refund.id);
    const owed = attempts.find(attempt => attempt.id === refund.id)?.applied_amount ?? 0;
    const reserved = attempts.filter(attempt => before
      ? attempt.sequence < before.sequence && !failedBy(attempt, before.requested_at)
      : !failedBy(attempt, Infinity))
      .reduce((sum, attempt) => sum + attempt.applied_amount, 0);
    return Math.max(0, owed - reserved);
  }

  function importCancellationAllocations(cancellation) {
    const earlier = list.all(cancellation.payment_id).filter(refund => refund.sequence < cancellation.sequence);
    const reservedAtRequest = earlier.filter(refund => !failedBy(refund, cancellation.requested_at))
      .reduce((sum, refund) => sum + refund.amount, 0);
    // Without explicit allocations, require proof that this request covered the entire remaining prepayment.
    if (reservedAtRequest + cancellation.amount !== cancellation.original_amount) return;

    const unpaidAmendments = earlier
      .filter(refund => refund.reason === 'pickup-amendment' && failedBy(refund, cancellation.requested_at))
      .map(refund => ({ id: refund.id, amount: Math.min(outstandingAmount(refund, cancellation), outstandingAmount(refund)) }))
      .filter(refund => refund.amount > 0);
    if (unpaidAmendments.reduce((sum, refund) => sum + refund.amount, 0) > cancellation.amount) return;
    for (const { id, amount } of unpaidAmendments) assign.run(cancellation.id, id, amount);
  }

  transaction(() => {
    for (const cancellation of historicalCancellations.all()) importCancellationAllocations(cancellation);
    for (const { obligation_id: id, failed_at: time } of historicalFailures.all()) {
      cases.recordFailure(id, time);
    }
  });

  function recordResult(row) {
    if (row.effective_status === 'pending') return;
    for (const { obligation_id: id } of allocatedObligations.all(row.id)) {
      if (row.effective_status === 'failed') cases.recordFailure(id, row.resolved_at ?? row.requested_at);
      else cases.refreshSettlement(id);
    }
  }

  function activeRefunds(paymentId) {
    return list.all(paymentId).filter(({ effective_status }) => effective_status !== 'failed');
  }

  return {
    cases,
    remaining(paymentId, total) {
      return total - activeRefunds(paymentId).reduce((sum, entry) => sum + entry.amount, 0);
    },
    resolve(id, status, time, provider = 'simulator', providerCompletedAt) {
      if (!['completed', 'failed'].includes(status)) throw new OperationError(400, 'Nieprawidłowy wynik zwrotu.');
      const row = byId.get(id);
      if (!row || (provider === 'simulator' && row.reason !== 'pickup-amendment') ||
          !db.prepare('SELECT 1 FROM payments WHERE id=? AND provider=?').get(row.payment_id, provider)) throw new OperationError(404, 'Nie znaleziono zwrotu.');
      if (row.status !== 'pending' || !['pending', status].includes(row.effective_status)) {
        throw new OperationError(409, 'Zwrot ma już inny wynik.');
      }
      if (row.effective_status === 'pending') saveResolution.run(id, status, time);
      if (status === 'completed' && providerCompletedAt !== undefined) {
        confirmCompletionTime.run(providerCompletedAt, providerCompletedAt, id);
      }
      const resolved = byId.get(id);
      recordResult(resolved);
      return describe(resolved);
    },
    getByKey(paymentId, key) {
      const row = find.get(paymentId, key);
      return row && describe(row);
    },
    completedFor(paymentId) {
      return list.all(paymentId).filter(({ effective_status }) => effective_status === 'completed')
        .map(row => ({ amount: row.amount, time: row.provider_completed_at ?? row.resolved_at ?? row.requested_at }));
    },
    history(paymentId) {
      return list.all(paymentId).map(describe);
    },
    start(payment, { key, amount, reason, time, approvedBy, details, id = randomUUID(), status = 'completed' }) {
      const previous = find.get(payment.id, key);
      if (previous) return describe(previous);

      const active = activeRefunds(payment.id);
      const previousAmount = active.reduce((sum, entry) => sum + entry.amount, 0);
      const previousDebit = active.reduce((sum, entry) => sum + entry.platform_debit, 0);
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount + previousAmount > payment.total) {
        throw new OperationError(409, 'Kwota przekracza pozostałą przedpłatę.');
      }
      const originalCommission = commission(payment.total);
      const cumulativeAmount = previousAmount + amount;
      // Stripe prorates the application fee actually charged, which is already rounded to grosz.
      const cumulativeDebit = payment.provider === 'stripe'
        ? Math.round(cumulativeAmount * originalCommission / payment.total)
        : commission(cumulativeAmount);
      const platformDebit = Math.max(0, cumulativeDebit - previousDebit);
      save.run(id, payment.id, key, amount, payment.total, originalCommission, platformDebit,
        reason, time, payment.provider === 'stripe' ? 'pending' : status, approvedBy ?? null, details === undefined ? null : JSON.stringify(details));
      if (key === 'whole-booking-cancellation' && reason === 'partner-cancellation') {
        // The authorized full cancellation includes any still-unpaid pickup amendment amounts.
        let unallocated = amount;
        for (const prior of list.all(payment.id)) {
          if (prior.reason !== 'pickup-amendment' || prior.effective_status !== 'failed') continue;
          const portion = Math.min(unallocated, outstandingAmount(prior));
          if (portion <= 0) continue;
          assign.run(id, prior.id, portion);
          unallocated -= portion;
        }
      }
      const created = find.get(payment.id, key);
      recordResult(created);
      return describe(created);
    },
  };
}
