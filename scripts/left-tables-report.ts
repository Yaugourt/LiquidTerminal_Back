/**
 * Read-only report on the tables the Prisma schemas no longer list but the
 * databases still hold (docs/DATABASE_ARCHITECTURE.md, "Tables left in the
 * databases"). For each one: its rows, and for a Core copy, the rows whose key
 * the live table does not have. Prints counts only, never a row.
 *
 * Usage: npm run db:left-tables
 * Exit code: 0 nothing to settle, 1 rows to settle, 2 a table could not be read.
 */
import 'dotenv/config';
import { Client } from 'pg';

type Copy = { table: string; key: string; live: 'CONTENT_DATABASE_URL' | 'TELEGRAM_DATABASE_URL' };

const content = (table: string): Copy => ({ table, key: 'id', live: 'CONTENT_DATABASE_URL' });
const telegram = (table: string): Copy => ({ table, key: 'id', live: 'TELEGRAM_DATABASE_URL' });

const CORE_COPIES: Copy[] = [
  ...['Category', 'Project', 'ProjectCategory', 'EducationalCategory', 'EducationalResource',
    'EducationalResourceCategory', 'link_previews', 'public_goods', 'resource_reports', 'hyperliquid_doc_pages'].map(content),
  ...['telegram_users', 'telegram_subscriptions', 'telegram_sent_alerts', 'telegram_wallet_subscriptions',
    'telegram_wallet_sent_alerts', 'telegram_hip4_sent_alerts'].map(telegram),
];

const TELEGRAM_UNUSED = [
  'telegram_hip4_sent_alerts', 'telegram_whale_trade_subscriptions', 'telegram_whale_trade_sent_alerts',
  'telegram_spot_fill_subscriptions', 'telegram_spot_fill_sent_alerts', 'telegram_market_trade_subscriptions',
  'telegram_market_trade_sent_alerts', 'telegram_price_alerts',
];

/** Sent alerts are purged after a day in the live table: an old copy always differs, and means nothing. */
const PURGED = new Set(['telegram_sent_alerts', 'telegram_wallet_sent_alerts']);

async function connect(name: string): Promise<Client> {
  const connectionString = process.env[name];
  if (!connectionString) throw new Error(`${name} is not set`);
  const client = new Client({ connectionString });
  await client.connect();
  await client.query('SET default_transaction_read_only = on');
  return client;
}

async function keys(client: Client, table: string, key: string): Promise<Set<string> | null> {
  const { rows: found } = await client.query('SELECT to_regclass($1) AS t', [`"${table}"`]);
  if (!found[0].t) return null;
  const { rows } = await client.query(`SELECT "${key}"::text AS k FROM "${table}"`);
  return new Set(rows.map((row: { k: string }) => row.k));
}

async function main(): Promise<number> {
  const core = await connect('DATABASE_URL');
  const live = {
    CONTENT_DATABASE_URL: await connect('CONTENT_DATABASE_URL'),
    TELEGRAM_DATABASE_URL: await connect('TELEGRAM_DATABASE_URL'),
  };
  let toSettle = 0;
  let unread = 0;
  try {
    for (const { table, key, live: url } of CORE_COPIES) {
      const old = await keys(core, table, key);
      if (!old) {
        console.log(`core      ${table}: already gone`);
        continue;
      }
      const current = await keys(live[url], table, key);
      if (!current) {
        console.log(`core      ${table}: ${old.size} rows, LIVE TABLE NOT FOUND in ${url}`);
        unread++;
        continue;
      }
      const missing = [...old].filter((k) => !current.has(k)).length;
      const note = PURGED.has(table) ? ' (purged after a day there: expected)' : '';
      if (!note) toSettle += missing;
      console.log(`core      ${table}: ${old.size} rows, live ${current.size}, only in the old copy ${missing}${note}`);
    }
    for (const table of TELEGRAM_UNUSED) {
      const rows = await keys(live.TELEGRAM_DATABASE_URL, table, 'id');
      if (rows) toSettle += rows.size;
      console.log(`telegram  ${table}: ${rows ? `${rows.size} rows` : 'already gone'}`);
    }
  } finally {
    await Promise.all([core.end(), live.CONTENT_DATABASE_URL.end(), live.TELEGRAM_DATABASE_URL.end()]);
  }
  console.log(`\nRows to settle before a drop: ${toSettle}. Same key does not mean same content: a row edited since the split differs.`);
  if (unread > 0) return 2;
  return toSettle > 0 ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  });
