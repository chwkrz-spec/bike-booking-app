import { isIP } from 'node:net';

// The two adapters return accepted, temporary, rejected or unknown; an unknown
// result must be retried with exactly the same payload and idempotency key.
export function createEmailSimulator({ loseFirstResponse = false, outcome = 'accepted' } = {}) {
  const attempts = [], accepted = [], keys = new Map();
  return {
    provider: 'simulator', account: 'local', attempts, accepted,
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
    provider: 'resend', account, sender: from,
    async send(message) {
      if (recipient && message.to.toLowerCase() !== recipient.toLowerCase()) return { status: 'rejected' };
      try {
        const response = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': message.key },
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

export function openEmailOutbox(db, { delivery, origin, now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS email_outbox (
    booking_id TEXT PRIMARY KEY REFERENCES bookings(id), payload TEXT NOT NULL,
    useful_until INTEGER NOT NULL, state TEXT NOT NULL, provider TEXT, account TEXT,
    attempted_at INTEGER, reference TEXT
  ) STRICT`);
  // Earlier confirmation-only databases linked the primary key to bookings.
  // Preserve all delivery state while allowing other independently keyed messages.
  if (db.prepare('PRAGMA foreign_key_list(email_outbox)').all().length) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE email_outbox RENAME TO email_outbox_legacy;
      CREATE TABLE email_outbox (
        booking_id TEXT PRIMARY KEY, payload TEXT NOT NULL,
        useful_until INTEGER NOT NULL, state TEXT NOT NULL, provider TEXT, account TEXT,
        attempted_at INTEGER, reference TEXT
      ) STRICT;
      INSERT INTO email_outbox SELECT * FROM email_outbox_legacy;
      DROP TABLE email_outbox_legacy;
      COMMIT;`);
  }
  const insert = db.prepare("INSERT INTO email_outbox VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, NULL)");
  const select = db.prepare("SELECT * FROM email_outbox WHERE state IN ('pending', 'temporary', 'unknown', 'sending') ORDER BY rowid");
  const byBooking = db.prepare('SELECT * FROM email_outbox WHERE booking_id = ?');
  const bindPayload = db.prepare('UPDATE email_outbox SET payload = ? WHERE booking_id = ?');
  const finish = db.prepare("UPDATE email_outbox SET state = ?, reference = ? WHERE booking_id = ? AND state = 'sending'");
  const update = db.prepare('UPDATE email_outbox SET state = ?, provider = ?, account = ?, attempted_at = ?, reference = ? WHERE booking_id = ?');
  let running;
  return {
    enqueue({ bookingId, recipient, subject, content, usefulUntil }) {
      const key = `booking-confirmation/${bookingId}`;
      const message = { key, from: 'onboarding@resend.dev', to: recipient, subject, text: content };
      insert.run(bookingId, JSON.stringify(message), usefulUntil);
    },
    enqueueMessage({ key, recipient, subject, content, usefulUntil }) {
      const message = { key, from: 'onboarding@resend.dev', to: recipient, subject, text: content };
      insert.run(key, JSON.stringify(message), usefulUntil);
    },
    flush() {
      if (!delivery) return Promise.resolve();
      if (running) return running;
      running = (async () => {
        for (const candidate of select.all()) {
          const time = now();
          // Bind the first request and account atomically across application processes.
          db.exec('BEGIN IMMEDIATE');
          let message, firstAttempt;
          try {
            const row = byBooking.get(candidate.booking_id);
            if (!['pending', 'temporary', 'unknown', 'sending'].includes(row.state) || time >= row.useful_until ||
                (row.attempted_at !== null && (row.provider !== delivery.provider || row.account !== delivery.account || time - row.attempted_at >= 24 * 60 * 60 * 1000))) {
              db.exec('COMMIT');
              continue;
            }
            firstAttempt = row.attempted_at ?? time;
            message = JSON.parse(row.payload);
            if (row.attempted_at === null) {
              if (!origin) { db.exec('COMMIT'); continue; }
              message.from = delivery.sender ?? message.from;
              message.text = message.text.replace(/(^|\s)(\/(?:booking|staff-checkout|checkout-resume)\/)/g, `$1${origin}$2`);
              bindPayload.run(JSON.stringify(message), row.booking_id);
            }
            update.run('sending', delivery.provider, delivery.account, firstAttempt, null, row.booking_id);
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
          let result;
          try { result = await delivery.send(message); } catch { result = { status: 'unknown' }; }
          const state = ['accepted', 'temporary', 'rejected', 'unknown'].includes(result?.status) ? result.status : 'unknown';
          finish.run(state, result?.reference ?? null, candidate.booking_id);
        }
      })().finally(() => { running = undefined; });
      return running;
    },
  };
}
