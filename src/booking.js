import { openOwnerDay, openOwnerShops } from './owner-day.js';
import { openEmailOutbox } from './email-delivery.js';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openAuditLog, safeAuditIdentifier } from './audit-log.js';
import { bookingCalendar } from './booking-calendar.js';
import { sameItems, selectionItems, stockForPeriod } from './cart.js';
import { pricingForPickup } from './pricing.js';
import {
  amendedBooking, amountForRemoval, inferAllocationSources, moveAllocation, openBookingAmendments, removeAllocations, selectedRefund,
} from './booking-amendments.js';
import { openBookingCancellations } from './booking-cancellations.js';
import { openCancellationPolicies } from './cancellation-policy.js';
import { openRefunds } from './refunds.js';
import { category } from './catalog.js';
import { openOwnerDashboard } from './owner-dashboard.js';
import { openOwnerPayments, openPaymentFinances } from './owner-payments.js';
import { OperationError } from './operation-error.js';
import { openPayments, paymentUrl } from './payments.js';
import { openShopManagement } from './shop-management.js';
import { openCheckoutResumes } from './checkout-resume.js';
import { openWidgets } from './widgets.js';
import { openStaffAssisted, renterEmail, staffNoticeMinutes } from './staff-assisted.js';
import { renterItem, renterOfferItem, renterShop, shopLanguages, validateLanguage } from './renter-language.js';

const holdDuration = 15 * 60 * 1000;
const withdrawnTerms = 'English rental terms are no longer available.';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const internationalPhone = /^\+[1-9]\d{0,3}[\s-]+(?!0)[1-9][\d ()-]*$/;

function renterPhone(value, required = true) {
  const phone = typeof value === 'string' ? value.trim() : value;
  if (!required && (phone == null || phone === '')) return null;
  if (typeof phone !== 'string' || !internationalPhone.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) {
    throw new OperationError(400, 'Podaj prawidłowy numer telefonu.');
  }
  return phone;
}

function renterDetails(input, bikeCount, staffContact) {
  const email = staffContact ? staffContact.email : renterEmail(input.email);
  const phone = staffContact ? staffContact.phone : renterPhone(input.phone);
  const riderHeights = input.riderHeights === undefined ? [input.riderHeight] : input.riderHeights;
  if (!Array.isArray(riderHeights) || riderHeights.length !== bikeCount ||
      riderHeights.some((height) => !Number.isInteger(height) || height < 50 || height > 250)) {
    throw new OperationError(400, 'Podaj jeden wzrost w centymetrach dla każdego roweru (50–250).');
  }
  if (input.acceptedTerms !== true) {
    throw new OperationError(400, 'Zaakceptuj warunki najmu.');
  }
  return { email, phone, riderHeights };
}

function savedItems(row) {
  return row.items ? JSON.parse(row.items) : [{
    itemId: row.category_id, name: category.name, kind: 'bike', quantity: 1, unitTotal: row.total,
  }];
}

function bikeCount(row) {
  return savedItems(row).filter(({ kind }) => kind === 'bike').reduce((count, item) => count + item.quantity, 0);
}

function checkoutSummary(row, now, payment, { includePaymentUrl = true } = {}) {
  return {
    id: row.id,
    status: row.deadline <= now && ['held', 'payment'].includes(row.status) ? 'expired' : row.status,
    shopId: row.shop_id,
    categoryId: row.category_id,
    items: savedItems(row),
    pickupAt: new Date(row.pickup_at).toISOString(),
    returnAt: new Date(row.return_at).toISOString(),
    expiresAt: new Date(row.deadline).toISOString(),
    serverTime: new Date(now).toISOString(),
    total: row.total,
    currency: 'PLN',
    ...(payment && (payment.provider === 'stripe' || includePaymentUrl) && row.status !== 'replaced' && { paymentUrl: paymentUrl(payment) }),
  };
}

export function openBooking({
  databasePath,
  now,
  staffPassword,
  demoOwners,
  emailDelivery,
  publicOrigin,
  allowPartnerSimulator = false,
  verifyPayment: verifyExternalPayment,
  stripe,
}) {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS checkouts (
      id TEXT PRIMARY KEY,
      request_id TEXT UNIQUE,
      shop_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      pickup_at INTEGER NOT NULL,
      return_at INTEGER NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL,
      deadline INTEGER NOT NULL,
      email TEXT,
      phone TEXT,
      rider_height INTEGER,
      terms_text TEXT,
      terms_accepted_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS checkout_languages (
      checkout_id TEXT PRIMARY KEY REFERENCES checkouts(id),
      language TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS checkout_carts (
      checkout_id TEXT PRIMARY KEY REFERENCES checkouts(id),
      items TEXT NOT NULL,
      rider_heights TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      checkout_id TEXT NOT NULL UNIQUE REFERENCES checkouts(id),
      status TEXT NOT NULL,
      simulated_amount INTEGER,
      simulated_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      checkout_id TEXT NOT NULL UNIQUE REFERENCES checkouts(id),
      payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id),
      confirmed_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pickup_assignments (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      assigned_by TEXT NOT NULL,
      assigned_at INTEGER NOT NULL,
      items TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS booking_substitutions (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      revision INTEGER NOT NULL,
      substituted_by TEXT NOT NULL,
      substituted_at INTEGER NOT NULL,
      items TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS booking_allocation_sources (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      entries TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS booking_returns (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      returned_by TEXT NOT NULL,
      returned_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS confirmation_messages (
      booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS payment_failure_messages (
      payment_id TEXT PRIMARY KEY REFERENCES payments(id),
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS checkout_shop_period ON checkouts(shop_id, return_at);
  `);
  const emailOutbox = openEmailOutbox(db, { delivery: emailDelivery, origin: publicOrigin ?? '', now, eligible: (key) => {
    if (key.startsWith('checkout-resume/')) return !isPaymentSettled(key.slice('checkout-resume/'.length));
    if (key.startsWith('staff-payment-link/')) return checkout(key.slice('staff-payment-link/'.length)).status === 'held';
    return true;
  }, deliverable: (key, delivery) => !(delivery?.provider === 'resend' && isDemoEmailKey(key)),
  firstAttempt: (key, time) => key.startsWith('checkout-resume/')
    ? resumes.armExpiry(key.slice('checkout-resume/'.length), time) : null });
  const auditLog = openAuditLog(db, { now });
  const management = openShopManagement(db, { staffPassword, demoOwners, transaction, now, auditLog });
  const refunds = openRefunds(db, transaction);
  const amendments = openBookingAmendments(db, refunds);
  const payments = openPayments(db, refunds, stripe, now, transaction, reconcilePayment, (refund, time) => {
    cancellations.coverFailedRefund(refund, time);
  });
  const policies = openCancellationPolicies(db, management, auditLog);
  const assisted = openStaffAssisted(db, management);
  const shopPartner = db.prepare('SELECT partner_id FROM shops WHERE id = ?');
  const checkoutPartner = db.prepare('SELECT s.partner_id FROM checkouts c JOIN shops s ON s.id = c.shop_id WHERE c.id = ?');
  const paymentPartner = db.prepare('SELECT s.partner_id FROM payments p JOIN checkouts c ON c.id = p.checkout_id JOIN shops s ON s.id = c.shop_id WHERE p.id = ?');
  const refundPartner = db.prepare('SELECT s.partner_id FROM refund_requests r JOIN payments p ON p.id = r.payment_id JOIN checkouts c ON c.id = p.checkout_id JOIN shops s ON s.id = c.shop_id WHERE r.id = ?');
  const bookingPartner = db.prepare('SELECT s.partner_id FROM bookings b JOIN checkouts c ON c.id = b.checkout_id JOIN shops s ON s.id = c.shop_id WHERE b.id = ?');
  const isDemoShop = (shopId) => shopPartner.get(shopId)?.partner_id === 'demo';
  const usesSimulatorForShop = (shopId) => allowPartnerSimulator || isDemoShop(shopId);
  const shouldEnqueueForShop = (shopId) => !(emailDelivery?.provider === 'resend' && isDemoShop(shopId));
  function emailKeyPartnerId(key) {
    if (key.startsWith('booking-confirmation/')) {
      return bookingPartner.get(key.slice('booking-confirmation/'.length))?.partner_id ?? null;
    }
    if (key.startsWith('checkout-resume/')) {
      return checkoutPartner.get(key.slice('checkout-resume/'.length))?.partner_id ?? null;
    }
    if (key.startsWith('staff-payment-link/')) {
      return checkoutPartner.get(key.slice('staff-payment-link/'.length))?.partner_id ?? null;
    }
    if (key.startsWith('full-refund/')) {
      return paymentPartner.get(key.slice('full-refund/'.length))?.partner_id ?? null;
    }
    return null;
  }
  const isDemoEmailKey = (key) => emailKeyPartnerId(key) === 'demo';
  function requireSimulatorPayment(id) {
    const payment = payments.get(id, 'simulator');
    if (!allowPartnerSimulator && paymentPartner.get(id)?.partner_id !== 'demo') {
      throw new OperationError(403, 'Symulator płatności jest dostępny wyłącznie w trybie pokazowym.');
    }
    return payment;
  }
  function requireSimulatorRefund(id) {
    const row = refundPartner.get(id);
    if (!row) throw new OperationError(404, 'Nie znaleziono zwrotu.');
    if (!allowPartnerSimulator && row.partner_id !== 'demo') {
      throw new OperationError(403, 'Symulator płatności jest dostępny wyłącznie w trybie pokazowym.');
    }
  }
  const checkoutLanguage = db.prepare('SELECT language FROM checkout_languages WHERE checkout_id = ?');
  const storeLanguage = db.prepare('INSERT INTO checkout_languages VALUES (?, ?)');
  const languageOf = ({ id }) => checkoutLanguage.get(id)?.language ?? assisted.get(id)?.language ?? 'pl';
  const resumes = openCheckoutResumes(db, languageOf);
  const timers = new Set();

  function isPaymentVerified(payment, shopId) {
    if (!payment) return false;
    if (isDemoShop(shopId)) return payments.verify(payment.id);
    return payments.verify(payment.id) || Boolean(verifyExternalPayment?.(payment.id));
  }

  function isPaymentSettled(checkoutId) {
    const current = selectCheckout.get(checkoutId);
    const payment = checkoutPayment.get(checkoutId);
    return Boolean(current && isPaymentVerified(payment, current.shop_id));
  }

  function flushResumes(time = now()) {
    resumes.flush(time, isPaymentSettled, (message) => {
      if (shouldEnqueueForShop(message.shopId)) emailOutbox.enqueueMessage(message);
    }, isDemoShop);
  }

  function scheduleResumeFlush(delayMs = holdDuration) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      try {
        transaction(() => flushResumes(now()));
      } catch {
        // Baza mogła zostać zamknięta przed upływem licznika.
      }
    }, Math.max(0, delayMs));
    timer.unref?.();
    timers.add(timer);
  }
  for (const deadline of resumes.pendingDeadlines()) {
    scheduleResumeFlush(deadline - now());
  }

  function describeCheckout(row, time, payment) {
    const link = assisted.get(row.id);
    const demo = isDemoShop(row.shop_id);
    const includePaymentUrl = usesSimulatorForShop(row.shop_id);
    const language = languageOf(row);
    const resumeMessage = !link && demo ? resumes.messageFor(row.id) : null;
    const resumeRequested = !link && resumes.hasRequest(row.id);
    const resumeDispatched = !link && resumes.hasDispatched(row.id);
    const summary = {
      ...checkoutSummary(row, time, payment, { includePaymentUrl }),
      items: savedItems(row).map((item) => renterItem(item, language)),
      language,
      paymentSimulator: Boolean(stripe?.active || includePaymentUrl),
      ...(row.status === 'refund_started' && payment && { refund: payments.refund(payment.id) }),
      ...(link && { channel: 'staff' }),
      ...(resumeRequested && { resumeRequested: true }),
      ...(resumeDispatched && { resumeDispatched: true }),
      ...(resumeMessage && { resumeMessage }),
    };
    if (summary.status !== 'held') return summary;
    const { shop: currentShop } = management.publicShop(row.shop_id);
    if (language === 'en' && !currentShop.termsEn) {
      return { ...summary, status: 'unavailable', reason: withdrawnTerms };
    }
    const { terms, termsVersion, policy } = policies.quote(row.shop_id, link ? 'staff' : 'widget', language);
    return { ...summary, terms, termsVersion, policy, seller: renterShop(currentShop, language).seller };
  }
  const selectBooking = db.prepare('SELECT * FROM bookings WHERE payment_id = ?');
  const insertBooking = db.prepare('INSERT INTO bookings VALUES (?, ?, ?, ?)');
  const insertMessage = db.prepare('INSERT INTO confirmation_messages VALUES (?, ?, ?, ?)');
  const selectMessage = db.prepare(`
    SELECT b.id AS bookingId, m.recipient AS 'to', m.subject, m.content
    FROM bookings b JOIN confirmation_messages m ON m.booking_id = b.id
    WHERE b.checkout_id = ?
  `);
  const insertFailureMessage = db.prepare('INSERT INTO payment_failure_messages VALUES (?, ?, ?, ?)');
  const selectFailureMessage = db.prepare(`
    SELECT m.recipient AS 'to', m.subject, m.content
    FROM payments p JOIN payment_failure_messages m ON m.payment_id = p.id
    WHERE p.checkout_id = ?
  `);
  const bookingRows = `
    SELECT b.id AS booking_id, b.payment_id, c.*, cart.items, cart.rider_heights,
      assignment.assigned_by, assignment.assigned_at, assignment.items AS assigned_items,
      returned.returned_by, returned.returned_at, substitute.items AS allocated_items, substitute.revision,
      amended.state AS amendment_state, amended.revision AS amendment_revision
    FROM bookings b JOIN checkouts c ON c.id = b.checkout_id
    LEFT JOIN checkout_carts cart ON cart.checkout_id = c.id
    LEFT JOIN pickup_assignments assignment ON assignment.booking_id = b.id
    LEFT JOIN booking_returns returned ON returned.booking_id = b.id
    LEFT JOIN booking_substitutions substitute ON substitute.booking_id = b.id
    LEFT JOIN booking_amendment_state amended ON amended.booking_id = b.id
  `;
  const listBookings = db.prepare(bookingRows + ' WHERE c.shop_id = ? ORDER BY c.pickup_at, b.id');
  const selectStaffBooking = db.prepare(bookingRows + ' WHERE c.shop_id = ? AND b.id = ?');
  const recordAssignment = db.prepare('INSERT INTO pickup_assignments VALUES (?, ?, ?, ?)');
  const assignmentExists = db.prepare('SELECT 1 FROM pickup_assignments WHERE booking_id = ?');

  const readAllocationSources = db.prepare('SELECT entries FROM booking_allocation_sources WHERE booking_id = ?');
  const clearAllocationSources = db.prepare('DELETE FROM booking_allocation_sources WHERE booking_id = ?');
  const saveAllocationSources = db.prepare(`
    INSERT INTO booking_allocation_sources VALUES (?, ?) ON CONFLICT(booking_id) DO UPDATE SET entries = excluded.entries
  `);
  const clearSubstitution = db.prepare('DELETE FROM booking_substitutions WHERE booking_id = ?');
  const selectSubstitution = db.prepare('SELECT items FROM booking_substitutions WHERE booking_id = ?');
  const saveSubstitution = db.prepare(`
    INSERT INTO booking_substitutions (booking_id, revision, substituted_by, substituted_at, items)
    VALUES (?, 1, ?, ?, ?)
    ON CONFLICT(booking_id) DO UPDATE SET
      revision = revision + 1, substituted_by = excluded.substituted_by,
      substituted_at = excluded.substituted_at, items = excluded.items
  `);
  const recordReturn = db.prepare('INSERT INTO booking_returns VALUES (?, ?, ?)');
  const openAssignments = db.prepare(bookingRows + `
    WHERE c.shop_id = ? AND c.status = 'confirmed' AND assignment.booking_id IS NOT NULL
      AND returned.booking_id IS NULL
  `);
  const confirmCheckout = db.prepare("UPDATE checkouts SET status = 'confirmed' WHERE id = ?");
  const refundCheckout = db.prepare("UPDATE checkouts SET status = 'refund_started' WHERE id = ?");
  const replaceCheckout = db.prepare("UPDATE checkouts SET status = 'replaced' WHERE id = ?");
  const pendingStaffLinks = db.prepare(`
    SELECT c.*, cart.items, link.recipient, link.language FROM staff_payment_links link
    JOIN checkouts c ON c.id = link.checkout_id
    LEFT JOIN checkout_carts cart ON cart.checkout_id = c.id
    WHERE c.shop_id = ? AND c.status IN ('held', 'payment') AND c.pickup_at > ?
    ORDER BY c.pickup_at, c.id
  `);
  const verifyPayment = db.prepare("UPDATE payments SET status = 'verified' WHERE id = ?");
  const selectRetry = db.prepare(`
    SELECT c.*, cart.items FROM checkouts c LEFT JOIN checkout_carts cart ON cart.checkout_id = c.id WHERE c.request_id = ?
  `);
  const checkoutPayment = db.prepare('SELECT * FROM payments WHERE checkout_id = ?');

  const startPayment = db.prepare(`
    UPDATE checkouts SET status = 'payment', deadline = ?, email = ?, phone = ?, rider_height = ?,
      terms_text = ?, terms_accepted_at = ? WHERE id = ?
  `);
  const selectCheckout = db.prepare(`
    SELECT c.*, cart.items FROM checkouts c LEFT JOIN checkout_carts cart ON cart.checkout_id = c.id WHERE c.id = ?
  `);
  const occupied = db.prepare(`
    SELECT c.*, cart.items, assignment.items AS assigned_items, returned.returned_at, substitute.items AS allocated_items,
      amended.state AS amendment_state
    FROM checkouts c LEFT JOIN checkout_carts cart ON cart.checkout_id = c.id
    LEFT JOIN bookings b ON b.checkout_id = c.id
    LEFT JOIN pickup_assignments assignment ON assignment.booking_id = b.id
    LEFT JOIN booking_returns returned ON returned.booking_id = b.id
    LEFT JOIN booking_substitutions substitute ON substitute.booking_id = b.id
    LEFT JOIN booking_amendment_state amended ON amended.booking_id = b.id
    WHERE c.shop_id = ?
      AND (COALESCE(returned.returned_at, amended.return_at, c.return_at) > ?
        OR (assignment.booking_id IS NOT NULL AND returned.booking_id IS NULL))
      AND (c.status = 'confirmed' OR (c.status IN ('held', 'payment') AND c.deadline > ?))
  `);
  const insertCheckout = db.prepare(`
    INSERT INTO checkouts (id, request_id, shop_id, category_id, pickup_at, return_at, total, status, deadline, phone)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)
  `);
  const insertCart = db.prepare('INSERT INTO checkout_carts (checkout_id, items) VALUES (?, ?)');
  const recordHeights = db.prepare('UPDATE checkout_carts SET rider_heights = ? WHERE checkout_id = ?');
  const cancellations = openBookingCancellations(db, {
    policies, refunds, payments, management, now, languageOf, auditLog,
    itemsForBooking: (row) => savedItems(amendedBooking({ ...selectCheckout.get(row.id), ...row })),
    allocationForBooking: (row) => {
      const substitution = selectSubstitution.get(row.booking_id);
      return substitution && JSON.parse(substitution.items);
    },
    canCancelBooking: (row) => row.status === 'confirmed' && !assignmentExists.get(row.booking_id),
  });

  function overdue(row, time) {
    return Boolean(row.assigned_items && row.returned_at === null && row.return_at <= time);
  }

  function allocatedItems(row) {
    return row.allocated_items ? JSON.parse(row.allocated_items) : savedItems(row);
  }

  function commitment(row, time) {
    return {
      pickupAt: row.pickup_at,
      returnAt: row.returned_at ?? (overdue(row, time) ? Infinity : row.return_at),
      items: allocatedItems(row),
    };
  }

  function commitments(shopId, time, bufferMinutes) {
    return occupied.all(shopId, time - bufferMinutes * 60_000, time).map(amendedBooking);
  }

  function availability(shopId, inventory, timestamp, bufferMinutes = 0, excludeCheckoutId) {
    const stockClaims = commitments(shopId, timestamp, bufferMinutes)
      .filter(({ id }) => id !== excludeCheckoutId)
      .map((row) => commitment(row, timestamp));
    return stockForPeriod(inventory, stockClaims, bufferMinutes);
  }

  function confirmedStock(shopId, time) {
    const { settings: { turnaroundBufferMinutes: bufferMinutes } } = management.publicShop(shopId);
    const inventory = management.inventory(shopId);
    const confirmed = commitments(shopId, time, bufferMinutes).filter(({ status }) => status === 'confirmed');
    return { inventory, confirmed, bufferMinutes };
  }

  function remainingPeriod(row, time) {
    return { pickupAt: Math.max(row.pickup_at, time), returnAt: row.return_at };
  }

  function riskItems(row, time, stock) {
    if (row.status !== 'confirmed' || row.assigned_items || row.return_at <= time) return [];
    const { inventory, confirmed, bufferMinutes } = stock;
    const others = confirmed.filter(({ id }) => id !== row.id).map((other) => commitment(other, time));
    const quantities = stockForPeriod(inventory, others, bufferMinutes)(remainingPeriod(row, time));
    return allocatedItems(row).filter(({ itemId, quantity }) => (quantities[itemId] ?? 0) < quantity)
      .map(({ itemId, name, quantity }) => ({ itemId, name, shortBy: quantity - (quantities[itemId] ?? 0) }));
  }

  function available(items, quantities) {
    return items.every(({ itemId, quantity }) => quantities[itemId] >= quantity);
  }

  function checkout(id) {
    const current = selectCheckout.get(id);
    if (!current) throw new OperationError(404, 'Nie znaleziono blokady.');
    return current;
  }

  function transaction(operation, { readOnly = false } = {}) {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function resumeState(session, time, { rawItems = false } = {}) {
    const row = checkout(session.current_checkout_id);
    const payment = checkoutPayment.get(row.id);
    const summary = describeCheckout(row, time, payment);
    const { shop, settings } = management.publicShop(row.shop_id);
    const { language } = summary;
    const draft = JSON.parse(session.draft);
    const view = { checkout: summary, draft, shop: renterShop(shop, language) };
    if (['payment', 'expired'].includes(summary.status) && payment && (payments.processing(payment) || isPaymentVerified(payment, row.shop_id))) {
      return { ...view, checkout: { ...summary, status: 'processing' } };
    }
    if (summary.status !== 'expired') return view;
    if (!shopLanguages(shop).includes(language)) {
      return { ...view, checkout: { ...summary, status: 'unavailable', reason: withdrawnTerms } };
    }
    const calendar = bookingCalendar(settings, time);
    const slot = calendar.selection(summary.pickupAt, summary.returnAt);
    const inventory = management.inventory(row.shop_id);
    const selected = savedItems(row);
    const quantities = slot && availability(row.shop_id, inventory, time, settings.turnaroundBufferMinutes)(slot);
    if (!slot || !available(selected, quantities)) {
      const reason = language === 'en' ? 'The selected time or equipment is no longer available.'
        : 'Wybrany termin lub sprzęt nie jest już dostępny.';
      return { ...view, checkout: { ...summary, status: 'unavailable', reason } };
    }
    const items = selectionItems(selected, undefined, inventory);
    const cart = pricingForPickup(calendar, slot.pickupAt, inventory).cart(slot.returnAt, items);
    const total = cart.reduce((sum, item) => sum + item.quantity * item.unitTotal, 0);
    const quoteVersion = createHash('sha256').update(JSON.stringify({ id: row.id, cart })).digest('hex');
    return { ...view, checkout: { ...summary, items: rawItems ? cart : cart.map((item) => renterItem(item, language)),
      total, quoteVersion, status: 'reconfirm' } };
  }

  function pickupAssignment(row) {
    return row.assigned_items ? {
      items: JSON.parse(row.assigned_items),
      assignedBy: row.assigned_by,
      assignedAt: new Date(row.assigned_at).toISOString(),
    } : null;
  }

  function equipmentReturn(row) {
    return row.returned_at === null ? null : {
      returnedAt: new Date(row.returned_at).toISOString(),
      returnedBy: row.returned_by,
    };
  }

  function staffBooking(actor, shopId, bookingId) {
    management.accessible(actor, shopId);
    const row = selectStaffBooking.get(shopId, bookingId);
    if (!row) throw new OperationError(404, 'Nie znaleziono rezerwacji.');
    return amendedBooking(row);
  }

  function canAssignUnits(row, time) {
    return row.status === 'confirmed' && !row.assigned_items && row.pickup_at <= time && time < row.return_at;
  }

  function riderHeights(row) {
    return row.rider_heights ? JSON.parse(row.rider_heights) : [row.rider_height];
  }

  function checkPickupAmendment(actor, shopId, id) {
    if (!management.accessible(actor, shopId).canRefund) {
      throw new OperationError(403, 'Ta operacja wymaga uprawnień do zwrotów.');
    }
    return staffBooking(actor, shopId, id);
  }

  function allocationSources(row) {
    const saved = readAllocationSources.get(row.booking_id);
    return saved ? JSON.parse(saved.entries) : inferAllocationSources(savedItems(row), allocatedItems(row));
  }

  function pickupAmendmentPreview(row, input, time) {
    if (!canAssignUnits(row, time)) {
      throw new OperationError(409, 'Skład można zmniejszyć przy odbiorze, przed wydaniem sprzętu.');
    }
    const allocations = row.allocated_items ? allocationSources(row) : undefined;
    if (allocations === null) {
      throw new OperationError(409, 'Nie można ustalić opłaconych kategorii dla istniejących zamienników.');
    }
    const { remaining, eligibleCharges, removedItems } = amountForRemoval(savedItems(row), input.removedItems, row.pickup_at);
    const { amount, charges } = selectedRefund(eligibleCharges, input.charges ?? []);
    const allocation = allocations && removeAllocations(allocations, removedItems, allocatedItems(row));
    return {
      revision: row.amendment_revision ?? 0, substitutionRevision: row.revision ?? 0,
      remaining, eligibleCharges, removedItems, amount, charges,
      ...(allocation && { releasedItems: allocation.released }),
    };
  }

  function canChangeBooking(row, time) {
    return row.status === 'confirmed' && !row.assigned_items && time < row.pickup_at;
  }

  function bookingChangePreview(row, input, time) {
    if (!canChangeBooking(row, time)) {
      throw new OperationError(409, 'Termin lub skład można zmienić przed planowanym odbiorem.');
    }
    const inventory = management.inventory(row.shop_id);
    const { settings } = management.publicShop(row.shop_id);
    const calendar = bookingCalendar(settings, time, staffNoticeMinutes);
    const period = typeof input.returnAt === 'string' && calendar.selection(input.pickupAt, input.returnAt);
    if (!period) throw new OperationError(400, 'Wybierz termin w godzinach pracy punktu i zachowaj wymagane wyprzedzenie.');
    const selection = selectionItems(input.items, undefined, inventory);
    const quantities = availability(row.shop_id, inventory, time, settings.turnaroundBufferMinutes, row.id)(period);
    if (!available(selection, quantities)) {
      throw new OperationError(409, 'Wybrany sprzęt jest już zajęty w tym terminie.');
    }
    const items = pricingForPickup(calendar, period.pickupAt, inventory).cart(period.returnAt, selection);
    const total = items.reduce((sum, item) => sum + item.quantity * item.unitTotal, 0);
    const revision = row.amendment_revision ?? 0;
    const state = { items, pickupAt: input.pickupAt, returnAt: input.returnAt };
    const quoteVersion = createHash('sha256').update(JSON.stringify({ revision, ...state })).digest('hex');
    return { ...state, total, revision, quoteVersion, priceDifference: total - row.total, canApprove: total === row.total };
  }

  function persistHold({ shopId, pickupAt, returnAt, total, items }, time, {
    requestId, channel, language, deadline, phone = null,
  }) {
    const id = randomUUID();
    const firstBike = items.find(({ kind }) => kind === 'bike').itemId;
    insertCheckout.run(
      id, requestId ?? null, shopId, firstBike, pickupAt, returnAt, total, deadline ?? (time + holdDuration), phone,
    );
    insertCart.run(id, JSON.stringify(items));
    if (language !== 'pl') storeLanguage.run(id, language);
    policies.rememberInitialTerms(id, shopId, channel, language);
    return checkout(id);
  }

  function reserveSelection({ shopId, categoryId, slotId, returnAt, items }, time, {
    requestId, channel = 'widget', excludeCheckoutId, language = 'pl', deadline, phone,
  } = {}) {
    const inventory = management.inventory(shopId);
    const selected = selectionItems(items, categoryId, inventory);
    const { settings } = management.publicShop(shopId);
    const calendar = bookingCalendar(settings, time, channel === 'staff' ? staffNoticeMinutes : undefined);
    const slot = calendar.selection(slotId, returnAt);
    if (!slot) throw new OperationError(400, 'Wybierz termin z aktualnej oferty.');
    const quantitiesFor = availability(shopId, inventory, time, settings.turnaroundBufferMinutes, excludeCheckoutId);
    const quantities = quantitiesFor(slot);
    if (!available(selected, quantities)) {
      if (channel === 'widget') {
        const names = selected
          .filter(({ itemId, quantity }) => (quantities[itemId] ?? 0) < quantity)
          .map(({ itemId }) => renterItem(inventory.find(({ id }) => id === itemId), language).name);
        const error = new OperationError(
          409,
          language === 'en'
            ? 'Selected quantity for: ' + names.join(', ') + ' exceeds availability for this time — reduce quantity.'
            : 'Wybrana liczba sztuk dla: ' + names.join(', ') + ' przekracza dostępność w tym terminie — zmniejsz ilość.',
        );
        if (language === 'en') error.language = 'en';
        throw error;
      }
      throw new OperationError(409, 'Wybrany sprzęt jest już zajęty w tym terminie.');
    }
    const cart = pricingForPickup(calendar, slot.pickupAt, inventory).cart(slot.returnAt, selected);
    const total = cart.reduce((sum, item) => sum + item.quantity * item.unitTotal, 0);
    return persistHold({ shopId, ...slot, total, items: cart }, time, { requestId, channel, language, deadline, phone });
  }

  function staffPaymentLink(shopId, id) {
    const row = selectCheckout.get(id);
    const link = assisted.get(id);
    if (row?.shop_id !== shopId || !link) throw new OperationError(404, 'Nie znaleziono linku do płatności.');
    return { row, link };
  }

  function requireReplaceable(row) {
    if (!['held', 'payment'].includes(row.status)) {
      throw new OperationError(409, 'Tego linku nie można już podmienić.');
    }
  }

  function verifyRetriedSelection(row, { shopId, categoryId, slotId, returnAt, items }) {
    const selected = selectionItems(items, categoryId, management.inventory(shopId));
    if (row.shop_id !== shopId || !sameItems(selected, savedItems(row)) ||
        new Date(row.pickup_at).toISOString() !== slotId ||
        (returnAt !== undefined && new Date(row.return_at).toISOString() !== returnAt)) {
      throw new OperationError(409, 'Ta próba dotyczy innego wyboru.');
    }
  }

  function validateRequestId(requestId) {
    if (requestId !== undefined && (typeof requestId !== 'string' || !uuid.test(requestId))) {
      throw new OperationError(400, 'Nieprawidłowy identyfikator próby.');
    }
  }

  function offer(shopId, pickupAt, { channel = 'widget', language = 'pl', excludeCheckoutId } = {}) {
    const time = now();
    const { shop: selectedShop, settings, partnerId } = management.publicShop(shopId);
    validateLanguage(selectedShop, language);
    const calendar = bookingCalendar(settings, time, channel === 'staff' ? staffNoticeMinutes : undefined);
    const inventory = management.inventory(selectedShop.id);
    const excludedRow = excludeCheckoutId && uuid.test(excludeCheckoutId) ? selectCheckout.get(excludeCheckoutId) : null;
    const validExcludeId = channel === 'staff'
      ? excludeCheckoutId
      : (excludedRow &&
         !assisted.get(excludedRow.id) &&
         excludedRow.status === 'held' &&
         excludedRow.deadline > time &&
         management.publicShop(excludedRow.shop_id).partnerId === partnerId
        ? excludedRow.id
        : undefined);
    const quantitiesFor = availability(selectedShop.id, inventory, time, settings.turnaroundBufferMinutes, validExcludeId);
    const bikes = inventory.filter(({ kind }) => kind === 'bike');
    const withAvailability = (slot) => slot && { ...slot, availableQuantities: quantitiesFor(slot) };
    const hasBike = (slot) => slot && bikes.some(({ id }) => slot.availableQuantities[id] > 0);
    const slots = [];
    if (pickupAt === undefined) {
      for (const pickup of calendar.pickups()) {
        const preview = calendar.preview(pickup);
        const slot = withAvailability(preview);
        if (hasBike(slot)) slots.push(slot);
        else if (preview) {
          const shortest = withAvailability(calendar.returnsFor(preview.id).next().value);
          if (hasBike(shortest)) slots.push(shortest);
        }
      }
    } else {
      for (const period of calendar.returnsFor(pickupAt)) {
        const slot = withAvailability(period);
        if (!hasBike(slot)) break;
        slots.push(slot);
      }
    }
    const { terms, termsVersion, policy } = policies.quote(selectedShop.id, channel, language);
    let pricing;
    let quotedPickup;
    const equipment = inventory.map((item) => (
      channel === 'widget' ? renterOfferItem(item, language) : renterItem(item, language)
    ));
    return {
      shop: { ...renterShop(selectedShop, language), terms, termsVersion },
      ...(channel === 'widget' && {
        shops: management.publicShops(partnerId, language),
        policy,
        paymentSimulator: usesSimulatorForShop(selectedShop.id),
      }),
      category: { id: category.id, name: equipment.find(({ id }) => id === category.id).name },
      equipment,
      languages: shopLanguages(selectedShop),
      currency: 'PLN',
      slots: slots.map((slot) => {
        if (slot.pickupAt !== quotedPickup) {
          quotedPickup = slot.pickupAt;
          pricing = pricingForPickup(calendar, quotedPickup, inventory);
        }
        const totals = pricing.itemTotals(slot.returnAt);
        const { availableQuantities, ...baseSlot } = slot;
        return {
          ...baseSlot,
          ...(channel === 'staff'
            ? { availableQuantities }
            : { availableItems: Object.fromEntries(Object.entries(availableQuantities).map(([id, qty]) => [id, qty > 0])) }),
          pickupAt: new Date(slot.pickupAt).toISOString(),
          returnAt: new Date(slot.returnAt).toISOString(),
          total: totals[category.id],
          itemTotals: totals,
        };
      }),
    };
  }

  function reconcilePayment(id, time) {
    const payment = payments.get(id);
    const current = checkout(payment.checkout_id);
    const existing = selectBooking.get(id);
    if (existing) return { status: current.status, bookingId: existing.id };
    if (current.status === 'refund_started') return { status: current.status, refundId: payments.refund(id).id };

    const expired = current.deadline <= time;
    if (!isPaymentVerified(payment, current.shop_id)) {
      return { status: checkoutSummary(current, time, undefined, { includePaymentUrl: false }).status };
    }
    resumes.cancelRequest(current.id);
    const startedRefund = payments.refund(id);
    const originalSlot = { pickupAt: current.pickup_at, returnAt: current.return_at };
    const canConfirm = () => {
      const { settings } = management.publicShop(current.shop_id);
      const inventory = management.inventory(current.shop_id);
      const quantitiesFor = availability(current.shop_id, inventory, time, settings.turnaroundBufferMinutes, current.id);
      return available(savedItems(current), quantitiesFor(originalSlot));
    };
    if (startedRefund || current.status === 'replaced' || (expired && originalSlot.pickupAt <= time) || !canConfirm()) {
      const refund = startedRefund ?? (payments.verify(id)
        ? payments.startFullRefund(id, time)
        : refunds.start(payment, { key: 'unfulfilled-checkout', amount: payment.total, reason: 'unfulfilled-checkout', time }));
      refundCheckout.run(current.id);
      const english = languageOf(current) === 'en';
      const subject = english ? 'Booking payment refund' : 'Zwrot płatności za rezerwację';
      const content = english ? 'We cannot fulfil your booking. We have initiated a full refund.'
        : 'Nie możemy zrealizować Twojej rezerwacji. Zleciliśmy pełny zwrot płatności.';
      insertFailureMessage.run(id, current.email, subject, content);
      if (shouldEnqueueForShop(current.shop_id)) {
        emailOutbox.enqueueMessage({ key: `full-refund/${id}`, recipient: current.email, subject, content, usefulUntil: Number.MAX_SAFE_INTEGER });
      }
      return { status: 'refund_started', refundId: refund.id };
    }

    const bookingId = randomUUID();
    insertBooking.run(bookingId, current.id, id, time);
    verifyPayment.run(id);
    confirmCheckout.run(current.id);
    const demo = isDemoShop(current.shop_id);
    const bookingUrl = cancellations.createPrivateUrl(bookingId);
    const english = languageOf(current) === 'en';
    const prefix = english ? 'We confirmed booking ' + bookingId + '.\nBooking details and cancellation: '
      : 'Potwierdziliśmy rezerwację ' + bookingId + '.\nSzczegóły i anulowanie rezerwacji: ';
    const emailContent = prefix + bookingUrl;
    const storedContent = demo ? emailContent : (
      english ? 'We confirmed booking ' + bookingId + '. We sent the booking details and private link to your email address.'
        : 'Potwierdziliśmy rezerwację ' + bookingId + '. Szczegóły i prywatny link wysłaliśmy na Twój adres e-mail.'
    );
    const subject = english ? 'Booking confirmation' : 'Potwierdzenie rezerwacji';
    insertMessage.run(bookingId, current.email, subject, storedContent);
    if (shouldEnqueueForShop(current.shop_id)) {
      emailOutbox.enqueue({ bookingId, recipient: current.email, subject, content: emailContent, usefulUntil: current.return_at });
    }
    return { status: 'confirmed', bookingId };
  }

  const paymentFinances = openPaymentFinances(db, refunds);
  const activeRefundCasesFor = (shopId) => refunds.cases.list([shopId], { activeOnly: true });
  const ownerPayments = openOwnerPayments({ management, paymentFinances, activeRefundCasesFor, now });
  const ownerDashboard = openOwnerDashboard({
    management, paymentFinances, now,
    bookingsFor: (shopId) => listBookings.all(shopId).map((saved) => {
      const row = amendedBooking(saved);
      return {
        id: row.booking_id, status: row.status,
        channel: assisted.get(row.id) ? 'staff' : 'widget',
        pickupAt: row.pickup_at, returnAt: row.return_at,
        assigned: Boolean(row.assigned_items), returned: row.returned_at !== null,
        items: allocatedItems(row),
      };
    }),
  });

  function ownerDayBookings(shopId, time) {
    let stock;
    return listBookings.all(shopId).map((saved) => {
      const row = amendedBooking(saved);
      const atRiskItems = time !== undefined && row.pickup_at > time && row.status === 'confirmed' && !row.assigned_items
        ? riskItems(row, time, stock ??= confirmedStock(shopId, time)) : [];
      return {
        id: row.booking_id, status: row.status, pickupAt: row.pickup_at, returnAt: row.return_at,
        pickedUpAt: row.assigned_at, returnedAt: row.returned_at, atRiskItems,
        closedAt: () => cancellations.recordedAt(row.booking_id),
        scheduleHistory: () => row.amendment_revision ? amendments.scheduleHistory(saved) : null,
        renter: { email: row.email || null, phone: row.phone || null },
        items: allocatedItems(row).map(({ kind, name, quantity }) => ({ kind, name, quantity })),
      };
    });
  }

  const ownerDay = openOwnerDay({ management, activeRefundCasesFor, now, bookingsFor: ownerDayBookings });
  const ownerShops = openOwnerShops({ management, paymentFinances, now, bookingsFor: ownerDayBookings });

  function startPaymentForCheckout(id, input) {
    const time = now();
    flushResumes(time);
    const current = checkout(id);
    const payment = checkoutPayment.get(id);
    const withPaymentId = (summary, paymentId) => (
      !stripe?.active && !usesSimulatorForShop(current.shop_id) && paymentId && current.status !== 'replaced'
        ? { ...summary, paymentId }
        : summary
    );
    if (['confirmed', 'cancelled', 'no_show', 'refund_started', 'replaced'].includes(current.status)) {
      return describeCheckout(current, time, payment);
    }
    if (current.deadline <= time) throw new OperationError(409, 'Blokada wygasła. Wybierz termin ponownie.');
    if (payment) return withPaymentId(describeCheckout(current, time, payment), payment.id);

    const link = assisted.get(current.id);
    const staffContact = link && { email: link.recipient, phone: current.phone };
    const count = bikeCount(current);
    const { email, phone, riderHeights } = renterDetails(input, count, staffContact);
    const terms = policies.accept(current, input.termsVersion, link ? 'staff' : 'widget', languageOf(current));
    const paymentId = randomUUID();
    payments.create(paymentId, id);
    startPayment.run(link ? current.deadline : time + holdDuration, email, phone, riderHeights[0], terms, time, id);
    recordHeights.run(JSON.stringify(riderHeights), id);
    if (!link) {
      if (input.requestResumeLink === true) {
        resumes.schedule(id, { ...input, email, phone, riderHeights }, count);
        scheduleResumeFlush();
      } else {
        resumes.cancelRequest(id);
        resumes.save(id, { ...input, email, phone, riderHeights }, count);
      }
    }
    return withPaymentId(describeCheckout(checkout(id), time, checkoutPayment.get(id)), paymentId);
  }

  return {
    ownerDay: (actor, shopId, date, detail) => transaction(() => ownerDay(actor, shopId, date, detail), { readOnly: true }),
    ownerShops: (actor) => transaction(() => ownerShops(actor), { readOnly: true }),
    refundCases: refunds.cases,
    ownerPayments: (actor, shopId) => transaction(() => ownerPayments(actor, shopId), { readOnly: true }),
    ownerDashboard: (actor, filters) => transaction(() => ownerDashboard(actor, filters), { readOnly: true }),
    management,
    cancellationPolicy: (actor, input) => transaction(() => policies.settings(actor, input)),
    renterBooking: cancellations.renterView,
    cancelRenterBooking: (token, input) => transaction(() => cancellations.renterCancel(token, input)),
    cancelPartnerBooking: (actor, id) => transaction(() => cancellations.partnerCancel(actor, id)),
    bookingRefunds: cancellations.staffRefunds,
    markNoShow: (actor, shopId, id) => transaction(() => cancellations.markNoShow(actor, shopId, id)),
    previewPickupAmendment(actor, shopId, id, input) {
      return pickupAmendmentPreview(checkPickupAmendment(actor, shopId, id), input, now());
    },
    approvePickupAmendment(actor, shopId, id, input) {
      return transaction(() => {
        const row = checkPickupAmendment(actor, shopId, id);
        const { revision, expectedRefund, renterAgreed, removedItems, charges, substitutionRevision = 0 } = input;
        const request = {
          removedItems: removedItems?.map?.((item) => [item?.itemId, item?.quantity]),
          charges: charges?.map?.((charge) => [charge?.id, charge?.quantity]),
          expectedRefund, renterAgreed, substitutionRevision,
        };
        const previous = amendments.replay(row, actor, revision, request);
        if (previous) return previous;
        const time = now();
        const draft = pickupAmendmentPreview(row, input, time);
        if (revision !== draft.revision || substitutionRevision !== draft.substitutionRevision || expectedRefund !== draft.amount) {
          throw new OperationError(409, 'Skład lub kwota zwrotu się zmieniły. Sprawdź aktualny podgląd.');
        }
        if (renterAgreed !== true) throw new OperationError(400, 'Potwierdź uzgodnienie z klientem.');
        const heights = riderHeights(row);
        let offset = 0;
        const keptHeights = [];
        for (const item of savedItems(row).filter(({ kind }) => kind === 'bike')) {
          const kept = draft.remaining.find(({ itemId }) => itemId === item.itemId)?.quantity ?? 0;
          keptHeights.push(...heights.slice(offset, offset + kept));
          offset += item.quantity;
        }
        const state = {
          items: draft.remaining, riderHeights: keptHeights,
          pickupAt: new Date(row.pickup_at).toISOString(), returnAt: new Date(row.return_at).toISOString(),
        };
        if (row.allocated_items) {
          const allocation = removeAllocations(allocationSources(row), draft.removedItems, allocatedItems(row));
          saveSubstitution.run(id, actor.username, time, JSON.stringify(allocation.remaining));
          saveAllocationSources.run(id, JSON.stringify(allocation.remainingSources));
        }
        const result = {
          type: 'pickup-removal', removedItems: draft.removedItems, charges: draft.charges,
          ...(draft.releasedItems && { releasedItems: draft.releasedItems }),
        };
        const approved = amendments.approve(row, actor, time, revision, request, state, result, payments.get(row.payment_id), draft.amount);
        auditLog.record({
          actorRole: actor.role,
          actorPartnerId: actor.partnerId,
          actorUsername: actor.username,
          ip: actor.ip ?? null,
          action: 'booking.pickup_amendment_approved',
          targetType: 'booking',
          targetId: id,
          partnerId: actor.partnerId,
          shopId,
          details: {
            amendmentId: approved.id,
            revision: approved.revision,
            refundAmount: draft.amount,
            removedItems: draft.removedItems.map(({ itemId, quantity }) => ({ itemId, quantity })),
          },
        });
        return approved;
      });
    },
    previewBookingChange(actor, shopId, id, input) {
      return bookingChangePreview(staffBooking(actor, shopId, id), input, now());
    },
    approveBookingChange(actor, shopId, id, input) {
      return transaction(() => {
        const row = staffBooking(actor, shopId, id);
        const { revision, quoteVersion, renterAgreed } = input;
        const request = {
          pickupAt: input.pickupAt, returnAt: input.returnAt,
          items: input.items?.map?.((item) => [item?.itemId, item?.quantity]),
          riderHeights: input.riderHeights, quoteVersion, renterAgreed,
        };
        const previous = amendments.replay(row, actor, revision, request);
        if (previous) return previous;

        const time = now();
        const draft = bookingChangePreview(row, input, time);
        if (revision !== draft.revision || quoteVersion !== draft.quoteVersion || !draft.canApprove) {
          throw new OperationError(409, 'Zapis wymaga aktualnego podglądu i ceny zgodnej z przedpłatą.');
        }
        if (renterAgreed !== true) throw new OperationError(400, 'Potwierdź uzgodnienie z klientem.');
        const heights = input.riderHeights ?? riderHeights(row);
        const required = draft.items.filter(({ kind }) => kind === 'bike').reduce((sum, { quantity }) => sum + quantity, 0);
        if (!Array.isArray(heights) || heights.length !== required ||
            heights.some((height) => !Number.isInteger(height) || height < 50 || height > 250)) {
          throw new OperationError(400, 'Podaj jeden wzrost w centymetrach dla każdego roweru (50–250).');
        }
        const { items, pickupAt, returnAt } = draft;
        const state = { items, pickupAt, returnAt, riderHeights: heights };
        clearSubstitution.run(id);
        clearAllocationSources.run(id);
        const approved = amendments.approve(row, actor, time, revision, request, state, { type: 'booking-change', pickupAt, returnAt, items });
        auditLog.record({
          actorRole: actor.role,
          actorPartnerId: actor.partnerId,
          actorUsername: actor.username,
          ip: actor.ip ?? null,
          action: 'booking.change_approved',
          targetType: 'booking',
          targetId: id,
          partnerId: actor.partnerId,
          shopId,
          details: { amendmentId: approved.id, revision: approved.revision, pickupAt, returnAt },
        });
        return approved;
      });
    },
    simulateRefundResolution(id, input) {
      return transaction(() => {
        requireSimulatorRefund(id);
        const time = now();
        const refund = refunds.resolve(id, input.status, time);
        if (refund.status === 'failed') cancellations.coverFailedRefund(refund, time);
        return refund;
      });
    },
    widgets: openWidgets(db, { transaction, auditLog }),
    staffOffer(actor, shopId, pickupAt, replacingId) {
      management.accessible(actor, shopId);
      if (replacingId) requireReplaceable(staffPaymentLink(shopId, replacingId).row);
      return offer(shopId, pickupAt, { channel: 'staff', excludeCheckoutId: replacingId });
    },
    staffPaymentLinks(actor, shopId) {
      management.accessible(actor, shopId);
      const time = now();
      const includePaymentUrl = usesSimulatorForShop(shopId);
      return pendingStaffLinks.all(shopId, time).map((row) => ({
        ...checkoutSummary(row, time, undefined, { includePaymentUrl }),
        email: row.recipient, phone: row.phone, language: row.language,
      }));
    },
    sendStaffPaymentLink(actor, shopId, input, replacingId) {
      return transaction(() => {
        management.accessible(actor, shopId);
        const original = replacingId && staffPaymentLink(shopId, replacingId);
        const { requestId, language = original?.link.language ?? 'pl' } = input;
        validateRequestId(requestId);
        const email = renterEmail(input.email);
        const phone = renterPhone(input.phone, false);
        const time = now();
        const operation = replacingId ? 'staff-replace:' + replacingId : 'staff';
        const key = requestId && operation + ':' + actor.username + ':' + requestId;
        const selection = { ...input, shopId };
        const demo = isDemoShop(shopId);
        const includePaymentUrl = usesSimulatorForShop(shopId);
        const retry = key && selectRetry.get(key);
        if (retry) {
          verifyRetriedSelection(retry, selection);
          const link = assisted.get(retry.id);
          if (link.recipient !== email || link.language !== language) {
            throw new OperationError(409, 'Ta próba dotyczy innego odbiorcy lub języka.');
          }
          if ((retry.phone || null) !== phone) {
            throw new OperationError(409, 'Ta próba dotyczy innego numeru telefonu.');
          }
          return assisted.delivery(describeCheckout(retry, time, checkoutPayment.get(retry.id)), demo);
        }
        if (original) requireReplaceable(original.row);
        assisted.validateLanguage(shopId, language);
        const row = reserveSelection(selection, time, {
          requestId: key, channel: 'staff', excludeCheckoutId: replacingId, language, phone,
        });
        const { shop } = management.publicShop(shopId);
        const summary = checkoutSummary(row, time, undefined, { includePaymentUrl });
        const { emailContent } = assisted.enqueue(actor, summary, shop, email, language, demo);
        const { message } = assisted.delivery(summary, demo);
        if (shouldEnqueueForShop(shopId)) {
          emailOutbox.enqueueMessage({
            key: `staff-payment-link/${row.id}`, recipient: message.to, subject: message.subject,
            content: emailContent, usefulUntil: row.deadline,
          });
        }
        if (original) replaceCheckout.run(replacingId);
        return assisted.delivery(describeCheckout(row, time), demo);
      });
    },
    staffCheckout(token) {
      const link = assisted.byToken(token);
      if (!link) throw new OperationError(404, 'Nie znaleziono linku do płatności.');
      const row = checkout(link.checkout_id);
      const { shop } = management.publicShop(row.shop_id);
      return { ...describeCheckout(row, now(), checkoutPayment.get(row.id)), shop: renterShop(shop, languageOf(row)) };
    },
    offer,
    hold(selection, { onBeforeNewHold, onNewHold } = {}) {
      const { shopId, requestId, replaceCheckoutId, language = 'pl' } = selection;
      validateRequestId(requestId);
      if (replaceCheckoutId !== undefined) validateRequestId(replaceCheckoutId);
      if (typeof shopId !== 'string') throw new OperationError(400, 'Wybierz punkt i termin z aktualnej oferty.');
      const result = transaction(() => {
        const time = now();
        const retry = requestId && selectRetry.get(requestId);
        if (retry) {
          verifyRetriedSelection(retry, selection);
          if (languageOf(retry) !== language) throw new OperationError(409, 'Ta próba dotyczy innego języka.');
          return { checkout: describeCheckout(retry, time, checkoutPayment.get(retry.id)), created: false };
        }
        onBeforeNewHold?.();
        const targetPartner = management.publicShop(shopId).partnerId;
        validateLanguage(management.publicShop(shopId).shop, language);
        const previous = replaceCheckoutId ? selectCheckout.get(replaceCheckoutId) : null;
        const canReplace = Boolean(
          previous &&
          !assisted.get(previous.id) &&
          previous.status === 'held' &&
          previous.deadline > time &&
          management.publicShop(previous.shop_id).partnerId === targetPartner,
        );
        const created = reserveSelection(selection, time, {
          requestId,
          language,
          excludeCheckoutId: canReplace ? previous.id : undefined,
          deadline: canReplace ? previous.deadline : undefined,
        });
        if (canReplace) {
          replaceCheckout.run(previous.id);
          resumes.replaceIfCurrent(previous.id, created.id);
        }
        return { checkout: describeCheckout(created, time), created: true };
      });
      if (result.created) onNewHold?.();
      return result.checkout;
    },
    checkout(id) {
      return transaction(() => {
        const time = now();
        flushResumes(time);
        return describeCheckout(checkout(id), time, checkoutPayment.get(id));
      });
    },
    issueResumeLink() {
      throw new OperationError(409, 'Link do dokończenia rezerwacji wysyła się automatycznie po nieopłaconym oknie płatności.');
    },
    resumeMessage(id) {
      return transaction(() => {
        flushResumes(now());
        const current = checkout(id);
        if (!isDemoShop(current.shop_id)) {
          throw new OperationError(403, 'Podgląd wiadomości jest dostępny wyłącznie w trybie pokazowym.');
        }
        const message = resumes.messageFor(id);
        if (!message) throw new OperationError(404, 'Brak wysłanego linku do dokończenia rezerwacji.');
        return message;
      });
    },
    resumeCheckout(token) {
      return transaction(() => {
        const time = now();
        flushResumes(time);
        return resumeState(resumes.read(token, time), time);
      });
    },
    confirmResumedSelection(token, { quoteVersion }) {
      return transaction(() => {
        const time = now();
        flushResumes(time);
        const session = resumes.read(token, time);
        const view = resumeState(session, time, { rawItems: true });
        const current = view.checkout;
        if (current.status === 'held') return view;
        if (current.status !== 'reconfirm' || quoteVersion !== current.quoteVersion) {
          throw new OperationError(409, 'Dostępność lub cena uległa zmianie. Sprawdź aktualną ofertę.');
        }
        const row = persistHold({
          ...current, pickupAt: Date.parse(current.pickupAt), returnAt: Date.parse(current.returnAt),
        }, time, { channel: 'widget', language: current.language });
        replaceCheckout.run(current.id);
        resumes.replace(session.id, row.id);
        return resumeState(resumes.read(token, time), time);
      });
    },
    saveResumeDraft(id, input) {
      return transaction(() => {
        const current = checkout(id);
        if (assisted.get(id) || current.status !== 'held' || current.deadline <= now()) return { saved: false };
        resumes.save(id, input, bikeCount(current));
        return { saved: true };
      });
    },
    startPayment(id, input) {
      return transaction(() => {
        const current = checkout(id);
        if (assisted.get(id) && !isDemoShop(current.shop_id)) {
          throw new OperationError(404, 'Nie znaleziono blokady.');
        }
        return startPaymentForCheckout(id, input);
      });
    },
    startStaffPayment(token, input) {
      return transaction(() => {
        const link = assisted.byToken(token);
        if (!link) throw new OperationError(404, 'Nie znaleziono linku do płatności.');
        return startPaymentForCheckout(link.checkout_id, input);
      });
    },
    checkSimulatorPayment(id) {
      requireSimulatorPayment(id);
    },
    stripe: payments.stripe,
    paymentSession(id, provider = 'simulator') {
      return transaction(() => {
        const payment = provider === 'simulator' ? requireSimulatorPayment(id) : payments.get(id, provider);
        const current = checkout(payment.checkout_id);
        const time = now();
        flushResumes(time);
        const refund = payments.refund(id, provider);
        const checkoutUrl = assisted.get(current.id) ? assisted.demoCheckoutUrl(current.id) : undefined;
        return {
          status: describeCheckout(current, time).status,
          total: current.total,
          language: languageOf(current),
          currency: 'PLN',
          expiresAt: new Date(current.deadline).toISOString(),
          serverTime: new Date(time).toISOString(),
          ...(checkoutUrl && { checkoutUrl }),
          ...(refund && { refund }),
        };
      });
    },
    simulatePayment(id, input) {
      return transaction(() => {
        requireSimulatorPayment(id);
        return payments.pay(id, now(), input);
      });
    },
    completeSimulatedPayment(id) {
      return transaction(() => {
        requireSimulatorPayment(id);
        const time = now();
        payments.pay(id, time, {});
        return reconcilePayment(id, time);
      });
    },
    simulateRefund(id) {
      return transaction(() => {
        requireSimulatorPayment(id);
        return payments.startFullRefund(id, now());
      });
    },
    reconcilePayment(id) {
      if (typeof id !== 'string' || !uuid.test(id)) {
        throw new OperationError(400, 'Nieprawidłowy identyfikator płatności.');
      }
      return transaction(() => {
        payments.get(id, 'simulator');
        return reconcilePayment(id, now());
      });
    },
    flushEmail: () => { transaction(() => flushResumes(now())); return emailOutbox.flush(); },
    reviewEmailAttempts: () => emailOutbox.review(),
    acceptEmailAttempt: (id, evidence, { ip = null } = {}) => transaction(() => {
      if (!emailOutbox.accept(id, evidence)) return false;
      auditLog.record({
        actorRole: 'operator',
        ip,
        action: 'operator.email_attempt_accepted',
        targetType: 'email_attempt',
        targetId: id,
        partnerId: emailKeyPartnerId(id),
        details: { evidence },
      });
      return true;
    }),
    queryAuditLog: (filters) => auditLog.query(filters),
    auditLoginRateLimited({ partnerId, username, ip = null, ipLimited, accountLimited, retryAfterSeconds }) {
      const safePartnerId = safeAuditIdentifier(partnerId);
      const safeUsername = safeAuditIdentifier(username);
      auditLog.record({
        actorRole: 'anonymous',
        ip,
        action: 'auth.login.rate_limited',
        targetType: 'account',
        targetId: safeUsername,
        partnerId: safePartnerId,
        details: {
          ...(safePartnerId && { partnerId: safePartnerId }),
          ...(safeUsername && { username: safeUsername }),
          ipLimited,
          accountLimited,
          retryAfterSeconds,
        },
      });
    },
    confirmation(id) {
      const message = selectMessage.get(id);
      if (!message) throw new OperationError(404, 'Brak potwierdzenia rezerwacji.');
      const current = checkout(id);
      if (!isDemoShop(current.shop_id)) {
        return { bookingId: message.bookingId, to: message.to, emailSent: true };
      }
      const bookingUrl = message.content.match(/\/booking\/[A-Za-z0-9_-]{43}/)?.[0];
      return { ...message, bookingUrl };
    },
    paymentFailure(id) {
      const message = selectFailureMessage.get(id);
      if (!message) throw new OperationError(404, 'Brak informacji o zwrocie płatności.');
      return message;
    },
    assignPickup(actor, shopId, bookingId, input) {
      return transaction(() => {
        const row = staffBooking(actor, shopId, bookingId);
        const bikes = allocatedItems(row).filter(({ kind }) => kind === 'bike');
        const invalid = () => new OperationError(400, 'Wpisz różne oznaczenia wszystkich wydawanych rowerów (do 60 znaków).');
        if (!Array.isArray(input.items) || input.items.length !== bikes.length) throw invalid();
        const seen = new Set();
        const items = bikes.map(({ itemId, quantity }) => {
          const units = input.items.find((entry) => entry?.itemId === itemId)?.units;
          if (!Array.isArray(units) || units.length !== quantity) throw invalid();
          return {
            itemId,
            units: units.map((label) => {
              const unit = typeof label === 'string' ? label.trim() : '';
              const key = unit.toLowerCase();
              if (!unit || unit.length > 60 || seen.has(key)) throw invalid();
              seen.add(key);
              return unit;
            }),
          };
        });
        const encoded = JSON.stringify(items);
        if (row.assigned_items === encoded) return pickupAssignment(row);
        const time = now();
        if (!canAssignUnits(row, time)) {
          throw new OperationError(409, 'Rowery można przydzielić przy odbiorze, przed terminem zwrotu.');
        }
        const active = openAssignments.all(shopId).map(amendedBooking);
        const labels = new Set(active.flatMap(({ assigned_items }) =>
          JSON.parse(assigned_items).flatMap(({ units }) => units.map((unit) => unit.toLowerCase()))));
        const inventory = management.inventory(shopId);
        const physicalClaims = active.map((rental) => ({ ...commitment(rental, time), returnAt: Infinity }));
        const freeNow = stockForPeriod(inventory, physicalClaims)({ pickupAt: time, returnAt: time + 1 });
        if (!available(allocatedItems(row), freeNow) || [...seen].some((label) => labels.has(label))) {
          throw new OperationError(409, 'Sprzęt jest niedostępny lub nadal znajduje się u innego klienta.');
        }
        recordAssignment.run(bookingId, actor.username, time, encoded);
        return pickupAssignment(selectStaffBooking.get(shopId, bookingId));
      });
    },
    substituteEquipment(actor, shopId, bookingId, { fromItemId, toItemId, quantity, revision }) {
      return transaction(() => {
        const row = staffBooking(actor, shopId, bookingId);
        const time = now();
        if (revision !== (row.revision ?? 0)) {
          throw new OperationError(409, 'Rezerwacja została zmieniona. Odśwież szczegóły przed zmianą sprzętu.');
        }
        const current = allocatedItems(row);
        const stock = confirmedStock(shopId, time);
        const { inventory, bufferMinutes } = stock;
        const original = current.find(({ itemId }) => itemId === fromItemId);
        const substitute = inventory.find(({ id }) => id === toItemId);
        if (!original || !substitute || original.kind !== substitute.kind || fromItemId === toItemId ||
            !Number.isInteger(quantity) || quantity < 1 || quantity > original.quantity) {
          throw new OperationError(400, 'Wybierz zamiennik tego samego rodzaju i prawidłową liczbę sztuk.');
        }
        if (!riskItems(row, time, stock).some(({ itemId }) => itemId === fromItemId)) {
          throw new OperationError(409, 'Zamiennik można uzgodnić dla zagrożonej pozycji przed wydaniem sprzętu.');
        }

        const counts = new Map(current.map(({ itemId, quantity }) => [itemId, quantity]));
        counts.set(fromItemId, original.quantity - quantity);
        counts.set(toItemId, (counts.get(toItemId) ?? 0) + quantity);
        const quantities = availability(shopId, inventory, time, bufferMinutes, row.id)(remainingPeriod(row, time));
        if (quantities[toItemId] < counts.get(toItemId)) {
          throw new OperationError(409, 'Wybrany zamiennik jest już zajęty w tym terminie.');
        }
        const items = inventory.filter(({ id }) => counts.get(id) > 0)
          .map(({ id: itemId, name, kind }) => ({ itemId, name, kind, quantity: counts.get(itemId) }));
        const sources = allocationSources(row);
        if (sources) saveAllocationSources.run(bookingId, JSON.stringify(moveAllocation(sources, fromItemId, toItemId, quantity)));
        saveSubstitution.run(bookingId, actor.username, time, JSON.stringify(items));
        return { allocatedItems: items, substitutionRevision: revision + 1 };
      });
    },
    returnEquipment(actor, shopId, bookingId, { reportExisting = false } = {}) {
      return transaction(() => {
        const row = staffBooking(actor, shopId, bookingId);
        if (row.returned_at !== null) {
          const result = equipmentReturn(row);
          return reportExisting ? { ...result, alreadyReturned: true } : result;
        }
        if (row.status !== 'confirmed' || !row.assigned_items) {
          throw new OperationError(409, 'Zwrot można odnotować po wydaniu sprzętu.');
        }
        recordReturn.run(bookingId, actor.username, now());
        return equipmentReturn(selectStaffBooking.get(shopId, bookingId));
      });
    },
    staffRefundCases(actor) {
      return refunds.cases.list(management.shops(actor).map(({ id }) => id));
    },
    staffRefundCase(actor, caseId) {
      return refunds.cases.detail(caseId, management.shops(actor).map(({ id }) => id));
    },
    staffPendingRefunds(actor) {
      return refunds.cases.listPending(management.shops(actor).map(({ id }) => id));
    },
    updateStaffRefundCase(actor, caseId, action, message) {
      const shopIds = management.shops(actor).map(({ id }) => id);
      return action === 'report'
        ? refunds.cases.report(caseId, shopIds, actor.username, now(), message)
        : refunds.cases.addNote(caseId, shopIds, actor.username, now(), message);
    },
    unfulfilledRefunds(actor, shopId) {
      management.accessible(actor, shopId);
      return db.prepare(`SELECT p.id FROM payments p JOIN checkouts c ON c.id=p.checkout_id
        WHERE c.shop_id=? AND c.status='refund_started'`).all(shopId)
        .map(({ id }) => payments.refund(id)).filter(refund => refund.status !== 'completed');
    },
    staffBookings(actor, shopId) {
      const ids = shopId === undefined ? management.shops(actor).map(({ id }) => id) : [shopId];
      if (shopId !== undefined) management.accessible(actor, shopId);
      const time = now();
      const stock = new Map(ids.map((id) => [id, confirmedStock(id, time)]));
      return ids.flatMap((id) => listBookings.all(id).map(amendedBooking))
        .sort((left, right) => left.pickup_at - right.pickup_at || left.booking_id.localeCompare(right.booking_id))
        .map((row) => ({
          ...describeCheckout(row, time),
          id: row.booking_id,
          categoryName: savedItems(row).find(({ kind }) => kind === 'bike').name,
          ...cancellations.staffSummary(actor, row, time),
          email: row.email,
          phone: row.phone,
          riderHeight: row.rider_height,
          riderHeights: riderHeights(row),
          canChangeBooking: canChangeBooking(row, time),
          canAmendAtPickup: management.accessible(actor, row.shop_id).canRefund && canAssignUnits(row, time) && (!row.allocated_items || allocationSources(row) !== null),
          amendments: amendments.history(row),
          canAssignUnits: canAssignUnits(row, time),
          pickupAssignment: pickupAssignment(row),
          canReturn: row.status === 'confirmed' && Boolean(row.assigned_items) && row.returned_at === null,
          equipmentReturn: equipmentReturn(row),
          overdue: overdue(row, time),
          atRiskItems: riskItems(row, time, stock.get(row.shop_id)),
          allocatedItems: allocatedItems(row),
          substitutionRevision: row.revision ?? 0,
        }));
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      try { await emailOutbox.wait(); } finally { if (db.isOpen) db.close(); }
    },
  };
}
