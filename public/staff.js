import { bindStaffAuth, formatAmount, formatSlot, get, request, showError } from './common.js';
import { amendmentControls } from './staff-amendments.js';
import { catalogForms, equipmentOperations, pickupControls, stockForms } from './staff-equipment.js';

import { setupAssistedBooking } from './staff-assisted.js';
import { clearRefundCases, loadRefundCases, refundReportLink } from './staff-refund-cases.js';
import { setupWidgets, showWidgetShops } from './staff-widgets.js';

const dayNames = {
  mon: 'Poniedziałek', tue: 'Wtorek', wed: 'Środa', thu: 'Czwartek',
  fri: 'Piątek', sat: 'Sobota', sun: 'Niedziela',
};
const shopSelect = get('staff-shop');
const shopForm = get('shop-settings');
const renterCopyForm = get('shop-renter-copy');
const copyShopForm = get('copy-shop-configuration');
const partnerForm = get('partner-settings');
const policyForm = get('cancellation-policy');
const policyPath = '/api/staff/cancellation-policy';
const bookingStatus = { confirmed: 'Potwierdzona', cancelled: 'Anulowana', no_show: 'No-Show' };
const memberPage = location.pathname === '/staff/owner-staff';
const assignmentForm = get('assignment');
const assignmentShop = get('assignment-shop');
const resetMemberForm = get('reset-member-password');
const loginForm = get('login-form');
const boundForms = new WeakSet();
const settingsTargets = new Map([
  ['overview', 'shop-settings-title'],
  ['hours', 'opening-hours-settings'],
  ['stock', 'online-stock-settings'],
  ['rules', 'minimum-notice'],
  ['pricing', 'owner-catalog'],
  ['exceptions', 'holiday-hours'],
  ['widgets', 'widget-branding-heading'],
  ['policy', 'policy-admin'],
  ['partner', 'partner-title'],
  ['copy', 'copy-shop-configuration'],
  ['renter-copy', 'shop-renter-copy'],
  ['staff', 'member-admin'],
]);
const settingsNav = get('owner-settings-links');

function focusSettings(id) {
  const section = get(id);
  if (!section?.getClientRects().length) return;
  if (section instanceof HTMLDetailsElement) section.open = true;
  if (!section.matches('input, textarea, select')) section.tabIndex = -1;
  section.focus();
}

settingsNav.addEventListener('click', (event) => {
  const anchor = event.target.closest('a[href^="#"]');
  if (anchor) focusSettings(anchor.hash.slice(1));
});
let owner;
let assistedPickupDate;
let members = [];
let viewingShop = 0;

function cell(row, ...values) {
  const element = row.insertCell();
  for (const value of values) {
    const line = document.createElement('div');
    line.textContent = value;
    element.append(line);
  }
  return element;
}

function displayBookings(bookings, stock, pendingByBooking) {
  const list = get('reservations');
  list.replaceChildren();
  for (const booking of bookings) {
    const row = list.insertRow();
    row.id = 'booking-' + booking.id;
    row.tabIndex = -1;
    cell(row, formatSlot(booking));
    cell(row, ...booking.allocatedItems.map(({ name, quantity }) => name + ' × ' + quantity));
    cell(row, booking.email, booking.phone);
    cell(row, ...booking.riderHeights.map((height) => height + ' cm'));
    cell(row, formatAmount(booking.total, booking.currency));
    const status = cell(row, bookingStatus[booking.status] ?? booking.status, booking.id);
    if (booking.cancellationRefund !== undefined) {
      const labels = { pending: 'oczekuje', failed: 'nieudany', completed: 'zakończony' };
      const state = labels[booking.refundStatus];
      status.append('Zwrot po anulowaniu: ' + formatAmount(booking.cancellationRefund, booking.currency)
        + (state ? ' (' + state + ')' : ''));
    }
    for (const refund of pendingByBooking.get(booking.id) ?? []) {
      const line = document.createElement('p');
      line.append(formatAmount(refund.amount, booking.currency), ' · ', refundReportLink(refund.id));
      status.append(line);
    }
    if (booking.canCancel) {
      const form = document.createElement('form');
      const button = document.createElement('button');
      button.type = 'submit';
      button.className = 'secondary';
      button.textContent = 'Anuluj rezerwację';
      form.append(button);
      status.append(form);
      saves(form, async () => {
        const refund = formatAmount(booking.partnerCancellationRefund, booking.currency);
        if (!window.confirm('Anulować całą rezerwację i zwrócić ' + refund + '?')) return;
        await request('/api/staff/bookings/' + booking.id + '/cancel', {});
        await refreshShop();
        return 'Anulowano rezerwację.';
      });
    }
    status.append(amendmentControls(booking, stock, saves, refreshShop));
    const pickup = pickupControls(booking, saves, refreshShop);
    if (pickup) status.append(pickup);
    status.append(equipmentOperations(booking, stock, saves, refreshShop));
  }
  get('list').hidden = bookings.length === 0;
  get('empty').hidden = bookings.length !== 0;
}

function showSuccess(message) {
  get('saved').textContent = message;
  get('saved').hidden = false;
}

function formValues(form) {
  return Object.fromEntries(new FormData(form));
}

function staffShopPath(resource) {
  return '/api/staff/shops/' + shopSelect.value + '/' + resource;
}

function holidayHours(value) {
  const overrides = Object.create(null);
  for (const line of value.split('\n')) {
    if (!line.trim()) continue;
    const [date] = line.trim().split(/\s+/, 1);
    if (Object.hasOwn(overrides, date)) throw new Error('Data wyjątku pojawia się więcej niż raz.');
    overrides[date] = parseHours(line.trim().slice(date.length));
  }
  return overrides;
}

function parseHours(value) {
  return value.trim() ? value.split(',').map((range) => range.trim().split(/\s*[-–]\s*/)) : [];
}

function showHours(ranges) {
  return ranges.map((range) => range.join('–')).join(', ');
}

function displaySettings(settings) {
  shopForm.elements.minimumNoticeMinutes.value = settings.minimumNoticeMinutes;
  if (!owner) return;
  shopForm.elements.bookingHorizonMinutes.value = settings.bookingHorizonMinutes;
  shopForm.elements.maxRentalMinutes.value = settings.maxRentalMinutes;
  shopForm.elements.turnaroundBufferMinutes.value = settings.turnaroundBufferMinutes;
  const inputs = get('opening-hours');
  inputs.replaceChildren();
  for (const [day, name] of Object.entries(dayNames)) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    label.textContent = name;
    label.htmlFor = 'hours-' + day;
    input.id = label.htmlFor;
    input.value = showHours(settings.weeklyHours[day]);
    inputs.append(label, input);
  }
  get('holiday-hours').value = Object.entries(settings.holidayHours)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, ranges]) => (date + ' ' + showHours(ranges)).trim())
    .join('\n');
}

async function refreshShop() {
  const selected = ++viewingShop;
  const shopId = shopSelect.value;
  const refunds = get('unfulfilled-refunds');
  refunds.replaceChildren();
  const loadAssisted = refreshAssistedBooking(shopSelect.value, assistedPickupDate);
  get('shop-admin').hidden = true;
  get('list').hidden = true;
  get('empty').hidden = true;
  if (!shopId) return;
  try {
    const catalogPath = staffShopPath('catalog');
    const [bookings, stock, settings, catalog, renterCopy, outstanding, pending] = await Promise.all([
      request(staffShopPath('bookings')), request(staffShopPath('stock')), request(staffShopPath('settings')),
      owner ? request(catalogPath) : [], owner ? request(staffShopPath('renter-copy')) : null,
      request(staffShopPath('unfulfilled-refunds')), request('/api/staff/refund-cases/pending'), loadAssisted,
    ]);
    if (selected !== viewingShop) return;
    const pendingHere = pending.filter(refund => refund.shopId === shopId);
    for (const refund of outstanding) {
      const line = document.createElement('p');
      const status = refund.status === 'failed' ? 'nieudany, sprawdź w Stripe' : 'oczekuje';
      line.textContent = 'Zwrot za niezrealizowaną rezerwację ' + formatAmount(refund.amount, 'PLN') +
        ' — ' + status + ' (request_id ' + refund.id + ')';
      if (pendingHere.some(entry => entry.id === refund.id)) line.append(' · ', refundReportLink(refund.id));
      refunds.append(line);
    }
    displayBookings(bookings, stock, Map.groupBy(pendingHere, entry => entry.bookingId));
    get('staff-stock').replaceChildren(...stockForms(stock, staffShopPath('stock'), saves, refreshShop));
    get('staff-catalog').replaceChildren(...catalogForms(catalog, catalogPath, saves, refreshShop));
    displaySettings(settings);
    if (owner) {
      for (const [field, value] of Object.entries(renterCopy)) renterCopyForm.elements[field].value = value;
      renterCopyForm.hidden = false;
      const sources = Array.from(shopSelect.options).filter(({ value }) => value !== shopSelect.value);
      copyShopForm.elements.sourceShopId.replaceChildren(new Option('Wybierz punkt', ''),
        ...sources.map(({ text, value }) => new Option(text, value)));
      copyShopForm.hidden = sources.length === 0;
    }
    get('shop-admin').hidden = false;
  } catch (error) {
    if (selected === viewingShop) showError(error);
  }
}

function assignmentState() {
  const { username, shopId, assigned, canRefund } = assignmentForm.elements;
  const member = members.find((entry) => entry.username === username.value);
  const assignment = member?.assignments.find((entry) => entry.shopId === shopId.value);
  assigned.checked = Boolean(assignment);
  canRefund.checked = assignment?.canRefund ?? false;
  canRefund.disabled = !assigned.checked;
}

async function refreshMembers(selected) {
  members = await request('/api/staff/members');
  const memberSelect = get('assignment-member');
  const resetSelect = get('reset-member');
  for (const select of [memberSelect, resetSelect]) {
    select.replaceChildren(...members.map(({ username }) => new Option(username, username)));
    if (selected) select.value = selected;
  }
  const rows = get('member-rows');
  rows.replaceChildren();
  for (const { username, disabled } of members) {
    const row = rows.insertRow();
    const nameCell = document.createElement('th');
    nameCell.scope = 'row';
    nameCell.textContent = username;
    row.append(nameCell);
    cell(row, disabled ? 'Dezaktywowany' : 'Aktywny');
    const actionCell = row.insertCell();
    const form = document.createElement('form');
    const button = document.createElement('button');
    button.type = 'submit';
    button.className = 'secondary';
    button.textContent = disabled ? 'Aktywuj' : 'Dezaktywuj';
    form.append(button);
    actionCell.append(form);
    saves(form, async () => {
      await request('/api/staff/members/' + username + '/status', { disabled: !disabled });
      await refreshMembers(username);
      return disabled ? 'Aktywowano konto pracownika.' : 'Dezaktywowano konto pracownika.';
    });
  }
  get('member-table-container').hidden = members.length === 0;
  resetMemberForm.hidden = members.length === 0;
  assignmentForm.hidden = members.length === 0 || assignmentShop.options.length === 0;
  assignmentState();
}

async function refreshShops(selected = shopSelect.value, { requireSelected = false } = {}) {
  const shops = await request('/api/staff/shops');
  for (const select of [shopSelect, assignmentShop]) {
    select.replaceChildren(...shops.map(({ id, name }) => new Option(name, id)));
    if (shops.some(({ id }) => id === selected)) select.value = selected;
  }
  if (requireSelected && selected && shops.length && selected !== shopSelect.value) {
    shopSelect.selectedIndex = -1;
  }
  shopSelect.hidden = get('staff-shop-label').hidden = shops.length === 0;
  get('refresh-bookings').hidden = shops.length === 0;
  get('no-shops').hidden = shops.length > 0;
  if (owner) {
    showWidgetShops(shops);
    assignmentForm.hidden = members.length === 0 || shops.length === 0;
    assignmentState();
  }
  await refreshShop();
  return shops;
}

function saves(form, callback) {
  if (boundForms.has(form)) return;
  boundForms.add(form);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    get('error').hidden = true;
    get('saved').hidden = true;
    try {
      const message = await callback();
      if (message) showSuccess(message);
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  });
}

saves(renterCopyForm, async () => {
  const shopId = shopSelect.value;
  await request(staffShopPath('renter-copy'), formValues(renterCopyForm));
  if (shopSelect.value === shopId) await refreshAssistedBooking(shopId, assistedPickupDate);
  return 'Zapisano treści dla klientów.';
});
saves(copyShopForm, async () => {
  await request(staffShopPath('copy-configuration'), formValues(copyShopForm));
  await refreshShop();
  return 'Skopiowano konfigurację punktu.';
});
saves(shopForm, async () => {
  const { minimumNoticeMinutes, bookingHorizonMinutes, maxRentalMinutes, turnaroundBufferMinutes } = formValues(shopForm);
  const settings = { minimumNoticeMinutes: Number(minimumNoticeMinutes) };
  if (owner) {
    settings.bookingHorizonMinutes = Number(bookingHorizonMinutes);
    settings.maxRentalMinutes = Number(maxRentalMinutes);
    settings.turnaroundBufferMinutes = Number(turnaroundBufferMinutes);
    settings.weeklyHours = Object.fromEntries(Object.keys(dayNames).map((day) => [day, parseHours(get('hours-' + day).value)]));
    settings.holidayHours = holidayHours(get('holiday-hours').value);
  }
  await request(staffShopPath('settings'), settings);
  return 'Zapisano ustawienia punktu.';
});
saves(partnerForm, async () => {
  await request('/api/staff/partner', formValues(partnerForm));
  return 'Zapisano dane sprzedawcy.';
});
saves(policyForm, async () => {
  const policy = Object.fromEntries(Object.entries(formValues(policyForm)).map(([name, value]) => [name, Number(value)]));
  await request(policyPath, policy);
  return 'Zapisano politykę anulowania.';
});
saves(get('create-shop'), async () => {
  const form = get('create-shop');
  const { id } = await request('/api/staff/shops', formValues(form));
  form.reset();
  await refreshShops(id);
  return 'Dodano punkt.';
});
saves(get('create-member'), async () => {
  const form = get('create-member');
  const { username } = await request('/api/staff/members', formValues(form));
  form.reset();
  await refreshMembers(username);
  return 'Dodano pracownika.';
});
saves(resetMemberForm, async () => {
  const { username, password } = formValues(resetMemberForm);
  await request('/api/staff/members/' + username + '/password', { password });
  resetMemberForm.reset();
  get('reset-member').value = username;
  return 'Zresetowano hasło pracownika.';
});
saves(assignmentForm, async () => {
  const { username, shopId, assigned, canRefund } = assignmentForm.elements;
  await request('/api/staff/members/' + username.value + '/assignments', {
    shopId: shopId.value, assigned: assigned.checked, canRefund: canRefund.checked,
  });
  await refreshMembers(username.value);
  return 'Zapisano uprawnienia.';
});
const refreshAssistedBooking = setupAssistedBooking(saves);
shopSelect.addEventListener('change', refreshShop);
get('assignment-member').addEventListener('change', assignmentState);
assignmentShop.addEventListener('change', assignmentState);
assignmentForm.elements.assigned.addEventListener('change', () => {
  assignmentForm.elements.canRefund.disabled = !assignmentForm.elements.assigned.checked;
});

function clearSession() {
  clearRefundCases();
  owner = false;
  assistedPickupDate = undefined;
  refreshAssistedBooking();
  members = [];
  viewingShop++;
  settingsNav.hidden = true;
  get('session-bar').hidden = true;
  get('session-identity').textContent = '';
  for (const id of [
    'bookings-card', 'assisted-booking', 'shop-admin', 'owner-schedule', 'owner-catalog',
    'partner-admin', 'policy-admin', 'widgets-admin', 'member-admin', 'owner-day-link', 'owner-dashboard-link',
    'member-table-container', 'reset-member-password',
  ]) get(id).hidden = true;
  get('reservations').replaceChildren();
  get('member-rows').replaceChildren();
  resetMemberForm.reset();
  get('create-member').reset();
  shopSelect.replaceChildren();
  assignmentShop.replaceChildren();
  get('error').hidden = true;
  get('saved').hidden = true;
  get('login-error').hidden = true;
  loginForm.reset();
  get('login-card').hidden = false;
}

async function initializeMemberPage(params) {
  document.title = 'Pracownicy';
  const returnParams = new URLSearchParams();
  for (const key of ['date', 'shop']) {
    if (params.get(key)) returnParams.set(key, params.get(key));
  }
  const link = get('member-return-link');
  link.href = '/staff/owner-day' + (returnParams.size ? '?' + returnParams : '');
  link.hidden = false;
  const shops = await request('/api/staff/shops');
  assignmentShop.replaceChildren(...shops.map(({ id, name }) => new Option(name, id)));
  if (shops.some(({ id }) => id === params.get('shop'))) assignmentShop.value = params.get('shop');
  await refreshMembers();
  get('member-admin').hidden = false;
  if (location.hash === '#reset-member-password' && !resetMemberForm.hidden) {
    get('reset-member').focus();
  } else {
    get('member-title').focus();
  }
}

async function initializeSession(session) {
  const params = new URLSearchParams(window.location.search);
  if (memberPage && session.role !== 'owner') {
    location.replace('/staff');
    return;
  }
  if (!memberPage && session.role === 'owner' && params.get('view') !== 'operations' && !params.get('refundCase')) {
    location.replace('/staff/owner-day');
    return;
  }
  owner = session.role === 'owner';
  assistedPickupDate = owner ? params.get('pickupDate') : null;
  const settingsTarget = owner && settingsTargets.get(params.get('settings'));
  const dayLink = get('owner-day-link');
  dayLink.href = '/staff/owner-day';
  dayLink.textContent = 'Plan dnia';
  if (/^\d{4}-\d{2}-\d{2}$/.test(assistedPickupDate)) {
    dayLink.href += '?date=' + assistedPickupDate;
  }
  get('login-card').hidden = true;
  get('login-error').hidden = true;
  get('session-identity').textContent = session.partnerId + ' · ' + session.username;
  get('session-bar').hidden = false;
  if (memberPage) {
    await initializeMemberPage(params);
    return;
  }
  get('bookings-card').hidden = false;
  get('owner-dashboard-link').hidden = get('owner-day-link').hidden = !owner;
  for (const id of ['owner-schedule', 'owner-catalog', 'partner-admin', 'policy-admin', 'member-admin']) get(id).hidden = !owner;
  const shops = await refreshShops(params.get('shop') ?? undefined, { requireSelected: Boolean(settingsTarget) });
  settingsNav.hidden = !settingsTarget;
  for (const link of settingsNav.querySelectorAll('[data-shop-setting]')) {
    link.hidden = shops.length === 0 || (link.hash === '#copy-shop-configuration' && shops.length < 2);
  }
  if (settingsTarget) {
    if (params.get('returnTo') === 'shops') {
      dayLink.href = '/staff/owner-shops';
      dayLink.textContent = 'Wróć do punktów';
    } else {
      const context = new URLSearchParams();
      if (shops.some(({ id }) => id === params.get('shop'))) context.set('shop', params.get('shop'));
      const date = params.get('date');
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) context.set('date', date);
      dayLink.href = '/staff/owner-day' + (context.size ? '?' + context : '');
      dayLink.textContent = 'Wróć do Planu dnia';
    }
    if (params.get('shop') && params.get('shop') !== shopSelect.value) {
      showError(new Error('Wybrany punkt jest niedostępny.'));
    } else {
      focusSettings(settingsTarget);
    }
  }
  if (assistedPickupDate && params.get('shop') === shopSelect.value) get('assisted-title').focus();
  const bookingId = params.get('booking');
  if (bookingId && params.get('shop') === shopSelect.value) get('booking-' + bookingId)?.focus();
  await loadRefundCases(shops);
  if (owner) {
    const [partner, policy] = await Promise.all([
      request('/api/staff/partner'), request(policyPath), refreshMembers(), setupWidgets(saves),
    ]);
    for (const [field, value] of Object.entries(policy)) policyForm.elements[field].value = value;
    for (const [field, value] of Object.entries(partner)) partnerForm.elements[field].value = value;
    if (settingsTarget === 'widget-branding-heading') focusSettings(settingsTarget);
  }
}

bindStaffAuth({
  onLogin: initializeSession,
  onLogout: clearSession,
});

try {
  const session = await request('/api/staff/session');
  await initializeSession(session);
} catch (error) {
  if (error.status === 401) clearSession();
  else {
    if (!memberPage) get('bookings-card').hidden = false;
    showError(error);
  }
}

get('refresh-bookings').addEventListener('click', refreshShop);
