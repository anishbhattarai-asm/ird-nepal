import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  formatClientDateTime,
  hashPayload,
  sha256Hex,
  toWireBill,
  toWireReturn,
  type BillPayload,
} from '../src/mapper.js';
import { checkReturnLimits, prepareCreditNote, prepareInvoice, subtractReturned, type OriginalBill } from '../src/prepare.js';
import { ReturnExceedsOriginalError, ValidationError } from '../src/errors.js';
import { parseCreditNoteInput } from '../src/validate.js';
import { createUlid } from '../src/ulid.js';

const golden = (name: string) => readFileSync(new URL(`./golden/${name}`, import.meta.url), 'utf8').trim();
const creds = { username: 'Test_CBMS', password: 'test@321', sellerPan: '999999999' };

// The architecture example, issued at 10:00 Nepal time on 2026-12-08 (BS 2083-08-22).
const invoice = {
  invoiceNumber: 'INV-83/84-000123',
  issuedAt: new Date('2026-12-08T10:00:00+05:45'),
  buyer: { name: 'Ram Traders', pan: '987654321' },
  lines: [
    { name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' },
    { name: 'Vegetables', qty: 1, unitPrice: 30000, tax: 'EXEMPT' },
  ],
  discount: 10000,
};
const ctx = { sellerPan: '999999999', now: new Date('2026-12-09T12:00:00+05:45') };

function original(): OriginalBill {
  const bill = prepareInvoice(invoice, ctx);
  return {
    number: bill.input.invoiceNumber,
    issuedAt: bill.input.issuedAt,
    buyerPan: bill.payload.buyer_pan,
    buyerName: bill.payload.buyer_name,
    lines: bill.computation.lines,
    grandTotal: bill.computation.grandTotal,
  };
}

const note = parseCreditNoteInput({
  creditNoteNumber: 'CN-83/84-000007',
  refInvoiceNumber: 'INV-83/84-000123',
  reason: 'Damaged item',
  issuedAt: new Date('2026-12-09T11:00:00+05:45'),
  lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }],
});

describe('golden payloads', () => {
  it('bill payload matches the hand-computed file', () => {
    const bill = prepareInvoice(invoice, ctx);
    expect(bill.payload).toEqual(JSON.parse(golden('bill.json')));
  });

  it('bill wire JSON is byte-identical, keys in spec order', () => {
    const bill = prepareInvoice(invoice, ctx);
    const wire = toWireBill(bill.payload, creds, { sentAt: new Date('2026-12-08T04:20:00Z'), isRealtime: true });
    expect(JSON.stringify(wire)).toBe(golden('bill-wire.json'));
  });

  it('return payload matches the hand-computed file', () => {
    const cn = prepareCreditNote(note, original(), ctx);
    expect(cn.payload).toEqual(JSON.parse(golden('return.json')));
    const wire = toWireReturn(cn.payload, creds, { sentAt: ctx.now, isRealtime: false });
    expect(JSON.stringify(wire)).toBe(golden('return-wire.json'));
  });

  it('can send total_sales without tax and a configured walk-in PAN', () => {
    const bill = prepareInvoice(
      { ...invoice, buyer: { name: 'Cash' } },
      { ...ctx, payload: { totalSales: 'withoutTax', walkInBuyerPan: '000000000' } },
    );
    expect(bill.payload.total_sales).toBe(5200);
    expect(bill.payload.buyer_pan).toBe('000000000');
  });
});

describe('credit note limits', () => {
  it('records what was returned and stops a second return of the same item', () => {
    const first = prepareCreditNote(note, original(), ctx);
    expect(first.returnedAfter).toEqual({ total: 282500, lines: [{ key: 'VAT|Rice 25kg', qtyMicro: 1_000_000 }] });
    const after = { ...original(), returned: first.returnedAfter };
    const second = prepareCreditNote({ ...note, creditNoteNumber: 'CN-2' }, after, ctx);
    expect(second.returnedAfter.lines).toEqual([{ key: 'VAT|Rice 25kg', qtyMicro: 2_000_000 }]);
    const third = () => prepareCreditNote({ ...note, creditNoteNumber: 'CN-3' }, { ...after, returned: second.returnedAfter }, ctx);
    expect(third).toThrow(ReturnExceedsOriginalError);
  });

  it('refuses items that were not on the invoice', () => {
    const wrong = { ...note, lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'EXEMPT' as const }] };
    expect(() => prepareCreditNote(wrong, original(), ctx)).toThrow(/not on the original invoice/);
  });

  it('refuses more money than is left even when quantities fit', () => {
    const pricey = { ...note, lines: [{ name: 'Rice 25kg', qty: 2, unitPrice: 300000, tax: 'VAT' as const }] };
    expect(() => prepareCreditNote(pricey, original(), ctx)).toThrow(ReturnExceedsOriginalError);
  });

  it('refuses a credit note dated before its invoice', () => {
    const early = { ...note, issuedAt: new Date('2026-12-08T09:00:00+05:45') };
    expect(() => prepareCreditNote(early, original(), ctx)).toThrow(ValidationError);
  });

  it('undoing a reservation gives back the earlier totals', () => {
    const cn = prepareCreditNote(note, original(), ctx);
    expect(subtractReturned(cn.returnedAfter, cn.computation)).toEqual({ total: 0, lines: [] });
    expect(() => checkReturnLimits(original(), cn.computation)).not.toThrow();
  });
});

describe('hashing', () => {
  it('canonical JSON ignores key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe('{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
  });

  it('sha256 matches the standard test vector', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('any edit changes the hash', async () => {
    const bill = prepareInvoice(invoice, ctx).payload;
    const edited: BillPayload = { ...bill, vat: bill.vat + 0.01 };
    expect(await hashPayload(bill)).toBe(await hashPayload({ ...bill }));
    expect(await hashPayload(edited)).not.toBe(await hashPayload(bill));
  });
});

describe('datetimeClient', () => {
  it('is Nepal wall time with the +05:45 offset', () => {
    expect(formatClientDateTime(new Date('2026-12-08T18:14:59Z'))).toBe('2026-12-08T23:59:59+05:45');
    expect(formatClientDateTime(new Date('2026-12-08T18:15:00Z'))).toBe('2026-12-09T00:00:00+05:45');
  });
});

describe('ulid', () => {
  it('strictly increases within a millisecond and when the clock steps back', () => {
    let t = 1_700_000_000_000;
    const next = createUlid(() => t);
    const ids: string[] = [];
    for (let i = 0; i < 2000; i++) {
      if (i === 1000) t -= 5000;
      ids.push(next());
    }
    expect(ids.every((id) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))).toBe(true);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
