// The one IPC channel between the page and the main process. Everything the renderer sends is
// treated as untrusted: only GET or POST, only /api/ paths, plain-object bodies of bounded size.

export const CHANNEL = 'pos:request';

const MAX_PATH = 200;
const MAX_BODY = 100_000;

/** Returns an ipcMain.handle listener that runs checked requests against the POS service. */
export function createRequestHandler(service) {
  return async (_event, request) => {
    const bad = (error) => ({ status: 400, body: { error, code: 'BAD_REQUEST' } });
    if (!request || typeof request !== 'object') return bad('Request must be an object');
    const { method, path, body } = request;
    if (method !== 'GET' && method !== 'POST') return bad('Only GET and POST');
    if (typeof path !== 'string' || !path.startsWith('/api/') || path.length > MAX_PATH || path.includes('..')) return bad('Not an API path');
    if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) return bad('Body must be an object');
    if (body && JSON.stringify(body).length > MAX_BODY) return bad('Body too large');
    return service.handle(method, path, body ?? {});
  };
}
