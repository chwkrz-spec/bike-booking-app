import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { openAuditLog, safeAuditIdentifier } from './audit-log.js';
import { equipment, shop } from './catalog.js';
import { OperationError } from './operation-error.js';

const demoPartnerId = 'demo';
const identifier = /^[a-z0-9-]{3,50}$/;
const sessionTtlMs = 12 * 60 * 60 * 1000;
const dummySalt = '0'.repeat(32);
const openingDay = [['10:00', '18:00']];
const defaultSettings = {
  weeklyHours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, openingDay])),
  holidayHours: {},
  minimumNoticeMinutes: 30,
  bookingHorizonMinutes: 2880,
  maxRentalMinutes: 2880,
  turnaroundBufferMinutes: 0,
};

const keys = Object.keys(defaultSettings);
const badSettings = () => new OperationError(400, 'Nieprawidłowe ustawienia punktu.');
const forbidden = () => new OperationError(403, 'Ta operacja wymaga uprawnień właściciela.');
const missing = () => new OperationError(404, 'Nie znaleziono punktu lub pracownika.');

function textField(value, length) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > length) throw badSettings();
  return value.trim();
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function hours(value) {
  const halfHour = /^(?:(?:[01]\d|2[0-3]):(?:00|30)|24:00)$/;
  let previousEnd = '';
  if (!Array.isArray(value)) throw badSettings();
  for (const range of value) {
    if (!Array.isArray(range) || range.length !== 2) throw badSettings();
    const [start, end] = range;
    if (![start, end].every((time) => typeof time === 'string' && halfHour.test(time)) ||
        start >= end || start < previousEnd) throw badSettings();
    previousEnd = end;
  }
  return value;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function settingsUpdate(input, current, isOwner) {
  const fields = Object.keys(input);
  if (!isOwner && fields.some((key) => key !== 'minimumNoticeMinutes')) throw forbidden();
  if (!fields.length || fields.some((key) => !keys.includes(key))) throw badSettings();
  const settings = { ...current, ...input };
  for (const field of ['minimumNoticeMinutes', 'bookingHorizonMinutes', 'maxRentalMinutes', 'turnaroundBufferMinutes']) {
    const value = settings[field];
    const minimum = ['minimumNoticeMinutes', 'turnaroundBufferMinutes'].includes(field) ? 0 : 30;
    if (!Number.isInteger(value) || value < minimum || value > 366 * 1440) throw badSettings();
  }
  const { weeklyHours, holidayHours } = settings;
  const days = Object.keys(defaultSettings.weeklyHours);
  if (!object(weeklyHours) || Object.keys(weeklyHours).length !== days.length) throw badSettings();
  for (const day of days) hours(weeklyHours[day]);
  if (!object(holidayHours)) throw badSettings();
  for (const [date, value] of Object.entries(holidayHours)) {
    if (!isValidDate(date)) throw badSettings();
    hours(value);
  }
  return settings;
}

function equipmentItem({ name, kind, hourlyRate, dayRate = null, fullDayRate = null, bookingRate }, id) {
  const validRate = (value, minimum = 1) => Number.isInteger(value) && value >= minimum && value <= 1_000_000;
  const invalid = () => new OperationError(400, 'Podaj prawidłowe stawki sprzętu w groszach.');
  const item = { id, name: textField(name, 120), kind };
  if (kind === 'accessory') {
    if (!validRate(bookingRate, 0)) throw invalid();
    return { ...item, bookingRate };
  }
  if (kind !== 'bike' || !validRate(hourlyRate) || (dayRate !== null && !validRate(dayRate)) ||
      (fullDayRate !== null && !validRate(fullDayRate))) throw invalid();
  return { ...item, hourlyRate, dayRate, fullDayRate };
}

function requireOwner(actor) {
  if (actor.role !== 'owner') throw forbidden();
}

function validateUsername(username) {
  if (typeof username !== 'string' || !identifier.test(username)) {
    throw new OperationError(400, 'Podaj prawidłowy login (3–50 małych liter, cyfr lub myślników).');
  }
  return username;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new OperationError(400, 'Hasło musi mieć od 12 do 128 znaków.');
  }
  return password;
}

function validateSellerUpdate(current, input) {
  const seller = { ...current };
  const fields = Object.keys(input);
  if (!fields.length || fields.some((field) => !Object.hasOwn(seller, field))) throw badSettings();
  for (const field of fields) seller[field] = textField(input[field], 180);
  if (!/^\d{10}$/.test(seller.nip)) throw badSettings();
  return seller;
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const passwordHash = scryptSync(password, salt, 32).toString('hex');
  return { salt, passwordHash };
}

function verifyPassword(password, row) {
  if (!row || row.disabled) return false;
  const actual = scryptSync(password, row.salt, 32);
  const expected = Buffer.from(row.password_hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function openShopManagement(db, { staffPassword, demoOwners = [], transaction, now = Date.now, auditLog } = {}) {
  const audit = auditLog ?? openAuditLog(db, { now });
  const runTransaction = transaction ?? ((operation) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
  db.exec(`
    CREATE TABLE IF NOT EXISTS partners (
      id TEXT PRIMARY KEY,
      seller TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shops (
      id TEXT PRIMARY KEY,
      partner_id TEXT NOT NULL REFERENCES partners(id),
      name TEXT NOT NULL,
      terms TEXT NOT NULL,
      settings TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shop_renter_copy (
      shop_id TEXT PRIMARY KEY REFERENCES shops(id),
      content TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shop_catalog (
      shop_id TEXT NOT NULL REFERENCES shops(id),
      item_id TEXT NOT NULL,
      item TEXT NOT NULL,
      PRIMARY KEY (shop_id, item_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shop_stock (
      shop_id TEXT NOT NULL REFERENCES shops(id),
      item_id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity >= 0),
      PRIMARY KEY (shop_id, item_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS partner_owners (
      partner_id TEXT NOT NULL REFERENCES partners(id),
      username TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (partner_id, username)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS staff_members (
      partner_id TEXT NOT NULL REFERENCES partners(id),
      username TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (partner_id, username)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS shop_assignments (
      partner_id TEXT NOT NULL,
      username TEXT NOT NULL,
      shop_id TEXT NOT NULL REFERENCES shops(id),
      can_refund INTEGER NOT NULL,
      PRIMARY KEY (partner_id, username, shop_id),
      FOREIGN KEY (partner_id, username) REFERENCES staff_members(partner_id, username)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS staff_sessions (
      token_hash TEXT PRIMARY KEY,
      partner_id TEXT NOT NULL REFERENCES partners(id),
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
  `);
  const seedPartner = db.prepare('INSERT OR IGNORE INTO partners VALUES (?, ?)');
  const seedShop = db.prepare('INSERT OR IGNORE INTO shops VALUES (?, ?, ?, ?, ?)');
  const selectOwner = db.prepare('SELECT * FROM partner_owners WHERE partner_id = ? AND username = ?');
  const insertOwner = db.prepare('INSERT OR IGNORE INTO partner_owners VALUES (?, ?, ?, ?, ?)');
  seedPartner.run(demoPartnerId, JSON.stringify(shop.seller));
  seedShop.run(shop.id, demoPartnerId, shop.name, shop.terms, JSON.stringify(defaultSettings));
  for (const { username, password, partnerId, disabled = false } of [
    ...demoOwners,
    ...(staffPassword ? [{ username: 'obsluga', password: staffPassword, partnerId: demoPartnerId }] : []),
  ]) {
    seedPartner.run(partnerId, JSON.stringify(shop.seller));
    if (!selectOwner.get(partnerId, username)) {
      const { salt, passwordHash } = hashPassword(password);
      insertOwner.run(partnerId, username, salt, passwordHash, Number(Boolean(disabled)));
    }
  }

  const selectShop = db.prepare(`
    SELECT s.*, p.seller FROM shops s JOIN partners p ON p.id = s.partner_id WHERE s.id = ?
  `);
  const selectAssignment = db.prepare('SELECT * FROM shop_assignments WHERE partner_id = ? AND username = ? AND shop_id = ?');
  const selectShopIds = db.prepare('SELECT id FROM shops WHERE partner_id = ? ORDER BY name, id');
  const selectPartnerShops = db.prepare('SELECT id, name FROM shops WHERE partner_id = ? ORDER BY name, id');
  const selectStaffShopIds = db.prepare(`
    SELECT s.id FROM shops s JOIN shop_assignments a ON a.shop_id = s.id
    WHERE s.partner_id = ? AND a.partner_id = ? AND a.username = ? ORDER BY s.name, s.id
  `);
  const selectMember = db.prepare('SELECT * FROM staff_members WHERE partner_id = ? AND username = ?');
  const selectOwnersByUsername = db.prepare('SELECT * FROM partner_owners WHERE username = ? AND disabled = 0');
  const selectMembersByUsername = db.prepare('SELECT * FROM staff_members WHERE username = ? AND disabled = 0');
  const selectMembers = db.prepare('SELECT username, disabled FROM staff_members WHERE partner_id = ? ORDER BY username');
  const selectMemberAssignments = db.prepare('SELECT shop_id AS shopId, can_refund AS canRefund FROM shop_assignments WHERE partner_id = ? AND username = ?');
  const insertMember = db.prepare('INSERT OR IGNORE INTO staff_members VALUES (?, ?, ?, ?, ?)');
  const upsertAssignment = db.prepare(`
    INSERT INTO shop_assignments VALUES (?, ?, ?, ?)
    ON CONFLICT (partner_id, username, shop_id) DO UPDATE SET can_refund = excluded.can_refund
  `);
  const deleteAssignment = db.prepare('DELETE FROM shop_assignments WHERE partner_id = ? AND username = ? AND shop_id = ?');
  const insertSession = db.prepare('INSERT INTO staff_sessions VALUES (?, ?, ?, ?, ?, ?)');
  const selectSession = db.prepare('SELECT * FROM staff_sessions WHERE token_hash = ?');
  const deleteSession = db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?');
  const selectPartner = db.prepare('SELECT seller FROM partners WHERE id = ?');
  const selectPartners = db.prepare('SELECT id, seller FROM partners ORDER BY id');
  const selectPartnerOwners = db.prepare('SELECT username, disabled FROM partner_owners WHERE partner_id = ? ORDER BY username');
  const updateOwnerPassword = db.prepare('UPDATE partner_owners SET salt = ?, password_hash = ? WHERE partner_id = ? AND username = ?');
  const updateOwnerDisabled = db.prepare('UPDATE partner_owners SET disabled = ? WHERE partner_id = ? AND username = ?');
  const updateMemberPassword = db.prepare('UPDATE staff_members SET salt = ?, password_hash = ? WHERE partner_id = ? AND username = ?');
  const updateMemberDisabled = db.prepare('UPDATE staff_members SET disabled = ? WHERE partner_id = ? AND username = ?');
  const deleteAccountSessions = db.prepare('DELETE FROM staff_sessions WHERE partner_id = ? AND username = ?');
  const upsertPartnerRow = db.prepare(`
    INSERT INTO partners VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET seller = excluded.seller
  `);
  const updatePartner = db.prepare('UPDATE partners SET seller = ? WHERE id = ?');
  const readRenterCopy = db.prepare('SELECT content FROM shop_renter_copy WHERE shop_id = ?');
  const saveRenterCopy = db.prepare(`
    INSERT INTO shop_renter_copy VALUES (?, ?)
    ON CONFLICT(shop_id) DO UPDATE SET content = excluded.content
  `);
  const copyLimits = { description: 2000, nameEn: 120, descriptionEn: 2000, termsEn: 8000 };
  function copyForShop(id) {
    const saved = readRenterCopy.get(id);
    const defaults = { description: '', nameEn: '', descriptionEn: '', termsEn: '' };
    return saved ? { ...defaults, ...JSON.parse(saved.content) } : defaults;
  }

  const updateSettings = db.prepare('UPDATE shops SET settings = ? WHERE id = ?');
  const selectCatalog = db.prepare('SELECT item_id, item FROM shop_catalog WHERE shop_id = ? ORDER BY rowid');
  const upsertEquipment = db.prepare(`
    INSERT INTO shop_catalog VALUES (?, ?, ?)
    ON CONFLICT (shop_id, item_id) DO UPDATE SET item = excluded.item
  `);
  const selectQuantities = db.prepare('SELECT item_id, quantity FROM shop_stock WHERE shop_id = ?');
  const updateQuantity = db.prepare(`
    INSERT INTO shop_stock VALUES (?, ?, ?)
    ON CONFLICT (shop_id, item_id) DO UPDATE SET quantity = excluded.quantity
  `);

  function inventory(shopId) {
    const quantities = new Map(selectQuantities.all(shopId).map(({ item_id, quantity }) => [item_id, quantity]));
    const catalog = new Map(equipment.map((item) => [item.id, item]));
    for (const { item_id, item } of selectCatalog.all(shopId)) {
      catalog.set(item_id, { stock: catalog.get(item_id)?.stock ?? 0, ...JSON.parse(item) });
    }
    return [...catalog.values()].map(({ stock, ...item }) => ({
      ...item, quantity: quantities.get(item.id) ?? (shopId === shop.id ? stock : 0),
    }));
  }

  function accessible(actor, shopId) {
    const row = selectShop.get(shopId);
    if (!row || row.partner_id !== actor.partnerId) throw missing();
    if (actor.role === 'owner') return { row, canRefund: true };
    const assignment = selectAssignment.get(actor.partnerId, actor.username, shopId);
    if (!assignment) throw missing();
    return { row, canRefund: Boolean(assignment.can_refund) };
  }

  function applySettings(actor, shopId, input) {
    const { row } = accessible(actor, shopId);
    const current = { ...defaultSettings, ...JSON.parse(row.settings) };
    if (input === undefined) return current;
    const next = settingsUpdate(input, current, actor.role === 'owner');
    updateSettings.run(JSON.stringify(next), shopId);
    return next;
  }

  function settings(actor, shopId, input) {
    if (input === undefined) return applySettings(actor, shopId);
    return runTransaction(() => {
      const next = applySettings(actor, shopId, input);
      recordActorAudit(actor, {
        action: 'shop.settings_updated',
        targetType: 'shop',
        targetId: shopId,
        partnerId: actor.partnerId,
        shopId,
        details: { fields: Object.keys(input) },
      });
      return next;
    });
  }

  function shops(actor) {
    const ids = actor.role === 'owner' ? selectShopIds.all(actor.partnerId)
      : selectStaffShopIds.all(actor.partnerId, actor.partnerId, actor.username);
    return ids.map(({ id }) => {
      const { row, canRefund } = accessible(actor, id);
      return { id, name: row.name, canRefund };
    });
  }

  function accountExists(partnerId, username) {
    return Boolean(selectOwner.get(partnerId, username) || selectMember.get(partnerId, username));
  }

  function recordActorAudit(actor, entry) {
    audit.record({
      actorRole: actor.role,
      actorPartnerId: actor.partnerId ?? null,
      actorUsername: actor.username ?? null,
      ip: actor.ip ?? null,
      ...entry,
    });
  }

  function resetAccountPassword(selectAccount, updatePassword, notFound, partnerId, username, password, { actor, action, targetType }) {
    validatePassword(password);
    return runTransaction(() => {
      if (!selectAccount.get(partnerId, username)) throw notFound();
      const { salt, passwordHash } = hashPassword(password);
      updatePassword.run(salt, passwordHash, partnerId, username);
      const sessionsRevoked = deleteAccountSessions.run(partnerId, username).changes;
      recordActorAudit(actor, {
        action,
        targetType,
        targetId: username,
        partnerId,
        details: { username, sessionsRevoked },
      });
      return { partnerId, username, sessionsRevoked };
    });
  }

  function setAccountDisabled(selectAccount, updateDisabled, notFound, partnerId, username, disabled, { actor, disableAction, enableAction, targetType }) {
    if (typeof disabled !== 'boolean') throw badSettings();
    return runTransaction(() => {
      if (!selectAccount.get(partnerId, username)) throw notFound();
      updateDisabled.run(Number(disabled), partnerId, username);
      const sessionsRevoked = disabled ? deleteAccountSessions.run(partnerId, username).changes : 0;
      recordActorAudit(actor, {
        action: disabled ? disableAction : enableAction,
        targetType,
        targetId: username,
        partnerId,
        details: { username, disabled, sessionsRevoked },
      });
      return { partnerId, username, disabled, sessionsRevoked };
    });
  }

  function accountFor(partnerId, username) {
    const owner = selectOwner.get(partnerId, username);
    if (owner) return { row: owner, role: 'owner' };
    const member = selectMember.get(partnerId, username);
    if (member) return { row: member, role: 'staff' };
    return null;
  }

  return {
    login({ partnerId, username, password, ip = null }) {
      const recordFailedLogin = (reason) => {
        const safePartnerId = safeAuditIdentifier(partnerId);
        const safeUsername = safeAuditIdentifier(username);
        audit.record({
          actorRole: 'anonymous',
          ip,
          action: 'auth.login.failed',
          targetType: 'account',
          targetId: safeUsername,
          partnerId: safePartnerId,
          details: {
            ...(safePartnerId && { partnerId: safePartnerId }),
            ...(safeUsername && { username: safeUsername }),
            reason,
          },
        });
      };
      const validPassword = typeof password === 'string' && password.length > 0 && password.length <= 128;
      const validInput = typeof partnerId === 'string' && typeof username === 'string' &&
        partnerId.length > 0 && partnerId.length <= 50 && username.length > 0 && username.length <= 50 && validPassword;
      if (!validInput) {
        if (validPassword) scryptSync(password, dummySalt, 32);
        recordFailedLogin('invalid_input');
        return null;
      }
      const match = accountFor(partnerId, username);
      if (!match || match.row.disabled) {
        scryptSync(password, dummySalt, 32);
        recordFailedLogin(match?.row.disabled ? 'account_disabled' : 'invalid_credentials');
        return null;
      }
      if (!verifyPassword(password, match.row)) {
        recordFailedLogin('invalid_credentials');
        return null;
      }
      const created = runTransaction(() => {
        const current = accountFor(partnerId, username);
        if (!current || current.row.disabled) return null;
        const token = randomBytes(32).toString('base64url');
        const tokenHash = createHash('sha256').update(token).digest('hex');
        const createdAt = now();
        insertSession.run(tokenHash, partnerId, username, current.role, createdAt, createdAt + sessionTtlMs);
        audit.record({
          actorRole: current.role,
          actorPartnerId: partnerId,
          actorUsername: username,
          ip,
          action: 'auth.login.succeeded',
          targetType: 'account',
          targetId: username,
          partnerId,
          details: { username, role: current.role },
        });
        return { token, session: { partnerId, username, role: current.role } };
      });
      if (!created) recordFailedLogin('account_disabled');
      return created;
    },
    authenticateSession(token) {
      if (typeof token !== 'string' || !token) return null;
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const session = selectSession.get(tokenHash);
      if (!session) return null;
      if (session.expires_at <= now()) {
        deleteSession.run(tokenHash);
        return null;
      }
      const account = session.role === 'owner'
        ? selectOwner.get(session.partner_id, session.username)
        : session.role === 'staff'
          ? selectMember.get(session.partner_id, session.username)
          : null;
      if (!account || account.disabled) {
        deleteSession.run(tokenHash);
        return null;
      }
      return { partnerId: session.partner_id, username: session.username, role: session.role };
    },
    logoutSession(token, { ip = null } = {}) {
      if (typeof token !== 'string' || !token) return false;
      const tokenHash = createHash('sha256').update(token).digest('hex');
      return runTransaction(() => {
        const session = selectSession.get(tokenHash);
        if (!session) return false;
        const deleted = deleteSession.run(tokenHash).changes > 0;
        if (deleted) {
          audit.record({
            actorRole: session.role,
            actorPartnerId: session.partner_id,
            actorUsername: session.username,
            ip,
            action: 'auth.logout',
            targetType: 'session',
            partnerId: session.partner_id,
            details: { role: session.role },
          });
        }
        return deleted;
      });
    },
    authenticateBasic(header) {
      const match = header?.match(/^Basic ([\w+/=]+)$/i);
      if (!match) return null;
      const credentials = Buffer.from(match[1], 'base64').toString();
      const separator = credentials.indexOf(':');
      if (separator < 0) return null;
      const rawUser = credentials.slice(0, separator);
      const password = credentials.slice(separator + 1);
      if (!password || password.length > 128) return null;
      if (rawUser.includes('/')) {
        const slash = rawUser.indexOf('/');
        const found = accountFor(rawUser.slice(0, slash), rawUser.slice(slash + 1));
        if (found && verifyPassword(password, found.row)) {
          return { username: found.row.username, partnerId: found.row.partner_id, role: found.role };
        }
        return null;
      }
      for (const [rows, role] of [[selectOwnersByUsername.all(rawUser), 'owner'], [selectMembersByUsername.all(rawUser), 'staff']]) {
        for (const row of rows) {
          if (verifyPassword(password, row)) return { username: row.username, partnerId: row.partner_id, role };
        }
      }
      return null;
    },
    publicShop(id = shop.id) {
      const row = selectShop.get(id);
      if (!row) throw missing();
      return {
        shop: { id: row.id, name: row.name, seller: JSON.parse(row.seller), terms: row.terms, ...copyForShop(id) },
        settings: { ...defaultSettings, ...JSON.parse(row.settings) },
        partnerId: row.partner_id,
      };
    },
    publicShops(partnerId, language = 'pl') {
      return selectPartnerShops.all(partnerId).map(({ id, name }) => {
        const copy = copyForShop(id);
        return { id, name: language === 'en' ? copy.nameEn || name : name };
      });
    },
    renterCopy(actor, shopId, input) {
      requireOwner(actor);
      accessible(actor, shopId);
      const copy = copyForShop(shopId);
      if (input === undefined) return copy;
      return runTransaction(() => {
        const fields = Object.keys(input);
        if (!fields.length || fields.some((key) => !Object.hasOwn(copyLimits, key) ||
            typeof input[key] !== 'string' || input[key].trim().length > copyLimits[key])) throw badSettings();
        const content = { ...copyForShop(shopId) };
        for (const key of fields) content[key] = input[key].trim();
        saveRenterCopy.run(shopId, JSON.stringify(content));
        recordActorAudit(actor, {
          action: 'shop.renter_copy_updated',
          targetType: 'shop',
          targetId: shopId,
          partnerId: actor.partnerId,
          shopId,
          details: { fields },
        });
        return content;
      });
    },
    accessible,
    settings,
    shops,
    createShop(actor, input) {
      requireOwner(actor);
      const name = textField(input.name, 120);
      const id = randomUUID();
      return runTransaction(() => {
        seedShop.run(id, actor.partnerId, name, shop.terms, JSON.stringify(defaultSettings));
        recordActorAudit(actor, {
          action: 'shop.created',
          targetType: 'shop',
          targetId: id,
          partnerId: actor.partnerId,
          shopId: id,
          details: { name },
        });
        return { id, name, canRefund: true };
      });
    },
    copyConfiguration(actor, shopId, { sourceShopId }) {
      requireOwner(actor);
      if (typeof sourceShopId !== 'string' || !sourceShopId) throw badSettings();
      return runTransaction(() => {
        accessible(actor, shopId);
        const sourceSettings = applySettings(actor, sourceShopId);
        if (sourceShopId === shopId) throw new OperationError(400, 'Wybierz inny punkt źródłowy.');

        const configuration = Object.fromEntries(keys.map((key) => [key, sourceSettings[key]]));
        applySettings(actor, shopId, configuration);
        const sourceItems = inventory(sourceShopId);
        for (const { quantity, ...item } of sourceItems) {
          upsertEquipment.run(shopId, item.id, JSON.stringify(item));
        }
        recordActorAudit(actor, {
          action: 'shop.configuration_copied',
          targetType: 'shop',
          targetId: shopId,
          partnerId: actor.partnerId,
          shopId,
          details: { sourceShopId, itemCount: sourceItems.length },
        });
        return { shopId, sourceShopId };
      });
    },
    inventory,
    catalog(actor, shopId, input) {
      requireOwner(actor);
      accessible(actor, shopId);
      if (input === undefined) return inventory(shopId);
      return runTransaction(() => {
        const items = inventory(shopId);
        const isUpdate = input.id !== undefined;
        if (isUpdate) {
          const current = items.find(({ id }) => id === input.id);
          if (!current) throw missing();
          if (current.kind !== input.kind) throw new OperationError(400, 'Nie można zmienić rodzaju zapisanego sprzętu.');
        }
        const item = equipmentItem(input, input.id ?? randomUUID());
        upsertEquipment.run(shopId, item.id, JSON.stringify(item));
        recordActorAudit(actor, {
          action: isUpdate ? 'shop.catalog_item_updated' : 'shop.catalog_item_created',
          targetType: 'catalog_item',
          targetId: item.id,
          partnerId: actor.partnerId,
          shopId,
          details: { itemId: item.id, name: item.name, kind: item.kind, created: !isUpdate },
        });
        return item;
      });
    },
    stock(actor, shopId, input) {
      accessible(actor, shopId);
      if (input !== undefined) {
        return runTransaction(() => {
          const { itemId, quantity } = input;
          const items = inventory(shopId);
          const currentItem = items.find(({ id }) => id === itemId);
          if (!currentItem || !Number.isInteger(quantity) || quantity < 0 || quantity > 1000) {
            throw new OperationError(400, 'Podaj prawidłową ilość sprzętu od 0 do 1000.');
          }
          updateQuantity.run(shopId, itemId, quantity);
          recordActorAudit(actor, {
            action: 'shop.stock_updated',
            targetType: 'shop_stock',
            targetId: itemId,
            partnerId: actor.partnerId,
            shopId,
            details: { itemId, quantity, previousQuantity: currentItem.quantity },
          });
          return inventory(shopId).map(({ id, name, kind, quantity }) => ({ id, name, kind, quantity }));
        });
      }
      return inventory(shopId).map(({ id, name, kind, quantity }) => ({ id, name, kind, quantity }));
    },
    partner(actor, input) {
      requireOwner(actor);
      if (input === undefined) return JSON.parse(selectPartner.get(actor.partnerId).seller);
      return runTransaction(() => {
        const current = JSON.parse(selectPartner.get(actor.partnerId).seller);
        const seller = validateSellerUpdate(current, input);
        updatePartner.run(JSON.stringify(seller), actor.partnerId);
        recordActorAudit(actor, {
          action: 'partner.seller_updated',
          targetType: 'partner',
          targetId: actor.partnerId,
          partnerId: actor.partnerId,
          details: { fields: Object.keys(input), legalName: seller.legalName, nip: seller.nip },
        });
        return seller;
      });
    },
    members(actor) {
      requireOwner(actor);
      return selectMembers.all(actor.partnerId).map(({ username, disabled }) => ({
        username,
        disabled: Boolean(disabled),
        assignments: selectMemberAssignments.all(actor.partnerId, username).map(({ shopId, canRefund }) => ({
          shopId, canRefund: Boolean(canRefund),
        })),
      }));
    },
    createMember(actor, { username, password }) {
      requireOwner(actor);
      if (typeof username !== 'string' || !identifier.test(username) ||
          typeof password !== 'string' || password.length < 12 || password.length > 128) {
        throw new OperationError(400, 'Podaj login (3–50 małych liter, cyfr lub myślników) i hasło (12–128 znaków).');
      }
      return runTransaction(() => {
        if (accountExists(actor.partnerId, username)) {
          throw new OperationError(409, 'Ten login jest zajęty.');
        }
        const { salt, passwordHash } = hashPassword(password);
        insertMember.run(actor.partnerId, username, salt, passwordHash, 0);
        recordActorAudit(actor, {
          action: 'staff_member.created',
          targetType: 'staff_member',
          targetId: username,
          partnerId: actor.partnerId,
          details: { username },
        });
        return { username, disabled: false, assignments: [] };
      });
    },
    resetMemberPassword(actor, username, { password }) {
      requireOwner(actor);
      const { sessionsRevoked } = resetAccountPassword(
        selectMember, updateMemberPassword, missing, actor.partnerId, username, password,
        { actor, action: 'staff_member.password_reset', targetType: 'staff_member' },
      );
      return { username, sessionsRevoked };
    },
    setMemberDisabled(actor, username, { disabled }) {
      requireOwner(actor);
      const result = setAccountDisabled(
        selectMember, updateMemberDisabled, missing, actor.partnerId, username, disabled,
        { actor, disableAction: 'staff_member.disabled', enableAction: 'staff_member.enabled', targetType: 'staff_member' },
      );
      return { username, disabled: result.disabled, sessionsRevoked: result.sessionsRevoked };
    },
    upsertPartner({ partnerId, legalName, address, nip }) {
      if (typeof partnerId !== 'string' || !identifier.test(partnerId)) {
        throw new OperationError(400, 'Podaj prawidłowy identyfikator wypożyczalni (3–50 małych liter, cyfr lub myślników).');
      }
      const patch = Object.fromEntries(
        Object.entries({ legalName, address, nip }).filter(([, value]) => value !== undefined),
      );
      return runTransaction(() => {
        const existing = selectPartner.get(partnerId);
        if (!existing && ['legalName', 'address', 'nip'].some((key) => !Object.hasOwn(patch, key))) {
          throw new OperationError(400, 'Podaj nazwę prawną, adres i 10-cyfrowy NIP sprzedawcy.');
        }
        const current = existing ? JSON.parse(existing.seller) : { legalName: '', address: '', nip: '' };
        const seller = validateSellerUpdate(current, patch);
        upsertPartnerRow.run(partnerId, JSON.stringify(seller));
        audit.record({
          actorRole: 'operator',
          action: 'partner.upserted',
          targetType: 'partner',
          targetId: partnerId,
          partnerId,
          details: { created: !existing, fields: Object.keys(patch), legalName: seller.legalName, nip: seller.nip },
        });
        return { partnerId, seller };
      });
    },
    addOwner({ partnerId, username, password }) {
      if (typeof partnerId !== 'string' || !identifier.test(partnerId)) {
        throw new OperationError(400, 'Podaj prawidłowy identyfikator wypożyczalni.');
      }
      validateUsername(username);
      validatePassword(password);
      return runTransaction(() => {
        if (!selectPartner.get(partnerId)) {
          throw new OperationError(404, 'Nie znaleziono wypożyczalni.');
        }
        if (accountExists(partnerId, username)) {
          throw new OperationError(409, 'Ten login jest zajęty.');
        }
        const { salt, passwordHash } = hashPassword(password);
        insertOwner.run(partnerId, username, salt, passwordHash, 0);
        audit.record({
          actorRole: 'operator',
          action: 'owner.created',
          targetType: 'owner',
          targetId: username,
          partnerId,
          details: { username },
        });
        return { partnerId, username, disabled: false };
      });
    },
    resetOwnerPassword({ partnerId, username, password }) {
      if (typeof partnerId !== 'string' || !identifier.test(partnerId)) {
        throw new OperationError(400, 'Podaj prawidłowy identyfikator wypożyczalni.');
      }
      validateUsername(username);
      return resetAccountPassword(
        selectOwner, updateOwnerPassword, () => new OperationError(404, 'Nie znaleziono konta właściciela.'),
        partnerId, username, password,
        { actor: { role: 'operator' }, action: 'owner.password_reset', targetType: 'owner' },
      );
    },
    setOwnerDisabled({ partnerId, username, disabled }) {
      if (typeof partnerId !== 'string' || !identifier.test(partnerId)) {
        throw new OperationError(400, 'Podaj prawidłowy identyfikator wypożyczalni.');
      }
      validateUsername(username);
      return setAccountDisabled(
        selectOwner, updateOwnerDisabled, () => new OperationError(404, 'Nie znaleziono konta właściciela.'),
        partnerId, username, disabled,
        { actor: { role: 'operator' }, disableAction: 'owner.disabled', enableAction: 'owner.enabled', targetType: 'owner' },
      );
    },
    listPartners({ partnerId } = {}) {
      const rows = partnerId !== undefined
        ? selectPartners.all().filter(({ id }) => id === partnerId)
        : selectPartners.all();
      return rows.map(({ id, seller }) => ({
        partnerId: id,
        seller: JSON.parse(seller),
        owners: selectPartnerOwners.all(id).map(({ username, disabled }) => ({
          username,
          disabled: Boolean(disabled),
        })),
      }));
    },
    assignment(actor, username, { shopId, canRefund, assigned = true }) {
      requireOwner(actor);
      if (typeof shopId !== 'string') throw missing();
      if (typeof canRefund !== 'boolean' || typeof assigned !== 'boolean') throw badSettings();
      return runTransaction(() => {
        const member = selectMember.get(actor.partnerId, username);
        if (!member) throw missing();
        accessible(actor, shopId);
        const previous = selectAssignment.get(actor.partnerId, username, shopId);
        if (assigned) upsertAssignment.run(actor.partnerId, username, shopId, Number(canRefund));
        else deleteAssignment.run(actor.partnerId, username, shopId);
        recordActorAudit(actor, {
          action: 'staff_member.assignment_updated',
          targetType: 'staff_member',
          targetId: username,
          partnerId: actor.partnerId,
          shopId,
          details: {
            username,
            shopId,
            assigned,
            canRefund: assigned && canRefund,
            previousAssigned: Boolean(previous),
            ...(previous && { previousCanRefund: Boolean(previous.can_refund) }),
          },
        });
        return { shopId, canRefund: assigned && canRefund, assigned };
      });
    },
  };
}
