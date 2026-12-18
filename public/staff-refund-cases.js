import { formatAmount, formatInstant, get, request } from './common.js';
import { renderRefundCaseTimeline } from './refund-case-timeline.js';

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

export function refundReportLink(id) {
  const link = document.createElement('a');
  link.href = '/staff?' + new URLSearchParams({ view: 'operations', refundReport: id });
  link.textContent = 'Zgłoś problem ze zwrotem';
  return link;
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

function messageForm(id, action, fieldLabel, buttonLabel, newCase = false) {
  const form = document.createElement('form');
  const label = document.createElement('label');
  const message = document.createElement('textarea');
  message.required = true;
  message.maxLength = 2000;
  label.textContent = fieldLabel;
  label.append(message);
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = buttonLabel;
  form.append(label, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const current = generation;
    const buttons = content.querySelectorAll('button[type="submit"]');
    buttons.forEach(button => { button.disabled = true; });
    error.hidden = true;
    try {
      const updated = await request(`${registry}/${id}/${action}`, { message: message.value });
      if (current !== generation) return;
      if (newCase) location.replace(caseLink(updated.id));
      else {
        showDetail(updated);
        get('refund-history-title').focus();
      }
    } catch (failure) {
      if (current !== generation) return;
      error.textContent = failure.message;
      error.hidden = false;
      buttons.forEach(button => { button.disabled = false; });
    }
  });
  return form;
}

function showPending(entry) {
  const description = document.createElement('p');
  description.textContent = `${formatAmount(entry.amount, 'PLN')} · Płatność ${entry.paymentId} · Oczekujący`;
  content.replaceChildren(description, messageForm(entry.id, 'report', 'Opis problemu', 'Wyślij zgłoszenie', true));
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
  content.replaceChildren(facts, heading, attempts);
  const historyTitle = document.createElement('h3');
  historyTitle.id = 'refund-history-title';
  historyTitle.tabIndex = -1;
  historyTitle.textContent = 'Zgłoszenia i notatki';
  const timeline = document.createElement('div');
  renderRefundCaseTimeline(timeline, entry.timeline);
  content.append(historyTitle, timeline,
    messageForm(entry.id, 'report', 'Opis problemu', 'Wyślij zgłoszenie'),
    messageForm(entry.id, 'notes', 'Treść notatki', 'Dodaj notatkę'));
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
  const params = new URLSearchParams(window.location.search);
  const caseId = params.get('refundCase');
  const reportId = params.get('refundReport');
  const id = caseId || reportId;
  const title = get('refund-case-title');
  title.textContent = 'Sprawa zwrotu środków';
  if (id) detail.hidden = false;
  try {
    if (id && !/^[\w-]+$/.test(id)) throw new Error('Nie znaleziono sprawy zwrotu środków.');
    if (reportId && !caseId) {
      const pending = (await request(registry + '/pending')).find(entry => entry.id === reportId);
      if (current !== generation) return;
      if (pending) {
        title.textContent = 'Zgłoś problem ze zwrotem';
        showPending(pending);
        title.focus();
        return;
      }
    }
    const result = await request(id ? `${registry}/${id}` : registry);
    if (current !== generation) return;
    if (id) {
      showDetail(result);
      title.focus();
    } else showCases(result, shops);
  } catch (failure) {
    if (current !== generation) return;
    error.textContent = failure.message;
    error.hidden = false;
  }
}
