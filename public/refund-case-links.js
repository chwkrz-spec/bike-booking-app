import { formatAmount } from './common.js';

export const caseStatus = { open: 'Otwarta', in_progress: 'W obsłudze', closed: 'Zamknięta' };

export function caseLink(id) {
  return '/staff?' + new URLSearchParams({ refundCase: id });
}

export function refundCaseLink(id) {
  const link = document.createElement('a');
  link.href = caseLink(id);
  link.textContent = 'Sprawdź zwrot';
  return link;
}

export function refundCaseRow({ id, amount, status }) {
  const row = document.createElement('li');
  row.className = 'day-operation';
  const heading = document.createElement('h3');
  heading.textContent = 'Sprawa zwrotu środków';
  const state = document.createElement('p');
  state.className = 'day-status';
  state.textContent = formatAmount(amount, 'PLN') + ' · ' + caseStatus[status];
  const body = document.createElement('div');
  body.append(heading, state);
  row.append(body, refundCaseLink(id));
  return row;
}
