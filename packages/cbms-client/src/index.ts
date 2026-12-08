import {
  AuthError,
  ConfigError,
  DataError,
  NeedsOriginalError,
  TransientError,
  type WireBill,
  type WireReturn,
} from '@cbms-local/cbms-core';

/** The live CBMS host from the IRD's published spec. HTTPS only. */
export const LIVE_BASE_URL = 'https://cbapi.ird.gov.np';

export type Endpoint = 'bill' | 'return';

export const ENDPOINT_PATHS: Record<Endpoint, string> = { bill: '/api/bill', return: '/api/billreturn' };

export interface CbmsClientOptions {
  env: 'sandbox' | 'live';
  /**
   * Required for 'sandbox' (its URL is not in the spec) and for the mock server.
   * Must be https, except for localhost.
   */
  baseUrl?: string;
  /** Whole request, connect to last byte. Default 15000. */
  timeoutMs?: number;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  /**
   * What code 101 means on the return endpoint. The spec contradicts itself:
   * 'needsOriginal' reads it as "bill does not exist" (default), 'duplicate' as "already exists".
   */
  returnCode101?: 'needsOriginal' | 'duplicate';
}

export type SendResult =
  | { ok: true; irdCode: number; duplicate: boolean; httpStatus: number }
  | { ok: false; error: AuthError | DataError | NeedsOriginalError | TransientError; httpStatus?: number };

/**
 * One request in, one typed result out. No retries here: those live in the sync engine.
 * Never throws, except a ConfigError from the IRD guard (see assertIrdAllowed).
 */
export interface CbmsClient {
  readonly baseUrl: string;
  sendBill(body: WireBill): Promise<SendResult>;
  sendReturn(body: WireReturn): Promise<SendResult>;
}

/** Name of the env var that switches the IRD guard on. Tests and examples set it to "1". */
export const IRD_GUARD_ENV = 'CBMS_IRD_GUARD';
/** Name of the env var that lets a guarded process reach an IRD host anyway. */
export const IRD_ALLOW_ENV = 'CBMS_ALLOW_IRD';

const env = (): Record<string, string | undefined> => globalThis.process?.env ?? {};

/** True for any URL or host name that contains ird.gov.np, in any letter case. */
export function isIrdUrl(url: string): boolean {
  return url.toLowerCase().includes('ird.gov.np');
}

/**
 * The IRD guard. When $CBMS_IRD_GUARD is "1" (tests and the examples set it), any URL containing
 * ird.gov.np throws a ConfigError unless $CBMS_ALLOW_IRD is "1". The client checks when it is
 * created and again before building each request, so a guarded process cannot reach the IRD by
 * accident. Production apps do not set CBMS_IRD_GUARD and are unaffected.
 */
export function assertIrdAllowed(url: string): void {
  const e = env();
  if (e[IRD_GUARD_ENV] === '1' && isIrdUrl(url) && e[IRD_ALLOW_ENV] !== '1') {
    throw new ConfigError(
      `Refusing ${url}: the IRD guard is on (${IRD_GUARD_ENV}=1) and this is an IRD host. Set ${IRD_ALLOW_ENV}=1 only if reaching the IRD is really intended.`,
    );
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_BODY_IN_MESSAGE = 200;

function resolveBaseUrl(options: CbmsClientOptions): string {
  const raw = options.baseUrl ?? (options.env === 'live' ? LIVE_BASE_URL : undefined);
  if (raw === undefined) {
    throw new ConfigError('The CBMS sandbox URL is not in the IRD spec: pass baseUrl for env "sandbox"');
  }
  assertIrdAllowed(raw);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`baseUrl is not a URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new ConfigError('CBMS requests carry the IRD password: baseUrl must use https (http only for localhost)');
  }
  if (url.username || url.password) throw new ConfigError('baseUrl must not contain credentials');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** Reads the IRD's reply body: a bare number such as `200`, possibly quoted. */
export function parseIrdCode(body: string): number | undefined {
  const text = body.trim().replace(/^"(.*)"$/, '$1').trim();
  return /^\d{3}$/.test(text) ? Number(text) : undefined;
}

function snippet(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_BODY_IN_MESSAGE ? `${flat.slice(0, MAX_BODY_IN_MESSAGE)}...` : flat;
}

/** Maps an HTTP status and body to a result. Exported for tests and for anyone building their own transport. */
export function interpretResponse(
  endpoint: Endpoint,
  httpStatus: number,
  body: string,
  returnCode101: 'needsOriginal' | 'duplicate' = 'needsOriginal',
): SendResult {
  if (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500) {
    return { ok: false, httpStatus, error: new TransientError('http', `CBMS answered HTTP ${httpStatus}`) };
  }
  if (httpStatus === 400 || httpStatus === 422) {
    return { ok: false, httpStatus, error: new DataError(`CBMS rejected the request: HTTP ${httpStatus} ${snippet(body)}`) };
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    // 401/403/404 and friends usually mean a proxy, firewall or wrong URL, not a bad bill.
    return { ok: false, httpStatus, error: new TransientError('http', `CBMS answered HTTP ${httpStatus}`) };
  }
  const code = parseIrdCode(body);
  switch (code) {
    case 200:
      return { ok: true, irdCode: 200, duplicate: false, httpStatus };
    case 100:
      return { ok: false, httpStatus, error: new AuthError() };
    case 101:
      if (endpoint === 'bill' || returnCode101 === 'duplicate') {
        // Already in CBMS: a retry after a lost response. That is success.
        return { ok: true, irdCode: 101, duplicate: true, httpStatus };
      }
      return { ok: false, httpStatus, error: new NeedsOriginalError('CBMS has no original bill for this return (code 101)', { irdCode: 101 }) };
    case 102:
      return { ok: false, httpStatus, error: new DataError('CBMS could not save the record (code 102)', { irdCode: 102 }) };
    case 103:
      return { ok: false, httpStatus, error: new TransientError('ird', 'CBMS had an unknown exception (code 103)', { irdCode: 103 }) };
    case 104:
      return { ok: false, httpStatus, error: new DataError('CBMS says the model is invalid (code 104)', { irdCode: 104 }) };
    case 105:
      if (endpoint === 'return') {
        return { ok: false, httpStatus, error: new NeedsOriginalError('CBMS has no original bill for this return (code 105)', { irdCode: 105 }) };
      }
      break;
  }
  return {
    ok: false,
    httpStatus,
    error: new TransientError('unexpected-response', `Unexpected CBMS reply: ${snippet(body) || '(empty)'}`),
  };
}

export function createCbmsClient(options: CbmsClientOptions): CbmsClient {
  const baseUrl = resolveBaseUrl(options);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const doFetch = options.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') throw new ConfigError('No fetch available: use Node 22+ or pass options.fetch');

  async function send(endpoint: Endpoint, body: WireBill | WireReturn): Promise<SendResult> {
    // Checked again here, before the body is serialized, in case the guard was switched on later.
    assertIrdAllowed(baseUrl);
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await doFetch(baseUrl + ENDPOINT_PATHS[endpoint], {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/plain, */*' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      return { ok: false, error: networkError(error) };
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      // Headers arrived but the body did not: the IRD may or may not have saved the bill.
      return { ok: false, httpStatus: response.status, error: networkError(error) };
    }
    return interpretResponse(endpoint, response.status, text, options.returnCode101);
  }

  return {
    baseUrl,
    sendBill: (body) => send('bill', body),
    sendReturn: (body) => send('return', body),
  };
}

function networkError(error: unknown): TransientError {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new TransientError('timeout', 'No reply from CBMS before the timeout');
  }
  // Keep only the low-level reason (ECONNREFUSED, ENOTFOUND, ...). Never the request.
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
  const reason = (cause as { code?: string } | undefined)?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error));
  return new TransientError('network', `Could not reach CBMS: ${reason}`);
}
