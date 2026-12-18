import { bindStaffAuth, get, request, showError } from './common.js';

const dateFormat = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric',
});
const list = get('shops-list');
let requestNumber = 0;

function shopCard({ id, name, hours, openPickups, openReturns, onlineBikes, prepayments }) {
  const card = get('shop-card').content.firstElementChild.cloneNode(true);
  const title = card.querySelector('h2');
  title.id = 'shop-title-' + id;
  title.textContent = name;
  card.setAttribute('aria-labelledby', title.id);

  const money = new Intl.NumberFormat('pl-PL', { style: 'currency', currency: prepayments.currency });
  const metrics = {
    hours: hours.length ? hours.map(([opens, closes]) => opens + '–' + closes).join(', ') : 'Zamknięte',
    pickups: openPickups,
    returns: openReturns,
    bikes: onlineBikes,
    prepayments: money.format(prepayments.amount / 100),
  };
  for (const node of card.querySelectorAll('[data-metric]')) node.textContent = metrics[node.dataset.metric];

  card.querySelector('[data-day]').href = '/staff/owner-day?' + new URLSearchParams({ shop: id });
  card.querySelector('[data-payments]').href = '/staff/owner-payments?' + new URLSearchParams({ shopId: id });
  for (const link of card.querySelectorAll('[data-setting]')) {
    link.href = '/staff?' + new URLSearchParams({
      view: 'operations', shop: id, settings: link.dataset.setting, returnTo: 'shops',
    });
  }
  return card;
}

function clearSession() {
  requestNumber++;
  get('shops-view').hidden = true;
  get('session-identity').textContent = '';
  list.replaceChildren();
  get('error').hidden = true;
  get('login-form').reset();
  get('login-error').hidden = true;
  get('login-card').hidden = false;
}

async function initializeSession(session) {
  if (session.role !== 'owner') {
    location.replace('/staff');
    return;
  }
  get('login-card').hidden = true;
  get('session-identity').textContent = session.partnerId + ' · ' + session.username;
  get('shops-view').hidden = false;
  const current = ++requestNumber;
  try {
    const { today, shops } = await request('/api/staff/owner-shops');
    if (current !== requestNumber) return;
    const time = get('shops-date');
    time.dateTime = today;
    time.textContent = dateFormat.format(new Date(today));
    list.replaceChildren(...shops.map(shopCard));
    get('shops-empty').hidden = shops.length > 0;
  } catch (error) {
    if (current === requestNumber) showError(error);
  }
}

bindStaffAuth({ onLogin: initializeSession, onLogout: clearSession });

try {
  await initializeSession(await request('/api/staff/session'));
} catch (error) {
  if (error.status === 401) clearSession();
  else showError(error);
}
