// Server-rendered HTML. Every interpolated value goes through esc().
export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function formatMoney(amount, currency) {
  return `${currency} ${Number(amount).toLocaleString('en-US')}`;
}
export function formatDuration(minutes) {
  if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes === 1440 ? '' : 's'}`;
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  return `${minutes} min`;
}
const formatData = (mb) => (mb ? (mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`) : 'Unlimited');
const when = (iso) => (iso ? esc(new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })) : '—');
const badge = (status) => `<span class="badge ${esc(status)}">${esc(status)}</span>`;

function layout({ title, brand, admin, body, flash }) {
  const nav = admin ? `<nav>
      <a href="/admin">Dashboard</a><a href="/admin/packages">Packages</a><a href="/admin/vouchers">Vouchers</a><a href="/admin/routers">Routers</a>
      <form method="post" action="/admin/logout" class="inline"><button class="link">Sign out ${esc(admin.username)}</button></form>
    </nav>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(brand)}</title><link rel="stylesheet" href="/static/style.css"></head>
<body><header><a class="brand" href="/admin">${esc(brand)}</a>${nav}</header><main>
${flash?.error ? `<p class="flash error">${esc(flash.error)}</p>` : ''}${flash?.notice ? `<p class="flash notice">${esc(flash.notice)}</p>` : ''}
${body}</main></body></html>`;
}

export const views = {
  login: ({ brand, error, needsSetup }) => layout({ title: 'Sign in', brand, flash: { error }, body: needsSetup
    ? `<section class="card narrow"><h1>Set up an admin</h1><p>No admin account exists yet. On the server, run:</p>
       <pre>npm run create-admin -- &lt;username&gt;</pre><p>Then reload this page.</p></section>`
    : `<section class="card narrow"><h1>Admin sign in</h1><form method="post" action="/admin/login">
       <label>Username<input name="username" autocomplete="username" required></label>
       <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
       <button>Sign in</button></form></section>` }),

  dashboard: ({ brand, admin, data, currency }) => layout({ title: 'Dashboard', brand, admin, body: `
    <h1>Dashboard</h1>
    <div class="stats">
      <div class="stat"><span>Sales today</span><strong>${esc(formatMoney(data.today.total, currency))}</strong><small>${data.today.n} vouchers</small></div>
      <div class="stat"><span>Last 7 days</span><strong>${esc(formatMoney(data.week.total, currency))}</strong><small>${data.week.n} vouchers</small></div>
      <div class="stat"><span>Last 30 days</span><strong>${esc(formatMoney(data.month.total, currency))}</strong><small>${data.month.n} vouchers</small></div>
      <div class="stat"><span>Vouchers in use</span><strong>${data.counts.active}</strong><small>${data.counts.unused} unused</small></div>
    </div>
    <p class="muted">Sales count a voucher when a customer first uses it.</p>
    <div class="grid2">
      <section class="card"><h2>Last 30 days by package</h2><table><tr><th>Package</th><th>Used</th><th>Revenue</th></tr>
        ${data.byPackage.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.sold}</td><td>${esc(formatMoney(p.revenue, currency))}</td></tr>`).join('') || '<tr><td colspan="3">No packages yet.</td></tr>'}
      </table></section>
      <section class="card"><h2>Recently activated</h2><table><tr><th>Code</th><th>Package</th><th>Device</th><th>When</th></tr>
        ${data.recent.map((v) => `<tr><td class="mono">${esc(v.code)}</td><td>${esc(v.package_name)}</td><td class="mono">${esc(v.mac_address ?? '—')}</td><td>${when(v.first_used_at)}</td></tr>`).join('') || '<tr><td colspan="4">No vouchers used yet.</td></tr>'}
      </table></section>
    </div>
    <section class="card"><h2>Routers</h2><table><tr><th>Name</th><th>Address</th><th>Status</th></tr>
      ${data.routers.map((r) => `<tr><td>${esc(r.name)}</td><td class="mono">${esc(r.host)}:${r.port}</td><td>${r.last_error ? `<span class="badge disabled">error</span> ${esc(r.last_error)}` : r.last_seen_at ? `<span class="badge active">ok</span> ${when(r.last_seen_at)}` : 'Not contacted yet'}</td></tr>`).join('') || '<tr><td colspan="3">No routers. <a href="/admin/routers">Add one</a>.</td></tr>'}
    </table></section>` }),

  packages: ({ brand, admin, packages, currency, flash }) => layout({ title: 'Packages', brand, admin, flash, body: `
    <h1>Packages</h1>
    <section class="card"><table><tr><th>Name</th><th>Price</th><th>Time</th><th>Data</th><th>Speed</th><th>Devices</th><th>Unused</th><th>In use</th><th></th></tr>
      ${packages.map((p) => `<tr class="${p.active ? '' : 'inactive'}"><td>${esc(p.name)}</td><td>${esc(formatMoney(p.price, currency))}</td>
        <td>${esc(formatDuration(p.duration_minutes))}</td><td>${esc(formatData(p.data_limit_mb))}</td><td>${esc(p.rate_limit ?? 'Unlimited')}</td>
        <td>${p.shared_users}</td><td>${p.unused}</td><td>${p.active_count}</td>
        <td><form method="post" action="/admin/packages/${p.id}/${p.active ? 'deactivate' : 'activate'}" class="inline"><button class="small secondary">${p.active ? 'Retire' : 'Restore'}</button></form></td></tr>`).join('') || '<tr><td colspan="9">No packages yet.</td></tr>'}
    </table></section>
    <section class="card"><h2>New package</h2><form method="post" action="/admin/packages" class="cols">
      <label>Name<input name="name" placeholder="1 Hour" required maxlength="60"></label>
      <label>Price (${esc(currency)})<input name="price" type="number" min="0" required></label>
      <label>Time (minutes)<input name="duration_minutes" type="number" min="1" required placeholder="60"></label>
      <label>Data limit (MB, empty = unlimited)<input name="data_limit_mb" type="number" min="1"></label>
      <label>Speed limit (upload/download)<input name="rate_limit" placeholder="2M/5M"></label>
      <label>Devices per voucher<input name="shared_users" type="number" min="1" max="20" value="1"></label>
      <button>Create package</button></form></section>` }),

  vouchers: ({ brand, admin, packages, batches, vouchers, filter, flash }) => layout({ title: 'Vouchers', brand, admin, flash, body: `
    <h1>Vouchers</h1>
    <section class="card"><h2>Generate vouchers</h2><form method="post" action="/admin/batches" class="cols">
      <label>Package<select name="package_id" required>${packages.filter((p) => p.active).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
      <label>How many<input name="quantity" type="number" min="1" max="1000" value="20" required></label>
      <label>Note (optional)<input name="note" maxlength="120" placeholder="Shop A, December"></label>
      <button ${packages.some((p) => p.active) ? '' : 'disabled'}>Generate</button></form></section>
    <section class="card"><h2>Batches</h2><table><tr><th>#</th><th>Package</th><th>Quantity</th><th>Unused</th><th>Note</th><th>Created</th><th></th></tr>
      ${batches.map((b) => `<tr><td>${b.id}</td><td>${esc(b.package_name)}</td><td>${b.quantity}</td><td>${b.unused}</td><td>${esc(b.note ?? '')}</td><td>${when(b.created_at)}</td>
        <td><a href="/admin/batches/${b.id}/print">Print</a> · <a href="/admin/batches/${b.id}/csv">CSV</a></td></tr>`).join('') || '<tr><td colspan="7">No batches yet.</td></tr>'}
    </table></section>
    <section class="card"><h2>Find vouchers</h2><form method="get" action="/admin/vouchers" class="cols">
      <label>Code<input name="q" value="${esc(filter.q ?? '')}"></label>
      <label>Status<select name="status"><option value="">Any</option>${['unused', 'active', 'expired', 'disabled'].map((s) => `<option ${filter.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <button class="secondary">Search</button></form>
      <table><tr><th>Code</th><th>Package</th><th>Status</th><th>Device</th><th>Router</th><th>First used</th><th>Expires</th><th></th></tr>
      ${vouchers.map((v) => `<tr><td class="mono">${esc(v.code)}</td><td>${esc(v.package_name)}</td><td>${badge(v.status)}</td><td class="mono">${esc(v.mac_address ?? '—')}</td>
        <td>${esc(v.router_name ?? '—')}</td><td>${when(v.first_used_at)}</td><td>${when(v.expires_at)}</td>
        <td>${['unused', 'active'].includes(v.status) ? `<form method="post" action="/admin/vouchers/${v.id}/disable" class="inline"><button class="small danger">Disable</button></form>` : ''}</td></tr>`).join('') || '<tr><td colspan="8">No vouchers match.</td></tr>'}
      </table></section>` }),

  batchPrint: ({ brand, batch, vouchers, currency }) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Batch ${batch.id} · ${esc(brand)}</title><link rel="stylesheet" href="/static/style.css"></head><body class="print">
<p class="no-print"><a href="/admin/vouchers">← Back</a> · <button id="print-button">Print</button></p>
<div class="tickets">${vouchers.filter((v) => v.status === 'unused').map((v) => `<div class="ticket"><div class="t-brand">${esc(brand)}</div>
<div class="t-code">${esc(v.code)}</div><div class="t-meta">${esc(batch.package_name)} · ${esc(formatDuration(batch.duration_minutes))}${batch.data_limit_mb ? ` · ${esc(formatData(batch.data_limit_mb))}` : ''}</div>
<div class="t-price">${esc(formatMoney(batch.price, currency))}</div></div>`).join('')}</div><script src="/static/print.js"></script></body></html>`,

  routers: ({ brand, admin, routers, sessions, flash, canStoreSecrets }) => layout({ title: 'Routers', brand, admin, flash, body: `
    <h1>Routers</h1>
    <section class="card"><table><tr><th>Name</th><th>Identity</th><th>API</th><th>Hotspot server</th><th>Status</th><th></th></tr>
      ${routers.map((r) => `<tr class="${r.active ? '' : 'inactive'}"><td>${esc(r.name)}</td><td>${esc(r.identity ?? '—')}</td>
        <td class="mono">${esc(r.host)}:${r.port}${r.use_tls ? ' (TLS)' : ''} as ${esc(r.api_username)}</td><td>${esc(r.hotspot_server)}</td>
        <td>${r.last_error ? `<span class="badge disabled">error</span> ${esc(r.last_error)}` : r.last_seen_at ? `<span class="badge active">ok</span> ${when(r.last_seen_at)}` : 'Not tested'}</td>
        <td class="actions"><form method="post" action="/admin/routers/${r.id}/test" class="inline"><button class="small secondary">Test</button></form>
          <a href="/admin/routers?sessions=${r.id}">Who's online</a>
          <form method="post" action="/admin/routers/${r.id}/${r.active ? 'deactivate' : 'activate'}" class="inline"><button class="small secondary">${r.active ? 'Disable' : 'Enable'}</button></form>
          <form method="post" action="/admin/routers/${r.id}/delete" class="inline"><button class="small danger">Delete</button></form></td></tr>`).join('') || '<tr><td colspan="6">No routers yet.</td></tr>'}
    </table></section>
    ${sessions ? `<section class="card"><h2>Online on ${esc(sessions.router)}</h2><table><tr><th>Voucher</th><th>IP</th><th>Device</th><th>Uptime</th><th>Downloaded</th><th>Uploaded</th></tr>
      ${sessions.rows.map((s) => `<tr><td class="mono">${esc(s.user)}</td><td class="mono">${esc(s.address)}</td><td class="mono">${esc(s.macAddress)}</td><td>${esc(s.uptime)}</td>
        <td>${(s.bytesOut / 1048576).toFixed(1)} MB</td><td>${(s.bytesIn / 1048576).toFixed(1)} MB</td></tr>`).join('') || '<tr><td colspan="6">Nobody is online.</td></tr>'}
      </table></section>` : ''}
    <section class="card"><h2>Add a router</h2>
      ${canStoreSecrets ? '' : '<p class="flash error">Set HOTSPOT_SECRET_KEY on the server before adding routers. It encrypts the API password.</p>'}
      <form method="post" action="/admin/routers" class="cols">
      <label>Name<input name="name" required maxlength="60" placeholder="Main shop"></label>
      <label>Router identity (optional)<input name="identity" maxlength="120" placeholder="Filled in by Test"></label>
      <label>API address<input name="host" required placeholder="10.0.0.1"></label>
      <label>API port<input name="port" type="number" min="1" max="65535" placeholder="8728"></label>
      <label class="check"><input type="checkbox" name="use_tls" value="1"> Use API-SSL</label>
      <label>API username<input name="api_username" required autocomplete="off"></label>
      <label>API password<input name="api_password" type="password" required autocomplete="new-password"></label>
      <label>Hotspot server<input name="hotspot_server" value="all"></label>
      <button ${canStoreSecrets ? '' : 'disabled'}>Add router</button></form></section>` }),

  portal: ({ brand, packages, currency, error, params }) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(brand)}</title><link rel="stylesheet" href="/static/style.css"></head>
<body class="portal"><main class="card narrow"><h1>${esc(brand)}</h1><p>Enter the code from your voucher to get online.</p>
${error ? `<p class="flash error">${esc(error)}</p>` : ''}
<form method="post" action="/portal">
${Object.entries(params).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}
<label>Voucher code<input name="code" class="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="20" inputmode="text"></label>
<button>Connect</button></form>
${packages.length ? `<h2>Prices</h2><ul class="prices">${packages.map((p) => `<li><span>${esc(p.name)}${p.data_limit_mb ? ` · ${esc(formatData(p.data_limit_mb))}` : ''}</span><strong>${esc(formatMoney(p.price, currency))}</strong></li>`).join('')}</ul>
<p class="muted">Buy a voucher from the attendant.</p>` : ''}</main></body></html>`,

  // Hands the credentials to the router's own login page; the router then lets the device online.
  portalLogin: ({ brand, loginUrl, username, password, dst, packageName, expiresAt }) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(brand)}</title><link rel="stylesheet" href="/static/style.css"></head>
<body class="portal"><main class="card narrow"><h1>Connecting…</h1>
<p>${esc(packageName)} voucher, valid until ${when(expiresAt)}.</p>
<form method="post" action="${esc(loginUrl)}"><input type="hidden" name="username" value="${esc(username)}">
<input type="hidden" name="password" value="${esc(password)}">${dst ? `<input type="hidden" name="dst" value="${esc(dst)}">` : ''}
<button>Continue</button></form></main><script src="/static/autosubmit.js"></script></body></html>`,

  portalDone: ({ brand, error }) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(brand)}</title><link rel="stylesheet" href="/static/style.css"></head><body class="portal"><main class="card narrow">
<h1>${esc(brand)}</h1><p class="flash ${error ? 'error' : 'notice'}">${esc(error ?? 'Your voucher is valid.')}</p>
<p class="muted">Open this page from the hotspot's Wi-Fi network to sign in.</p></main></body></html>`,

  notFound: ({ brand }) => layout({ title: 'Not found', brand, body: '<section class="card narrow"><h1>Page not found</h1></section>' }),
};
