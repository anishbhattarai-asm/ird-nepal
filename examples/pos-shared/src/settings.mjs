// Reads the example's settings from environment variables and refuses unsafe combinations.

import { isIrdUrl } from '@cbms-local/cbms';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The IRD's public test login from the CBMS spec. Accepted by the mock server. */
export const MOCK_LOGIN = { username: 'Test_CBMS', password: 'test@321', sellerPan: '999999999' };

/**
 * PORT           where the POS listens (default 3000)
 * CBMS_URL       a CBMS server; when unset, a mock CBMS starts in this process on MOCK_PORT (default 8080)
 * CBMS_ALLOW_REMOTE=1   required for any CBMS_URL that is not localhost, so bills cannot reach
 *                a real IRD server by accident
 * CBMS_ALLOW_IRD=1      additionally required for any CBMS_URL on an IRD host. The
 *                example also switches the SDK's IRD guard on (CBMS_IRD_GUARD=1).
 * CBMS_USER, CBMS_PASS, CBMS_PAN   the IRD login; required with a remote CBMS_URL
 * MONGO_URL, MONGO_DB   store bills in MongoDB instead of memory (memory loses them on restart)
 * BACKLOG_AGE_MS how old the oldest unsynced bill may get before a backlog warning (default 30 min)
 */
export function settingsFromEnv(env) {
  const port = Number(env.PORT ?? 3000);
  const mockPort = Number(env.MOCK_PORT ?? 8080);
  const cbmsUrl = env.CBMS_URL || undefined;
  let remote = false;
  if (cbmsUrl && isIrdUrl(cbmsUrl) && env.CBMS_ALLOW_IRD !== '1') {
    throw new Error(`CBMS_URL ${cbmsUrl} is an IRD server. The example never sends there unless CBMS_ALLOW_IRD=1 is set as well.`);
  }
  if (cbmsUrl) {
    let host;
    try {
      host = new URL(cbmsUrl).hostname;
    } catch {
      throw new Error(`CBMS_URL is not a URL: ${cbmsUrl}`);
    }
    remote = !LOCAL.has(host);
    if (remote && env.CBMS_ALLOW_REMOTE !== '1') {
      throw new Error(`CBMS_URL ${cbmsUrl} is not local. This example sends real bills there; set CBMS_ALLOW_REMOTE=1 if that is intended.`);
    }
  }
  const given = env.CBMS_USER || env.CBMS_PASS || env.CBMS_PAN;
  if (remote && !(env.CBMS_USER && env.CBMS_PASS && env.CBMS_PAN)) {
    throw new Error('A remote CBMS needs CBMS_USER, CBMS_PASS and CBMS_PAN.');
  }
  const credentials = given
    ? { username: env.CBMS_USER ?? '', password: env.CBMS_PASS ?? '', sellerPan: env.CBMS_PAN ?? '' }
    : MOCK_LOGIN;
  return {
    port,
    mockPort,
    cbmsUrl,
    credentials,
    mongoUrl: env.MONGO_URL || undefined,
    mongoDb: env.MONGO_DB || 'express_pos',
    backlogAgeMs: Number(env.BACKLOG_AGE_MS ?? 30 * 60_000),
  };
}
