import { OperationError } from './operation-error.js';

const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
});

function operationStatus(bookingStatus, performedAt, scheduledAt, now, awaitingPickup) {
  if (bookingStatus !== 'confirmed') return bookingStatus;
  if (performedAt !== null) return 'completed';
  if (scheduledAt >= now) return 'planned';
  return awaitingPickup ? 'unissued' : 'late';
}

export function openOwnerDay({ management, bookingsFor, now }) {
  return function ownerDay(actor, shopId) {
    if (actor.role !== 'owner') throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
    const selectedShop = shopId ?? management.shops(actor)[0]?.id ?? null;
    if (selectedShop !== null) management.accessible(actor, selectedShop);
    const time = now();
    const date = dateFormat.format(time);
    const counts = { plannedPickups: 0, plannedReturns: 0, latePickups: 0, lateReturns: 0 };
    const operations = [];

    for (const booking of selectedShop === null ? [] : bookingsFor(selectedShop)) {
      const { id, status: bookingStatus, pickupAt, returnAt, pickedUpAt, returnedAt, items, renter } = booking;
      for (const [type, scheduledAt, performedAt, awaitingPickup] of [
        ['pickup', pickupAt, pickedUpAt, false],
        ['return', returnAt, returnedAt, pickedUpAt === null],
      ]) {
        if (dateFormat.format(scheduledAt) !== date) continue;
        const status = operationStatus(bookingStatus, performedAt, scheduledAt, time, awaitingPickup);
        if (status === 'planned' || status === 'late') {
          counts[status + (type === 'pickup' ? 'Pickups' : 'Returns')]++;
        }
        operations.push({ bookingId: id, type, status, scheduledAt: new Date(scheduledAt).toISOString(), items, renter });
      }
    }

    operations.sort((left, right) => left.scheduledAt.localeCompare(right.scheduledAt)
      || left.bookingId.localeCompare(right.bookingId));
    return { date, shopId: selectedShop, counts, operations };
  };
}
