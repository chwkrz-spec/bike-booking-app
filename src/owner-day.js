import { openingHoursAt } from './booking-calendar.js';
import { warsawDateFilter, weeklyPaymentPeriod } from './owner-payments.js';
import { OperationError } from './operation-error.js';

import { validDate, warsawDate } from './local-date.js';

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

function operationsFor(booking, time) {
  const { status, pickupAt, returnAt, pickedUpAt, returnedAt } = booking;
  return [
    { type: 'pickup', scheduledAt: pickupAt, performedAt: pickedUpAt,
      status: operationStatus(status, pickedUpAt, pickupAt, time, false) },
    { type: 'return', scheduledAt: returnAt, performedAt: returnedAt,
      status: operationStatus(status, returnedAt, returnAt, time, pickedUpAt === null) },
  ];
}

function describeOperation(booking, { type, scheduledAt, performedAt, status }, history) {
  const closedAt = status === 'cancelled' || status === 'no_show' ? booking.closedAt() : null;
  const actualAt = performedAt ?? closedAt;
  return {
    bookingId: booking.id, type, status, scheduledAt: new Date(scheduledAt).toISOString(),
    actualAt: actualAt === null ? null : new Date(actualAt).toISOString(),
    scheduleHistory: history[type] ?? [], items: booking.items, renter: booking.renter,
  };
}

function dayCounts(operations) {
  const counts = { plannedPickups: 0, plannedReturns: 0, latePickups: 0, lateReturns: 0 };
  for (const { type, status } of operations) {
    if (status === 'planned' || status === 'late') {
      counts[status + (type === 'pickup' ? 'Pickups' : 'Returns')]++;
    }
  }
  return counts;
}

function onlineBikes(management, shopId) {
  return management.inventory(shopId)
    .filter(({ kind }) => kind === 'bike')
    .reduce((total, { quantity }) => total + quantity, 0);
}

export function openOwnerShops({ management, bookingsFor, paymentFinances, now }) {
  return function ownerShops(actor) {
    if (actor.role !== 'owner') throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
    const time = now();
    const period = weeklyPaymentPeriod(time);
    const inPaymentPeriod = warsawDateFilter(period);
    const shops = management.shops(actor).map(({ id, name }) => {
      const operations = bookingsFor(id).flatMap((booking) => operationsFor(booking, time))
        .filter(({ scheduledAt }) => warsawDate(scheduledAt) === period.to);
      const { plannedPickups, latePickups, plannedReturns, lateReturns } = dayCounts(operations);
      const { collected, currency } = paymentFinances(id, inPaymentPeriod);
      return {
        id, name, hours: openingHoursAt(management.settings(actor, id), time),
        openPickups: plannedPickups + latePickups,
        openReturns: plannedReturns + lateReturns,
        onlineBikes: onlineBikes(management, id),
        prepayments: { amount: collected, currency },
      };
    });
    return { today: period.to, shops };
  };
}

export function openOwnerDay({ management, bookingsFor, activeRefundCasesFor, now }) {
  return function ownerDay(actor, shopId, requestedDate, { keepDate, bookingId, operationType } = {}) {
    if (actor.role !== 'owner') throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
    const selectedShop = shopId ?? management.shops(actor)[0]?.id ?? null;
    if (selectedShop !== null) management.accessible(actor, selectedShop);
    const time = now();
    const today = warsawDate(time);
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
    const minDate = bookings.length ? warsawDate(firstPickup) : null;
    const maxDate = bookings.length ? warsawDate(lastReturn) : null;
    const inCalendar = minDate && requestedDate >= minDate && requestedDate <= maxDate;
    const date = requestedDate && (keepDate || inCalendar) ? requestedDate : today;
    const operations = [];
    const overdueOperations = [];
    const atRiskBookings = [];
    let detail = null;

    for (const booking of bookings) {
      const { id, atRiskItems } = booking;
      let history;
      for (const scheduled of operationsFor(booking, time)) {
        const { type, scheduledAt, status } = scheduled;
        const scheduledDate = warsawDate(scheduledAt);
        const isAtRisk = type === 'pickup' && atRiskItems.length > 0;
        const isDetail = id === bookingId && type === operationType;
        if (scheduledDate !== date && status !== 'late' && !isAtRisk && !isDetail) continue;

        history ??= booking.scheduleHistory() ?? {};
        const operation = describeOperation(booking, scheduled, history);
        if (isDetail) detail = operation;
        if (status === 'late') overdueOperations.push(operation);
        if (isAtRisk) atRiskBookings.push({ kind: 'at-risk-booking', operation, atRiskItems });
        if (scheduledDate === date) operations.push(operation);
      }
    }

    operations.sort(bySchedule);
    const attention = overdueOperations.sort(bySchedule).map((operation) => ({ kind: 'overdue-operation', operation }));
    attention.push(...atRiskBookings.sort((left, right) => bySchedule(left.operation, right.operation)));
    if (selectedShop !== null) {
      for (const refundCase of activeRefundCasesFor(selectedShop)) attention.push({ kind: 'refund-case', refundCase });
    }
    return {
      date, today, calendar: { minDate, maxDate }, shopId: selectedShop,
      counts: dayCounts(operations),
      onlineBikes: selectedShop === null ? 0 : onlineBikes(management, selectedShop),
      operations, attention, ...(bookingId && { detail }),
    };
  };
}
