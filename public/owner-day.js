import { bindStaffAuth, formatTimeOnly, get, request, showError } from './common.js';

const dateFormat = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'Europe/Warsaw', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
});
const labels = {
  pickup: {
    name: 'Odbiór', planned: 'Planowany odbiór', late: 'Spóźniony odbiór', completed: 'Odbiór potwierdzony',
  },
  return: {
    name: 'Przyjęcie', planned: 'Planowane przyjęcie', late: 'Spóźnione przyjęcie', completed: 'Przyjęcie potwierdzone',
    unissued: 'Sprzęt niewydany',
  },
};
const closedLabels = { cancelled: 'Rezerwacja anulowana', no_show: 'Nieodebranie sprzętu' };
const shop = get('day-shop');
const details = get('day-details');
let shopStorageKey;
let requestNumber = 0;

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function statusText({ type, status }) {
  return labels[type][status] ?? closedLabels[status];
}

function showDetails(operation) {
  const { type, scheduledAt, renter } = operation;
  get('day-details-title').textContent = labels[type].name + ' · ' + formatTimeOnly(scheduledAt);
  get('day-details-status').textContent = statusText(operation);
  const contact = get('day-details-contact');
  contact.replaceChildren();
  if (renter.email) contact.append(element('dt', 'E-mail'), element('dd', renter.email));
  if (renter.phone) contact.append(element('dt', 'Telefon'), element('dd', renter.phone));
  details.showModal();
}

function operationRow(operation) {
  const { type, status, scheduledAt, renter, items } = operation;
  const row = element('li', '');
  row.className = 'day-operation';
  row.classList.toggle('day-operation-late', status === 'late');
  const body = element('div', '');
  const heading = element('h3', '');
  const time = element('time', formatTimeOnly(scheduledAt));
  time.dateTime = scheduledAt;
  const identity = renter.email || renter.phone;
  heading.append(time, identity ? ' · ' + identity : '');
  const state = element('p', closedLabels[status] ? labels[type].name + ' · ' + statusText(operation) : statusText(operation));
  state.className = 'day-status';
  body.append(heading, state);
  const equipment = element('dl', '');
  equipment.className = 'day-equipment';
  for (const [kind, label] of [['bike', 'Rowery'], ['accessory', 'Akcesoria']]) {
    const group = items.filter((item) => item.kind === kind);
    if (group.length > 0) equipment.append(element('dt', label), element('dd', group.map(({ name, quantity }) => name + ' × ' + quantity).join(' · ')));
  }
  body.append(equipment);
  const button = element('button', 'Szczegóły');
  button.type = 'button';
  button.className = 'ghost-btn';
  button.addEventListener('click', () => showDetails(operation));
  row.append(body, button);
  return row;
}

function clearSession() {
  requestNumber++;
  if (details.open) details.close();
  get('day-plan').hidden = true;
  get('session-identity').textContent = '';
  get('day-operations').replaceChildren();
  get('day-details-contact').replaceChildren();
  shop.replaceChildren();
  get('error').hidden = true;
  get('login-form').reset();
  get('login-error').hidden = true;
  get('login-card').hidden = false;
}

async function refreshDay() {
  const current = ++requestNumber;
  const params = new URLSearchParams(shop.value ? { shopId: shop.value } : {});
  const schedule = get('day-schedule');
  schedule.hidden = true;
  get('error').hidden = true;
  if (details.open) details.close();
  try {
    const { date, shopId, counts, operations } = await request('/api/staff/owner-day?' + params);
    if (current !== requestNumber) return;
    const time = get('day-date');
    time.dateTime = date;
    time.textContent = dateFormat.format(new Date(date));
    get('day-no-shops').hidden = shopId !== null;
    if (shopId === null) return;
    try {
      localStorage.setItem(shopStorageKey, shopId);
    } catch {
      // The selected shop is usable even when browser storage is disabled.
    }
    get('planned-pickups').textContent = counts.plannedPickups;
    get('planned-returns').textContent = counts.plannedReturns;
    get('late-pickups').textContent = counts.latePickups;
    get('late-returns').textContent = counts.lateReturns;
    get('day-operations').replaceChildren(...operations.map(operationRow));
    get('day-empty').hidden = operations.length > 0;
    schedule.hidden = false;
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
  get('day-plan').hidden = false;
  const current = ++requestNumber;
  shopStorageKey = JSON.stringify(['owner-day-shop', session.partnerId, session.username]);
  try {
    const shops = await request('/api/staff/shops');
    if (current !== requestNumber) return;
    shop.replaceChildren(...shops.map(({ name, id }) => new Option(name, id)));
    try {
      const rememberedShop = localStorage.getItem(shopStorageKey);
      if (shops.some(({ id }) => id === rememberedShop)) shop.value = rememberedShop;
    } catch {
      // Keep the first accessible shop when browser storage is disabled.
    }
    get('day-shop-control').hidden = shops.length === 0;
    await refreshDay();
  } catch (error) {
    if (current === requestNumber) showError(error);
  }
}

bindStaffAuth({ onLogin: initializeSession, onLogout: clearSession });
shop.addEventListener('change', refreshDay);

try {
  await initializeSession(await request('/api/staff/session'));
} catch (error) {
  if (error.status === 401) clearSession();
  else showError(error);
}
