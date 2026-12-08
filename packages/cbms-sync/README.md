# @nepalkit/cbms-sync

> **Beta: not yet verified against the IRD sandbox.**

The `Cbms` class: the outbox and the worker that sends it to the IRD. Unofficial.

- **Store first, send second.** `issueInvoice()` and `issueCreditNote()` validate, freeze and store the
  bill and return at once; a background worker sends it. The shop never waits on the IRD.
- **Safe retries.** Backoff from 5 seconds to 30 minutes; code 101 after a lost reply counts as
  success; a send with no response is not an attempt, so bills wait offline instead of failing.
- **Order.** Per tenant in issue order; a credit note never goes before its bill.
- **Leases and versions**, so any number of workers or servers can share one queue.
- **Many shops** on one server: per-tenant credentials, limits and pauses, round-robin between tenants.
- **Events**: `synced`, `retrying`, `failed`, `rejected`, `authFailed`, `backlog`, `calendarExpiring`,
  `credentialsChanged`, `offline`, `online`, ...; `status()` and `health()` for dashboards.
- **Compliance helpers**: `numbering.next()` and `{ series }` numbering per fiscal year,
  `markPrinted()` reprint labels, an audit entry for every issue, sync, retry, print and credential
  change.

```ts
const cbms = new Cbms({ env: 'live', storage, credentials, sync: { mode: 'background' } });
await cbms.issueInvoice(input, { series: 'INV' });
cbms.on('backlog', (tenantId, status, reasons) => alert(tenantId, reasons)); // 'age' or 'count'
```

Node `>=20.19.0`. See [sync and offline](../../docs/sync-and-offline.md) and
[compliance](../../docs/compliance.md). Private, not published yet. MIT.
