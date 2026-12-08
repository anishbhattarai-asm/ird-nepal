import { ValidationError } from '@cbms-local/cbms-core';
import { describe, expect, it } from 'vitest';
import { toCsv, toJson, toXlsx } from '../src/formats.js';
import { debitNoteBook, purchaseBook, type DebitNoteEntry, type PurchaseEntry } from '../src/purchases.js';

const FY = '2083.084';

// Amounts in paisa. Hand totals: purchases 113000 + 52000 + 565000 + 30000 = 760000 (7600.00).
const purchases: PurchaseEntry[] = [
  {
    bsDate: '2083.09.21', // Poush, given as BS
    billNumber: 'S-77',
    supplierName: 'काठमाडौं होलसेल',
    supplierPan: '123456789',
    description: 'Rice',
    taxablePurchase: 100000,
    vat: 13000,
    totalPurchase: 113000,
  },
  {
    date: new Date('2026-12-08T04:00:00Z'), // Mangsir 22, given as an instant
    billNumber: 'A-1',
    supplierName: 'Farm Fresh',
    exemptPurchase: 30000,
  },
  {
    date: new Date('2026-12-08T04:00:00Z'), // same day: keeps the order given
    billNumber: 'IMP-9',
    supplierName: 'Overseas Ltd',
    customsDeclarationNumber: 'BRT-2083-0042',
    taxableImport: 500000,
    importVat: 65000,
  },
  {
    bsDate: '2083-09-02',
    billNumber: 'CAP-1',
    supplierName: 'Shop Fittings, "Best" & Co',
    supplierPan: '987654321',
    description: '=fridge',
    capitalTaxable: 46018,
    capitalVat: 5982,
  },
  {
    date: new Date('2026-07-10T04:00:00Z'), // FY 2082.083: left out
    billNumber: 'OLD-1',
    supplierName: 'Last Year',
    exemptPurchase: 1,
  },
];

describe('Purchase Book', () => {
  it('dates, filters to the fiscal year, sorts by BS date and totals', async () => {
    const book = await purchaseBook(purchases, { fiscalYear: FY, shopPan: '999999999' });
    expect(book.title).toBe('Purchase Book (खरिद खाता)');
    expect(book.subtitle).toBe('Fiscal year 2083.084, PAN 999999999, 4 bill(s)');
    expect(book.rows.map((r) => [r.bsDate, r.adDate, r.billNumber])).toEqual([
      ['2083.08.22', '2026-12-08', 'A-1'],
      ['2083.08.22', '2026-12-08', 'IMP-9'],
      ['2083.09.02', '2026-12-17', 'CAP-1'],
      ['2083.09.21', '2027-01-05', 'S-77'],
    ]);
    expect(book.rows[1]).toMatchObject({ customsDeclarationNumber: 'BRT-2083-0042', taxableImport: 500000, importVat: 65000, totalPurchase: 565000 });
    expect(book.rows[2]).toMatchObject({ capitalTaxable: 46018, capitalVat: 5982, totalPurchase: 52000, supplierPan: '987654321' });
    expect(book.totals).toMatchObject({ bsDate: 'Total, 4 bill(s)', totalPurchase: 760000, vat: 13000, importVat: 65000, capitalVat: 5982, exemptPurchase: 30000 });
  });

  it('can be limited to one BS month, and takes async iterables', async () => {
    async function* stream() {
      yield* purchases;
    }
    const poush = await purchaseBook(stream(), { fiscalYear: FY, month: 9 });
    expect(poush.subtitle).toBe('Fiscal year 2083.084, Poush 2083, 2 bill(s)');
    expect(poush.rows.map((r) => r.billNumber)).toEqual(['CAP-1', 'S-77']);
  });

  it('reports every bad entry at once, with its index', async () => {
    const bad: unknown[] = [
      { billNumber: 'X1', supplierName: 'A' }, // no date
      { date: new Date(), bsDate: '2083.08.01', billNumber: 'X2', supplierName: 'A' }, // both dates
      { bsDate: '2083.13.01', billNumber: 'X3', supplierName: 'A' }, // no such month
      { bsDate: '2084.01.01', billNumber: 'X4', supplierName: 'A' }, // after the verified calendar
      { bsDate: '2083.08.01', billNumber: 'X5', supplierName: 'A', supplierPan: '12', vat: -1 },
      { bsDate: '2083.08.01', billNumber: 'X6', supplierName: 'A', taxablePurchase: 100, vat: 13, totalPurchase: 100 },
      { bsDate: '2083.08.01', billNumber: 'X7', supplierName: 'A', unitPrice: 5 }, // unknown field
      { bsDate: '2083.08.01', billNumber: 'S-77', supplierName: 'B', supplierPan: '123456789' },
      { bsDate: '2083.08.02', billNumber: 'S-77', supplierName: 'B', supplierPan: '123456789' }, // duplicate bill
    ];
    const error = await purchaseBook(bad as PurchaseEntry[], { fiscalYear: FY }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    const paths = (error as ValidationError).issues.map((i) => i.path);
    expect(paths).toEqual([
      'entries.0',
      'entries.1',
      'entries.2.bsDate',
      'entries.3.bsDate',
      'entries.4.supplierPan',
      'entries.4.vat',
      'entries.5.totalPurchase',
      'entries.6',
      'entries.8.billNumber',
    ]);
    expect((error as ValidationError).issues[3]!.message).toMatch(/outside the supported range/);
  });

  it('refuses a bad period or shop PAN', async () => {
    await expect(purchaseBook([], { fiscalYear: '2083/084' })).rejects.toThrow(ValidationError);
    await expect(purchaseBook([], { fiscalYear: FY, month: 0 })).rejects.toThrow(ValidationError);
    await expect(purchaseBook([], { fiscalYear: FY, shopPan: '1' })).rejects.toThrow(ValidationError);
    expect((await purchaseBook([], { fiscalYear: FY })).totals).toMatchObject({ bsDate: 'Total, 0 bill(s)', totalPurchase: 0 });
  });

  it('comes out as CSV, JSON and XLSX like the other books', async () => {
    const book = await purchaseBook(purchases, { fiscalYear: FY });
    const csv = toCsv(book).slice(1).split('\r\n');
    expect(csv[0]).toBe(
      'Date (BS),Date (AD),Bill no.,Customs declaration no.,Supplier,Supplier PAN,Goods or services,Total purchase,Exempt purchase,Taxable purchase,VAT,Taxable import,Import VAT,Capital goods (taxable),Capital goods VAT',
    );
    expect(csv[3]).toBe('2083.09.02,2026-12-17,CAP-1,,"Shop Fittings, ""Best"" & Co",987654321,\'=fridge,520.00,0.00,0.00,0.00,0.00,0.00,460.18,59.82');
    expect(csv[4]).toContain(',काठमाडौं होलसेल,');
    expect(JSON.parse(toJson(book)).totals.totalPurchase).toBe(7600);
    const xlsx = Buffer.from(toXlsx(book));
    expect(xlsx.subarray(0, 2).toString()).toBe('PK');
    expect(Buffer.from(toXlsx(await purchaseBook(purchases, { fiscalYear: FY }))).equals(xlsx)).toBe(true);
  });
});

const debits: DebitNoteEntry[] = [
  {
    bsDate: '2083.09.25',
    debitNoteNumber: 'DN-2',
    refBillNumber: 'S-77',
    supplierName: 'काठमाडौं होलसेल',
    supplierPan: '123456789',
    reason: 'Rice bags torn',
    taxableAmount: 50000,
    vat: 6500,
    totalAmount: 56500,
  },
  {
    date: new Date('2026-12-10T04:00:00Z'),
    debitNoteNumber: 'DN-1',
    refBillNumber: 'A-1',
    supplierName: 'Farm Fresh',
    reason: 'Spoiled vegetables',
    exemptAmount: 5000,
  },
];

describe('Debit Note Book', () => {
  it('lists debit notes by date with their bill and reason, and totals', async () => {
    const book = await debitNoteBook(debits, { fiscalYear: FY });
    expect(book.title).toBe('Debit Note Book');
    expect(book.rows.map((r) => [r.bsDate, r.debitNoteNumber, r.refBillNumber, r.reason, r.totalAmount])).toEqual([
      ['2083.08.24', 'DN-1', 'A-1', 'Spoiled vegetables', 5000],
      ['2083.09.25', 'DN-2', 'S-77', 'Rice bags torn', 56500],
    ]);
    expect(book.totals).toMatchObject({ bsDate: 'Total, 2 debit note(s)', totalAmount: 61500, vat: 6500, exemptAmount: 5000 });
    expect(toCsv(book).split('\r\n')[1]).toBe('2083.08.24,2026-12-10,DN-1,A-1,Farm Fresh,,Spoiled vegetables,50.00,50.00,0.00,0.00');
  });

  it('checks totals, reasons and duplicate numbers', async () => {
    const bad = [
      { ...debits[0]!, totalAmount: 1 },
      { ...debits[1]!, reason: ' ' },
      { ...debits[1]!, debitNoteNumber: 'DN-2' },
    ];
    const error = (await debitNoteBook(bad, { fiscalYear: FY }).catch((e: unknown) => e)) as ValidationError;
    expect(error.issues.map((i) => i.path)).toEqual(['entries.0.totalAmount', 'entries.1.reason', 'entries.2.debitNoteNumber']);
  });
});
