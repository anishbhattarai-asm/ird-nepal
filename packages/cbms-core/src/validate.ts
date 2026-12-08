import { z } from 'zod';
import { bsDateOf, defaultCalendar, nepalCivilDate, type BsCalendar, type BsDate, type CivilDate } from './bsdate.js';
import type { Computation } from './buckets.js';
import { InvalidPanError, ValidationError, type ValidationIssue } from './errors.js';
import { toRatio, type Paisa } from './money.js';
import { TAX_KINDS, type CreditNoteInput, type InvoiceInput } from './types.js';

/** Rules the spec leaves open. Defaults are permissive; tighten them once the IRD sandbox answers. */
export interface ValidationPolicy {
  /** How far in the future `issuedAt` may be, to allow for clock drift. Default 5 minutes. */
  clockSkewMs?: number;
  /** Accept bills whose total is zero. Default false. */
  allowZeroTotal?: boolean;
  /** Bills worth this much or more (grand total, paisa) must have a buyer PAN. Unset: never required. */
  buyerPanRequiredFrom?: Paisa;
  /** Maximum lengths, in characters. Unset: no limit. */
  maxLength?: { buyerName?: number; invoiceNumber?: number; reason?: number; lineName?: number };
}

export const DEFAULT_CLOCK_SKEW_MS = 5 * 60_000;

const PAN = /^\d{9}$/;
const PAN_MESSAGE = 'PAN must be exactly 9 digits';

const paisa = z.number().int('Must be a whole number of paisa').nonnegative('Must not be negative');
const text = z.string().trim().min(1, 'Required');

const qty = z
  .number()
  .positive('Must be more than zero')
  .refine((value) => {
    try {
      toRatio(value, 6);
      return true;
    } catch {
      return false;
    }
  }, 'At most 6 decimal places');

const line = z
  .strictObject({
    name: text,
    qty,
    unitPrice: paisa,
    discount: paisa.optional(),
    tax: z.enum(TAX_KINDS),
    exciseRate: z.number().min(0).max(10).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.tax === 'EXCISE_VAT' && value.exciseRate === undefined) {
      ctx.addIssue({ code: 'custom', path: ['exciseRate'], message: 'EXCISE_VAT lines need exciseRate' });
    }
    if (value.tax !== 'EXCISE_VAT' && value.exciseRate !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['exciseRate'], message: 'Only EXCISE_VAT lines take exciseRate' });
    }
  });

const optionalId = z.string().trim().min(1).optional();

const invoiceSchema = z.strictObject({
  invoiceNumber: text,
  issuedAt: z.date('Must be a valid Date'),
  buyer: z.strictObject({ name: text, pan: z.string().trim().regex(PAN, PAN_MESSAGE).optional() }),
  lines: z.array(line).min(1, 'At least one line'),
  discount: paisa.optional(),
  tenantId: optionalId,
  actor: optionalId,
});

const creditNoteSchema = z.strictObject({
  creditNoteNumber: text,
  refInvoiceNumber: text,
  refFiscalYear: z.string().regex(/^\d{4}\.\d{3}$/, 'Fiscal year looks like 2082.083').optional(),
  reason: text,
  issuedAt: z.date('Must be a valid Date').optional(),
  lines: z.array(line).min(1, 'At least one line'),
  discount: paisa.optional(),
  tenantId: optionalId,
  actor: optionalId,
});

function toIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message }));
}

function fail(message: string, issues: ValidationIssue[]): never {
  if (issues.some((i) => i.path.endsWith('pan') || i.path.endsWith('Pan'))) throw new InvalidPanError(message, issues);
  throw new ValidationError(message, issues);
}

function checkLength(issues: ValidationIssue[], path: string, value: string, max: number | undefined): void {
  if (max !== undefined && [...value].length > max) issues.push({ path, message: `At most ${max} characters` });
}

/** Checks the shape of an invoice and returns it with strings trimmed. Throws ValidationError. */
export function parseInvoiceInput(input: unknown, policy: ValidationPolicy = {}): InvoiceInput {
  const result = invoiceSchema.safeParse(input);
  if (!result.success) fail('Invalid invoice', toIssues(result.error));
  const value = result.data as InvoiceInput;
  const issues: ValidationIssue[] = [];
  const max = policy.maxLength ?? {};
  checkLength(issues, 'invoiceNumber', value.invoiceNumber, max.invoiceNumber);
  checkLength(issues, 'buyer.name', value.buyer.name, max.buyerName);
  value.lines.forEach((l, i) => checkLength(issues, `lines.${i}.name`, l.name, max.lineName));
  if (issues.length > 0) fail('Invalid invoice', issues);
  return value;
}

/** Checks the shape of a credit note and returns it with strings trimmed. Throws ValidationError. */
export function parseCreditNoteInput(input: unknown, policy: ValidationPolicy = {}): CreditNoteInput {
  const result = creditNoteSchema.safeParse(input);
  if (!result.success) fail('Invalid credit note', toIssues(result.error));
  const value = result.data as CreditNoteInput;
  const issues: ValidationIssue[] = [];
  const max = policy.maxLength ?? {};
  checkLength(issues, 'creditNoteNumber', value.creditNoteNumber, max.invoiceNumber);
  checkLength(issues, 'reason', value.reason, max.reason);
  value.lines.forEach((l, i) => checkLength(issues, `lines.${i}.name`, l.name, max.lineName));
  if (issues.length > 0) fail('Invalid credit note', issues);
  return value;
}

export function checkSellerPan(pan: string): void {
  if (!PAN.test(pan)) throw new InvalidPanError('Invalid seller PAN', [{ path: 'sellerPan', message: PAN_MESSAGE }]);
}

export interface IssueDate {
  /** The date in Nepal. */
  ad: CivilDate;
  bs: BsDate;
}

/** The bill's date must not be in the future and must be inside the BS table. */
export function checkIssueDate(
  issuedAt: Date,
  now: Date,
  calendar: BsCalendar = defaultCalendar,
  clockSkewMs: number = DEFAULT_CLOCK_SKEW_MS,
): IssueDate {
  if (issuedAt.getTime() > now.getTime() + clockSkewMs) {
    throw new ValidationError('Bill date is in the future', [{ path: 'issuedAt', message: 'Must not be in the future' }]);
  }
  return { ad: nepalCivilDate(issuedAt), bs: bsDateOf(issuedAt, calendar) };
}

/** Total must be above zero (unless allowed), and big bills may need a buyer PAN. */
export function checkTotals(computation: Computation, buyerPan: string | undefined, policy: ValidationPolicy = {}): void {
  if (computation.grandTotal <= 0 && !policy.allowZeroTotal) {
    throw new ValidationError('Bill total must be more than zero', [{ path: 'lines', message: 'Total is zero' }]);
  }
  const from = policy.buyerPanRequiredFrom;
  if (from !== undefined && computation.grandTotal >= from && !buyerPan) {
    throw new InvalidPanError('Buyer PAN required', [
      { path: 'buyer.pan', message: `Required for bills of ${from / 100} rupees or more` },
    ]);
  }
}
