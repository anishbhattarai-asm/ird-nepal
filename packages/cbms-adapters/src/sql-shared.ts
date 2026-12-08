// Mapping between OutboxRecord / AuditEntry and SQL rows, shared by the SQLite and Postgres adapters.
// Every field that can change after insert has its own column, so updates are plain column sets
// and the queue can be queried and indexed. The frozen payload and lines are stored as JSON.

import { IMMUTABLE_FIELDS, type AuditEntry, type OutboxRecord, type RecordPatch } from '@cbms-local/cbms-core';

export type FieldType = 'text' | 'int' | 'bigint' | 'json' | 'time';

export interface Field {
  key: keyof OutboxRecord;
  column: string;
  type: FieldType;
  required: boolean;
}

export const RECORD_FIELDS: readonly Field[] = [
  { key: 'id', column: 'id', type: 'text', required: true },
  { key: 'tenantId', column: 'tenant_id', type: 'text', required: true },
  { key: 'kind', column: 'kind', type: 'text', required: true },
  { key: 'number', column: 'number', type: 'text', required: true },
  { key: 'fiscalYear', column: 'fiscal_year', type: 'text', required: true },
  { key: 'bsDate', column: 'bs_date', type: 'text', required: true },
  { key: 'refId', column: 'ref_id', type: 'text', required: false },
  { key: 'refNumber', column: 'ref_number', type: 'text', required: false },
  { key: 'payload', column: 'payload', type: 'json', required: true },
  { key: 'payloadHash', column: 'payload_hash', type: 'text', required: true },
  { key: 'lines', column: 'lines', type: 'json', required: true },
  { key: 'grandTotal', column: 'grand_total', type: 'bigint', required: true },
  { key: 'returned', column: 'returned', type: 'json', required: false },
  { key: 'state', column: 'state', type: 'text', required: true },
  { key: 'attempts', column: 'attempts', type: 'int', required: true },
  { key: 'nextAttemptAt', column: 'next_attempt_at', type: 'time', required: true },
  { key: 'leaseUntil', column: 'lease_until', type: 'time', required: false },
  { key: 'lastAttemptAt', column: 'last_attempt_at', type: 'time', required: false },
  { key: 'lastResponseCode', column: 'last_response_code', type: 'int', required: false },
  { key: 'lastError', column: 'last_error', type: 'text', required: false },
  { key: 'issuedAt', column: 'issued_at', type: 'time', required: true },
  { key: 'syncedAt', column: 'synced_at', type: 'time', required: false },
  { key: 'printCount', column: 'print_count', type: 'int', required: true },
  { key: 'version', column: 'version', type: 'int', required: true },
];

const BY_KEY = new Map(RECORD_FIELDS.map((f) => [f.key as string, f]));

/** How a database stores and returns each field type. */
export interface Codec {
  encode(type: FieldType, value: unknown): unknown;
  decode(type: FieldType, value: unknown): unknown;
}

/** SQLite: times as epoch milliseconds, JSON as text. */
export const sqliteCodec: Codec = {
  encode(type, value) {
    if (value === undefined || value === null) return null;
    if (type === 'time') return (value as Date).getTime();
    if (type === 'json') return JSON.stringify(value);
    return value;
  },
  decode(type, value) {
    if (value === null || value === undefined) return undefined;
    if (type === 'time') return new Date(Number(value));
    if (type === 'json') return JSON.parse(value as string);
    if (type === 'int' || type === 'bigint') return Number(value);
    return value;
  },
};

/** Postgres via pg: timestamptz as Date, jsonb as objects; bigint arrives as a string. */
export const postgresCodec: Codec = {
  encode(type, value) {
    if (value === undefined || value === null) return null;
    if (type === 'json') return JSON.stringify(value);
    return value;
  },
  decode(type, value) {
    if (value === null || value === undefined) return undefined;
    if (type === 'time') return value instanceof Date ? value : new Date(value as string);
    if (type === 'json') return typeof value === 'string' ? JSON.parse(value) : value;
    if (type === 'int' || type === 'bigint') return Number(value);
    return value;
  },
};

export const COLUMNS = RECORD_FIELDS.map((f) => f.column);

export function recordValues(record: OutboxRecord, codec: Codec): unknown[] {
  return RECORD_FIELDS.map((f) => codec.encode(f.type, record[f.key]));
}

export function recordFromRow(row: Record<string, unknown>, codec: Codec): OutboxRecord {
  const out: Record<string, unknown> = {};
  for (const f of RECORD_FIELDS) {
    const value = codec.decode(f.type, row[f.column]);
    if (value !== undefined) out[f.key] = value;
  }
  return out as unknown as OutboxRecord;
}

/** Columns and values for an update. Undefined values become NULL (the key is removed). */
export function patchAssignments(patch: RecordPatch, codec: Codec): { columns: string[]; values: unknown[] } {
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const field = BY_KEY.get(key);
    if (!field || (IMMUTABLE_FIELDS as readonly string[]).includes(key)) {
      throw new TypeError(`Field "${key}" cannot change after a record is stored`);
    }
    columns.push(field.column);
    values.push(codec.encode(field.type, value));
  }
  return { columns, values };
}

export const AUDIT_COLUMNS = ['id', 'tenant_id', 'record_id', 'at', 'action', 'actor', 'detail'] as const;

export function auditValues(entry: AuditEntry, codec: Codec): unknown[] {
  return [
    entry.id,
    entry.tenantId,
    entry.recordId ?? null,
    codec.encode('time', entry.at),
    entry.action,
    entry.actor ?? null,
    codec.encode('json', entry.detail),
  ];
}

export function auditFromRow(row: Record<string, unknown>, codec: Codec): AuditEntry {
  const entry: Record<string, unknown> = {
    id: row.id,
    at: codec.decode('time', row.at),
    tenantId: row.tenant_id,
    action: row.action,
  };
  if (row.record_id !== null && row.record_id !== undefined) entry.recordId = row.record_id;
  if (row.actor !== null && row.actor !== undefined) entry.actor = row.actor;
  const detail = codec.decode('json', row.detail);
  if (detail !== undefined) entry.detail = detail;
  return entry as unknown as AuditEntry;
}

/** Table prefixes go into SQL text, so only plain identifiers are accepted. */
export function checkPrefix(prefix: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(prefix)) {
    throw new TypeError(`Table prefix must be letters, digits and underscores: ${JSON.stringify(prefix)}`);
  }
  return prefix;
}

/** `YYYY.MM.` for a BS month inside a fiscal year, to compare with substr(bs_date, 1, 8). */
export function monthPrefix(fiscalYearStart: number, month: number): string {
  const year = month >= 4 ? fiscalYearStart : fiscalYearStart + 1;
  return `${year}.${String(month).padStart(2, '0')}.`;
}

export const REPORT_PAGE_SIZE = 500;
