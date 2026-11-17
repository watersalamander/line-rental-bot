// One-off catch-up: manual ค่าเช่า logged in the owner's chat BEFORE the bot
// learned to settle invoices from it (see syncManualRentSettlement). Those rows
// sit as income with no invoice link, so the unit's invoice still looks unpaid
// and the reminder digest keeps nagging. This links each one to its unit's
// oldest open invoice — exactly what the chat flow now does for new entries.
//
// Only rows dated on/after --since are touched (default: 1st of last month),
// because the family history import also wrote unlinked manual rent rows that
// must NOT be applied to current invoices.
//
// DRY-RUN BY DEFAULT — lists the rows and writes nothing:
//   npx tsx scripts/settle-manual-rent.ts                       (dry run)
//   npx tsx scripts/settle-manual-rent.ts --since 2026-11-01    (dry run, custom cutoff)
//   npx tsx scripts/settle-manual-rent.ts --commit              (write)
//
// Safe to re-run: settled rows get an invoice_id and are skipped next time.

import { db } from '../src/db/client';
import { propertyLabel } from '../src/services/labels';
import { syncManualRentSettlement } from '../src/services/reconcile';
import { bangkokToday } from '../src/services/views';
import type { Invoice, Lease, Property } from '../src/db/types';

const COMMIT = process.argv.includes('--commit');
const sinceIdx = process.argv.indexOf('--since');
const SINCE = sinceIdx > 0 ? process.argv[sinceIdx + 1] : defaultSince();

function defaultSince(): string {
  const [y, m] = bangkokToday().split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 10);
}

const baht = (n: number) => `฿${Number(n).toLocaleString('en-US')}`;

interface Row {
  id: string;
  landlord_id: string;
  amount: number;
  txn_datetime: string;
  property: Property | null;
}

async function main(): Promise<void> {
  if (!SINCE || !/^\d{4}-\d{2}-\d{2}$/.test(SINCE)) throw new Error('--since must be YYYY-MM-DD');
  console.log(`${COMMIT ? 'COMMIT' : 'DRY RUN'} — unlinked manual rent dated on/after ${SINCE}\n`);

  const { data, error } = await db
    .from('transactions')
    .select('id, landlord_id, amount, txn_datetime, property:properties(*)')
    .eq('source', 'manual')
    .eq('direction', 'in')
    .eq('category', 'rent')
    .is('invoice_id', null)
    .not('property_id', 'is', null)
    .gte('txn_datetime', `${SINCE}T00:00:00+07:00`)
    .order('txn_datetime', { ascending: true });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as Row[];
  if (rows.length === 0) return console.log('Nothing to settle.');

  for (const r of rows) {
    const unit = (r.property && propertyLabel(r.property)) || '(ห้อง?)';
    const head = `${r.txn_datetime.slice(0, 10)}  ${unit}  ${baht(Number(r.amount))}  txn=${r.id}`;

    if (COMMIT) {
      const s = await syncManualRentSettlement(r.id, r.landlord_id);
      if (!s) console.log(`- ${head}\n      no active lease → left as plain income`);
      else if (!s.period) console.log(`- ${head}\n      no open invoice → linked to lease only`);
      else console.log(`+ ${head}\n      settled ${s.period}, remaining ${baht(s.remaining)}${s.overpaidBy ? `, overpaid ${baht(s.overpaidBy)}` : ''}`);
      continue;
    }

    // Dry run: show what the oldest open invoice is (doesn't simulate several
    // rows hitting the same lease — the commit run applies them in date order).
    const { data: lease } = await db
      .from('leases').select().eq('property_id', r.property!.id).eq('status', 'active').maybeSingle();
    if (!lease) { console.log(`- ${head}\n      no active lease → would be skipped`); continue; }
    const { data: inv } = await db
      .from('invoices').select().eq('lease_id', (lease as Lease).id)
      .in('status', ['open', 'partial', 'overdue']).order('period_month').limit(1).maybeSingle();
    const i = inv as Invoice | null;
    console.log(
      i
        ? `~ ${head}\n      would settle ${i.period_month}: paid ${baht(Number(i.paid_amount))} → ${baht(Number(i.paid_amount) + Number(r.amount))} of ${baht(Number(i.amount_due))}`
        : `~ ${head}\n      no open invoice → would link to lease only`,
    );
  }
  if (!COMMIT) console.log('\nRe-run with --commit to write.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
