import { formatAmount, formatInstant, get } from './common.js';
import { renderRefundCaseTimeline, verificationLabels } from './refund-case-timeline.js';

const registry = '/api/operator/refund-cases';
const statusLabels = { open: 'Otwarta', in_progress: 'W obsłudze', closed: 'Zamknięta' };
const financialLabels = {
  pending: 'Zwrot środków oczekuje na potwierdzenie',
  failed: 'Nieudany zwrot środków',
  completed: 'Zwrot środków zrealizowany',
};

const login = get('operator-login');
const tokenField = get('operator-token');
const register = get('operator-register');
const logout = get('operator-logout');
const error = get('operator-error');
const cases = get('operator-cases');
const detail = get('operator-case');
const start = get('operator-start');
const close = get('operator-close');
const verification = get('operator-verification');
const evidence = get('operator-evidence');
const reason = get('operator-reason');
let session;

verification.add(new Option('Wybierz wynik weryfikacji', ''));
for (const [value, label] of Object.entries(verificationLabels)) verification.add(new Option(label, value));

function showError(message) {
  error.textContent = message;
  error.hidden = !message;
}

function endSession() {
  session?.controller.abort();
  session = undefined;
  tokenField.value = '';
  login.hidden = false;
  login.querySelector('button').disabled = false;
  register.hidden = true;
  detail.hidden = true;
  cases.replaceChildren();
  get('operator-case-facts').replaceChildren();
  get('operator-attempts').replaceChildren();
  get('operator-timeline').replaceChildren();
  close.reset();
  showError('');
}

async function request(active, path, input) {
  const headers = { Authorization: 'Bearer ' + active.token };
  const mutation = input === undefined ? undefined : {
    method: 'POST',
    body: JSON.stringify(input),
  };
  if (mutation) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    ...mutation, headers, signal: active.controller.signal, credentials: 'omit', redirect: 'error',
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401) endSession();
    throw new Error(result.error);
  }
  return result;
}

async function run(action) {
  const active = session;
  if (!active || active.busy) return;
  active.busy = true;
  showError('');
  login.querySelector('button').disabled = true;
  start.disabled = true;
  close.querySelector('fieldset').disabled = true;
  try {
    await action(active);
  } catch (failure) {
    if (failure.name !== 'AbortError') showError(failure.message);
  } finally {
    active.busy = false;
    login.querySelector('button').disabled = false;
    start.disabled = false;
    close.querySelector('fieldset').disabled = false;
  }
}

function showCases(entries) {
  const rows = entries.map((entry) => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost-btn';
    button.textContent = `${entry.id} · ${entry.shopId} · ${formatAmount(entry.amount, 'PLN')} · ${statusLabels[entry.status]}`;
    button.addEventListener('click', () => run(async active => {
      const selected = await request(active, registry + '/' + entry.id);
      if (active !== session) return;
      close.reset();
      showDetail(active, selected);
      get('operator-case-title').focus();
    }));
    row.append(button);
    return row;
  });
  cases.replaceChildren(...rows);
  get('operator-empty').hidden = rows.length > 0;
}

function showDetail(active, entry) {
  active.caseId = entry.id;
  const facts = [
    ['Identyfikator płatności', entry.paymentId],
    ['Kwota zwrotu', formatAmount(entry.amount, 'PLN')],
    ['Kwota bez potwierdzenia w płatnościach', formatAmount(entry.remainingAmount, 'PLN')],
    ['Status sprawy', statusLabels[entry.status]],
    ['Status finansowy', financialLabels[entry.financialStatus]],
  ];
  if (entry.bookingId) facts.unshift(['Identyfikator rezerwacji', entry.bookingId]);
  get('operator-case-facts').replaceChildren(...facts.map(([label, value]) => {
    const paragraph = document.createElement('p');
    paragraph.textContent = label + ': ' + value;
    return paragraph;
  }));
  get('operator-attempts').replaceChildren(...entry.attempts.map(attempt => {
    const item = document.createElement('li');
    item.textContent = `${formatInstant(attempt.requestedAt)} · ${formatAmount(attempt.amount, 'PLN')} · ${financialLabels[attempt.status]}`;
    return item;
  }));
  renderRefundCaseTimeline(get('operator-timeline'), entry.timeline);
  start.hidden = entry.status !== 'open';
  close.hidden = entry.status === 'closed';
  detail.hidden = false;
}

function changeStatus(action, input) {
  return run(async active => {
    const entry = await request(active, registry + '/' + active.caseId + '/' + action, input);
    if (active !== session) return;
    showDetail(active, entry);
    close.reset();
    get('operator-case-title').focus();
    const entries = await request(active, registry);
    if (active === session) showCases(entries);
  });
}

login.addEventListener('submit', event => {
  event.preventDefault();
  if (session?.busy) return;
  session = { token: tokenField.value, controller: new AbortController() };
  tokenField.value = '';
  void run(async active => {
    const entries = await request(active, registry);
    if (active !== session) return;
    showCases(entries);
    login.hidden = true;
    register.hidden = false;
    logout.focus();
  });
});
logout.addEventListener('click', () => {
  endSession();
  tokenField.focus();
});
window.addEventListener('pagehide', endSession);
start.addEventListener('click', () => void changeStatus('start', {}));
close.addEventListener('submit', event => {
  event.preventDefault();
  void changeStatus('close', { verification: verification.value, evidence: evidence.value, reason: reason.value });
});
