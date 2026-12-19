import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failedRefundCase, operatorActor, operatorHeaders, ownerHeaders } from './support-operator-refund-cases.js';

test('Operator prowadzi i zamyka sprawę z saldem po udokumentowanej wypłacie poza systemem', async t => {
  const { app, post, refund, history, casePath } = await failedRefundCase(t);
  const detail = () => app.request(casePath, { headers: operatorHeaders });
  const initial = await detail();
  const financialHistory = await history();
  assert.equal(initial.body.remainingAmount, refund.amount);

  const closure = {
    verification: 'paid-in-full', evidence: 'Potwierdzenie przelewu nr 709 na pełną kwotę.',
    reason: 'Wypożyczalnia zwróciła środki przelewem.', actor: 'podszywający-się',
  };

  assert.equal((await post(casePath + '/close', closure, ownerHeaders)).status, 401);
  assert.equal((await post(casePath + '/close', { ...closure, evidence: ' ' }, operatorHeaders)).status, 400);
  assert.equal((await post(casePath + '/close', { ...closure, verification: 'refund-still-due' }, operatorHeaders)).status, 400);
  assert.equal((await post(casePath + '/close', { ...closure, reason: ' ' }, operatorHeaders)).status, 400);
  assert.deepEqual(await detail(), initial);

  const started = await post(casePath + '/start', {}, operatorHeaders);
  assert.equal(started.status, 200);
  assert.equal(started.body.status, 'in_progress');
  assert.deepEqual(await post(casePath + '/start', {}, operatorHeaders), started);

  app.advance(15);
  const [closed, repeated] = await Promise.all([
    post(casePath + '/close', closure, operatorHeaders),
    post(casePath + '/close', closure, operatorHeaders),
  ]);
  assert.deepEqual([closed.status, repeated.status].sort(), [200, 409]);
  const result = await detail();
  assert.equal(result.body.status, 'closed');
  assert.equal(result.body.financialStatus, 'failed');
  assert.equal(result.body.remainingAmount, refund.amount);
  assert.deepEqual(result.body.timeline, [
    { type: 'started', actor: operatorActor, createdAt: '2027-01-15T14:00:00.000Z' },
    { type: 'manually-closed', actor: operatorActor, createdAt: '2027-01-15T14:15:00.000Z',
      verification: closure.verification, evidence: closure.evidence, reason: closure.reason },
  ]);
  assert.deepEqual(await history(), financialHistory);
  const partnerView = await app.request('/api/staff/refund-cases/' + refund.id, { headers: ownerHeaders });
  assert.equal(partnerView.status, 200);
  assert.equal(partnerView.body.status, 'closed');
  assert.deepEqual(partnerView.body.timeline, [{
    type: 'manually-closed', createdAt: '2027-01-15T14:15:00.000Z', verification: closure.verification,
  }]);
});

test('Token operatora bez przypisanej osoby umożliwia odczyt, a czynności pozostają niedostępne', async t => {
  const { app, post, casePath } = await failedRefundCase(t, { operatorActor: undefined });
  const result = await app.request(casePath, { headers: operatorHeaders });
  assert.equal(result.status, 200);
  assert.equal(result.body.status, 'open');
  assert.equal((await post(casePath + '/start', {}, operatorHeaders)).status, 403);
});

test('Późniejsze potwierdzenie płatności zachowuje udokumentowany wynik ręcznego zamknięcia', async t => {
  const { app, post, bookingId, casePath } = await failedRefundCase(t);
  const closed = await post(casePath + '/close', {
    verification: 'no-remaining-due',
    evidence: 'Protokołem nr 188 potwierdzono brak należności przy odbiorze.',
    reason: 'Wypożyczalnia potwierdziła rozliczenie zmiany.',
  }, operatorHeaders);
  assert.equal(closed.status, 200);
  assert.equal(closed.body.financialStatus, 'failed');

  // A subsequent full booking cancellation confirms a refund that also covers the original obligation.
  assert.equal((await post('/api/staff/bookings/' + bookingId + '/cancel', {}, ownerHeaders)).status, 200);
  const settled = await app.request(casePath, { headers: operatorHeaders });
  assert.equal(settled.body.status, 'closed');
  assert.equal(settled.body.financialStatus, 'completed');
  assert.equal(settled.body.remainingAmount, 0);
  assert.deepEqual(settled.body.timeline, closed.body.timeline);
});
