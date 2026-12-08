import type { Paisa } from './money.js';

export const TAX_KINDS = ['VAT', 'EXEMPT', 'EXPORT', 'EXCISE_VAT', 'HST', 'ESF'] as const;

/**
 * How a line is taxed.
 * VAT: 13% (from the rate table). EXEMPT: tax_exempted_sales. EXPORT: zero-rated export_sales.
 * EXCISE_VAT: excise first, then VAT on price plus excise (order to confirm in the sandbox).
 * HST: Health Service Tax. ESF: Education Service Fee.
 */
export type TaxKind = (typeof TAX_KINDS)[number];

export interface InvoiceLine {
  name: string;
  /** Up to 6 decimal places, e.g. 1.5 kg. */
  qty: number;
  /** Price of one unit in paisa, before tax. */
  unitPrice: Paisa;
  /** Discount on this whole line in paisa (not per unit). Applied before tax. */
  discount?: Paisa;
  tax: TaxKind;
  /** Only for EXCISE_VAT lines, as a fraction: 0.6 means 60%. */
  exciseRate?: number;
}

export interface Buyer {
  name: string;
  /** 9-digit PAN or VAT number. Leave out for a walk-in customer. */
  pan?: string;
}

export interface InvoiceInput {
  invoiceNumber: string;
  /** When the bill was issued. The SDK derives the Nepal date, BS date and fiscal year. */
  issuedAt: Date;
  buyer: Buyer;
  lines: InvoiceLine[];
  /** Invoice-level discount in paisa, spread across lines by value, before tax. */
  discount?: Paisa;
  tenantId?: string;
  /** Who issued it, for the audit trail. */
  actor?: string;
}

export interface CreditNoteInput {
  creditNoteNumber: string;
  refInvoiceNumber: string;
  /** Fiscal year of the original invoice. Needed only when the same number exists in two years. */
  refFiscalYear?: string;
  reason: string;
  /** Defaults to now. */
  issuedAt?: Date;
  /** The returned items. Each must match a line on the original by name and tax kind. */
  lines: InvoiceLine[];
  discount?: Paisa;
  tenantId?: string;
  actor?: string;
}

/** The taxpayer's own IRD login. If they change their IRD password, this must change too. */
export interface Credentials {
  username: string;
  password: string;
  sellerPan: string;
}

export type CredentialsResolver = (tenantId: string) => Credentials | Promise<Credentials>;
