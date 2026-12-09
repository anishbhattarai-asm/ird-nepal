# ird-cbms

[![npm version](https://img.shields.io/npm/v/@nepalkit/cbms)](https://www.npmjs.com/package/@nepalkit/cbms)
[![npm downloads](https://img.shields.io/npm/dm/@nepalkit/cbms)](https://www.npmjs.com/package/@nepalkit/cbms)
[![license](https://img.shields.io/npm/l/@nepalkit/cbms)](LICENSE)

TypeScript SDK for Nepal's IRD Central Billing Monitoring System (CBMS). Unofficial.
It sends every sales invoice and credit note to the IRD, keeps them safe while the internet
is down, and never blocks the shop: bills are validated, frozen and stored first, then synced.

Documentation: [docs/](docs/README.md) (start with [getting started](docs/getting-started.md)), a
[नेपाली सारांश](docs/ne.md), a README in each package, and the design in [ARCHITECTURE.md](ARCHITECTURE.md).

## Status

| Milestone | State |
|:-|:-|
| M0 sandbox spike | Script ready ([spike/m0-sandbox.mjs](spike/m0-sandbox.mjs)), **not run**: on hold until the IRD provides a sandbox URL |
| M1 `cbms-core` | Done |
| M2 `cbms-client` + mock server | Done |
| M3 `cbms-sync` + memory and MongoDB adapters | Done |
| M4 CLI + Express example | Done against the mock CBMS. "Works end to end on the sandbox" waits for M0 |
| M6 SQLite + Postgres adapters, Electron offline example | Done: both adapters pass the shared storage suite; the Electron example is tested under Node, its window not run here |
| M5 reports | Sales Book, Credit Note Book and sync report done. IRD upload Excel is a stub until the official template arrives |
| M7 release | 0.1.0-beta.0 on npm since 2026-12-09 (published by hand; later releases go through the release workflow with trusted publishing and provenance). Per-package READMEs, [docs/](docs/README.md), Nepali summary, changesets in beta pre mode, CI on Node 22 and 24 ([releasing](docs/releasing.md)) |

287 tests (`npm test`): golden payloads computed by hand, property tests for money and
tax buckets, every day of the BS calendar checked against three libraries, the client against
every response code, the storage conformance suite on memory and a real MongoDB, chaos tests
(lost replies, two workers, dead workers, offline, return before original), the calendar and
backlog warnings, and a test that
no password reaches any log line, event, error or stored record. The whole suite also passes
with the server clock in six time zones from UTC-11 to UTC+14.

## Packages

| Package | npm | What |
|:-|:-|:-|
| `@nepalkit/cbms` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms)](https://www.npmjs.com/package/@nepalkit/cbms) | Everything below in one import |
| `@nepalkit/cbms-core` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-core)](https://www.npmjs.com/package/@nepalkit/cbms-core) | Pure logic, no I/O: paisa math, tax buckets, BS dates, validation, payload mapping. Runs in browsers too |
| `@nepalkit/cbms-client` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-client)](https://www.npmjs.com/package/@nepalkit/cbms-client) | One request in, one typed result out, for `/api/bill` and `/api/billreturn` |
| `@nepalkit/cbms-sync` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-sync)](https://www.npmjs.com/package/@nepalkit/cbms-sync) | `Cbms` class: outbox, worker, retries, leases, events, audit |
| `@nepalkit/cbms-adapters` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-adapters)](https://www.npmjs.com/package/@nepalkit/cbms-adapters) | `/memory`, `/mongodb`, `/postgres`, and `/conformance` (the suite every adapter must pass) |
| `@nepalkit/cbms-adapter-sqlite` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-adapter-sqlite)](https://www.npmjs.com/package/@nepalkit/cbms-adapter-sqlite) | SQLite storage on Node's built-in `node:sqlite` |
| `@nepalkit/ird-reports` | [![npm version](https://img.shields.io/npm/v/@nepalkit/ird-reports)](https://www.npmjs.com/package/@nepalkit/ird-reports) | Sales, Purchase, Credit Note and Debit Note Books and the CBMS sync report, as JSON, CSV and XLSX |
| `@nepalkit/cbms-cli` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-cli)](https://www.npmjs.com/package/@nepalkit/cbms-cli) | The `cbms` command: test a login, status, list, show, sync, retry, resume, calendar |
| `@nepalkit/cbms-mock-server` | [![npm version](https://img.shields.io/npm/v/@nepalkit/cbms-mock-server)](https://www.npmjs.com/package/@nepalkit/cbms-mock-server) | Fake CBMS that stores bills like the real one and can be told to answer any code, hang, or drop the reply after saving |

All are on npm under `@nepalkit` at 0.1.0-beta.0: a beta, not yet verified against the IRD sandbox.
See [releasing](docs/releasing.md).

## Use

```ts
import { Cbms } from '@nepalkit/cbms';
import { mongoAdapter } from '@nepalkit/cbms-adapters/mongodb';

const cbms = new Cbms({
  env: 'live',
  storage: mongoAdapter({ db }),
  credentials: async (tenantId) => vault.get(tenantId), // or one { username, password, sellerPan }
});

const bill = await cbms.issueInvoice({
  invoiceNumber: 'INV-83/84-000123',
  issuedAt: new Date(),
  buyer: { name: 'Ram Traders', pan: '987654321' },
  lines: [
    { name: 'Rice 25kg', qty: 2, unitPrice: 2500_00, tax: 'VAT' }, // paisa
    { name: 'Vegetables', qty: 1, unitPrice: 300_00, tax: 'EXEMPT' },
  ],
  discount: 100_00,
});
// bill.payload is what the IRD gets: invoice_date "2083.08.22", fiscal_year "2083.084", total_sales 5837.74

cbms.on('synced', (r) => console.log('IRD ok', r.number));
cbms.on('authFailed', (tenantId) => notifyOwner(tenantId)); // then fix the password and call cbms.resumeTenant(tenantId)
cbms.on('backlog', (tenantId, status, reasons) => notifyOwner(tenantId, reasons)); // 'age' and/or 'count'
cbms.on('calendarExpiring', ({ lastSupportedBs, daysLeft }) => notifyOwner(lastSupportedBs, daysLeft));

// Or let the SDK number the bill: INV-83/84-000124, one sequence per tenant, series and fiscal year.
// The number is taken only after the bill passes validation, so a rejected bill leaves no gap.
const numbered = await cbms.issueInvoice({ issuedAt: new Date(), buyer, lines }, { series: 'INV' });
```

Bad input throws `ValidationError` and stores nothing. A taken number throws `DuplicateNumberError`.
Everything after storing (network, IRD errors) is the worker's job and shows up as events and states.

## Storage

| Adapter | For | Notes |
|:-|:-|:-|
| `/memory` | Tests and demos | Lost on restart |
| `/mongodb` | Node/Express apps on MongoDB | Unique index; leases with `findOneAndUpdate` |
| `@nepalkit/cbms-adapter-sqlite` | Offline desktop POS (Electron), one shop | Its own package because it needs a newer Node (below). `openSqlite(file)` uses Node's built-in `node:sqlite` (WAL); a better-sqlite3 Database also works. Leasing is one `UPDATE ... RETURNING`, safe across connections |
| `/postgres` | Servers, SaaS with many shops | Postgres 14+, a `pg` Pool. Leases with `FOR UPDATE SKIP LOCKED`. The database must be UTF8 (checked at startup) |

All four pass the same conformance suite ([conformance.ts](packages/cbms-adapters/src/conformance.ts)).
The SQL adapters keep every field that changes after issue in its own column and the frozen payload
as JSON, and their triggers refuse `DELETE` on bills and any change to audit entries, even from raw SQL.

```ts
import { openSqlite, sqliteAdapter } from '@nepalkit/cbms-adapter-sqlite';
const storage = sqliteAdapter({ database: await openSqlite('shop.db') });

import pg from 'pg';
import { postgresAdapter } from '@nepalkit/cbms-adapters/postgres';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', (err) => log.warn(err)); // pg raises this when the server drops an idle connection; unhandled, it crashes Node
const storage = postgresAdapter({ pool });
```

## Reports

```ts
import { creditNoteBook, salesBook, syncReport, toCsv, toJson, toXlsx } from '@nepalkit/ird-reports';

const sales = await salesBook(storage, { fiscalYear: '2083.084', month: 8 }); // month optional (BS, 8 = Mangsir)
fs.writeFileSync('sales.csv', toCsv(sales));
fs.writeFileSync('books.xlsx', toXlsx([sales, await creditNoteBook(storage, { fiscalYear: '2083.084' }), await syncReport(storage, { fiscalYear: '2083.084' })]));
```

| Report | Rows |
|:-|:-|
| Sales Book (बिक्री खाता) | Every bill in issue order: BS and AD date, number, buyer and PAN, every IRD amount field as sent to CBMS, CBMS state; totals |
| Credit Note Book | Every return: dates, credit note and invoice numbers, buyer, reason, amounts, state; totals |
| Purchase Book (खरिद खाता) | Your app passes its supplier bills: date (a `Date` or a BS string), bill and customs declaration numbers, supplier and PAN, exempt, taxable with VAT, imports with VAT, capital goods with VAT; totals |
| Debit Note Book | Your app passes its debit notes to suppliers: dates, number, supplier bill, reason, exempt, taxable and VAT; totals |
| Sync report | Each BS month of the fiscal year with its AD dates: bills and credit notes issued against in CBMS, waiting, failed, rejected, and the amounts. For reconciling with the CBMS portal's "Sales Register Sync" report |

Amounts are summed in paisa, so totals never drift. CSV is RFC 4180 with a UTF-8 BOM (Excel shows
Devanagari) and text that looks like a formula prefixed with `'`. XLSX has one sheet per report,
title and period on top, the header frozen and totals in bold; text cells are never formulas. The same
data always gives byte-identical files, whichever storage adapter it comes from.

**IRD upload Excel: not built.** `irdUploadWorkbook()` throws `NotImplementedError` until the official
template is available; it has to match that template exactly, so nothing is guessed
([TODO](packages/ird-reports/src/ird-upload.ts)).

Purchase and Debit Note entries are checked before anything is built: one of `date` or `bsDate`,
9-digit PANs, whole-paisa amounts, a given total must equal its parts, and no bill or note twice. Every
problem is reported at once with its index (`entries.4.supplierPan`). Entries outside the fiscal
year or month are left out, so you can pass a whole ledger.

```ts
const purchases = await purchaseBook(myPurchaseRows, { fiscalYear: '2083.084', shopPan: '999999999' });
```

## Example POS (web and desktop)

Two front ends for one POS ([pos-shared](examples/pos-shared): a transport-neutral service and the page):

- [express-pos](examples/express-pos): the POS over HTTP. `npm run demo`, then http://localhost:3000.
- [electron-offline-pos](examples/electron-offline-pos): a desktop app that keeps working offline, with
  bills in a local SQLite file and the page talking to the main process over IPC. See its README to run
  it (npm 11 needs `npm install-scripts approve electron` once).


`npm run demo` builds everything and starts the Express POS on
http://localhost:3000 with a mock CBMS in the same process, so nothing goes to the IRD. The page
issues bills, prints them (BS and AD dates; reprints marked "Copy of original - n"), returns whole
or partial bills, retries rejected ones, and has an "Internet to CBMS" switch to watch bills wait as
PENDING and then drain in order. Bills live in memory unless `MONGO_URL` is set. A non-local
`CBMS_URL` is refused unless `CBMS_ALLOW_REMOTE=1` and a real login (`CBMS_USER`, `CBMS_PASS`,
`CBMS_PAN`) are given. The API is in [service.mjs](examples/pos-shared/src/service.mjs).

## CLI

The `cbms` command (after `npm run build`) works on your app's own storage through a config module
whose default export is the `Cbms` config, plus an optional `close` export:

```js
// cbms.config.mjs
import { MongoClient } from 'mongodb';
import { mongoAdapter } from '@nepalkit/cbms-adapters/mongodb';
const client = await MongoClient.connect(process.env.MONGO_URL);
export default { env: 'live', storage: mongoAdapter({ db: client.db('shop') }), credentials: (t) => vault.get(t) };
export const close = () => client.close();
```

| Command | Does |
|:-|:-|
| `cbms status` | Counts per state, health, oldest unsynced bill, calendar days left. Exit 1 when down |
| `cbms list [--state FAILED,REJECTED]` | Bills in those states, with the last error |
| `cbms show <id>` | One bill: state, last IRD code, payload, audit trail |
| `cbms sync` | One sending pass, for cron. Exit 1 when CBMS did not answer |
| `cbms retry <id>`, `cbms retry --all` | Send FAILED or REJECTED bills again |
| `cbms resume` | After fixing the IRD password, un-pause the tenant |
| `cbms test-login --url <url>` | Check a login without storing anything (see below) |
| `cbms calendar` | When the BS table runs out (works without a config) |

`--tenant`, `--json`, `--actor` and `--verbose` work everywhere; `cbms help` lists everything. The
password is read only from the config or `$CBMS_PASS`, never from a flag.

**test-login is an assumption until M0.** It sends a credit note for an invoice that cannot exist,
with zero amounts. A wrong login should get code 100; a right one 105 (or 101), meaning CBMS refused
the return and stored nothing. That relies on CBMS checking the login before the original bill,
which only the sandbox can confirm. Until then it refuses any non-local URL without
`--confirm-remote`, and warns loudly if a server ever answers 200 (it saved the probe).

The example ships [a config for the CLI](examples/express-pos/cbms.config.mjs) that reads the POS's
MongoDB; a test runs the POS and the CLI on one database.

Other local tools: `npm run mock` (fake CBMS on port 8080), `node scripts/smoke.mjs` (after a build).

## Open questions and where each one is switched

Every point the spec leaves open is one config value, so the M0 answers are one-line changes.

| Question (doc section 22) | Current choice | Change with |
|:-|:-|:-|
| 1. total_sales before or after tax | After tax (what the buyer pays) | `payload.totalSales: 'withoutTax'` |
| 2. fiscal_year and date format | `2083.084`, `2083.08.22` | `fiscalYearOf`, `formatBsDate` in core |
| 3. buyer_pan for walk-in customers | `""` | `payload.walkInBuyerPan` |
| 5. Sandbox URL | Not guessed: `env: 'sandbox'` requires `baseUrl` | `baseUrl` |
| 6. Return endpoint code 101 | "Bill does not exist" (waits for the original) | `returnCode101: 'duplicate'` |
| Buyer PAN required above an amount | Never required | `policy.buyerPanRequiredFrom` |
| 11. Maximum field lengths | No limit | `policy.maxLength` |
| Zero-value bills | Refused | `policy.allowZeroTotal` |
| datetimeClient format | `2026-12-08T10:05:00+05:45` | `formatClientDateTime` in core |
| HST and ESF rates | Not set: such lines fail with ConfigError | `rates` |

## The BS calendar ends on 2027-04-13

The bundled table covers BS 2000 to 2083, the years where three independent libraries agree on
every day. From BS 2084 they disagree (2084 is 365 days in two of them, 366 in the third), so the
SDK refuses bills dated after BS 2083-12-30 rather than guess.

**Warning.** From 60 days before the end (`calendarWarningDays`), `Cbms` emits
`calendarExpiring` with `{ lastSupportedBs, lastSupportedAd, daysLeft }` at startup and then at most
once a day, and logs a warning (a Node process warning if no logger is configured).
`cbms.calendarStatus()` gives the same at any time.

**Adding a year without an SDK release.** Once the approved almanac is out, put the official month
lengths (Baisakh to Chaitra) in config:

```ts
new Cbms({ ...config, calendar: { extraYears: { 2084: [/* 12 official month lengths */] } } });
```

Years must follow on from 2083 with no gaps, each with 12 months of 29 to 32 days adding up to 365
or 366; a mistake fails at startup, not at the first bill. If a later SDK release bundles the same
year, the config entry is accepted only when it matches exactly, so it can stay in place safely.
`extendCalendar()` and `extendBsTable()` in core do the same for code that converts dates itself.

## Before you go live

- **Data residency.** IRD rules require cloud billing servers to be in Nepal ⚠️ (confirm against the
  current e-billing directive). The SDK cannot enforce where you run it: if your app keeps bills on a
  server, that server and its database must be in Nepal.
- **Credentials.** Pass a resolver (`credentials: (tenantId) => vault.get(tenantId)`) and keep IRD
  logins encrypted at rest (for example AES-256-GCM with the key from an env var or a KMS), never in
  the repo. When a shop changes its IRD password, update it in your vault and call
  `cbms.credentialsChanged(tenantId, actor)`: it writes an audit entry and resumes a paused tenant.
  The SDK also notices a changed login by itself while it runs (audited, field names only), and checks a
  paused tenant's credentials every minute.
- **Software approval.** IRD approval is for your whole product. The SDK gives the helpers (no deletes,
  frozen and hash-checked bills, an audit trail, reprint labels, BS and AD dates, numbering per fiscal
  year, the books); your app has to use them. See ARCHITECTURE.md �16.
- **The calendar and M0.** Add BS 2084 before 2027-04-13 (above), and run the M0 sandbox probes before
  relying on any ⚠️ default.

## Design notes

[ARCHITECTURE.md](ARCHITECTURE.md) records every place the build chose differently from the first
draft. The ones most likely to matter:

- **Frozen payload has no credentials and no send-time fields**, so a password change needs no data
  migration and passwords are never stored. The hash is checked before every send; an edited bill is
  REJECTED and audited as `tamper`.
- **No response is not an attempt.** A bill stuck offline never becomes FAILED; `backlog` fires with
  reason `'age'` instead (default after 30 minutes), and `health()` turns degraded, then down.
- **A captive portal or proxy page** (HTTP 200 with HTML) counts as an attempt, so such bills become
  FAILED after about a day and need `cbms retry`.
- **Credit notes reserve on the original** under its version lock, so two counters cannot return the
  same item; the credit uses the tax rate of the original bill's date.
- **Logs mask `username` and `password`**, and any password the SDK has seen inside text. A password
  your resolver puts in an error before the SDK has ever seen it cannot be recognised; keep secrets out
  of resolver errors.
- **No exceljs**: its last release depends on a `unzipper` with a high-severity advisory and no fix.
  Reports use a small XLSX writer (no dependencies, deterministic). `npm audit` is at 0.
- Not built: the IRD upload Excel (needs the template), sandbox integration tests (need M0), Nepali
  error messages (optional in the doc).

## Node versions

| Package | `engines.node` |
|:-|:-|
| Every package except the one below | `>=20.19.0` |
| `@nepalkit/cbms-adapter-sqlite` | `^22.13.0 \|\| >=23.4.0`: `node:sqlite` needs no flag from 22.13.0 and 23.4.0 (added behind `--experimental-sqlite` in 22.5.0) |

Node 18 is not supported. 20.19 is the floor because the MongoDB driver 7 needs it. Node 20 itself
reached end of life on 2026-04-30, so prefer 22 or 24 for production. On a Node without
`node:sqlite`, `openSqlite()` throws a ConfigError naming the versions above; pass a
better-sqlite3 Database to `sqliteAdapter()` instead. CI runs `npm run check` on Node 22 and 24,
the two LTS lines; the 20.19 floor is declared but not tested in CI. On a Node without
`node:sqlite` the SQLite tests skip themselves.

## IRD guard

Nothing in this repo's tests or examples may reach an IRD server. With `CBMS_IRD_GUARD=1`, the
client throws a ConfigError for any URL on an IRD host, when it is created and again before each
request is built, unless `CBMS_ALLOW_IRD=1` is also set. Every test worker switches the guard on
([vitest.setup.ts](vitest.setup.ts)) and also refuses IRD hosts in `fetch` and in DNS lookups; the
example POS and its CLI config switch it on too, and the POS refuses an IRD `CBMS_URL` without
`CBMS_ALLOW_IRD=1`. A test fails if any test, example or script contains a real IRD host name;
tests use `cbapi.ird.gov.np.invalid`, which can never resolve. Production apps do not set
`CBMS_IRD_GUARD` and are unaffected.

## Development

```sh
npm install
npm run check                          # typecheck, all tests, build
npm test -- packages/cbms-core         # one package (npm test runs scripts/vitest.mjs, see below)
MONGO_URL=mongodb://... npm test       # use your MongoDB instead of a throwaway mongod
POSTGRES_URL=postgres://... npm test   # use your Postgres instead of a throwaway local one
CBMS_TEST_TZ=America/New_York npm test # run as if the server were in another zone
npm run gen:bs-table                   # rebuild the BS table (fails if the libraries disagree)
node spike/m0-sandbox.mjs              # M0 probes, dry run; add --send with CBMS_URL to send
```

`npm test` goes through [scripts/vitest.mjs](scripts/vitest.mjs): on Windows a shell can start
Node in `c:\...` instead of `C:\...`, which makes vitest load itself twice ("Vitest failed to find
the runner"). The script fixes the drive letter first. Plain `npx vitest` from such a shell still fails.

MIT licensed.
