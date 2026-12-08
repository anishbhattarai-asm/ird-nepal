import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Endpoint = 'bill' | 'return';

export interface MockUser {
  username: string;
  password: string;
  sellerPan: string;
}

/** The public test login from the IRD's CBMS spec. */
export const SPEC_TEST_USER: MockUser = { username: 'Test_CBMS', password: 'test@321', sellerPan: '999999999' };

/** A scripted reply for one upcoming request. */
export type Behavior = { when?: Endpoint } & (
  | { code: number }
  | { status: number; body?: string }
  | { hang: true }
  | { dropAfterSave: true }
  | { delayMs: number }
);

export interface MockServerOptions {
  /** 0 (default) picks a free port. */
  port?: number;
  host?: string;
  users?: MockUser[];
  /** Reply to a return whose credit note is already stored. Default 101. */
  returnDuplicateCode?: number;
  /** Reply to a return whose original bill is unknown. Default 105. */
  missingOriginalCode?: number;
}

export interface RecordedRequest {
  endpoint: Endpoint;
  body: Record<string, unknown>;
  at: Date;
  /** IRD code sent back, or what happened instead. */
  outcome: number | 'dropped' | 'hung' | `http ${number}`;
}

export interface MockServer {
  readonly url: string;
  /** Every request in arrival order. Bodies include the password; keep them out of logs. */
  readonly requests: RecordedRequest[];
  /** Stored bills by `seller_pan|fiscal_year|invoice_number`. */
  readonly bills: Map<string, Record<string, unknown>>;
  /** Stored returns by `seller_pan|fiscal_year|credit_note_number`. */
  readonly returns: Map<string, Record<string, unknown>>;
  /** Scripts the next matching requests, in order. Unscripted requests get normal processing. */
  enqueue(...behaviors: Behavior[]): void;
  /** Replaces the accepted logins, e.g. to simulate an IRD password change. */
  setUsers(users: MockUser[]): void;
  /** Clears stored data, requests and scripted behaviors, and restores the starting logins. */
  reset(): void;
  close(): Promise<void>;
}

const STRING_FIELDS = ['username', 'password', 'seller_pan', 'buyer_pan', 'fiscal_year', 'buyer_name', 'datetimeClient'];
const NUMBER_FIELDS = [
  'total_sales',
  'taxable_sales_vat',
  'vat',
  'excisable_amount',
  'excise',
  'taxable_sales_hst',
  'hst',
  'amount_for_esf',
  'esf',
  'export_sales',
  'tax_exempted_sales',
];
const BILL_FIELDS = ['invoice_number', 'invoice_date'];
const RETURN_FIELDS = ['ref_invoice_number', 'credit_note_number', 'credit_note_date', 'reason_for_return'];

function modelValid(endpoint: Endpoint, body: Record<string, unknown>): boolean {
  const strings = [...STRING_FIELDS, ...(endpoint === 'bill' ? BILL_FIELDS : RETURN_FIELDS)];
  return (
    strings.every((f) => typeof body[f] === 'string') &&
    NUMBER_FIELDS.every((f) => typeof body[f] === 'number' && Number.isFinite(body[f])) &&
    typeof body.isrealtime === 'boolean'
  );
}

export async function startMockServer(options: MockServerOptions = {}): Promise<MockServer> {
  const initialUsers = options.users ?? [SPEC_TEST_USER];
  let users = initialUsers;
  const returnDuplicateCode = options.returnDuplicateCode ?? 101;
  const missingOriginalCode = options.missingOriginalCode ?? 105;
  const requests: RecordedRequest[] = [];
  const bills = new Map<string, Record<string, unknown>>();
  const returns = new Map<string, Record<string, unknown>>();
  let queue: Behavior[] = [];

  function takeBehavior(endpoint: Endpoint): Behavior | undefined {
    const i = queue.findIndex((b) => b.when === undefined || b.when === endpoint);
    return i === -1 ? undefined : queue.splice(i, 1)[0];
  }

  /** What a real CBMS would do with the request. Saves it when accepted. */
  function process(endpoint: Endpoint, body: Record<string, unknown>): number {
    if (!modelValid(endpoint, body)) return 104;
    const user = users.find((u) => u.username === body.username && u.password === body.password);
    if (!user || user.sellerPan !== body.seller_pan) return 100;
    const pan = String(body.seller_pan);
    if (endpoint === 'bill') {
      const key = `${pan}|${body.fiscal_year}|${body.invoice_number}`;
      if (bills.has(key)) return 101;
      bills.set(key, body);
      return 200;
    }
    const hasOriginal = [...bills.values()].some((b) => b.seller_pan === pan && b.invoice_number === body.ref_invoice_number);
    if (!hasOriginal) return missingOriginalCode;
    const key = `${pan}|${body.fiscal_year}|${body.credit_note_number}`;
    if (returns.has(key)) return returnDuplicateCode;
    returns.set(key, body);
    return 200;
  }

  function reply(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0]?.toLowerCase();
    const endpoint: Endpoint | undefined = path === '/api/bill' ? 'bill' : path === '/api/billreturn' ? 'return' : undefined;
    if (req.method !== 'POST' || !endpoint) return reply(res, 404, '"Not found"');

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Record<string, unknown> = {};
    let parsed = true;
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) body = value as Record<string, unknown>;
      else parsed = false;
    } catch {
      parsed = false;
    }
    const record: RecordedRequest = { endpoint, body, at: new Date(), outcome: 0 };
    requests.push(record);

    const behavior = takeBehavior(endpoint);
    if (behavior && 'hang' in behavior) {
      record.outcome = 'hung';
      return; // never answer; close() tears the socket down
    }
    if (behavior && 'status' in behavior) {
      record.outcome = `http ${behavior.status}`;
      return reply(res, behavior.status, behavior.body ?? '');
    }
    if (behavior && 'code' in behavior) {
      record.outcome = behavior.code;
      return reply(res, 200, String(behavior.code));
    }
    if (behavior && 'delayMs' in behavior) await new Promise((r) => setTimeout(r, behavior.delayMs));

    const code = parsed ? process(endpoint, body) : 104;
    if (behavior && 'dropAfterSave' in behavior) {
      record.outcome = 'dropped';
      req.socket.destroy(); // saved, but the client never hears back
      return;
    }
    record.outcome = code;
    reply(res, 200, String(code));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 500, '"Mock server error"');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;

  return {
    url: `http://${host}:${address.port}`,
    requests,
    bills,
    returns,
    enqueue: (...behaviors) => {
      queue.push(...behaviors);
    },
    setUsers: (next) => {
      users = next;
    },
    reset: () => {
      users = initialUsers;
      requests.length = 0;
      bills.clear();
      returns.clear();
      queue = [];
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
