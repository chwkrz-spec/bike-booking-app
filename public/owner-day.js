import { bindStaffAuth, formatTimeOnly, get, request, showError } from './common.js';
import { equipmentReturnControl, noShowControl, pickupControls, substitutionControls } from './staff-equipment.js';
import { refundCaseRow } from './refund-case-links.js';

const dateFormat = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'Europe/Warsaw', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
});
const monthFormat = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'UTC', year: 'numeric', month: 'long',
});
const timestampFormat = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'Europe/Warsaw', dateStyle: 'medium', timeStyle: 'short',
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
const calendarDialog = get('day-calendar');
const searchDialog = get('day-search');
const searchButton = get('day-search-open');
const searchQuery = get('day-search-query');
const searchActions = [
  { selector: '#day-new-booking', keywords: 'przygotuj rezerwację link do płatności' },
  { selector: '[data-shop-settings="hours"]', keywords: 'zmień godziny punktu' },
  { selector: '#day-members-link', title: 'Reset hasła pracownika', hash: 'reset-member-password', keywords: 'zmień hasło zarządzanie hasłami' },
  { selector: '#day-header-shops', keywords: 'porównaj lokalizacje wypożyczalni' },
  { selector: '#day-payments-link', keywords: 'podsumowanie ostatnich siedmiu dni zwroty stripe connect' },
  { selector: '#day-home-link', keywords: 'odbiory i przyjęcia kalendarz' },
  { selector: '#day-members-link', keywords: 'konta uprawnienia zespołu dodaj pracownika' },
  { selector: '#day-header-dashboard', keywords: 'raport wyniki wypożyczalni' },
  { selector: '#day-operations-link', keywords: 'obsługa rezerwacji odbiór przyjęcie' },
  { selector: '[data-shop-settings="stock"]', keywords: 'sprzęt rowery stan magazynowy' },
  { selector: '[data-shop-settings="rules"]', keywords: 'wyprzedzenie i horyzont' },
  { selector: '[data-shop-settings="overview"]', keywords: 'ustawienia wypożyczalni i punktu polityka anulowania' },
];
const previousDay = get('day-previous');
const nextDay = get('day-next');
let selectedDate;
let today;
let minDate;
let maxDate;
let visibleMonth;
let shopStorageKey;
let requestNumber = 0;
let navigationPending = false;
let followToday = true;
let selectedDetails;
const detailActions = get('day-details-actions');
const detailError = get('day-details-error');
const detailSaved = get('day-details-saved');

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function searchable(value) {
  return value.toLocaleLowerCase('pl').normalize('NFD').replace(/\p{Diacritic}/gu, '').replaceAll('ł', 'l');
}

function renderSearchResults() {
  const terms = searchable(searchQuery.value.trim()).split(/\s+/);
  const results = [];
  for (const { selector, title, hash, keywords } of searchActions) {
    const source = document.querySelector(selector);
    if (!source?.hasAttribute('href') || source.closest('[hidden]')) continue;
    const label = title ?? source.textContent;
    const description = searchable(label + ' ' + keywords);
    if (!terms.every((term) => description.includes(term))) continue;
    const link = element('a', label);
    const url = new URL(source.href);
    if (hash) url.hash = hash;
    link.href = url.href;
    const item = element('li', '');
    item.append(link);
    results.push(item);
  }
  get('day-search-results').replaceChildren(...results);
  get('day-search-status').textContent = results.length === 0 ? 'Brak wyników.' : 'Liczba wyników: ' + results.length;
}

function openSearch() {
  if (get('day-plan').hidden || !selectedDate || navigationPending) return false;
  if (searchDialog.open) {
    searchQuery.focus();
    return true;
  }
  if (document.querySelector('dialog[open]')) return false;
  searchQuery.value = '';
  renderSearchResults();
  searchButton.focus();
  searchDialog.showModal();
  return true;
}

function statusText({ type, status }) {
  return labels[type][status] ?? closedLabels[status];
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function shiftDay(date, offset) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + offset);
  return isoDate(next);
}

function shiftMonth(date, offset) {
  const next = new Date(date);
  next.setUTCMonth(next.getUTCMonth() + offset);
  return isoDate(next);
}

function available(date) {
  return date === today || (minDate !== null && date >= minDate && date <= maxDate);
}

function adjacentDay(offset) {
  const next = shiftDay(selectedDate, offset);
  if (available(next)) return next;
  if (offset > 0) {
    if (minDate !== null && selectedDate < minDate) return minDate;
    return selectedDate < today ? today : null;
  }
  if (maxDate !== null && selectedDate > maxDate) return maxDate;
  return selectedDate > today ? today : null;
}

function renderCalendar() {
  const first = new Date(visibleMonth);
  get('day-calendar-month').textContent = monthFormat.format(first);
  const firstAvailableMonth = (minDate && minDate < today ? minDate : today).slice(0, 7);
  const lastAvailableMonth = (maxDate && maxDate > today ? maxDate : today).slice(0, 7);
  const month = visibleMonth.slice(0, 7);
  get('day-calendar-previous').disabled = month <= firstAvailableMonth;
  get('day-calendar-next').disabled = month >= lastAvailableMonth;

  const start = (first.getUTCDay() + 6) % 7;
  const days = get('day-calendar-days');
  days.replaceChildren();
  for (let date = visibleMonth; date.startsWith(month); date = shiftDay(date, 1)) {
    const button = element('button', String(Number(date.slice(-2))));
    button.type = 'button';
    button.disabled = !available(date);
    button.setAttribute('aria-label', dateFormat.format(new Date(date)));
    button.setAttribute('aria-pressed', String(date === selectedDate));
    if (date === today) button.setAttribute('aria-current', 'date');
    if (date === visibleMonth) button.style.gridColumnStart = start + 1;
    button.addEventListener('click', () => {
      calendarDialog.close();
      navigateDay(date);
    });
    days.append(button);
  }
}

function timestampElement(timestamp) {
  const time = element('time', timestampFormat.format(new Date(timestamp)));
  time.dateTime = timestamp;
  return time;
}

function renderDetails(operation) {
  const { type, status, scheduledAt, actualAt, scheduleHistory, renter } = operation;
  get('day-details-title').textContent = labels[type].name + ' · ' + formatTimeOnly(scheduledAt);
  get('day-details-status').textContent = statusText(operation);
  const timing = get('day-details-timing');
  timing.replaceChildren(element('dt', 'Planowany termin'), element('dd', ''));
  timing.lastElementChild.append(timestampElement(scheduledAt));
  if (actualAt) {
    const actualLabel = { cancelled: 'Anulowano', no_show: 'Oznaczono nieodebranie' }[status] ?? 'Wykonano';
    const value = element('dd', '');
    value.append(timestampElement(actualAt));
    timing.append(element('dt', actualLabel), value);
  }
  const changes = get('day-details-changes');
  changes.replaceChildren(...scheduleHistory.map(({ previousScheduledAt, scheduledAt: updatedAt }) => {
    const entry = element('li', '');
    entry.append(timestampElement(previousScheduledAt), ' → ', timestampElement(updatedAt));
    return entry;
  }));
  get('day-details-history').hidden = scheduleHistory.length === 0;
  const contact = get('day-details-contact');
  contact.replaceChildren();
  if (renter.email) contact.append(element('dt', 'E-mail'), element('dd', renter.email));
  if (renter.phone) contact.append(element('dt', 'Telefon'), element('dd', renter.phone));
}

function isOpen(context) {
  return details.open && selectedDetails === context;
}

function announceDetail(node, message) {
  node.textContent = message;
  node.hidden = false;
}

function renderBookingControls(operation, booking, saves, target) {
  if (operation.type === 'pickup') {
    const pickup = pickupControls(booking, saves);
    if (pickup) target.append(pickup);
    const noShow = noShowControl(booking, saves);
    if (noShow) target.append(noShow);
  }
  if (operation.type === 'return') {
    const equipmentReturn = equipmentReturnControl(booking, saves, { ownerDay: true });
    if (equipmentReturn) target.append(equipmentReturn);
  }
}

function restoreControlDraft(previous, next) {
  if (previous instanceof HTMLDetailsElement) next.open = previous.open;
  const previousFields = new Map(Array.from(previous.querySelectorAll('input, select'), (field) => [field.id, field]));
  let invalid = false;
  for (const field of next.querySelectorAll('input, select')) {
    const draft = previousFields.get(field.id);
    if (!draft) continue;
    if (field instanceof HTMLSelectElement) {
      if (Array.from(field.options).some(({ value }) => value === draft.value)) {
        field.value = draft.value;
      } else {
        field.selectedIndex = -1;
        invalid = true;
      }
    } else if (draft.value !== draft.defaultValue || draft === document.activeElement) {
      field.value = draft.value;
      if (field.value && !field.validity.valid) {
        field.value = '';
        invalid = true;
      }
    }
  }
  return invalid;
}

function updateBookingControls(context, controls) {
  const previous = context.controls;
  const next = new Map();
  const active = document.activeElement;
  let focus;
  let invalid = false;
  const incoming = Array.from(controls.children);
  const keys = new Set(incoming.map(({ dataset }) => dataset.control));
  for (const [key, { node }] of previous) {
    if (keys.has(key)) continue;
    if (node instanceof HTMLDetailsElement && node.open && node.querySelector('form')) invalid = true;
    node.remove();
  }
  let position = detailActions.firstElementChild;
  for (const node of incoming) {
    const key = node.dataset.control;
    const markup = node.outerHTML;
    const saved = previous.get(key);
    if (saved?.markup === markup) {
      if (saved.node !== position) detailActions.insertBefore(saved.node, position);
      next.set(key, saved);
      position = saved.node.nextElementSibling;
      continue;
    }
    if (saved) {
      invalid = restoreControlDraft(saved.node, node) || invalid;
      if (active && saved.node.contains(active)) {
        focus = active.id ? Array.from(node.querySelectorAll('[id]')).find(({ id }) => id === active.id)
          : node.querySelector(active.tagName.toLowerCase());
      }
      if (saved.node === position) position = position.nextElementSibling;
      saved.node.remove();
    }
    detailActions.insertBefore(node, position);
    next.set(key, { markup, node });
  }
  context.controls = next;
  if (focus) {
    focus.focus({ preventScroll: true });
    if (active instanceof HTMLInputElement && active.selectionStart !== null) {
      focus.setSelectionRange(active.selectionStart, active.selectionEnd, active.selectionDirection);
    }
  }
  if (invalid && !context.saving) {
    announceDetail(detailError, 'Dostępne działania lub wybory zmieniły się. Sprawdź formularz przed zapisem.');
  }
}

async function loadBookingControls(context, operation, isCurrent = () => isOpen(context)) {
  const current = ++context.controlsRequest;
  try {
    const bookings = await request('/api/staff/shops/' + context.shopId + '/bookings');
    if (!isCurrent() || current !== context.controlsRequest) return;
    const booking = bookings.find(({ id }) => id === operation.bookingId);
    const controls = document.createDocumentFragment();
    if (booking) {
      const save = (form, action) => saves(form, action, context);
      renderBookingControls(operation, booking, save, controls);
      if (operation.type === 'pickup' && booking.atRiskItems.length) {
        const stock = await request('/api/staff/shops/' + context.shopId + '/stock');
        if (!isCurrent() || current !== context.controlsRequest) return;
        controls.append(substitutionControls(booking, stock, save));
      }
    }
    updateBookingControls(context, controls);
  } catch (error) {
    if (isCurrent() && current === context.controlsRequest) announceDetail(detailError, error.message);
  }
}

async function refreshDetails(data, context, isCurrent) {
  const updated = data.detail;
  if (!isCurrent()) return;
  if (!updated) {
    context.controlsRequest++;
    context.controls.clear();
    detailActions.replaceChildren();
    get('day-details-status').textContent = 'Operacja zmieniła się i nie jest już widoczna w tym Planie dnia.';
    return;
  }
  context.operation = updated;
  renderDetails(updated);
  await loadBookingControls(context, updated, isCurrent);
  return isCurrent() ? updated : undefined;
}

function saves(form, action, context) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.submitter;
    if (context.saving || button.disabled || !isOpen(context)) return;
    context.saving = true;
    button.disabled = true;
    detailError.hidden = true;
    detailSaved.hidden = true;
    const operation = context.operation;
    const dateToRefresh = selectedDate;
    try {
      let message;
      let failure;
      try {
        message = await action();
      } catch (error) {
        if (error.status !== 400 && error.status !== 409) throw error;
        failure = error;
      }
      if ((!message && !failure) || navigationPending || shop.value !== context.shopId || dateToRefresh !== selectedDate) return;

      const data = await refreshDay(dateToRefresh, { keepDetails: true });
      if (!isOpen(context)) return;
      if (!data) throw new Error('Nie udało się odświeżyć Planu dnia.');
      const updated = await refreshDetails(data, context, () => isOpen(context));
      if (!updated) return;
      if (message) announceDetail(detailSaved, message);
      if (failure && updated.status === operation.status && updated.scheduledAt === operation.scheduledAt) {
        announceDetail(detailError, failure.message);
      }
    } catch (error) {
      if (isOpen(context)) announceDetail(detailError, error.message);
    } finally {
      context.saving = false;
      button.disabled = false;
    }
  });
}

function showDetails(operation) {
  const context = { shopId: shop.value, operation, controlsRequest: 0, controls: new Map(), saving: false };
  detailActions.replaceChildren();
  selectedDetails = context;
  detailError.hidden = true;
  detailSaved.hidden = true;
  renderDetails(operation);
  details.showModal();
  loadBookingControls(context, operation);
}

function operationRow(operation, formatScheduledAt = formatTimeOnly, atRiskItems = []) {
  const { type, status, scheduledAt, renter, items } = operation;
  const row = element('li', '');
  row.className = 'day-operation';
  row.classList.toggle('day-operation-late', status === 'late');
  const body = element('div', '');
  const heading = element('h3', '');
  const time = element('time', formatScheduledAt(scheduledAt));
  time.dateTime = scheduledAt;
  const identity = renter.email || renter.phone;
  heading.append(time, identity ? ' · ' + identity : '');
  const state = element('p', statusText(operation));
  if (atRiskItems.length) state.textContent = 'Zagrożona rezerwacja';
  else if (closedLabels[status]) state.textContent = labels[type].name + ' · ' + state.textContent;
  state.className = 'day-status';
  body.append(heading, state);
  if (atRiskItems.length) {
    for (const { name, shortBy } of atRiskItems) body.append(element('p', name + ' · brakuje ' + shortBy + ' szt.'));
  } else {
    body.append(equipmentList(items));
  }
  const button = element('button', atRiskItems.length ? 'Sprawdź' : 'Szczegóły');
  button.type = 'button';
  button.className = 'ghost-btn';
  button.addEventListener('click', () => showDetails(operation));
  row.append(body, button);
  return row;
}

function equipmentList(items) {
  const equipment = element('dl', '');
  equipment.className = 'day-equipment';
  for (const [kind, label] of [['bike', 'Rowery'], ['accessory', 'Akcesoria']]) {
    const group = items.filter((item) => item.kind === kind);
    if (group.length > 0) equipment.append(element('dt', label), element('dd', group.map(({ name, quantity }) => name + ' × ' + quantity).join(' · ')));
  }
  return equipment;
}

function renderAttention(attention) {
  const rows = [];
  const formatDate = (date) => timestampFormat.format(new Date(date));
  for (const entry of attention) {
    if (entry.kind === 'overdue-operation') {
      rows.push(operationRow(entry.operation, formatDate));
    } else if (entry.kind === 'at-risk-booking') {
      rows.push(operationRow(entry.operation, formatDate, entry.atRiskItems));
    } else if (entry.kind === 'refund-case') {
      rows.push(refundCaseRow(entry.refundCase));
    }
  }
  get('day-attention').replaceChildren(...rows);
  get('day-attention-empty').hidden = rows.length > 0;
}

function clearSession() {
  requestNumber++;
  navigationPending = false;
  if (details.open) details.close();
  if (calendarDialog.open) calendarDialog.close();
  if (searchDialog.open) searchDialog.close();
  selectedDate = undefined;
  get('day-navigation').hidden = true;
  get('day-plan').hidden = true;
  get('session-identity').textContent = '';
  get('day-operations').replaceChildren();
  renderAttention([]);
  get('day-details-contact').replaceChildren();
  detailActions.replaceChildren();
  detailError.hidden = true;
  detailSaved.hidden = true;
  selectedDetails = undefined;
  shop.replaceChildren();
  get('error').hidden = true;
  get('login-form').reset();
  get('login-error').hidden = true;
  get('login-card').hidden = false;
}

async function refreshDay(dateToLoad, { keepDetails = false } = {}) {
  const current = ++requestNumber;
  const params = new URLSearchParams(shop.value ? { shopId: shop.value } : {});
  if (dateToLoad) params.set('date', dateToLoad);
  if (keepDetails && dateToLoad) params.set('keepDate', 'true');
  if (keepDetails && selectedDetails && isOpen(selectedDetails) && selectedDetails.shopId === shop.value) {
    params.set('bookingId', selectedDetails.operation.bookingId);
    params.set('operationType', selectedDetails.operation.type);
  }
  const schedule = get('day-schedule');
  const settingsLinks = document.querySelectorAll('[data-shop-settings]');
  if (!keepDetails) {
    navigationPending = true;
    schedule.hidden = true;
    for (const link of settingsLinks) link.hidden = true;
    if (details.open) details.close();
  }
  get('error').hidden = true;
  try {
    const data = await request('/api/staff/owner-day?' + params);
    const { date, today: currentDate, calendar, shopId, counts, onlineBikes, operations, attention } = data;
    if (current !== requestNumber) return;
    const calendarChanged = selectedDate !== date || today !== currentDate
      || minDate !== calendar.minDate || maxDate !== calendar.maxDate;
    selectedDate = date;
    today = currentDate;
    ({ minDate, maxDate } = calendar);
    if (calendarDialog.open && calendarChanged) renderCalendar();
    const time = get('day-date');
    time.dateTime = date;
    time.textContent = dateFormat.format(new Date(date));
    get('day-no-shops').hidden = shopId !== null;
    get('day-navigation').hidden = shopId === null;
    previousDay.disabled = adjacentDay(-1) === null;
    nextDay.disabled = adjacentDay(1) === null;
    for (const link of settingsLinks) {
      if (shopId === null && link.dataset.shopSettings !== 'overview') continue;
      const settingsParams = new URLSearchParams({
        view: 'operations', settings: link.dataset.shopSettings, returnTo: 'day', date,
      });
      if (shopId !== null) settingsParams.set('shop', shopId);
      link.href = '/staff?' + settingsParams;
      link.hidden = false;
    }
    const memberParams = new URLSearchParams({ date });
    if (shopId !== null) memberParams.set('shop', shopId);
    get('day-members-link').href = '/staff/owner-staff?' + memberParams;
    get('day-home-link').href = '/staff/owner-day?' + memberParams;
    const paymentParams = new URLSearchParams(shopId === null ? {} : { shopId });
    get('day-payments-link').href = '/staff/owner-payments' + (paymentParams.size ? '?' + paymentParams : '');
    const operationsParams = new URLSearchParams(memberParams);
    operationsParams.set('view', 'operations');
    get('day-operations-link').href = '/staff?' + operationsParams;
    if (shopId === null) {
      if (searchDialog.open && calendarChanged) renderSearchResults();
      return;
    }
    const bookingParams = new URLSearchParams({
      view: 'operations', shop: shopId, pickupDate: date < today ? 'next' : date,
    });
    get('day-new-booking').href = '/staff?' + bookingParams + '#assisted-booking';
    try {
      localStorage.setItem(shopStorageKey, shopId);
    } catch {
      // The selected shop is usable even when browser storage is disabled.
    }
    get('planned-pickups').textContent = counts.plannedPickups;
    get('planned-returns').textContent = counts.plannedReturns;
    get('late-pickups').textContent = counts.latePickups;
    get('late-returns').textContent = counts.lateReturns;
    get('online-bikes').textContent = onlineBikes;
    get('day-operations').replaceChildren(...operations.map((operation) => operationRow(operation)));
    get('day-empty').hidden = operations.length > 0;
    renderAttention(attention);
    schedule.hidden = false;
    if (searchDialog.open && calendarChanged) renderSearchResults();
    return data;
  } catch (error) {
    if (current === requestNumber) showError(error);
  } finally {
    if (current === requestNumber && !keepDetails) navigationPending = false;
  }
}

function navigateDay(date) {
  followToday = !date;
  return refreshDay(date);
}

async function refreshCurrentDay() {
  const context = selectedDetails;
  if (!selectedDate || navigationPending || context?.saving) return;
  const pending = refreshDay(followToday ? undefined : selectedDate, { keepDetails: true });
  const current = requestNumber;
  const data = await pending;
  const isCurrent = () => current === requestNumber && isOpen(context) && !context.saving;
  if (!data || !context || !isCurrent()) return;
  try {
    await refreshDetails(data, context, isCurrent);
  } catch (error) {
    if (isCurrent()) announceDetail(detailError, error.message);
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
    const params = new URLSearchParams(location.search);
    const requestedShop = params.get('shop');
    shop.replaceChildren(...shops.map(({ name, id }) => new Option(name, id)));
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
    get('day-shop-control').hidden = shops.length === 0;
    await navigateDay(params.get('date'));
  } catch (error) {
    if (current === requestNumber) showError(error);
  }
}

bindStaffAuth({ onLogin: initializeSession, onLogout: clearSession });
searchButton.addEventListener('click', openSearch);
searchQuery.addEventListener('input', renderSearchResults);
searchQuery.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    searchDialog.close();
  }
});
searchDialog.addEventListener('close', () => {
  if (!get('day-plan').hidden) searchButton.focus();
});
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k' && openSearch()) {
    event.preventDefault();
  }
});
shop.addEventListener('change', () => refreshDay(followToday ? undefined : selectedDate));
previousDay.addEventListener('click', () => navigateDay(adjacentDay(-1)));
nextDay.addEventListener('click', () => navigateDay(adjacentDay(1)));
get('day-today').addEventListener('click', () => navigateDay());
get('day-calendar-open').addEventListener('click', () => {
  visibleMonth = selectedDate.slice(0, 7) + '-01';
  renderCalendar();
  calendarDialog.showModal();
});
get('day-calendar-previous').addEventListener('click', () => {
  visibleMonth = shiftMonth(visibleMonth, -1);
  renderCalendar();
});
get('day-calendar-next').addEventListener('click', () => {
  visibleMonth = shiftMonth(visibleMonth, 1);
  renderCalendar();
});

try {
  await initializeSession(await request('/api/staff/session'));
} catch (error) {
  if (error.status === 401) clearSession();
  else showError(error);
}

setInterval(refreshCurrentDay, 60_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshCurrentDay();
});
