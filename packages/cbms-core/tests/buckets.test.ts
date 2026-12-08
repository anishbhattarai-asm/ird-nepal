import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { computeInvoice } from '../src/buckets.js';
import { ConfigError, ValidationError } from '../src/errors.js';
import { DEFAULT_RATES, checkRateTable, rateFor, type RateRow } from '../src/rates.js';
import { TAX_KINDS, type InvoiceLine } from '../src/types.js';

const vat13: RateRow = { from: '2013-04-14', vat: 0.13 };
const withHst: RateRow = { from: '2013-04-14', vat: 0.13, hst: 0.05, esf: 0.01 };

describe('computeInvoice', () => {
  it('handles the architecture example by hand', () => {
    const c = computeInvoice(
      [
        { name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' },
        { name: 'Vegetables', qty: 1, unitPrice: 30000, tax: 'EXEMPT' },
      ],
      10000,
      vat13,
    );
    // Discount 100.00 split 500000 : 30000 -> 94.34 and 5.66.
    expect(c.lines.map((l) => l.invoiceDiscount)).toEqual([9434, 566]);
    expect(c.lines.map((l) => l.net)).toEqual([490566, 29434]);
    // VAT 4905.66 * 13% = 637.7358 -> 637.74
    expect(c.buckets).toMatchObject({ taxableSalesVat: 490566, vat: 63774, taxExemptedSales: 29434 });
    expect(c.netTotal).toBe(520000);
    expect(c.taxTotal).toBe(63774);
    expect(c.grandTotal).toBe(583774);
  });

  it('rounds VAT half-up per line, then sums', () => {
    const c = computeInvoice(
      [
        { name: 'A', qty: 1, unitPrice: 1150, tax: 'VAT' },
        { name: 'B', qty: 1, unitPrice: 1150, tax: 'VAT' },
      ],
      0,
      vat13,
    );
    // Per line 149.5 -> 150 each, so 300. Rounding the 2300 sum once would give 299.
    expect(c.lines.map((l) => l.vat)).toEqual([150, 150]);
    expect(c.buckets.vat).toBe(300);
  });

  it('rounds fractional quantities to the paisa', () => {
    const c = computeInvoice(
      [
        { name: 'Sugar', qty: 1.5, unitPrice: 333, tax: 'EXEMPT' },
        { name: 'Oil', qty: 0.333, unitPrice: 100, tax: 'EXEMPT' },
      ],
      0,
      vat13,
    );
    expect(c.lines.map((l) => l.gross)).toEqual([500, 33]); // 499.5 -> 500, 33.3 -> 33
  });

  it('applies line discounts before VAT', () => {
    const c = computeInvoice([{ name: 'A', qty: 2, unitPrice: 10000, discount: 2000, tax: 'VAT' }], 0, vat13);
    expect(c.lines[0]).toMatchObject({ gross: 20000, lineDiscount: 2000, net: 18000, vat: 2340, total: 20340 });
  });

  it('charges excise first, then VAT on price plus excise', () => {
    const c = computeInvoice([{ name: 'Beer', qty: 1, unitPrice: 10000, tax: 'EXCISE_VAT', exciseRate: 0.6 }], 0, vat13);
    expect(c.buckets).toMatchObject({ excisableAmount: 10000, excise: 6000, taxableSalesVat: 16000, vat: 2080 });
    expect(c.grandTotal).toBe(18080);
  });

  it('puts exports and exempt sales in their own buckets with no tax', () => {
    const c = computeInvoice(
      [
        { name: 'Tea export', qty: 10, unitPrice: 50000, tax: 'EXPORT' },
        { name: 'Book', qty: 1, unitPrice: 70000, tax: 'EXEMPT' },
      ],
      0,
      vat13,
    );
    expect(c.buckets).toMatchObject({ exportSales: 500000, taxExemptedSales: 70000, vat: 0 });
    expect(c.taxTotal).toBe(0);
  });

  it('needs configured HST and ESF rates', () => {
    const hst: InvoiceLine = { name: 'Checkup', qty: 1, unitPrice: 100000, tax: 'HST' };
    expect(() => computeInvoice([hst], 0, vat13)).toThrow(ConfigError);
    const c = computeInvoice([hst, { name: 'Tuition', qty: 1, unitPrice: 100000, tax: 'ESF' }], 0, withHst);
    expect(c.buckets).toMatchObject({ taxableSalesHst: 100000, hst: 5000, amountForEsf: 100000, esf: 1000 });
  });

  it('refuses discounts bigger than the bill or the line', () => {
    const line: InvoiceLine = { name: 'A', qty: 1, unitPrice: 1000, tax: 'VAT' };
    expect(() => computeInvoice([line], 1001, vat13)).toThrow(ValidationError);
    expect(() => computeInvoice([{ ...line, discount: 1001 }], 0, vat13)).toThrow(ValidationError);
    expect(computeInvoice([line], 1000, vat13).grandTotal).toBe(0);
  });

  const lineArb: fc.Arbitrary<InvoiceLine> = fc
    .record({
      name: fc.constantFrom('A', 'B', 'C'),
      qty: fc.integer({ min: 1, max: 5000 }).map((n) => n / 100),
      unitPrice: fc.integer({ min: 0, max: 50_000_000 }),
      tax: fc.constantFrom(...TAX_KINDS),
      exciseRate: fc.integer({ min: 0, max: 150 }).map((n) => n / 100),
    })
    .map(({ exciseRate, ...l }) => (l.tax === 'EXCISE_VAT' ? { ...l, exciseRate } : l));

  it('keeps every invariant and gives identical output for identical input', () => {
    fc.assert(
      fc.property(fc.array(lineArb, { minLength: 1, maxLength: 12 }), fc.double({ min: 0, max: 1, noNaN: true }), (lines, frac) => {
        const before = computeInvoice(lines, 0, withHst);
        const discount = Math.floor(before.netTotal * frac);
        let c;
        try {
          c = computeInvoice(lines, discount, withHst);
        } catch (e) {
          // Rounding can push a tiny last line under zero; that must be a clean ValidationError.
          expect(e).toBeInstanceOf(ValidationError);
          return true;
        }
        expect(c.lines.reduce((a, l) => a + l.invoiceDiscount, 0)).toBe(discount);
        expect(c.netTotal).toBe(before.netTotal - discount);
        for (const l of c.lines) expect(l.net).toBeGreaterThanOrEqual(0);
        expect(JSON.stringify(computeInvoice(lines, discount, withHst))).toBe(JSON.stringify(c));
        return true;
      }),
      { numRuns: 300 },
    );
  });
});

describe('rate table', () => {
  it('picks the row in force on the date', () => {
    const table = [
      { from: '2013-04-14', vat: 0.13 },
      { from: '2030-07-17', vat: 0.15 },
    ];
    checkRateTable(table);
    expect(rateFor(table, '2026-12-08').vat).toBe(0.13);
    expect(rateFor(table, '2030-07-17').vat).toBe(0.15);
    expect(() => rateFor(table, '2013-04-13')).toThrow(ConfigError);
    expect(rateFor(DEFAULT_RATES, '2026-12-08')).toEqual({ from: '2013-04-14', vat: 0.13 });
  });

  it('rejects bad tables', () => {
    expect(() => checkRateTable([])).toThrow(ConfigError);
    expect(() => checkRateTable([{ from: '2030-01-01', vat: 0.13 }, { from: '2020-01-01', vat: 0.13 }])).toThrow(ConfigError);
    expect(() => checkRateTable([{ from: '2020-01-01', vat: 13 }])).toThrow(ConfigError);
    expect(() => checkRateTable([{ from: '2020-1-1', vat: 0.13 }])).toThrow(ConfigError);
  });
});
