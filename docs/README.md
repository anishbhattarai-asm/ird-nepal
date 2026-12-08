# ird-cbms documentation

An unofficial TypeScript SDK for Nepal's IRD Central Billing Monitoring System (CBMS).
[नेपाली सारांश](ne.md)

| Page | Read it for |
|:-|:-|
| [Getting started](getting-started.md) | Install, issue the first bill against the mock CBMS, sync it, try the CLI |
| [Sync and offline](sync-and-offline.md) | The outbox, states, retries, offline behaviour, events, health, many shops |
| [Storage](storage.md) | Choosing an adapter, schemas, writing your own |
| [Reports](reports.md) | Sales, Purchase, Credit Note and Debit Note Books, the sync report, formats |
| [Compliance](compliance.md) | What IRD software approval looks for and which helper covers it |
| [The BS calendar](calendar.md) | Dates, fiscal years, the end of the bundled table and how to extend it |
| [Security](security.md) | Credentials, redaction, the IRD guard, tamper checks, data residency |
| [Releasing](releasing.md) | Changesets, the package scope, the first publish (not done yet) |

Reference: [ARCHITECTURE.md](../ARCHITECTURE.md) is the design, kept in step with the code;
section 19 lists every configuration option and section 22 the questions the IRD sandbox must answer.
Each package has its own README under [packages/](../packages).
