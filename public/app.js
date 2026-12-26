/* OpenCode Spend — front-end */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const STORE = {
  key: 'ocspend.key',
  remember: 'ocspend.remember',
  limits: 'ocspend.limits',
  range: 'ocspend.range',
  provider: 'ocspend.provider',
  deep: 'ocspend.deep',
};

const DEFAULT_LIMITS = { rolling: 12, weekly: 30, monthly: 60 };

const WINDOWS = [
  { key: 'rolling', label: '5-hour window', sub: 'Rolling window', limitKey: 'rolling' },
  { key: 'weekly', label: 'Weekly window', sub: 'Resets each week', limitKey: 'weekly' },
  { key: 'monthly', label: 'Monthly window', sub: 'Billing period', limitKey: 'monthly' },
];

const state = {
  key: localStorage.getItem(STORE.key) || '',
  localKey: false,
  serverName: '',
  remember: localStorage.getItem(STORE.remember) !== '0',
  limits: readLimits(),
  range: Number(localStorage.getItem(STORE.range)) || 30,
  provider: localStorage.getItem(STORE.provider) || 'opencode',
  usage: null,
  local: null,
  loadingLocal: false,
  conv: {
    q: '',
    sort: 'relevance',
    deep: localStorage.getItem(STORE.deep) === '1',
    items: [],
    total: 0,
    hasMore: false,
    loading: false,
    requestId: 0,
  },
};

function readLimits() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE.limits) || 'null');
    if (raw && typeof raw === 'object') {
      const pick = (value, fallback) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : fallback);
      return {
        rolling: pick(raw.rolling, DEFAULT_LIMITS.rolling),
        weekly: pick(raw.weekly, DEFAULT_LIMITS.weekly),
        monthly: pick(raw.monthly, DEFAULT_LIMITS.monthly),
      };
    }
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_LIMITS };
}

/* ---------------------------------------------------------------- */
/* formatting                                                        */
/* ---------------------------------------------------------------- */

const usdFmt = (frac) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: frac,
    maximumFractionDigits: frac,
  });

const usd = (n, frac = 2) => usdFmt(frac).format(Number.isFinite(Number(n)) ? Number(n) : 0);

const usdSmart = (n) => {
  const v = Number(n) || 0;
  if (v !== 0 && Math.abs(v) < 1) return usd(v, Math.min(4, Math.max(2, v < 0.01 ? 4 : 3)));
  return usd(v, 2);
};

const usdEst = (value, estimated) => `${estimated ? '~' : ''}${usdSmart(value)}`;

const shellQuote = (value) => {
  const s = String(value || '.');
  return /^[A-Za-z0-9_./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
};

function tokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

const numFmt = new Intl.NumberFormat('en-US');

function until(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const diff = t - Date.now();
  if (diff <= 0) return 'now';
  const s = Math.floor(diff / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

const absFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const shortDateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function shortDate(value) {
  const d = value instanceof Date ? value : new Date(`${value}T12:00:00`);
  return Number.isNaN(d.getTime()) ? String(value) : shortDateFmt.format(d);
}

function longDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : longDateFmt.format(d);
}

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const modelInitials = (name) =>
  String(name)
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase() || '?';

/* ---------------------------------------------------------------- */
/* ui helpers                                                        */
/* ---------------------------------------------------------------- */

function setPill(stateName, text) {
  const pill = $('#keyStatus');
  pill.dataset.state = stateName;
  $('#keyStatusText').textContent = text;
}

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  requestAnimationFrame(() => (el.dataset.show = 'true'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.dataset.show = 'false';
    setTimeout(() => (el.hidden = true), 220);
  }, 2400);
}

function showSetup() {
  $('#setup').hidden = false;
  $('#dashboard').hidden = true;
}

function showDashboard() {
  $('#setup').hidden = true;
  $('#dashboard').hidden = false;
  $('#changeKeyBtn').hidden = false;
}

/* ---------------------------------------------------------------- */
/* usage                                                             */
/* ---------------------------------------------------------------- */

async function loadUsage({ silent = false } = {}) {
  if (!state.key && !state.localKey) return;

  setPill('checking', 'Checking key');
  const connectBtn = $('#connectBtn');
  connectBtn.disabled = true;
  $('#keyError').hidden = true;

  try {
    const res = await fetch('/api/usage', {
      headers: state.key ? { 'x-opencode-key': state.key } : {},
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.ok) {
      const message = data.error || `Request failed (HTTP ${res.status}).`;
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }

    state.usage = data;
    persistKey();
    showDashboard();
    renderUsage();
    setPill('ok', 'Key connected');
    $('#updatedAt').textContent = `Updated ${new Date(data.fetchedAt).toLocaleTimeString()}`;
    if (!silent) toast('Quota loaded');
    loadLocal();
    loadConversations();
  } catch (err) {
    setPill('error', 'Key error');
    showSetup();
    const box = $('#keyError');
    box.textContent =
      err.status === 401
        ? 'OpenCode rejected this key. Check that it is an OpenCode API key (starts with oc_) and still active.'
        : err.message;
    box.hidden = false;
  } finally {
    connectBtn.disabled = false;
  }
}

function renderUsage() {
  if (!state.usage?.usage) return;
  const usage = state.usage.usage;

  $('#quotaGrid').innerHTML = WINDOWS.map((w) => {
    const item = usage[w.key];
    const raw = Math.max(0, Number(item?.percent) || 0);
    const visual = Math.min(100, raw);
    const level = raw >= 90 ? 'high' : raw >= 65 ? 'mid' : 'low';
    const limit = Number(state.limits[w.limitKey]) || 0;
    const spent = (raw / 100) * limit;
    const offset = 326.73 * (1 - visual / 100);
    const status = item?.status || 'ok';
    const resetIso = item?.resetsAt || '';

    return `
      <article class="quota" data-level="${level}">
        <div class="quota-head">
          <div>
            <p class="quota-label">${w.label}</p>
            <p class="quota-sub">${w.sub}</p>
          </div>
          <span class="badge">${esc(status)}</span>
        </div>
        <div class="ring-wrap">
          <svg viewBox="0 0 120 120" class="ring" aria-hidden="true">
            <circle class="ring-track" cx="60" cy="60" r="52"></circle>
            <circle class="ring-fill" cx="60" cy="60" r="52" style="stroke-dashoffset:${offset.toFixed(2)}"></circle>
          </svg>
          <div class="ring-center">
            <strong>${raw % 1 === 0 ? raw.toFixed(0) : raw.toFixed(1)}%</strong>
            <span>used</span>
          </div>
        </div>
        <div class="quota-foot">
          <div class="money"><strong>${usd(spent)}</strong><span>of ${usd(limit)}</span></div>
          <div class="reset">resets in <strong data-reset="${esc(resetIso)}">${until(resetIso)}</strong></div>
          <div class="reset-at">${resetIso && Number.isFinite(Date.parse(resetIso)) ? absFmt.format(new Date(resetIso)) : 'no reset reported'}</div>
        </div>
      </article>`;
  }).join('');
}

function tickCountdowns() {
  $$('[data-reset]').forEach((el) => {
    el.textContent = until(el.dataset.reset);
  });
}

/* ---------------------------------------------------------------- */
/* local history                                                     */
/* ---------------------------------------------------------------- */

async function loadLocal() {
  if (state.loadingLocal) return;
  state.loadingLocal = true;

  const params = new URLSearchParams({ days: String(state.range), provider: state.provider });
  try {
    const res = await fetch(`/api/local?${params}`, { cache: 'no-store' });
    const data = await res.json();
    state.local = data;
    renderLocal();
  } catch (err) {
    state.local = { available: false, reason: err.message };
    renderLocal();
  } finally {
    state.loadingLocal = false;
  }
}

function renderLocal() {
  const data = state.local;
  if (!data) return;

  const empty = $('#localEmpty');
  const body = $('#localBody');

  if (!data.available) {
    empty.hidden = false;
    body.hidden = true;
    $('#localEmptyReason').textContent = data.reason || 'The server could not read the OpenCode database.';
    return;
  }

  empty.hidden = true;
  body.hidden = false;

  const range = data.range;
  const totalTokens =
    range.tokens.input + range.tokens.output + range.tokens.reasoning + range.tokens.cacheRead + range.tokens.cacheWrite;

  const rangeEstimated = (range.estimatedCost || 0) > 0;

  $('#kpiRangeCost').textContent = usdEst(range.cost, rangeEstimated);
  $('#kpiRangeSub').textContent = [
    `${data.rangeDays >= 3650 ? 'all time' : `last ${data.rangeDays} days`}`,
    `${data.models.length} models`,
    rangeEstimated ? `~${usdSmart(range.estimatedCost)} est.` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  $('#kpiTodayCost').textContent = usdEst(data.today.cost, (data.today.estimatedCost || 0) > 0);
  $('#kpiTodaySub').textContent = (data.today.estimatedCost || 0) > 0
    ? `${numFmt.format(data.today.messages)} responses · ~${usdSmart(data.today.estimatedCost)} est.`
    : `${numFmt.format(data.today.messages)} responses today`;
  $('#kpiRequests').textContent = numFmt.format(range.messages);
  $('#kpiRequestsSub').textContent = `${numFmt.format(Math.round(range.messages / Math.max(1, data.rangeDays)))}/day average`;
  $('#kpiTokens').textContent = tokens(totalTokens);
  $('#kpiTokensSub').textContent = `${tokens(range.tokens.input)} in · ${tokens(range.tokens.output)} out`;
  $('#historySub').textContent = `All time: ${usdEst(data.allTime.cost, (data.allTime.estimatedCost || 0) > 0)} across ${numFmt.format(data.allTime.messages)} responses. Read from this machine.`;
  $('#dbPath').textContent = data.dbPath || 'local OpenCode database';
  if (data.pricing) {
    $('#pricingInfo').textContent = `Pricing: ${data.pricing.source}${
      data.pricing.updatedAt ? ` · updated ${longDate(data.pricing.updatedAt)}` : ''
    }`;
  }

  const note = $('#costNote');
  if (rangeEstimated) {
    note.hidden = false;
    note.innerHTML = `<strong>~${esc(usdSmart(range.estimatedCost))}</strong> of this range is estimated from token counts × model prices. OpenCode stopped storing per-message cost on Oct 30, 2026. History covers every session on this machine, not only the pasted key.`;
  } else {
    note.hidden = true;
  }

  renderChart(data.daily);
  renderModels(data.models, range.cost);
  renderSessions(data.sessions);
  updateExport();
}

function renderChart(daily) {
  const chart = $('#chart');
  const axis = $('#chartAxis');

  if (!daily?.length) {
    chart.innerHTML = '';
    axis.innerHTML = '<span>No data in this range</span>';
    return;
  }

  const max = Math.max(...daily.map((d) => d.cost), 0.000001);

  chart.innerHTML = daily
    .map((d) => {
      const height = d.cost > 0 ? Math.max(2, (d.cost / max) * 100) : 0;
      const tip = `${longDate(`${d.date}T12:00:00`)} · ${usdSmart(d.cost)} · ${numFmt.format(d.messages)} responses`;
      return `<div class="bar-col" data-zero="${d.cost <= 0}" title="${esc(tip)}">
        <div class="bar" style="--h:${height.toFixed(2)}%"></div>
      </div>`;
    })
    .join('');

  const first = daily[0];
  const middle = daily[Math.floor((daily.length - 1) / 2)];
  const last = daily[daily.length - 1];
  const labels = daily.length > 2 ? [first, middle, last] : [first, last];
  axis.innerHTML = labels.map((d) => `<span>${shortDate(d.date)}</span>`).join('');

  chart.scrollLeft = chart.scrollWidth;
}

function renderModels(models, totalCost) {
  const tbody = $('#modelTable tbody');

  if (!models?.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="color:var(--muted-2)">No usage in this range.</td></tr>';
    return;
  }

  tbody.innerHTML = models
    .map((m) => {
      const share = totalCost > 0 ? (m.cost / totalCost) * 100 : 0;
      const allTokens =
        m.tokens.input + m.tokens.output + m.tokens.reasoning + m.tokens.cacheRead + m.tokens.cacheWrite;
      return `<tr>
        <td>
          <div class="model-cell">
            <span class="model-icon">${esc(modelInitials(m.model))}</span>
            <div class="model-name">
              <strong title="${esc(m.model)}">${esc(m.model)}</strong>
              <span>${esc(m.provider)}</span>
            </div>
          </div>
        </td>
        <td class="num cost-strong">${usdEst(m.cost, (m.estimatedCost || 0) > 0)}</td>
        <td class="share-col"><div class="share"><i style="width:${share.toFixed(1)}%"></i></div></td>
        <td class="num">${numFmt.format(m.messages)}</td>
        <td class="num">${tokens(allTokens)}</td>
      </tr>`;
    })
    .join('');
}

function renderSessions(sessions) {
  const list = $('#sessionList');

  if (!sessions?.length) {
    list.innerHTML = '<li><span style="color:var(--muted-2);font-size:12px">No sessions in this range.</span></li>';
    return;
  }

  list.innerHTML = sessions
    .map(
      (s, i) => `<li data-id="${esc(s.id)}" title="Open analysis">
        <span class="rank">${i + 1}</span>
        <div class="session-main">
          <strong title="${esc(s.title)}">${esc(s.title)}</strong>
          <span>${longDate(s.createdAt)} · ${esc(s.model)} · ${numFmt.format(s.messages)} req</span>
        </div>
        <span class="session-cost">${usdEst(s.cost, (s.estimatedCost || 0) > 0)}</span>
      </li>`,
    )
    .join('');
}

function updateExport() {
  const params = new URLSearchParams({ days: String(state.range), provider: state.provider });
  $('#exportBtn').href = `/api/export.csv?${params}`;
}

/* ---------------------------------------------------------------- */
/* conversations                                                     */
/* ---------------------------------------------------------------- */

let convTimer = null;
let drawerRequest = 0;
let detailState = { id: null, data: null, shown: 150 };

const sumTokens = (t) =>
  (t?.input || 0) + (t?.output || 0) + (t?.reasoning || 0) + (t?.cacheRead || 0) + (t?.cacheWrite || 0);

function highlight(text, query) {
  const value = String(text || '');
  if (!query) return esc(value);
  const lower = value.toLowerCase();
  const needle = query.toLowerCase();
  let out = '';
  let from = 0;
  while (from <= value.length) {
    const idx = lower.indexOf(needle, from);
    if (idx < 0) {
      out += esc(value.slice(from));
      break;
    }
    out += `${esc(value.slice(from, idx))}<mark>${esc(value.slice(idx, idx + needle.length))}</mark>`;
    from = idx + needle.length;
  }
  return out;
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const clockFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

function seekConversations() {
  const input = $('#convSearch');
  input.scrollIntoView({ behavior: 'smooth', block: 'center' });
  input.focus({ preventScroll: true });
}

async function loadConversations({ append = false } = {}) {
  const conv = state.conv;
  const offset = append ? conv.items.length : 0;
  const requestId = ++conv.requestId;
  conv.loading = true;

  const status = $('#convStatus');
  if (!append) status.textContent = conv.q ? 'Searching conversations…' : 'Loading conversations…';
  $('#convMore').disabled = true;

  const params = new URLSearchParams({
    q: conv.q,
    provider: state.provider,
    sort: conv.sort,
    deep: conv.deep ? '1' : '0',
    limit: '40',
    offset: String(offset),
  });

  try {
    const res = await fetch(`/api/conversations?${params}`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (requestId !== conv.requestId) return;

    if (!data.ok || data.available === false) {
      conv.items = [];
      conv.total = 0;
      conv.hasMore = false;
      $('#convList').innerHTML = `<li class="conv-empty"><strong>Conversations unavailable</strong>${esc(
        data.reason || 'The local OpenCode database could not be read.',
      )}</li>`;
      status.textContent = '';
      $('#convMore').hidden = true;
      return;
    }

    conv.items = append ? conv.items.concat(data.items) : data.items;
    conv.total = data.total;
    conv.hasMore = data.hasMore;
    renderConversations();
  } catch (err) {
    if (requestId !== conv.requestId) return;
    conv.items = [];
    conv.total = 0;
    conv.hasMore = false;
    $('#convList').innerHTML = `<li class="conv-empty"><strong>Search failed</strong>${esc(err.message)}</li>`;
    status.textContent = '';
    $('#convMore').hidden = true;
  } finally {
    if (requestId === conv.requestId) {
      conv.loading = false;
      $('#convMore').disabled = false;
    }
  }
}

function renderConversations() {
  const conv = state.conv;
  const q = conv.q;
  const list = $('#convList');
  const status = $('#convStatus');

  $('#convClear').hidden = !q;
  $('#convSub').textContent = conv.deep
    ? 'Deep search covers titles, prompts, assistant replies, reasoning and tool calls.'
    : 'Search titles and prompts across every conversation. Open one to see cost, models, tools and a timeline.';

  if (q) {
    status.textContent = `${numFmt.format(conv.total)} conversation${conv.total === 1 ? '' : 's'} matching “${q}”${
      conv.deep ? ' · deep search' : ''
    }`;
  } else {
    status.textContent = `${numFmt.format(conv.total)} conversation${conv.total === 1 ? '' : 's'} · sorted by ${
      conv.sort === 'cost' ? 'cost' : conv.sort === 'tokens' ? 'tokens' : 'recency'
    }`;
  }

  if (!conv.items.length) {
    list.innerHTML = `<li class="conv-empty"><strong>No conversations found</strong>${
      q ? `Nothing matched “${esc(q)}”. Try a shorter phrase${conv.deep ? '' : ' or turn on Deep search'}.` : 'Start typing to search.'
    }</li>`;
    $('#convMore').hidden = true;
    return;
  }

  list.innerHTML = conv.items
    .map((item) => {
      const providerNames = [...new Set(item.providers.map((p) => p.provider))].slice(0, 2);
      const model = item.models?.[0]?.model;
      const tags = [
        `<span class="conv-tag">${longDate(item.lastAt || item.updatedAt)}</span>`,
        `<span class="conv-tag">${numFmt.format(item.messages)} msgs</span>`,
        ...providerNames.map((p) => `<span class="conv-tag">${esc(p)}</span>`),
        model ? `<span class="conv-tag">${esc(model)}</span>` : '',
        item.matchHits && !item.matchInTitle
          ? `<span class="conv-tag hit">${numFmt.format(item.matchHits)} match${item.matchHits === 1 ? '' : 'es'}</span>`
          : '',
      ]
        .filter(Boolean)
        .join('');

      return `<li class="conv-item" data-id="${esc(item.id)}" tabindex="0" role="button">
        <div class="conv-item-main">
          <div class="conv-item-title">${highlight(item.title, q)}</div>
          ${item.snippet ? `<p class="conv-snippet">${highlight(item.snippet, q)}</p>` : ''}
          <div class="conv-tags">${tags}</div>
        </div>
        <div class="conv-item-cost">
          <strong title="${item.costEstimated ? 'Estimated from token prices' : 'Recorded by OpenCode'}">${usdEst(
            item.cost,
            item.costEstimated,
          )}</strong>
          <span>${tokens(item.totalTokens)} tok</span>
        </div>
        <svg class="conv-chevron" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m9 6 6 6-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </li>`;
    })
    .join('');

  $('#convMore').hidden = !conv.hasMore;
}

function openConversation(id) {
  if (!id) return;
  const request = ++drawerRequest;
  const drawer = $('#convDrawer');
  const backdrop = $('#drawerBackdrop');

  $('#drawerTitle').textContent = 'Loading…';
  $('#drawerMeta').textContent = id;
  $('#drawerBody').innerHTML = '<div class="drawer-loading">Analyzing conversation…</div>';
  drawer.hidden = false;
  backdrop.hidden = false;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => {
    drawer.dataset.show = 'true';
    backdrop.dataset.show = 'true';
  });
  $('#drawerClose').focus({ preventScroll: true });

  fetch(`/api/conversations/${encodeURIComponent(id)}`)
    .then(async (res) => {
      if (request !== drawerRequest) return;
      const data = await res.json().catch(() => ({}));
      if (request !== drawerRequest) return;
      if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (HTTP ${res.status}).`);
      detailState = { id, data, shown: 150 };
      renderConversation(data);
    })
    .catch((err) => {
      if (request !== drawerRequest) return;
      $('#drawerBody').innerHTML = `<div class="drawer-error">${esc(err.message)}</div>`;
    });
}

function closeConversation() {
  drawerRequest += 1;
  const drawer = $('#convDrawer');
  const backdrop = $('#drawerBackdrop');
  drawer.dataset.show = 'false';
  backdrop.dataset.show = 'false';
  document.body.style.overflow = '';
  setTimeout(() => {
    drawer.hidden = true;
    backdrop.hidden = true;
  }, 280);
}

function timelineMarkup(data, shown) {
  const expensive = new Set(data.expensive.map((m) => m.id));
  return data.timeline
    .slice(0, shown)
    .map((m) => {
      const roleClass = ['user', 'assistant', 'system'].includes(m.role) ? m.role : 'system';
      const labels = { user: 'User', assistant: 'Assistant', system: 'System' };
      const toolChips = (m.tools || [])
        .map(
          (t) =>
            `<span class="msg-tool" data-status="${esc(t.status)}" title="${esc(t.title || t.status)}">${esc(t.name)}</span>`,
        )
        .join('');
      const tok = sumTokens(m.tokens);
      return `<li>
        <div class="msg-head">
          <span class="role role-${roleClass}">${labels[roleClass] || esc(m.role)}</span>
          ${m.model ? `<span class="msg-model">${esc(m.model)}</span>` : ''}
          ${m.time ? `<span class="msg-time">${timeFmt.format(new Date(m.time))}</span>` : ''}
          ${
            m.cost > 0
              ? `<span class="msg-cost" title="${
                  m.costSource === 'estimated' ? 'Estimated from token prices' : 'Recorded by OpenCode'
                }">${usdEst(m.cost, m.costSource === 'estimated')}</span>`
              : ''
          }
          ${tok ? `<span class="msg-tokens">${tokens(tok)} tok</span>` : ''}
          ${expensive.has(m.id) ? '<span class="msg-expensive">top cost</span>' : ''}
        </div>
        ${m.preview ? `<p class="msg-text" data-expanded="false">${esc(m.preview)}</p>` : ''}
        ${toolChips ? `<div class="msg-tools">${toolChips}</div>` : ''}
      </li>`;
    })
    .join('');
}

function renderConversation(data) {
  const s = data.session;
  const stats = data.stats;

  $('#drawerTitle').textContent = s.title || 'Untitled session';
  $('#drawerMeta').textContent = [
    `${longDate(s.createdAt)} → ${longDate(s.updatedAt)}`,
    formatDuration(stats.durationMs),
    `${numFmt.format(stats.messages)} messages`,
    s.directory,
  ]
    .filter(Boolean)
    .join(' · ');

  const toolCalls = data.tools.reduce((sum, t) => sum + t.count, 0);
  const costBase = stats.cost > 0 ? stats.cost : sumTokens(stats.tokens) || 1;
  const shareOf = (entry) => ((stats.cost > 0 ? entry.cost : sumTokens(entry.tokens)) / costBase) * 100;
  const costEstimated = stats.estimatedCost > 0;
  const costLabel =
    stats.estimatedCost > 0
      ? stats.recordedCost > 0
        ? 'Cost (partly estimated)'
        : 'Estimated cost'
      : 'Recorded cost';
  const costSub = `${numFmt.format(stats.assistantMessages)} resp · ${usdSmart(
    stats.avgCostPerAssistant,
  )} avg${stats.estimatedCost > 0 && stats.recordedCost > 0 ? ` · ~${usdSmart(stats.estimatedCost)} est.` : ''}`;

  const modelRows = data.models
    .slice(0, 8)
    .map((m) => {
      const share = Math.max(0.5, shareOf(m));
      return `<div class="model-bar-row">
        <div class="model-bar-name">
          <strong title="${esc(m.model)}">${esc(m.model)}</strong>
          <span>${esc(m.provider)} · ${numFmt.format(m.messages)} resp</span>
        </div>
        <div class="model-bar-track"><i style="width:${share.toFixed(1)}%"></i></div>
        <div class="model-bar-value">${
          stats.cost > 0
            ? usdEst(m.cost, (m.estimatedCost || 0) > 0 && !(m.recordedCost > 0))
            : tokens(sumTokens(m.tokens)) + ' tok'
        }</div>
      </div>`;
    })
    .join('');

  const toolChips = data.tools
    .map((t) => `<span class="tool-chip">${esc(t.name)} <b>×${numFmt.format(t.count)}</b></span>`)
    .join('');

  const hourBase = Math.max(
    1,
    ...data.hourly.map((h) => (stats.cost > 0 ? h.cost : h.messages)),
  );
  const hourCols = data.hourly
    .map((h) => {
      const value = stats.cost > 0 ? h.cost : h.messages;
      const height = value > 0 ? Math.max(4, (value / hourBase) * 100) : 0;
      return `<div class="hour-col" title="${pad2(h.hour)}:00 · ${usdSmart(h.cost)} · ${h.messages} messages"><i style="--h:${height.toFixed(1)}%"></i></div>`;
    })
    .join('');

  const expensiveRows = data.expensive.length
    ? data.expensive
        .map(
          (m) => `<li>
            <span class="exp-cost">${usdEst(m.cost, m.costSource === 'estimated')}</span>
            <span class="exp-text" title="${esc(m.preview)}">${esc(m.preview || '(tool-only step)')}</span>
          </li>`,
        )
        .join('')
    : '<li><span class="exp-text">No paid steps in this conversation.</span></li>';

  const shown = Math.min(detailState.shown, data.timeline.length);
  const resumeCommand = `opencode ${shellQuote(s.directory || '.')} --session ${s.id}`;

  $('#drawerBody').innerHTML = `
    <div class="resume-box">
      <div class="resume-copy">
        <span class="resume-label">Resume in OpenCode</span>
        <code>${esc(resumeCommand)}</code>
        <span class="resume-hint">Sessions are scoped to their project directory. In the TUI, press <kbd>Ctrl+O</kbd> to open recent sessions and projects.</span>
      </div>
      <button class="btn btn-small" type="button" data-copy-resume>Copy command</button>
    </div>

    <div class="kpi-grid">
      <article class="kpi">
        <span>${costLabel}</span>
        <strong>${usdEst(stats.cost, costEstimated)}</strong>
        <small>${costSub}</small>
      </article>
      <article class="kpi">
        <span>Tokens</span>
        <strong>${tokens(sumTokens(stats.tokens))}</strong>
        <small>${tokens(stats.tokens.input)} in · ${tokens(stats.tokens.output)} out</small>
      </article>
      <article class="kpi">
        <span>Messages</span>
        <strong>${numFmt.format(stats.messages)}</strong>
        <small>${numFmt.format(stats.userMessages)} user · ${numFmt.format(stats.assistantMessages)} assistant</small>
      </article>
      <article class="kpi">
        <span>Tools</span>
        <strong>${numFmt.format(data.tools.length)}</strong>
        <small>${numFmt.format(toolCalls)} calls · ${stats.cacheHitRate.toFixed(0)}% cache hit</small>
      </article>
    </div>

    ${
      data.insights.length
        ? `<div class="analysis-block">
             <h4>What stands out</h4>
             <ul class="insight-list">${data.insights.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
           </div>`
        : ''
    }

    ${
      modelRows
        ? `<div class="analysis-block">
             <h4>${stats.cost > 0 ? 'Cost by model' : 'Usage by model'}</h4>
             <p class="block-sub">${
               stats.cost > 0
                 ? costEstimated
                   ? 'Share of estimated + recorded spend'
                   : 'Share of the recorded spend'
                 : 'Free models — bars show token share'
             }</p>
             <div class="model-bars">${modelRows}</div>
           </div>`
        : ''
    }

    ${
      toolChips
        ? `<div class="analysis-block">
             <h4>Tool usage</h4>
             <div class="tool-chips">${toolChips}</div>
           </div>`
        : ''
    }

    <div class="analysis-block">
      <h4>Activity by hour</h4>
      <p class="block-sub">${
        stats.cost > 0
          ? costEstimated
            ? 'Estimated cost per hour of day'
            : 'Recorded cost per hour of day'
          : 'Messages per hour of day'
      }</p>
      <div class="hour-chart">${hourCols}</div>
      <div class="hour-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
    </div>

    <div class="analysis-block">
      <h4>Most expensive steps</h4>
      <ul class="expensive-list">${expensiveRows}</ul>
    </div>

    <div class="analysis-block">
      <h4>Timeline</h4>
      <p class="block-sub" id="timelineSub">Showing ${numFmt.format(shown)} of ${numFmt.format(
        data.timeline.length,
      )} messages · click any message to expand</p>
      <ul class="timeline" id="timelineList">${timelineMarkup(data, shown)}</ul>
      ${
        data.timeline.length > shown
          ? `<button class="btn btn-ghost" id="showAllTimeline" type="button" style="width:100%;margin-top:12px">Show all ${numFmt.format(
              data.timeline.length,
            )} messages</button>`
          : ''
      }
    </div>
  `;
}

const pad2 = (n) => String(n).padStart(2, '0');

/* ---------------------------------------------------------------- */
/* key handling                                                      */
/* ---------------------------------------------------------------- */

function persistKey() {
  if (state.remember) localStorage.setItem(STORE.key, state.key);
  else localStorage.removeItem(STORE.key);
}

function initLimits() {
  $('#limitRolling').value = state.limits.rolling;
  $('#limitWeekly').value = state.limits.weekly;
  $('#limitMonthly').value = state.limits.monthly;

  const mapping = [
    ['#limitRolling', 'rolling'],
    ['#limitWeekly', 'weekly'],
    ['#limitMonthly', 'monthly'],
  ];

  for (const [sel, key] of mapping) {
    $(sel).addEventListener('input', () => {
      const value = Math.max(0, Number($(sel).value) || 0);
      state.limits[key] = value;
      localStorage.setItem(STORE.limits, JSON.stringify(state.limits));
      renderUsage();
    });
  }

  $('#resetLimitsBtn').addEventListener('click', () => {
    state.limits = { ...DEFAULT_LIMITS };
    localStorage.setItem(STORE.limits, JSON.stringify(state.limits));
    $('#limitRolling').value = state.limits.rolling;
    $('#limitWeekly').value = state.limits.weekly;
    $('#limitMonthly').value = state.limits.monthly;
    renderUsage();
    toast('Reset to Go plan defaults');
  });
}

function initSelects() {
  $('#rangeSelect').value = String(state.range);
  $('#providerSelect').value = state.provider;
  $('#convProviderSelect').value = state.provider;

  $('#rangeSelect').addEventListener('change', (e) => {
    state.range = Number(e.target.value) || 30;
    localStorage.setItem(STORE.range, String(state.range));
    loadLocal();
  });

  const setProvider = (value) => {
    state.provider = value;
    localStorage.setItem(STORE.provider, state.provider);
    $('#providerSelect').value = value;
    $('#convProviderSelect').value = value;
    loadLocal();
    loadConversations();
  };

  $('#providerSelect').addEventListener('change', (e) => setProvider(e.target.value));
  $('#convProviderSelect').addEventListener('change', (e) => setProvider(e.target.value));
}

/* ---------------------------------------------------------------- */
/* boot                                                              */
/* ---------------------------------------------------------------- */

async function detectLocalKey() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) return false;
    state.serverName = data.name || '';
    if (data.name) document.title = `${data.name} · OpenCode Spend`;
    if (!data.hasLocalKey) return false;
    state.localKey = true;
    await loadUsage({ silent: true });
    return true;
  } catch {
    return false;
  }
}

function boot() {
  initLimits();
  initSelects();

  $('#rememberKey').checked = state.remember;
  $('#rememberKey').addEventListener('change', (e) => {
    state.remember = e.target.checked;
    localStorage.setItem(STORE.remember, state.remember ? '1' : '0');
    if (state.remember && state.key) localStorage.setItem(STORE.key, state.key);
    if (!state.remember) localStorage.removeItem(STORE.key);
  });

  $('#revealBtn').addEventListener('click', () => {
    const input = $('#keyInput');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('#revealBtn').textContent = show ? 'Hide' : 'Show';
  });

  $('#keyForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = $('#keyInput').value.trim();
    if (!value) {
      const box = $('#keyError');
      box.textContent = 'Paste an OpenCode API key first.';
      box.hidden = false;
      return;
    }
    state.key = value;
    state.localKey = false;
    loadUsage();
  });

  $('#refreshBtn').addEventListener('click', () => loadUsage());
  $('#changeKeyBtn').addEventListener('click', () => {
    showSetup();
    $('#keyInput').value = state.key;
    $('#keyInput').type = 'password';
    $('#revealBtn').textContent = 'Show';
    $('#keyError').hidden = true;
    setPill('idle', 'Editing key');
    $('#keyInput').focus();
    $('#keyInput').select();
  });

  $('#exportBtn').addEventListener('click', () => {
    toast('Preparing CSV…');
  });

  // --- conversation search ---------------------------------------
  $('#deepSearch').checked = state.conv.deep;
  const convSearch = $('#convSearch');

  convSearch.addEventListener('input', () => {
    state.conv.q = convSearch.value.trim();
    $('#convClear').hidden = !convSearch.value;
    clearTimeout(convTimer);
    convTimer = setTimeout(() => loadConversations(), 280);
  });

  convSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(convTimer);
      state.conv.q = convSearch.value.trim();
      loadConversations();
    }
    if (e.key === 'Escape') {
      convSearch.value = '';
      state.conv.q = '';
      loadConversations();
    }
  });

  $('#convClear').addEventListener('click', () => {
    convSearch.value = '';
    state.conv.q = '';
    $('#convClear').hidden = true;
    convSearch.focus();
    loadConversations();
  });

  $('#convSort').addEventListener('change', (e) => {
    state.conv.sort = e.target.value;
    loadConversations();
  });

  $('#deepSearch').addEventListener('change', (e) => {
    state.conv.deep = e.target.checked;
    localStorage.setItem(STORE.deep, e.target.checked ? '1' : '0');
    loadConversations();
  });

  $('#browseAllBtn').addEventListener('click', seekConversations);

  $('#convList').addEventListener('click', (e) => {
    const item = e.target.closest('.conv-item[data-id]');
    if (item) openConversation(item.dataset.id);
  });

  $('#convList').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const item = e.target.closest('.conv-item[data-id]');
    if (item) {
      e.preventDefault();
      openConversation(item.dataset.id);
    }
  });

  $('#sessionList').addEventListener('click', (e) => {
    const item = e.target.closest('li[data-id]');
    if (item) openConversation(item.dataset.id);
  });

  $('#convMore').addEventListener('click', () => loadConversations({ append: true }));

  $('#drawerClose').addEventListener('click', closeConversation);
  $('#drawerBackdrop').addEventListener('click', closeConversation);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#convDrawer').hidden) closeConversation();
  });

  $('#drawerBody').addEventListener('click', (e) => {
    if (e.target.closest('[data-copy-resume]')) {
      const d = detailState.data;
      if (!d) return;
      const command = `opencode ${shellQuote(d.session.directory || '.')} --session ${d.session.id}`;
      navigator.clipboard
        ?.writeText(command)
        .then(() => toast('Resume command copied'))
        .catch(() => toast('Could not copy the command'));
      return;
    }

    const text = e.target.closest('.msg-text');
    if (text) {
      text.dataset.expanded = text.dataset.expanded === 'true' ? 'false' : 'true';
      return;
    }

    if (e.target.closest('#showAllTimeline')) {
      const data = detailState.data;
      if (!data) return;
      detailState.shown = data.timeline.length;
      const list = $('#timelineList');
      if (list) list.innerHTML = timelineMarkup(data, detailState.shown);
      const sub = $('#timelineSub');
      if (sub) {
        sub.textContent = `Showing all ${numFmt.format(detailState.shown)} messages · click any message to expand`;
      }
      e.target.closest('#showAllTimeline')?.remove();
    }
  });

  if (state.key) {
    $('#keyInput').value = state.key;
    loadUsage({ silent: true });
  } else {
    detectLocalKey().then((found) => {
      if (!found) {
        loadLocal();
        loadConversations();
      }
    });
  }

  // Keep the reset countdowns fresh.
  setInterval(tickCountdowns, 1000);

  // Refresh the live quota every minute while the tab is visible.
  setInterval(() => {
    if ((state.key || state.localKey) && !document.hidden) loadUsage({ silent: true });
  }, 60_000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (state.key || state.localKey)) loadUsage({ silent: true });
  });
}

boot();
