import { ConfigError, ValidationError, type ValidationIssue } from './errors.js';
import { allocate, divRound, multiplyRound, toRatio, type Paisa } from './money.js';
import type { RateRow } from './rates.js';
import type { InvoiceLine, TaxKind } from './types.js';

/** One line after discounts and tax. Every amount is in paisa. */
export interface ComputedLine {
  name: string;
  qty: number;
  unitPrice: Paisa;
  tax: TaxKind;
  exciseRate?: number;
  /** qty x unitPrice, rounded half-up. */
  gross: Paisa;
  /** The line's own discount. */
  lineDiscount: Paisa;
  /** This line's share of the invoice-level discount. */
  invoiceDiscount: Paisa;
  /** gross minus both discounts: the taxable value. */
  net: Paisa;
  excise: Paisa;
  vat: Paisa;
  hst: Paisa;
  esf: Paisa;
  /** net plus every tax on the line: what the buyer pays for it. */
  total: Paisa;
}

/** The IRD amount fields, in paisa. */
export interface Buckets {
  taxableSalesVat: Paisa;
  vat: Paisa;
  excisableAmount: Paisa;
  excise: Paisa;
  taxableSalesHst: Paisa;
  hst: Paisa;
  amountForEsf: Paisa;
  esf: Paisa;
  exportSales: Paisa;
  taxExemptedSales: Paisa;
}

export interface Computation {
  lines: ComputedLine[];
  buckets: Buckets;
  /** Sum of line nets: the bill before tax. */
  netTotal: Paisa;
  /** Sum of every tax. */
  taxTotal: Paisa;
  /** netTotal + taxTotal: what the buyer pays. */
  grandTotal: Paisa;
}

export const EMPTY_BUCKETS: Readonly<Buckets> = Object.freeze({
  taxableSalesVat: 0,
  vat: 0,
  excisableAmount: 0,
  excise: 0,
  taxableSalesHst: 0,
  hst: 0,
  amountForEsf: 0,
  esf: 0,
  exportSales: 0,
  taxExemptedSales: 0,
});

function requireRate(rate: number | undefined, kind: string, from: string): number {
  if (rate === undefined) {
    throw new ConfigError(`No ${kind} rate configured (rate table row from ${from}). Set it in config.rates.`);
  }
  return rate;
}

/**
 * Turns line items into IRD tax buckets.
 * Rounding is half-up to the paisa, per line, then summed. Discounts come off before tax.
 * The invoice-level discount is spread across lines by value; the last line takes the remainder.
 */
export function computeInvoice(lines: readonly InvoiceLine[], invoiceDiscount: Paisa, rate: RateRow): Computation {
  const issues: ValidationIssue[] = [];
  const grosses = lines.map((line) => {
    const q = toRatio(line.qty, 6);
    return Number(divRound(BigInt(line.unitPrice) * q.num, q.den));
  });
  const afterLineDiscount = lines.map((line, i) => {
    const value = grosses[i]! - (line.discount ?? 0);
    if (value < 0) issues.push({ path: `lines.${i}.discount`, message: 'Discount is more than the line is worth' });
    return Math.max(value, 0);
  });
  const valueBeforeInvoiceDiscount = afterLineDiscount.reduce((a, b) => a + b, 0);
  if (invoiceDiscount > valueBeforeInvoiceDiscount) {
    issues.push({ path: 'discount', message: 'Discount is more than the bill is worth' });
  }
  if (issues.length > 0) throw new ValidationError('Discount too large', issues);

  const shares = invoiceDiscount === 0 ? lines.map(() => 0) : allocate(invoiceDiscount, afterLineDiscount);
  const buckets: Buckets = { ...EMPTY_BUCKETS };
  const computed: ComputedLine[] = [];

  lines.forEach((line, i) => {
    const net = afterLineDiscount[i]! - shares[i]!;
    if (net < 0) {
      // Only reachable through remainder rounding on a near-zero last line.
      throw new ValidationError('Discount too large', [
        { path: `lines.${i}`, message: 'Rounding the invoice discount left this line below zero' },
      ]);
    }
    let excise = 0;
    let vat = 0;
    let hst = 0;
    let esf = 0;
    switch (line.tax) {
      case 'VAT':
        vat = multiplyRound(net, rate.vat);
        buckets.taxableSalesVat += net;
        buckets.vat += vat;
        break;
      case 'EXEMPT':
        buckets.taxExemptedSales += net;
        break;
      case 'EXPORT':
        buckets.exportSales += net;
        break;
      case 'EXCISE_VAT': {
        if (line.exciseRate === undefined) {
          throw new ValidationError('Missing excise rate', [
            { path: `lines.${i}.exciseRate`, message: 'EXCISE_VAT lines need exciseRate' },
          ]);
        }
        excise = multiplyRound(net, line.exciseRate);
        vat = multiplyRound(net + excise, rate.vat);
        buckets.excisableAmount += net;
        buckets.excise += excise;
        buckets.taxableSalesVat += net + excise;
        buckets.vat += vat;
        break;
      }
      case 'HST':
        hst = multiplyRound(net, requireRate(rate.hst, 'HST', rate.from));
        buckets.taxableSalesHst += net;
        buckets.hst += hst;
        break;
      case 'ESF':
        esf = multiplyRound(net, requireRate(rate.esf, 'ESF', rate.from));
        buckets.amountForEsf += net;
        buckets.esf += esf;
        break;
    }
    const entry: ComputedLine = {
      name: line.name,
      qty: line.qty,
      unitPrice: line.unitPrice,
      tax: line.tax,
      gross: grosses[i]!,
      lineDiscount: line.discount ?? 0,
      invoiceDiscount: shares[i]!,
      net,
      excise,
      vat,
      hst,
      esf,
      total: net + excise + vat + hst + esf,
    };
    if (line.exciseRate !== undefined) entry.exciseRate = line.exciseRate;
    computed.push(entry);
  });

  const netTotal = computed.reduce((a, l) => a + l.net, 0);
  const taxTotal = computed.reduce((a, l) => a + l.excise + l.vat + l.hst + l.esf, 0);
  const result: Computation = { lines: computed, buckets, netTotal, taxTotal, grandTotal: netTotal + taxTotal };
  assertInvariants(result);
  return result;
}

/** Throws if a computation breaks a rule that must always hold. A failure here is an SDK bug. */
export function assertInvariants(c: Computation): void {
  for (const [key, value] of Object.entries(c.buckets)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invariant broken: bucket ${key} is ${value}`);
  }
  const b = c.buckets;
  const taxes = b.excise + b.vat + b.hst + b.esf;
  if (taxes !== c.taxTotal) throw new Error('Invariant broken: bucket taxes do not add up to taxTotal');
  // EXCISE_VAT lines put net + excise into taxable_sales_vat, so remove the excise to get the net value.
  const netFromBuckets =
    b.taxableSalesVat - b.excise + b.taxableSalesHst + b.amountForEsf + b.exportSales + b.taxExemptedSales;
  if (netFromBuckets !== c.netTotal) throw new Error('Invariant broken: buckets do not add up to netTotal');
  if (c.grandTotal !== c.netTotal + c.taxTotal) throw new Error('Invariant broken: grandTotal');
}
