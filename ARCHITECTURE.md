# ird-cbms — Architecture

Open-source Node.js / TypeScript SDK for Nepal's **IRD Central Billing Monitoring System (CBMS)**.
It sends every sales invoice and credit note to the IRD in real time, keeps them safe when the
internet is down, and produces the statutory books the IRD expects.

> **Legend used in this doc**
> ✅ = taken from the IRD's published CBMS API spec
> ⚠️ = not defined in the spec — **confirm against the IRD sandbox before relying on it**

## 1. Goals and non-goals

### Goals

1. **Never lose a bill.** Every invoice is saved locally first, then synced. Network failure never blocks the shop.
2. **Never send a wrong bill.** Validate and compute tax buckets before anything leaves the machine.
3. **Exactly-once on the IRD side.** Retries are safe (duplicate = success, not error).
4. **Drop-in for any Node backend.** Express, Fastify, NestJS, plain scripts, Electron desktop POS.
5. **Storage-agnostic.** Memory, SQLite, MongoDB, PostgreSQL via adapters.
6. **Multi-tenant ready.** One server can sync bills for many businesses (SaaS billing).
7. **Statutory reports.** Sales Book, Purchase Book, Credit Note Book, Debit Note Book, IRD upload Excel.

### Non-goals (the host app's job, not the SDK's)

- Building the POS / invoice UI.
- Printing (the SDK gives print-copy helpers, not a printer driver).
- Getting the host software **IRD-approved** — the SDK helps, but approval is for the whole product.
- Accounting (ledgers, journals). Only what CBMS and the IRD books need.

## 2. Where it sits

```
┌──────────────────────────────────────────────────────────────┐
│  Host app (POS / e-commerce / ERP / your billing software)   │
│                                                              │
│   createInvoice()  ──►  @cbms-local/cbms                     │
│                         ┌────────────────────────────────┐   │
│                         │ 1. validate + compute buckets  │   │
│                         │ 2. assign BS date / FY         │   │
│                         │ 3. write to OUTBOX (storage)   │◄──┼── returns immediately
│                         │ 4. sync worker sends to IRD    │   │
│                         └───────────────┬────────────────┘   │
└─────────────────────────────────────────┼────────────────────┘
                                          │ HTTPS POST (JSON)
                                          ▼
                         ┌────────────────────────────────┐
                         │  IRD CBMS                       │
                         │  /api/bill      (sales)    ✅   │
                         │  /api/billreturn (returns) ✅   │
                         └────────────────────────────────┘
```

The core rule: **write locally first, sync second** (the outbox pattern).
The shop's billing flow never waits on the IRD.

## 3. Repository layout (monorepo)

```
nepal-dev-kit/                     (or standalone ird-cbms/)
├─ packages/
│  ├─ cbms-core/          # pure logic, zero I/O
│  │   ├─ money.ts        # paisa integer math, rounding
│  │   ├─ buckets.ts      # line items → tax buckets
│  │   ├─ bsdate.ts       # AD ↔ BS, fiscal year (wraps a BS library)
│  │   ├─ validate.ts     # zod schemas + business rules
│  │   ├─ mapper.ts       # internal model → CBMS JSON payload
│  │   └─ errors.ts       # typed error classes
│  ├─ cbms-client/        # thin HTTP client for the 2 endpoints
│  ├─ cbms-sync/          # outbox, worker, retry, ordering, events
│  ├─ cbms-adapters/
│  │   ├─ memory/         # tests and demos
│  │   ├─ sqlite/         # desktop / offline POS
│  │   ├─ mongodb/        # default for Node/Express/Mongo apps
│  │   └─ postgres/
│  ├─ ird-reports/        # sales/purchase/credit/debit books, Excel export
│  ├─ cbms-cli/           # `cbms test-login`, `cbms sync`, `cbms status`
│  └─ cbms-mock-server/   # fake IRD server that returns every response code
├─ examples/
│  ├─ express-pos/
│  └─ electron-offline-pos/
├─ docs/
└─ ARCHITECTURE.md
```

**Why split `core` from everything else:** core has no network and no database, so it is
easy to unit-test exhaustively, and it can also run in the browser (e.g. live tax preview in a POS UI).

## 4. Public API (what developers see)

```ts
import { Cbms } from "@cbms-local/cbms";
import { mongoAdapter } from "@cbms-local/cbms-adapters/mongodb";

const cbms = new Cbms({
  env: "sandbox", // "sandbox" | "live"
  storage: mongoAdapter({ db }),
  credentials: {
    // per tenant, see §12
    username: process.env.CBMS_USER!,
    password: process.env.CBMS_PASS!,
    sellerPan: "123456789",
  },
  sync: { mode: "background", intervalMs: 5_000 },
});

// 1) Issue a sale — returns at once, sync happens in background
const bill = await cbms.issueInvoice({
  invoiceNumber: "INV-82/83-000123",
  issuedAt: new Date(), // SDK converts to BS + fiscal year
  buyer: { name: "Ram Traders", pan: "987654321" }, // pan optional for walk-in
  lines: [
    { name: "Rice 25kg", qty: 2, unitPrice: 2500_00, tax: "VAT" }, // paisa
    { name: "Vegetables", qty: 1, unitPrice: 300_00, tax: "EXEMPT" },
  ],
  discount: 100_00,
});

// 2) Return / credit note
await cbms.issueCreditNote({
  creditNoteNumber: "CN-82/83-000007",
  refInvoiceNumber: "INV-82/83-000123",
  reason: "Damaged item",
  lines: [{ name: "Rice 25kg", qty: 1, unitPrice: 2500_00, tax: "VAT" }],
});

// 3) Observe
cbms.on("synced", (b) => console.log("IRD ok", b.number));
cbms.on("failed", (b, err) => alert(err.code));
cbms.on("authFailed", () => notifyOwner("IRD password changed?"));

const status = await cbms.status(); // { pending, failed, synced, lastSyncAt }
```

## 5. Data model

### 5.1 Internal invoice (what the host app gives us)

```ts
type TaxKind =
  | "VAT" // 13% (rate is config, not hard-coded)
  | "EXEMPT" // tax_exempted_sales
  | "EXPORT" // zero-rated, export_sales
  | "EXCISE_VAT" // excise first, then VAT on (price + excise) ⚠️ confirm order
  | "HST" // Health Service Tax
  | "ESF"; // Education Service Fee

interface InvoiceLine {
  name: string;
  qty: number;
  unitPrice: Paisa; // integer, never float
  discount?: Paisa;
  tax: TaxKind;
  exciseRate?: number; // only for EXCISE_VAT
}

interface InvoiceInput {
  invoiceNumber: string;
  issuedAt: Date; // AD; SDK derives BS date + fiscal year
  buyer: { name: string; pan?: string };
  lines: InvoiceLine[];
  discount?: Paisa; // invoice-level, spread across lines pro-rata
  tenantId?: string; // for multi-tenant mode
}
```

### 5.2 CBMS payload (what goes to the IRD) ✅

**Bill — `POST /api/bill`**

| Field                | Type     | Source                                          |
|-|-|-|
| `username`           | string   | credentials                                     |
| `password`           | string   | credentials                                     |
| `seller_pan`         | string   | credentials                                     |
| `buyer_pan`          | string   | `buyer.pan` ⚠️ value for walk-in buyer          |
| `fiscal_year`        | string   | derived, e.g. `2082.083` ⚠️ format              |
| `buyer_name`         | string   | `buyer.name`                                    |
| `invoice_number`     | string   | input                                           |
| `invoice_date`       | string   | derived BS, e.g. `2082.08.22` ⚠️ format         |
| `total_sales`        | double   | computed ⚠️ incl. or excl. tax                  |
| `taxable_sales_vat`  | double   | bucket                                          |
| `vat`                | double   | bucket                                          |
| `excisable_amount`   | double   | bucket                                          |
| `excise`             | double   | bucket                                          |
| `taxable_sales_hst`  | double   | bucket                                          |
| `hst`                | double   | bucket                                          |
| `amount_for_esf`     | double   | bucket                                          |
| `esf`                | double   | bucket                                          |
| `export_sales`       | double   | bucket                                          |
| `tax_exempted_sales` | double   | bucket                                          |
| `isrealtime`         | bool     | `true` if sent within N min of issue ⚠️ meaning |
| `datetimeClient`     | DateTime | send time, Nepal tz                             |

**Bill return — `POST /api/billreturn`**
Same as above, except `invoice_number` / `invoice_date` are replaced by:
`ref_invoice_number`, `credit_note_number`, `credit_note_date`, `reason_for_return`.

### 5.3 Local record (stored in the outbox)

```ts
interface OutboxRecord {
  id: string; // ULID, sortable by time
  tenantId: string;
  kind: "BILL" | "RETURN";
  number: string; // invoice or credit note number
  refNumber?: string; // for RETURN: original invoice
  payload: CbmsPayload; // frozen at issue time, never recomputed
  payloadHash: string; // sha256, detects accidental edits
  state: SyncState; // see §10
  attempts: number;
  nextAttemptAt: Date;
  lastResponseCode?: number;
  lastError?: string;
  issuedAt: Date;
  syncedAt?: Date;
  printCount: number; // for "Copy of original – n"
}
```

**The payload is frozen at issue time.** It is never rebuilt later, so a VAT rate change or a
code change cannot silently alter a bill that was already printed.

## 6. Money and tax buckets (`cbms-core/money.ts`, `buckets.ts`)

### Rules

- All amounts are **integers in paisa** internally. Convert to rupees (2 decimals) only in the mapper.
- Rounding: **half-up to 2 decimals, per line**, then sum. One rounding mode everywhere.
- Invoice-level discount is spread across lines by value (pro-rata), and the last line absorbs the
  remainder so totals match to the paisa.
- Discount is applied **before** VAT.
- Rates come from a **dated rate table**, not constants:

```ts
const rates = [
  { from: "2000-01-01", vat: 0.13 /* , esf: ..., hst: ... */ },
  // add a row when the budget changes a rate
];
```

### Bucketing algorithm

```
for each line:
  net = qty * unitPrice − lineDiscount − share(invoiceDiscount)
  switch tax:
    VAT        → taxable_sales_vat += net ; vat += round(net * vatRate)
    EXEMPT     → tax_exempted_sales += net
    EXPORT     → export_sales += net
    EXCISE_VAT → excisable_amount += net ; excise += round(net * exciseRate)
                 taxable_sales_vat += net + excise ; vat += round((net+excise) * vatRate)  ⚠️
    HST        → taxable_sales_hst += net ; hst += round(net * hstRate)
    ESF        → amount_for_esf += net ; esf += round(net * esfRate)
total_sales = Σ buckets (+ taxes?)  ⚠️ confirm in sandbox
```

### Invariants (checked by tests and at runtime)

- No negative bucket.
- `total_sales` equals the documented formula exactly.
- Recomputing the same input always gives byte-identical output.

## 7. Dates and fiscal year (`cbms-core/bsdate.ts`)

- Nepal time is **UTC+05:45**. Convert `issuedAt` to Asia/Kathmandu **before** converting to BS.
  A bill at 23:59 Nepal time must not get tomorrow's date because the server is in UTC.
- BS month lengths come from a **lookup table**, not a formula. Wrap a maintained BS library
  behind our own interface so it can be swapped:

```ts
interface BsCalendar {
  toBs(date: Date): { y: number; m: number; d: number };
  toAd(bs: { y: number; m: number; d: number }): Date;
  supportedRange(): { from: string; to: string };
}
```

- Throw `BsOutOfRangeError` if a date is outside the table. Never guess.
- Fiscal year starts on **Shrawan 1** (BS month 4).

```
BS month >= 4  → FY = `${y}.${(y+1) % 1000}`   e.g. 2082-08-22 → "2082.083"
BS month <  4  → FY = `${y-1}.${y % 1000}`     e.g. 2083-02-10 → "2082.083"
```

⚠️ The spec's sample shows `2073.074`; confirm zero-padding and separators in the sandbox.

- Date string format: `YYYY.MM.DD` ⚠️ (the sample is `2074.07.06`; confirm zero-padding).

## 8. Validation (`cbms-core/validate.ts`)

Validation runs **before** the bill is written to the outbox. A bill that fails here is rejected
to the host app synchronously with a clear error. It never reaches the queue.

| Check             | Rule                                                                                |
|-|-|
| Seller PAN        | 9 digits                                                                            |
| Buyer PAN         | 9 digits if present; required if amount ≥ threshold ⚠️                              |
| Buyer name        | non-empty, trimmed, UTF-8 (Devanagari allowed), max length ⚠️                       |
| Invoice number    | non-empty, unique per tenant + fiscal year                                          |
| Lines             | at least 1; qty > 0; unitPrice ≥ 0                                                  |
| Total             | > 0 (zero-value bill policy ⚠️)                                                     |
| Date              | not in the future; inside BS table range                                            |
| Credit note       | `refInvoiceNumber` must exist locally; returned qty ≤ remaining qty on the original |
| Credit note total | ≤ original invoice total minus earlier returns                                      |

Uniqueness is enforced by a **unique index in storage** (tenantId + fiscalYear + number), not just
by an in-memory check, so two POS counters cannot race.

## 9. HTTP client (`cbms-client`)

### Endpoints ✅

| Env     | Bill                                                                          | Return                                    |
|-|-|-|
| live    | `https://cbapi.ird.gov.np/api/bill`                                           | `https://cbapi.ird.gov.np/api/billreturn` |
| sandbox | ⚠️ confirm (spec ships test creds `Test_CBMS` / `test@321` / PAN `999999999`) | ⚠️                                        |

- HTTPS only. Ignore old forum posts that use a plain-HTTP IP address.
- Timeout: 15 s connect + read (configurable).
- Keep-alive agent, max N concurrent requests per tenant (default 2).
- The client is dumb: one request in, one typed result out. All retry logic lives in `cbms-sync`.

### Response code mapping ✅

| Code                          | Bill endpoint       | Return endpoint                            | SDK result                                           | Retry?                                  |
|-|-|-|-|-|
| 200                           | success             | success                                    | `Synced`                                             | —                                       |
| 100                           | credentials wrong   | credentials wrong                          | `AuthError` → pause tenant                           | no, until creds updated                 |
| 101                           | bill already exists | bill does not exist ⚠️ conflicting in docs | bill: `Synced` (duplicate) · return: `NeedsOriginal` | bill: no · return: after original syncs |
| 102                           | error saving        | error saving                               | `DataError`                                          | no — needs human fix                    |
| 103                           | unknown exception   | unknown exception                          | `TransientError`                                     | yes, with backoff, max N                |
| 104                           | model invalid       | model invalid                              | `DataError`                                          | no                                      |
| 105                           | —                   | original bill missing                      | `NeedsOriginal`                                      | after original syncs                    |
| network error / timeout / 5xx | —                   | —                                          | `TransientError`                                     | yes                                     |

**Duplicate = success.** If a request reached the IRD but the response was lost, the retry gets 101. That bill is in CBMS, so we mark it synced. This is what makes retries safe.

## 10. Sync engine (`cbms-sync`)

### 10.1 State machine

```
            issue()
               │
               ▼
          ┌─────────┐   send ok / 101 dup   ┌────────┐
          │ PENDING │ ─────────────────────► │ SYNCED │  (terminal)
          └────┬────┘                        └────────┘
               │ transient error
               ▼
          ┌─────────┐  backoff elapsed
          │ RETRYING│ ──────────► (back to send)
          └────┬────┘
               │ attempts > max
               ▼
          ┌─────────┐
          │ FAILED  │  needs human → `cbms retry <id>`
          └─────────┘

  RETURN whose original is not SYNCED  → WAITING_ORIGINAL → PENDING when original syncs
  Any record of a tenant with AuthError → PAUSED_AUTH → PENDING when creds updated
  Data error (102/104)                  → REJECTED (terminal until manual fix)
```

### 10.2 Ordering

- Per tenant, send in **issue order** (ULID order).
- A RETURN is never sent before its original BILL is `SYNCED`.
- One slow bill must not block everything: only RETURNs wait on their own original;
  other BILLs keep flowing.

### 10.3 Retry policy

- Exponential backoff with jitter: 5 s, 15 s, 1 m, 5 m, 15 m, then every 30 m.
- Max attempts default 50 (≈ a day), then `FAILED` + event.
- Pause the whole tenant on `AuthError`. Retrying with a wrong password could get the account locked.

### 10.4 Offline mode

- If the device is offline, records stay `PENDING`; the worker checks connectivity before sending.
- `isrealtime`: `true` if sent within `realtimeWindowMs` (default 5 min) of `issuedAt`, else `false`. ⚠️
- On reconnect, the backlog drains in order, rate-limited.

### 10.5 Worker modes

| Mode         | Use                                                                      |
|-|-|
| `inline`     | send during `issueInvoice()` (still writes outbox first); simplest       |
| `background` | interval worker in the same process (default)                            |
| `external`   | host app calls `cbms.syncOnce()` from its own cron / queue (BullMQ etc.) |

### 10.6 Concurrency and locks

- A record is **leased** before sending (`leaseUntil` field), so two workers or two app instances
  never send the same bill at once. Leases expire if a worker crashes.

## 11. Storage adapters (`cbms-adapters`)

```ts
interface CbmsStorage {
  insert(rec: OutboxRecord): Promise<void>; // must enforce unique (tenant, fy, kind, number)
  get(id: string): Promise<OutboxRecord | null>;
  findByNumber(
    tenantId: string,
    fy: string,
    number: string,
  ): Promise<OutboxRecord | null>;
  leaseNext(
    tenantId: string,
    now: Date,
    leaseMs: number,
    limit: number,
  ): Promise<OutboxRecord[]>;
  update(
    id: string,
    patch: Partial<OutboxRecord>,
    expectedVersion: number,
  ): Promise<void>;
  counts(tenantId: string): Promise<Record<SyncState, number>>;
  listForReport(
    tenantId: string,
    fy: string,
    month?: number,
  ): AsyncIterable<OutboxRecord>;
  appendAudit(entry: AuditEntry): Promise<void>; // append-only
}
```

- Optimistic locking via `version` field on every update.
- **No delete method on purpose.** Bills are never deleted.
- Adapters ship with a shared conformance test suite: every adapter must pass the same tests.

| Adapter  | Notes                                                |
|-|-|
| memory   | tests only                                           |
| sqlite   | offline desktop POS (Electron); WAL mode             |
| mongodb  | unique compound index; `findOneAndUpdate` for leases |
| postgres | `SELECT … FOR UPDATE SKIP LOCKED` for leases         |

## 12. Credentials and security

- CBMS uses the taxpayer's **own IRD login** (username + password + PAN). ✅
  If they change their IRD password, the API calls must use the new one. ✅
- Credentials are provided through a **resolver**, not stored by the SDK:

```ts
credentials: async (tenantId) => vault.get(tenantId); // host app decides storage
```

- Host-app guidance: encrypt at rest (AES-256-GCM, key from env / KMS), never in the repo.
- **Redaction:** the logger strips `password` (and optionally `username`) from every log line,
  error message and event payload. Tested explicitly.
- Payload hash (`sha256`) is stored so tampering with a stored bill is detectable.
- Data residency: IRD rules require cloud billing servers to be in Nepal. ⚠️
  The SDK cannot enforce this; the README must say so clearly.

## 13. Events, logging, observability

### Events

| Event        | When                                                |
|-|-|
| `issued`     | bill written to outbox                              |
| `synced`     | 200 or duplicate 101                                |
| `retrying`   | transient error, next attempt scheduled             |
| `failed`     | max attempts reached                                |
| `rejected`   | data error 102/104                                  |
| `authFailed` | code 100, tenant paused                             |
| `backlog`    | pending count > threshold or oldest pending > N min |

### Logging

- Pluggable logger (`pino`-compatible interface). Default: silent.
- Every log line carries `tenantId`, `recordId`, `number`, `attempt`.

### Health

- `cbms.status()` → counts per state, oldest pending age, last success time.
- `cbms.health()` → `ok | degraded | down`, for the host app's `/health` endpoint.

## 14. Error taxonomy (`cbms-core/errors.ts`)

```
CbmsError
├─ ValidationError        (thrown synchronously from issue*, never queued)
│   ├─ InvalidPanError
│   ├─ DuplicateNumberError
│   ├─ ReturnExceedsOriginalError
│   └─ BsOutOfRangeError
├─ AuthError              (100)
├─ DataError              (102, 104)
├─ NeedsOriginalError     (105, return-side 101)
├─ TransientError         (103, network, timeout, 5xx)
└─ ConfigError
```

Each error has `code`, `retryable: boolean`, `irdCode?: number`, and a human message in
English (Nepali messages optional, later).

## 15. Reports (`ird-reports`)

Built from the same outbox data plus purchase records the host app supplies.

| Report                    | Content                                                                                                                                        |
|-|-|
| Sales Book (बिक्री खाता)  | all bills per month, with buyer PAN and buckets                                                                                                |
| Purchase Book (खरिद खाता) | host app supplies purchase entries                                                                                                             |
| Credit Note Book          | all returns                                                                                                                                    |
| Debit Note Book           | host app supplies                                                                                                                              |
| Sync report               | bills issued vs synced vs failed, per month — for reconciling with the CBMS portal's "Sales Register Sync" report                              |
| IRD upload Excel          | monthly purchase/sales register in the IRD's prescribed Excel format ⚠️ download the current template from the IRD portal and match it exactly |

- Output: JSON, CSV, XLSX (via `exceljs`).
- Every report is reproducible: same data → same file (stable sort, fixed column order).
- Dates shown in both BS and AD.

## 16. Compliance helpers for the host app

Things the IRD usually checks during software approval (⚠️ confirm against the current e-billing directive).
The SDK provides helpers; the host app must actually use them.

| Requirement                            | SDK helper                                                                |
|-|-|
| Bills cannot be deleted or edited      | no delete API; payload frozen; edits = credit note + new bill             |
| Audit trail of who did what            | `appendAudit()` called on every issue / print / retry / credential change |
| Reprints marked "Copy of original – n" | `cbms.markPrinted(id)` returns the label and increments `printCount`      |
| BS + AD dates on bill                  | `formatBillDates(record)`                                                 |
| Statutory books                        | `ird-reports`                                                             |
| Sequential numbering per FY            | `numbering.next(tenantId, series)` helper with storage-backed counter     |

## 17. Multi-tenant (SaaS) mode

- Every record carries `tenantId`. Every query is scoped by it.
- Credentials resolved per tenant (§12).
- Per-tenant concurrency limit and per-tenant pause on `AuthError`, so one bad tenant never blocks the others.
- Fair scheduling: the worker round-robins tenants instead of draining one tenant's backlog first.

## 18. Testing strategy

| Layer       | How                                                                                                                                            |
|-|-|
| core        | Unit tests + **golden files**: fixed inputs → exact expected CBMS JSON. Property tests (fast-check) for money/rounding invariants.             |
| bsdate      | Table tests across FY boundaries (Ashad end → Shrawan 1), year ends, midnight Nepal vs UTC.                                                    |
| client      | Against `cbms-mock-server`, which can be told to return 100–105, time out, or drop the response after saving (to test duplicate-101 handling). |
| sync        | Chaos tests: kill the worker mid-send, two workers at once, network flapping, return before original.                                          |
| adapters    | One shared conformance suite run against every adapter.                                                                                        |
| integration | Opt-in tests against the real IRD sandbox with the public test credentials. Never in default CI.                                               |
| security    | Assert no password appears in any log, error or event across the whole test run.                                                               |

## 19. Configuration reference

```ts
interface CbmsConfig {
  env: "sandbox" | "live";
  baseUrl?: string; // override for mock server
  storage: CbmsStorage;
  credentials: Credentials | ((tenantId: string) => Promise<Credentials>);
  rates?: RateTable; // defaults to built-in dated table
  calendar?: BsCalendar; // defaults to bundled implementation
  sync?: {
    mode?: "inline" | "background" | "external";
    intervalMs?: number; // default 5000
    maxAttempts?: number; // default 50
    concurrencyPerTenant?: number; // default 2
    realtimeWindowMs?: number; // default 300000
    leaseMs?: number; // default 60000
  };
  http?: { timeoutMs?: number };
  logger?: Logger;
}
```

## 20. Tooling

| Concern      | Choice                                        |
|-|-|
| Language     | TypeScript, strict mode                       |
| Build        | `tsup` → ESM + CJS + `.d.ts`                  |
| Tests        | `vitest`, `fast-check`                        |
| Validation   | `zod`                                         |
| HTTP         | native `fetch` (Node 18+) with `undici` agent |
| Excel        | `exceljs` (only in `ird-reports`)             |
| Releases     | `changesets`, semver, GitHub Actions          |
| Node support | 20.19+, 22, 24 and newer. 18 is dropped. The SQLite adapter package needs `node:sqlite` without a flag: `^22.13.0 \|\| >=23.4.0` |
| License      | MIT                                           |

Core package has **zero runtime dependencies** except `zod` and the BS calendar.

## 21. Milestones

| #   | Deliverable                                          | Done when                                                                                            |
|-|-|-|
| M0  | Sandbox spike                                        | One bill and one return accepted by the IRD sandbox using raw `fetch`. All ⚠️ items in §22 answered. |
| M1  | `cbms-core`                                          | Buckets, money, BS dates, validation, mapper; golden tests green.                                    |
| M2  | `cbms-client` + mock server                          | Every response code handled and tested.                                                              |
| M3  | `cbms-sync` + memory & MongoDB adapters              | Outbox, retry, ordering, leases, events; chaos tests green.                                          |
| M4  | CLI + Express example                                | `cbms test-login`, `cbms status`, `cbms retry`; example POS works end to end on sandbox.             |
| M5  | `ird-reports`                                        | Sales/purchase/credit books + IRD Excel matching the current template.                               |
| M6  | SQLite + Postgres adapters, Electron offline example | Conformance suite green on all adapters.                                                             |
| M7  | v1.0 publish                                         | Docs site, README in English + Nepali summary.                                                       |

**M0 comes first on purpose.** Every ⚠️ in this doc is a guess until the sandbox confirms it.

## 22. Open questions — answer in M0 (sandbox spike)

1. Is `total_sales` before or after tax? What exact formula does the IRD validate?
2. Exact `fiscal_year` format (`2082.083`? `2082/083`?) and date zero-padding (`2082.08.02`?).
3. What to send in `buyer_pan` / `buyer_name` for a walk-in customer with no PAN.
4. What `isrealtime` actually changes on the IRD side, and the accepted delay for `false`.
5. Sandbox base URL — same host as live with test credentials, or a separate host?
6. Return endpoint: does 101 mean "bill does not exist" or "already exists"? (Docs conflict.)
7. Is a credit note number unique on its own, or per fiscal year?
8. Does the IRD accept a return in a later fiscal year than the original bill?
9. Excise + VAT ordering for `EXCISE_VAT` lines.
10. Any rate limit on the API.
11. Max lengths for `buyer_name`, `invoice_number`, `reason_for_return`.
12. Current IRD-approved Excel templates for the sales/purchase register upload.

## 23. References

- IRD CBMS API specification (fields, endpoints, response codes) — ird.gov.np
- IRD CBMS user guide (portal, "Sales Register Sync", register upload) — ird.gov.np
- IRD Electronic Billing Procedure 2074 (amended) and current e-billing directive — ird.gov.np
