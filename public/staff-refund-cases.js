import { formatAmount, formatInstant, get, request } from './common.js';

const registry = '/api/staff/refund-cases';
const caseStatus = { open: 'Otwarta', in_progress: 'W obsłudze', closed: 'Zamknięta' };
const financialStatus = { pending: 'Oczekujący', failed: 'Nieudany', completed: 'Zrealizowany' };
const list = get('refund-case-list');
const detail = get('refund-case-detail');
const content = get('refund-case-content');
const error = get('refund-case-error');
let generation = 0;

function caseLink(id) {
  return '/staff?' + new URLSearchParams({ refundCase: id });
}

function showCases(entries, shops) {
  const names = new Map(shops.map(({ id, name }) => [id, name]));
  for (const entry of entries) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = caseLink(entry.id);
    link.textContent = 'Sprawdź zwrot';
    item.append(`${names.get(entry.shopId) ?? entry.shopId} · ${formatAmount(entry.amount, 'PLN')} · ` +
      `${caseStatus[entry.status] ?? entry.status} · `, link);
    list.append(item);
  }
  get('refund-cases').hidden = entries.length === 0;
}

function showDetail(entry) {
  const facts = document.createElement('dl');
  for (const [label, value] of [
    ['Kwota zwrotu', formatAmount(entry.amount, 'PLN')],
    ['Identyfikator płatności', entry.paymentId],
    ['Status sprawy', caseStatus[entry.status] ?? entry.status],
    ['Status finansowy', financialStatus[entry.financialStatus] ?? entry.financialStatus],
  ]) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    facts.append(term, description);
  }
  const heading = document.createElement('h3');
  heading.id = 'refund-attempts-title';
  heading.textContent = 'Próby zwrotu';
  const attempts = document.createElement('ul');
  attempts.setAttribute('aria-labelledby', heading.id);
  for (const attempt of entry.attempts) {
    const item = document.createElement('li');
    item.textContent = `${formatInstant(attempt.requestedAt)} · ${formatAmount(attempt.amount, 'PLN')} · ` +
      (financialStatus[attempt.status] ?? attempt.status);
    attempts.append(item);
  }
  content.append(facts, heading, attempts);
  if (entry.bookingId) {
    const link = document.createElement('a');
    link.href = '/staff?' + new URLSearchParams({ view: 'operations', shop: entry.shopId, booking: entry.bookingId });
    link.textContent = 'Przejdź do rezerwacji';
    content.append(link);
  }
}

export function clearRefundCases() {
  generation++;
  list.replaceChildren();
  content.replaceChildren();
  detail.hidden = true;
  error.hidden = true;
  error.textContent = '';
  get('refund-cases').hidden = true;
}

export async function loadRefundCases(shops) {
  clearRefundCases();
  const current = generation;
  const id = new URLSearchParams(window.location.search).get('refundCase');
  if (id) detail.hidden = false;
  try {
    if (id && !/^[\w-]+$/.test(id)) throw new Error('Nie znaleziono sprawy zwrotu środków.');
    const result = await request(id ? `${registry}/${id}` : registry);
    if (current !== generation) return;
    if (id) {
      showDetail(result);
      get('refund-case-title').focus();
    } else showCases(result, shops);
  } catch (failure) {
    if (current !== generation) return;
    error.textContent = failure.message;
    error.hidden = false;
  }
}
