import { formatAmount, formatSlot, get, request, startCountdown } from './common.js';
import { setRenterLanguage, showRenterError as showError, t } from './renter-language.js';

const token = window.location.pathname.split('/').at(-1);
const form = get('staff-renter-details');
const paymentLink = get('payment-link');
const bookingLink = get('booking-link');
let stopCountdown = () => {};
let termsVersion;

function showHeights(items) {
  const bikes = items.filter(({ kind }) => kind === 'bike')
    .flatMap(({ name, quantity }) => Array(quantity).fill(name));
  get('rider-heights').replaceChildren(...bikes.map((name, index) => {
    const row = document.createElement('div');
    const label = document.createElement('label');
    const input = document.createElement('input');
    label.htmlFor = input.id = 'height-' + index;
    label.textContent = t('Wzrost ' + (index + 1) + '. uczestnika (cm)', 'Height of rider ' + (index + 1) + ' (cm)') + ' — ' + name;
    input.type = 'number';
    input.min = 50;
    input.max = 250;
    input.required = true;
    row.append(label, input);
    return row;
  }));
}

async function load() {
  const checkout = await request('/api/staff-checkout/' + token);
  const { shop, status, items, total, currency, language } = checkout;
  setRenterLanguage(language);
  const statuses = {
    payment: t('Płatność została rozpoczęta.', 'Payment has started.'),
    expired: t('Termin płatności minął. Skontaktuj się z punktem, aby przygotować nową rezerwację.', 'The payment deadline has passed. Contact the shop to arrange a new booking.'),
    confirmed: t('Rezerwacja potwierdzona.', 'Booking confirmed.'),
    refund_started: t('Nie możemy zrealizować Twojej rezerwacji. Zleciliśmy pełny zwrot płatności.', 'We cannot fulfil your booking. We have initiated a full refund.'),
    cancelled: t('Rezerwacja anulowana.', 'Booking cancelled.'),
    no_show: t('Sprzęt nieodebrany.', 'Equipment not collected.'),
    replaced: t('Ten link do płatności został zastąpiony. Użyj ostatniego linku od obsługi.', 'This payment link has been replaced. Use the latest link from the shop.'),
  };
  get('shop-name').textContent = shop.name;
  get('shop-description').textContent = shop.description;
  get('shop-description').hidden = !shop.description;
  get('seller-name').textContent = shop.seller.legalName;
  get('seller-address').textContent = shop.seller.address;
  get('seller-nip').textContent = 'NIP ' + shop.seller.nip;
  get('seller').hidden = false;
  get('booking-period').textContent = formatSlot(checkout);
  get('booking-items').replaceChildren(...items.map(({ name, quantity }) => {
    const item = document.createElement('li');
    item.textContent = name + ' × ' + quantity;
    return item;
  }));
  get('total').textContent = formatAmount(total, currency);
  get('checkout-summary').hidden = false;
  get('checkout-status').textContent = checkout.reason ?? statuses[status] ?? '';
  form.hidden = status !== 'held';
  const hasPaymentUrl = Boolean(checkout.paymentUrl);
  paymentLink.hidden = status !== 'payment' || !hasPaymentUrl;
  bookingLink.hidden = true;
  stopCountdown();
  const active = status === 'held' || status === 'payment';
  get('checkout-deadline').hidden = !active;
  if (active) stopCountdown = startCountdown(get('hold-deadline'), checkout, () => load().catch(showError));
  if (status === 'held') {
    termsVersion = checkout.termsVersion;
    get('terms').textContent = checkout.terms;
    form.elements.acceptedTerms.checked = false;
    showHeights(items);
  }
  if (status === 'payment') {
    if (hasPaymentUrl) paymentLink.href = checkout.paymentUrl;
    else {
      paymentLink.removeAttribute('href');
      get('checkout-status').textContent = t(
        'Płatność została rozpoczęta i oczekuje na potwierdzenie.',
        'Payment has started and is awaiting confirmation.',
      );
    }
  }
  if (['confirmed', 'cancelled', 'no_show'].includes(status)) {
    const message = await request('/api/checkouts/' + checkout.id + '/confirmation');
    if (message.bookingUrl) {
      bookingLink.href = message.bookingUrl;
      bookingLink.hidden = false;
    } else {
      bookingLink.removeAttribute('href');
      bookingLink.hidden = true;
      get('checkout-status').textContent = (statuses[status] ?? '') + ' ' + t(
        'Prywatny link do szczegółów rezerwacji został wysłany na adres ',
        'A private link with booking details has been sent to ',
      ) + message.to + '.';
    }
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  get('error').hidden = true;
  try {
    const riderHeights = Array.from(get('rider-heights').querySelectorAll('input'), (input) => input.valueAsNumber);
    const checkout = await request('/api/staff-checkout/' + token + '/payment', {
      riderHeights, termsVersion, acceptedTerms: form.elements.acceptedTerms.checked,
    });
    if (checkout.status === 'payment' && checkout.paymentUrl) window.location.assign(checkout.paymentUrl);
    else await load();
  } catch (error) {
    if (error.status === 409) await load().catch(showError);
    if (!form.hidden || error.status !== 409) showError(error);
  } finally {
    button.disabled = false;
  }
});

load().catch(showError);
