# @nepalkit/cbms-adapter-sqlite

> **Beta: not yet verified against the IRD sandbox.**

SQLite storage for the CBMS SDK, on Node's built-in `node:sqlite`: no native module to build. For an
offline desktop POS (Electron) or a single-server shop. Unofficial.

```ts
import { openSqlite, sqliteAdapter } from '@nepalkit/cbms-adapter-sqlite';

const storage = sqliteAdapter({ database: await openSqlite('shop.db') }); // WAL mode, busy timeout
```

- **Node `^22.13.0 || >=23.4.0`.** `node:sqlite` arrived in 22.5.0 behind `--experimental-sqlite` and
  needs no flag from 22.13.0 and 23.4.0. Electron 35.0.2 and later have it too. On an older Node,
  `openSqlite()` throws a ConfigError naming these versions; pass a better-sqlite3 `Database` to
  `sqliteAdapter()` instead.
- Passes the same conformance suite as the other adapters. Leasing is a single `UPDATE ... RETURNING`,
  so several connections or processes on one file never send the same bill twice.
- Triggers refuse `DELETE` on bills and any change to audit entries, even from raw SQL.

See [storage](../../docs/storage.md) and the [Electron example](../../examples/electron-offline-pos).
Private, not published yet. MIT.
