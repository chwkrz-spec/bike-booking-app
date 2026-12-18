import { OperationError } from './operation-error.js';

const defaultLimit = 50;
const maxLimit = 200;

function parsePositiveInt(value, name, max) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new OperationError(400, `Nieprawidłowy parametr ${name}.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || (max !== undefined && parsed > max)) {
    throw new OperationError(400, `Nieprawidłowy parametr ${name}.`);
  }
  return parsed;
}

function formatEntry(row) {
  return {
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    actorRole: row.actor_role,
    actorPartnerId: row.actor_partner_id,
    actorUsername: row.actor_username,
    ip: row.ip,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    partnerId: row.partner_id,
    shopId: row.shop_id,
    details: JSON.parse(row.details),
  };
}

/**
 * Bound user-supplied identifiers before writing unauthenticated failure events to the audit log.
 */
export function safeAuditIdentifier(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 50 ? trimmed : null;
}

/**
 * Open the append-only SQLite audit log table and provide atomic insert and cursor-paginated query helpers.
 */
export function openAuditLog(db, { now = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      actor_role TEXT NOT NULL,
      actor_partner_id TEXT,
      actor_username TEXT,
      ip TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      partner_id TEXT,
      shop_id TEXT,
      details TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS audit_log_partner_id ON audit_log(partner_id, id DESC);
    CREATE INDEX IF NOT EXISTS audit_log_action_id ON audit_log(action, id DESC);
  `);

  const insertEntry = db.prepare(`
    INSERT INTO audit_log (
      created_at, actor_role, actor_partner_id, actor_username, ip,
      action, target_type, target_id, partner_id, shop_id, details
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  return {
    record({
      createdAt = now(),
      actorRole,
      actorPartnerId = null,
      actorUsername = null,
      ip = null,
      action,
      targetType = null,
      targetId = null,
      partnerId = null,
      shopId = null,
      details = {},
    }) {
      insertEntry.run(
        createdAt,
        actorRole,
        actorPartnerId,
        actorUsername,
        ip,
        action,
        targetType,
        targetId,
        partnerId,
        shopId,
        JSON.stringify(details),
      );
    },
    query({ partnerId, action, beforeId, limit } = {}) {
      const parsedBeforeId = parsePositiveInt(beforeId, 'beforeId');
      const parsedLimit = parsePositiveInt(limit, 'limit', maxLimit) ?? defaultLimit;
      const conditions = [];
      const params = [];
      if (partnerId) {
        conditions.push('partner_id = ?');
        params.push(partnerId);
      }
      if (action) {
        conditions.push('action = ?');
        params.push(action);
      }
      if (parsedBeforeId !== undefined) {
        conditions.push('id < ?');
        params.push(parsedBeforeId);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ?`).all(...params, parsedLimit + 1);
      const hasMore = rows.length > parsedLimit;
      const entries = rows.slice(0, parsedLimit).map(formatEntry);
      return {
        entries,
        nextBeforeId: hasMore ? entries.at(-1).id : null,
      };
    },
  };
}
