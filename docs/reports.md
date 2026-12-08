# Reports

`@cbms-local/ird-reports` builds the books from the SDK's stored bills, and from entries your app
passes in for purchases and debit notes. Every report is a `Report` (columns, rows, totals; money in
paisa) that you can turn into JSON, CSV or XLSX.

## From the outbox

```ts
import { creditNoteBook, salesBook, syncReport } from '@cbms-local/ird-reports';

const sales = await salesBook(storage, { fiscalYear: '2083.084' });           // whole year
const mangsir = await salesBook(storage, { fiscalYear: '2083.084', month: 8 }); // one BS month
const credit = await creditNoteBook(storage, { fiscalYear: '2083.084' });
const sync = await syncReport(storage, { fiscalYear: '2083.084' });
```

- **Sales Book (बिक्री खाता):** each bill in issue order with BS and AD dates, number, buyer and PAN,
  every IRD amount field exactly as sent, and its CBMS state.
- **Credit Note Book:** each return with its invoice, buyer, reason and amounts.
- **Sync report:** for each BS month of the fiscal year (with its AD dates), bills and credit notes
  issued against those in CBMS, waiting, failed and rejected, and the amounts. Compare it with the
  CBMS portal's "Sales Register Sync" report.

## From your app's data

```ts
import { purchaseBook, debitNoteBook } from '@cbms-local/ird-reports';

const purchases = await purchaseBook(
  [
    { bsDate: '2083.09.21', billNumber: 'S-77', supplierName: 'Kathmandu Wholesale', supplierPan: '123456789', taxablePurchase: 100000, vat: 13000 },
    { date: new Date(), billNumber: 'IMP-9', supplierName: 'Overseas Ltd', customsDeclarationNumber: 'BRT-2083-0042', taxableImport: 500000, importVat: 65000 },
  ],
  { fiscalYear: '2083.084', shopPan: '999999999' },
);
```

Purchase entries carry exempt, taxable with VAT, imports with VAT, and capital goods with VAT; debit
note entries carry exempt, taxable and VAT, a reason and the supplier bill they adjust. Each entry
needs `date` (an instant; its Nepal date is used) or `bsDate`. Entries are checked first (PANs,
whole-paisa amounts, a given total equal to its parts, no bill or note twice) and every problem is
reported at once with its index. Entries outside the fiscal year or month are left out, so you can
pass a whole ledger, an array or an async iterable.

## Formats

```ts
import { toCsv, toJson, toXlsx } from '@cbms-local/ird-reports';
fs.writeFileSync('sales.csv', toCsv(sales));
fs.writeFileSync('books.xlsx', toXlsx([sales, purchases, credit, sync]));
```

| Format | Details |
|:-|:-|
| JSON | money as rupee numbers (5837.74), fixed key order |
| CSV | RFC 4180, CRLF, UTF-8 BOM so Excel shows Devanagari, text that starts like a formula is prefixed with `'` |
| XLSX | one sheet per report, title and period on top, header frozen, money as numbers with `#,##0.00`, totals in bold; text cells are never formulas |

The same data always gives byte-identical files, whichever storage adapter it came from.

## Not built: the IRD upload Excel

The IRD portal's register upload needs its official template, matched exactly.
`irdUploadWorkbook()` throws `NotImplementedError` until that template is available.
