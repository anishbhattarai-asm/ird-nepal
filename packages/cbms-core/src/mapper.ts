import { formatBsDate, nepalDateTime, type BsDate } from './bsdate.js';
import type { Buckets, Computation } from './buckets.js';
import { paisaToRupees } from './money.js';
import type { Buyer, Credentials } from './types.js';

/** Choices the spec leaves open. Each one is a single switch so the sandbox answer is a one-line change. */
export interface PayloadOptions {
  /** Whether total_sales includes tax. Default 'withTax' (to confirm in the sandbox). */
  totalSales?: 'withTax' | 'withoutTax';
  /** buyer_pan sent for a walk-in customer with no PAN. Default '' (to confirm in the sandbox). */
  walkInBuyerPan?: string;
}

interface AmountFields {
  total_sales: number;
  taxable_sales_vat: number;
  vat: number;
  excisable_amount: number;
  excise: number;
  taxable_sales_hst: number;
  hst: number;
  amount_for_esf: number;
  esf: number;
  export_sales: number;
  tax_exempted_sales: number;
}

/**
 * The bill as frozen at issue time. Credentials and send-time fields (isrealtime,
 * datetimeClient) are added only when sending, so they are never stored.
 */
export interface BillPayload extends AmountFields {
  seller_pan: string;
  buyer_pan: string;
  fiscal_year: string;
  buyer_name: string;
  invoice_number: string;
  invoice_date: string;
}

export interface ReturnPayload extends AmountFields {
  seller_pan: string;
  buyer_pan: string;
  fiscal_year: string;
  buyer_name: string;
  ref_invoice_number: string;
  credit_note_number: string;
  credit_note_date: string;
  reason_for_return: string;
}

export type CbmsPayload = BillPayload | ReturnPayload;

interface SendFields {
  isrealtime: boolean;
  datetimeClient: string;
}

/** Exactly what is POSTed to /api/bill. */
export type WireBill = { username: string; password: string } & BillPayload & SendFields;
/** Exactly what is POSTed to /api/billreturn. */
export type WireReturn = { username: string; password: string } & ReturnPayload & SendFields;

function amounts(computation: Computation, options: PayloadOptions): AmountFields {
  const b: Buckets = computation.buckets;
  const total = options.totalSales === 'withoutTax' ? computation.netTotal : computation.grandTotal;
  return {
    total_sales: paisaToRupees(total),
    taxable_sales_vat: paisaToRupees(b.taxableSalesVat),
    vat: paisaToRupees(b.vat),
    excisable_amount: paisaToRupees(b.excisableAmount),
    excise: paisaToRupees(b.excise),
    taxable_sales_hst: paisaToRupees(b.taxableSalesHst),
    hst: paisaToRupees(b.hst),
    amount_for_esf: paisaToRupees(b.amountForEsf),
    esf: paisaToRupees(b.esf),
    export_sales: paisaToRupees(b.exportSales),
    tax_exempted_sales: paisaToRupees(b.taxExemptedSales),
  };
}

export interface BillPayloadInput {
  sellerPan: string;
  buyer: Buyer;
  fiscalYear: string;
  invoiceNumber: string;
  bsDate: BsDate;
  computation: Computation;
}

export function buildBillPayload(input: BillPayloadInput, options: PayloadOptions = {}): BillPayload {
  return {
    seller_pan: input.sellerPan,
    buyer_pan: input.buyer.pan ?? options.walkInBuyerPan ?? '',
    fiscal_year: input.fiscalYear,
    buyer_name: input.buyer.name,
    invoice_number: input.invoiceNumber,
    invoice_date: formatBsDate(input.bsDate),
    ...amounts(input.computation, options),
  };
}

export interface ReturnPayloadInput {
  sellerPan: string;
  /** buyer_pan and buyer_name exactly as sent on the original bill. */
  buyerPan: string;
  buyerName: string;
  fiscalYear: string;
  refInvoiceNumber: string;
  creditNoteNumber: string;
  bsDate: BsDate;
  reason: string;
  computation: Computation;
}

export function buildReturnPayload(input: ReturnPayloadInput, options: PayloadOptions = {}): ReturnPayload {
  return {
    seller_pan: input.sellerPan,
    buyer_pan: input.buyerPan,
    fiscal_year: input.fiscalYear,
    buyer_name: input.buyerName,
    ref_invoice_number: input.refInvoiceNumber,
    credit_note_number: input.creditNoteNumber,
    credit_note_date: formatBsDate(input.bsDate),
    reason_for_return: input.reason,
    ...amounts(input.computation, options),
  };
}

export function isReturnPayload(payload: CbmsPayload): payload is ReturnPayload {
  return 'credit_note_number' in payload;
}

/**
 * Send time in Nepal, `YYYY-MM-DDTHH:mm:ss+05:45`. The spec only says DateTime;
 * the exact format the IRD wants is to be confirmed in the sandbox.
 */
export function formatClientDateTime(instant: Date): string {
  const t = nepalDateTime(instant);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.y}-${p(t.m)}-${p(t.d)}T${p(t.hh)}:${p(t.mi)}:${p(t.ss)}+05:45`;
}

export interface SendContext {
  sentAt: Date;
  isRealtime: boolean;
}

/** Adds credentials and send-time fields, with keys in the spec's order. */
export function toWireBill(payload: BillPayload, credentials: Credentials, ctx: SendContext): WireBill {
  const { seller_pan, buyer_pan, fiscal_year, buyer_name, invoice_number, invoice_date, ...money } = payload;
  return {
    username: credentials.username,
    password: credentials.password,
    seller_pan,
    buyer_pan,
    fiscal_year,
    buyer_name,
    invoice_number,
    invoice_date,
    ...orderedAmounts(money),
    isrealtime: ctx.isRealtime,
    datetimeClient: formatClientDateTime(ctx.sentAt),
  };
}

export function toWireReturn(payload: ReturnPayload, credentials: Credentials, ctx: SendContext): WireReturn {
  const {
    seller_pan,
    buyer_pan,
    fiscal_year,
    buyer_name,
    ref_invoice_number,
    credit_note_number,
    credit_note_date,
    reason_for_return,
    ...money
  } = payload;
  return {
    username: credentials.username,
    password: credentials.password,
    seller_pan,
    buyer_pan,
    fiscal_year,
    buyer_name,
    ref_invoice_number,
    credit_note_number,
    credit_note_date,
    reason_for_return,
    ...orderedAmounts(money),
    isrealtime: ctx.isRealtime,
    datetimeClient: formatClientDateTime(ctx.sentAt),
  };
}

function orderedAmounts(a: AmountFields): AmountFields {
  return {
    total_sales: a.total_sales,
    taxable_sales_vat: a.taxable_sales_vat,
    vat: a.vat,
    excisable_amount: a.excisable_amount,
    excise: a.excise,
    taxable_sales_hst: a.taxable_sales_hst,
    hst: a.hst,
    amount_for_esf: a.amount_for_esf,
    esf: a.esf,
    export_sales: a.export_sales,
    tax_exempted_sales: a.tax_exempted_sales,
  };
}

/** JSON with object keys sorted at every level, so equal data always gives equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** Lowercase hex SHA-256. Uses Web Crypto, so it runs in Node and in browsers. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash stored next to the frozen payload so an edited bill is caught before it is sent. */
export function hashPayload(payload: CbmsPayload): Promise<string> {
  return sha256Hex(canonicalJson(payload));
}
