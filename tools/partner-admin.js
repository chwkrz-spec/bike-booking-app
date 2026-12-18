import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { openAuditLog } from '../src/audit-log.js';
import { openShopManagement } from '../src/shop-management.js';

const USAGE = `Usage:
  npm run partner:admin -- upsert-partner [--database <path>] --partner <id> [--legal-name <name>] [--address <address>] [--nip <10-digits>]
  npm run partner:admin -- add-owner [--database <path>] --partner <id> --username <username> [--password-stdin]
  npm run partner:admin -- reset-owner-password [--database <path>] --partner <id> --username <username> [--password-stdin]
  npm run partner:admin -- disable-owner [--database <path>] --partner <id> --username <username>
  npm run partner:admin -- enable-owner [--database <path>] --partner <id> --username <username>
  npm run partner:admin -- list [--database <path>] [--partner <id>]`;

async function readPassword({ passwordStdin }) {
  if (passwordStdin || !process.stdin.isTTY) {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk.toString('utf8');
    return raw.replace(/\r?\n$/, '');
  }
  return await new Promise((resolve, reject) => {
    process.stderr.write('Password (12-128 chars): ');
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (buffer) => {
      const text = buffer.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          reject(new Error('Aborted.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };
    stdin.on('data', onData);
  });
}

function openAdminManagement(databasePath) {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
  `);
  return { db, management: openShopManagement(db, { auditLog: openAuditLog(db) }) };
}

async function run(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      database: { type: 'string' },
      partner: { type: 'string' },
      'legal-name': { type: 'string' },
      address: { type: 'string' },
      nip: { type: 'string' },
      username: { type: 'string' },
      'password-stdin': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(USAGE);
    return;
  }

  const [command] = positionals;
  if (positionals.length > 1) {
    throw new Error(`Unexpected extra arguments: ${positionals.slice(1).join(' ')}`);
  }

  const databasePath = values.database ?? process.env.BOOKING_DATABASE ?? 'booking.sqlite';
  const { db, management } = openAdminManagement(databasePath);
  try {
    if (command === 'upsert-partner') {
      const result = management.upsertPartner({
        partnerId: values.partner,
        legalName: values['legal-name'],
        address: values.address,
        nip: values.nip,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === 'add-owner') {
      const password = await readPassword({ passwordStdin: values['password-stdin'] });
      const result = management.addOwner({
        partnerId: values.partner,
        username: values.username,
        password,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === 'reset-owner-password') {
      const password = await readPassword({ passwordStdin: values['password-stdin'] });
      const result = management.resetOwnerPassword({
        partnerId: values.partner,
        username: values.username,
        password,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === 'disable-owner' || command === 'enable-owner') {
      const result = management.setOwnerDisabled({
        partnerId: values.partner,
        username: values.username,
        disabled: command === 'disable-owner',
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === 'list') {
      console.log(JSON.stringify(management.listPartners({ partnerId: values.partner }), null, 2));
      return;
    }
    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  } finally {
    db.close();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
