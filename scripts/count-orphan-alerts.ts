/**
 * Count the Telegram alerts and links left behind by accounts deleted before the fixes of 2026-12-29, and the alert
 * rules on a HIP-3 market, silent until now, that start to fire once the market alerts read those markets.
 *
 * READ ONLY. It deletes nothing and has no option to do so: each database is read inside a transaction that
 * PostgreSQL itself holds to `READ ONLY`. It prints counts only; `--ids` adds the ids of the rows left behind (50 a list
 * at most). Never a name, an address or a Telegram id.
 *
 *   npx tsx scripts/count-orphan-alerts.ts [--ids]
 *
 * Exit code 1 when the figures should not be trusted (a wrong database URL is the likely cause).
 */
import 'dotenv/config';
import { prisma } from '../src/core/prisma.service';
import { prismaTelegram } from '../src/core/prisma.telegram.service';
import { countHip3Rules, findAlertOrphans, HIP3_SILENT_TYPES, LIST_ALERT_PREFIX } from '../src/utils/alert-orphans';

const SHOW_IDS = process.argv.includes('--ids');
const TIMEOUT = { timeout: 60_000 };

async function main(): Promise<number> {
  console.log('Read only, nothing is deleted.');

  // Telegram first: a row created between the two reads is then known to Core, not counted as left behind.
  const { subscriptions, links } = await prismaTelegram.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const subs = await tx.telegramFillSubscription.findMany({
      where: { name: { startsWith: LIST_ALERT_PREFIX } },
      select: { id: true, name: true, isActive: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    const linked = await tx.telegramUser.findMany({
      where: { linkedUserId: { not: null } },
      select: { id: true, linkedUserId: true },
    });
    return {
      subscriptions: subs,
      links: linked.flatMap((l) => (l.linkedUserId === null ? [] : [{ id: l.id, linkedUserId: l.linkedUserId }])),
    };
  }, TIMEOUT);

  const { known, users, rules } = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const rows = await tx.walletListAlert.findMany({ select: { fillSubscriptionId: true } });
    const accounts = await tx.user.findMany({ select: { id: true } });
    const alertRules = await tx.alertRule.findMany({
      where: { type: { in: [...HIP3_SILENT_TYPES, 'leverage'] } },
      select: { type: true, isActive: true, userId: true, params: true },
    });
    return { known: rows.map((r) => r.fillSubscriptionId), users: accounts.map((u) => u.id), rules: alertRules };
  }, TIMEOUT);

  const report = findAlertOrphans({
    subscriptions,
    knownSubscriptionIds: new Set(known),
    links,
    userIds: new Set(users),
    now: new Date(),
  });

  const ids = (list: string[]) => (SHOW_IDS && list.length ? `: ${list.slice(0, 50).join(', ')}${list.length > 50 ? `, and ${list.length - 50} more` : ''}` : '');
  console.log(`\nWallet list alerts on the Telegram side: ${report.listSubscriptions}`);
  console.log(`  left behind: ${report.orphanSubscriptions.length}, still active: ${report.orphanActive}${ids(report.orphanSubscriptions)}`);
  if (report.tooYoung) console.log(`  created in the last 10 minutes, not judged: ${report.tooYoung}`);
  console.log(`Telegram accounts linked to a site account: ${report.links}`);
  console.log(`  linked to an account that no longer exists: ${report.orphanLinks.length}${ids(report.orphanLinks)}`);
  const hip3 = countHip3Rules(rules);
  console.log('Alert rules on a named HIP-3 market:');
  console.log(`  active, silent today, will start to fire: ${hip3.willFire}, from ${hip3.willFireUsers} accounts`);
  console.log(`  paused: ${hip3.paused}`);
  console.log(`  on leverage, never fire: ${hip3.neverFire}`);
  console.log('\nNot seen by this count: a list alert renamed in the bot, it looks like one made there.');
  if (report.warning) {
    console.error(`\nDO NOT TRUST THESE FIGURES: ${report.warning}`);
    return 1;
  }
  return 0;
}

main()
  .then(async (code) => {
    await Promise.allSettled([prisma.$disconnect(), prismaTelegram.$disconnect()]);
    process.exit(code);
  })
  .catch(async (error) => {
    console.error('Count failed:', error instanceof Error ? error.message : error);
    await Promise.allSettled([prisma.$disconnect(), prismaTelegram.$disconnect()]);
    process.exit(1);
  });
