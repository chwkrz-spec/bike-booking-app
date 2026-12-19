import { createHmac, timingSafeEqual } from 'node:crypto';
import { OperationError } from './operation-error.js';
import { commission } from './refunds.js';

export function stripeSettings(env, port) {
  const provider = env.PAYMENT_PROVIDER ?? 'simulator';
  if (!['simulator', 'stripe'].includes(provider)) throw new Error('Nieznany operator płatności.');
  if (provider === 'simulator' && !env.STRIPE_CONNECTED_ACCOUNT) return;
  return {
    active: provider === 'stripe', key: env.STRIPE_SECRET_KEY,
    account: env.STRIPE_CONNECTED_ACCOUNT, secret: env.STRIPE_WEBHOOK_SECRET,
    origin: 'http://127.0.0.1:' + port, blik: env.STRIPE_BLIK === '1',
  };
}

function reject() {
  throw new OperationError(400, 'Nieprawidłowe powiadomienie Stripe.');
}

export function openStripe(db, settings, now, accept, resolve) {
  const { key, account, secret, origin, blik, transport = fetch } = settings;
  if (!/^sk_test_\w+$/.test(key) || !/^acct_\w+$/.test(account) || !/^whsec_\w+$/.test(secret)) {
    throw new Error('Wymagane są testowy klucz Stripe, konto połączone oraz sekret powiadomień.');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS stripe_refunds (
      request_id TEXT PRIMARY KEY REFERENCES refund_requests(id),
      remote_id TEXT UNIQUE,
      started INTEGER NOT NULL
    ) STRICT;
  `);
  async function api(owner, path, params, token) {
    const response = await transport('https://api.stripe.com/v1/' + path, {
      method: params ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + key, 'Stripe-Account': owner,
        ...(token && { 'Idempotency-Key': token }) },
      body: params && new URLSearchParams(params),
    });
    if (path === 'refunds' && response.status === 400) {
      const body = await response.json();
      if (body.error?.type === 'invalid_request_error') return null;
    }
    if (!response.ok) throw new OperationError(502, 'Stripe odrzucił żądanie (' + response.status + ').');
    const result = await response.json();
    if (result.livemode === true) reject();
    return result;
  }

  const find = db.prepare(`SELECT p.*, c.total, c.deadline, c.status AS stage, COALESCE(l.language, 'pl') AS locale
    FROM payments p JOIN checkouts c ON p.checkout_id=c.id
    LEFT JOIN checkout_languages l ON l.checkout_id=c.id WHERE p.id=? AND p.provider='stripe'`);
  function verify(p, session) {
    if (!p || !session.id?.startsWith('cs_test_') || session.livemode !== false ||
        session.client_reference_id !== p.id || session.currency !== 'pln' ||
        session.amount_total !== p.total || (p.session_id && p.session_id !== session.id)) reject();
  }

  async function start(id) {
    const p = find.get(id);
    if (!p) throw new OperationError(404, 'Brak płatności Stripe.');
    if (p.stage !== 'payment' || p.deadline <= now() || p.session_closed || p.intent) return;
    if (p.session_id) return p.session_url;
    const back = origin + '/stripe/result/' + id;
    const params = {
      mode: 'payment', locale: p.locale, client_reference_id: id, success_url: back, cancel_url: back + '?cancel=1',
      'allowed_payment_method_types[0]': 'card',
      ...(p.blik && { 'allowed_payment_method_types[1]': 'blik' }),
      'adaptive_pricing[enabled]': 'false',
      'line_items[0][price_data][currency]': 'pln',
      'line_items[0][price_data][unit_amount]': p.total,
      'line_items[0][price_data][product_data][name]': p.locale === 'en' ? 'Equipment booking' : 'Rezerwacja sprzętu',
      'line_items[0][quantity]': 1,
      'payment_intent_data[application_fee_amount]': commission(p.total),
    };
    const s = await api(p.account, 'checkout/sessions', params, 'checkout-' + id);
    verify(p, s);
    if (new URL(s.url).origin !== 'https://checkout.stripe.com') reject();
    db.prepare('UPDATE payments SET session_id=?, session_url=? WHERE id=?').run(s.id, s.url, id);
    return find.get(id).stage === 'payment' && p.deadline > now() ? s.url : undefined;
  }

  function eventTime({ created }) {
    const time = created * 1000;
    if (Number.isSafeInteger(created) && created > 0 && Number.isSafeInteger(time) && time <= now()) return time;
  }

  const refundRequest = db.prepare(`SELECT r.id, r.amount, p.account, p.intent, s.remote_id
    FROM stripe_refunds s JOIN refund_requests r ON r.id=s.request_id
    JOIN payments p ON p.id=r.payment_id WHERE r.id=? AND p.provider='stripe'`);
  const rememberRemote = db.prepare(`UPDATE stripe_refunds SET remote_id=?
    WHERE request_id=? AND (remote_id IS NULL OR remote_id=?)`);

  function verifyRefund(row, result) {
    if (!result || !/^re_\w+$/.test(result.id) || !row.intent || result.payment_intent !== row.intent ||
        result.amount !== row.amount || result.currency !== 'pln' || result.metadata?.request_id !== row.id ||
        (row.remote_id && result.id !== row.remote_id)) reject();
    if (!rememberRemote.run(result.id, row.id, result.id).changes) reject();
  }

  function refundNotification(event) {
    const refund = event.data?.object;
    if (refund?.status !== 'succeeded') return;
    if (event.type === 'refund.updated') {
      const previousStatus = event.data.previous_attributes?.status;
      if (!previousStatus || previousStatus === 'succeeded') return;
    }
    const requestId = refund.metadata?.request_id;
    if (typeof requestId !== 'string') return;
    const row = refundRequest.get(requestId);
    if (!row) return;
    if (row.account !== event.account) reject();
    verifyRefund(row, refund);
    resolve(row.id, 'completed', eventTime(event));
  }

  function notify(raw, header) {
    const fields = (header ?? '').split(',').map(part => part.trim());
    const timestamp = fields.find(f => f.startsWith('t='))?.slice(2);
    if (!/^\d+$/.test(timestamp) || Math.abs(now() / 1000 - Number(timestamp)) > 300) reject();
    const expected = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest();
    if (!fields.some(f => /^v1=[a-f0-9]{64}$/.test(f) &&
        timingSafeEqual(expected, Buffer.from(f.slice(3), 'hex')))) reject();
    let event;
    try { event = JSON.parse(raw); } catch { reject(); }
    if (event.livemode !== false) reject();
    if (event.type === 'refund.created' || event.type === 'refund.updated') return refundNotification(event);
    if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded',
      'checkout.session.async_payment_failed', 'checkout.session.expired'].includes(event.type)) return;
    const s = event.data?.object;
    if (!s?.client_reference_id) reject();
    reconcileSession(s.client_reference_id, event.account, s, event.type, eventTime(event));
  }

  function reconcileSession(id, owner, s, eventType, createdAt) {
    const p = find.get(id);
    verify(p, s);
    if (p.account !== owner || !p.session_id) reject();
    if ((s.status === 'expired' || eventType === 'checkout.session.async_payment_failed') && s.payment_status === 'unpaid') {
      db.prepare('UPDATE payments SET session_closed=1 WHERE id=? AND intent IS NULL').run(id);
    }
    if (s.payment_status !== 'paid') return;
    if (!/^pi_\w+$/.test(s.payment_intent) || (p.intent && p.intent !== s.payment_intent)) reject();
    const confirmedAt = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(eventType)
      ? createdAt : undefined;
    accept(p.id, s.payment_intent, confirmedAt);
  }

  async function refund(row) {
    const { id, account, intent, remote_id, amount } = row;
    if (!remote_id && row.started && now() - row.started >= 23 * 3600000) {
      throw new Error('Zwrot wymaga uzgodnienia ze Stripe przed ponowieniem.');
    }
    db.prepare('INSERT OR IGNORE INTO stripe_refunds(request_id, started) VALUES (?, ?)').run(id, now());
    const result = remote_id ? await api(account, 'refunds/' + remote_id)
      : await api(account, 'refunds', { payment_intent: intent, amount,
        refund_application_fee: 'true', 'metadata[request_id]': id }, 'refund-' + id);
    // Never infer failure after losing an earlier response: the refund could already exist.
    if (result === null && !row.started && !refundRequest.get(id).remote_id) return resolve(id, 'failed');
    verifyRefund(row, result);
    if (result.status === 'succeeded') resolve(id, 'completed');
    if (['failed', 'canceled'].includes(result.status)) resolve(id, 'failed');
  }

  async function expire(p) {
    const path = 'checkout/sessions/' + p.session_id;
    const session = await api(p.account, path);
    reconcileSession(p.id, p.account, session);
    if (session.status === 'open') {
      const result = await api(p.account, path + '/expire', {}, 'expire-' + p.id);
      reconcileSession(p.id, p.account, result);
    }
  }

  async function flush() {
    const expired = db.prepare(`SELECT p.* FROM payments p JOIN checkouts c ON c.id=p.checkout_id
      WHERE p.session_id IS NOT NULL AND p.session_closed=0 AND p.intent IS NULL
      AND (c.deadline<=? OR c.status='replaced')`).all(now());
    const pending = db.prepare(`SELECT r.id,r.amount,p.account,p.intent,s.remote_id,s.started
      FROM refund_requests r JOIN payments p ON p.id=r.payment_id
      LEFT JOIN stripe_refunds s ON s.request_id=r.id
      LEFT JOIN refund_resolutions done ON done.refund_id=r.id
      WHERE p.provider='stripe' AND r.status='pending' AND done.refund_id IS NULL ORDER BY r.rowid`).all();
    const results = await Promise.allSettled([...expired.map(expire), ...pending.map(refund)]);
    if (results.some(r => r.status === 'rejected')) throw new Error('Sprawdź sesje i zwroty w panelu testowym Stripe.');
  }
  return { start, notify, flush };
}
