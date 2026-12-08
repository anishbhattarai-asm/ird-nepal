// The example POS as a transport-neutral service: handle(method, path, body) returns
// { status, body }. The Express example serves it over HTTP, the Electron example over IPC,
// and both load the same page from ../public.
// Amounts in requests are paisa (integers); responses show rupees as text, e.g. "5650.00".

import { fileURLToPath } from 'node:url';
import { bsDateOf, fiscalYearOf, formatBillDates, formatRupees, isCbmsError } from '@cbms-local/cbms';

/** Folder with index.html and pos.js. */
export const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

const STATUS_BY_CODE = {
  VALIDATION: 400,
  INVALID_PAN: 400,
  BS_OUT_OF_RANGE: 400,
  RETURN_EXCEEDS_ORIGINAL: 400,
  DUPLICATE_NUMBER: 409,
  NOT_FOUND: 404,
};

/** What the page shows for a stored bill or credit note. */
export function billView(record) {
  return {
    id: record.id,
    kind: record.kind,
    number: record.number,
    refNumber: record.refNumber ?? null,
    state: record.state,
    attempts: record.attempts,
    lastError: record.lastError ?? null,
    lastResponseCode: record.lastResponseCode ?? null,
    fiscalYear: record.fiscalYear,
    dates: formatBillDates(record),
    buyer: { name: record.payload.buyer_name, pan: record.payload.buyer_pan || null },
    lines: record.lines.map((l) => ({
      name: l.name,
      qty: l.qty,
      unitPrice: formatRupees(l.unitPrice),
      tax: l.tax,
      discount: formatRupees(l.lineDiscount + l.invoiceDiscount),
      /** Before VAT, after discounts: what the line adds to the sub-total. */
      amount: formatRupees(l.net),
      /** Including tax. */
      total: formatRupees(l.total),
    })),
    net: formatRupees(record.lines.reduce((a, l) => a + l.net, 0)),
    vat: formatRupees(record.lines.reduce((a, l) => a + l.vat, 0)),
    total: formatRupees(record.grandTotal),
    printCount: record.printCount,
  };
}

class NotFound extends Error {}

/**
 * @param {object} options
 * @param {import('@cbms-local/cbms').Cbms} options.cbms
 * @param {import('@cbms-local/cbms').CbmsStorage} options.storage  for listing recent bills
 * @param {string} options.sellerPan  printed on the bill
 * @param {string} [options.shopName]
 * @param {{ online: boolean }} [options.network]  demo switch to simulate the internet going down
 * @param {string} [options.tenantId]
 */
export function createPosService({ cbms, storage, sellerPan, shopName = 'Example Shop', network, tenantId = 'default' }) {
  const found = async (id) => {
    const record = await cbms.get(id);
    if (!record || record.tenantId !== tenantId) throw new NotFound(`No bill with id ${id}`);
    return record;
  };

  // Only known fields are passed on: the SDK refuses unknown ones, so typos cannot slip through.
  // Without a number the bill is numbered from a series (INV-83/84-000001, CN-...), one sequence
  // per fiscal year, taken only after the bill passes validation.
  async function issueInvoice(_params, body) {
    const { invoiceNumber, buyer, lines, discount } = body;
    const input = { issuedAt: new Date(), buyer, lines, ...(discount ? { discount } : {}) };
    const record = invoiceNumber ? await cbms.issueInvoice({ ...input, invoiceNumber }) : await cbms.issueInvoice(input, { series: 'INV' });
    return { status: 201, body: billView(record) };
  }

  // Returns the whole bill unless `lines` says which items; quantities and amounts are checked
  // against what is left on the original.
  async function returnBill([id], body) {
    const original = await found(id);
    const { reason, lines, creditNoteNumber } = body;
    const wholeBill = !lines;
    const note = {
      refInvoiceNumber: original.number,
      refFiscalYear: original.fiscalYear,
      reason,
      issuedAt: new Date(),
      lines: wholeBill
        ? original.lines.map((l) => ({
            name: l.name,
            qty: l.qty,
            unitPrice: l.unitPrice,
            tax: l.tax,
            ...(l.lineDiscount ? { discount: l.lineDiscount } : {}),
            ...(l.exciseRate !== undefined ? { exciseRate: l.exciseRate } : {}),
          }))
        : lines,
      ...(wholeBill && original.lines.some((l) => l.invoiceDiscount)
        ? { discount: original.lines.reduce((a, l) => a + l.invoiceDiscount, 0) }
        : {}),
    };
    const record = creditNoteNumber ? await cbms.issueCreditNote({ ...note, creditNoteNumber }) : await cbms.issueCreditNote(note, { series: 'CN' });
    return { status: 201, body: billView(record) };
  }

  async function listBills() {
    const fiscalYear = fiscalYearOf(bsDateOf(new Date()));
    const records = [];
    for await (const r of storage.listForReport(tenantId, fiscalYear)) records.push(r);
    return { status: 200, body: records.reverse().slice(0, 30).map(billView) };
  }

  async function getBill([id]) {
    const record = await found(id);
    return { status: 200, body: { ...billView(record), payload: record.payload } };
  }

  // Counts the print. The first print is the original; reprints carry "Copy of original - n".
  async function printBill([id], body) {
    const record = await found(id);
    const { printCount, label } = await cbms.markPrinted(record.id, body.actor);
    return {
      status: 200,
      body: { shopName, sellerPan, label, title: record.kind === 'BILL' ? 'TAX INVOICE' : 'CREDIT NOTE', ...billView({ ...record, printCount }) },
    };
  }

  async function retryBill([id], body) {
    const record = await found(id);
    return { status: 200, body: billView(await cbms.retry(record.id, body.actor)) };
  }

  async function syncNow() {
    return { status: 200, body: await cbms.syncOnce() };
  }

  async function status() {
    const [s, health] = await Promise.all([cbms.status(tenantId), cbms.health(tenantId)]);
    return { status: 200, body: { shopName, status: s, health, calendar: cbms.calendarStatus(), network: network ? network.online : null } };
  }

  async function setNetwork(_params, body) {
    if (!network) return { status: 404, body: { error: 'Only available with the built-in mock CBMS', code: 'NOT_FOUND' } };
    network.online = Boolean(body.online);
    return { status: 200, body: { online: network.online } };
  }

  const routes = [
    ['POST', /^\/api\/invoices$/, issueInvoice],
    ['GET', /^\/api\/bills$/, listBills],
    ['GET', /^\/api\/bills\/([^/]+)$/, getBill],
    ['POST', /^\/api\/bills\/([^/]+)\/return$/, returnBill],
    ['POST', /^\/api\/bills\/([^/]+)\/print$/, printBill],
    ['POST', /^\/api\/bills\/([^/]+)\/retry$/, retryBill],
    ['POST', /^\/api\/sync$/, syncNow],
    ['GET', /^\/api\/status$/, status],
    ['POST', /^\/api\/network$/, setNetwork],
  ];

  return {
    /** Runs one API request. Never throws: errors come back as { status, body: { error, code } }. */
    async handle(method, path, body) {
      for (const [m, pattern, run] of routes) {
        const match = pattern.exec(path);
        if (!match || m !== method) continue;
        try {
          const params = match.slice(1).map((p) => decodeURIComponent(p));
          return await run(params, body && typeof body === 'object' ? body : {});
        } catch (error) {
          if (error instanceof NotFound) return { status: 404, body: { error: error.message, code: 'NOT_FOUND' } };
          if (isCbmsError(error)) {
            return {
              status: STATUS_BY_CODE[error.code] ?? 500,
              body: { error: error.message, code: error.code, ...(error.issues ? { issues: error.issues } : {}) },
            };
          }
          console.error(error);
          return { status: 500, body: { error: 'Something went wrong', code: 'INTERNAL' } };
        }
      }
      return { status: 404, body: { error: `No route ${method} ${path}`, code: 'NOT_FOUND' } };
    },

    /** For a /health endpoint: 'ok', 'degraded' or 'down'. */
    health: () => cbms.health(tenantId),
  };
}
