import { isAllowedLoginUrl } from './loginhost.js';

  const qs = new URLSearchParams(location.search);
  // Parameters passed by the MikroTik hotspot login.html redirect
  const router = {
    mac: qs.get('mac') || '',
    ip: qs.get('ip') || '',
    loginUrl: qs.get('link-login-only') || qs.get('link-login') || '',
    dst: qs.get('link-orig') || qs.get('dst') || '',
    error: qs.get('error') || '',
  };
  const $ = id => document.getElementById(id);
  let info = null, isMpesa = false, selectedPlan = null, payRef = null, pollTimer = null, countdownTimer = null;

  const money = v => `${info.currency} ${Number(v).toLocaleString(undefined, { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
  const duration = m => m % 43200 === 0 ? plural(m / 43200, 'month') : m % 10080 === 0 ? plural(m / 10080, 'week')
    : m % 1440 === 0 ? plural(m / 1440, 'day') : m % 60 === 0 ? plural(m / 60, 'hour') : plural(m, 'minute');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  function show(el, cls, text) { el.className = 'msg ' + cls; el.textContent = text; }
  function hide(el) { el.className = 'msg'; el.textContent = ''; }

  async function api(path, opts = {}) {
    const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !('ok' in data)) throw new Error(data.error || 'Request failed');
    return data;
  }

  // ---- tabs
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
    document.querySelectorAll('[data-pane]').forEach(p => p.classList.toggle('hidden', p.dataset.pane !== b.dataset.tab));
  });

  // ---- init
  async function init() {
    if (router.error) show($('routerError'), 'err', router.error);
    info = await api('/api/portal/info');
    document.title = info.siteName;
    $('siteName').textContent = info.siteName;
    $('footer').textContent = info.support ? `Need help? ${info.support}` : '';
    if (!info.onlinePayments) $('buyTabBtn').classList.add('hidden');
    isMpesa = info.paymentProvider === 'mpesa';
    if (isMpesa) { $('phoneLabel').textContent = 'M-Pesa phone number'; $('phone').required = true; }
    const plansEl = $('plans');
    for (const p of info.plans) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'plan';
      const left = document.createElement('div');
      const name = document.createElement('b'); name.textContent = p.name;
      const det = document.createElement('small');
      det.textContent = [duration(p.durationMinutes), p.dataLimitMb ? `${p.dataLimitMb >= 1024 ? (p.dataLimitMb / 1024) + ' GB' : p.dataLimitMb + ' MB'}` : 'unlimited data', p.devices > 1 ? `${p.devices} devices` : null].filter(Boolean).join(' · ');
      left.append(name, det);
      const price = document.createElement('span'); price.className = 'price'; price.textContent = money(p.price);
      b.append(left, price);
      b.onclick = () => {
        selectedPlan = p;
        plansEl.querySelectorAll('.plan').forEach(x => x.classList.toggle('sel', x === b));
        $('phoneBox').classList.remove('hidden');
        $('payBtn').textContent = `Pay ${money(p.price)}${isMpesa ? ' with M-Pesa' : ''}`;
      };
      plansEl.append(b);
    }
    const last = localStorage.getItem('hs_code');
    if (last) { $('code').value = last; $('statusCode').value = last; }
  }

  // ---- voucher login
  $('voucherForm').onsubmit = async e => {
    e.preventDefault();
    await connect($('code').value, $('voucherMsg'), e.submitter);
  };

  async function connect(code, msgEl, btn) {
    hide(msgEl);
    if (btn) btn.disabled = true;
    try {
      if (router.loginUrl && !isAllowedLoginUrl(router.loginUrl, info?.loginHosts || [])) {
        throw new Error('This login link does not point to the hotspot router, so your code was not used. Reconnect to the Wi-Fi and open any website to get the right page.');
      }
      const r = await api('/api/portal/activate', { method: 'POST', body: { code, mac: router.mac, ip: router.ip } });
      if (!r.ok) throw new Error(r.error);
      localStorage.setItem('hs_code', r.username);
      if (router.loginUrl) {
        show(msgEl, 'ok', 'Voucher accepted. Logging you in…');
        routerLogin(r.username, r.password);
      } else {
        showConnected(r.plan, r.expiresAt, r.simulation);
      }
    } catch (err) {
      show(msgEl, 'err', err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // Post the credentials to the MikroTik hotspot (requires HTTP PAP login on the hotspot profile)
  function routerLogin(username, password) {
    const f = document.createElement('form');
    f.method = 'post'; f.action = router.loginUrl;
    const add = (n, v) => { const i = document.createElement('input'); i.type = 'hidden'; i.name = n; i.value = v; f.append(i); };
    add('username', username); add('password', password);
    add('dst', router.dst || ''); add('popup', 'true');
    document.body.append(f); f.submit();
  }

  function showConnected(planName, expiresAt, simulation) {
    $('mainCard').classList.add('hidden');
    $('connectedCard').classList.remove('hidden');
    $('connPlan').textContent = planName;
    $('simNote').textContent = simulation ? 'Demo mode: no router is attached, so this login was simulated.' : '';
    clearInterval(countdownTimer);
    const tick = () => {
      const s = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
      const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
      $('countdown').textContent = (d ? d + 'd ' : '') + [h, m, sec].map(n => String(n).padStart(2, '0')).join(':');
    };
    tick(); countdownTimer = setInterval(tick, 1000);
  }
  $('backBtn').onclick = () => { $('connectedCard').classList.add('hidden'); $('mainCard').classList.remove('hidden'); };

  // ---- buy
  $('payBtn').onclick = async () => {
    hide($('buyMsg'));
    if (!selectedPlan) return show($('buyMsg'), 'err', 'Choose a plan first');
    if (isMpesa && !$('phone').value.trim()) return show($('buyMsg'), 'err', 'Enter the M-Pesa number to pay from');
    $('payBtn').disabled = true;
    try {
      const r = await api('/api/portal/purchase', { method: 'POST', body: { planId: selectedPlan.id, phone: $('phone').value, mac: router.mac } });
      payRef = r.ref;
      $('buyStep1').classList.add('hidden'); $('buyStep2').classList.remove('hidden');
      $('payInfo').textContent = (r.message || 'Complete the payment on your phone.') + ' This page updates automatically.';
      $('demoPayBtn').classList.toggle('hidden', !r.demo);
      poll();
    } catch (err) {
      show($('buyMsg'), 'err', err.message);
    } finally {
      $('payBtn').disabled = false;
    }
  };

  function poll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      try {
        const r = await api('/api/portal/payment/' + encodeURIComponent(payRef));
        if (r.status === 'paid') return paid(r.code);
        if (r.status === 'failed') { resetBuy(); return show($('buyMsg'), 'err', (r.reason ? r.reason + '. ' : 'The payment failed or was cancelled. ') + 'Please try again.'); }
      } catch {}
      poll();
    }, 3000);
  }

  function paid(code) {
    clearTimeout(pollTimer);
    localStorage.setItem('hs_code', code);
    $('buyStep2').classList.add('hidden'); $('buyStep3').classList.remove('hidden');
    $('boughtCode').textContent = code;
  }

  function resetBuy() {
    clearTimeout(pollTimer); payRef = null;
    $('buyStep2').classList.add('hidden'); $('buyStep3').classList.add('hidden'); $('buyStep1').classList.remove('hidden');
  }

  $('demoPayBtn').onclick = async () => {
    $('demoPayBtn').disabled = true;
    try { await api(`/api/portal/payment/${encodeURIComponent(payRef)}/demo-confirm`, { method: 'POST' }); poll(); }
    finally { $('demoPayBtn').disabled = false; }
  };
  $('cancelPayBtn').onclick = resetBuy;
  $('useBoughtBtn').onclick = e => connect($('boughtCode').textContent, $('buyMsg'), e.target);

  // ---- status
  $('statusForm').onsubmit = async e => {
    e.preventDefault();
    const out = $('statusOut');
    try {
      const r = await api('/api/portal/status?code=' + encodeURIComponent($('statusCode').value.trim()));
      if (r.status === 'unused') show(out, 'info', `${r.plan}: not used yet. The time starts when you first connect.`);
      else if (r.status === 'active' && r.expiresAt > Date.now()) {
        const mins = Math.round((r.expiresAt - Date.now()) / 60000);
        show(out, 'ok', `${r.plan}: ${mins >= 1440 ? (mins / 1440).toFixed(1) + ' days' : mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + ' minutes'} left (until ${new Date(r.expiresAt).toLocaleString()}).`);
      } else if (r.status === 'disabled') show(out, 'err', 'This voucher has been disabled.');
      else show(out, 'err', `${r.plan}: expired.`);
    } catch (err) { show(out, 'err', err.message); }
  };

  init().catch(err => show($('voucherMsg'), 'err', 'Could not load: ' + err.message));
