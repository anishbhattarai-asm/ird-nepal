import {
  ConfigError,
  DuplicateNumberError,
  LEASABLE_STATES,
  NotFoundError,
  UNSYNCED_STATES,
  VersionConflictError,
  emptyCounts,
  fiscalYearStart,
  type AuditEntry,
  type CbmsStorage,
  type SyncState,
  type TenantStats,
} from '@cbms-local/cbms-core';
import {
  AUDIT_COLUMNS,
  COLUMNS,
  REPORT_PAGE_SIZE,
  auditFromRow,
  auditValues,
  checkPrefix,
  monthPrefix,
  patchAssignments,
  recordFromRow,
  recordValues,
  sqliteCodec as codec,
} from '@cbms-local/cbms-adapters/sql';

type Row = Record<string, unknown>;

/** The part of node:sqlite's DatabaseSync (and of better-sqlite3's Database) this adapter uses. */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export interface SqliteAdapterOptions {
  /** An open database: `new DatabaseSync(file)` from node:sqlite, or a better-sqlite3 Database. */
  database: SqliteDatabase;
  /** Table name prefix. Default `cbms_` (tables `cbms_outbox` and `cbms_audit`). */
  prefix?: string;
}

/** Node versions whose built-in node:sqlite works without a flag. Same as this package's engines. */
export const NODE_SQLITE_VERSIONS = '^22.13.0 || >=23.4.0';

/**
 * Opens a SQLite file with Node's built-in node:sqlite, in WAL mode with a busy timeout, ready for
 * sqliteAdapter. node:sqlite needs no flag from Node 22.13.0 and 23.4.0. For an offline desktop
 * POS, one file per shop. On older Node, pass a better-sqlite3 Database to sqliteAdapter instead.
 */
export async function openSqlite(filename: string): Promise<SqliteDatabase> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import('node:sqlite')) as unknown as Record<string, unknown>;
  } catch (error) {
    throw new ConfigError(
      `node:sqlite is not available in Node ${globalThis.process?.version ?? '(unknown)'}: it needs ${NODE_SQLITE_VERSIONS}. Upgrade Node, or pass a better-sqlite3 Database to sqliteAdapter.`,
      { cause: error },
    );
  }
  // Node 26 renamed DatabaseSync to Database and keeps the old name as an alias.
  const Database = (mod.Database ?? mod.DatabaseSync) as new (file: string) => SqliteDatabase;
  const database = new Database(filename);
  database.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  return database as unknown as SqliteDatabase;
}

function schema(p: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${p}outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  number TEXT NOT NULL,
  fiscal_year TEXT NOT NULL,
  bs_date TEXT NOT NULL,
  ref_id TEXT,
  ref_number TEXT,
  payload TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  lines TEXT NOT NULL,
  grand_total INTEGER NOT NULL,
  returned TEXT,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  last_attempt_at INTEGER,
  last_response_code INTEGER,
  last_error TEXT,
  issued_at INTEGER NOT NULL,
  synced_at INTEGER,
  print_count INTEGER NOT NULL,
  version INTEGER NOT NULL,
  CONSTRAINT ${p}outbox_number_key UNIQUE (tenant_id, kind, fiscal_year, number)
) STRICT;
CREATE INDEX IF NOT EXISTS ${p}outbox_lease ON ${p}outbox (tenant_id, state, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS ${p}outbox_active ON ${p}outbox (state, tenant_id);
CREATE INDEX IF NOT EXISTS ${p}outbox_ref ON ${p}outbox (tenant_id, ref_id);
CREATE INDEX IF NOT EXISTS ${p}outbox_report ON ${p}outbox (tenant_id, fiscal_year, issued_at, id);
CREATE TABLE IF NOT EXISTS ${p}audit (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  record_id TEXT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor TEXT,
  detail TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS ${p}counters (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ${p}audit_by_time ON ${p}audit (tenant_id, at, id);
CREATE INDEX IF NOT EXISTS ${p}audit_by_record ON ${p}audit (tenant_id, record_id, at, id);
CREATE TRIGGER IF NOT EXISTS ${p}outbox_no_delete BEFORE DELETE ON ${p}outbox
  BEGIN SELECT RAISE(ABORT, 'Bills are never deleted'); END;
CREATE TRIGGER IF NOT EXISTS ${p}audit_no_update BEFORE UPDATE ON ${p}audit
  BEGIN SELECT RAISE(ABORT, 'Audit entries are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${p}audit_no_delete BEFORE DELETE ON ${p}audit
  BEGIN SELECT RAISE(ABORT, 'Audit entries are append-only'); END;
`;
}

const LEASABLE = LEASABLE_STATES.map((s) => `'${s}'`).join(', ');
const UNSYNCED = UNSYNCED_STATES.map((s) => `'${s}'`).join(', ');

/**
 * SQLite storage, for an offline desktop POS (Electron) or a single-server shop. Each call is
 * one statement or runs without yielding, and leasing is a single UPDATE ... RETURNING, so several
 * connections or processes on the same file never send the same bill twice. Bills cannot be
 * deleted and audit entries cannot be changed, enforced by triggers. Needs SQLite 3.37 or newer.
 */
export function sqliteAdapter(options: SqliteAdapterOptions): CbmsStorage {
  const db = options.database;
  const p = checkPrefix(options.prefix ?? 'cbms_');
  db.exec(schema(p));

  const statements = new Map<string, ReturnType<SqliteDatabase['prepare']>>();
  const stmt = (sql: string) => {
    let s = statements.get(sql);
    if (!s) statements.set(sql, (s = db.prepare(sql)));
    return s;
  };
  const all = (sql: string, ...params: unknown[]) => stmt(sql).all(...params) as Row[];
  const get = (sql: string, ...params: unknown[]) => stmt(sql).get(...params) as Row | undefined;
  const records = (rows: Row[]) => rows.map((r) => recordFromRow(r, codec));

  const insertSql = `INSERT INTO ${p}outbox (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`;
  const auditSql = `INSERT INTO ${p}audit (${AUDIT_COLUMNS.join(', ')}) VALUES (${AUDIT_COLUMNS.map(() => '?').join(', ')})`;

  return {
    async insert(record) {
      try {
        stmt(insertSql).run(...recordValues(record, codec));
      } catch (error) {
        const message = String((error as Error).message);
        if (/UNIQUE constraint failed/.test(message) && message.includes(`${p}outbox.tenant_id`)) {
          throw new DuplicateNumberError(record.kind, record.number, record.fiscalYear);
        }
        throw error;
      }
    },

    async get(id) {
      const row = get(`SELECT * FROM ${p}outbox WHERE id = ?`, id);
      return row ? recordFromRow(row, codec) : null;
    },

    async findByNumber(tenantId, kind, number, fiscalYear) {
      return fiscalYear === undefined
        ? records(all(`SELECT * FROM ${p}outbox WHERE tenant_id = ? AND kind = ? AND number = ? ORDER BY id`, tenantId, kind, number))
        : records(
            all(
              `SELECT * FROM ${p}outbox WHERE tenant_id = ? AND kind = ? AND number = ? AND fiscal_year = ? ORDER BY id`,
              tenantId,
              kind,
              number,
              fiscalYear,
            ),
          );
    },

    async leaseNext(tenantId, now, leaseMs, limit) {
      const t = now.getTime();
      const rows = all(
        `UPDATE ${p}outbox SET lease_until = ?, version = version + 1
         WHERE id IN (
           SELECT id FROM ${p}outbox
           WHERE tenant_id = ? AND state IN (${LEASABLE}) AND next_attempt_at <= ?
             AND (lease_until IS NULL OR lease_until <= ?)
           ORDER BY id LIMIT ?
         )
         RETURNING *`,
        t + leaseMs,
        tenantId,
        t,
        t,
        limit,
      );
      return records(rows).sort((a, b) => (a.id < b.id ? -1 : 1));
    },

    async update(id, patch, expectedVersion) {
      const { columns, values } = patchAssignments(patch, codec);
      const sets = [...columns.map((c) => `${c} = ?`), 'version = version + 1'].join(', ');
      const row = get(`UPDATE ${p}outbox SET ${sets} WHERE id = ? AND version = ? RETURNING *`, ...values, id, expectedVersion);
      if (row) return recordFromRow(row, codec);
      if (get(`SELECT 1 AS found FROM ${p}outbox WHERE id = ?`, id)) throw new VersionConflictError(id, expectedVersion);
      throw new NotFoundError(`Record ${id} not found`);
    },

    async findByState(tenantId, state, limit) {
      return records(all(`SELECT * FROM ${p}outbox WHERE tenant_id = ? AND state = ? ORDER BY id LIMIT ?`, tenantId, state, limit));
    },

    async findReturnsOf(tenantId, originalId) {
      return records(all(`SELECT * FROM ${p}outbox WHERE tenant_id = ? AND ref_id = ? ORDER BY id`, tenantId, originalId));
    },

    async stats(tenantId) {
      const stats: TenantStats = { counts: emptyCounts() };
      for (const row of all(`SELECT state, count(*) AS n FROM ${p}outbox WHERE tenant_id = ? GROUP BY state`, tenantId)) {
        stats.counts[row.state as SyncState] = Number(row.n);
      }
      const edges = get(
        `SELECT min(issued_at) FILTER (WHERE state IN (${UNSYNCED})) AS oldest, max(synced_at) AS last
         FROM ${p}outbox WHERE tenant_id = ?`,
        tenantId,
      );
      if (edges?.oldest != null) stats.oldestUnsyncedAt = new Date(Number(edges.oldest));
      if (edges?.last != null) stats.lastSyncedAt = new Date(Number(edges.last));
      return stats;
    },

    async activeTenants() {
      return all(`SELECT DISTINCT tenant_id FROM ${p}outbox WHERE state IN (${LEASABLE}) ORDER BY tenant_id`).map(
        (r) => r.tenant_id as string,
      );
    },

    async *listForReport(tenantId, fiscalYear, month) {
      const monthFilter = month === undefined ? '' : 'AND substr(bs_date, 1, 8) = ?';
      const monthArgs = month === undefined ? [] : [monthPrefix(fiscalYearStart(fiscalYear), month)];
      let after: { at: number; id: string } | undefined;
      for (;;) {
        const page = after
          ? all(
              `SELECT * FROM ${p}outbox WHERE tenant_id = ? AND fiscal_year = ? ${monthFilter}
               AND (issued_at > ? OR (issued_at = ? AND id > ?)) ORDER BY issued_at, id LIMIT ?`,
              tenantId,
              fiscalYear,
              ...monthArgs,
              after.at,
              after.at,
              after.id,
              REPORT_PAGE_SIZE,
            )
          : all(
              `SELECT * FROM ${p}outbox WHERE tenant_id = ? AND fiscal_year = ? ${monthFilter} ORDER BY issued_at, id LIMIT ?`,
              tenantId,
              fiscalYear,
              ...monthArgs,
              REPORT_PAGE_SIZE,
            );
        for (const row of page) yield recordFromRow(row, codec);
        if (page.length < REPORT_PAGE_SIZE) return;
        const last = page[page.length - 1]!;
        after = { at: Number(last.issued_at), id: last.id as string };
      }
    },

    async appendAudit(entry) {
      stmt(auditSql).run(...auditValues(entry, codec));
    },

    async nextSequence(tenantId, key) {
      const row = get(
        `INSERT INTO ${p}counters (tenant_id, key, value) VALUES (?, ?, 1)
         ON CONFLICT (tenant_id, key) DO UPDATE SET value = value + 1
         RETURNING value`,
        tenantId,
        key,
      );
      return Number(row!.value);
    },

    async *listAudit(tenantId, recordId) {
      const rows =
        recordId === undefined
          ? all(`SELECT * FROM ${p}audit WHERE tenant_id = ? ORDER BY at, id`, tenantId)
          : all(`SELECT * FROM ${p}audit WHERE tenant_id = ? AND record_id = ? ORDER BY at, id`, tenantId, recordId);
      for (const row of rows) yield auditFromRow(row, codec) as AuditEntry;
    },
  };
}

