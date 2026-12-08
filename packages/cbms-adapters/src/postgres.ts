import {
  ConfigError,
  DuplicateNumberError,
  LEASABLE_STATES,
  NotFoundError,
  UNSYNCED_STATES,
  VersionConflictError,
  emptyCounts,
  fiscalYearStart,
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
  postgresCodec as codec,
  recordFromRow,
  recordValues,
} from './sql-shared.js';

type Row = Record<string, unknown>;

/** What this adapter needs from pg: a Pool (recommended) or a connected Client. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

export interface PostgresAdapterOptions {
  /** A pg Pool. Several app instances can share one database. */
  pool: PgQueryable;
  /** Table name prefix. Default `cbms_` (tables `cbms_outbox` and `cbms_audit`). */
  prefix?: string;
}

export interface PostgresStorage extends CbmsStorage {
  /** Creates tables, indexes and triggers if missing. Runs once on first use; call it at startup to fail fast. */
  ensureSchema(): Promise<void>;
}

function schema(p: string): string {
  // One simple-protocol query string runs as a single transaction; the advisory lock stops two
  // app instances creating the schema at the same moment.
  return `
SELECT pg_advisory_xact_lock(hashtext('${p}cbms_schema'));
CREATE TABLE IF NOT EXISTS ${p}outbox (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  kind text NOT NULL,
  number text NOT NULL,
  fiscal_year text NOT NULL,
  bs_date text NOT NULL,
  ref_id text,
  ref_number text,
  payload jsonb NOT NULL,
  payload_hash text NOT NULL,
  lines jsonb NOT NULL,
  grand_total bigint NOT NULL,
  returned jsonb,
  state text NOT NULL,
  attempts integer NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  lease_until timestamptz,
  last_attempt_at timestamptz,
  last_response_code integer,
  last_error text,
  issued_at timestamptz NOT NULL,
  synced_at timestamptz,
  print_count integer NOT NULL,
  version integer NOT NULL,
  CONSTRAINT ${p}outbox_number_key UNIQUE (tenant_id, kind, fiscal_year, number)
);
CREATE INDEX IF NOT EXISTS ${p}outbox_lease ON ${p}outbox (tenant_id, state, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS ${p}outbox_active ON ${p}outbox (state, tenant_id);
CREATE INDEX IF NOT EXISTS ${p}outbox_ref ON ${p}outbox (tenant_id, ref_id);
CREATE INDEX IF NOT EXISTS ${p}outbox_report ON ${p}outbox (tenant_id, fiscal_year, issued_at, id);
CREATE TABLE IF NOT EXISTS ${p}audit (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  record_id text,
  at timestamptz NOT NULL,
  action text NOT NULL,
  actor text,
  detail jsonb
);
CREATE TABLE IF NOT EXISTS ${p}counters (
  tenant_id text NOT NULL,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
CREATE INDEX IF NOT EXISTS ${p}audit_by_time ON ${p}audit (tenant_id, at, id);
CREATE INDEX IF NOT EXISTS ${p}audit_by_record ON ${p}audit (tenant_id, record_id, at, id);
CREATE OR REPLACE FUNCTION ${p}refuse_change() RETURNS trigger LANGUAGE plpgsql AS
  'BEGIN RAISE EXCEPTION ''% on % is not allowed: bills are never deleted and audit entries are append-only'', TG_OP, TG_TABLE_NAME; END';
CREATE OR REPLACE TRIGGER ${p}outbox_no_delete BEFORE DELETE ON ${p}outbox
  FOR EACH ROW EXECUTE FUNCTION ${p}refuse_change();
CREATE OR REPLACE TRIGGER ${p}audit_append_only BEFORE UPDATE OR DELETE ON ${p}audit
  FOR EACH ROW EXECUTE FUNCTION ${p}refuse_change();
`;
}

const LEASABLE = LEASABLE_STATES.map((s) => `'${s}'`).join(', ');
const UNSYNCED = UNSYNCED_STATES.map((s) => `'${s}'`).join(', ');
const params = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `$${i + from}`).join(', ');

/**
 * Postgres storage (14 or newer). Leasing uses FOR UPDATE SKIP LOCKED, so any number of workers
 * on any number of servers can share the queue; updates are guarded by the version column.
 * Bills cannot be deleted and audit entries cannot be changed, enforced by triggers.
 * The database must use UTF8 (checked at startup) so Devanagari text can be stored.
 */
export function postgresAdapter(options: PostgresAdapterOptions): PostgresStorage {
  const pool = options.pool;
  const p = checkPrefix(options.prefix ?? 'cbms_');
  let ready: Promise<void> | undefined;

  async function createSchema(): Promise<void> {
    // Buyer names and items are often in Devanagari; a non-UTF8 database cannot store them.
    const [{ encoding } = { encoding: '' }] = (await pool.query("SELECT current_setting('server_encoding') AS encoding")).rows as {
      encoding: string;
    }[];
    if (encoding !== 'UTF8') {
      throw new ConfigError(`The Postgres database uses ${encoding} encoding; it must be UTF8 to store Nepali text. Create it with ENCODING 'UTF8'.`);
    }
    await pool.query(schema(p));
  }

  function ensureSchema(): Promise<void> {
    ready ??= createSchema().then(
      () => undefined,
      (error: unknown) => {
        ready = undefined;
        throw error;
      },
    );
    return ready;
  }

  const rows = async (text: string, values: unknown[] = []) => {
    await ensureSchema();
    return (await pool.query(text, values)).rows;
  };
  const records = (list: Row[]) => list.map((r) => recordFromRow(r, codec));

  return {
    ensureSchema,

    async insert(record) {
      await ensureSchema();
      try {
        await pool.query(`INSERT INTO ${p}outbox (${COLUMNS.join(', ')}) VALUES (${params(COLUMNS.length)})`, recordValues(record, codec));
      } catch (error) {
        const e = error as { code?: string; constraint?: string };
        if (e.code === '23505' && e.constraint === `${p}outbox_number_key`) {
          throw new DuplicateNumberError(record.kind, record.number, record.fiscalYear);
        }
        throw error;
      }
    },

    async get(id) {
      const [row] = await rows(`SELECT * FROM ${p}outbox WHERE id = $1`, [id]);
      return row ? recordFromRow(row, codec) : null;
    },

    async findByNumber(tenantId, kind, number, fiscalYear) {
      return fiscalYear === undefined
        ? records(await rows(`SELECT * FROM ${p}outbox WHERE tenant_id = $1 AND kind = $2 AND number = $3 ORDER BY id`, [tenantId, kind, number]))
        : records(
            await rows(`SELECT * FROM ${p}outbox WHERE tenant_id = $1 AND kind = $2 AND number = $3 AND fiscal_year = $4 ORDER BY id`, [
              tenantId,
              kind,
              number,
              fiscalYear,
            ]),
          );
    },

    async leaseNext(tenantId, now, leaseMs, limit) {
      const leased = await rows(
        `WITH due AS (
           SELECT id FROM ${p}outbox
           WHERE tenant_id = $1 AND state IN (${LEASABLE}) AND next_attempt_at <= $2
             AND (lease_until IS NULL OR lease_until <= $2)
           ORDER BY id LIMIT $4
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${p}outbox o SET lease_until = $3, version = o.version + 1
         FROM due WHERE o.id = due.id
         RETURNING o.*`,
        [tenantId, now, new Date(now.getTime() + leaseMs), limit],
      );
      return records(leased).sort((a, b) => (a.id < b.id ? -1 : 1));
    },

    async update(id, patch, expectedVersion) {
      const { columns, values } = patchAssignments(patch, codec);
      const sets = [...columns.map((c, i) => `${c} = $${i + 3}`), 'version = version + 1'].join(', ');
      const [row] = await rows(`UPDATE ${p}outbox SET ${sets} WHERE id = $1 AND version = $2 RETURNING *`, [id, expectedVersion, ...values]);
      if (row) return recordFromRow(row, codec);
      const [exists] = await rows(`SELECT 1 FROM ${p}outbox WHERE id = $1`, [id]);
      if (exists) throw new VersionConflictError(id, expectedVersion);
      throw new NotFoundError(`Record ${id} not found`);
    },

    async findByState(tenantId, state, limit) {
      return records(await rows(`SELECT * FROM ${p}outbox WHERE tenant_id = $1 AND state = $2 ORDER BY id LIMIT $3`, [tenantId, state, limit]));
    },

    async findReturnsOf(tenantId, originalId) {
      return records(await rows(`SELECT * FROM ${p}outbox WHERE tenant_id = $1 AND ref_id = $2 ORDER BY id`, [tenantId, originalId]));
    },

    async stats(tenantId) {
      const stats: TenantStats = { counts: emptyCounts() };
      for (const row of await rows(`SELECT state, count(*) AS n FROM ${p}outbox WHERE tenant_id = $1 GROUP BY state`, [tenantId])) {
        stats.counts[row.state as SyncState] = Number(row.n);
      }
      const [edges] = await rows(
        `SELECT min(issued_at) FILTER (WHERE state IN (${UNSYNCED})) AS oldest, max(synced_at) AS last
         FROM ${p}outbox WHERE tenant_id = $1`,
        [tenantId],
      );
      if (edges?.oldest) stats.oldestUnsyncedAt = codec.decode('time', edges.oldest) as Date;
      if (edges?.last) stats.lastSyncedAt = codec.decode('time', edges.last) as Date;
      return stats;
    },

    async activeTenants() {
      return (await rows(`SELECT DISTINCT tenant_id FROM ${p}outbox WHERE state IN (${LEASABLE}) ORDER BY tenant_id`)).map(
        (r) => r.tenant_id as string,
      );
    },

    async *listForReport(tenantId, fiscalYear, month) {
      const filters = ['tenant_id = $1', 'fiscal_year = $2'];
      const values: unknown[] = [tenantId, fiscalYear];
      if (month !== undefined) {
        values.push(monthPrefix(fiscalYearStart(fiscalYear), month));
        filters.push(`substr(bs_date, 1, 8) = $${values.length}`);
      }
      let after: { at: Date; id: string } | undefined;
      for (;;) {
        const keyset = after ? ` AND (issued_at, id) > ($${values.length + 1}, $${values.length + 2})` : '';
        const page = await rows(
          `SELECT * FROM ${p}outbox WHERE ${filters.join(' AND ')}${keyset} ORDER BY issued_at, id LIMIT ${REPORT_PAGE_SIZE}`,
          after ? [...values, after.at, after.id] : values,
        );
        for (const row of page) yield recordFromRow(row, codec);
        if (page.length < REPORT_PAGE_SIZE) return;
        const last = page[page.length - 1]!;
        after = { at: last.issued_at as Date, id: last.id as string };
      }
    },

    async appendAudit(entry) {
      await rows(`INSERT INTO ${p}audit (${AUDIT_COLUMNS.join(', ')}) VALUES (${params(AUDIT_COLUMNS.length)})`, auditValues(entry, codec));
    },

    async nextSequence(tenantId, key) {
      const [row] = await rows(
        `INSERT INTO ${p}counters (tenant_id, key, value) VALUES ($1, $2, 1)
         ON CONFLICT (tenant_id, key) DO UPDATE SET value = ${p}counters.value + 1
         RETURNING value`,
        [tenantId, key],
      );
      return Number(row!.value);
    },

    async *listAudit(tenantId, recordId) {
      const list =
        recordId === undefined
          ? await rows(`SELECT * FROM ${p}audit WHERE tenant_id = $1 ORDER BY at, id`, [tenantId])
          : await rows(`SELECT * FROM ${p}audit WHERE tenant_id = $1 AND record_id = $2 ORDER BY at, id`, [tenantId, recordId]);
      for (const row of list) yield auditFromRow(row, codec);
    },
  };
}
