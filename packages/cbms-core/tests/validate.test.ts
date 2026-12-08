import { describe, expect, it } from 'vitest';
import { InvalidPanError, ValidationError } from '../src/errors.js';
import { prepareInvoice } from '../src/prepare.js';
import { parseCreditNoteInput, parseInvoiceInput } from '../src/validate.js';

const now = new Date('2026-12-08T06:00:00Z');
const base = {
  invoiceNumber: '  INV-1  ',
  issuedAt: new Date('2026-12-08T05:00:00Z'),
  buyer: { name: ' Ram Traders ', pan: '987654321' },
  lines: [{ name: 'Rice', qty: 1, unitPrice: 10000, tax: 'VAT' }],
};

function issues(fn: () => unknown): string[] {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationError) return e.issues.map((i) => `${i.path}: ${i.message}`);
    throw e;
  }
  throw new Error('expected a ValidationError');
}

describe('parseInvoiceInput', () => {
  it('accepts a valid invoice and trims text', () => {
    const v = parseInvoiceInput(base);
    expect(v.invoiceNumber).toBe('INV-1');
    expect(v.buyer.name).toBe('Ram Traders');
  });

  it('accepts Devanagari names', () => {
    expect(parseInvoiceInput({ ...base, buyer: { name: 'राम ट्रेडर्स' } }).buyer.name).toBe('राम ट्रेडर्स');
  });

  it('rejects unknown fields so a typo cannot silently drop a discount', () => {
    expect(issues(() => parseInvoiceInput({ ...base, dicount: 100 }))).toEqual([expect.stringContaining('dicount')]);
    expect(() => parseInvoiceInput({ ...base, lines: [{ ...base.lines[0], unit_price: 1 }] })).toThrow(ValidationError);
  });

  it('rejects a bad buyer PAN with InvalidPanError', () => {
    expect(() => parseInvoiceInput({ ...base, buyer: { name: 'X', pan: '12345' } })).toThrow(InvalidPanError);
  });

  it('rejects bad amounts and quantities', () => {
    const bad = (line: object) => issues(() => parseInvoiceInput({ ...base, lines: [{ ...base.lines[0], ...line }] }));
    expect(bad({ unitPrice: 12.5 })).toEqual([expect.stringContaining('lines.0.unitPrice')]);
    expect(bad({ unitPrice: -1 })).toEqual([expect.stringContaining('lines.0.unitPrice')]);
    expect(bad({ qty: 0 })).toEqual([expect.stringContaining('lines.0.qty')]);
    expect(bad({ qty: 0.1234567 })).toEqual([expect.stringContaining('6 decimal')]);
    expect(bad({ tax: 'GST' })).toEqual([expect.stringContaining('lines.0.tax')]);
    expect(bad({ tax: 'EXCISE_VAT' })).toEqual([expect.stringContaining('exciseRate')]);
    expect(bad({ exciseRate: 0.5 })).toEqual([expect.stringContaining('exciseRate')]);
  });

  it('needs at least one line, a number and a real date', () => {
    expect(() => parseInvoiceInput({ ...base, lines: [] })).toThrow(ValidationError);
    expect(() => parseInvoiceInput({ ...base, invoiceNumber: '   ' })).toThrow(ValidationError);
    expect(() => parseInvoiceInput({ ...base, issuedAt: new Date('nope') })).toThrow(ValidationError);
    expect(() => parseInvoiceInput({ ...base, issuedAt: '2026-12-08' })).toThrow(ValidationError);
  });

  it('enforces configured maximum lengths', () => {
    const policy = { maxLength: { buyerName: 5, invoiceNumber: 3 } };
    expect(issues(() => parseInvoiceInput(base, policy))).toEqual([
      'invoiceNumber: At most 3 characters',
      'buyer.name: At most 5 characters',
    ]);
  });
});

describe('parseCreditNoteInput', () => {
  it('needs a reason and a reference', () => {
    const note = { creditNoteNumber: 'CN-1', refInvoiceNumber: 'INV-1', reason: 'Damaged', lines: base.lines };
    expect(parseCreditNoteInput(note).reason).toBe('Damaged');
    expect(() => parseCreditNoteInput({ ...note, reason: '' })).toThrow(ValidationError);
    expect(() => parseCreditNoteInput({ ...note, refFiscalYear: '2082/083' })).toThrow(ValidationError);
  });
});

describe('prepareInvoice business rules', () => {
  const ctx = { sellerPan: '999999999', now };

  it('rejects a bad seller PAN', () => {
    expect(() => prepareInvoice(base, { ...ctx, sellerPan: '99999999' })).toThrow(InvalidPanError);
  });

  it('rejects future dates beyond the clock skew allowance', () => {
    expect(() => prepareInvoice({ ...base, issuedAt: new Date(now.getTime() + 6 * 60_000) }, ctx)).toThrow(/future/);
    expect(prepareInvoice({ ...base, issuedAt: new Date(now.getTime() + 4 * 60_000) }, ctx).fiscalYear).toBe('2083.084');
  });

  it('rejects zero-value bills unless allowed', () => {
    const free = { ...base, lines: [{ name: 'Sample', qty: 1, unitPrice: 0, tax: 'VAT' }] };
    expect(() => prepareInvoice(free, ctx)).toThrow(/more than zero/);
    expect(prepareInvoice(free, { ...ctx, policy: { allowZeroTotal: true } }).computation.grandTotal).toBe(0);
  });

  it('requires a buyer PAN above the configured amount', () => {
    const walkIn = { ...base, buyer: { name: 'Cash' } };
    const policy = { buyerPanRequiredFrom: 11300 };
    expect(() => prepareInvoice(walkIn, { ...ctx, policy })).toThrow(InvalidPanError);
    expect(prepareInvoice(walkIn, { ...ctx, policy: { buyerPanRequiredFrom: 11301 } }).payload.buyer_pan).toBe('');
  });

  it('refuses dates after the verified BS table', () => {
    const later = new Date('2027-04-14T00:00:00+05:45');
    expect(() => prepareInvoice({ ...base, issuedAt: later }, { ...ctx, now: later })).toThrow(/outside the supported BS range/);
  });
});
