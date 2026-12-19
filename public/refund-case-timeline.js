import { formatAmount, formatInstant } from './common.js';

export const verificationLabels = {
  'paid-in-full': 'Zwrot środków został zrealizowany w całości',
  'no-remaining-due': 'Nie pozostała kwota do zwrotu',
};

const eventLabels = {
  reported: 'Zgłoszenie',
  noted: 'Notatka',
  started: 'Oznaczono jako W obsłudze',
  'manually-closed': 'Zamknięto po weryfikacji',
};

export function renderRefundCaseTimeline(container, timeline) {
  if (timeline.length === 0) {
    container.textContent = 'Brak wpisów w historii sprawy.';
    return;
  }
  const list = document.createElement('ol');
  for (const { type, actor, createdAt, verification, evidence, reason, message } of timeline) {
    const item = document.createElement('li');
    const time = document.createElement('time');
    time.dateTime = createdAt;
    time.textContent = formatInstant(createdAt);
    item.append(eventLabels[type] ?? type);
    if (actor) item.append(' · ', actor);
    item.append(' · ', time);
    if (message) {
      const paragraph = document.createElement('p');
      paragraph.textContent = message;
      item.append(paragraph);
    }
    for (const [label, value] of [
      ['Wynik weryfikacji', verificationLabels[verification]],
      ['Podstawa weryfikacji', evidence],
      ['Uzasadnienie zamknięcia', reason],
    ]) {
      if (!value) continue;
      const paragraph = document.createElement('p');
      paragraph.textContent = label + ': ' + value;
      item.append(paragraph);
    }
    list.append(item);
  }
  container.replaceChildren(list);
}

export function renderRefundAttempts(list, attempts, labels) {
  const amount = (value) => formatAmount(value, 'PLN');
  list.replaceChildren(...attempts.map((attempt) => {
    const item = document.createElement('li');
    const allocated = attempt.appliedAmount ?? attempt.amount;
    const description = allocated === attempt.amount ? amount(allocated)
      : 'Przypisano ' + amount(allocated) + ' · Cała transakcja ' + amount(attempt.amount);
    item.textContent = [formatInstant(attempt.requestedAt), description, labels[attempt.status] ?? attempt.status].join(' · ');
    return item;
  }));
}
