import { formatInstant } from './common.js';

export const verificationLabels = {
  'paid-in-full': 'Zwrot środków został zrealizowany w całości',
  'no-remaining-due': 'Nie pozostała kwota do zwrotu',
};

const operatorEventLabels = {
  started: 'Oznaczono jako W obsłudze',
  'manually-closed': 'Zamknięto po weryfikacji',
};

export function renderRefundCaseTimeline(container, timeline) {
  if (timeline.length === 0) {
    container.textContent = 'Brak wpisów w historii sprawy.';
    return;
  }
  const list = document.createElement('ol');
  for (const { type, actor, createdAt, verification, evidence, reason } of timeline) {
    const item = document.createElement('li');
    const time = document.createElement('time');
    time.dateTime = createdAt;
    time.textContent = formatInstant(createdAt);
    item.append(operatorEventLabels[type] ?? type, ' · ', actor, ' · ', time);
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
