# Storage

## Choosing

| Adapter | Use for | Needs |
|:-|:-|:-|
| `@nepalkit/cbms-adapters/memory` | tests and demos | nothing; lost on restart |
| `@nepalkit/cbms-adapters/mongodb` | Node apps on MongoDB | `mongodb` driver 7.9.1 or newer (older drivers have known security bugs); Node 20.19+ |
| `@nepalkit/cbms-adapters/postgres` | servers, SaaS with many shops | `pg`, Postgres 14+, a UTF8 database |
| `@nepalkit/cbms-adapter-sqlite` | an offline desktop POS, a one-shop server | Node `^22.13.0 \|\| >=23.4.0`, or better-sqlite3 |

All four pass the same conformance suite, so behaviour does not change with the database.

```ts
// MongoDB
const storage = mongoAdapter({ db: client.db('shop') });
// Postgres: give the pool an error listener. pg raises it when the server drops an idle
// connection (a restart, a network blip); without one, that crashes the process.
const pool = new pg.Pool({ connectionString });
pool.on('error', (err) => log.warn(err));
const storage = postgresAdapter({ pool });
// SQLite
const storage = sqliteAdapter({ database: await openSqlite('shop.db') });
```

## What gets stored

- `cbms_outbox`: one row or document per bill and credit note. Every field that changes after issue
  (state, attempts, lease, last error, print count, ...) has its own column; the frozen payload and the
  computed lines are JSON. A unique key on (tenant, kind, fiscal year, number) stops duplicate numbers.
- `cbms_audit`: append-only.
- `cbms_counters`: the numbering sequences.

Change the `cbms_` prefix with the `prefix` option. The SQL adapters create their tables on first use
(`ensureSchema()` for Postgres if you want it at startup); their triggers refuse `DELETE` on bills and
any change to audit entries, even from raw SQL. Bills are never deleted.

## Writing your own adapter

Implement `CbmsStorage` from `@nepalkit/cbms-core` and run the shared suite in your tests:

```ts
import { storageConformance } from '@nepalkit/cbms-adapters/conformance';
for (const c of storageConformance(() => myAdapter())) it(c.name, c.run);
```

The cases cover the unique key, copies instead of shared objects, versions, leases under
concurrency, counters under concurrency, reports by fiscal month and the audit log.

## Testing locally

`npm test` starts a throwaway MongoDB and Postgres (downloaded once). Set `MONGO_URL` or
`POSTGRES_URL` to use your own servers instead.
