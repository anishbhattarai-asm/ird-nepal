// The POS web app: a JSON API over the CBMS SDK plus a one-page front end in public/.
// Amounts in requests are paisa (integers); responses show rupees as text, e.g. "5650.00".

import { fileURLToPath } from 'node:url';
import express from 'express';
import { bsDateOf, fiscalYearOf, formatBillDates, formatRupees, isCbmsError } from '@cbms-local/cbms';

const STATUS_BY_CODE = {
  VALIDATION: 400,
  INVALID_PAN: 400,
  BS_OUT_OF_RANGE: 400,
  RETURN_EXCEEDS_ORIGINAL: 400,
  DUPLICATE_NUMBER: 409,
  NOT_FOUND: 404,
};

/** Bill numbers for the demo. A real POS needs a gap-free series per fiscal year. */
function numberSeries(prefix) {
  let last = 0;
  return () => {
    const now = Math.max(Date.now(), last + 1);
    last = now;
    return `${prefix}-${now.toString(36).toUpperCase()}`;
  };
}

/** What the front end shows for a stored bill or credit note. */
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

/**
 * @param {object} options
 * @param {import('@cbms-local/cbms').Cbms} options.cbms
 * @param {import('@cbms-local/cbms').CbmsStorage} options.storage  for listing recent bills
 * @param {string} [options.shopName]
 * @param {string} options.sellerPan  printed on the bill
 * @param {{ online: boolean }} [options.network]  demo switch to simulate the internet going down
 */
export function createApp({ cbms, storage, sellerPan, shopName = 'Example Shop', network, tenantId = 'default' }) {
  const app = express();
  const nextInvoice = numberSeries('INV');
  const nextCreditNote = numberSeries('CN');

  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  const found = async (id) => {
    const record = await cbms.get(id);
    if (!record || record.tenantId !== tenantId) {
      const error = new Error(`No bill with id ${id}`);
      error.status = 404;
      throw error;
    }
    return record;
  };

  // Only known fields are passed on: the SDK refuses unknown ones, so typos cannot slip through.
  app.post('/api/invoices', async (req, res) => {
    const { invoiceNumber, buyer, lines, discount } = req.body ?? {};
    const record = await cbms.issueInvoice({
      invoiceNumber: invoiceNumber || nextInvoice(),
      issuedAt: new Date(),
      buyer,
      lines,
      ...(discount ? { discount } : {}),
    });
    res.status(201).json(billView(record));
  });

  // Returns the whole bill unless `lines` says which items; quantities and amounts are checked
  // against what is left on the original.
  app.post('/api/bills/:id/return', async (req, res) => {
    const original = await found(req.params.id);
    const { reason, lines, creditNoteNumber } = req.body ?? {};
    const wholeBill = !lines;
    const record = await cbms.issueCreditNote({
      creditNoteNumber: creditNoteNumber || nextCreditNote(),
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
    });
    res.status(201).json(billView(record));
  });

  app.get('/api/bills', async (_req, res) => {
    const fiscalYear = fiscalYearOf(bsDateOf(new Date()));
    const records = [];
    for await (const r of storage.listForReport(tenantId, fiscalYear)) records.push(r);
    res.json(records.reverse().slice(0, 30).map(billView));
  });

  app.get('/api/bills/:id', async (req, res) => {
    const record = await found(req.params.id);
    res.json({ ...billView(record), payload: record.payload });
  });

  // Counts the print. The first print is the original; reprints carry "Copy of original - n".
  app.post('/api/bills/:id/print', async (req, res) => {
    const record = await found(req.params.id);
    const { printCount, label } = await cbms.markPrinted(record.id, req.body?.actor);
    res.json({ shopName, sellerPan, label, title: record.kind === 'BILL' ? 'TAX INVOICE' : 'CREDIT NOTE', ...billView({ ...record, printCount }) });
  });

  app.post('/api/bills/:id/retry', async (req, res) => {
    const record = await found(req.params.id);
    res.json(billView(await cbms.retry(record.id, req.body?.actor)));
  });

  app.post('/api/sync', async (_req, res) => {
    res.json(await cbms.syncOnce());
  });

  app.get('/api/status', async (_req, res) => {
    const [status, health] = await Promise.all([cbms.status(tenantId), cbms.health(tenantId)]);
    res.json({ shopName, status, health, calendar: cbms.calendarStatus(), network: network ? network.online : null });
  });

  app.post('/api/network', (req, res) => {
    if (!network) return res.status(404).json({ error: 'Only available with the built-in mock CBMS' });
    network.online = Boolean(req.body?.online);
    res.json({ online: network.online });
  });

  app.get('/health', async (_req, res) => {
    const health = await cbms.health(tenantId);
    res.status(health === 'down' ? 503 : 200).json({ health });
  });

  app.use((error, _req, res, _next) => {
    if (isCbmsError(error)) {
      return res.status(STATUS_BY_CODE[error.code] ?? 500).json({
        error: error.message,
        code: error.code,
        ...(error.issues ? { issues: error.issues } : {}),
      });
    }
    if (error.status === 404) return res.status(404).json({ error: error.message, code: 'NOT_FOUND' });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Body is not valid JSON', code: 'BAD_JSON' });
    console.error(error);
    res.status(500).json({ error: 'Something went wrong', code: 'INTERNAL' });
  });

  return app;
}
