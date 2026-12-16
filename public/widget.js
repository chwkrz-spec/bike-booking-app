import {
  formatAmount, formatDateOnly, formatSlot, formatTimeOnly, get, request, startCountdown, warsawDateKey,
} from './common.js';
import { COUNTRY_CALLING_CODES, splitInternationalPhone, stripLeadingZeros } from './country-codes.js';
import { setRenterLanguage, showRenterError as showError, t } from './renter-language.js';
import { openWidgetContext } from './widget-context.js';

const widget = openWidgetContext();
const resumeToken = location.pathname.match(/^\/checkout-resume\/([\w-]+)$/)?.[1];
const resumeApi = resumeToken && '/api/checkout-resume/' + resumeToken;
const scope = resumeApi ?? widget.scope;
const checkoutKey = 'bike-checkout' + scope;
const attemptKey = 'bike-selection-attempt' + scope;
const draftKey = 'bike-checkout-draft' + scope;
const languageKey = 'bike-checkout-language' + scope;
const languagePicker = get('renter-language');
const phonePrefixSelect = get('phone-prefix');
const phonePrefixDisplay = get('phone-prefix-display');
const phoneInput = get('phone');
const termsDialog = get('full-terms-dialog');

const MONTHS_PL = [
  'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
  'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień',
];
const MONTHS_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAYS_PL = ['Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'So', 'Nd'];
const WEEKDAYS_EN = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

let language = 'pl';
let availableLanguages = ['pl'];
let offer;
let returns = [];
let returnRequest = 0;
let selectedPickupId = '';
let selectedReturnAt = '';
let activeGroup = '__all__';
let openPopoverId = null;
let calendarView = { year: 2026, month: 0 };

const confirmButton = get('confirm-selection');
let activeId = widget.storage.getItem(checkoutKey);
let activeHoldSnapshot = null;
let pendingRefresh;
let stopCountdown = () => {};
let refreshing = false;
let shownTermsVersion;
let pendingQuote;
let draftTimer;
let activeCheckoutSimulator = false;

function syncPhonePrefixDisplay() {
  phonePrefixDisplay.textContent = phonePrefixSelect.value || '+48';
}

function populateCountryPrefixes() {
  const current = phonePrefixSelect.value || '+48';
  const selectedIso = phonePrefixSelect.selectedOptions[0]?.dataset.iso;
  const triggerBtn = document.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'phone-prefix-trigger';
  triggerBtn.append(document.createElement('selectedcontent'));

  const options = COUNTRY_CALLING_CODES.map(({ iso, dial, pl, en }) => {
    const opt = document.createElement('option');
    opt.value = dial;
    opt.dataset.iso = iso;
    const dialSpan = document.createElement('span');
    dialSpan.className = 'dial-code';
    dialSpan.textContent = dial;
    const nameSpan = document.createElement('span');
    nameSpan.className = 'country-name';
    nameSpan.textContent = ' ' + (language === 'en' ? en.trim() : pl);
    opt.append(dialSpan, nameSpan);
    return opt;
  });

  phonePrefixSelect.replaceChildren(triggerBtn, ...options);
  const isoOption = selectedIso && [...phonePrefixSelect.options].find((opt) => opt.dataset.iso === selectedIso);
  if (isoOption) {
    isoOption.selected = true;
  } else if ([...phonePrefixSelect.options].some((opt) => opt.value === current)) {
    phonePrefixSelect.value = current;
  } else {
    phonePrefixSelect.value = '+48';
  }
  syncPhonePrefixDisplay();
}

phonePrefixSelect.addEventListener('change', syncPhonePrefixDisplay);

function useLanguage(value) {
  language = value === 'en' ? 'en' : 'pl';
  languagePicker.value = language;
  setRenterLanguage(language);
  populateCountryPrefixes();
  phoneInput.placeholder = '500 123 456';
}

function closePopovers() {
  for (const [popoverId, btnId] of [
    ['pickup-date-popover', 'pickup-date-btn'],
    ['pickup-time-popover', 'pickup-time-btn'],
    ['return-date-popover', 'return-date-btn'],
    ['return-time-popover', 'return-time-btn'],
  ]) {
    get(popoverId).hidden = true;
    get(btnId).setAttribute('aria-expanded', 'false');
  }
  openPopoverId = null;
}

function setSectionState(sectionId, mode) {
  const section = get(sectionId);
  section.classList.toggle('is-active', mode === 'active');
  section.classList.toggle('is-muted', mode === 'muted');
}

function updateAccordionSummaries() {
  if (offer && selectedPickupId && selectedReturnAt) {
    const shopLabel = offer.shop.name;
    get('step-1-summary-text').textContent = `${shopLabel} · ${formatSlot({ pickupAt: selectedPickupId, returnAt: selectedReturnAt })}`;
  }
  if (offer) {
    const chosen = selectedItems().filter(({ quantity }) => quantity > 0);
    const label = chosen.map(({ itemId, quantity }) => {
      const name = offer.equipment.find(({ id }) => id === itemId)?.name ?? itemId;
      return `${name} × ${quantity}`;
    }).join(', ');
    get('step-2-summary-text').textContent = label
      ? `${label} · ${get('selection-total').textContent}`
      : get('selection-total').textContent;
  }
}

function showStep(step) {
  closePopovers();
  get('loading').hidden = true;
  const inAccordion = ['dates', 'equipment', 'details', 'payment-pending', 'resume-dispatched', 'confirmation'].includes(step);
  get('wizard-accordion').hidden = !inAccordion;
  get('resume-reconfirm').hidden = step !== 'resume-reconfirm';

  const canSwitchShopOrLang = step === 'dates' || step === 'equipment';
  widget.showPicker(canSwitchShopOrLang);
  get('language-picker').hidden = !canSwitchShopOrLang || availableLanguages.length < 2;

  if (!inAccordion) return;
  updateAccordionSummaries();

  const step4Active = ['payment-pending', 'resume-dispatched', 'confirmation'].includes(step);

  const step1Done = step === 'equipment' || step === 'details' || step4Active;
  get('step-1-summary').hidden = !step1Done;
  get('edit-step-1').hidden = step4Active;
  get('step-1-header').hidden = step1Done;
  get('step-1-body').hidden = step !== 'dates';
  setSectionState('acc-step-1', step === 'dates' ? 'active' : 'done');

  const step2Done = step === 'details' || step4Active;
  get('step-2-summary').hidden = !step2Done;
  get('edit-step-2').hidden = step4Active;
  get('step-2-header').hidden = step2Done;
  get('selection').hidden = step !== 'equipment';
  setSectionState('acc-step-2', step === 'equipment' ? 'active' : step === 'dates' ? 'muted' : 'done');

  get('step-3-body').hidden = step !== 'details';
  setSectionState('acc-step-3', step === 'details' ? 'active' : step4Active ? 'done' : 'muted');

  get('step-4-body').hidden = !step4Active;
  get('payment-pending').hidden = step !== 'payment-pending';
  get('resume-dispatched').hidden = step !== 'resume-dispatched';
  get('confirmation').hidden = step !== 'confirmation';
  setSectionState('acc-step-4', step4Active ? 'active' : 'muted');
}

function currentSlot() {
  return returns.find(({ returnAt }) => returnAt === selectedReturnAt);
}

function selectedItems() {
  if (!offer) return [];
  return offer.equipment.map(({ id, kind }) => {
    const raw = get('quantity-' + id)?.valueAsNumber;
    const quantity = Number.isInteger(raw) ? Math.max(0, Math.min(99, raw)) : 0;
    return { itemId: id, kind, quantity };
  });
}

function updateDateTimeButtons() {
  get('pickup-date-label').textContent = selectedPickupId ? formatDateOnly(selectedPickupId) : '—';
  get('pickup-time-label').textContent = selectedPickupId ? formatTimeOnly(selectedPickupId) : '—';
  get('return-date-label').textContent = selectedReturnAt ? formatDateOnly(selectedReturnAt) : '—';
  get('return-time-label').textContent = selectedReturnAt ? formatTimeOnly(selectedReturnAt) : '—';
  const hasValidWindow = Boolean(selectedPickupId && currentSlot());
  get('check-availability').disabled = !hasValidWindow;
}

function renderCalendarPopover(popoverId, availableDatesSet, selectedIsoInstant, onPickDateKey) {
  const panel = get(popoverId);
  const { year, month } = calendarView;
  const monthNames = language === 'en' ? MONTHS_EN : MONTHS_PL;
  const weekdayNames = language === 'en' ? WEEKDAYS_EN : WEEKDAYS_PL;
  const selectedKey = selectedIsoInstant ? warsawDateKey(selectedIsoInstant) : '';

  const header = document.createElement('div');
  header.className = 'cal-header';
  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'cal-nav-btn';
  prevBtn.textContent = '‹';
  prevBtn.setAttribute('aria-label', t('Poprzedni miesiąc', 'Previous month'));
  prevBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    calendarView = month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 };
    renderCalendarPopover(popoverId, availableDatesSet, selectedIsoInstant, onPickDateKey);
  });

  const title = document.createElement('span');
  title.textContent = `${monthNames[month]} ${year}`;

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'cal-nav-btn';
  nextBtn.textContent = '›';
  nextBtn.setAttribute('aria-label', t('Następny miesiąc', 'Next month'));
  nextBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    calendarView = month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 };
    renderCalendarPopover(popoverId, availableDatesSet, selectedIsoInstant, onPickDateKey);
  });
  header.append(prevBtn, title, nextBtn);

  const weekdays = document.createElement('div');
  weekdays.className = 'cal-weekdays';
  for (const wd of weekdayNames) {
    const cell = document.createElement('span');
    cell.textContent = wd;
    weekdays.append(cell);
  }

  const grid = document.createElement('div');
  grid.className = 'cal-grid';
  const firstDow = (new Date(Date.UTC(year, month, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  for (let blank = 0; blank < firstDow; blank += 1) {
    grid.append(document.createElement('span'));
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cal-day' + (key === selectedKey ? ' is-selected' : '');
    btn.textContent = String(day);
    btn.disabled = !availableDatesSet.has(key);
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      closePopovers();
      onPickDateKey(key);
    });
    grid.append(btn);
  }

  panel.replaceChildren(header, weekdays, grid);
}

// Vertical scrollable 30-min time dropdown list (auto-scrolls active time into view)
function renderTimePopover(popoverId, entries, selectedValue, onPickValue) {
  const panel = get(popoverId);
  const list = document.createElement('div');
  list.className = 'time-scroll-list';
  let activeOption = null;

  for (const { value, label } of entries) {
    const row = document.createElement('button');
    row.type = 'button';
    const selected = value === selectedValue;
    row.className = 'time-row-option' + (selected ? ' is-selected' : '');
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(selected));
    row.textContent = label;
    row.addEventListener('click', (event) => {
      event.stopPropagation();
      closePopovers();
      onPickValue(value);
    });
    if (selected) activeOption = row;
    list.append(row);
  }
  panel.replaceChildren(list);
  return activeOption;
}

function openPopover(popoverId, btnId, initialInstant, renderFn) {
  if (openPopoverId === popoverId) {
    closePopovers();
    return;
  }
  closePopovers();
  if (initialInstant) {
    const [y, m] = warsawDateKey(initialInstant).split('-').map(Number);
    calendarView = { year: y, month: m - 1 };
  }
  const activeElement = renderFn();
  const panel = get(popoverId);
  panel.hidden = false;
  get(btnId).setAttribute('aria-expanded', 'true');
  openPopoverId = popoverId;
  if (activeElement && typeof activeElement.scrollIntoView === 'function') {
    activeElement.scrollIntoView({ block: 'center' });
  }
}

function applyGroupFilter() {
  if (!offer) return;
  for (const tab of get('equipment-tabs').querySelectorAll('[role="tab"]')) {
    tab.setAttribute('aria-selected', String(tab.dataset.group === activeGroup));
  }
  for (const row of get('equipment-quantities').querySelectorAll('.equip-row')) {
    row.hidden = activeGroup !== '__all__' && row.dataset.group !== activeGroup;
  }
}

function showPrice() {
  if (!offer) return;
  const slot = currentSlot();

  for (const { id } of offer.equipment) {
    const isAvailable = Boolean(slot?.availableItems?.[id]);
    const input = get('quantity-' + id);
    const row = input.closest('.equip-row');
    const priceNode = get('unit-price-' + id);
    const unavailableNode = get('unavailable-' + id);

    priceNode.textContent = slot ? formatAmount(slot.itemTotals[id], offer.currency) : '—';
    input.disabled = !slot || !isAvailable;
    if (!isAvailable) input.value = '0';
    row.classList.toggle('is-unavailable', Boolean(slot && !isAvailable));
    unavailableNode.hidden = !slot || isAvailable;
    unavailableNode.textContent = t('Niedostępny', 'Unavailable');
  }

  const items = selectedItems();
  const valid = Boolean(slot) &&
    items.some(({ kind, quantity }) => kind === 'bike' && quantity > 0) &&
    items.every(({ itemId, quantity }) => (
      Number.isInteger(quantity) &&
      quantity >= 0 &&
      quantity <= 99 &&
      (quantity === 0 || Boolean(slot.availableItems?.[itemId]))
    ));
  confirmButton.disabled = !valid;
  const total = valid ? items.reduce((sum, { itemId, quantity }) => sum + slot.itemTotals[itemId] * quantity, 0) : null;
  get('selection-total').textContent = total === null ? '—' : formatAmount(total, offer.currency);
}

function buildEquipmentStep() {
  const groups = [...new Set(offer.equipment.map(({ group }) => group).filter(Boolean))];
  if (!groups.includes(activeGroup)) activeGroup = '__all__';

  const tabsContainer = get('equipment-tabs');
  if (groups.length > 1) {
    const allEntries = [['__all__', t('Wszystkie', 'All')], ...groups.map((g) => [g, g])];
    tabsContainer.replaceChildren(...allEntries.map(([key, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'group-tab';
      btn.setAttribute('role', 'tab');
      btn.dataset.group = key;
      btn.setAttribute('aria-selected', String(key === activeGroup));
      btn.textContent = label;
      btn.addEventListener('click', () => {
        activeGroup = key;
        applyGroupFilter();
      });
      return btn;
    }));
    tabsContainer.hidden = false;
  } else {
    tabsContainer.replaceChildren();
    tabsContainer.hidden = true;
  }

  get('equipment-quantities').replaceChildren(...offer.equipment.map(({ id, name, group }) => {
    const row = document.createElement('div');
    row.className = 'equip-row';
    row.dataset.group = group || '';

    const info = document.createElement('div');
    info.className = 'equip-info';
    const label = document.createElement('label');
    label.textContent = name;
    label.htmlFor = 'quantity-' + id;

    const meta = document.createElement('div');
    meta.className = 'equip-meta';
    const unitPrice = document.createElement('span');
    unitPrice.id = 'unit-price-' + id;
    const unavailable = document.createElement('span');
    unavailable.id = 'unavailable-' + id;
    unavailable.className = 'unavailable-tag';
    unavailable.hidden = true;
    meta.append(unitPrice, unavailable);
    info.append(label, meta);

    const input = document.createElement('input');
    input.id = 'quantity-' + id;
    input.className = 'qty-input-2digit';
    input.type = 'number';
    input.min = '0';
    input.max = '99';
    input.step = '1';
    input.inputMode = 'numeric';
    input.value = '0';
    input.required = true;

    row.append(info, input);
    return row;
  }));

  applyGroupFilter();
}

function offerPath(pickupAt, requestedLanguage = language) {
  const params = new URLSearchParams();
  if (widget.shopId) params.set('shopId', widget.shopId);
  if (pickupAt) params.set('pickupAt', pickupAt);
  if (requestedLanguage === 'en') params.set('language', requestedLanguage);
  if (activeId && !resumeApi) params.set('excludeCheckoutId', activeId);
  return widget.apiPrefix + '/offer?' + params;
}

async function loadReturns(previousReturn) {
  const attempt = ++returnRequest;
  confirmButton.disabled = true;
  get('return-date-btn').disabled = true;
  get('return-time-btn').disabled = true;
  returns = [];
  selectedReturnAt = '';
  updateDateTimeButtons();
  showPrice();
  try {
    if (selectedPickupId) {
      const result = await request(offerPath(selectedPickupId));
      if (attempt !== returnRequest) return;
      returns = result.slots;
    }
    const preferred = typeof previousReturn === 'string' && returns.some(({ returnAt }) => returnAt === previousReturn)
      ? previousReturn
      : offer.slots.find(({ id }) => id === selectedPickupId)?.returnAt ?? returns[0]?.returnAt ?? '';
    selectedReturnAt = returns.some(({ returnAt }) => returnAt === preferred) ? preferred : (returns[0]?.returnAt ?? '');
    const disabled = returns.length === 0;
    get('return-date-btn').disabled = disabled;
    get('return-time-btn').disabled = disabled;
    get('no-slots').hidden = offer.slots.length > 0 && returns.length > 0;
    updateDateTimeButtons();
    showPrice();
  } catch (error) {
    if (attempt === returnRequest) showError(error);
  }
}

function renderSeller(shop) {
  get('shop-name').textContent = shop.name;
  get('shop-description').textContent = shop.description;
  get('shop-description').hidden = !shop.description;
  get('legal-name').textContent = shop.seller.legalName;
  get('seller-nip').textContent = 'NIP ' + shop.seller.nip;
  get('seller').hidden = false;

  get('modal-seller-name').textContent = shop.seller.legalName;
  get('modal-seller-address').textContent = shop.seller.address;
  get('modal-seller-nip').textContent = 'NIP ' + shop.seller.nip;
}

function renderTermsSummary(seller, policy) {
  if (seller) {
    get('seller-full-line').textContent = t(
      `Sprzedawca: ${seller.legalName}, ${seller.address}, NIP ${seller.nip}.`,
      `Seller: ${seller.legalName}, ${seller.address}, NIP ${seller.nip}.`,
    );
    get('modal-seller-name').textContent = seller.legalName;
    get('modal-seller-address').textContent = seller.address;
    get('modal-seller-nip').textContent = 'NIP ' + seller.nip;
  }
  const freeMin = policy?.freeCancellationMinutes ?? 1440;
  const latePct = policy?.lateRefundPercent ?? 50;
  const graceMin = policy?.noShowGraceMinutes ?? 30;
  const bullets = language === 'en'
    ? [
      'Unpaid equipment returns to the online pool once the 15-minute checkout hold or payment window expires.',
      `Full refund (100%) when cancelled more than ${freeMin} min before pickup; ${latePct}% refund at or after that cutoff.`,
      `No-Show after ${graceMin} min past scheduled pickup is non-refundable.`,
    ]
    : [
      'Nieopłacony sprzęt wraca do puli online po wygaśnięciu 15-minutowej blokady lub okna płatności.',
      `100% zwrotu przy anulowaniu powyżej ${freeMin} min przed odbiorem; później ${latePct}% przedpłaty.`,
      `Nieodebranie sprzętu po ${graceMin} min od planowanego odbioru (No-Show) skutkuje brakiem zwrotu.`,
    ];
  get('terms-summary-list').replaceChildren(...bullets.map((line) => {
    const li = document.createElement('li');
    li.textContent = line;
    return li;
  }));
}

async function selection(preferredLanguage = widget.storage.getItem(languageKey), preserve = false) {
  const pickup = preserve ? selectedPickupId : '';
  const returned = preserve ? selectedReturnAt : '';
  const quantities = preserve ? selectedItems() : [];

  const polish = await request(offerPath(undefined, 'pl'));
  availableLanguages = polish.languages;
  useLanguage(availableLanguages.includes(preferredLanguage) ? preferredLanguage : 'pl');
  offer = language === 'en' ? await request(offerPath()) : polish;
  widget.syncShops(offer.shops, offer.shop.id);
  renderSeller(offer.shop);
  renderTermsSummary(offer.shop.seller, offer.policy);
  buildEquipmentStep();

  if (preserve) {
    for (const { itemId, quantity } of quantities) {
      const input = get('quantity-' + itemId);
      if (input && Number.isInteger(quantity)) input.value = String(quantity);
    }
  }

  selectedPickupId = offer.slots.some(({ id }) => id === pickup) ? pickup : (offer.slots[0]?.id ?? '');
  get('pickup-date-btn').disabled = offer.slots.length === 0;
  get('pickup-time-btn').disabled = offer.slots.length === 0;
  get('no-slots').hidden = offer.slots.length > 0;
  await loadReturns(returned);
}

function composedPhone() {
  const subscriber = stripLeadingZeros(phoneInput.value).trim();
  if (!subscriber) return '';
  return `${phonePrefixSelect.value || '+48'} ${subscriber}`;
}

function details() {
  const values = new FormData(get('details'));
  return {
    email: String(values.get('email') ?? ''),
    phone: composedPhone(),
    riderHeights: values.getAll('riderHeight').map((value) => (value ? Number(value) : null)),
    acceptedTerms: values.has('acceptedTerms'),
    requestResumeLink: values.has('requestResumeLink'),
    termsVersion: shownTermsVersion,
  };
}

function createCmInputBox(index, currentValue = '') {
  const group = document.createElement('div');
  group.className = 'cm-input-group';
  const input = document.createElement('input');
  input.id = 'height-' + index;
  input.name = 'riderHeight';
  input.type = 'number';
  input.min = '50';
  input.max = '250';
  input.step = '1';
  input.placeholder = '175';
  input.required = true;
  if (currentValue !== undefined && currentValue !== null && currentValue !== '') {
    input.value = String(currentValue);
  }
  const unit = document.createElement('span');
  unit.className = 'cm-unit';
  unit.setAttribute('aria-hidden', 'true');
  unit.textContent = 'cm';
  group.append(input, unit);
  return group;
}

// Renders Rider Heights grouped vertically under one card per selected Bike Category
function renderHeightFields(items) {
  const container = get('rider-heights');
  const existingValues = Array.from(container.querySelectorAll('input'), (el) => el.value);
  const bikeGroups = items.filter(({ kind, quantity }) => kind === 'bike' && quantity > 0);
  container.closest('fieldset').hidden = bikeGroups.length === 0;

  let globalIdx = 0;
  const cards = bikeGroups.map(({ name, quantity }) => {
    const card = document.createElement('div');
    card.className = 'bike-category-card';
    const header = document.createElement('div');
    header.className = 'bike-category-header';
    const title = document.createElement('span');
    title.textContent = name;
    const countBadge = document.createElement('span');
    countBadge.textContent = language === 'en'
      ? (quantity === 1 ? '1 bike' : `${quantity} bikes`)
      : `${quantity} szt.`;
    header.append(title, countBadge);

    const rows = document.createElement('div');
    rows.className = 'bike-category-rows';
    for (let i = 0; i < quantity; i += 1) {
      const riderNumber = globalIdx + 1;
      const row = document.createElement('div');
      row.className = 'rider-row';
      const left = document.createElement('div');
      left.className = 'rider-row-left';
      const numBadge = document.createElement('span');
      numBadge.className = 'rider-num-badge';
      numBadge.setAttribute('aria-hidden', 'true');
      numBadge.textContent = `#${riderNumber}`;
      const label = document.createElement('label');
      label.htmlFor = 'height-' + globalIdx;
      label.textContent = t(`Uczestnik ${riderNumber}`, `Rider ${riderNumber}`);
      left.append(numBadge, label);

      row.append(left, createCmInputBox(globalIdx, existingValues[globalIdx]));
      rows.append(row);
      globalIdx += 1;
    }
    card.append(header, rows);
    return card;
  });
  container.replaceChildren(...cards);
}

function restoreDraft() {
  const draft = JSON.parse(widget.storage.getItem(draftKey) ?? '{}');
  const heights = draft.riderHeights ?? [draft.riderHeight];
  get('email').value = draft.email || '';
  const { dial, subscriber } = splitInternationalPhone(draft.phone || '');
  if ([...phonePrefixSelect.options].some((opt) => opt.value === dial)) {
    phonePrefixSelect.value = dial;
  } else {
    phonePrefixSelect.value = '+48';
  }
  syncPhonePrefixDisplay();
  phoneInput.value = subscriber;
  get('accept-terms').checked = Boolean(draft.acceptedTerms) && draft.termsVersion === shownTermsVersion;
  get('request-resume-link').checked = Boolean(draft.requestResumeLink);
  for (const [index, input] of get('rider-heights').querySelectorAll('input').entries()) {
    input.value = heights[index] || '';
  }
}

function clearCheckout() {
  activeId = undefined;
  activeHoldSnapshot = null;
  activeCheckoutSimulator = false;
  widget.storage.removeItem(checkoutKey);
  widget.storage.removeItem(attemptKey);
  widget.storage.removeItem(draftKey);
  clearTimeout(draftTimer);
  get('details').reset();
  phonePrefixSelect.value = '+48';
  syncPhonePrefixDisplay();
}

async function syncFormSelectionFromCheckout(checkout) {
  if (!offer || offer.shop.id !== checkout.shopId || language !== checkout.language) {
    widget.selectShop(checkout.shopId);
    await selection(checkout.language, false);
  }
  if (offer.slots.some(({ id }) => id === checkout.pickupAt)) {
    selectedPickupId = checkout.pickupAt;
    await loadReturns(checkout.returnAt);
  }
  for (const { id } of offer.equipment) {
    const input = get('quantity-' + id);
    const matched = checkout.items.find(({ itemId }) => itemId === id);
    if (input) input.value = String(matched ? matched.quantity : 0);
  }
  showPrice();
}

async function showCheckout(checkout) {
  useLanguage(checkout.language);
  activeCheckoutSimulator = Boolean(checkout.paymentSimulator ?? offer?.paymentSimulator);
  get('payment-simulator-hint').hidden = !activeCheckoutSimulator;
  stopCountdown();
  clearInterval(pendingRefresh);
  const summary = checkout.items.map(({ name, quantity }) => name + ' × ' + quantity).join(', ');
  const slotLine = summary + ' · ' + formatSlot(checkout);
  const formattedTotal = formatAmount(checkout.total, checkout.currency);
  get('selected-slot').textContent = slotLine;
  get('checkout-total').textContent = formattedTotal;
  get('reconfirm-slot').textContent = slotLine;
  get('reconfirm-total').textContent = formattedTotal;

  if (checkout.status === 'reconfirm') {
    pendingQuote = checkout.quoteVersion;
    showStep('resume-reconfirm');
  } else if (checkout.status === 'unavailable') {
    showStep(null);
    showError(new Error(checkout.reason));
  } else if (checkout.status === 'expired' || checkout.status === 'refund_started') {
    if (checkout.status === 'expired' && !resumeApi && (checkout.resumeMessage || checkout.resumeDispatched)) {
      const resumeLink = get('resume-message-link');
      if (checkout.resumeMessage?.resumeUrl) {
        resumeLink.href = checkout.resumeMessage.resumeUrl;
        resumeLink.hidden = false;
        get('resume-sent').textContent = t(
          'Okno płatności wygasło. Link do dokończenia rezerwacji (ważny 24 h) zapisano w symulowanej wiadomości.',
          'The payment window expired. Your 24-hour link to finish booking was saved in a simulated message.',
        );
      } else {
        resumeLink.removeAttribute('href');
        resumeLink.hidden = true;
        get('resume-sent').textContent = t(
          'Okno płatności wygasło. Link do dokończenia rezerwacji (ważny 24 h) został wysłany na Twój adres e-mail.',
          'The payment window expired. A 24-hour link to finish booking has been sent to your email address.',
        );
      }
      showStep('resume-dispatched');
      return;
    }
    const message = checkout.status === 'refund_started'
      ? (await request('/api/checkouts/' + checkout.id + '/payment-failure')).content
      : t('Blokada wygasła. Wybierz termin ponownie.', 'Your checkout hold has expired. Choose a time again.');
    if (resumeApi) {
      showStep(null);
    } else {
      clearCheckout();
      await selection();
      showStep('dates');
    }
    showError(new Error(message));
  } else if (['confirmed', 'cancelled', 'no_show'].includes(checkout.status)) {
    const message = await request('/api/checkouts/' + checkout.id + '/confirmation');
    const labels = {
      confirmed: t('Rezerwacja potwierdzona', 'Booking confirmed'),
      cancelled: t('Rezerwacja anulowana', 'Booking cancelled'),
      no_show: t('Sprzęt nieodebrany', 'Equipment not collected'),
    };
    get('confirmation-heading').textContent = labels[checkout.status];
    const hasBookingUrl = Boolean(message.bookingUrl);
    const manageBooking = get('manage-booking');
    if (hasBookingUrl) manageBooking.href = message.bookingUrl;
    else manageBooking.removeAttribute('href');
    manageBooking.hidden = !hasBookingUrl;
    get('confirmation-email-label').textContent = hasBookingUrl
      ? t('Adres potwierdzenia w symulatorze ', 'Simulated confirmation sent to ')
      : t('Wysłano prywatny link z potwierdzeniem na adres ', 'Private confirmation link sent to ');
    get('booking-number').textContent = t('Numer rezerwacji ', 'Booking reference ') + message.bookingId;
    get('confirmation-email').textContent = message.to;
    showStep('confirmation');
  } else if (['payment', 'processing'].includes(checkout.status)) {
    const processing = checkout.status === 'processing';
    const hasPaymentUrl = Boolean(checkout.paymentUrl);
    const deadline = get('widget-payment-deadline');
    const reopenPayment = get('reopen-payment');
    if (hasPaymentUrl) reopenPayment.href = checkout.paymentUrl;
    else reopenPayment.removeAttribute('href');
    reopenPayment.hidden = processing || !hasPaymentUrl;
    get('payment-pending-notice').hidden = processing || hasPaymentUrl;
    if (!processing && !hasPaymentUrl) {
      get('payment-pending-notice').textContent = t(
        'Płatność oczekuje na potwierdzenie.',
        'Payment is awaiting confirmation.',
      );
    }
    deadline.parentElement.hidden = processing;
    get('resume-scheduled-hint').hidden = processing || !checkout.resumeRequested;
    showStep('payment-pending');
    if (!processing) stopCountdown = startCountdown(deadline, checkout, refresh);
    pendingRefresh = setInterval(refresh, 1500);
  } else {
    activeHoldSnapshot = {
      id: checkout.id,
      shopId: checkout.shopId,
      slotId: checkout.pickupAt,
      returnAt: checkout.returnAt,
      language: checkout.language,
      items: checkout.items.map(({ itemId, quantity }) => ({ itemId, quantity })),
      expiresAt: checkout.expiresAt,
    };
    await syncFormSelectionFromCheckout(checkout);
    renderHeightFields(checkout.items);
    get('terms').textContent = checkout.terms;
    renderTermsSummary(checkout.seller ?? offer?.shop?.seller, checkout.policy ?? offer?.policy);
    shownTermsVersion = checkout.termsVersion;
    restoreDraft();
    showStep('details');
    stopCountdown = startCountdown(get('hold-deadline'), checkout, refresh);
  }
}

async function showResumed({ checkout, draft, shop }) {
  activeId = checkout.id;
  widget.storage.setItem(draftKey, JSON.stringify(draft));
  renderSeller(shop);
  await showCheckout(checkout);
}

async function refresh() {
  if ((!activeId && !resumeApi) || refreshing) return;
  refreshing = true;
  try {
    if (resumeApi) await showResumed(await request(resumeApi));
    else await showCheckout(await request('/api/checkouts/' + activeId));
  } catch (error) {
    if (resumeApi && error.status === 410) {
      stopCountdown();
      clearInterval(pendingRefresh);
      showStep(null);
    }
    showError(error);
  } finally {
    refreshing = false;
  }
}

function savedAttempt() {
  return JSON.parse(widget.storage.getItem(attemptKey) ?? 'null');
}

async function confirmSelection(attempt, previousStep = 'equipment') {
  try {
    const checkout = await request(widget.apiPrefix + '/checkouts', attempt);
    activeId = checkout.id;
    widget.storage.setItem(checkoutKey, activeId);
    await showCheckout(checkout);
  } catch (error) {
    if (error.status === 400) {
      widget.storage.removeItem(attemptKey);
      await selection(language, true);
    }
    showStep(previousStep);
    showError(error);
  }
}

// Popover interactions for Step 1 split date & 30-min scrollable time controls
get('pickup-date-btn').addEventListener('click', (event) => {
  event.stopPropagation();
  if (!offer?.slots.length) return;
  const availableDates = new Set(offer.slots.map(({ pickupAt }) => warsawDateKey(pickupAt)));
  openPopover('pickup-date-popover', 'pickup-date-btn', selectedPickupId, () => {
    renderCalendarPopover('pickup-date-popover', availableDates, selectedPickupId, async (pickedKey) => {
      const currentTime = selectedPickupId ? formatTimeOnly(selectedPickupId) : '';
      const sameDaySlots = offer.slots.filter(({ pickupAt }) => warsawDateKey(pickupAt) === pickedKey);
      const nextSlot = sameDaySlots.find(({ pickupAt }) => formatTimeOnly(pickupAt) === currentTime) ?? sameDaySlots[0];
      if (nextSlot && nextSlot.id !== selectedPickupId) {
        selectedPickupId = nextSlot.id;
        await loadReturns(selectedReturnAt);
      }
    });
  });
});

get('pickup-time-btn').addEventListener('click', (event) => {
  event.stopPropagation();
  if (!offer?.slots.length || !selectedPickupId) return;
  const currentKey = warsawDateKey(selectedPickupId);
  const daySlots = offer.slots
    .filter(({ pickupAt }) => warsawDateKey(pickupAt) === currentKey)
    .map(({ id, pickupAt }) => ({ value: id, label: formatTimeOnly(pickupAt) }));
  openPopover('pickup-time-popover', 'pickup-time-btn', selectedPickupId, () => (
    renderTimePopover('pickup-time-popover', daySlots, selectedPickupId, async (pickedId) => {
      if (pickedId !== selectedPickupId) {
        selectedPickupId = pickedId;
        await loadReturns(selectedReturnAt);
      }
    })
  ));
});

get('return-date-btn').addEventListener('click', (event) => {
  event.stopPropagation();
  if (!returns.length) return;
  const availableDates = new Set(returns.map(({ returnAt }) => warsawDateKey(returnAt)));
  openPopover('return-date-popover', 'return-date-btn', selectedReturnAt, () => {
    renderCalendarPopover('return-date-popover', availableDates, selectedReturnAt, (pickedKey) => {
      const currentTime = selectedReturnAt ? formatTimeOnly(selectedReturnAt) : '';
      const sameDay = returns.filter(({ returnAt }) => warsawDateKey(returnAt) === pickedKey);
      const next = sameDay.find(({ returnAt }) => formatTimeOnly(returnAt) === currentTime) ?? sameDay[0];
      if (next) {
        selectedReturnAt = next.returnAt;
        updateDateTimeButtons();
        showPrice();
      }
    });
  });
});

get('return-time-btn').addEventListener('click', (event) => {
  event.stopPropagation();
  if (!returns.length || !selectedReturnAt) return;
  const currentKey = warsawDateKey(selectedReturnAt);
  const dayReturns = returns
    .filter(({ returnAt }) => warsawDateKey(returnAt) === currentKey)
    .map(({ returnAt }) => ({ value: returnAt, label: formatTimeOnly(returnAt) }));
  openPopover('return-time-popover', 'return-time-btn', selectedReturnAt, () => (
    renderTimePopover('return-time-popover', dayReturns, selectedReturnAt, (pickedReturnAt) => {
      selectedReturnAt = pickedReturnAt;
      updateDateTimeButtons();
      showPrice();
    })
  ));
});

document.addEventListener('click', () => {
  if (openPopoverId) closePopovers();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && openPopoverId) closePopovers();
});

// Step navigation buttons
get('check-availability').addEventListener('click', () => {
  get('error').hidden = true;
  showPrice();
  showStep('equipment');
});
get('back-to-dates').addEventListener('click', () => {
  get('error').hidden = true;
  showStep('dates');
});
get('edit-step-1').addEventListener('click', () => {
  get('error').hidden = true;
  showStep('dates');
});
get('edit-step-2').addEventListener('click', () => {
  get('error').hidden = true;
  showStep('equipment');
});
get('back-to-equipment').addEventListener('click', () => {
  get('error').hidden = true;
  showStep('equipment');
});

// Phone leading-zero & non-digit prevention
phoneInput.addEventListener('beforeinput', (event) => {
  if (typeof event.data === 'string' && phoneInput.selectionStart === 0 && /^[\s0]+$/.test(event.data)) {
    event.preventDefault();
  }
});
phoneInput.addEventListener('input', () => {
  const cleaned = stripLeadingZeros(phoneInput.value);
  if (phoneInput.value !== cleaned) phoneInput.value = cleaned;
});

// Detailed Terms Modal Dialog
get('open-full-terms').addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  termsDialog.showModal();
});
get('close-full-terms').addEventListener('click', () => {
  termsDialog.close();
});
termsDialog.addEventListener('click', (event) => {
  if (event.target === termsDialog) termsDialog.close();
});

// Shop & Language pickers
get('widget-shop').addEventListener('change', async (event) => {
  widget.selectShop(event.target.value);
  get('error').hidden = true;
  get('seller').hidden = true;
  showStep(null);
  get('loading').hidden = false;
  try {
    await selection();
    showStep('dates');
  } catch (error) {
    get('loading').hidden = true;
    widget.showPicker(true);
    showError(error);
  }
});

languagePicker.addEventListener('change', async () => {
  const requested = languagePicker.value;
  const inEquipment = !get('selection').hidden;
  languagePicker.disabled = get('widget-shop').disabled = true;
  confirmButton.disabled = true;
  get('error').hidden = true;
  try {
    await selection(requested, true);
    widget.storage.setItem(languageKey, language);
    showStep(inEquipment ? 'equipment' : 'dates');
  } catch (error) {
    showError(error);
  } finally {
    languagePicker.disabled = get('widget-shop').disabled = false;
    showPrice();
  }
});

get('equipment').addEventListener('input', (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.type === 'number' && target.value !== '') {
    const parsed = Number.parseInt(target.value, 10);
    if (!Number.isNaN(parsed)) {
      const clamped = Math.max(0, Math.min(99, parsed));
      if (String(clamped) !== target.value) target.value = String(clamped);
    }
  }
  showPrice();
});

get('selection').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter ?? confirmButton;
  button.disabled = true;
  get('widget-shop').disabled = true;
  get('error').hidden = true;
  try {
    const slotId = selectedPickupId;
    const returnAt = selectedReturnAt;
    const items = selectedItems().filter(({ quantity }) => quantity > 0).map(({ itemId, quantity }) => ({ itemId, quantity }));

    if (activeId && activeHoldSnapshot &&
        activeHoldSnapshot.id === activeId &&
        activeHoldSnapshot.shopId === offer.shop.id &&
        activeHoldSnapshot.slotId === slotId &&
        activeHoldSnapshot.returnAt === returnAt &&
        activeHoldSnapshot.language === language &&
        JSON.stringify(activeHoldSnapshot.items) === JSON.stringify(items)) {
      await refresh();
      return;
    }

    let attempt = savedAttempt();
    const replaceCheckoutId = activeId || undefined;
    if (attempt?.slotId !== slotId || (attempt.language ?? 'pl') !== language || attempt.shopId !== offer.shop.id ||
        attempt.returnAt !== returnAt || attempt.replaceCheckoutId !== replaceCheckoutId ||
        JSON.stringify(attempt.items) !== JSON.stringify(items)) {
      attempt = {
        requestId: crypto.randomUUID(),
        slotId,
        returnAt,
        shopId: offer.shop.id,
        items,
        language,
        ...(replaceCheckoutId && { replaceCheckoutId }),
      };
      widget.storage.setItem(attemptKey, JSON.stringify(attempt));
    }
    await confirmSelection(attempt, 'equipment');
  } catch (error) {
    showError(error);
  } finally {
    showPrice();
    get('widget-shop').disabled = false;
  }
});

get('details').addEventListener('input', () => {
  const draft = details();
  widget.storage.setItem(draftKey, JSON.stringify(draft));
  if (!activeId) return;
  const id = activeId;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => request('/api/checkouts/' + id + '/resume-draft', draft).catch(() => {}), 250);
});

get('resume-confirm').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  get('error').hidden = true;
  try {
    await showResumed(await request(resumeApi + '/confirm', { quoteVersion: pendingQuote }));
  } catch (error) {
    if (error.status === 409) await refresh();
    showError(error);
  } finally {
    button.disabled = false;
  }
});

get('details').addEventListener('submit', async (event) => {
  event.preventDefault();
  const subscriber = stripLeadingZeros(phoneInput.value).trim();
  phoneInput.value = subscriber;
  if (!subscriber) {
    phoneInput.focus();
    showError(new Error('Podaj prawidłowy numer telefonu.'));
    return;
  }

  const button = event.submitter ?? get('proceed-to-payment');
  button.disabled = true;
  get('error').hidden = true;
  const popup = activeCheckoutSimulator ? window.open('', '_blank', 'popup,width=620,height=720') : null;
  if (popup) popup.opener = null;
  try {
    const checkout = await request('/api/checkouts/' + activeId + '/payment', details());
    if (popup && checkout.status === 'payment' && checkout.paymentUrl) popup.location.href = checkout.paymentUrl;
    else popup?.close();
    await showCheckout(checkout);
  } catch (error) {
    popup?.close();
    if (error.status === 409) await refresh();
    showError(error);
  } finally {
    button.disabled = false;
  }
});

async function resetToStart() {
  if (resumeApi) {
    window.location.assign('/');
    return;
  }
  clearCheckout();
  get('error').hidden = true;
  try {
    await selection();
    showStep('dates');
  } catch (error) {
    showError(error);
  }
}

get('new-booking').addEventListener('click', resetToStart);
get('restart-after-expiry').addEventListener('click', resetToStart);

populateCountryPrefixes();

try {
  if (resumeApi) {
    await showResumed(await request(resumeApi));
  } else {
    await widget.load();
    await selection();
    const attempt = savedAttempt();
    if (activeId) await refresh();
    else if (attempt) await confirmSelection(attempt, 'equipment');
    else showStep('dates');
  }
} catch (error) {
  get('loading').hidden = true;
  showError(error);
}
