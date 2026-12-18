import { OperationError } from './operation-error.js';

const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
});

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function operationStatus(bookingStatus, performedAt, scheduledAt, now, awaitingPickup) {
  if (bookingStatus !== 'confirmed') return bookingStatus;
  if (performedAt !== null) return 'completed';
  if (scheduledAt >= now) return 'planned';
  return awaitingPickup ? 'unissued' : 'late';
}

function bySchedule(left, right) {
  return left.scheduledAt.localeCompare(right.scheduledAt)
    || left.bookingId.localeCompare(right.bookingId);
}

export function openOwnerDay({ management, bookingsFor, activeRefundCasesFor, now }) {
  return function ownerDay(actor, shopId, requestedDate) {
    if (actor.role !== 'owner') throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
    const selectedShop = shopId ?? management.shops(actor)[0]?.id ?? null;
    if (selectedShop !== null) management.accessible(actor, selectedShop);
    const time = now();
    const today = dateFormat.format(time);
    if (requestedDate != null && !validDate(requestedDate)) {
      throw new OperationError(400, 'Podaj prawidłową datę.');
    }

    const bookings = selectedShop === null ? [] : bookingsFor(selectedShop, time);
    let firstPickup = Infinity;
    let lastReturn = -Infinity;
    for (const { pickupAt, returnAt } of bookings) {
      firstPickup = Math.min(firstPickup, pickupAt);
      lastReturn = Math.max(lastReturn, returnAt);
    }
    const minDate = bookings.length ? dateFormat.format(firstPickup) : null;
    const maxDate = bookings.length ? dateFormat.format(lastReturn) : null;
    const date = minDate && requestedDate >= minDate && requestedDate <= maxDate ? requestedDate : today;
    const counts = { plannedPickups: 0, plannedReturns: 0, latePickups: 0, lateReturns: 0 };
    const operations = [];
    const overdueOperations = [];
    const atRiskBookings = [];

    for (const booking of bookings) {
      const { id, status: bookingStatus, pickupAt, returnAt, pickedUpAt, returnedAt, items, renter, atRiskItems } = booking;
      const pickupDate = dateFormat.format(pickupAt);
      const returnDate = dateFormat.format(returnAt);
      let history;
      for (const [type, scheduledDate, scheduledAt, performedAt, awaitingPickup] of [
        ['pickup', pickupDate, pickupAt, pickedUpAt, false],
        ['return', returnDate, returnAt, returnedAt, pickedUpAt === null],
      ]) {
        const status = operationStatus(bookingStatus, performedAt, scheduledAt, time, awaitingPickup);
        const isAtRisk = type === 'pickup' && atRiskItems.length > 0;
        if (scheduledDate !== date && status !== 'late' && !isAtRisk) continue;

        history ??= booking.scheduleHistory() ?? {};
        const closedAt = status === 'cancelled' || status === 'no_show' ? booking.closedAt() : null;
        const actualAt = performedAt ?? closedAt;
        const operation = {
          bookingId: id, type, status, scheduledAt: new Date(scheduledAt).toISOString(),
          actualAt: actualAt === null ? null : new Date(actualAt).toISOString(),
          scheduleHistory: history[type] ?? [], items, renter,
        };
        if (status === 'late') overdueOperations.push(operation);
        if (isAtRisk) atRiskBookings.push({ kind: 'at-risk-booking', operation, atRiskItems });
        if (scheduledDate === date) {
          operations.push(operation);
          if (status === 'planned' || status === 'late') {
            counts[status + (type === 'pickup' ? 'Pickups' : 'Returns')]++;
          }
        }
      }
    }

    operations.sort(bySchedule);
    const attention = overdueOperations.sort(bySchedule).map((operation) => ({ kind: 'overdue-operation', operation }));
    attention.push(...atRiskBookings.sort((left, right) => bySchedule(left.operation, right.operation)));
    if (selectedShop !== null) {
      for (const refundCase of activeRefundCasesFor(selectedShop)) attention.push({ kind: 'refund-case', refundCase });
    }
    return { date, today, calendar: { minDate, maxDate }, shopId: selectedShop, counts, operations, attention };
  };
}
