import { OperationError } from './operation-error.js';
import { warsawDateFilter } from './owner-payments.js';

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().startsWith(value);
}

function dateFilter(from, to) {
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) {
    throw new OperationError(400, 'Podaj prawidłowy zakres dat.');
  }
  return warsawDateFilter({ from, to });
}

function reportOperation(booking, shop, timestamp) {
  return {
    bookingId: booking.id, shopId: shop.id, shopName: shop.name,
    scheduledAt: new Date(timestamp).toISOString(),
    items: booking.items.map(({ name, quantity }) => ({ name, quantity })),
  };
}

function byScheduledTime(left, right) {
  return left.scheduledAt.localeCompare(right.scheduledAt) || left.bookingId.localeCompare(right.bookingId);
}

export function openOwnerDashboard({ management, bookingsFor, paymentFinances, now }) {
  return function ownerDashboard(actor, { shopId, from, to }) {
    if (actor.role !== 'owner') throw new OperationError(403, 'Brak uprawnień do panelu właściciela.');
    if (shopId) management.accessible(actor, shopId);
    const inDateRange = dateFilter(from, to);
    const shops = management.shops(actor).map(({ id, name }) => ({ id, name }));
    const selected = shopId ? shops.filter(({ id }) => id === shopId) : shops;
    const counts = {
      confirmed: { widget: 0, staff: 0 },
      cancelled: { widget: 0, staff: 0 },
      no_show: { widget: 0, staff: 0 },
    };
    const finances = { collected: 0, refunded: 0, currency: 'PLN' };
    const pickups = [];
    const returns = [];
    const time = now();
    for (const shop of selected) {
      const { collected, refunded } = paymentFinances(shop.id, inDateRange);
      finances.collected += collected;
      finances.refunded += refunded;

      for (const booking of bookingsFor(shop.id)) {
        if (inDateRange(booking.pickupAt)) counts[booking.status][booking.channel]++;
        if (booking.status !== 'confirmed') continue;
        if (!booking.assigned && booking.pickupAt >= time && inDateRange(booking.pickupAt)) {
          pickups.push(reportOperation(booking, shop, booking.pickupAt));
        }
        if (!booking.returned && booking.returnAt >= time && inDateRange(booking.returnAt)) {
          returns.push(reportOperation(booking, shop, booking.returnAt));
        }
      }
    }

    return { shops, counts, finances, pickups: pickups.sort(byScheduledTime), returns: returns.sort(byScheduledTime) };
  };
}
