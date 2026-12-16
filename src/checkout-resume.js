import { createHash, randomBytes } from 'node:crypto';
import { OperationError } from './operation-error.js';

const linkLifetime = 24 * 60 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const hashToken = (token) => createHash('sha256').update(token).digest('hex');
const missingLink = () => new OperationError(404, 'Nie znaleziono linku do dokończenia rezerwacji.');

function draftFrom(input, bikeCount) {
  const email = typeof input.email === 'string' ? input.email.trim().slice(0, 254) : '';
  const phone = typeof input.phone === 'string' ? input.phone.slice(0, 30) : '';
  const heights = Array.isArray(input.riderHeights) ? input.riderHeights : [];
  const riderHeights = Array.from({ length: bikeCount }, (_, index) =>
    Number.isSafeInteger(heights[index]) ? heights[index] : null);
  const termsVersion = typeof input.termsVersion === 'string' ? input.termsVersion.slice(0, 128) : undefined;
  return { email, phone, riderHeights, acceptedTerms: input.acceptedTerms === true, termsVersion };
}

function emailMessage(link, language) {
  const english = language === 'en';
  const resumeUrl = link.resumeUrl;
  return {
    to: link.recipient,
    subject: english ? 'Finish your bike booking' : 'Dokończ rezerwację roweru',
    content: (english ? 'Your private checkout link is valid for 24 hours.'
      : 'Twój prywatny link do formularza jest ważny przez 24 godziny.') + '\n' + resumeUrl,
    resumeUrl,
    expiresAt: new Date(link.expires_at).toISOString(),
  };
}

export function openCheckoutResumes(db, languageOf) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS checkout_resume_sessions (
      id TEXT PRIMARY KEY REFERENCES checkouts(id),
      current_checkout_id TEXT NOT NULL UNIQUE REFERENCES checkouts(id),
      draft TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS checkout_resume_requests (
      checkout_id TEXT PRIMARY KEY REFERENCES checkouts(id),
      session_id TEXT NOT NULL REFERENCES checkout_resume_sessions(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS checkout_resume_messages (
      token_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES checkout_resume_sessions(id),
      request_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      demo_url TEXT,
      UNIQUE (session_id, request_id)
    ) STRICT;
  `);
  const currentSession = db.prepare('SELECT * FROM checkout_resume_sessions WHERE current_checkout_id = ?');
  const readSession = db.prepare('SELECT * FROM checkout_resume_sessions WHERE id = ?');
  const createSession = db.prepare('INSERT INTO checkout_resume_sessions VALUES (?, ?, ?)');
  const selectRequest = db.prepare('SELECT * FROM checkout_resume_requests WHERE checkout_id = ?');
  const upsertRequest = db.prepare(`
    INSERT INTO checkout_resume_requests VALUES (?, ?)
    ON CONFLICT (checkout_id) DO UPDATE SET session_id = excluded.session_id
  `);
  const deleteRequest = db.prepare('DELETE FROM checkout_resume_requests WHERE checkout_id = ?');
  const dueRequests = db.prepare(`
    SELECT r.checkout_id, r.session_id, c.shop_id, c.status, c.deadline, s.draft
    FROM checkout_resume_requests r
    JOIN checkouts c ON c.id = r.checkout_id
    JOIN checkout_resume_sessions s ON s.id = r.session_id
    WHERE c.deadline <= ?
  `);
  const pendingDeadlines = db.prepare(`
    SELECT c.deadline
    FROM checkout_resume_requests r
    JOIN checkouts c ON c.id = r.checkout_id
  `);
  const selectMessage = db.prepare('SELECT * FROM checkout_resume_messages WHERE session_id = ? AND request_id = ?');
  const selectByRequest = db.prepare('SELECT * FROM checkout_resume_messages WHERE request_id = ?');
  const insertMessage = db.prepare('INSERT INTO checkout_resume_messages VALUES (?, ?, ?, ?, ?, ?)');
  const selectToken = db.prepare('SELECT * FROM checkout_resume_messages WHERE token_hash = ?');
  const setExpiry = db.prepare('UPDATE checkout_resume_messages SET expires_at = ? WHERE request_id = ?');
  const replaceCheckout = db.prepare('UPDATE checkout_resume_sessions SET current_checkout_id = ? WHERE id = ?');
  const updateDraft = db.prepare('UPDATE checkout_resume_sessions SET draft = ? WHERE id = ?');

  return {
    schedule(checkoutId, input, bikeCount) {
      const draft = draftFrom({ ...input, acceptedTerms: false }, bikeCount);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email) || draft.email !== input.email.trim()) {
        throw new OperationError(400, 'Podaj prawidłowy adres e-mail.');
      }
      const session = currentSession.get(checkoutId);
      const id = session?.id ?? checkoutId;
      const encoded = JSON.stringify(draft);
      if (session) updateDraft.run(encoded, id);
      else createSession.run(id, checkoutId, encoded);
      upsertRequest.run(checkoutId, id);
    },
    cancelRequest(checkoutId) {
      deleteRequest.run(checkoutId);
    },
    hasRequest(checkoutId) {
      return Boolean(selectRequest.get(checkoutId));
    },
    hasDispatched(checkoutId) {
      return Boolean(selectByRequest.get('expiry:' + checkoutId));
    },
    flush(time, isPaid, enqueue, isDemoShop = () => true) {
      for (const row of dueRequests.all(time)) {
        deleteRequest.run(row.checkout_id);
        if (row.status !== 'payment' || isPaid(row.checkout_id)) continue;
        const requestKey = 'expiry:' + row.checkout_id;
        if (selectMessage.get(row.session_id, requestKey)) continue;
        const draft = JSON.parse(row.draft);
        const token = randomBytes(32).toString('base64url');
        const resumeUrl = '/checkout-resume/' + token;
        const expires_at = time + linkLifetime;
        insertMessage.run(hashToken(token), row.session_id, requestKey, draft.email, expires_at, isDemoShop(row.shop_id) ? resumeUrl : null);
        const message = emailMessage({ resumeUrl, recipient: draft.email, expires_at }, languageOf({ id: row.checkout_id }));
        enqueue({
          key: 'checkout-resume/' + row.checkout_id,
          shopId: row.shop_id,
          recipient: draft.email,
          subject: message.subject,
          content: message.content,
          usefulUntil: Number.MAX_SAFE_INTEGER,
        });
      }
    },
    armExpiry(checkoutId, time) {
      const expiresAt = time + linkLifetime;
      setExpiry.run(expiresAt, 'expiry:' + checkoutId);
      return expiresAt;
    },
    pendingDeadlines() {
      return pendingDeadlines.all().map(({ deadline }) => deadline);
    },
    messageFor(checkoutId) {
      const link = selectByRequest.get('expiry:' + checkoutId);
      return link?.demo_url ? emailMessage({ resumeUrl: link.demo_url, recipient: link.recipient, expires_at: link.expires_at }, languageOf({ id: checkoutId })) : null;
    },
    save(checkoutId, input, bikeCount) {
      const session = currentSession.get(checkoutId);
      if (session) updateDraft.run(JSON.stringify(draftFrom(input, bikeCount)), session.id);
    },
    replace(sessionId, checkoutId) {
      replaceCheckout.run(checkoutId, sessionId);
    },
    replaceIfCurrent(oldCheckoutId, newCheckoutId) {
      const session = currentSession.get(oldCheckoutId);
      if (session) replaceCheckout.run(newCheckoutId, session.id);
    },
    read(token, time) {
      const link = tokenPattern.test(token) && selectToken.get(hashToken(token));
      if (!link) throw missingLink();
      if (link.expires_at <= time) {
        const error = new OperationError(410, 'Link do dokończenia rezerwacji wygasł.');
        error.language = languageOf({ id: link.session_id });
        throw error;
      }
      return readSession.get(link.session_id);
    },
  };
}
