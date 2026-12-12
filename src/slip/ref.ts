// Helpers for the slip's transaction reference — our dedupe key.

/**
 * True when a "ref" is really a bank account / PromptPay-style number: only
 * digits (or masking x / *) split by dashes, e.g. 054-1-57371-2 or
 * xxx-x-x5737-x. Real transaction refs are long unbroken codes
 * (016275141445BPM13822, 261118213018270475), so they never match.
 */
export function looksLikeAccountNumber(ref: string): boolean {
  if (!/^[\dxX*•-]+$/.test(ref)) return false;
  if (/[xX*•]/.test(ref)) return true; // masked → definitely an account number
  if (!ref.includes('-')) return false;
  const digits = ref.replace(/-/g, '');
  return digits.length <= 15;
}

/**
 * Bangkok calendar day (YYYY-MM-DD) of a datetime, or null if unparseable.
 * Supabase hands timestamps back in UTC, so a slip at 01 Oct 00:00 +07:00 is
 * stored as 30 Sep 17:00Z — always compare days in Thai time.
 */
export function slipDay(iso: string | null | undefined): string | null {
  const t = Date.parse(iso ?? '');
  if (Number.isNaN(t)) return null;
  return new Date(t + 7 * 3600_000).toISOString().slice(0, 10);
}
