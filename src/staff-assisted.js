import { createHash, randomBytes } from 'node:crypto';
import { OperationError } from './operation-error.js';
import { renterItem, renterShop, validateLanguage } from './renter-language.js';

const dateTime = new Intl.DateTimeFormat('pl-PL', {
  timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'short',
});
const amount = new Intl.NumberFormat('pl-PL', { style: 'currency', currency: 'PLN', currencyDisplay: 'code' });
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export const staffNoticeMinutes = 15;

export function renterEmail(value) {
  const email = typeof value === 'string' ? value.trim() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new OperationError(400, 'Podaj prawidłowy adres e-mail.');
  }
  return email;
}

export function openStaffAssisted(db, management) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_payment_links (
      checkout_id TEXT PRIMARY KEY REFERENCES checkouts(id),
      token_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      language TEXT NOT NULL,
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL
    ) STRICT;
  `);
  const read = db.prepare('SELECT * FROM staff_payment_links WHERE checkout_id = ?');
  const readByToken = db.prepare('SELECT * FROM staff_payment_links WHERE token_hash = ?');
  const insert = db.prepare('INSERT INTO staff_payment_links VALUES (?, ?, ?, ?, ?, ?, ?)');

  const extractCheckoutUrl = (row) => row?.content.match(/\/staff-checkout\/[A-Za-z0-9_-]{43}/)?.[0];

  return {
    get: (id) => read.get(id),
    byToken: (token) => (tokenPattern.test(token) ? readByToken.get(hashToken(token)) ?? null : null),
    demoCheckoutUrl: (id) => extractCheckoutUrl(read.get(id)),
    validateLanguage(shopId, language) {
      validateLanguage(management.publicShop(shopId).shop, language);
    },
    enqueue(actor, checkout, shop, email, language, isDemo = true) {
      const english = language === 'en';
      const shopName = renterShop(shop, language).name;
      const items = checkout.items.map((item) => {
        const { name, quantity } = renterItem(item, language);
        return name + ' × ' + quantity;
      });
      const summaryLines = [
        shopName,
        (english ? 'Pickup: ' : 'Odbiór: ') + dateTime.format(new Date(checkout.pickupAt)),
        (english ? 'Return: ' : 'Zwrot: ') + dateTime.format(new Date(checkout.returnAt)),
        ...items,
        (english ? 'Total: ' : 'Razem: ') + amount.format(checkout.total / 100),
        (english ? 'Pay by: ' : 'Zapłać do: ') + dateTime.format(new Date(checkout.expiresAt)) +
          (english ? ' (Warsaw time)' : ' (czas polski)'),
      ];
      const token = randomBytes(32).toString('base64url');
      const privateUrl = '/staff-checkout/' + token;
      const emailContent = [
        ...summaryLines,
        (english ? 'Pay to confirm: ' : 'Zapłać, aby potwierdzić: ') + privateUrl,
      ].join('\n');
      const storedContent = isDemo ? emailContent : summaryLines.join('\n');
      const subject = english ? 'Pay to confirm your bike booking' : 'Opłać rezerwację rowerów';
      insert.run(checkout.id, hashToken(token), actor.username, language, email, subject, storedContent);
      return { emailContent };
    },
    delivery(checkout, isDemo = true) {
      const row = read.get(checkout.id);
      const message = { to: row.recipient, subject: row.subject, content: row.content };
      if (!isDemo) return { checkout, emailSent: true, message };
      return { checkout, checkoutUrl: extractCheckoutUrl(row), message };
    },
  };
}
