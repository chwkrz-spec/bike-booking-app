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

export function createResendDelivery({ apiKey, account, recipient, fetchImpl = fetch, loseFirstResponse = false }) {
  if (!apiKey || !account || !recipient) throw new Error('Resend requires an API key, a stable account identifier and a pilot recipient');
  let lose = loseFirstResponse;
  return {
    provider: 'resend', account, deduplicationWindowMs: 86400000,
    async send(message) {
      if (message.to.toLowerCase() !== recipient.toLowerCase()) return { status: 'rejected' };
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
  if (!db.prepare("PRAGMA table_info(email_outbox)").all().some(column => column.name === 'retry_until')) db.exec('ALTER TABLE email_outbox ADD COLUMN retry_until INTEGER');
  const insert = db.prepare("INSERT INTO email_outbox (booking_id, payload, useful_until, state) VALUES (?, ?, ?, 'pending')");
  const select = db.prepare("SELECT * FROM email_outbox WHERE state IN ('pending', 'temporary', 'unknown') ORDER BY rowid");
  const byBooking = db.prepare('SELECT * FROM email_outbox WHERE booking_id = ?');
  const bindPayload = db.prepare('UPDATE email_outbox SET payload = ? WHERE booking_id = ?');
  const finish = db.prepare("UPDATE email_outbox SET state = ?, reference = ? WHERE booking_id = ? AND state = 'sending'");
  const update = db.prepare('UPDATE email_outbox SET state = ?, provider = ?, account = ?, attempted_at = ?, reference = ?, retry_until = ? WHERE booking_id = ?');
  const review = db.prepare("SELECT payload, provider, attempted_at FROM email_outbox WHERE state = 'unknown' ORDER BY rowid");
  const accept = db.prepare("UPDATE email_outbox SET state = 'accepted', reference = ? WHERE json_extract(payload, '$.key') = ? AND state = 'unknown'");
  let running;
  return {
    review() {
      return review.all().map(row => ({ messageId: JSON.parse(row.payload).key, provider: row.provider, attemptedAt: row.attempted_at }));
    },
    accept(messageId, evidence) {
      return accept.run(evidence, messageId).changes === 1;
    },
    enqueue({ bookingId, recipient, subject, content, usefulUntil }) {
      const message = { key: `booking-confirmation/${bookingId}`, from: 'onboarding@resend.dev', to: recipient, subject, text: content };
      insert.run(bookingId, JSON.stringify(message), usefulUntil);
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
            if (!['pending', 'temporary', 'unknown'].includes(row.state) || time >= row.useful_until ||
                (row.attempted_at !== null && (row.provider !== delivery.provider || row.account !== delivery.account || (row.state === 'unknown' && (row.retry_until === null || time >= row.retry_until))))) {
              db.exec('COMMIT');
              continue;
            }
            firstAttempt = row.attempted_at ?? time;
            message = JSON.parse(row.payload);
            if (row.attempted_at === null) {
              if (!origin) { db.exec('COMMIT'); continue; }
              message.text = message.text.replace(/(^|\s)(\/booking\/)/g, `$1${origin}$2`);
              bindPayload.run(JSON.stringify(message), row.booking_id);
            }
            const retryUntil = row.attempted_at === null && Number.isFinite(delivery.deduplicationWindowMs) && delivery.deduplicationWindowMs > 0 ? time + delivery.deduplicationWindowMs : row.retry_until;
            update.run('sending', delivery.provider, delivery.account, firstAttempt, null, retryUntil, row.booking_id);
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
