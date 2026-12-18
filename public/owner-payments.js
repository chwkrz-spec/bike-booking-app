import { bindStaffAuth, get, request, showError } from './common.js';
import { refundCaseRow } from './refund-case-links.js';

const dateFormat = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric',
});
const shop = get('payments-shop');
const content = get('payments-shop-content');
let shopStorageKey;
let requestNumber = 0;

function renderDate(id, date) {
  const time = get(id);
  time.dateTime = date;
  time.textContent = dateFormat.format(new Date(date));
}

function clearSession() {
  requestNumber++;
  content.hidden = true;
  get('payments-view').hidden = true;
  get('session-identity').textContent = '';
  shop.replaceChildren();
  get('error').hidden = true;
  get('login-form').reset();
  get('login-error').hidden = true;
  get('login-card').hidden = false;
}

async function refreshPayments() {
  const current = ++requestNumber;
  const params = new URLSearchParams({ shopId: shop.value });
  content.hidden = true;
  get('error').hidden = true;
  try {
    const { shopId, period, finances, refundCases } = await request('/api/staff/owner-payments?' + params);
    if (current !== requestNumber) return;
    renderDate('payments-from', period.from);
    renderDate('payments-to', period.to);
    const money = new Intl.NumberFormat('pl-PL', { style: 'currency', currency: finances.currency });
    get('payments-collected').textContent = money.format(finances.collected / 100);
    get('payments-refunded').textContent = money.format(finances.refunded / 100);
    get('payments-refund-cases').hidden = refundCases.length === 0;
    get('payments-refund-case-list').replaceChildren(...refundCases.map(refundCaseRow));
    try {
      localStorage.setItem(shopStorageKey, shopId);
    } catch {
      // The selected shop is usable even when browser storage is disabled.
    }
    const url = new URL(location.href);
    url.searchParams.set('shopId', shopId);
    history.replaceState(null, '', url);
    content.hidden = false;
  } catch (error) {
    if (current === requestNumber) showError(error);
  }
}

async function initializeSession(session) {
  if (session.role !== 'owner') {
    location.replace('/staff');
    return;
  }
  get('login-card').hidden = true;
  get('session-identity').textContent = session.partnerId + ' · ' + session.username;
  get('payments-view').hidden = false;
  get('payments-shop-control').hidden = true;
  get('payments-no-shops').hidden = true;
  const current = ++requestNumber;
  shopStorageKey = JSON.stringify(['owner-day-shop', session.partnerId, session.username]);
  try {
    const shops = await request('/api/staff/shops');
    if (current !== requestNumber) return;
    shop.replaceChildren(...shops.map(({ name, id }) => new Option(name, id)));
    get('payments-shop-control').hidden = shops.length === 0;
    get('payments-no-shops').hidden = shops.length > 0;
    if (shops.length === 0) return;

    const requestedShop = new URLSearchParams(location.search).get('shopId');
    if (shops.some(({ id }) => id === requestedShop)) {
      shop.value = requestedShop;
    } else {
      try {
        const rememberedShop = localStorage.getItem(shopStorageKey);
        if (shops.some(({ id }) => id === rememberedShop)) shop.value = rememberedShop;
      } catch {
        // Keep the first accessible shop when browser storage is disabled.
      }
    }
    await refreshPayments();
  } catch (error) {
    if (current === requestNumber) showError(error);
  }
}

bindStaffAuth({ onLogin: initializeSession, onLogout: clearSession });
shop.addEventListener('change', refreshPayments);

try {
  await initializeSession(await request('/api/staff/session'));
} catch (error) {
  if (error.status === 401) clearSession();
  else showError(error);
}
