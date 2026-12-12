import { db } from '../db/client';
import { propertyLabel } from './labels';
import type { Invoice, Lease, Property } from '../db/types';
import type { SlipData } from '../slip/types';
import { slipDay } from '../slip/ref';

export type ReconStatus =
  | 'paid'
  | 'partial'
  | 'overpaid'
  | 'duplicate'
  | 'no_open_invoice';

export interface ReconResult {
  status: ReconStatus;
  amount: number;
  late: boolean;
  suspect: boolean;
  unit: string;
  period?: string; // invoice period_month
  remaining?: number; // still owed after this payment (partial)
  overpaidBy?: number; // amount over the invoice (fixed overpay)
  utilitiesExcess?: number; // logged separately (rent_plus_utilities)
  duplicateRef?: string;
}

/** Loose name match — strips spaces/case so honorific-free comparisons still pass. */
function nameMatches(expected: string | null | undefined, actual: string | null | undefined): boolean {
  if (!expected || !actual) return true; // nothing to compare against → not suspect
  const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  const e = norm(expected);
  const a = norm(actual);
  return e.length > 0 && a.length > 0 && (a.includes(e) || e.includes(a));
}

function unitLabel(lease: Lease, property: Property): string {
  return propertyLabel(property) || lease.tenant_name;
}

async function findOldestOpenInvoice(leaseId: string): Promise<Invoice | null> {
  const { data, error } = await db
    .from('invoices')
    .select()
    .eq('lease_id', leaseId)
    .in('status', ['open', 'partial', 'overdue'])
    .order('period_month', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`findOldestOpenInvoice: ${error.message}`);
  return (data as Invoice | null) ?? null;
}

function invoiceStatusFor(paid: number, due: number): Invoice['status'] {
  if (paid >= due) return 'paid';
  if (paid > 0) return 'partial';
  return 'open';
}

async function findSlipTxnByRef(
  landlordId: string,
  ref: string,
): Promise<{ id: string; txn_datetime: string | null } | null> {
  const { data, error } = await db
    .from('transactions')
    .select('id, txn_datetime')
    .eq('landlord_id', landlordId)
    .eq('bank_txn_ref', ref)
    .maybeSingle();
  if (error) throw new Error(`reconcile/dedupe: ${error.message}`);
  return (data as { id: string; txn_datetime: string | null } | null) ?? null;
}

/**
 * Pick the bank_txn_ref to store for this slip and say whether it was already
 * recorded. key=null → nothing to dedupe on (stored without a ref).
 *   - Ref-less slip: dedupe on lease + Bangkok day + amount instead.
 *   - Ref already stored, but on a different day: not the same slip — the ref
 *     was misread (e.g. an account number that repeats every month). Don't
 *     reject a real payment; store it under ref|day so a resend still dedupes.
 */
async function resolveDedupeKey(
  landlordId: string,
  leaseId: string,
  slip: SlipData,
  amount: number,
): Promise<{ key: string | null; duplicate: boolean }> {
  const day = slipDay(slip.transDatetime);

  if (!slip.transRef) {
    if (!day) return { key: null, duplicate: false };
    const key = `noref:${leaseId}:${day}:${amount.toFixed(2)}`;
    return { key, duplicate: (await findSlipTxnByRef(landlordId, key)) !== null };
  }

  const hit = await findSlipTxnByRef(landlordId, slip.transRef);
  if (!hit) return { key: slip.transRef, duplicate: false };
  const hitDay = slipDay(hit.txn_datetime);
  if (!day || !hitDay || day === hitDay) return { key: slip.transRef, duplicate: true };

  console.warn(
    `[slip] ref ${slip.transRef} already on txn ${hit.id} dated ${hitDay}, but this slip is ${day} — treating as a new payment`,
  );
  const key = `${slip.transRef}|${day}`;
  return { key, duplicate: (await findSlipTxnByRef(landlordId, key)) !== null };
}

interface ReconcileParams {
  landlordId: string;
  lease: Lease;
  property: Property;
  slip: SlipData;
}

/**
 * Reconcile a verified slip against the lease's ledger (spec §5).
 * Writes the transaction(s) and updates the matched invoice. Assumes the slip
 * has already passed vendor verification.
 */
export async function reconcileSlip(params: ReconcileParams): Promise<ReconResult> {
  const { landlordId, lease, property, slip } = params;
  const unit = unitLabel(lease, property);
  const amount = Number(slip.amount);
  const suspect = !nameMatches(lease.expected_payer_name, slip.senderName);

  // 1. Duplicate guard on our own bank_txn_ref (spec §5.3).
  const dedupe = await resolveDedupeKey(landlordId, lease.id, slip, amount);
  if (dedupe.duplicate) {
    return { status: 'duplicate', amount, late: false, suspect, unit, duplicateRef: dedupe.key ?? undefined };
  }
  const bankTxnRef = dedupe.key;

  // 2. Match the oldest still-owed invoice (FIFO — handles late catch-up).
  const invoice = await findOldestOpenInvoice(lease.id);

  const txnDatetime = slip.transDatetime || new Date().toISOString();

  // 3. No open invoice → likely a prepayment. Record as unmatched income, flag.
  if (!invoice) {
    await insertTransaction({
      landlordId,
      propertyId: property.id,
      leaseId: lease.id,
      invoiceId: null,
      category: 'rent',
      amount,
      txnDatetime,
      bankTxnRef,
      senderName: slip.senderName,
      raw: slip.raw,
    });
    return { status: 'no_open_invoice', amount, late: false, suspect, unit };
  }

  const due = Number(invoice.amount_due);
  const alreadyPaid = Number(invoice.paid_amount);
  const remainingBefore = due - alreadyPaid;
  const late = isLate(txnDatetime, invoice.due_date);

  // 4. rent_plus_utilities: split rent portion (to invoice) from utilities excess.
  if (lease.billing_type === 'rent_plus_utilities') {
    const rentPortion = Math.min(amount, Math.max(remainingBefore, 0));
    const excess = Number((amount - rentPortion).toFixed(2));
    const newPaid = alreadyPaid + rentPortion;

    await insertTransaction({
      landlordId, propertyId: property.id, leaseId: lease.id, invoiceId: invoice.id,
      category: 'rent', amount: rentPortion > 0 ? rentPortion : amount, txnDatetime,
      bankTxnRef, senderName: slip.senderName, raw: slip.raw,
    });
    if (excess > 0) {
      await insertTransaction({
        landlordId, propertyId: property.id, leaseId: lease.id, invoiceId: null,
        category: 'utilities', amount: excess, txnDatetime,
        bankTxnRef: null, senderName: slip.senderName, raw: slip.raw,
      });
    }
    await updateInvoice(invoice.id, newPaid, invoiceStatusFor(newPaid, due));
    const status: ReconStatus = newPaid >= due ? 'paid' : 'partial';
    return {
      status, amount, late, suspect, unit, period: invoice.period_month,
      remaining: status === 'partial' ? Number((due - newPaid).toFixed(2)) : undefined,
      utilitiesExcess: excess > 0 ? excess : undefined,
    };
  }

  // 5. fixed: straight accumulation.
  const newPaid = alreadyPaid + amount;
  await insertTransaction({
    landlordId, propertyId: property.id, leaseId: lease.id, invoiceId: invoice.id,
    category: 'rent', amount, txnDatetime,
    bankTxnRef, senderName: slip.senderName, raw: slip.raw,
  });
  await updateInvoice(invoice.id, newPaid, invoiceStatusFor(newPaid, due));

  if (newPaid > due) {
    return { status: 'overpaid', amount, late, suspect, unit, period: invoice.period_month, overpaidBy: Number((newPaid - due).toFixed(2)) };
  }
  if (newPaid === due) {
    return { status: 'paid', amount, late, suspect, unit, period: invoice.period_month };
  }
  return { status: 'partial', amount, late, suspect, unit, period: invoice.period_month, remaining: Number((due - newPaid).toFixed(2)) };
}

// ─────────────────────────────────────────────────────────────
// Manual rent. When a tenant pays without posting a slip, the owner logs it
// in their 1:1 chat (amount → รายรับ → ห้อง → ค่าเช่า). That row must settle
// the unit's invoice exactly like a slip would — otherwise the invoice stays
// unpaid and the reminder digest keeps nagging about rent already received.
// ─────────────────────────────────────────────────────────────

export interface ManualRentSettlement {
  unit: string;
  period: string | null; // null → no open invoice to settle (prepayment)
  remaining: number; // still owed on that invoice after this payment
  overpaidBy: number;
}

interface ManualTxnRow {
  id: string;
  direction: 'in' | 'out';
  category: string;
  amount: number;
  source: 'slip' | 'manual';
  property_id: string | null;
  lease_id: string | null;
  invoice_id: string | null;
}

/** Active lease on a property (overlapping leases are rejected, so at most one). */
async function findActiveLeaseForProperty(propertyId: string): Promise<(Lease & { property: Property }) | null> {
  const { data, error } = await db
    .from('leases')
    .select('*, property:properties(*)')
    .eq('property_id', propertyId)
    .eq('status', 'active')
    .order('start_date', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`findActiveLeaseForProperty: ${error.message}`);
  return (data as (Lease & { property: Property }) | null) ?? null;
}

/** Take a previously settled manual payment back off its invoice. */
async function unsettleInvoice(invoiceId: string, amount: number): Promise<void> {
  const { data, error } = await db.from('invoices').select().eq('id', invoiceId).maybeSingle();
  if (error) throw new Error(`unsettleInvoice: ${error.message}`);
  const inv = data as Invoice | null;
  if (!inv) return; // invoice deleted in the meantime — nothing to undo
  const paid = Math.max(Number(inv.paid_amount) - amount, 0);
  let status = invoiceStatusFor(paid, Number(inv.amount_due));
  // Keep the cron's overdue marker rather than resetting it to 'open'.
  if (status === 'open' && inv.status === 'overdue') status = 'overdue';
  await updateInvoice(inv.id, paid, status);
}

/**
 * Bring a manually logged transaction's invoice link in line with what it
 * currently is. Idempotent and safe to call after every edit step:
 *   - linked before → undo that settlement first (category/room may have changed);
 *   - now manual income · ค่าเช่า · on a room → settle the oldest open invoice of
 *     the room's active lease (FIFO, same as slips).
 * Returns the settlement when the row ends up as rent, null otherwise.
 */
export async function syncManualRentSettlement(
  txnId: string,
  landlordId: string,
): Promise<ManualRentSettlement | null> {
  const { data, error } = await db
    .from('transactions')
    .select('id, direction, category, amount, source, property_id, lease_id, invoice_id')
    .eq('id', txnId)
    .eq('landlord_id', landlordId)
    .maybeSingle();
  if (error) throw new Error(`syncManualRentSettlement: ${error.message}`);
  const txn = data as ManualTxnRow | null;
  if (!txn || txn.source !== 'manual') return null; // slip rows are reconcileSlip's job
  const amount = Number(txn.amount);

  if (txn.invoice_id) await unsettleInvoice(txn.invoice_id, amount);

  const isRent = txn.direction === 'in' && txn.category === 'rent' && !!txn.property_id;
  const lease = isRent ? await findActiveLeaseForProperty(txn.property_id as string) : null;
  const invoice = lease ? await findOldestOpenInvoice(lease.id) : null;

  let settlement: ManualRentSettlement | null = null;
  if (lease && invoice) {
    const due = Number(invoice.amount_due);
    const newPaid = Number(invoice.paid_amount) + amount;
    await updateInvoice(invoice.id, newPaid, invoiceStatusFor(newPaid, due));
    settlement = {
      unit: unitLabel(lease, lease.property),
      period: invoice.period_month,
      remaining: Number(Math.max(due - newPaid, 0).toFixed(2)),
      overpaidBy: Number(Math.max(newPaid - due, 0).toFixed(2)),
    };
  } else if (lease) {
    settlement = { unit: unitLabel(lease, lease.property), period: null, remaining: 0, overpaidBy: 0 };
  }

  const leaseId = lease?.id ?? null;
  const invoiceId = invoice?.id ?? null;
  if (leaseId !== txn.lease_id || invoiceId !== txn.invoice_id) {
    const { error: upErr } = await db
      .from('transactions')
      .update({ lease_id: leaseId, invoice_id: invoiceId })
      .eq('id', txn.id);
    if (upErr) throw new Error(`syncManualRentSettlement/link: ${upErr.message}`);
  }
  if (settlement) {
    console.log(
      `[rent] manual ${amount} txn=${txn.id} → ${settlement.unit} ${settlement.period ?? '(no open invoice)'} remaining=${settlement.remaining}`,
    );
  }
  return settlement;
}

function isLate(txnIso: string, dueDate: string): boolean {
  const slipDate = txnIso.slice(0, 10); // YYYY-MM-DD (Thai local from vendor)
  return /^\d{4}-\d{2}-\d{2}$/.test(slipDate) && slipDate > dueDate;
}

interface InsertTxnArgs {
  landlordId: string;
  propertyId: string;
  leaseId: string;
  invoiceId: string | null;
  category: string;
  amount: number;
  txnDatetime: string;
  bankTxnRef: string | null;
  senderName: string | null;
  raw: unknown;
}

async function insertTransaction(a: InsertTxnArgs): Promise<void> {
  const { error } = await db.from('transactions').insert({
    landlord_id: a.landlordId,
    property_id: a.propertyId,
    lease_id: a.leaseId,
    invoice_id: a.invoiceId,
    direction: 'in',
    category: a.category,
    amount: a.amount,
    txn_datetime: a.txnDatetime,
    source: 'slip',
    bank_txn_ref: a.bankTxnRef,
    sender_name: a.senderName,
    verify_status: 'verified',
    raw_slip_json: a.raw,
  });
  if (error) throw new Error(`insertTransaction: ${error.message}`);
}

async function updateInvoice(id: string, paidAmount: number, status: Invoice['status']): Promise<void> {
  const { error } = await db
    .from('invoices')
    .update({ paid_amount: Number(paidAmount.toFixed(2)), status })
    .eq('id', id);
  if (error) throw new Error(`updateInvoice: ${error.message}`);
}
