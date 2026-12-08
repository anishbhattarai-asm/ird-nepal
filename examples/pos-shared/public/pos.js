// The example POS page. Loaded by index.html (no inline script, so a strict CSP can apply).
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let shownBills = '';
const STATE_CLASS = { SYNCED: 'ok', PENDING: 'warn', RETRYING: 'warn', WAITING_ORIGINAL: 'warn', PAUSED_AUTH: 'bad', FAILED: 'bad', REJECTED: 'bad' };

// "12.5" -> 1250 paisa, exactly (no float maths).
function toPaisa(text) {
  const t = String(text).trim() || '0';
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return NaN;
  const [rupees, paisa = ''] = t.split('.');
  return Number(rupees) * 100 + Number((paisa + '00').slice(0, 2));
}

// Electron's preload exposes posBridge (IPC to the main process); in a browser, plain HTTP.
async function api(method, path, body) {
  if (window.posBridge) {
    const res = await window.posBridge.request(method, path, body ?? null);
    if (res.status >= 400) throw Object.assign(new Error(res.body?.error || 'Request failed'), { data: res.body });
    return res.body;
  }
  const res = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { data });
  return data;
}

function showError(error) {
  const issues = (error.data && error.data.issues) || [];
  $('#msg').innerHTML = `<span class="bad">${esc(error.message)}</span>` +
    (issues.length ? '<ul>' + issues.map((i) => `<li>${esc(i.path)}: ${esc(i.message)}</li>`).join('') + '</ul>' : '');
}

function addItem(name = '', qty = '1', price = '', tax = 'VAT') {
  const tr = document.createElement('tr');
  tr.innerHTML = `<td><input class="name" placeholder="Item"></td>
    <td style="width:70px"><input class="qty" inputmode="decimal"></td>
    <td style="width:100px"><input class="price" inputmode="decimal" placeholder="Rs"></td>
    <td style="width:100px"><select class="tax"><option>VAT</option><option>EXEMPT</option><option>EXPORT</option></select></td>
    <td><button class="small" type="button" title="Remove">x</button></td>`;
  tr.querySelector('.name').value = name;
  tr.querySelector('.qty').value = qty;
  tr.querySelector('.price').value = price;
  tr.querySelector('.tax').value = tax;
  tr.querySelector('button').onclick = () => tr.remove();
  $('#items').append(tr);
}

async function issue() {
  $('#msg').textContent = '';
  const lines = [...$('#items').children].map((tr) => ({
    name: tr.querySelector('.name').value,
    qty: Number(tr.querySelector('.qty').value),
    unitPrice: toPaisa(tr.querySelector('.price').value),
    tax: tr.querySelector('.tax').value,
  }));
  if (lines.some((l) => Number.isNaN(l.unitPrice))) return showError(new Error('Prices are rupees with at most 2 decimals, like 250 or 12.50'));
  const discount = toPaisa($('#discount').value);
  if (Number.isNaN(discount)) return showError(new Error('Discount is rupees with at most 2 decimals'));
  const pan = $('#pan').value.trim();
  try {
    const bill = await api('POST', '/api/invoices', { buyer: { name: $('#buyer').value, ...(pan ? { pan } : {}) }, lines, discount });
    $('#msg').innerHTML = `Issued <b>${esc(bill.number)}</b> for Rs ${esc(bill.total)}: stored, <span class="state warn">${esc(bill.state)}</span> until CBMS confirms.`;
    $('#items').innerHTML = '';
    addItem();
    $('#discount').value = '';
    refresh();
  } catch (error) {
    showError(error);
  }
}

async function act(action, id) {
  try {
    if (action === 'print') return showPrint(await api('POST', `/api/bills/${id}/print`, {}));
    if (action === 'return') await api('POST', `/api/bills/${id}/return`, { reason: $('#reason').value });
    if (action === 'retry') await api('POST', `/api/bills/${id}/retry`, {});
    refresh();
  } catch (error) {
    showError(error);
  }
}

function showPrint(b) {
  $('#paper').innerHTML = `
    ${b.label ? `<div class="copy">${esc(b.label)}</div>` : ''}
    <div style="text-align:center"><b>${esc(b.shopName)}</b><br>PAN ${esc(b.sellerPan)}<br><b>${esc(b.title)}</b></div>
    <p>No. ${esc(b.number)}${b.refNumber ? ` (for invoice ${esc(b.refNumber)})` : ''}<br>
    Date: ${esc(b.dates.bs)} BS (${esc(b.dates.ad)} AD) ${esc(b.dates.time)}<br>
    Buyer: ${esc(b.buyer.name)}${b.buyer.pan ? `, PAN ${esc(b.buyer.pan)}` : ''}</p>
    <table><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead><tbody>
    ${b.lines.map((l) => `<tr><td>${esc(l.name)}${l.tax !== 'VAT' ? ` (${esc(l.tax)})` : ''}</td><td class="num">${esc(l.qty)}</td><td class="num">${esc(l.unitPrice)}</td><td class="num">${esc(l.amount)}</td></tr>`).join('')}
    </tbody></table>
    <p class="num">Sub-total (before VAT, after discount): ${esc(b.net)}<br>VAT 13%: ${esc(b.vat)}<br><b>Total: Rs ${esc(b.total)}</b></p>
    <div class="row noprint" style="justify-content:flex-end"><button type="button" id="print-now">Print</button><button type="button" id="close">Close</button></div>`;
  $('#print').style.display = 'block';
  $('#print-now').onclick = () => window.print();
  $('#close').onclick = () => ($('#print').style.display = 'none');
  refresh();
}

async function refresh() {
  try {
    const [s, bills] = await Promise.all([api('GET', '/api/status'), api('GET', '/api/bills')]);
    $('#shop').textContent = s.shopName;
    $('#health').innerHTML = `CBMS <b class="${s.health === 'ok' ? 'ok' : s.health === 'down' ? 'bad' : 'warn'}">${esc(s.health)}</b>`;
    $('#counts').textContent = `synced ${s.status.synced}, waiting ${s.status.unsynced}, failed ${s.status.failed + s.status.rejected}`;
    $('#calendar').innerHTML = `BS calendar to ${esc(s.calendar.lastSupportedBs)}: <span class="${s.calendar.daysLeft <= 60 ? 'warn' : ''}">${esc(s.calendar.daysLeft)} days left</span>`;
    if (s.network !== null) {
      $('#net-wrap').style.display = 'flex';
      if (document.activeElement !== $('#net')) $('#net').checked = s.network;
    }
    // Redraw only on change, so buttons are not replaced under the cashier's pointer.
    const key = JSON.stringify(bills);
    if (key === shownBills) return;
    shownBills = key;
    $('#bills').innerHTML = bills.map((b) => `<tr>
      <td>${b.kind === 'RETURN' ? 'Credit ' : ''}${esc(b.number)}${b.refNumber ? `<div class="muted">for ${esc(b.refNumber)}</div>` : ''}</td>
      <td>${esc(b.dates.bs)}<div class="muted">${esc(b.dates.ad)} ${esc(b.dates.time)}</div></td>
      <td>${esc(b.buyer.name)}</td>
      <td class="num">${b.kind === 'RETURN' ? '-' : ''}${esc(b.total)}</td>
      <td><span class="state ${STATE_CLASS[b.state] || ''}">${esc(b.state)}</span>${b.lastError ? `<div class="muted">${esc(b.lastError)}</div>` : ''}</td>
      <td class="row">
        <button class="small" data-act="print" data-id="${esc(b.id)}">Print</button>
        ${b.kind === 'BILL' ? `<button class="small" data-act="return" data-id="${esc(b.id)}">Return</button>` : ''}
        ${b.state === 'FAILED' || b.state === 'REJECTED' ? `<button class="small" data-act="retry" data-id="${esc(b.id)}">Retry</button>` : ''}
      </td></tr>`).join('') || '<tr><td colspan="6" class="muted">No bills yet.</td></tr>';
  } catch (error) {
    $('#health').innerHTML = '<b class="bad">POS server unreachable</b>';
  }
}

$('#bills').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-act]');
  if (button) act(button.dataset.act, button.dataset.id);
});
$('#net').onchange = () => api('POST', '/api/network', { online: $('#net').checked }).then(refresh);
$('#add').onclick = () => addItem();
$('#issue').onclick = issue;
addItem('Rice 25kg', '2', '2500');
addItem('Vegetables', '1', '300', 'EXEMPT');
refresh();
setInterval(refresh, 2000);
