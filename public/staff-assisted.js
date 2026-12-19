import { formatAmount, formatInstant, get, request, showError, warsawDateKey } from './common.js';

export function setupAssistedBooking(saves) {
  const section = get('assisted-booking');
  const linkToReplace = get('staff-link-to-replace');
  const language = get('staff-checkout-language');
  const form = get('staff-payment-link');
  const pickup = get('staff-pickup');
  const pickupDate = get('staff-pickup-date');
  const dateControl = get('staff-pickup-date-control');
  const noSlots = get('staff-no-slots');
  const returns = get('staff-return');
  const quantities = get('staff-quantities');
  const recipient = get('staff-renter-email');
  const phone = get('staff-renter-phone');
  const message = get('staff-message');
  const submit = form.querySelector('button');
  let shopPath;
  let initialDate;
  let searchNearest;
  let offer;
  let links = [];
  let slots = [];
  let inputs = [];
  let requestId;
  let version = 0;

  function selection() {
    const slot = slots.find(({ returnAt }) => returnAt === returns.value);
    const items = inputs.map(({ itemId, kind, input }) => ({ itemId, kind, quantity: input.valueAsNumber }));
    for (const { itemId, input, availability } of inputs) {
      const max = slot?.availableQuantities[itemId] ?? 0;
      input.max = max;
      input.disabled = !slot;
      availability.textContent = slot ? 'Dostępne: ' + max : '';
    }
    const valid = slot && items.some(({ kind, quantity }) => kind === 'bike' && quantity > 0)
      && items.every(({ itemId, quantity }) => Number.isInteger(quantity) && quantity >= 0 && quantity <= slot.availableQuantities[itemId]);
    if (!valid) return null;
    return {
      items: items.filter(({ quantity }) => quantity > 0),
      total: items.reduce((sum, { itemId, quantity }) => sum + slot.itemTotals[itemId] * quantity, 0),
    };
  }

  function showPrice() {
    const selected = selection();
    submit.disabled = !selected;
    get('staff-selection-total').textContent = selected ? formatAmount(selected.total, offer.currency) : '—';
  }

  function clearMessage() {
    requestId = undefined;
    message.hidden = true;
  }

  function equipmentInputs(equipment) {
    inputs = equipment.map(({ id, name, kind }) => {
      const input = document.createElement('input');
      input.id = 'staff-quantity-' + id;
      input.type = 'number';
      input.min = 0;
      input.value = 0;
      input.required = true;

      const label = document.createElement('label');
      label.htmlFor = input.id;
      label.textContent = name + ' (liczba sztuk)';
      const availability = document.createElement('span');
      availability.id = input.id + '-availability';
      availability.className = 'hint';
      input.setAttribute('aria-describedby', availability.id);
      const row = document.createElement('div');
      row.append(label, input, availability);
      return { itemId: id, kind, input, availability, row };
    });
    quantities.replaceChildren(...inputs.map(({ row }) => row));
  }

  function offerPath(pickupAt) {
    const params = new URLSearchParams();
    if (linkToReplace.value) params.set('replacing', linkToReplace.value);
    if (pickupAt) params.set('pickupAt', pickupAt);
    return shopPath + '/assisted-offer?' + params;
  }

  async function loadReturns(preferredReturn) {
    const current = ++version;
    const pickupAt = pickup.value;
    slots = [];
    returns.replaceChildren();
    returns.disabled = true;
    showPrice();
    if (pickupAt) {
      try {
        const result = await request(offerPath(pickupAt));
        if (current !== version) return;
        slots = result.slots;
      } catch (error) {
        if (current === version) showError(error);
        return;
      }
    }
    returns.replaceChildren(...slots.map(({ returnAt }) => new Option(formatInstant(returnAt), returnAt)));
    if (preferredReturn && slots.length > 0) {
      if (slots.some(({ returnAt }) => returnAt === preferredReturn)) returns.value = preferredReturn;
      else {
        returns.prepend(new Option('Wybierz nowy termin zwrotu', ''));
        returns.value = '';
      }
    }
    returns.disabled = slots.length === 0;
    const hasPickupOptions = pickup.options.length > 0;
    noSlots.hidden = slots.length > 0 || (!pickupAt && hasPickupOptions);
    noSlots.textContent = !dateControl.hidden && !pickupAt
      ? (pickupDate.value ? 'Brak dostępnych terminów w tym dniu. Wybierz inną datę.' : 'Wybierz datę odbioru.')
      : 'Brak dostępnych terminów.';
    form.hidden = !hasPickupOptions;
    showPrice();
  }

  function loadPickups(original) {
    dateControl.hidden = !initialDate || Boolean(original);
    if (!dateControl.hidden && searchNearest) {
      pickupDate.value = offer.slots[0] ? warsawDateKey(offer.slots[0].pickupAt) : '';
      searchNearest = false;
    }
    const available = dateControl.hidden ? offer.slots : offer.slots.filter(
      ({ pickupAt }) => warsawDateKey(pickupAt) === pickupDate.value,
    );
    pickup.replaceChildren(...available.map(({ pickupAt }) => new Option(formatInstant(pickupAt), pickupAt)));
  }

  async function loadOffer(original) {
    const current = ++version;
    form.hidden = true;
    dateControl.hidden = true;
    noSlots.hidden = true;
    try {
      const result = await request(offerPath());
      if (current !== version) return;
      offer = result;
      form.reset();
      equipmentInputs(offer.equipment);
      loadPickups(original);
      language.replaceChildren(...offer.languages.map((value) => new Option(value === 'en' ? 'Angielski' : 'Polski', value)));
      get('staff-language-controls').hidden = offer.languages.length < 2;
      submit.textContent = original ? 'Wyślij poprawiony link' : 'Wyślij link do płatności';
      if (original) {
        if (offer.slots.some(({ pickupAt }) => pickupAt === original.pickupAt)) pickup.value = original.pickupAt;
        else if (offer.slots.length > 0) {
          pickup.prepend(new Option('Wybierz nowy termin odbioru', ''));
          pickup.value = '';
        }
        recipient.value = original.email;
        phone.value = original.phone ?? '';
        if (offer.languages.includes(original.language)) language.value = original.language;
        for (const { itemId, input } of inputs) {
          input.value = original.items.find((item) => item.itemId === itemId)?.quantity ?? 0;
        }
      }
      await loadReturns(original?.returnAt);
    } catch (error) {
      if (current === version) showError(error);
    }
  }

  async function loadLinks() {
    const current = ++version;
    const result = await request(shopPath + '/payment-links');
    if (current !== version) return false;
    links = result;
    linkToReplace.replaceChildren(new Option('Nowa rezerwacja', ''), ...links.map((link) => {
      const status = link.status === 'expired' ? ' · Termin płatności minął' : '';
      return new Option(formatInstant(link.pickupAt) + ' · ' + link.email + status, link.id);
    }));
    get('staff-link-controls').hidden = links.length === 0;
    return true;
  }

  linkToReplace.addEventListener('change', () => {
    clearMessage();
    loadOffer(links.find(({ id }) => id === linkToReplace.value));
  });
  pickupDate.addEventListener('change', () => {
    clearMessage();
    loadPickups();
    loadReturns();
  });
  pickup.addEventListener('change', () => {
    clearMessage();
    loadReturns();
  });
  returns.addEventListener('change', () => {
    clearMessage();
    showPrice();
  });
  quantities.addEventListener('input', () => {
    clearMessage();
    showPrice();
  });
  recipient.addEventListener('input', clearMessage);
  phone.addEventListener('input', clearMessage);
  language.addEventListener('change', clearMessage);

  saves(form, async () => {
    const selected = selection();
    if (!selected) return;
    const current = requestId ??= crypto.randomUUID();
    const replacingId = linkToReplace.value;
    const path = shopPath + '/payment-links' + (replacingId ? '/' + replacingId + '/replace' : '');
    const result = await request(path, {
      requestId, slotId: pickup.value, returnAt: returns.value, items: selected.items,
      email: recipient.value, phone: phone.value, language: language.value,
    });
    if (current !== requestId) return;
    get('staff-message-recipient').textContent = result.message.to + ' · ' + result.message.subject;
    get('staff-message-content').textContent = result.message.content ?? '';
    const link = get('staff-message-link');
    const summary = message.querySelector('summary');
    if (result.checkoutUrl) {
      link.href = result.checkoutUrl;
      link.hidden = false;
      summary.textContent = 'Wysłana wiadomość w symulatorze';
    } else {
      link.removeAttribute('href');
      link.hidden = true;
      summary.textContent = 'Wysłano prywatny link na e-mail';
    }
    message.hidden = false;
    if (await loadLinks()) await loadOffer();
    if (current !== requestId) return;
    requestId = undefined;
    if (result.checkoutUrl) {
      return replacingId ? 'Wysłano poprawiony link do płatności w symulatorze.' : 'Wysłano link do płatności w symulatorze.';
    }
    return replacingId ? 'Wysłano poprawiony link do płatności na e-mail.' : 'Wysłano link do płatności na e-mail.';
  });

  return async function refreshAssistedBooking(shopId, date) {
    if (date !== initialDate || (shopId && shopPath !== '/api/staff/shops/' + shopId)) {
      initialDate = date;
      searchNearest = date === 'next';
      pickupDate.value = searchNearest ? '' : date ?? '';
    }
    ++version;
    section.hidden = true;
    clearMessage();
    if (!shopId) return;
    shopPath = '/api/staff/shops/' + shopId;
    try {
      if (!await loadLinks()) return;
      section.hidden = false;
      await loadOffer();
    } catch (error) {
      showError(error);
    }
  };
}
