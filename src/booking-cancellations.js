import { amendedBooking } from './booking-amendments.js';
import { cancellationRefund } from './cancellation-policy.js';
import { OperationError } from './operation-error.js';
import { failedRefundCoverageKey } from './refunds.js';
import { renterItem, renterShop } from './renter-language.js';
import { generateToken, hashToken, tokenPattern } from './tokens.js';

export function openBookingCancellations(db, {
  policies, refunds, payments, management, now, languageOf, itemsForBooking, allocationForBooking, canCancelBooking, auditLog,
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS booking_links (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      token_hash TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS booking_cancellations (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      source TEXT NOT NULL,
      cancelled_at INTEGER NOT NULL
    ) STRICT;
  `);
  const linkColumns = db.prepare('PRAGMA table_info(booking_links)').all().map((column) => column.name);
  if (linkColumns.includes('token') && !linkColumns.includes('token_hash')) {
    const legacy = db.prepare('SELECT booking_id, token FROM booking_links').all();
    db.exec(`
      DROP TABLE booking_links;
      CREATE TABLE booking_links (
        booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
        token_hash TEXT NOT NULL UNIQUE
      ) STRICT;
    `);
    const insertMigrated = db.prepare('INSERT INTO booking_links (booking_id, token_hash) VALUES (?, ?)');
    for (const row of legacy) insertMigrated.run(row.booking_id, hashToken(row.token));
  }
  const saveToken = db.prepare('INSERT INTO booking_links (booking_id, token_hash) VALUES (?, ?) ON CONFLICT(booking_id) DO NOTHING');
  const renterBooking = db.prepare(`
    SELECT b.id AS booking_id, b.payment_id, c.*, amended.state AS amendment_state FROM booking_links l
    JOIN bookings b ON b.id = l.booking_id JOIN checkouts c ON c.id = b.checkout_id
    LEFT JOIN booking_amendment_state amended ON amended.booking_id = b.id
    WHERE l.token_hash = ?
  `);
  const staffBooking = db.prepare(`
    SELECT b.id AS booking_id, b.payment_id, c.*, amended.state AS amendment_state FROM bookings b
    JOIN checkouts c ON c.id = b.checkout_id
    LEFT JOIN booking_amendment_state amended ON amended.booking_id = b.id WHERE b.id = ?
  `);
  const readCancellation = db.prepare('SELECT * FROM booking_cancellations WHERE booking_id = ?');
  const recordCancellation = db.prepare('INSERT INTO booking_cancellations VALUES (?, ?, ?)');
  const partnerCancelled = db.prepare(`
    SELECT c.total FROM booking_cancellations cancellation
    JOIN bookings b ON b.id = cancellation.booking_id JOIN checkouts c ON c.id = b.checkout_id
    WHERE b.payment_id = ? AND cancellation.source = 'partner'
  `);
  const release = db.prepare('UPDATE checkouts SET status = ? WHERE id = ?');

  function find(statement, id) {
    const booking = statement.get(id);
    if (!booking) throw new OperationError(404, 'Nie znaleziono rezerwacji.');
    return amendedBooking(booking);
  }

  function cancellationRefunds(paymentId, source) {
    return refunds.history(paymentId).filter((refund) => refund.reason === source + '-cancellation');
  }

  function refundStatus(entries) {
    if (entries.some(r => r.status === 'pending')) return 'pending';
    if (entries.some(r => r.status === 'failed')) return 'failed';
    if (entries.length) return 'completed';
  }

  function refundedAmount(entries) {
    return entries.filter(r => r.status !== 'failed').reduce((total, refund) => total + refund.amount, 0);
  }

  function view(booking, time, language = 'pl') {
    const policy = policies.agreed(booking);
    const cancellation = readCancellation.get(booking.booking_id);
    const entries = cancellation && cancellationRefunds(booking.payment_id, cancellation.source);
    const canCancel = canCancelBooking(booking) && time < booking.pickup_at;
    const allocation = allocationForBooking(booking);
    return {
      id: booking.booking_id,
      language,
      shopName: renterShop(management.publicShop(booking.shop_id).shop, language).name,
      items: itemsForBooking(booking).map((item) => renterItem(item, language)),
      ...(allocation && { allocatedItems: allocation.map((item) => renterItem(item, language)) }),
      pickupAt: new Date(booking.pickup_at).toISOString(),
      returnAt: new Date(booking.return_at).toISOString(),
      total: booking.total,
      currency: 'PLN',
      status: booking.status,
      ...policy,
      canCancel,
      ...(canCancel && { cancellationRefund: cancellationRefund(booking, policy, time, 'renter') }),
      ...(cancellation && {
        cancelledAt: new Date(cancellation.cancelled_at).toISOString(),
        cancellationSource: cancellation.source,
        cancellationRefund: refundedAmount(entries),
        ...(entries.length && { refundStatus: refundStatus(entries) }),
      }),
    };
  }

  function canMarkNoShow(booking, time) {
    return canCancelBooking(booking) && time >= booking.pickup_at + policies.agreed(booking).noShowGraceMinutes * 60_000;
  }

  function cancel(booking, time, source, { approvedBy, expectedRefund, actor } = {}) {
    const language = source === 'renter' ? languageOf(booking) : 'pl';
    const previous = readCancellation.get(booking.booking_id);
    if (previous && (previous.source === 'no-show') === (source === 'no-show')) return view(booking, time, language);
    if (source === 'no-show' && !canMarkNoShow(booking, time)) {
      throw new OperationError(409, 'Nie można oznaczyć No-Show przed upływem czasu oczekiwania lub po wydaniu sprzętu.');
    }
    if (!canCancelBooking(booking) || (source === 'renter' && time >= booking.pickup_at)) {
      throw new OperationError(409, 'Nie można anulować tej rezerwacji.');
    }

    const amount = Math.min(cancellationRefund(booking, policies.agreed(booking), time, source), refunds.remaining(booking.payment_id, booking.total));
    if (expectedRefund !== undefined && expectedRefund !== amount) {
      throw new OperationError(409, 'Kwota zwrotu się zmieniła. Sprawdź aktualną kwotę przed anulowaniem.');
    }
    if (amount > 0) {
      refunds.start(payments.get(booking.payment_id), {
        key: 'whole-booking-cancellation', reason: source + '-cancellation', amount, time, approvedBy,
      });
    }
    recordCancellation.run(booking.booking_id, source, time);
    const status = source === 'no-show' ? 'no_show' : 'cancelled';
    release.run(status, booking.id);
    if (actor) {
      auditLog?.record({
        actorRole: actor.role,
        actorPartnerId: actor.partnerId,
        actorUsername: actor.username,
        ip: actor.ip ?? null,
        action: source === 'no-show' ? 'booking.marked_no_show' : 'booking.cancelled_by_partner',
        targetType: 'booking',
        targetId: booking.booking_id,
        partnerId: actor.partnerId,
        shopId: booking.shop_id,
        details: source === 'no-show' ? {} : { refundAmount: amount },
      });
    }
    return view({ ...booking, status }, time, language);
  }

  return {
    coverFailedRefund(refund, time) {
      const { paymentId } = refund;
      const cancellation = partnerCancelled.get(paymentId);
      if (!cancellation) return;
      const amount = Math.min(refund.amount, refunds.remaining(paymentId, cancellation.total));
      if (amount === 0) return;
      refunds.start(payments.get(paymentId), {
        key: failedRefundCoverageKey(refund.id), reason: 'partner-cancellation', amount, time,
        approvedBy: refunds.getByKey(paymentId, 'whole-booking-cancellation')?.approvedBy,
      });
    },
    createPrivateUrl(bookingId) {
      const token = generateToken();
      saveToken.run(bookingId, hashToken(token));
      return '/booking/' + token;
    },
    renterView(token) {
      if (!tokenPattern.test(token)) throw new OperationError(404, 'Nie znaleziono rezerwacji.');
      const booking = find(renterBooking, hashToken(token));
      return view(booking, now(), languageOf(booking));
    },
    renterCancel(token, { expectedRefund }) {
      if (!tokenPattern.test(token)) throw new OperationError(404, 'Nie znaleziono rezerwacji.');
      return cancel(find(renterBooking, hashToken(token)), now(), 'renter', { expectedRefund });
    },
    partnerCancel(actor, id) {
      const booking = find(staffBooking, id);
      if (!management.accessible(actor, booking.shop_id).canRefund) {
        throw new OperationError(403, 'Ta operacja wymaga uprawnień do zwrotów.');
      }
      return cancel(booking, now(), 'partner', { approvedBy: actor.username, actor });
    },
    markNoShow(actor, shopId, id) {
      management.accessible(actor, shopId);
      const booking = find(staffBooking, id);
      if (booking.shop_id !== shopId) throw new OperationError(404, 'Nie znaleziono rezerwacji.');
      return cancel(booking, now(), 'no-show', { actor });
    },
    recordedAt(bookingId) {
      return readCancellation.get(bookingId)?.cancelled_at ?? null;
    },
    staffSummary(actor, booking, time) {
      const { canRefund } = management.accessible(actor, booking.shop_id);
      const canCancel = canRefund && canCancelBooking(booking);
      const cancellation = readCancellation.get(booking.booking_id);
      const entries = cancellation && cancellationRefunds(booking.payment_id, cancellation.source);
      return {
        canCancel,
        ...(canCancel && { partnerCancellationRefund: refunds.remaining(booking.payment_id, booking.total) }),
        canMarkNoShow: canMarkNoShow(booking, time),
        ...(cancellation && { cancellationRefund: refundedAmount(entries), refundStatus: refundStatus(entries) }),
      };
    },
    staffRefunds(actor, id) {
      const booking = find(staffBooking, id);
      management.accessible(actor, booking.shop_id);
      return refunds.history(booking.payment_id);
    },
  };
}
