import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';

// The two adapters return accepted, temporary, rejected or unknown; an unknown
// result must be retried with exactly the same payload and idempotency key.
export function createEmailSimulator({ loseFirstResponse = false, outcome = 'accepted' } = {}) {
  const attempts = [], accepted = [], keys = new Map();
  return {
    provider: 'simulator', account: 'local', deduplicationWindowMs: 86400000, attempts, accepted,
    async send(message) {
      attempts.push(structuredClone(message));
      if (outcome !== 'accepted') return { status: outcome };
      if (!keys.has(message.key)) {
        keys.set(message.key, `simulated-${keys.size + 1}`);
        accepted.push(structuredClone(message));
        if (loseFirstResponse) return { status: 'unknown' };
      }
      return { status: 'accepted', reference: keys.get(message.key) };
    },
  };
}

export function validateEmailOrigin(value, testMode) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid PUBLIC_ORIGIN'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const publicHost = url.hostname.includes('.') && !url.hostname.endsWith('.local') && !url.hostname.endsWith('.localhost') && !isIP(url.hostname.replace(/^\[|\]$/g, ''));
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' && publicHost || testMode && loopback && ['http:', 'https:'].includes(url.protocol))) {
    throw new Error('PUBLIC_ORIGIN must be a public HTTPS origin (or loopback in test mode)');
  }
  return url.origin;
}

export function createResendDelivery({ apiKey, account, recipient, sender, fetchImpl = fetch, loseFirstResponse = false }) {
  if (!apiKey || !account) throw new Error('Resend requires an API key and a stable account identifier');
  const from = sender ?? 'onboarding@resend.dev';
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(from)) throw new Error('Invalid Resend sender');
  if (from.toLowerCase().endsWith('@resend.dev')) {
    if (from.toLowerCase() !== 'onboarding@resend.dev' || !recipient) throw new Error('Resend test sender requires a pilot recipient');
  } else if (recipient) throw new Error('Pilot recipient is only supported with onboarding@resend.dev');
  let lose = loseFirstResponse;
  return {
    provider: 'resend', account, sender: from, deduplicationWindowMs: 86400000,
    async send(message) {
      if (recipient && message.to.toLowerCase() !== recipient.toLowerCase()) return { status: 'rejected' };
      try {
        const response = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST', signal: AbortSignal.timeout(10000), headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': message.key },
          body: JSON.stringify({ from: message.from, to: [message.to], subject: message.subject, text: message.text }),
        });
        if (response.ok) {
          const result = await response.json();
          if (lose) { lose = false; return { status: 'unknown' }; }
          return { status: 'accepted', reference: result.id };
        }
        if (response.status === 409 || response.status >= 500) return { status: 'unknown' };
        if (response.status === 429) return { status: 'temporary' };
        return { status: 'rejected' };
      } catch { return { status: 'unknown' }; }
    },
  };
}

function redactOutboxText(text) {
  return text.replace(/\/(booking|checkout-resume|staff-checkout)\/[A-Za-z0-9_-]+/g, '/$1/[redacted]');
}

function redactPayload(payload) {
  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed.text === 'string') {
      parsed.text = redactOutboxText(parsed.text);
      return JSON.stringify(parsed);
    }
  } catch {
    // Fallback to raw replacement if payload is not JSON.
  }
  return redactOutboxText(payload);
}

export function openEmailOutbox(db, { delivery, origin, now, eligible = () => true, deliverable = () => true, firstAttempt: onFirstAttempt = () => null }) {
  db.exec(`CREATE TABLE IF NOT EXISTS email_outbox (
    booking_id TEXT PRIMARY KEY REFERENCES bookings(id), payload TEXT NOT NULL,
    useful_until INTEGER NOT NULL, state TEXT NOT NULL, provider TEXT, account TEXT,
    attempted_at INTEGER, reference TEXT
  ) STRICT`);
  // Inspect and migrate under one lock so concurrent startups cannot race.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA foreign_key_list(email_outbox)').all().length) {
      const legacyColumns = db.prepare('PRAGMA table_info(email_outbox)').all().map(column => column.name);
      const hasRetry = legacyColumns.includes('retry_until');
      db.exec(`ALTER TABLE email_outbox RENAME TO email_outbox_legacy;
        CREATE TABLE email_outbox (
          booking_id TEXT PRIMARY KEY, payload TEXT NOT NULL, useful_until INTEGER NOT NULL,
          state TEXT NOT NULL, provider TEXT, account TEXT, attempted_at INTEGER, reference TEXT, retry_until INTEGER, claim_token TEXT, claim_until INTEGER
        ) STRICT;
        INSERT INTO email_outbox SELECT booking_id, payload, useful_until, state, provider, account, attempted_at, reference, ${hasRetry ? 'retry_until' : 'NULL'}, ${legacyColumns.includes('claim_token') ? 'claim_token' : 'NULL'}, ${legacyColumns.includes('claim_until') ? 'claim_until' : 'NULL'} FROM email_outbox_legacy;
        DROP TABLE email_outbox_legacy;`);
    }
    const columns = db.prepare('PRAGMA table_info(email_outbox)').all().map(column => column.name);
    for (const [name, type] of [['retry_until', 'INTEGER'], ['claim_token', 'TEXT'], ['claim_until', 'INTEGER']]) {
      if (!columns.includes(name)) db.exec(`ALTER TABLE email_outbox ADD COLUMN ${name} ${type}`);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const insert = db.prepare("INSERT INTO email_outbox (booking_id, payload, useful_until, state) VALUES (?, ?, ?, 'pending')");
  const select = db.prepare("SELECT * FROM email_outbox WHERE state IN ('pending', 'temporary', 'unknown') ORDER BY rowid");
  const recover = db.prepare("UPDATE email_outbox SET state = 'unknown', claim_token = NULL, claim_until = NULL WHERE state = 'sending' AND (claim_until IS NULL OR claim_until <= ?)");

  const byBooking = db.prepare('SELECT * FROM email_outbox WHERE booking_id = ?');
  const cancelUnattempted = db.prepare("UPDATE email_outbox SET state = 'cancelled', payload = ? WHERE booking_id = ? AND attempted_at IS NULL");
  const setUsefulUntil = db.prepare('UPDATE email_outbox SET useful_until = ? WHERE booking_id = ?');
  const bindPayload = db.prepare('UPDATE email_outbox SET payload = ? WHERE booking_id = ?');
  const finish = db.prepare("UPDATE email_outbox SET state = ?, reference = ?, payload = ?, claim_token = NULL, claim_until = NULL WHERE booking_id = ? AND state = 'sending' AND claim_token = ?");
  const accepted = db.prepare("UPDATE email_outbox SET state = 'accepted', reference = ?, payload = ? WHERE booking_id = ? AND state IN ('sending', 'unknown')");
  const update = db.prepare('UPDATE email_outbox SET state = ?, provider = ?, account = ?, attempted_at = ?, reference = ?, retry_until = ?, claim_token = ?, claim_until = ? WHERE booking_id = ?');
  const review = db.prepare("SELECT payload, provider, attempted_at FROM email_outbox WHERE state = 'unknown' ORDER BY rowid");
  const byUnknownKey = db.prepare("SELECT booking_id, payload FROM email_outbox WHERE json_extract(payload, '$.key') = ? AND state = 'unknown'");
  const accept = db.prepare("UPDATE email_outbox SET state = 'accepted', reference = ?, payload = ? WHERE booking_id = ? AND state = 'unknown'");
  let running;
  return {
    review() {
      recover.run(now());
      return review.all().map(row => ({ messageId: JSON.parse(row.payload).key, provider: row.provider, attemptedAt: row.attempted_at }));
    },
    accept(messageId, evidence) {
      const row = byUnknownKey.get(messageId);
      if (!row) return false;
      return accept.run(evidence, redactPayload(row.payload), row.booking_id).changes === 1;
    },
    enqueue({ bookingId, recipient, subject, content, usefulUntil }) {
      if (!delivery) return;
      const key = `booking-confirmation/${bookingId}`;
      const message = { key, from: 'onboarding@resend.dev', to: recipient, subject, text: content };
      insert.run(bookingId, JSON.stringify(message), usefulUntil);
    },
    enqueueMessage({ key, recipient, subject, content, usefulUntil }) {
      if (!delivery) return;
      const message = { key, from: 'onboarding@resend.dev', to: recipient, subject, text: content };
      insert.run(key, JSON.stringify(message), usefulUntil);
    },
    wait() { return running ?? Promise.resolve(); },
    flush() {
      recover.run(now());
      if (!delivery) return Promise.resolve();
      if (running) return running;
      running = (async () => {
        for (const candidate of select.all()) {
          const time = now();
          // Bind the first request and account atomically across application processes.
          db.exec('BEGIN IMMEDIATE');
          let message, hadUnknown;
          const token = randomUUID();
          try {
            const row = byBooking.get(candidate.booking_id);
            const isFirstAttempt = row.attempted_at === null;
            hadUnknown = row.state === 'unknown';
            message = JSON.parse(row.payload);
            const waitingForResumeAttempt = (isFirstAttempt || row.state === 'temporary') && message.key.startsWith('checkout-resume/');
            const expired = time >= row.useful_until && !waitingForResumeAttempt;
            const wrongAccount = !isFirstAttempt && (row.provider !== delivery.provider || row.account !== delivery.account);
            const unsafeRetry = !isFirstAttempt && row.state === 'unknown' && (row.retry_until === null || time >= row.retry_until);
            if (!['pending', 'temporary', 'unknown'].includes(row.state) || expired || wrongAccount || unsafeRetry) {
              db.exec('COMMIT');
              continue;
            }
            if (!eligible(message.key)) {
              cancelUnattempted.run(redactPayload(row.payload), row.booking_id);
              db.exec('COMMIT');
              continue;
            }
            if (!deliverable(message.key, delivery)) {
              db.exec('COMMIT');
              continue;
            }
            if (isFirstAttempt || row.state === 'temporary') {
              if (!origin) { db.exec('COMMIT'); continue; }
              if (isFirstAttempt) message.from = delivery.sender ?? message.from;
              const usefulUntil = onFirstAttempt(message.key, time);
              if (usefulUntil !== null) setUsefulUntil.run(usefulUntil, row.booking_id);
              message.text = message.text.replace(/(^|\s)(\/(?:booking|staff-checkout|checkout-resume)\/)/g, `$1${origin}$2`);
              bindPayload.run(JSON.stringify(message), row.booking_id);
            }
            const retryUntil = isFirstAttempt && Number.isFinite(delivery.deduplicationWindowMs) && delivery.deduplicationWindowMs > 0 ? time + delivery.deduplicationWindowMs : row.retry_until;
            update.run('sending', delivery.provider, delivery.account, row.attempted_at ?? time, null, retryUntil, token, time + 30000, row.booking_id);
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
          let result;
          try { result = await delivery.send(message); } catch { result = { status: 'unknown' }; }
          const state = ['accepted', 'temporary', 'rejected', 'unknown'].includes(result?.status) ? result.status : 'unknown';
          if (state === 'accepted' && result?.reference) {
            accepted.run(result.reference, redactPayload(JSON.stringify(message)), candidate.booking_id);
          } else {
            const nextState = state === 'accepted' || hadUnknown ? 'unknown' : state;
            const nextPayload = nextState === 'rejected' ? redactPayload(JSON.stringify(message)) : JSON.stringify(message);
            finish.run(nextState, result?.reference ?? null, nextPayload, candidate.booking_id, token);
          }
        }
      })().finally(() => { running = undefined; });
      return running;
    },
  };
}
