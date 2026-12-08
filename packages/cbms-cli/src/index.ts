import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCbmsClient } from '@cbms-local/cbms-client';
import {
  AuthError,
  CbmsError,
  ConfigError,
  DataError,
  NeedsOriginalError,
  SYNC_STATES,
  ValidationError,
  bsDateOf,
  calendarStatus,
  defaultCalendar,
  fiscalYearOf,
  formatBillDates,
  formatBsDate,
  formatRupees,
  toWireReturn,
  ulid,
  type AuditEntry,
  type CalendarStatus,
  type Credentials,
  type OutboxRecord,
  type SyncState,
} from '@cbms-local/cbms-core';
import { Cbms, type CbmsConfig, type Logger } from '@cbms-local/cbms-sync';

export interface LoadedConfig {
  config: CbmsConfig;
  /** Named export `close` of the config module, e.g. to close a database client. */
  close?: () => unknown;
}

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  loadConfig(path: string): Promise<LoadedConfig>;
}

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;
const CALENDAR_WARNING_DAYS = 60;

const USAGE = `Usage: cbms <command> [options]

Commands
  test-login          Check the IRD login with a probe that CBMS cannot save
  status              Counts per state, health, and how long the BS calendar lasts
  list                Bills in given states (default FAILED,REJECTED)
  show <id>           One bill: state, last error, payload, audit trail
  sync                Send due bills once (for cron), exit 1 if CBMS did not answer
  retry <id>          Send a FAILED or REJECTED bill again; --all retries every FAILED bill
  resume              After fixing the IRD password: un-pause the tenant
  calendar            When the bundled BS calendar runs out

Options
  --config <file>     Module whose default export is the Cbms config (storage, credentials, ...).
                      Default: $CBMS_CONFIG, then ./cbms.config.mjs
  --tenant <id>       Tenant (default: the config's defaultTenantId, or "default")
  --json              Machine-readable output
  --actor <name>      Who is acting, for the audit trail (retry, resume)
  --state <list>      For list: comma-separated states
  --limit <n>         For list: at most n bills per state (default 50)
  --all               For retry: every FAILED bill of the tenant
  --verbose           Log SDK activity to stderr

test-login options
  --url <url>         CBMS base URL (else the config's baseUrl)
  --env <env>         sandbox or live (else the config's env, else sandbox)
  --user <name>       IRD username (else the config's, else $CBMS_USER)
  --pan <pan>         Seller PAN (else the config's, else $CBMS_PAN)
                      The password comes only from the config or $CBMS_PASS, never a flag.
  --confirm-remote    Needed for any URL that is not localhost: the probe goes to a real server`;

const OPTIONS = {
  config: { type: 'string' },
  tenant: { type: 'string' },
  json: { type: 'boolean' },
  actor: { type: 'string' },
  state: { type: 'string' },
  limit: { type: 'string' },
  all: { type: 'boolean' },
  verbose: { type: 'boolean' },
  url: { type: 'string' },
  env: { type: 'string' },
  user: { type: 'string' },
  pan: { type: 'string' },
  'confirm-remote': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Options = {
  config?: string;
  tenant?: string;
  json?: boolean;
  actor?: string;
  state?: string;
  limit?: string;
  all?: boolean;
  verbose?: boolean;
  url?: string;
  env?: string;
  user?: string;
  pan?: string;
  'confirm-remote'?: boolean;
  help?: boolean;
};

class UsageError extends Error {}

let configLoads = 0;

/**
 * Evaluates the config module afresh on every run, so a database client it opens (and closes in
 * its `close` export) is never one an earlier run in the same process already closed.
 */
async function importConfig(path: string): Promise<LoadedConfig> {
  const url = `${pathToFileURL(path).href}?run=${++configLoads}`;
  const mod = (await import(url)) as { default?: unknown; close?: () => unknown };
  let config = mod.default;
  if (typeof config === 'function') config = await (config as () => unknown)();
  if (!config || typeof config !== 'object') throw new ConfigError(`${path} must export the Cbms config as its default export`);
  return { config: config as CbmsConfig, ...(typeof mod.close === 'function' ? { close: mod.close } : {}) };
}

function stderrLogger(err: (line: string) => void): Logger {
  const line = (level: string) => (obj: object, msg?: string) => err(JSON.stringify({ level, msg, ...obj }));
  return { debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error') };
}

const quietLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function when(date: Date | undefined, now: Date): string {
  if (!date) return 'none';
  const d = formatBillDates(date);
  const minutes = Math.round((now.getTime() - date.getTime()) / 60_000);
  const ago = minutes < 60 ? `${minutes} min ago` : minutes < 2880 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
  return `${d.ad} ${d.time} (BS ${d.bs}, ${ago})`;
}

function calendarLine(status: CalendarStatus): string {
  const base = `BS calendar supported until ${status.lastSupportedBs} (${status.lastSupportedAd} AD)`;
  if (status.daysLeft === 0) return `${base}: ENDED, new bills are refused. Add the next year with config.calendar.extraYears.`;
  const left = `${base}: ${status.daysLeft} day(s) left`;
  return status.daysLeft <= CALENDAR_WARNING_DAYS ? `${left}. Add the next year with config.calendar.extraYears soon.` : left;
}

function isLocal(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Runs one CLI command. Returns the exit code; never calls process.exit. */
export async function run(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const loadConfig = io.loadConfig ?? importConfig;

  let opts: Options;
  let positionals: string[];
  try {
    const parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    opts = parsed.values as Options;
    positionals = parsed.positionals;
  } catch (error) {
    err(`cbms: ${(error as Error).message}`);
    err('Run "cbms help" for usage.');
    return EXIT_USAGE;
  }
  const [command, ...args] = positionals;
  if (opts.help || command === 'help') {
    out(USAGE);
    return EXIT_OK;
  }
  if (!command) {
    err(USAGE);
    return EXIT_USAGE;
  }

  const print = (value: unknown, human: () => void) => (opts.json ? out(JSON.stringify(value, null, 2)) : human());

  const configPath = (): string | undefined => {
    const given = opts.config ?? env.CBMS_CONFIG;
    if (given) return isAbsolute(given) ? given : resolve(cwd, given);
    const fallback = resolve(cwd, 'cbms.config.mjs');
    return existsSync(fallback) ? fallback : undefined;
  };

  let loaded: LoadedConfig | undefined;
  let cbms: Cbms | undefined;
  const open = async (): Promise<{ cbms: Cbms; config: CbmsConfig; tenantId: string }> => {
    const path = configPath();
    if (!path) throw new UsageError('This command needs your Cbms config: pass --config <file> or create cbms.config.mjs');
    loaded = await loadConfig(path);
    const config: CbmsConfig = {
      ...loaded.config,
      ...(opts.url ? { baseUrl: opts.url } : {}),
      logger: opts.verbose ? stderrLogger(err) : (loaded.config.logger ?? quietLogger),
      sync: { ...loaded.config.sync, mode: 'external' },
    };
    cbms = new Cbms(config);
    return { cbms, config, tenantId: opts.tenant ?? config.defaultTenantId ?? 'default' };
  };

  try {
    switch (command) {
      case 'calendar': {
        const status = configPath() ? (await open()).cbms.calendarStatus() : calendarStatus(defaultCalendar, new Date());
        print(status, () => out(calendarLine(status)));
        return status.daysLeft === 0 ? EXIT_FAIL : EXIT_OK;
      }

      case 'status': {
        const { cbms: c, tenantId } = await open();
        const [status, health] = await Promise.all([c.status(tenantId), c.health(tenantId)]);
        const calendar = c.calendarStatus();
        const { offline: _thisProcessOnly, ...stored } = status;
        print({ ...stored, health, calendar }, () => {
          out(`Tenant ${tenantId}: ${health}`);
          out(
            `  synced ${status.synced}, pending ${status.pending}, retrying ${status.retrying}, ` +
              `waiting for original ${status.waitingOriginal}, paused (credentials) ${status.pausedAuth}, ` +
              `failed ${status.failed}, rejected ${status.rejected}`,
          );
          const now = new Date();
          out(`  oldest unsynced: ${when(status.oldestUnsyncedAt, now)}`);
          out(`  last sync: ${when(status.lastSyncAt, now)}`);
          if (status.pausedAuth > 0) out('  The IRD rejected the login. Fix the password, then run: cbms resume');
          if (status.failed > 0) out('  Some bills gave up retrying. See: cbms list, then cbms retry <id> or cbms retry --all');
          out(`  ${calendarLine(calendar)}`);
        });
        return health === 'down' ? EXIT_FAIL : EXIT_OK;
      }

      case 'list': {
        const { config, tenantId } = await open();
        const states = (opts.state ?? 'FAILED,REJECTED').split(',').map((s) => s.trim().toUpperCase());
        const bad = states.filter((s) => !(SYNC_STATES as readonly string[]).includes(s));
        if (bad.length > 0) throw new UsageError(`Unknown state ${bad.join(', ')}. States: ${SYNC_STATES.join(', ')}`);
        const limit = opts.limit === undefined ? 50 : Number(opts.limit);
        if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a positive whole number');
        const records: OutboxRecord[] = [];
        for (const state of states) records.push(...(await config.storage.findByState(tenantId, state as SyncState, limit)));
        records.sort((a, b) => (a.id < b.id ? -1 : 1));
        print(records, () => {
          if (records.length === 0) out(`No ${states.join(' or ')} bills for tenant ${tenantId}.`);
          for (const r of records) {
            out(`${r.id}  ${r.kind === 'BILL' ? 'bill  ' : 'return'} ${r.number}  ${r.state}  attempts ${r.attempts}${r.lastError ? `  ${r.lastError}` : ''}`);
          }
        });
        return EXIT_OK;
      }

      case 'show': {
        const id = args[0];
        if (!id) throw new UsageError('Usage: cbms show <id>');
        const { cbms: c } = await open();
        const record = await c.get(id);
        if (!record) {
          err(`No bill with id ${id}.`);
          return EXIT_FAIL;
        }
        const audit: AuditEntry[] = [];
        for await (const entry of c.auditLog(record.tenantId, id)) audit.push(entry);
        print({ record, audit }, () => {
          const d = formatBillDates(record);
          out(`${record.kind === 'BILL' ? 'Invoice' : 'Credit note'} ${record.number}${record.refNumber ? ` (for ${record.refNumber})` : ''}`);
          out(`  state ${record.state}, attempts ${record.attempts}${record.lastResponseCode ? `, last IRD code ${record.lastResponseCode}` : ''}`);
          if (record.lastError) out(`  last error: ${record.lastError}`);
          out(`  issued ${d.ad} ${d.time} (BS ${d.bs}), fiscal year ${record.fiscalYear}, total Rs ${formatRupees(record.grandTotal)}`);
          if (record.syncedAt) out(`  synced ${when(record.syncedAt, new Date())}`);
          out(`  printed ${record.printCount} time(s)`);
          out(`  payload ${JSON.stringify(record.payload)}`);
          for (const a of audit) out(`  ${a.at.toISOString()}  ${a.action}${a.actor ? ` by ${a.actor}` : ''}${a.detail ? `  ${JSON.stringify(a.detail)}` : ''}`);
        });
        return EXIT_OK;
      }

      case 'sync': {
        const { cbms: c } = await open();
        const report = await c.syncOnce();
        print(report, () => {
          out(
            `Sent ${report.attempted}: synced ${report.synced}, retrying ${report.retrying}, failed ${report.failed}, ` +
              `rejected ${report.rejected}, waiting for original ${report.waiting}, paused ${report.paused}`,
          );
          if (report.offline) out('CBMS did not answer. Bills stay pending and go out on a later run.');
        });
        return report.offline ? EXIT_FAIL : EXIT_OK;
      }

      case 'retry': {
        const { cbms: c, config, tenantId } = await open();
        const ids = opts.all ? (await config.storage.findByState(tenantId, 'FAILED', 10_000)).map((r) => r.id) : [args[0]];
        if (!opts.all && !args[0]) throw new UsageError('Usage: cbms retry <id>, or cbms retry --all');
        const done: OutboxRecord[] = [];
        for (const id of ids) done.push(await c.retry(id!, opts.actor));
        print(done, () => {
          if (done.length === 0) out(`No FAILED bills for tenant ${tenantId}.`);
          for (const r of done) out(`${r.number} is PENDING again; it goes out on the next sync.`);
        });
        return EXIT_OK;
      }

      case 'resume': {
        const { cbms: c, tenantId } = await open();
        const resumed = await c.resumeTenant(tenantId, opts.actor);
        print({ tenantId, resumed }, () =>
          out(`Tenant ${tenantId} resumed: ${resumed} bill(s) back to PENDING. If the IRD still rejects the login, it pauses again after one try.`),
        );
        return EXIT_OK;
      }

      case 'test-login':
        return await testLogin();

      default:
        throw new UsageError(`Unknown command "${command}".`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      err(`cbms: ${error.message}`);
      err('Run "cbms help" for usage.');
      return EXIT_USAGE;
    }
    if (error instanceof CbmsError) {
      err(`cbms: ${error.message}`);
      if (error instanceof ValidationError) for (const issue of error.issues) err(`  ${issue.path}: ${issue.message}`);
      return EXIT_FAIL;
    }
    err(`cbms: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAIL;
  } finally {
    await cbms?.close();
    await loaded?.close?.();
  }

  /**
   * Sends a credit note for an invoice that cannot exist. A real CBMS should check the login
   * first: code 100 means wrong credentials, 105 (or 101) means the login was fine and the return
   * was refused, so nothing is stored. To be confirmed against the IRD sandbox in M0.
   */
  async function testLogin(): Promise<number> {
    const path = configPath();
    const config = path ? (loaded = await loadConfig(path)).config : undefined;
    const tenantId = opts.tenant ?? config?.defaultTenantId ?? 'default';
    const fromConfig = config
      ? await (typeof config.credentials === 'function' ? config.credentials(tenantId) : config.credentials)
      : undefined;
    const credentials: Credentials = {
      username: opts.user ?? fromConfig?.username ?? env.CBMS_USER ?? '',
      password: fromConfig?.password ?? env.CBMS_PASS ?? '',
      sellerPan: opts.pan ?? fromConfig?.sellerPan ?? env.CBMS_PAN ?? '',
    };
    const missing = Object.entries(credentials).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length > 0) {
      throw new UsageError(`Missing ${missing.join(', ')}: use the config, --user/--pan, or $CBMS_USER, $CBMS_PASS, $CBMS_PAN`);
    }
    const environment = (opts.env ?? config?.env ?? 'sandbox') as 'sandbox' | 'live';
    if (environment !== 'sandbox' && environment !== 'live') throw new UsageError('--env must be sandbox or live');
    const baseUrl = opts.url ?? config?.baseUrl;
    const client = createCbmsClient({
      env: environment,
      ...(baseUrl ? { baseUrl } : {}),
      ...(config?.returnCode101 ? { returnCode101: config.returnCode101 } : {}),
    });
    if (!isLocal(client.baseUrl) && !opts['confirm-remote']) {
      throw new UsageError(
        `${client.baseUrl} is not a local mock. The probe would go to a real CBMS server; add --confirm-remote if that is intended.`,
      );
    }

    const now = new Date();
    const bs = bsDateOf(now);
    const probeNumber = `LOGIN-TEST-${ulid()}`;
    const wire = toWireReturn(
      {
        seller_pan: credentials.sellerPan,
        buyer_pan: '',
        fiscal_year: fiscalYearOf(bs),
        buyer_name: 'Login test',
        ref_invoice_number: probeNumber,
        credit_note_number: probeNumber,
        credit_note_date: formatBsDate(bs),
        reason_for_return: 'Login test: not a real return',
        total_sales: 0,
        taxable_sales_vat: 0,
        vat: 0,
        excisable_amount: 0,
        excise: 0,
        taxable_sales_hst: 0,
        hst: 0,
        amount_for_esf: 0,
        esf: 0,
        export_sales: 0,
        tax_exempted_sales: 0,
      },
      credentials,
      { sentAt: now, isRealtime: true },
    );
    const result = await client.sendReturn(wire);
    const target = `${credentials.username} (PAN ${credentials.sellerPan}) at ${client.baseUrl}`;
    let ok: boolean;
    let message: string;
    if (result.ok) {
      ok = true;
      message =
        result.irdCode === 200
          ? `Login OK for ${target}. Warning: the server SAVED the probe return ${probeNumber}; it does not check the original first.`
          : `Login OK for ${target} (code ${result.irdCode}).`;
    } else if (result.error instanceof NeedsOriginalError) {
      ok = true;
      message = `Login OK for ${target}: the probe was refused with code ${result.error.irdCode} (no such invoice), so nothing was saved.`;
    } else if (result.error instanceof AuthError) {
      ok = false;
      message = `Login REJECTED for ${target} (code 100). Check the username, password and PAN.`;
    } else if (result.error instanceof DataError) {
      ok = false;
      message = `Inconclusive for ${target}: CBMS refused the probe itself (${result.error.message}).`;
    } else {
      ok = false;
      message = `Could not reach CBMS at ${client.baseUrl}: ${result.error.message}`;
    }
    print({ ok, irdCode: result.ok ? result.irdCode : (result.error.irdCode ?? null), message }, () => out(message));
    return ok ? EXIT_OK : EXIT_FAIL;
  }
}
