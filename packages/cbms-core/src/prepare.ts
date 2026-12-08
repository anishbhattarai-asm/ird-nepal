import { defaultCalendar, fiscalYearOf, formatCivil, nepalCivilDate, type BsCalendar } from './bsdate.js';
import { computeInvoice, type Computation, type ComputedLine } from './buckets.js';
import { ReturnExceedsOriginalError, ValidationError, type ValidationIssue } from './errors.js';
import { buildBillPayload, buildReturnPayload, type BillPayload, type PayloadOptions, type ReturnPayload } from './mapper.js';
import { formatRupees, microToQty, qtyToMicro, type Paisa } from './money.js';
import { DEFAULT_RATES, rateFor, type RateTable } from './rates.js';
import type { ReturnedSoFar } from './storage.js';
import type { CreditNoteInput, InvoiceInput, TaxKind } from './types.js';
import {
  checkIssueDate,
  checkSellerPan,
  checkTotals,
  parseInvoiceInput,
  type IssueDate,
  type ValidationPolicy,
} from './validate.js';

export interface PrepareContext {
  sellerPan: string;
  now: Date;
  calendar?: BsCalendar;
  rates?: RateTable;
  policy?: ValidationPolicy;
  payload?: PayloadOptions;
}

export interface PreparedInvoice {
  input: InvoiceInput;
  issueDate: IssueDate;
  fiscalYear: string;
  computation: Computation;
  payload: BillPayload;
}

/** Validates an invoice and computes everything that gets frozen. Pure: no I/O. */
export function prepareInvoice(raw: unknown, ctx: PrepareContext): PreparedInvoice {
  const policy = ctx.policy ?? {};
  const input = parseInvoiceInput(raw, policy);
  checkSellerPan(ctx.sellerPan);
  const issueDate = checkIssueDate(input.issuedAt, ctx.now, ctx.calendar ?? defaultCalendar, policy.clockSkewMs);
  const rate = rateFor(ctx.rates ?? DEFAULT_RATES, formatCivil(issueDate.ad));
  const computation = computeInvoice(input.lines, input.discount ?? 0, rate);
  checkTotals(computation, input.buyer.pan, policy);
  const fiscalYear = fiscalYearOf(issueDate.bs);
  const payload = buildBillPayload(
    {
      sellerPan: ctx.sellerPan,
      buyer: input.buyer,
      fiscalYear,
      invoiceNumber: input.invoiceNumber,
      bsDate: issueDate.bs,
      computation,
    },
    ctx.payload,
  );
  return { input, issueDate, fiscalYear, computation, payload };
}

/** What a credit note needs to know about its original bill. */
export interface OriginalBill {
  number: string;
  issuedAt: Date;
  /** buyer_pan and buyer_name as sent on the bill. */
  buyerPan: string;
  buyerName: string;
  lines: readonly ComputedLine[];
  grandTotal: Paisa;
  returned?: ReturnedSoFar;
}

export interface PreparedCreditNote {
  input: CreditNoteInput & { issuedAt: Date };
  issueDate: IssueDate;
  fiscalYear: string;
  computation: Computation;
  payload: ReturnPayload;
  /** The original's returned totals after this note. Store it on the original. */
  returnedAfter: ReturnedSoFar;
}

/** Key that matches a returned line to the original's lines. */
export function lineKey(line: { name: string; tax: TaxKind }): string {
  return `${line.tax}|${line.name.trim()}`;
}

/**
 * Checks a return against what is left on the original: per line (by name and tax kind) the
 * quantity, and overall the amount. Returns the original's returned totals including this note.
 */
export function checkReturnLimits(original: OriginalBill, computation: Computation): ReturnedSoFar {
  const sold = new Map<string, number>();
  for (const line of original.lines) sold.set(lineKey(line), (sold.get(lineKey(line)) ?? 0) + qtyToMicro(line.qty));
  const returned = new Map<string, number>();
  for (const r of original.returned?.lines ?? []) returned.set(r.key, r.qtyMicro);

  const issues: ValidationIssue[] = [];
  const thisNote = new Map<string, number>();
  computation.lines.forEach((line, i) => {
    const key = lineKey(line);
    if (!sold.has(key)) {
      issues.push({ path: `lines.${i}`, message: `"${line.name}" (${line.tax}) is not on invoice ${original.number}` });
      return;
    }
    thisNote.set(key, (thisNote.get(key) ?? 0) + qtyToMicro(line.qty));
  });
  if (issues.length > 0) throw new ValidationError('Returned item not on the original invoice', issues);

  for (const [key, qty] of thisNote) {
    const left = sold.get(key)! - (returned.get(key) ?? 0);
    if (qty > left) {
      issues.push({
        path: 'lines',
        message: `${key.split('|').slice(1).join('|')}: returning ${microToQty(qty)}, only ${microToQty(left)} left`,
      });
    }
  }
  const totalLeft = original.grandTotal - (original.returned?.total ?? 0);
  if (computation.grandTotal > totalLeft) {
    issues.push({
      path: 'lines',
      message: `Credit note total ${formatRupees(computation.grandTotal)} is more than the ${formatRupees(totalLeft)} left on the invoice`,
    });
  }
  if (issues.length > 0) throw new ReturnExceedsOriginalError('Return is more than what is left on the invoice', issues);

  for (const [key, qty] of thisNote) returned.set(key, (returned.get(key) ?? 0) + qty);
  return {
    total: (original.returned?.total ?? 0) + computation.grandTotal,
    lines: [...returned].map(([key, qtyMicro]) => ({ key, qtyMicro })),
  };
}

/**
 * Validates a credit note against its original and computes everything that gets frozen.
 * Uses the tax rates in force on the original bill's date, so the credit matches what was charged.
 * `input` must already be parsed with parseCreditNoteInput.
 */
export function prepareCreditNote(input: CreditNoteInput, original: OriginalBill, ctx: PrepareContext): PreparedCreditNote {
  const policy = ctx.policy ?? {};
  checkSellerPan(ctx.sellerPan);
  const calendar = ctx.calendar ?? defaultCalendar;
  const issuedAt = input.issuedAt ?? ctx.now;
  if (issuedAt.getTime() < original.issuedAt.getTime()) {
    throw new ValidationError('Credit note is dated before its invoice', [
      { path: 'issuedAt', message: `Invoice ${original.number} was issued later` },
    ]);
  }
  const issueDate = checkIssueDate(issuedAt, ctx.now, calendar, policy.clockSkewMs);
  const rate = rateFor(ctx.rates ?? DEFAULT_RATES, formatCivil(nepalCivilDate(original.issuedAt)));
  const computation = computeInvoice(input.lines, input.discount ?? 0, rate);
  checkTotals(computation, original.buyerPan || undefined, { ...policy, buyerPanRequiredFrom: undefined });
  const returnedAfter = checkReturnLimits(original, computation);
  const fiscalYear = fiscalYearOf(issueDate.bs);
  const payload = buildReturnPayload(
    {
      sellerPan: ctx.sellerPan,
      buyerPan: original.buyerPan,
      buyerName: original.buyerName,
      fiscalYear,
      refInvoiceNumber: original.number,
      creditNoteNumber: input.creditNoteNumber,
      bsDate: issueDate.bs,
      reason: input.reason,
      computation,
    },
    ctx.payload,
  );
  return { input: { ...input, issuedAt }, issueDate, fiscalYear, computation, payload, returnedAfter };
}

/** Removes a credit note's amounts from the original's returned totals (used to undo a reservation). */
export function subtractReturned(current: ReturnedSoFar, note: Computation): ReturnedSoFar {
  const left = new Map(current.lines.map((l) => [l.key, l.qtyMicro]));
  for (const line of note.lines) {
    const key = lineKey(line);
    left.set(key, Math.max(0, (left.get(key) ?? 0) - qtyToMicro(line.qty)));
  }
  return {
    total: Math.max(0, current.total - note.grandTotal),
    lines: [...left].filter(([, q]) => q > 0).map(([key, qtyMicro]) => ({ key, qtyMicro })),
  };
}
