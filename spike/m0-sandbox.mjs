#!/usr/bin/env node
// M0 sandbox spike: raw fetch, no SDK. Sends a handful of probe bills and returns to a CBMS
// server and prints what it answers, to settle the open questions in ARCHITECTURE.md section 22.
//
// Dry run (default) prints the requests without sending anything:
//   node spike/m0-sandbox.mjs
// Send for real (only to a server you are allowed to test against):
//   CBMS_URL=https://... node spike/m0-sandbox.mjs --send
//
// Env: CBMS_URL (required with --send), CBMS_USER, CBMS_PASS, CBMS_PAN.
// User, password and PAN default to the public test login printed in the IRD spec.
// Results (without the password) are saved to spike/results-<time>.json.

import { writeFileSync } from 'node:fs';

const send = process.argv.includes('--send');
const base = (process.env.CBMS_URL ?? '').replace(/\/+$/, '');
const creds = {
  username: process.env.CBMS_USER ?? 'Test_CBMS',
  password: process.env.CBMS_PASS ?? 'test@321',
  seller_pan: process.env.CBMS_PAN ?? '999999999',
};
if (send && !/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(base)) {
  console.error('Set CBMS_URL to an https URL (or a localhost mock) to use --send.');
  process.exit(1);
}

// Today in Nepal, as BS. Hardcoded for the spike: update before running on another day,
// or take it from the SDK: node -e "import('@cbms-local/cbms').then(m=>console.log(m.formatBsDate(m.bsDateOf(new Date()))))"
const BS_TODAY = process.env.CBMS_BS_DATE ?? '2083.08.22';
const FY = process.env.CBMS_FY ?? '2083.084';
const run = Date.now().toString(36).toUpperCase();
const nowNepal = () => new Date(Date.now() + 345 * 60_000).toISOString().slice(0, 19) + '+05:45';

const amounts = (taxable, vat, total = taxable + vat) => ({
  total_sales: total,
  taxable_sales_vat: taxable,
  vat,
  excisable_amount: 0,
  excise: 0,
  taxable_sales_hst: 0,
  hst: 0,
  amount_for_esf: 0,
  esf: 0,
  export_sales: 0,
  tax_exempted_sales: 0,
});

const bill = (number, extra = {}) => ({
  ...creds,
  buyer_pan: '123456789',
  fiscal_year: FY,
  buyer_name: 'M0 Spike Buyer',
  invoice_number: number,
  invoice_date: BS_TODAY,
  ...amounts(1000, 130),
  isrealtime: true,
  datetimeClient: nowNepal(),
  ...extra,
});

const ret = (ref, number, extra = {}) => {
  const { invoice_number: _n, invoice_date: _d, ...rest } = bill(ref);
  return {
    ...rest,
    ref_invoice_number: ref,
    credit_note_number: number,
    credit_note_date: BS_TODAY,
    reason_for_return: 'M0 spike test return',
    ...amounts(500, 65),
    ...extra,
  };
};

const A = `M0-${run}-A`;
const probes = [
  ['bill', 'new bill (expect 200)', bill(A)],
  ['bill', 'same bill again (expect 101 duplicate)', bill(A)],
  ['billreturn', 'return for that bill (expect 200)', ret(A, `M0-${run}-CN1`)],
  ['billreturn', 'same return again: Q6, what does a duplicate return get?', ret(A, `M0-${run}-CN1`)],
  ['billreturn', 'return for a bill never sent: Q6, 101 or 105?', ret(`M0-${run}-NONE`, `M0-${run}-CN2`)],
  ['bill', 'walk-in buyer, empty PAN and name: Q3', bill(`M0-${run}-B`, { buyer_pan: '', buyer_name: '' })],
  ['bill', 'total_sales WITHOUT tax: Q1, is it validated?', bill(`M0-${run}-C`, amounts(1000, 130, 1000))],
  ['bill', 'total_sales clearly wrong: Q1, is it validated at all?', bill(`M0-${run}-D`, amounts(1000, 130, 1))],
  ['bill', 'fiscal_year as 2083/084: Q2', bill(`M0-${run}-E`, { fiscal_year: FY.replace('.', '/') })],
  ['bill', 'invoice_date without zero padding: Q2', bill(`M0-${run}-F`, { invoice_date: BS_TODAY.replace(/\.0/g, '.') })],
  ['bill', 'isrealtime false: Q4', bill(`M0-${run}-G`, { isrealtime: false })],
  ['bill', 'datetimeClient without offset', bill(`M0-${run}-H`, { datetimeClient: nowNepal().slice(0, 19) })],
  ['bill', 'wrong password (expect 100)', bill(`M0-${run}-I`, { password: `${creds.password}-wrong` })],
];

const results = [];
for (const [endpoint, label, body] of probes) {
  const shown = { ...body, password: '[REDACTED]' };
  if (!send) {
    console.log(`\n${label}\nPOST /api/${endpoint}\n${JSON.stringify(shown)}`);
    continue;
  }
  const started = Date.now();
  let status;
  let text;
  try {
    const res = await fetch(`${base}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    status = res.status;
    text = (await res.text()).slice(0, 300);
  } catch (error) {
    status = 'error';
    text = String(error?.cause?.code ?? error?.message ?? error);
  }
  const ms = Date.now() - started;
  results.push({ endpoint, label, status, reply: text, ms, request: shown });
  console.log(`${String(status).padEnd(5)} ${text.padEnd(8)} ${String(ms).padStart(5)} ms  ${label}`);
}

if (send) {
  const file = new URL(`./results-${run}.json`, import.meta.url);
  writeFileSync(file, JSON.stringify({ base, at: new Date().toISOString(), results }, null, 2));
  console.log(`\nSaved ${file.pathname}`);
} else {
  console.log('\nDry run: nothing was sent. Add --send and CBMS_URL to run the probes.');
}
