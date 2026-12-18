(() => {
'use strict';

// ------------------------------------------------------------ helpers
const $ = id => document.getElementById(id);
const view = $('view');
const render = (...kids) => view.replaceChildren(...kids.flat().filter(k => k != null && k !== false));
let me = null, currency = '', plansCache = [];

/** Build DOM safely: h('div', {class:'x', onclick}, 'text', child) */
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}

async function api(path, opts = {}) {
  const res = await fetch('/api/admin' + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Please log in'); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.className = 'toast', 3500);
}

const money = v => `${currency} ${Number(v || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const dt = ms => ms ? new Date(ms).toLocaleString() : '—';
const pill = s => h('span', { class: 'pill ' + s }, s);
const bytes = n => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n >= 1e3 ? (n / 1e3).toFixed(0) + ' KB' : n + ' B';
function duration(m) {
  if (m % 43200 === 0) return plural(m / 43200, 'month');
  if (m % 10080 === 0) return plural(m / 10080, 'week');
  if (m % 1440 === 0) return plural(m / 1440, 'day');
  if (m % 60 === 0) return plural(m / 60, 'hour');
  return plural(m, 'minute');
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function table(headers, rows, emptyText = 'Nothing here yet') {
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map(x => h('th', {}, x)))),
    h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: headers.length, class: 'empty' }, emptyText)))));
}

function modal(content) {
  const box = $('modalBox');
  box.replaceChildren(content);
  $('modal').classList.remove('hidden');
  const f = box.querySelector('input, select'); if (f) f.focus();
}
function closeModal() { $('modal').classList.add('hidden'); }
$('modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

function formData(form) { return Object.fromEntries(new FormData(form).entries()); }

async function loadPlans() { plansCache = await api('/plans'); return plansCache; }
const planOptions = (onlyActive) => plansCache.filter(p => !onlyActive || p.active)
  .map(p => h('option', { value: p.id }, `${p.name} — ${money(p.price)}`));

// ------------------------------------------------------------ auth
function showLogin() {
  $('app').classList.add('hidden'); $('login').classList.remove('hidden');
}
$('loginForm').onsubmit = async e => {
  e.preventDefault();
  $('loginErr').textContent = '';
  try { await api('/login', { method: 'POST', body: formData(e.target) }); e.target.reset(); start(); }
  catch (err) { $('loginErr').textContent = err.message; }
};
$('logoutBtn').onclick = async () => { await api('/logout', { method: 'POST' }).catch(() => {}); showLogin(); };

async function start() {
  try { me = await api('/me'); } catch { return showLogin(); }
  const s = await api('/settings');
  currency = s.currency;
  $('login').classList.add('hidden'); $('app').classList.remove('hidden');
  updateModeBadge(me.routerMode);
  route();
}
function updateModeBadge(mode) {
  const b = $('modeBadge');
  b.textContent = mode === 'mikrotik' ? 'Router: MikroTik' : 'Router: simulation';
  b.className = 'badge' + (mode === 'mikrotik' ? ' live' : '');
}

// ------------------------------------------------------------ routing
const pages = { dashboard, sell, vouchers, plans, active, payments, settings, logs };
let refreshTimer;
async function route() {
  clearInterval(refreshTimer);
  const name = (location.hash.slice(1) || 'dashboard').split('?')[0];
  const page = pages[name] || dashboard;
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + name));
  render(h('p', { class: 'hint' }, 'Loading…'));
  try { await page(); } catch (err) { render(h('div', { class: 'alert err' }, err.message)); }
}
window.addEventListener('hashchange', () => { if (me) route(); });

// ------------------------------------------------------------ dashboard
async function dashboard() {
  const s = await api('/stats');
  currency = s.currency;
  const v = s.vouchers;
  const max = Math.max(1, ...s.days.map(d => d.total));
  render(
    h('h1', {}, 'Dashboard'),
    s.routerMode === 'simulation' ? h('div', { class: 'alert warn' }, 'Simulation mode: no router is connected, logins are only recorded here. Connect your MikroTik in ', h('a', { href: '#settings' }, 'Settings'), '.') : null,
    s.routerError ? h('div', { class: 'alert err' }, 'Router not reachable: ' + s.routerError) : null,
    h('div', { class: 'grid stats' },
      stat('Revenue today', money(s.revenue.today.total), `${s.revenue.today.n} sales`),
      stat('Last 7 days', money(s.revenue.week.total), `${s.revenue.week.n} sales`),
      stat('Last 30 days', money(s.revenue.month.total), `${s.revenue.month.n} sales`),
      stat('Online now', s.activeSessions ?? '—', 'connected devices'),
      stat('Unused vouchers', v.unused || 0, `${v.active || 0} active · ${v.expired || 0} expired`),
    ),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h2', {}, 'Revenue, last 14 days'),
        h('div', { class: 'bars' }, s.days.map(d => h('div', { class: 'bar', title: `${d.date}: ${money(d.total)} (${d.count} sales)` },
          h('div', { style: `height:${(d.total / max) * 100}%` }), h('span', {}, d.date.slice(8)))))),
      h('div', { class: 'card' }, h('h2', {}, 'Top plans, 30 days'),
        table(['Plan', 'Sales', 'Revenue'], s.byPlan.map(p => h('tr', {}, h('td', {}, p.name), h('td', {}, p.n), h('td', {}, money(p.total)))), 'No sales yet')),
    ),
  );
  refreshTimer = setInterval(() => { if (location.hash === '#dashboard' || !location.hash) dashboard().catch(() => {}); }, 30000);
}
function stat(label, value, sub) {
  return h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), h('div', { class: 'sub' }, sub));
}

// ------------------------------------------------------------ sell (cash)
async function sell() {
  await loadPlans();
  const out = h('div');
  const form = h('form', { class: 'card', style: 'max-width:460px' },
    h('h2', {}, 'Cash sale'),
    h('p', { class: 'hint' }, 'Records the payment and gives you a voucher to hand to the customer.'),
    h('label', {}, 'Plan', h('select', { name: 'planId', required: true }, planOptions(false))),
    h('label', {}, 'Customer phone (optional)', h('input', { name: 'phone', type: 'tel' })),
    h('button', { class: 'btn primary', type: 'submit' }, 'Create voucher'),
  );
  form.onsubmit = async e => {
    e.preventDefault();
    try {
      const { voucher } = await api('/payments/cash', { method: 'POST', body: formData(form) });
      const plan = plansCache.find(p => p.id === voucher.plan_id);
      out.replaceChildren(h('div', { class: 'card voucher-result', style: 'max-width:460px;margin-top:16px' },
        h('div', {}, `${plan.name} · ${money(plan.price)}`),
        h('div', { class: 'code' }, voucher.code),
        h('button', { class: 'btn', onclick: () => printVouchers([{ ...voucher, plan_name: plan.name, price: plan.price, duration_minutes: plan.duration_minutes }]) }, 'Print'),
      ));
      toast('Voucher created');
    } catch (err) { toast(err.message, true); }
  };
  render(h('h1', {}, 'Sell voucher'), form, out);
}

// ------------------------------------------------------------ vouchers
async function vouchers() {
  await loadPlans();
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const state = { status: params.get('status') || '', plan: '', q: '', batch: params.get('batch') || '', offset: 0 };
  const list = h('div', { class: 'card' });
  const batchSel = h('select', { onchange: e => { state.batch = e.target.value; state.offset = 0; load(); } }, h('option', { value: '' }, 'All batches'));
  api('/batches').then(bs => bs.forEach(b => batchSel.append(h('option', { value: b.batch, selected: b.batch === state.batch }, `${b.batch} (${b.unused}/${b.n} unused)`))));

  let lastRows = [];
  async function load() {
    const q = new URLSearchParams({ limit: 100, offset: state.offset });
    for (const k of ['status', 'plan', 'q', 'batch']) if (state[k]) q.set(k, state[k]);
    const { rows, total } = await api('/vouchers?' + q);
    lastRows = rows;
    list.replaceChildren(
      table(['Code', 'Plan', 'Status', 'Batch', 'Activated', 'Expires', 'Device / phone', ''], rows.map(v => h('tr', {},
        h('td', { class: 'mono' }, v.code),
        h('td', {}, v.plan_name),
        h('td', {}, pill(v.status)),
        h('td', {}, v.batch || ''),
        h('td', {}, dt(v.activated_at)),
        h('td', {}, dt(v.expires_at)),
        h('td', {}, [v.mac, v.phone].filter(Boolean).join(' · ')),
        h('td', {}, h('div', { class: 'actions' },
          v.status === 'unused' || v.status === 'active' ? h('button', { class: 'btn small danger', onclick: () => disable(v) }, 'Disable') : null,
          v.status === 'unused' && v.source === 'batch' ? h('button', { class: 'btn small danger', onclick: () => del(v) }, 'Delete') : null,
        )),
      )), 'No vouchers match'),
      h('div', { class: 'toolbar', style: 'margin:12px 0 0' },
        h('span', { class: 'hint grow' }, `${total} voucher${total === 1 ? '' : 's'}${total > 100 ? `, showing ${state.offset + 1}–${Math.min(total, state.offset + 100)}` : ''}`),
        state.offset > 0 ? h('button', { class: 'btn small', onclick: () => { state.offset -= 100; load(); } }, '← Prev') : null,
        state.offset + 100 < total ? h('button', { class: 'btn small', onclick: () => { state.offset += 100; load(); } }, 'Next →') : null,
      ),
    );
  }
  async function disable(v) {
    if (!confirm(`Disable voucher ${v.code}? A connected user will be disconnected.`)) return;
    try { await api(`/vouchers/${v.id}/disable`, { method: 'POST' }); toast('Voucher disabled'); load(); } catch (e) { toast(e.message, true); }
  }
  async function del(v) {
    if (!confirm(`Delete unused voucher ${v.code}?`)) return;
    try { await api(`/vouchers/${v.id}`, { method: 'DELETE' }); toast('Voucher deleted'); load(); } catch (e) { toast(e.message, true); }
  }

  function downloadCsv() {
    const q = new URLSearchParams();
    for (const k of ['status', 'plan', 'q', 'batch']) if (state[k]) q.set(k, state[k]);
    const a = h('a', { href: '/api/admin/vouchers.csv?' + q, download: '' });
    document.body.append(a); a.click(); a.remove();
  }

  let searchTimer;
  render(
    h('h1', {}, 'Vouchers'),
    h('div', { class: 'toolbar' },
      h('input', { placeholder: 'Search code, phone, MAC', class: 'grow', oninput: e => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.q = e.target.value; state.offset = 0; load(); }, 300); } }),
      h('select', { onchange: e => { state.status = e.target.value; state.offset = 0; load(); } },
        ['', 'unused', 'active', 'expired', 'disabled'].map(s => h('option', { value: s, selected: s === state.status }, s || 'All statuses'))),
      h('select', { onchange: e => { state.plan = e.target.value; state.offset = 0; load(); } }, h('option', { value: '' }, 'All plans'), plansCache.map(p => h('option', { value: p.id }, p.name))),
      batchSel,
      h('button', { class: 'btn', onclick: () => printVouchers(lastRows.filter(v => v.status === 'unused')) }, 'Print unused shown'),
      h('button', { class: 'btn', title: 'Download every voucher matching these filters', onclick: downloadCsv }, 'Download CSV'),
      h('button', { class: 'btn primary', onclick: generateDialog }, '+ Generate'),
    ),
    list,
  );
  await load();
}

function generateDialog() {
  const form = h('form', {},
    h('h2', {}, 'Generate vouchers'),
    h('label', {}, 'Plan', h('select', { name: 'planId', required: true }, planOptions(false))),
    h('div', { class: 'row' },
      h('label', {}, 'How many', h('input', { name: 'count', type: 'number', min: 1, max: 1000, value: 20, required: true })),
      h('label', {}, 'Code length', h('input', { name: 'length', type: 'number', min: 6, max: 12, value: 8 }))),
    h('label', {}, 'Batch name (optional)', h('input', { name: 'batch', placeholder: 'e.g. Shop A, December' })),
    h('div', { class: 'modal-actions' },
      h('button', { type: 'button', class: 'btn', onclick: closeModal }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Generate')),
  );
  form.onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('/vouchers/generate', { method: 'POST', body: formData(form) });
      closeModal();
      toast(`${r.vouchers.length} vouchers created in batch ${r.batch}`);
      const plan = plansCache.find(p => String(p.id) === String(formData(form).planId));
      if (confirm('Print them now?')) printVouchers(r.vouchers.map(v => ({ ...v, plan_name: plan.name, price: plan.price, duration_minutes: plan.duration_minutes })));
      location.hash = '#vouchers?batch=' + encodeURIComponent(r.batch);
    } catch (err) { toast(err.message, true); }
  };
  modal(form);
}

async function printVouchers(list) {
  if (!list.length) return toast('No unused vouchers to print', true);
  const s = await api('/settings');
  const plans = Object.fromEntries(plansCache.map(p => [p.id, p]));
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print', true);
  const d = w.document;
  d.title = 'Vouchers';
  const style = d.createElement('style');
  style.textContent = `body{font-family:system-ui,sans-serif;margin:12px}.g{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
    .v{border:1px dashed #555;border-radius:8px;padding:10px;text-align:center;break-inside:avoid}
    .n{font-weight:700}.c{font-family:Consolas,monospace;font-size:20px;letter-spacing:3px;margin:6px 0;font-weight:700}
    .s{font-size:11px;color:#444}@media print{button{display:none}}`;
  d.head.append(style);
  const btn = d.createElement('button'); btn.textContent = 'Print'; btn.onclick = () => w.print(); btn.style.marginBottom = '10px';
  const g = d.createElement('div'); g.className = 'g';
  for (const v of list) {
    const p = plans[v.plan_id] || {};
    const card = d.createElement('div'); card.className = 'v';
    const add = (cls, text) => { const e = d.createElement('div'); e.className = cls; e.textContent = text; card.append(e); };
    add('n', s.site_name);
    add('s', `${v.plan_name || p.name} · ${money(v.price ?? p.price)}`);
    add('c', v.code);
    add('s', `Valid ${duration(v.duration_minutes || p.duration_minutes)} from first login`);
    g.append(card);
  }
  d.body.append(btn, g);
}

// ------------------------------------------------------------ plans
async function plans() {
  await loadPlans();
  render(
    h('div', { class: 'toolbar' }, h('h1', { class: 'grow', style: 'margin:0' }, 'Plans'), h('button', { class: 'btn primary', onclick: () => planDialog() }, '+ New plan')),
    h('div', { class: 'card' }, table(['Name', 'Price', 'Duration', 'Data', 'Speed (up/down)', 'Devices', 'Portal', 'Vouchers', ''],
      plansCache.map(p => h('tr', {},
        h('td', {}, h('b', {}, p.name)),
        h('td', {}, money(p.price)),
        h('td', {}, duration(p.duration_minutes)),
        h('td', {}, p.data_limit_mb ? (p.data_limit_mb >= 1024 ? p.data_limit_mb / 1024 + ' GB' : p.data_limit_mb + ' MB') : 'Unlimited'),
        h('td', {}, p.rate_limit || 'Unlimited'),
        h('td', {}, p.shared_users),
        h('td', {}, p.active ? pill('active') : pill('expired')),
        h('td', {}, p.voucher_count),
        h('td', {}, h('div', { class: 'actions' },
          h('button', { class: 'btn small', onclick: () => planDialog(p) }, 'Edit'),
          p.voucher_count ? null : h('button', { class: 'btn small danger', onclick: () => deletePlan(p) }, 'Delete'))),
      )))),
    h('p', { class: 'hint' }, 'Each plan becomes a MikroTik hotspot user profile (hsb-plan-<id>) carrying its speed limit and device count. Time and data limits are set per voucher.'),
  );
}

function planDialog(p = { name: '', price: '', duration_minutes: 60, data_limit_mb: 0, rate_limit: '', shared_users: 1, active: 1 }) {
  const units = [[43200, 'months'], [10080, 'weeks'], [1440, 'days'], [60, 'hours'], [1, 'minutes']];
  const [unit] = units.find(([u]) => p.duration_minutes % u === 0);
  const form = h('form', {},
    h('h2', {}, p.id ? 'Edit plan' : 'New plan'),
    h('label', {}, 'Name', h('input', { name: 'name', value: p.name, required: true, placeholder: 'e.g. 1 Day' })),
    h('div', { class: 'row' },
      h('label', {}, `Price (${currency})`, h('input', { name: 'price', type: 'number', step: '0.01', min: 0, value: p.price, required: true })),
      h('label', {}, 'Devices per voucher', h('input', { name: 'shared_users', type: 'number', min: 1, value: p.shared_users }))),
    h('div', { class: 'row' },
      h('label', {}, 'Duration', h('input', { name: 'dur', type: 'number', min: 1, value: p.duration_minutes / unit, required: true })),
      h('label', {}, 'Unit', h('select', { name: 'unit' }, units.map(([u, n]) => h('option', { value: u, selected: u === unit }, n))))),
    h('div', { class: 'row' },
      h('label', {}, 'Data limit (MB)', h('input', { name: 'data_limit_mb', type: 'number', min: 0, value: p.data_limit_mb }), h('div', { class: 'hint' }, '0 = unlimited')),
      h('label', {}, 'Speed limit', h('input', { name: 'rate_limit', value: p.rate_limit, placeholder: '2M/5M' }), h('div', { class: 'hint' }, 'upload/download, empty = unlimited'))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: !!p.active }), 'Show on portal for online purchase'),
    h('div', { class: 'modal-actions' },
      h('button', { type: 'button', class: 'btn', onclick: closeModal }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, 'Save')),
  );
  form.onsubmit = async e => {
    e.preventDefault();
    const d = formData(form);
    const body = { ...d, duration_minutes: Number(d.dur) * Number(d.unit), active: form.active.checked };
    try {
      const r = await api(p.id ? `/plans/${p.id}` : '/plans', { method: p.id ? 'PUT' : 'POST', body });
      closeModal();
      toast(r.warning ? 'Saved, but router sync failed: ' + r.warning : 'Plan saved', !!r.warning);
      plans();
    } catch (err) { toast(err.message, true); }
  };
  modal(form);
}

async function deletePlan(p) {
  if (!confirm(`Delete plan "${p.name}"?`)) return;
  try { await api(`/plans/${p.id}`, { method: 'DELETE' }); toast('Plan deleted'); plans(); } catch (e) { toast(e.message, true); }
}

// ------------------------------------------------------------ online users
async function active() {
  const box = h('div', { class: 'card' });
  async function load() {
    const rows = await api('/active');
    box.replaceChildren(table(['User / voucher', 'Plan', 'IP', 'MAC', 'Uptime', 'Download', 'Upload', 'Expires', ''], rows.map(r => h('tr', {},
      h('td', { class: 'mono' }, r.user),
      h('td', {}, r.plan_name || '—'),
      h('td', {}, r.address),
      h('td', { class: 'mono' }, r.mac),
      h('td', {}, r.uptime),
      h('td', {}, bytes(r.bytesOut)),
      h('td', {}, bytes(r.bytesIn)),
      h('td', {}, dt(r.expires_at)),
      h('td', {}, h('div', { class: 'actions' }, h('button', { class: 'btn small danger', onclick: () => kick(r) }, 'Disconnect'))),
    )), 'Nobody is online'));
  }
  async function kick(r) {
    if (!confirm(`Disconnect ${r.user}? They can log in again while the voucher is valid. Disable the voucher to block them.`)) return;
    try { await api(`/active/${encodeURIComponent(r.id)}/kick`, { method: 'POST' }); toast('Disconnected'); load(); } catch (e) { toast(e.message, true); }
  }
  render(
    h('div', { class: 'toolbar' }, h('h1', { class: 'grow', style: 'margin:0' }, 'Online users'), h('button', { class: 'btn', onclick: load }, 'Refresh')),
    box);
  await load();
  refreshTimer = setInterval(() => load().catch(() => {}), 15000);
}

// ------------------------------------------------------------ payments
async function payments() {
  const box = h('div', { class: 'card' });
  const state = { status: '', q: '' };
  async function load() {
    const q = new URLSearchParams(); if (state.status) q.set('status', state.status); if (state.q) q.set('q', state.q);
    const rows = await api('/payments?' + q);
    box.replaceChildren(table(['Ref', 'Date', 'Plan', 'Amount', 'Method', 'Phone', 'Status', 'Receipt', 'Voucher', ''], rows.map(p => h('tr', {},
      h('td', { class: 'mono' }, p.ref),
      h('td', {}, dt(p.created_at)),
      h('td', {}, p.plan_name),
      h('td', {}, money(p.amount)),
      h('td', {}, p.provider === 'mpesa' ? 'M-Pesa' : p.provider),
      h('td', {}, p.phone || ''),
      h('td', { title: p.fail_reason || '' }, pill(p.status), p.status === 'failed' && p.fail_reason ? h('div', { class: 'hint' }, p.fail_reason.slice(0, 40)) : null),
      h('td', { class: 'mono' }, p.receipt || ''),
      h('td', { class: 'mono' }, p.voucher_code || ''),
      h('td', {}, p.status === 'pending' ? h('div', { class: 'actions' },
        p.provider_ref ? h('button', { class: 'btn small', onclick: () => check(p) }, 'Check status') : null,
        h('button', { class: 'btn small', onclick: () => act(p, 'confirm', `Mark ${p.ref} as paid and issue a voucher? Only do this if you have seen the money arrive.`) }, 'Mark paid'),
        h('button', { class: 'btn small danger', onclick: () => act(p, 'fail', `Mark ${p.ref} as failed?`) }, 'Fail')) : null),
    )), 'No payments yet'));
  }
  async function act(p, what, q) {
    if (!confirm(q)) return;
    try { await api(`/payments/${p.ref}/${what}`, { method: 'POST' }); toast('Updated'); load(); } catch (e) { toast(e.message, true); }
  }
  async function check(p) {
    try {
      const r = await api(`/payments/${p.ref}/check`, { method: 'POST' });
      toast(r.status === 'pending' ? 'Still waiting for the customer' : `Payment ${r.status}${r.reason ? ': ' + r.reason : ''}`);
      load();
    } catch (e) { toast(e.message, true); }
  }
  let t;
  render(
    h('h1', {}, 'Payments'),
    h('div', { class: 'toolbar' },
      h('input', { class: 'grow', placeholder: 'Search ref, phone or M-Pesa receipt', oninput: e => { clearTimeout(t); t = setTimeout(() => { state.q = e.target.value; load(); }, 300); } }),
      h('select', { onchange: e => { state.status = e.target.value; load(); } }, ['', 'paid', 'pending', 'failed'].map(s => h('option', { value: s }, s || 'All statuses')))),
    box);
  await load();
}

// ------------------------------------------------------------ settings
async function settings() {
  const s = await api('/settings');
  const routerResult = h('div', { class: 'hint', style: 'margin-top:10px' });

  const general = h('form', { class: 'card' },
    h('h2', {}, 'General'),
    h('label', {}, 'Hotspot name (shown on portal)', h('input', { name: 'site_name', value: s.site_name })),
    h('label', {}, 'Currency', h('input', { name: 'currency', value: s.currency, placeholder: 'USD, KES, NGN, ₹ …' })),
    h('label', {}, 'Support contact (shown on portal)', h('input', { name: 'support_contact', value: s.support_contact, placeholder: 'Call 0700 000 000' })),
    h('label', {}, 'Online payments', h('select', { name: 'payment_provider' },
      h('option', { value: 'none', selected: s.payment_provider === 'none' }, 'Off (vouchers sold by hand only)'),
      s.providers.map(p => h('option', { value: p.key, selected: p.key === s.payment_provider }, p.label)))),
    h('button', { class: 'btn primary', type: 'submit' }, 'Save'),
  );
  general.onsubmit = async e => {
    e.preventDefault();
    try { await api('/settings', { method: 'PUT', body: formData(general) }); currency = formData(general).currency; toast('Saved'); } catch (err) { toast(err.message, true); }
  };

  // ---- M-Pesa
  const mpesaResult = h('div', { class: 'hint', style: 'margin-top:10px' });
  const callbackShow = h('div', { class: 'hint mono', style: 'word-break:break-all' }, s.mpesa_full_callback || 'Set the public URL above and save to see the callback address.');
  const tillBox = h('label', {}, 'Till number', h('input', { name: 'mpesa_till', value: s.mpesa_till, placeholder: 'e.g. 5123456' }));
  const mpesaForm = h('form', { class: 'card' },
    h('h2', {}, 'M-Pesa (STK push)'),
    h('p', { class: 'hint' }, 'Get these from your app on developer.safaricom.co.ke (Daraja). Sandbox works without a shortcode or passkey: Safaricom\'s test ones are used. Then choose "M-Pesa STK push" under Online payments.'),
    h('div', { class: 'row' },
      h('label', {}, 'Environment', h('select', { name: 'mpesa_env' },
        h('option', { value: 'sandbox', selected: s.mpesa_env !== 'production' }, 'Sandbox (testing)'),
        h('option', { value: 'production', selected: s.mpesa_env === 'production' }, 'Production (live)'))),
      h('label', {}, 'Account type', h('select', { name: 'mpesa_type', onchange: e => tillBox.classList.toggle('hidden', e.target.value !== 'till') },
        h('option', { value: 'paybill', selected: s.mpesa_type !== 'till' }, 'Paybill'),
        h('option', { value: 'till', selected: s.mpesa_type === 'till' }, 'Till (Buy Goods)')))),
    h('label', {}, 'Consumer key', h('input', { name: 'mpesa_consumer_key', value: s.mpesa_consumer_key, autocomplete: 'off' })),
    h('label', {}, 'Consumer secret', h('input', { name: 'mpesa_consumer_secret', type: 'password', value: s.mpesa_consumer_secret, autocomplete: 'new-password' })),
    h('div', { class: 'row' },
      h('label', {}, 'Shortcode', h('input', { name: 'mpesa_shortcode', value: s.mpesa_shortcode, placeholder: 'Paybill, or store number for a till' })),
      h('label', {}, 'Passkey', h('input', { name: 'mpesa_passkey', type: 'password', value: s.mpesa_passkey, autocomplete: 'new-password' }))),
    tillBox,
    h('label', {}, 'Account reference (max 12 letters)', h('input', { name: 'mpesa_account_ref', value: s.mpesa_account_ref, maxlength: 12, placeholder: 'WIFI' })),
    h('label', {}, 'Public URL of this server', h('input', { name: 'mpesa_callback_url', value: s.mpesa_callback_url, placeholder: 'https://billing.example.co.ke' }),
      h('div', { class: 'hint' }, 'Must be HTTPS and reachable from the internet so Safaricom can confirm payments. Safaricom will call:'), callbackShow),
    h('div', { class: 'toolbar' },
      h('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      h('button', { class: 'btn', type: 'button', onclick: testMpesa }, 'Test connection')),
    mpesaResult,
  );
  if (s.mpesa_type !== 'till') tillBox.classList.add('hidden');
  async function saveMpesa() {
    await api('/settings', { method: 'PUT', body: formData(mpesaForm) });
    const fresh = await api('/settings');
    callbackShow.textContent = fresh.mpesa_full_callback || 'Set the public URL above and save to see the callback address.';
  }
  mpesaForm.onsubmit = async e => { e.preventDefault(); try { await saveMpesa(); toast('M-Pesa settings saved'); } catch (err) { toast(err.message, true); } };
  async function testMpesa() {
    mpesaResult.textContent = 'Testing…';
    try { await saveMpesa(); const r = await api('/payments/test-provider', { method: 'POST', body: { provider: 'mpesa' } }); mpesaResult.textContent = '✓ ' + r.info; }
    catch (err) { mpesaResult.textContent = '✗ ' + err.message; }
  }

  const routerForm = h('form', { class: 'card' },
    h('h2', {}, 'Router'),
    h('label', {}, 'Mode', h('select', { name: 'router_mode' },
      h('option', { value: 'simulation', selected: s.router_mode === 'simulation' }, 'Simulation (no router, for testing)'),
      h('option', { value: 'mikrotik', selected: s.router_mode === 'mikrotik' }, 'MikroTik (RouterOS v7 REST API)'))),
    h('label', {}, 'Router address', h('input', { name: 'router_host', value: s.router_host, placeholder: '192.168.88.1' }), h('div', { class: 'hint' }, 'Add :port if www runs on a non-standard port')),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'https', checked: s.router_https === '1' }), 'Use HTTPS (www-ssl)'),
    h('div', { class: 'row' },
      h('label', {}, 'API user', h('input', { name: 'router_user', value: s.router_user, autocomplete: 'off' })),
      h('label', {}, 'API password', h('input', { name: 'router_pass', type: 'password', value: s.router_pass, autocomplete: 'new-password' }))),
    h('label', {}, 'Router login host names (optional)', h('input', { name: 'router_login_hosts', value: s.router_login_hosts, placeholder: 'hotspot.lan' }),
      h('div', { class: 'hint' }, 'The portal only sends voucher codes to routers on a private address (like 10.5.50.1). If your hotspot uses a DNS name, list it here, separated by commas.')),
    h('div', { class: 'toolbar' },
      h('button', { class: 'btn primary', type: 'submit' }, 'Save'),
      h('button', { class: 'btn', type: 'button', onclick: test }, 'Test connection'),
      h('button', { class: 'btn', type: 'button', onclick: syncProfiles }, 'Push plans to router')),
    routerResult,
  );
  async function saveRouter() {
    const d = formData(routerForm);
    await api('/settings', { method: 'PUT', body: { router_mode: d.router_mode, router_host: d.router_host.trim(), router_https: routerForm.https.checked ? '1' : '0', router_user: d.router_user, router_pass: d.router_pass, router_login_hosts: d.router_login_hosts } });
    me.routerMode = d.router_mode; updateModeBadge(d.router_mode);
  }
  routerForm.onsubmit = async e => { e.preventDefault(); try { await saveRouter(); toast('Router settings saved'); } catch (err) { toast(err.message, true); } };
  async function test() {
    routerResult.textContent = 'Testing…';
    try { await saveRouter(); const r = await api('/router/test', { method: 'POST' }); routerResult.textContent = '✓ ' + r.info; }
    catch (err) { routerResult.textContent = '✗ ' + err.message; }
  }
  async function syncProfiles() {
    routerResult.textContent = 'Syncing…';
    try { await saveRouter(); const r = await api('/router/sync-profiles', { method: 'POST' }); routerResult.textContent = `✓ ${r.count} plan profiles pushed`; }
    catch (err) { routerResult.textContent = '✗ ' + err.message; }
  }

  const pw = h('form', { class: 'card' },
    h('h2', {}, 'Change admin password'),
    h('label', {}, 'Current password', h('input', { name: 'current', type: 'password', required: true, autocomplete: 'current-password' })),
    h('label', {}, 'New password', h('input', { name: 'next', type: 'password', required: true, minlength: 8, autocomplete: 'new-password' })),
    h('button', { class: 'btn primary', type: 'submit' }, 'Change password'),
  );
  pw.onsubmit = async e => {
    e.preventDefault();
    try { await api('/password', { method: 'POST', body: formData(pw) }); pw.reset(); toast('Password changed'); } catch (err) { toast(err.message, true); }
  };

  render(h('h1', {}, 'Settings'), h('div', { class: 'grid settings-grid' }, general, mpesaForm, routerForm, pw));
}

// ------------------------------------------------------------ logs
async function logs() {
  const rows = await api('/logs');
  render(h('h1', {}, 'Activity log'), h('div', { class: 'card' },
    table(['Time', 'Level', 'Message'], rows.map(r => h('tr', {}, h('td', { style: 'white-space:nowrap' }, dt(r.ts)), h('td', {}, pill(r.level)), h('td', { class: 'wrap' }, r.message))))));
}

start();
})();
