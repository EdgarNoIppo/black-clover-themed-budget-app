/* ==================================================================
   ANTI-MAGIC LEDGER · app.js
   Vanilla JS. No build step. Works on GitHub Pages.
   - Web App URL + secret token live in localStorage only.
   - Every change is applied locally first, then queued to the
     Google Apps Script backend. Failed writes stay in an outbox
     and are retried on the next sync.
   ================================================================== */
(() => {
  'use strict';

  /* ---------------------------------------------------------------
     CONSTANTS
     --------------------------------------------------------------- */
  const LS = {
    url: 'aml.webAppUrl',
    token: 'aml.token',
    cache: 'aml.cache.v1',
    outbox: 'aml.outbox.v1',
    mode: 'aml.spendMode',
    strategy: 'aml.strategy',
    view: 'aml.view',
    lastSync: 'aml.lastSync'
  };
  const DEFAULT_CATEGORIES = ['Car Payment', 'Gas', 'Groceries', 'Shopping', 'Eating Out', 'Self Allowance'];
  const MAX_MONTHS = 600;
  const EPS = 0.005;
  const VIEWS = ['command', 'debts', 'budget', 'bills'];

  /* ---------------------------------------------------------------
     HELPERS
     --------------------------------------------------------------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const sum = (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0);
  const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
  const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const fmt = (n) => money.format(round2(n));
  const fmt0 = (n) => '$' + Math.round(n).toLocaleString('en-US');
  const parseAmount = (v) => {
    if (v === null || v === undefined) return NaN;
    const n = parseFloat(String(v).replace(/[$,\s]/g, ''));
    return Number.isFinite(n) ? n : NaN;
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const ordinal = (n) => {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  };
  const monthLabel = (monthsFromNow) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() + monthsFromNow);
    return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  };
  const durationLabel = (m) => {
    if (!Number.isFinite(m)) return 'never';
    if (m <= 0) return 'now';
    const y = Math.floor(m / 12);
    const r = m % 12;
    return [y ? `${y} yr` : '', r ? `${r} mo` : ''].filter(Boolean).join(' ');
  };
  function uid(prefix) {
    const bytes = new Uint8Array(6);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    return prefix + '_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  function lsGet(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch { return fallback; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch { /* storage full or blocked */ }
  }
  function lsDel(key) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  }

  /* ---------------------------------------------------------------
     STATE
     --------------------------------------------------------------- */
  function freshState() {
    return {
      income: 0,
      lastReset: '',
      debts: [],
      budget: DEFAULT_CATEGORIES.map((c) => ({ id: uid('c'), category: c, expected: 0, actual: 0 })),
      bills: []
    };
  }

  function normalizeState(s) {
    s = s || {};
    return {
      income: Math.max(0, round2(s.income)),
      lastReset: String(s.lastReset || ''),
      debts: (Array.isArray(s.debts) ? s.debts : []).map((d) => {
        const balance = Math.max(0, round2(d.balance));
        return {
          id: String(d.id),
          name: String(d.name || 'Unnamed Devil'),
          balance,
          startBalance: Math.max(balance, round2(d.startBalance)),
          apr: clamp(round2(d.apr), 0, 100),
          minPayment: Math.max(0, round2(d.minPayment)),
          dueDay: clamp(parseInt(d.dueDay, 10) || 0, 0, 31),
          paid: d.paid === true || String(d.paid).toUpperCase() === 'TRUE'
        };
      }),
      budget: (Array.isArray(s.budget) ? s.budget : []).map((c) => ({
        id: String(c.id),
        category: String(c.category || 'Category'),
        expected: Math.max(0, round2(c.expected)),
        actual: Math.max(0, round2(c.actual))
      })),
      bills: (Array.isArray(s.bills) ? s.bills : []).map((b) => ({
        id: String(b.id),
        name: String(b.name || 'Contract'),
        amount: Math.max(0, round2(b.amount)),
        dueDay: clamp(parseInt(b.dueDay, 10) || 1, 1, 31),
        paid: b.paid === true || String(b.paid).toUpperCase() === 'TRUE'
      }))
    };
  }

  function loadCache() {
    try {
      const raw = lsGet(LS.cache, null);
      return raw ? normalizeState(JSON.parse(raw)) : null;
    } catch { return null; }
  }
  const saveCache = () => lsSet(LS.cache, JSON.stringify(state));

  let state = loadCache() || freshState();
  let outbox = (() => {
    try { return JSON.parse(lsGet(LS.outbox, '[]')) || []; } catch { return []; }
  })();
  const saveOutbox = () => lsSet(LS.outbox, JSON.stringify(outbox));

  const ui = {
    mode: ['planned', 'pace', 'actual'].includes(lsGet(LS.mode, '')) ? lsGet(LS.mode, '') : 'pace',
    strategy: lsGet(LS.strategy, 'avalanche') === 'snowball' ? 'snowball' : 'avalanche',
    view: VIEWS.includes(lsGet(LS.view, '')) ? lsGet(LS.view, '') : 'command',
    quickCat: null,
    flushing: false,
    pulling: false,
    lastSync: lsGet(LS.lastSync, ''),
    error: ''
  };

  /* ---------------------------------------------------------------
     CONFIG (localStorage only)
     --------------------------------------------------------------- */
  const getConfig = () => ({ url: lsGet(LS.url, '').trim(), token: lsGet(LS.token, '').trim() });
  const isConfigured = () => {
    const { url, token } = getConfig();
    return /^https:\/\/\S+$/i.test(url) && token.length > 0;
  };

  /* ---------------------------------------------------------------
     NETWORK
     GET  -> doGet  (reads)
     POST -> doPost (writes). Body is JSON text with a text/plain
     content type: a CORS "simple request", so no OPTIONS preflight.
     fetch() follows Apps Script's 302 to googleusercontent.com.
     --------------------------------------------------------------- */
  async function request(method, action, payload, cfg = getConfig()) {
    if (!cfg.url || !cfg.token) throw new Error('Grimoire is not configured.');
    let res;
    try {
      if (method === 'GET') {
        const u = new URL(cfg.url);
        u.searchParams.set('action', action);
        u.searchParams.set('token', cfg.token);
        u.searchParams.set('_', Date.now().toString());
        res = await fetch(u.toString(), { method: 'GET', redirect: 'follow', cache: 'no-store', credentials: 'omit' });
      } else {
        res = await fetch(cfg.url, {
          method: 'POST',
          redirect: 'follow',
          cache: 'no-store',
          credentials: 'omit',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ token: cfg.token, action, payload: payload || {} })
        });
      }
    } catch (err) {
      const e = new Error('Could not reach the Grimoire. Check your connection and that the Web App is deployed with access set to "Anyone".');
      e.network = true;
      throw e;
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(text.trim().startsWith('<')
        ? 'Got a web page instead of data. Use the /exec URL from a deployment with access set to "Anyone".'
        : 'The Grimoire sent back something unreadable.');
    }
    if (!json.ok) {
      const e = new Error(json.error || 'The Grimoire refused the request.');
      e.server = true;
      throw e;
    }
    return json.data;
  }

  /** Sends queued writes one at a time, in order. */
  async function flush() {
    if (ui.flushing || !isConfigured()) return;
    ui.flushing = true;
    renderSyncStatus();
    let latest = null;
    try {
      while (outbox.length) {
        const op = outbox[0];
        try {
          latest = await request('POST', op.action, op.payload);
          outbox.shift();
          saveOutbox();
        } catch (err) {
          if (err.server && /^NOT_FOUND/.test(err.message)) {
            outbox.shift(); // the row is gone on the sheet; drop this write
            saveOutbox();
            continue;
          }
          throw err;
        }
      }
      if (latest) applyServerState(latest);
      ui.error = '';
    } catch (err) {
      ui.error = err.message;
      toast(`Sync failed: ${err.message} Your change is saved here and will retry on the next sync.`, 'err', 7000);
    } finally {
      ui.flushing = false;
      renderSyncStatus();
    }
  }

  /** Manual or startup sync: push anything pending, then pull the sheet. */
  async function pull({ quiet = false } = {}) {
    if (!isConfigured()) {
      if (!quiet) toast('Open Grimoire Config and paste your Web App URL and token first.', 'err');
      openModal('configModal');
      return;
    }
    if (ui.pulling) return;
    ui.pulling = true;
    renderSyncStatus();
    try {
      await flush();
      if (outbox.length) return; // flush failed; don't overwrite unsent local changes
      const data = await request('GET', 'getAll');
      applyServerState(data);
      ui.error = '';
      if (!quiet) toast('Synced with the Grimoire.', 'ok');
    } catch (err) {
      ui.error = err.message;
      if (!quiet) toast(`Sync failed: ${err.message}`, 'err', 7000);
    } finally {
      ui.pulling = false;
      renderSyncStatus();
    }
  }

  function applyServerState(data) {
    if (outbox.length) return; // newer local writes are still on the way
    state = normalizeState(data);
    saveCache();
    ui.lastSync = new Date().toISOString();
    lsSet(LS.lastSync, ui.lastSync);
    renderAll();
  }

  /* ---------------------------------------------------------------
     ACTIONS (applied locally first, mirrored by Code.gs)
     --------------------------------------------------------------- */
  function applyLocal(action, p) {
    const byId = (list, id) => list.find((x) => x.id === id);
    switch (action) {
      case 'setIncome':
        state.income = Math.max(0, round2(p.income));
        break;
      case 'upsertDebt': {
        const d = p.debt;
        const i = state.debts.findIndex((x) => x.id === d.id);
        const balance = Math.max(0, round2(d.balance));
        const row = {
          id: d.id,
          name: d.name,
          balance,
          startBalance: Math.max(balance, round2(d.startBalance)),
          apr: clamp(round2(d.apr), 0, 100),
          minPayment: Math.max(0, round2(d.minPayment)),
          dueDay: clamp(parseInt(d.dueDay, 10) || 0, 0, 31),
          paid: i >= 0 ? state.debts[i].paid : false
        };
        if (i >= 0) state.debts[i] = row; else state.debts.push(row);
        break;
      }
      case 'deleteDebt':
        state.debts = state.debts.filter((x) => x.id !== p.id);
        break;
      case 'payDebt': {
        const d = byId(state.debts, p.id);
        if (d) {
          d.balance = Math.max(0, round2(d.balance - p.amount));
          d.paid = true;
        }
        break;
      }
      case 'toggleDebtPaid': {
        const d = byId(state.debts, p.id);
        if (d) d.paid = !!p.paid;
        break;
      }
      case 'upsertCategory': {
        const c = p.category;
        const ex = byId(state.budget, c.id);
        if (ex) {
          ex.category = c.category || ex.category;
          ex.expected = Math.max(0, round2(c.expected));
        } else {
          state.budget.push({ id: c.id, category: c.category, expected: Math.max(0, round2(c.expected)), actual: 0 });
        }
        break;
      }
      case 'deleteCategory':
        state.budget = state.budget.filter((x) => x.id !== p.id);
        break;
      case 'logExpense': {
        const c = byId(state.budget, p.id);
        if (c) c.actual = Math.max(0, round2(c.actual + p.amount));
        break;
      }
      case 'upsertBill': {
        const b = p.bill;
        const i = state.bills.findIndex((x) => x.id === b.id);
        const row = { id: b.id, name: b.name, amount: Math.max(0, round2(b.amount)), dueDay: clamp(parseInt(b.dueDay, 10) || 1, 1, 31), paid: !!b.paid };
        if (i >= 0) state.bills[i] = row; else state.bills.push(row);
        break;
      }
      case 'deleteBill':
        state.bills = state.bills.filter((x) => x.id !== p.id);
        break;
      case 'toggleBill': {
        const b = byId(state.bills, p.id);
        if (b) b.paid = !!p.paid;
        break;
      }
      case 'newMonthReset':
        state.budget.forEach((c) => { c.actual = 0; });
        state.bills.forEach((b) => { b.paid = false; });
        state.debts.forEach((d) => { d.paid = false; });
        state.lastReset = new Date().toISOString().slice(0, 10);
        break;
      default:
        throw new Error('Unknown action ' + action);
    }
  }

  function dispatch(action, payload) {
    const before = { debts: state.debts.map((d) => ({ ...d })), budget: state.budget.map((c) => ({ ...c })) };
    applyLocal(action, payload);
    saveCache();
    renderAll();
    reactTo(action, payload, before);
    if (isConfigured()) {
      outbox.push({ action, payload, at: Date.now() });
      saveOutbox();
      flush();
    }
  }

  /* ---------------------------------------------------------------
     CONTRACTS: recurring bills + every debt minimum, in one list.
     Debt minimums come from the Debts tab, so they are listed here
     but only counted once in the cash-flow math.
     --------------------------------------------------------------- */
  function contracts() {
    const bills = state.bills.map((b) => ({ kind: 'bill', id: b.id, name: b.name, amount: b.amount, dueDay: b.dueDay, paid: b.paid }));
    const mins = state.debts
      .filter((d) => d.balance > EPS && d.minPayment > 0)
      .map((d) => ({ kind: 'debt', id: d.id, name: d.name, amount: round2(Math.min(d.minPayment, d.balance)), dueDay: d.dueDay, paid: d.paid }));
    return bills.concat(mins);
  }
  const dueSort = (a, b) => (a.paid - b.paid) || ((a.dueDay || 99) - (b.dueDay || 99)) || a.name.localeCompare(b.name);

  /* ---------------------------------------------------------------
     MATH: cash flow
     --------------------------------------------------------------- */
  function metrics(mode = ui.mode) {
    const income = state.income;
    const billsTotal = sum(state.bills, (b) => b.amount);
    const billsPaid = sum(state.bills.filter((b) => b.paid), (b) => b.amount);
    const expected = sum(state.budget, (c) => c.expected);
    const actual = sum(state.budget, (c) => c.actual);
    const pace = sum(state.budget, (c) => Math.max(c.expected, c.actual));
    const variable = mode === 'planned' ? expected : mode === 'actual' ? actual : pace;
    const active = state.debts.filter((d) => d.balance > EPS);
    const minimums = sum(active, (d) => Math.min(d.minPayment, d.balance));
    const minimumsPaid = sum(active.filter((d) => d.paid), (d) => Math.min(d.minPayment, d.balance));
    const extra = round2(income - billsTotal - variable - minimums);
    const plannedExtra = round2(income - billsTotal - expected - minimums);
    const underspend = sum(state.budget, (c) => Math.max(0, c.expected - c.actual));
    const overspend = sum(state.budget, (c) => Math.max(0, c.actual - c.expected));
    const overCats = state.budget.filter((c) => c.actual - c.expected > EPS && (c.expected > 0 || c.actual > 0));
    const hotCats = state.budget
      .filter((c) => c.expected > 0 && c.actual <= c.expected && c.actual / c.expected >= 0.85)
      .sort((a, b) => b.actual / b.expected - a.actual / a.expected);
    return { income, billsTotal, billsPaid, minimumsPaid, expected, actual, pace, variable, minimums, extra, plannedExtra, underspend, overspend, overCats, hotCats, active };
  }

  /* ---------------------------------------------------------------
     MATH: debt payoff simulation
     --------------------------------------------------------------- */
  function orderBy(list, strategy) {
    return [...list].sort((a, b) => strategy === 'avalanche'
      ? (b.apr - a.apr) || (a.bal - b.bal)
      : (a.bal - b.bal) || (b.apr - a.apr));
  }

  /**
   * Month by month: add interest, pay every minimum, then throw the
   * rest of the budget (extra + freed-up minimums) at the target in
   * strategy order. rollover=false means "minimums only" baseline.
   */
  function simulate(debts, extra, strategy, rollover = true) {
    const ds = debts.filter((d) => d.balance > EPS).map((d) => ({
      id: d.id, bal: d.balance, apr: d.apr, r: d.apr / 1200, min: Math.max(0, d.minPayment), interest: 0, month: null
    }));
    const budget = sum(ds, (d) => d.min) + (rollover ? Math.max(0, extra) : 0);
    let month = 0;
    let totalInterest = 0;
    while (ds.some((d) => d.bal > EPS) && month < MAX_MONTHS) {
      month++;
      for (const d of ds) {
        if (d.bal > EPS) {
          const i = d.bal * d.r;
          d.bal += i;
          d.interest += i;
          totalInterest += i;
        }
      }
      let pool = budget;
      for (const d of ds) {
        if (d.bal > EPS) {
          const pay = Math.min(d.min, d.bal);
          d.bal -= pay;
          pool -= pay;
        }
      }
      if (rollover) {
        for (const d of orderBy(ds.filter((x) => x.bal > EPS), strategy)) {
          if (pool <= EPS) break;
          const pay = Math.min(pool, d.bal);
          d.bal -= pay;
          pool -= pay;
        }
      }
      for (const d of ds) {
        if (d.month === null && d.bal <= EPS) { d.bal = 0; d.month = month; }
      }
    }
    const unpaid = ds.some((d) => d.bal > EPS);
    const perDebt = {};
    ds.forEach((d) => { perDebt[d.id] = { month: d.month, interest: d.interest }; });
    return { months: unpaid ? Infinity : month, totalInterest, perDebt, unpaid };
  }

  function projections() {
    const m = metrics();
    const extra = Math.max(0, m.extra);
    const main = simulate(state.debts, extra, ui.strategy);
    const otherStrategy = ui.strategy === 'avalanche' ? 'snowball' : 'avalanche';
    const other = simulate(state.debts, extra, otherStrategy);
    const baseline = simulate(state.debts, 0, ui.strategy, false);
    const order = orderBy(m.active.map((d) => ({ ...d, bal: d.balance })), ui.strategy);
    return { m, extra, main, other, otherStrategy, baseline, order, target: order[0] || null };
  }

  /* ---------------------------------------------------------------
     ART: small original devil sigil for bounty cards
     --------------------------------------------------------------- */
  function devilSigil(variant = 0, slain = false) {
    const eye = slain ? '#3a3a48' : '#e6192e';
    const hornSets = [
      'M18,22 C10,14 8,6 10,0 C16,8 20,14 24,18 Z M46,22 C54,14 56,6 54,0 C48,8 44,14 40,18 Z',
      'M20,20 C8,18 2,10 4,2 C10,10 16,14 24,16 Z M44,20 C56,18 62,10 60,2 C54,10 48,14 40,16 Z',
      'M20,20 L14,2 L26,16 Z M44,20 L50,2 L38,16 Z'
    ];
    return `<svg viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="36" r="27" fill="none" stroke="${slain ? '#3a3a48' : '#d4af37'}" stroke-width="1.2" stroke-dasharray="3 3"/>
      <path d="${hornSets[variant % hornSets.length]}" fill="#1b1b24" stroke="${eye}" stroke-width="1"/>
      <path d="M14,30 C14,18 22,14 32,14 C42,14 50,18 50,30 C50,44 42,54 32,58 C22,54 14,44 14,30 Z" fill="#111118" stroke="#3a3a48" stroke-width="1.2"/>
      <path d="M19,32 L29,35 L27,39 L20,37 Z M45,32 L35,35 L37,39 L44,37 Z" fill="${eye}"/>
      <path d="M26,47 L29,44 L32,47 L35,44 L38,47" fill="none" stroke="#e8e8f2" stroke-width="1.4" stroke-linejoin="miter"/>
      <path d="M32,18 L34,24 L32,28 L30,24 Z" fill="${slain ? '#3a3a48' : '#d4af37'}"/>
      ${slain ? '<path d="M8,58 L56,8" stroke="#ff3b4e" stroke-width="3" stroke-linecap="round"/>' : ''}
    </svg>`;
  }

  /* ---------------------------------------------------------------
     RENDER
     --------------------------------------------------------------- */
  function preserveFocus(fn) {
    const a = document.activeElement;
    const id = a && a.id && a.tagName === 'INPUT' ? a.id : null;
    const value = id ? a.value : null;
    fn();
    if (id) {
      const el = document.getElementById(id);
      if (el && el !== a) {
        el.value = value;
        el.focus();
      }
    }
  }

  function renderAll() {
    preserveFocus(() => {
      renderCommand();
      renderDebts();
      renderBudget();
      renderBills();
    });
    renderSyncStatus();
    renderMascot();
    $('#configBanner').hidden = isConfigured();
  }

  function renderSyncStatus() {
    const el = $('#syncStatus');
    const busy = ui.flushing || ui.pulling;
    document.body.classList.toggle('syncing', busy);
    el.className = 'sync-status';
    if (!isConfigured()) {
      el.textContent = 'Local mode';
    } else if (busy) {
      el.textContent = outbox.length ? `Syncing ${outbox.length} change${outbox.length === 1 ? '' : 's'}...` : 'Syncing...';
      el.classList.add('busy');
    } else if (ui.error) {
      el.textContent = outbox.length ? `${outbox.length} unsynced, tap Sync` : 'Sync error';
      el.title = ui.error;
      el.classList.add('err');
    } else if (ui.lastSync) {
      el.textContent = 'Synced ' + new Date(ui.lastSync).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      el.title = '';
      el.classList.add('ok');
    } else {
      el.textContent = 'Not synced yet';
    }
  }

  /* ----- Command Center ----- */
  const MODE_HINTS = {
    planned: 'Uses your Expected amounts. This is the attack power your plan promises.',
    pace: 'Uses Expected, or Actual where you have already gone over. The honest forecast for this month.',
    actual: 'Uses only what you have spent so far. Shows how much attack power every unspent dollar is holding.'
  };

  function renderCommand() {
    const { m, main, target, extra } = projections();

    const income = $('#incomeInput');
    if (document.activeElement !== income) income.value = state.income ? state.income.toFixed(2) : '';

    $$('#modeToggle button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === ui.mode)));
    $('#modeHint').textContent = MODE_HINTS[ui.mode];

    const modeName = { planned: 'Planned', pace: 'Pace', actual: 'Spent so far' }[ui.mode];
    $('#equation').innerHTML = `
      <div class="eq-row"><span class="op"></span><span class="name">Monthly Income</span><span class="val">${fmt(m.income)}</span></div>
      <div class="eq-row"><span class="op">−</span><span class="name">Recurring Bills <small>${state.bills.length} contracts</small></span><span class="val">${fmt(m.billsTotal)}</span></div>
      <div class="eq-row"><span class="op">−</span><span class="name">Variable Spending <small>${modeName}</small></span><span class="val">${fmt(m.variable)}</span></div>
      <div class="eq-row"><span class="op">−</span><span class="name">Minimum Debt Payments <small>${m.active.length} devils</small></span><span class="val">${fmt(m.minimums)}</span></div>
      <div class="eq-row total"><span class="op">=</span><span class="name">Available Extra Debt Attack</span><span class="val ${m.extra < 0 ? 'neg' : 'goldtxt'}">${fmt(m.extra)}</span></div>`;

    const boost = round2(m.extra - m.plannedExtra);
    const scale = Math.max(m.income, 1);
    const basePct = clamp((Math.min(m.plannedExtra, m.extra) / scale) * 100, 0, 100);
    const boostPct = boost > 0 ? clamp((boost / scale) * 100, 0, 100 - basePct) : 0;
    const totalPct = clamp((Math.max(0, m.extra) / scale) * 100, 0, 100);
    $('#attackMeter').innerHTML = `
      <div class="attack-num">
        <span>Extra Attack Power</span>
        <strong class="${m.extra < 0 ? 'neg' : ''}">${fmt(m.extra)}<small style="font-size:.4em;color:var(--silver-dim)"> / mo</small></strong>
      </div>
      <div class="attack-bar" role="img" aria-label="Extra attack is ${totalPct.toFixed(0)} percent of income">
        <div class="fill" style="width:${boost > 0 ? basePct : totalPct}%"></div>
        ${boost > 0 ? `<div class="boost" style="left:${basePct}%;width:${boostPct}%"></div>` : ''}
      </div>
      <div class="attack-foot">
        <span>${totalPct.toFixed(1)}% of income aimed at debt</span>
        <span>${ui.mode === 'planned' ? `Plan: ${fmt(m.plannedExtra)}`
          : boost > 0 ? `<span class="goldtxt">+${fmt(boost)} underspend boost</span> vs plan`
          : boost < 0 ? `<span class="neg">${fmt(boost)} overspend drain</span> vs plan`
          : 'Right on plan'}</span>
      </div>`;

    // quick log select + chips
    const sel = $('#qlCategory');
    if (!ui.quickCat || !state.budget.some((c) => c.id === ui.quickCat)) ui.quickCat = state.budget[0]?.id || null;
    if (document.activeElement !== sel) {
      sel.innerHTML = state.budget.length
        ? state.budget.map((c) => `<option value="${esc(c.id)}" ${c.id === ui.quickCat ? 'selected' : ''}>${esc(c.category)} · ${fmt0(Math.max(0, c.expected - c.actual))} left</option>`).join('')
        : '<option value="">Add a category first</option>';
    }
    $('#qlChips').innerHTML = state.budget.map((c) => {
      const over = c.actual > c.expected + EPS;
      return `<button type="button" class="chip ${c.id === ui.quickCat ? 'on' : ''} ${over ? 'over' : ''}" data-chip="${esc(c.id)}">${esc(c.category)}</button>`;
    }).join('');

    // boost list
    const rows = state.budget.filter((c) => c.expected > 0 || c.actual > 0);
    const maxDiff = Math.max(1, ...rows.map((c) => Math.abs(c.expected - c.actual)));
    $('#boostList').innerHTML = rows.length ? rows.map((c) => {
      const diff = round2(c.expected - c.actual);
      const w = (Math.abs(diff) / maxDiff) * 50;
      return `<div class="boost-item">
          <span class="nm" title="${esc(c.category)}">${esc(c.category)}</span>
          <span class="boost-track"><span class="b ${diff >= 0 ? 'up' : 'down'}" style="width:${w}%"></span></span>
          <span class="v ${diff >= 0 ? 'goldtxt' : 'neg'}">${diff >= 0 ? '+' : '−'}${fmt(Math.abs(diff))}</span>
        </div>`;
    }).join('') + `<p class="boost-summary">Unspent so far: <strong class="goldtxt">${fmt(m.underspend)}</strong>${m.overspend > 0 ? ` · Over budget: <strong class="neg">${fmt(m.overspend)}</strong>` : ''}. Switch to <em>Spent so far</em> to see every unspent dollar added to your attack.</p>`
      : '<p class="empty">Set Expected amounts in Monthly Budget to see your boost.</p>';

    // target
    if (target) {
      const t = state.debts.find((d) => d.id === target.id);
      const p = main.perDebt[target.id];
      $('#targetPanel').innerHTML = `
        <div class="target-body">
          <div class="target-name">${devilSigil(state.debts.indexOf(t))}<div><span class="rank">${ui.strategy === 'avalanche' ? 'Avalanche · highest APR' : 'Snowball · lowest balance'}</span><h3>${esc(t.name)}</h3></div></div>
          <dl class="kv">
            <dt>Bounty left</dt><dd>${fmt(t.balance)}</dd>
            <dt>APR</dt><dd>${t.apr.toFixed(2)}%</dd>
            <dt>Hit this month</dt><dd class="goldtxt">${fmt(Math.min(t.balance, t.minPayment + extra))}</dd>
            <dt>Exorcised by</dt><dd>${p && p.month ? monthLabel(p.month) : 'never at this pace'}</dd>
            <dt>Debt-free by</dt><dd>${main.unpaid ? 'never at this pace' : monthLabel(main.months)}</dd>
          </dl>
          <button class="btn btn-ghost btn-sm" type="button" data-goto="debts">Open Devil Bounties</button>
        </div>`;
    } else {
      $('#targetPanel').innerHTML = state.debts.length
        ? '<p class="empty">Every devil is exorcised. You are debt-free.</p>'
        : '<p class="empty">No bounties posted. Add your debts under Debts / Devils.</p>';
    }

    // contracts mini
    const all = contracts();
    const unpaid = all.filter((b) => !b.paid);
    const today = new Date().getDate();
    const upcoming = [...unpaid].sort(dueSort).slice(0, 4);
    const owed = (m.billsTotal + m.minimums) - (m.billsPaid + m.minimumsPaid);
    $('#contractsMini').innerHTML = all.length ? `
      <dl class="kv">
        <dt>Paid</dt><dd>${all.length - unpaid.length} / ${all.length}</dd>
        <dt>Still owed</dt><dd class="${unpaid.length ? 'goldtxt' : 'pos'}">${fmt(owed)}</dd>
      </dl>
      <ul class="mini-list">${upcoming.map((b) => {
        const cls = !b.dueDay ? '' : b.dueDay < today ? 'overdue' : b.dueDay - today <= 3 ? 'due-soon' : '';
        return `<li class="${cls}"><span>${esc(b.name)}${b.kind === 'debt' ? ' <small class="muted">min</small>' : ''}</span><span>${b.dueDay ? ordinal(b.dueDay) : '—'}</span></li>`;
      }).join('') || '<li><span>All contracts paid.</span></li>'}</ul>`
      : '<p class="empty">No recurring bills yet.</p>';
  }

  /* ----- Debts ----- */
  function renderDebts() {
    const { main, other, otherStrategy, baseline, order, extra } = projections();
    $$('#strategyToggle button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.strategy === ui.strategy)));

    const totalLeft = sum(state.debts, (d) => d.balance);
    const totalStart = sum(state.debts, (d) => d.startBalance);
    const saved = baseline.totalInterest - main.totalInterest;
    const otherDiff = other.totalInterest - main.totalInterest;
    $('#debtStats').innerHTML = state.debts.length ? `
      <div class="stat crimson"><span class="lbl">Total Bounty</span><strong>${fmt(totalLeft)}</strong><small>${fmt(totalStart - totalLeft)} purged so far</small></div>
      <div class="stat"><span class="lbl">Debt-Free Date</span><strong>${main.unpaid ? 'Never' : (main.months === 0 ? 'Now' : monthLabel(main.months))}</strong><small>${main.unpaid ? 'Payments do not cover interest' : durationLabel(main.months)} · ${fmt(extra)}/mo extra</small></div>
      <div class="stat crimson"><span class="lbl">Interest Ahead</span><strong>${fmt(main.totalInterest)}</strong><small>${ui.strategy === 'avalanche' ? 'Avalanche' : 'Snowball'} plan</small></div>
      <div class="stat emerald"><span class="lbl">Interest Saved</span><strong>${baseline.unpaid ? (main.unpaid ? '—' : 'All of it') : fmt(Math.max(0, saved))}</strong><small>${baseline.unpaid ? 'Minimums alone never finish' : 'vs. paying only minimums (' + durationLabel(baseline.months) + ')'}</small></div>
      <div class="stat"><span class="lbl">${otherStrategy === 'avalanche' ? 'Avalanche' : 'Snowball'} would</span><strong>${Math.abs(otherDiff) < 0.5 ? 'Tie' : (otherDiff > 0 ? 'Cost ' : 'Save ') + fmt(Math.abs(otherDiff))}</strong><small>${other.unpaid ? 'never finishes' : 'finish ' + monthLabel(other.months)}</small></div>`
      : '<div class="stat"><span class="lbl">No bounties yet</span><strong>Summon your first devil</strong><small>Add a debt with the form below.</small></div>';

    const rank = {};
    order.forEach((d, i) => { rank[d.id] = i + 1; });
    const sorted = [...state.debts].sort((a, b) => {
      const ra = rank[a.id] || 9999;
      const rb = rank[b.id] || 9999;
      return ra - rb;
    });

    $('#bountyGrid').innerHTML = sorted.map((d) => {
      const dead = d.balance <= EPS;
      const pct = d.startBalance > 0 ? clamp(((d.startBalance - d.balance) / d.startBalance) * 100, 0, 100) : (dead ? 100 : 0);
      const p = main.perDebt[d.id];
      const isTarget = rank[d.id] === 1;
      const idx = state.debts.indexOf(d);
      return `<article class="card bounty ${dead ? 'exorcised' : ''} ${isTarget ? 'is-target' : ''}" data-id="${esc(d.id)}">
        <div class="bounty-head">
          ${devilSigil(idx, dead)}
          <div>
            <span class="rank">${dead ? 'Exorcised' : isTarget ? '#1 · Current Target' : '#' + rank[d.id] + ' in line'}</span>
            <h3 title="${esc(d.name)}">${esc(d.name)}</h3>
          </div>
          <span class="apr-tag">${d.apr.toFixed(2)}% APR</span>
        </div>
        <div class="bounty-reward">
          <div><span class="lbl">Devil Bounty</span><br><strong>${fmt(d.balance)}</strong></div>
          <small>of ${fmt(d.startBalance)}</small>
        </div>
        <div class="am-bar" role="img" aria-label="${pct.toFixed(0)} percent paid off"><div class="fill" style="width:${pct}%"></div><span class="pct">${pct.toFixed(1)}% purged</span></div>
        <dl class="kv">
          <dt>Minimum</dt><dd>${fmt(d.minPayment)}${!dead && d.minPayment > 0 ? `<br><small class="${d.paid ? 'pos' : 'muted'}">${d.dueDay ? 'due the ' + ordinal(d.dueDay) : 'no due day'} · ${d.paid ? 'paid' : 'unpaid'}</small>` : ''}</dd>
          <dt>Est. payoff</dt><dd>${dead ? 'Done' : p && p.month ? monthLabel(p.month) : 'Never at this pace'}</dd>
          <dt>Interest left</dt><dd>${dead ? fmt(0) : p ? fmt(p.interest) : '—'}</dd>
        </dl>
        ${dead ? '' : `<form class="strike-form" data-strike="${esc(d.id)}" autocomplete="off">
          <span class="money-input"><span class="cur">$</span><input id="pay-${esc(d.id)}" type="number" step="0.01" min="0" inputmode="decimal" placeholder="Payment amount" aria-label="Payment for ${esc(d.name)}" /></span>
          <button class="btn btn-crimson" type="submit">Strike</button>
        </form>`}
        <div class="bounty-actions">
          <button class="icon-btn gold" type="button" data-edit-debt="${esc(d.id)}" title="Edit" aria-label="Edit ${esc(d.name)}"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button>
          <button class="icon-btn" type="button" data-del-debt="${esc(d.id)}" title="Delete" aria-label="Delete ${esc(d.name)}"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button>
        </div>
        ${dead ? '<div class="slash" aria-hidden="true"></div><div class="stamp">EXORCISED</div>' : ''}
      </article>`;
    }).join('');
  }

  /* ----- Budget ----- */
  function renderBudget() {
    const m = metrics();
    const variance = m.expected - m.actual;
    $('#budgetStats').innerHTML = `
      <div class="stat"><span class="lbl">Expected</span><strong>${fmt(m.expected)}</strong><small>${state.budget.length} categories</small></div>
      <div class="stat crimson"><span class="lbl">Actual</span><strong>${fmt(m.actual)}</strong><small>${m.expected > 0 ? ((m.actual / m.expected) * 100).toFixed(0) + '% of plan' : 'no plan set'}</small></div>
      <div class="stat ${variance >= 0 ? 'emerald' : 'crimson'}"><span class="lbl">Variance</span><strong class="${variance >= 0 ? 'pos' : 'neg'}">${fmt(Math.abs(variance))} ${variance >= 0 ? 'left' : 'over'}</strong><small>${m.overCats.length ? m.overCats.length + ' over budget' : 'nothing over budget'}</small></div>`;
    $('#lastResetHint').textContent = state.lastReset ? `Last New Month Reset: ${new Date(state.lastReset + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : '';

    $('#categoryList').innerHTML = state.budget.length ? state.budget.map((c) => {
      const diff = round2(c.expected - c.actual);
      const over = diff < -EPS;
      const ratio = c.expected > 0 ? c.actual / c.expected : (c.actual > 0 ? 2 : 0);
      const pct = clamp(ratio * 100, 0, 100);
      const cls = over ? 'over' : ratio >= 0.85 ? 'warn' : '';
      const id = esc(c.id);
      return `<article class="card cat ${over ? 'is-over' : ''}" data-id="${id}">
        <div class="cat-top">
          <h3 title="${esc(c.category)}">${esc(c.category)}</h3>
          <button class="icon-btn" type="button" data-del-cat="${id}" title="Delete category" aria-label="Delete ${esc(c.category)}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>
        </div>
        <div class="cat-nums">
          <div><span class="lbl">Expected</span><span class="money-input sm"><span class="cur">$</span><input id="exp-${id}" type="number" step="0.01" min="0" inputmode="decimal" value="${c.expected ? c.expected.toFixed(2) : ''}" placeholder="0.00" data-expected="${id}" aria-label="Expected for ${esc(c.category)}" /></span></div>
          <div><span class="lbl">Actual</span><strong>${fmt(c.actual)}</strong></div>
          <div><span class="lbl">Variance</span><strong class="${over ? 'neg' : 'pos'}">${fmt(Math.abs(diff))} ${over ? 'over' : 'left'}</strong></div>
        </div>
        <div class="bar ${cls}" role="img" aria-label="${Math.round(ratio * 100)} percent used"><div class="fill" style="width:${pct}%"></div></div>
        <form class="quick-add" data-quick="${id}" autocomplete="off">
          <span class="money-input sm"><span class="cur">+$</span><input id="qa-${id}" type="number" step="0.01" inputmode="decimal" placeholder="45" aria-label="Add expense to ${esc(c.category)}" /></span>
          <button class="btn btn-crimson" type="submit" aria-label="Add to ${esc(c.category)}">+</button>
        </form>
      </article>`;
    }).join('') : '<p class="empty">No categories. Add one on the right.</p>';
  }

  /* ----- Bills ----- */
  function renderBills() {
    const m = metrics();
    const today = new Date();
    const day = today.getDate();
    const dim = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    const all = contracts();
    const paidCount = all.filter((b) => b.paid).length;
    const total = m.billsTotal + m.minimums;
    const paidTotal = m.billsPaid + m.minimumsPaid;
    const minCount = all.length - state.bills.length;
    $('#billStats').innerHTML = `
      <div class="stat"><span class="lbl">Monthly Contracts</span><strong>${fmt(total)}</strong><small>${fmt(m.billsTotal)} bills + ${fmt(m.minimums)} in ${minCount} devil minimum${minCount === 1 ? '' : 's'}</small></div>
      <div class="stat emerald"><span class="lbl">Paid This Month</span><strong>${fmt(paidTotal)}</strong><small>${paidCount} of ${all.length}</small></div>
      <div class="stat crimson"><span class="lbl">Still Owed</span><strong>${fmt(total - paidTotal)}</strong><small>${all.length - paidCount} unpaid</small></div>`;

    // manual bills that look like a copy of a debt minimum get flagged
    const debtNames = state.debts.filter((d) => d.balance > EPS && d.minPayment > 0).map((d) => d.name.trim().toLowerCase()).filter(Boolean);
    const looksLikeDebt = (name) => {
      const n = name.trim().toLowerCase();
      return debtNames.some((dn) => n === dn || n.includes(dn) || dn.includes(n));
    };

    const sorted = [...all].sort(dueSort);
    $('#billList').innerHTML = sorted.length ? sorted.map((b) => {
      let meta;
      let cls = '';
      if (!b.dueDay) {
        meta = 'No due day set';
      } else {
        const due = Math.min(b.dueDay, dim);
        const diff = due - day;
        meta = `Due the ${ordinal(b.dueDay)}`;
        if (b.paid) meta += ' · paid';
        else if (diff < 0) { meta += ` · ${-diff} day${diff === -1 ? '' : 's'} past due`; cls = 'overdue'; }
        else if (diff === 0) { meta += ' · due today'; cls = 'soon'; }
        else if (diff <= 3) { meta += ` · in ${diff} day${diff === 1 ? '' : 's'}`; cls = 'soon'; }
        else meta += ` · in ${diff} days`;
      }
      const id = esc(b.id);
      const isDebt = b.kind === 'debt';
      const dup = !isDebt && looksLikeDebt(b.name);
      const action = isDebt
        ? `<button class="icon-btn gold" type="button" data-goto-debt="${id}" title="Edit on Devil Bounties" aria-label="Edit ${esc(b.name)} on Devil Bounties"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button>`
        : `<button class="icon-btn" type="button" data-del-bill="${id}" title="Delete contract" aria-label="Delete ${esc(b.name)}"><svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button>`;
      return `<article class="card bill ${b.paid ? 'paid' : ''} ${isDebt ? 'debt-min' : ''}" data-id="${id}">
        <label class="seal" title="${isDebt ? 'Minimum paid this month' : 'Paid This Month'}">
          <input type="checkbox" ${isDebt ? `data-debt-paid="${id}"` : `data-paid="${id}"`} ${b.paid ? 'checked' : ''} aria-label="${esc(b.name)} paid this month" />
          <svg viewBox="0 0 30 30" aria-hidden="true"><path class="ring" d="M15 2 L26 8 L26 22 L15 28 L4 22 L4 8 Z"/><path class="mark" d="M9 15 L13.5 19.5 L21 11"/></svg>
        </label>
        <div><div class="bill-name">${esc(b.name)}${isDebt ? ' <span class="bill-tag">Devil minimum</span>' : ''}</div><div class="bill-meta ${cls}">${meta}</div>${dup ? '<div class="bill-meta overdue">This looks like a debt minimum, which is already listed from Devil Bounties. Delete this one so it isn\'t counted twice.</div>' : ''}</div>
        <div class="bill-amt">${fmt(b.amount)}</div>
        ${action}
      </article>`;
    }).join('') : '<p class="empty">No active contracts. Bind your first recurring bill on the right.</p>';
  }


  /* ---------------------------------------------------------------
     CUSTOM ART: swaps SVGs for your own images (see art-config.js)
     --------------------------------------------------------------- */
  const ART = window.ART_CONFIG || {};
  const artMascot = {};
  const MOODS = ['neutral', 'smirk', 'hyped', 'worried', 'panic', 'party'];

  function probe(src) {
    return new Promise((resolve) => {
      if (!src || typeof src !== 'string') return resolve(null);
      const img = new Image();
      img.onload = () => resolve(src);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  function showImg(el, src) {
    el.src = src;
    el.hidden = false;
  }

  async function loadArt() {
    const hero = $('.hero');
    const heroSrc = await probe(ART.hero);
    if (heroSrc) {
      showImg($('.hero-img'), heroSrc);
      hero.classList.add('has-hero-img');
    } else {
      const crownSrc = await probe(ART.crown);
      if (crownSrc) {
        showImg($('.crown-img'), crownSrc);
        hero.classList.add('has-crown-img');
      }
    }

    const swords = ART.swords || {};
    await Promise.all(VIEWS.map(async (v) => {
      const src = await probe(swords[v]);
      if (!src) return;
      const tab = document.getElementById('tab-' + v);
      showImg(tab.querySelector('.sword-img'), src);
      tab.classList.add('has-img');
    }));

    const m = ART.mascot || {};
    await Promise.all(['default', ...MOODS].map(async (k) => {
      const src = await probe(m[k]);
      if (src) artMascot[k] = src;
    }));
    if (Object.keys(artMascot).length) {
      $('#mascotDock').classList.add('has-img');
      $('#mascotImg').hidden = false;
    }
    if (ART.mascotName) $('.bubble-name').textContent = String(ART.mascotName).slice(0, 24);
    renderMascot();
  }

  function mascotImageFor(mood) {
    return artMascot[mood] || artMascot.default || artMascot[Object.keys(artMascot)[0]] || '';
  }

  /* ---------------------------------------------------------------
     MASCOT: Nibbs
     --------------------------------------------------------------- */
  let mascotOverride = null; // { mood, line, until }
  let mascotKey = '';
  let mascotLine = '';
  let mascotTimer = null;

  function moodFromState() {
    const m = metrics();
    const { target } = projections();
    const ctx = {
      extra: m.extra,
      underspend: m.underspend,
      targetName: target ? target.name : 'the next devil',
      over: m.overCats[0],
      overCount: m.overCats.length,
      hot: m.hotCats[0]
    };
    if (m.income <= 0 && !state.debts.length) {
      return { mood: 'neutral', lines: ['Feed me numbers. Income first, then we hunt.', 'Empty grimoire? Set your Monthly Income and post a Devil Bounty.', 'I can smell debt somewhere. Add it so we can hunt it.'] };
    }
    if (m.extra < 0) {
      return { mood: 'panic', lines: [
        `We're ${fmt(-m.extra)} in the RED! The math is cursed!`,
        'Negative attack power?! Cut something, anything!',
        `Bills plus spending plus minimums beat your income by ${fmt(-m.extra)}. Abort!`
      ] };
    }
    if (ctx.over) {
      const amt = ctx.over.actual - ctx.over.expected;
      return { mood: 'panic', lines: [
        `${ctx.over.category} is ${fmt(amt)} OVER! Abort! ABORT!`,
        ctx.overCount > 1 ? `Overspent in ${ctx.overCount} categories! My horns are sweating!` : `${ctx.over.category} broke the seal by ${fmt(amt)}. Hide the card!`,
        'Over budget means less attack power. Hold the line on the rest!'
      ] };
    }
    if (ctx.hot) {
      const left = ctx.hot.expected - ctx.hot.actual;
      const pct = Math.round((ctx.hot.actual / ctx.hot.expected) * 100);
      return { mood: 'worried', lines: [
        `${ctx.hot.category} is at ${pct}%. Easy there...`,
        `Only ${fmt(left)} left in ${ctx.hot.category}. Choose wisely.`,
        'A couple of categories are close to the line. Careful.'
      ] };
    }
    if (m.extra > 0 && (m.extra >= m.income * 0.15 || (ui.mode !== 'planned' && m.underspend > 0 && m.extra > m.plannedExtra))) {
      return { mood: 'hyped', lines: [
        `${fmt(m.extra)} of EXTRA ATTACK?! ${ctx.targetName} is shaking!`,
        m.underspend > 0 ? `You're ${fmt(m.underspend)} under plan. That's pure damage!` : 'Every category under budget. This is how devils fall!',
        'Under budget everywhere. I could cry. I won\'t. Devils don\'t cry.'
      ] };
    }
    if (m.extra > 0) {
      return { mood: 'smirk', lines: [
        `${fmt(m.extra)} of extra attack this month. Not bad, human.`,
        `Keep this pace and ${ctx.targetName} won't last long.`,
        'Heh. The budget is holding. Don\'t get cocky.'
      ] };
    }
    return { mood: 'neutral', lines: ['Zero extra attack. We\'re surviving, not hunting.', 'Find me a few dollars and I\'ll find you a devil to hit.'] };
  }

  function renderMascot(force = false) {
    const svg = $('#mascot');
    const dock = $('#mascotDock');
    let mood;
    let line;
    if (mascotOverride && mascotOverride.until > Date.now()) {
      mood = mascotOverride.mood;
      line = mascotOverride.line;
    } else {
      mascotOverride = null;
      const s = moodFromState();
      mood = s.mood;
      const key = mood + '|' + s.lines.join('|');
      if (force || key !== mascotKey || !s.lines.includes(mascotLine)) {
        const choices = s.lines.length > 1 ? s.lines.filter((l) => l !== mascotLine) : s.lines;
        mascotLine = pick(choices);
        mascotKey = key;
      }
      line = mascotLine;
    }
    const changed = $('#mascotLine').textContent !== line;
    svg.setAttribute('data-mood', mood);
    dock.classList.remove(...MOODS.map((x) => 'mood-' + x));
    dock.classList.add('mood-' + mood);
    const imgSrc = mascotImageFor(mood);
    if (imgSrc) {
      const img = $('#mascotImg');
      if (img.getAttribute('src') !== imgSrc) img.src = imgSrc;
    }
    if (changed) {
      $('#mascotLine').textContent = line;
      const bubble = $('#mascotBubble');
      bubble.classList.remove('pop');
      void bubble.offsetWidth;
      bubble.classList.add('pop');
    }
  }

  function speak(mood, line, ms = 7000) {
    mascotOverride = { mood, line, until: Date.now() + ms };
    renderMascot();
    clearTimeout(mascotTimer);
    mascotTimer = setTimeout(() => renderMascot(true), ms + 50);
  }

  function reactTo(action, p, before) {
    if (action === 'logExpense') {
      const c = state.budget.find((x) => x.id === p.id);
      if (!c) return;
      const amt = fmt(Math.abs(p.amount));
      if (p.amount < 0) return speak('smirk', `Refund of ${amt} back into ${c.category}. I'll take it.`);
      const left = c.expected - c.actual;
      if (left < -EPS) return speak('panic', `${amt} on ${c.category}?! That's ${fmt(-left)} OVER budget now!`);
      if (c.expected > 0 && c.actual / c.expected >= 0.85) return speak('worried', `Logged ${amt}. ${c.category} is at ${Math.round((c.actual / c.expected) * 100)}%... tread lightly.`);
      return speak('smirk', `Logged ${amt} to ${c.category}. ${fmt(Math.max(0, left))} still left. Nice.`);
    }
    if (action === 'payDebt') {
      const d = state.debts.find((x) => x.id === p.id);
      const old = before.debts.find((x) => x.id === p.id);
      if (!d || !old) return;
      if (d.balance <= EPS && old.balance > EPS) {
        toast(`${d.name} has been EXORCISED!`, 'ok', 5000);
        return speak('party', `${d.name} is EXORCISED! Begone, devil! Who's next?!`, 9000);
      }
      return speak('hyped', `Direct hit! ${d.name} took ${fmt(p.amount)} damage. ${fmt(d.balance)} left.`);
    }
    if (action === 'upsertDebt' && !before.debts.some((x) => x.id === p.debt.id)) {
      return speak('smirk', `New bounty posted: ${p.debt.name}. I can smell its fear.`);
    }
    if (action === 'deleteDebt') return speak('neutral', 'Bounty torn down. Hope it was paid and not just ignored.');
    if (action === 'toggleBill') {
      const b = state.bills.find((x) => x.id === p.id);
      if (b && b.paid) return speak('smirk', `${b.name} paid. One less contract hanging over us.`);
      if (b) return speak('worried', `${b.name} unchecked. That contract is still waiting.`);
    }
    if (action === 'toggleDebtPaid') {
      const d = state.debts.find((x) => x.id === p.id);
      if (d && d.paid) return speak('smirk', `${d.name} minimum paid. The devil stays chained this month.`);
      if (d) return speak('worried', `${d.name} minimum unchecked. Don't let that one slip.`);
    }
    if (action === 'upsertBill') return speak('neutral', `New contract: ${p.bill.name}, ${fmt(p.bill.amount)} a month. I'll allow it.`);
    if (action === 'deleteBill') return speak('hyped', 'Contract torn up! More attack power for us!');
    if (action === 'deleteCategory') return speak('neutral', 'Category banished.');
    if (action === 'newMonthReset') return speak('party', 'Fresh month, clean slate. Let\'s hunt.', 8000);
    renderMascot();
  }

  /* ---------------------------------------------------------------
     VIEWS + SWORD NAV
     --------------------------------------------------------------- */
  function switchView(view, focusTab = false) {
    if (!VIEWS.includes(view)) view = 'command';
    ui.view = view;
    lsSet(LS.view, view);
    $$('.sword-tab').forEach((t) => {
      const on = t.dataset.view === view;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      if (on && focusTab) t.focus();
    });
    VIEWS.forEach((v) => { $('#view-' + v).hidden = v !== view; });
    const slot = $(`.mascot-slot[data-slot="${view}"]`);
    if (slot) slot.appendChild($('#mascotDock'));
  }

  /* ---------------------------------------------------------------
     MODALS + TOASTS
     --------------------------------------------------------------- */
  let lastFocus = null;
  function openModal(id) {
    lastFocus = document.activeElement;
    const m = document.getElementById(id);
    m.hidden = false;
    const first = m.querySelector('input, button:not([data-close])');
    if (first) setTimeout(() => first.focus(), 30);
  }
  function closeModal(id) {
    document.getElementById(id).hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  let confirmResolve = null;
  function confirmBox(title, text, yesLabel = 'Do it') {
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmYes').textContent = yesLabel;
    openModal('confirmModal');
    return new Promise((resolve) => { confirmResolve = resolve; });
  }

  function toast(msg, kind = '', ms = 3500) {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 320);
    }, ms);
  }

  /* ---------------------------------------------------------------
     EVENTS
     --------------------------------------------------------------- */
  function logExpense(catId, inputEl) {
    const amount = round2(parseAmount(inputEl.value));
    if (!catId) return toast('Add a budget category first.', 'err');
    if (!Number.isFinite(amount) || amount === 0) {
      inputEl.focus();
      return toast('Type an amount first, like 45.', 'err');
    }
    inputEl.value = '';
    dispatch('logExpense', { id: catId, amount });
  }

  function resetDebtForm() {
    $('#debtForm').reset();
    $('#debtId').value = '';
    $('#debtFormTitle').textContent = 'Summon a Devil';
    $('#debtFormKicker').textContent = 'Post a new bounty';
    $('#debtSubmit').textContent = 'Post Bounty';
    $('#debtCancel').hidden = true;
  }

  function bindEvents() {
    // sword tabs (click + arrow keys)
    $$('.sword-tab').forEach((tab) => {
      tab.addEventListener('click', () => switchView(tab.dataset.view));
      tab.addEventListener('keydown', (e) => {
        const i = VIEWS.indexOf(ui.view);
        if (e.key === 'ArrowRight') { e.preventDefault(); switchView(VIEWS[(i + 1) % VIEWS.length], true); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); switchView(VIEWS[(i + VIEWS.length - 1) % VIEWS.length], true); }
      });
    });

    // toolbar
    $('#syncBtn').addEventListener('click', () => pull());
    $('#configBtn').addEventListener('click', () => openConfig());
    $('#resetBtn').addEventListener('click', () => {
      $('#resetConfirmInput').value = '';
      $('#resetConfirmBtn').disabled = true;
      openModal('resetModal');
    });
    document.addEventListener('click', (e) => {
      const open = e.target.closest('[data-open="config"]');
      if (open) openConfig();
      const go = e.target.closest('[data-goto]');
      if (go) switchView(go.dataset.goto);
    });

    // income
    const income = $('#incomeInput');
    const commitIncome = () => {
      const v = parseAmount(income.value);
      const next = Number.isFinite(v) ? Math.max(0, round2(v)) : 0;
      if (next !== state.income) dispatch('setIncome', { income: next });
    };
    income.addEventListener('change', commitIncome);
    income.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); income.blur(); } });

    // spend mode
    $('#modeToggle').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b) return;
      ui.mode = b.dataset.mode;
      lsSet(LS.mode, ui.mode);
      renderAll();
    });

    // quick log (command center)
    $('#qlCategory').addEventListener('change', (e) => { ui.quickCat = e.target.value; renderCommand(); });
    $('#qlChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-chip]');
      if (!chip) return;
      ui.quickCat = chip.dataset.chip;
      renderCommand();
      $('#qlAmount').focus();
    });
    $('#quickLogForm').addEventListener('submit', (e) => {
      e.preventDefault();
      logExpense($('#qlCategory').value, $('#qlAmount'));
      $('#qlAmount').focus();
    });

    // strategy
    $('#strategyToggle').addEventListener('click', (e) => {
      const b = e.target.closest('[data-strategy]');
      if (!b) return;
      ui.strategy = b.dataset.strategy;
      lsSet(LS.strategy, ui.strategy);
      renderAll();
    });

    // debt form
    $('#debtForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = $('#debtId').value || uid('d');
      const balance = round2(parseAmount($('#debtBalance').value));
      const startRaw = parseAmount($('#debtStart').value);
      const debt = {
        id,
        name: $('#debtName').value.trim().slice(0, 60) || 'Unnamed Devil',
        balance: Math.max(0, balance || 0),
        startBalance: Number.isFinite(startRaw) ? Math.max(round2(startRaw), balance || 0) : (balance || 0),
        apr: clamp(round2(parseAmount($('#debtApr').value)) || 0, 0, 100),
        minPayment: Math.max(0, round2(parseAmount($('#debtMin').value)) || 0),
        dueDay: clamp(parseInt($('#debtDue').value, 10) || 0, 0, 31)
      };
      const editing = !!$('#debtId').value;
      dispatch('upsertDebt', { debt });
      if (editing) toast(`${debt.name} updated.`, 'ok');
      resetDebtForm();
    });
    $('#debtCancel').addEventListener('click', resetDebtForm);

    // bounty grid: strike / edit / delete
    $('#bountyGrid').addEventListener('submit', (e) => {
      const form = e.target.closest('[data-strike]');
      if (!form) return;
      e.preventDefault();
      const input = form.querySelector('input');
      const amount = round2(parseAmount(input.value));
      if (!Number.isFinite(amount) || amount <= 0) return toast('Enter a payment amount above $0.', 'err');
      input.value = '';
      dispatch('payDebt', { id: form.dataset.strike, amount });
    });
    $('#bountyGrid').addEventListener('click', async (e) => {
      const edit = e.target.closest('[data-edit-debt]');
      const del = e.target.closest('[data-del-debt]');
      if (edit) {
        const d = state.debts.find((x) => x.id === edit.dataset.editDebt);
        if (!d) return;
        $('#debtId').value = d.id;
        $('#debtName').value = d.name;
        $('#debtBalance').value = d.balance.toFixed(2);
        $('#debtStart').value = d.startBalance.toFixed(2);
        $('#debtApr').value = d.apr;
        $('#debtMin').value = d.minPayment.toFixed(2);
        $('#debtDue').value = d.dueDay || '';
        $('#debtFormTitle').textContent = 'Edit ' + d.name;
        $('#debtFormKicker').textContent = 'Revise the bounty';
        $('#debtSubmit').textContent = 'Save Bounty';
        $('#debtCancel').hidden = false;
        $('#debtForm').scrollIntoView({ behavior: 'smooth', block: 'center' });
        $('#debtName').focus();
      }
      if (del) {
        const d = state.debts.find((x) => x.id === del.dataset.delDebt);
        if (!d) return;
        if (await confirmBox('Delete bounty?', `Remove "${d.name}" from your Debts tab? This cannot be undone.`, 'Delete')) {
          if ($('#debtId').value === d.id) resetDebtForm();
          dispatch('deleteDebt', { id: d.id });
        }
      }
    });

    // budget: quick add, expected edits, delete
    $('#categoryList').addEventListener('submit', (e) => {
      const form = e.target.closest('[data-quick]');
      if (!form) return;
      e.preventDefault();
      const input = form.querySelector('input');
      logExpense(form.dataset.quick, input);
      const again = document.getElementById(input.id);
      if (again) again.focus();
    });
    $('#categoryList').addEventListener('change', (e) => {
      const input = e.target.closest('[data-expected]');
      if (!input) return;
      const c = state.budget.find((x) => x.id === input.dataset.expected);
      if (!c) return;
      const v = parseAmount(input.value);
      const next = Number.isFinite(v) ? Math.max(0, round2(v)) : 0;
      if (next !== c.expected) dispatch('upsertCategory', { category: { id: c.id, category: c.category, expected: next } });
    });
    $('#categoryList').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('[data-expected]')) { e.preventDefault(); e.target.blur(); }
    });
    $('#categoryList').addEventListener('click', async (e) => {
      const del = e.target.closest('[data-del-cat]');
      if (!del) return;
      const c = state.budget.find((x) => x.id === del.dataset.delCat);
      if (!c) return;
      if (await confirmBox('Delete category?', `Remove "${c.category}" and its ${fmt(c.actual)} of logged spending?`, 'Delete')) {
        dispatch('deleteCategory', { id: c.id });
      }
    });
    $('#categoryForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('#catName').value.trim().slice(0, 50);
      if (!name) return;
      if (state.budget.some((c) => c.category.toLowerCase() === name.toLowerCase())) return toast(`"${name}" already exists.`, 'err');
      const expected = Math.max(0, round2(parseAmount($('#catExpected').value)) || 0);
      dispatch('upsertCategory', { category: { id: uid('c'), category: name, expected } });
      $('#categoryForm').reset();
      toast(`${name} added.`, 'ok');
    });

    // bills
    $('#billForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const bill = {
        id: uid('b'),
        name: $('#billName').value.trim().slice(0, 60) || 'Contract',
        amount: Math.max(0, round2(parseAmount($('#billAmount').value)) || 0),
        dueDay: clamp(parseInt($('#billDue').value, 10) || 1, 1, 31),
        paid: false
      };
      dispatch('upsertBill', { bill });
      $('#billForm').reset();
    });
    $('#billList').addEventListener('change', (e) => {
      const cb = e.target.closest('[data-paid]');
      if (cb) dispatch('toggleBill', { id: cb.dataset.paid, paid: cb.checked });
      const dcb = e.target.closest('[data-debt-paid]');
      if (dcb) dispatch('toggleDebtPaid', { id: dcb.dataset.debtPaid, paid: dcb.checked });
    });
    $('#billList').addEventListener('click', async (e) => {
      const go = e.target.closest('[data-goto-debt]');
      if (go) {
        switchView('debts');
        const btn = document.querySelector(`[data-edit-debt="${CSS.escape(go.dataset.gotoDebt)}"]`);
        if (btn) btn.click();
        return;
      }
      const del = e.target.closest('[data-del-bill]');
      if (!del) return;
      const b = state.bills.find((x) => x.id === del.dataset.delBill);
      if (!b) return;
      if (await confirmBox('Tear up contract?', `Delete "${b.name}" (${fmt(b.amount)}/mo) from Recurring Bills?`, 'Delete')) {
        dispatch('deleteBill', { id: b.id });
      }
    });

    // reset modal
    $('#resetConfirmInput').addEventListener('input', (e) => {
      $('#resetConfirmBtn').disabled = e.target.value.trim().toUpperCase() !== 'RESET';
    });
    $('#resetConfirmInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !$('#resetConfirmBtn').disabled) $('#resetConfirmBtn').click();
    });
    $('#resetConfirmBtn').addEventListener('click', () => {
      closeModal('resetModal');
      dispatch('newMonthReset', {});
      toast('New month started. Actuals at $0, bills unchecked.', 'ok');
    });

    // confirm modal
    $('#confirmYes').addEventListener('click', () => {
      closeModal('confirmModal');
      if (confirmResolve) confirmResolve(true);
      confirmResolve = null;
    });

    // generic modal close
    $$('.modal').forEach((m) => {
      m.addEventListener('click', (e) => {
        if (e.target.closest('[data-close]')) {
          closeModal(m.id);
          if (m.id === 'confirmModal' && confirmResolve) { confirmResolve(false); confirmResolve = null; }
        }
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      $$('.modal').forEach((m) => {
        if (!m.hidden) {
          closeModal(m.id);
          if (m.id === 'confirmModal' && confirmResolve) { confirmResolve(false); confirmResolve = null; }
        }
      });
    });

    // config modal
    $('#cfgShow').addEventListener('click', () => {
      const t = $('#cfgToken');
      t.type = t.type === 'password' ? 'text' : 'password';
      $('#cfgShow').textContent = t.type === 'password' ? 'Show' : 'Hide';
    });
    $('#cfgTest').addEventListener('click', async () => {
      const cfg = { url: $('#cfgUrl').value.trim(), token: $('#cfgToken').value.trim() };
      const out = $('#cfgResult');
      out.className = 'cfg-result span-2';
      out.textContent = 'Testing...';
      try {
        const r = await request('GET', 'ping', null, cfg);
        out.textContent = `Connected to "${r.sheet}". The token works.`;
        out.classList.add('ok');
      } catch (err) {
        out.textContent = err.message;
        out.classList.add('err');
      }
    });
    $('#configForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const url = $('#cfgUrl').value.trim();
      const token = $('#cfgToken').value.trim();
      if (!/^https:\/\//i.test(url)) {
        $('#cfgResult').className = 'cfg-result span-2 err';
        $('#cfgResult').textContent = 'The URL must start with https://';
        return;
      }
      const hadConfig = isConfigured();
      lsSet(LS.url, url);
      lsSet(LS.token, token);
      closeModal('configModal');
      if (!hadConfig) {
        // first link: the sheet becomes the source of truth
        outbox = [];
        saveOutbox();
      }
      ui.error = '';
      renderAll();
      await pull();
    });
    $('#cfgClear').addEventListener('click', async () => {
      if (!(await confirmBox('Forget config?', 'Remove the Web App URL and token from this browser? Your Google Sheet is not touched. The app goes back to local mode.', 'Forget'))) return;
      lsDel(LS.url);
      lsDel(LS.token);
      outbox = [];
      saveOutbox();
      ui.error = '';
      ui.lastSync = '';
      lsDel(LS.lastSync);
      closeModal('configModal');
      renderAll();
      toast('Config removed from this browser.', 'ok');
    });

    // mascot poke
    $('#mascotBtn').addEventListener('click', () => {
      mascotOverride = null;
      renderMascot(true);
      const btn = $('#mascotBtn');
      btn.classList.remove('poke');
      void btn.offsetWidth;
      btn.classList.add('poke');
    });

    // keep in sync when coming back to the tab
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isConfigured() && !ui.pulling && !ui.flushing) pull({ quiet: true });
    });
    window.addEventListener('online', () => { if (isConfigured()) pull({ quiet: true }); });
  }

  function openConfig() {
    const cfg = getConfig();
    $('#cfgUrl').value = cfg.url;
    $('#cfgToken').value = cfg.token;
    $('#cfgToken').type = 'password';
    $('#cfgShow').textContent = 'Show';
    $('#cfgResult').textContent = '';
    $('#cfgResult').className = 'cfg-result span-2';
    openModal('configModal');
  }

  /* ---------------------------------------------------------------
     BOOT
     --------------------------------------------------------------- */
  function init() {
    bindEvents();
    switchView(ui.view);
    renderAll();
    loadArt();
    if (isConfigured()) pull({ quiet: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
