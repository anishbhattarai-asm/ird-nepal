# @nepalkit/ird-reports

> **Beta: not yet verified against the IRD sandbox.**

The books a Nepali VAT-registered shop keeps, as JSON, CSV and XLSX, with BS and AD dates. Unofficial.

| Function | Data from |
|:-|:-|
| `salesBook(storage, { fiscalYear, month? })` | the SDK's outbox: every bill, buyer PAN, every IRD amount field, CBMS state |
| `creditNoteBook(storage, options)` | the outbox: every credit note with its invoice and reason |
| `syncReport(storage, { fiscalYear })` | the outbox: per BS month, issued against in CBMS (for the portal's "Sales Register Sync") |
| `purchaseBook(entries, options)` | your app's supplier bills (checked: dates, PANs, amounts, totals, duplicates) |
| `debitNoteBook(entries, options)` | your app's debit notes to suppliers |

```ts
import { salesBook, toCsv, toXlsx } from '@nepalkit/ird-reports';

const book = await salesBook(storage, { fiscalYear: '2083.084', month: 8 });
fs.writeFileSync('sales.csv', toCsv(book)); // UTF-8 BOM, RFC 4180, formula-like text neutralised
fs.writeFileSync('books.xlsx', toXlsx([book])); // one sheet per report, totals in bold
```

Amounts are summed in paisa; the same data always gives byte-identical files. The XLSX writer is built
in (no dependencies). **The IRD upload Excel is not built:** `irdUploadWorkbook()` throws until the
official template is available.

Node `>=20.19.0`. See [reports](../../docs/reports.md). Private, not published yet. MIT.
