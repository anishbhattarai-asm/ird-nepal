import { crc32 as nodeCrc32, inflateRawSync } from 'node:zlib';
import { memoryAdapter } from '@cbms-local/cbms-adapters/memory';
import { sqliteAdapter, type SqliteDatabase } from '@cbms-local/cbms-adapter-sqlite';
import { ValidationError, type CbmsStorage } from '@cbms-local/cbms-core';
import { SPEC_TEST_USER, startMockServer, type MockServer } from '@cbms-local/cbms-mock-server';
import { Cbms } from '@cbms-local/cbms-sync';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creditNoteBook, salesBook, syncReport, type Report } from '../src/books.js';
import { toCsv, toJson, toXlsx } from '../src/formats.js';
import { NotImplementedError, irdUploadWorkbook } from '../src/ird-upload.js';
import { writeXlsx } from '../src/xlsx.js';
import { crc32 } from '../src/zip.js';

// A fiscal year built through the real engine, so states and payloads are what the SDK stores.
//  FY 2082.083: OLD-1 (synced), must not appear.
//  Mangsir 2083 (2026-12-08): INV-1 synced, INV-2 rejected (104).
//  Poush 2083 (2027-01-05): CN-1 for INV-1 synced, INV-4 failed (103, max attempts 1), INV-3 pending.
let mock: MockServer;
async function buildYear(storage: CbmsStorage): Promise<void> {
  const clock = { t: Date.parse('2026-07-10T04:00:00Z') };
  const cbms = new Cbms({
    env: 'sandbox',
    baseUrl: mock.url,
    storage,
    credentials: SPEC_TEST_USER,
    now: () => new Date(clock.t),
    sync: { mode: 'external', maxAttempts: 1, concurrencyPerTenant: 1 },
  });
  const at = (iso: string) => (clock.t = Date.parse(iso));
  const now = () => new Date(clock.t);
  const tick = () => (clock.t += 60_000);
  const bill = (number: string, buyer: { name: string; pan?: string }, lines: object[], extra = {}) =>
    cbms.issueInvoice({ invoiceNumber: number, issuedAt: now(), buyer, lines, ...extra });

  await bill('OLD-1', { name: 'Last Year' }, [{ name: 'Tea', qty: 1, unitPrice: 50000, tax: 'VAT' }]);
  await cbms.syncOnce();

  at('2026-12-08T04:00:00Z');
  await bill(
    'INV-1',
    { name: 'Ram Traders', pan: '987654321' },
    [
      { name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' },
      { name: 'Vegetables', qty: 1, unitPrice: 30000, tax: 'EXEMPT' },
    ],
    { discount: 10000 },
  );
  await cbms.syncOnce();
  tick();
  await bill('INV-2', { name: 'Sharma, "Hari" & Sons' }, [{ name: 'Oil', qty: 1, unitPrice: 100000, tax: 'VAT' }]);
  mock.enqueue({ code: 104 });
  await cbms.syncOnce();

  at('2027-01-05T04:00:00Z');
  await cbms.issueCreditNote({
    creditNoteNumber: 'CN-1',
    refInvoiceNumber: 'INV-1',
    reason: 'Damaged, returned',
    issuedAt: now(),
    lines: [{ name: 'Rice 25kg', qty: 1, unitPrice: 250000, tax: 'VAT' }],
  });
  await cbms.syncOnce();
  tick();
  await bill('INV-4', { name: '=1+2' }, [{ name: 'Salt', qty: 1, unitPrice: 20000, tax: 'VAT' }]);
  mock.enqueue({ code: 103 });
  await cbms.syncOnce();
  tick();
  await bill('INV-3', { name: 'राम ट्रेडर्स' }, [{ name: 'Tea export', qty: 10, unitPrice: 50000, tax: 'EXPORT' }]);
}

let storage: CbmsStorage;
beforeAll(async () => {
  mock = await startMockServer();
  storage = memoryAdapter();
  await buildYear(storage);
});
afterAll(() => mock.close());

const FY = '2083.084';

/** Reads our XLSX back: every entry inflated, sizes and CRCs checked (CRC by Node's own zlib). */
function unzip(bytes: Uint8Array): Map<string, string> {
  const buf = Buffer.from(bytes);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = inflateRawSync(buf.subarray(start, start + compressed));
    expect(data.length, name).toBe(size);
    expect(nodeCrc32(data), name).toBe(crc);
    files.set(name, data.toString('utf8'));
    p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}

describe('Sales Book', () => {
  it('lists this fiscal year\'s bills in issue order, with BS and AD dates and amounts as sent', async () => {
    const book = await salesBook(storage, { fiscalYear: FY });
    expect(book.subtitle).toBe('Fiscal year 2083.084, seller PAN 999999999');
    expect(book.rows.map((r) => [r.invoiceNumber, r.bsDate, r.adDate, r.cbmsState])).toEqual([
      ['INV-1', '2083.08.22', '2026-12-08', 'SYNCED'],
      ['INV-2', '2083.08.22', '2026-12-08', 'REJECTED'],
      ['INV-4', '2083.09.21', '2027-01-05', 'FAILED'],
      ['INV-3', '2083.09.21', '2027-01-05', 'PENDING'],
    ]);
    // Paisa, from the hand-checked golden bill: 5837.74 total, 4905.66 taxable, 637.74 VAT, 294.34 exempt.
    expect(book.rows[0]).toMatchObject({ buyerPan: '987654321', totalSales: 583774, taxableVat: 490566, vat: 63774, exemptSales: 29434 });
    expect(book.rows[3]).toMatchObject({ buyerName: 'राम ट्रेडर्स', exportSales: 500000, vat: 0 });
    expect(book.totals).toMatchObject({ bsDate: 'Total, 4 bill(s)', totalSales: 1219374, vat: 79374 });
    expect(book.totals).not.toHaveProperty('invoiceNumber');
  });

  it('can be limited to one BS month', async () => {
    const mangsir = await salesBook(storage, { fiscalYear: FY, month: 8 });
    expect(mangsir.subtitle).toContain('Mangsir 2083');
    expect(mangsir.rows.map((r) => r.invoiceNumber)).toEqual(['INV-1', 'INV-2']);
    expect((await salesBook(storage, { fiscalYear: '2082.083' })).rows.map((r) => r.invoiceNumber)).toEqual(['OLD-1']);
  });

  it('refuses a bad fiscal year or month', async () => {
    await expect(salesBook(storage, { fiscalYear: '2083/084' })).rejects.toThrow(ValidationError);
    await expect(salesBook(storage, { fiscalYear: FY, month: 13 })).rejects.toThrow(ValidationError);
  });
});

describe('Credit Note Book', () => {
  it('lists returns with their invoice and reason', async () => {
    const book = await creditNoteBook(storage, { fiscalYear: FY });
    expect(book.rows).toHaveLength(1);
    expect(book.rows[0]).toMatchObject({
      bsDate: '2083.09.21',
      adDate: '2027-01-05',
      creditNoteNumber: 'CN-1',
      refInvoiceNumber: 'INV-1',
      reason: 'Damaged, returned',
      totalSales: 282500,
      taxableVat: 250000,
      vat: 32500,
      cbmsState: 'SYNCED',
    });
    expect(book.totals).toMatchObject({ bsDate: 'Total, 1 credit note(s)', totalSales: 282500 });
  });
});

describe('sync report', () => {
  it('has the twelve months of the fiscal year in order, with AD dates where the calendar has them', async () => {
    const report = await syncReport(storage, { fiscalYear: FY });
    expect(report.rows.map((r) => r.month)).toEqual([
      'Shrawan 2083', 'Bhadra 2083', 'Ashwin 2083', 'Kartik 2083', 'Mangsir 2083', 'Poush 2083',
      'Magh 2083', 'Falgun 2083', 'Chaitra 2083', 'Baisakh 2084', 'Jestha 2084', 'Ashadh 2084',
    ]);
    expect(report.rows[0]!.adDates).toBe('2026-07-17 to 2026-08-16');
    expect(report.rows[4]!.adDates).toBe('2026-11-17 to 2026-12-15');
    expect(report.rows[5]!.adDates).toBe('2026-12-16 to 2027-01-14');
    expect(report.rows[9]!.adDates).toBe(''); // BS 2084 is not in the verified calendar yet
  });

  it('counts issued against in-CBMS per month', async () => {
    const report = await syncReport(storage, { fiscalYear: FY });
    expect(report.rows[4]).toMatchObject({ billsIssued: 2, billsSynced: 1, billsRejected: 1, billsWaiting: 0, salesIssued: 696774, salesSynced: 583774 });
    expect(report.rows[5]).toMatchObject({
      billsIssued: 2,
      billsSynced: 0,
      billsFailed: 1,
      billsWaiting: 1,
      salesIssued: 522600,
      returnsIssued: 1,
      returnsSynced: 1,
      returnsNotSynced: 0,
      creditIssued: 282500,
      creditSynced: 282500,
    });
    expect(report.rows[0]).toMatchObject({ billsIssued: 0, salesIssued: 0 });
    expect(report.totals).toMatchObject({ month: 'Total', adDates: '', billsIssued: 4, billsSynced: 1, salesIssued: 1219374, salesSynced: 583774 });
  });
});

describe('formats', () => {
  let sales: Report;
  beforeAll(async () => {
    sales = await salesBook(storage, { fiscalYear: FY });
  });

  it('CSV: BOM, CRLF, quoting, Devanagari, rupees, totals, and no formula injection', () => {
    const csv = toCsv(sales);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe(
      'Date (BS),Date (AD),Invoice no.,Buyer,Buyer PAN,Total sales,Exempt sales,Export sales,Taxable sales (VAT),VAT,Excisable amount,Excise,Taxable sales (HST),HST,Amount for ESF,ESF,CBMS state',
    );
    expect(lines[1]).toBe('2083.08.22,2026-12-08,INV-1,Ram Traders,987654321,5837.74,294.34,0.00,4905.66,637.74,0.00,0.00,0.00,0.00,0.00,0.00,SYNCED');
    expect(lines[2]).toContain(',"Sharma, ""Hari"" & Sons",');
    expect(lines[3]).toContain(",'=1+2,");
    expect(lines[4]).toContain(',राम ट्रेडर्स,');
    expect(lines[5]).toMatch(/^"Total, 4 bill\(s\)",,,,,12193\.74,/);
    expect(lines[6]).toBe('');
    expect(toCsv(sales, { bom: false, totals: false }).split('\r\n')).toHaveLength(6);
  });

  it('JSON: rupee numbers, fixed key order', () => {
    const json = JSON.parse(toJson(sales));
    expect(json.report).toBe('sales-book');
    expect(json.rows[0]).toMatchObject({ invoiceNumber: 'INV-1', totalSales: 5837.74, vat: 637.74 });
    expect(Object.keys(json.rows[0])).toEqual(sales.columns.map((c) => c.key));
    expect(json.totals.totalSales).toBe(12193.74);
  });

  it('XLSX: a valid package with one sheet per report, typed cells and bold totals', async () => {
    const reports = [sales, await creditNoteBook(storage, { fiscalYear: FY }), await syncReport(storage, { fiscalYear: FY })];
    const files = unzip(toXlsx(reports));
    expect([...files.keys()]).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
      'xl/worksheets/sheet3.xml',
    ]);
    expect(files.get('xl/workbook.xml')).toContain('<sheet name="Sales Book" sheetId="1" r:id="rId1"/><sheet name="Credit Note Book" sheetId="2" r:id="rId2"/><sheet name="Sync Report" sheetId="3" r:id="rId3"/>');
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<c r="A1" s="1" t="inlineStr"><is><t>Sales Book (बिक्री खाता)</t></is></c>');
    expect(sheet).toContain('<pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>');
    expect(sheet).toContain('<c r="F4" s="4"><v>5837.74</v></c>');
    expect(sheet).toContain('<t>Sharma, &quot;Hari&quot; &amp; Sons</t>');
    expect(sheet).toContain('<c r="D6" s="0" t="inlineStr"><is><t>=1+2</t></is></c>'); // text, never a formula
    expect(sheet).not.toContain('<f>');
    expect(sheet).toContain('<c r="F8" s="7"><v>12193.74</v></c>'); // bold totals
    expect(files.get('xl/worksheets/sheet3.xml')).toContain('<c r="C4" s="5"><v>0</v></c>'); // counts
  });

  it('XLSX: the same reports always give the same bytes', async () => {
    const again = await salesBook(storage, { fiscalYear: FY });
    expect(Buffer.from(toXlsx(again)).equals(Buffer.from(toXlsx(sales)))).toBe(true);
    expect(toCsv(again)).toBe(toCsv(sales));
    expect(toJson(again)).toBe(toJson(sales));
  });

  it('XLSX writer refuses invalid or duplicate sheet names', () => {
    const sheet = { name: 'A', columns: [{ header: 'x', type: 'text' as const, width: 5 }], rows: [] };
    expect(() => writeXlsx([{ ...sheet, name: 'a/b' }])).toThrow(RangeError);
    expect(() => writeXlsx([{ ...sheet, name: 'x'.repeat(32) }])).toThrow(RangeError);
    expect(() => writeXlsx([sheet, { ...sheet, name: 'a' }])).toThrow(/unique/);
    expect(() => writeXlsx([])).toThrow(RangeError);
  });

  it('our CRC-32 matches Node\'s', () => {
    for (const text of ['', 'a', 'राम ट्रेडर्स', 'x'.repeat(10_000)]) {
      const data = new TextEncoder().encode(text);
      expect(crc32(data)).toBe(nodeCrc32(data));
    }
  });
});

const nodeSqlite = await import('node:sqlite').catch(() => undefined);

describe.runIf(nodeSqlite)('same data on another adapter', () => {
  it('SQLite gives byte-identical books', async () => {
    mock.reset();
    const sqlite = sqliteAdapter({ database: new nodeSqlite!.DatabaseSync(':memory:') as unknown as SqliteDatabase });
    await buildYear(sqlite);
    const memory = await salesBook(storage, { fiscalYear: FY });
    const onSqlite = await salesBook(sqlite, { fiscalYear: FY });
    expect(toCsv(onSqlite)).toBe(toCsv(memory));
    expect(Buffer.from(toXlsx(await syncReport(sqlite, { fiscalYear: FY }))).equals(Buffer.from(toXlsx(await syncReport(storage, { fiscalYear: FY }))))).toBe(true);
  });
});

describe('IRD upload Excel', () => {
  it('is a stub until the official template is available', () => {
    expect(() => irdUploadWorkbook()).toThrow(NotImplementedError);
    try {
      irdUploadWorkbook();
    } catch (error) {
      expect((error as NotImplementedError).code).toBe('NOT_IMPLEMENTED');
      expect((error as Error).message).toMatch(/official IRD template/);
    }
  });
});
