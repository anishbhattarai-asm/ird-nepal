# @nepalkit/cbms-adapters

> **Beta: not yet verified against the IRD sandbox.**

Storage for the CBMS SDK, and the conformance suite every adapter must pass. Unofficial.

| Import | For |
|:-|:-|
| `@nepalkit/cbms-adapters/memory` | Tests and demos (lost on restart) |
| `@nepalkit/cbms-adapters/mongodb` | Apps on MongoDB (driver 7.9.1 or newer, an optional peer dependency) |
| `@nepalkit/cbms-adapters/postgres` | Servers and SaaS on Postgres 14+ with a `pg` Pool (optional peer dependency) |
| `@nepalkit/cbms-adapters/conformance` | `storageConformance(make)`: the shared test cases, for your own adapter |

SQLite is a separate package, [`@nepalkit/cbms-adapter-sqlite`](../cbms-adapter-sqlite), because it
needs a newer Node.

```ts
import pg from 'pg';
import { postgresAdapter } from '@nepalkit/cbms-adapters/postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', (err) => log.warn(err)); // an idle connection dropped by the server; unhandled, it crashes Node
const storage = postgresAdapter({ pool });
await storage.ensureSchema(); // optional: fail fast at startup
```

- Unique bill numbers per tenant, kind and fiscal year, enforced by the database.
- Leases: MongoDB `findOneAndUpdate`, Postgres `FOR UPDATE SKIP LOCKED`. Optimistic versions on every update.
- Postgres refuses `DELETE` on bills and any change to audit entries with triggers, and must be UTF8
  (checked at startup) so Nepali text fits.

Write your own adapter by implementing `CbmsStorage` (from `@nepalkit/cbms-core`) and running
`storageConformance` in your tests; see [storage](../../docs/storage.md).

Node `>=20.19.0` (the MongoDB driver 7 needs 20.19). The `mongodb` peer range starts at 7.9.1:
earlier drivers have known security bugs, among them GHSA-qmhq-mh7j-xr7c (critical) and
GHSA-77w5-j825-v4qm. MIT.
