# @nepalkit/cbms-core

> **Beta: not yet verified against the IRD sandbox.**

The pure logic of the CBMS SDK: no network, no database, so it also runs in a browser (for a live
tax preview in a POS screen). Its only dependency is zod. Unofficial.

- **Money** in paisa integers, rounding half-up per line, discounts spread by value with the
  remainder on the last line (`multiplyRound`, `allocate`, `formatRupees`).
- **Tax buckets** for VAT, exempt, export, excise + VAT, HST and ESF (`computeInvoice`), from a dated
  rate table (`DEFAULT_RATES`: VAT 13%; set HST and ESF yourself).
- **Bikram Sambat dates** without time-zone bugs: `bsDateOf(date)`, `fiscalYearOf(bs)` (`"2083.084"`),
  `formatBillDates(record)` (BS, AD and time in Nepal). The bundled calendar covers BS 2000 to 2083;
  add newer years with `extendCalendar({ 2084: [...] })`.
- **Validation** with clear issues (`parseInvoiceInput`, `prepareInvoice`, `prepareCreditNote`).
- **The CBMS payloads** exactly as the IRD's API expects them (`buildBillPayload`, `toWireBill`), and
  the payload hash used to catch edited bills.
- **The storage contract** (`CbmsStorage`) adapters implement, and the typed errors.

```ts
import { computeInvoice, DEFAULT_RATES, rateFor, formatRupees } from '@nepalkit/cbms-core';

const c = computeInvoice([{ name: 'Rice', qty: 2, unitPrice: 2500_00, tax: 'VAT' }], 0, rateFor(DEFAULT_RATES, '2026-12-08'));
formatRupees(c.grandTotal); // "5650.00"
```

Node `>=20.19.0`. See the [docs](../../docs/README.md). Private, not published yet. MIT.
