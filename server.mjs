import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 4317);
const HOST = process.env.HOST || '127.0.0.1';
const LAN_TOKEN = process.env.OPENCODE_SPEND_TOKEN || '';
const LAN_TOKEN_SHA256 = process.env.OPENCODE_SPEND_TOKEN_SHA256 || '';
const AUTO_KEY = process.env.OPENCODE_SPEND_AUTO_KEY === '1';
const SERVER_NAME = process.env.OPENCODE_SPEND_NAME || os.hostname();
const DB_PATH = process.env.OPENCODE_DB || path.join(os.homedir(), '.local/share/opencode/opencode.db');
const UPSTREAM = process.env.OPENCODE_USAGE_URL || 'https://opencode.ai/zen/go/v1/usage';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const PROVIDER_MODES = ['opencode', 'opencode-go', 'opencode-zen', 'all'];
const SORTS = ['relevance', 'recent', 'cost', 'tokens'];

/* ------------------------------------------------------------------ */
/* tiny helpers                                                        */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function fail(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

let localKeyCache = { at: 0, value: null };

function getLocalKey() {
  if (!AUTO_KEY) return null;
  if (Date.now() - localKeyCache.at < 10_000) return localKeyCache.value;

  let value = null;
  try {
    const row = getDb()
      .prepare(
        `SELECT json_extract(value, '$.key') AS key
           FROM credential
          WHERE integration_id = 'opencode-go'
          LIMIT 1`,
      )
      .get();
    value = row?.key || null;
  } catch {
    value = null;
  }
  localKeyCache = { at: Date.now(), value };
  return value;
}

function getKey(req) {
  const headerKey = req.headers['x-opencode-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) return headerKey.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return getLocalKey();
}

const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex');

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const safeParse = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const clampText = (value, max = 2000) => {
  const s = String(value ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const escapeLike = (value) => String(value).replace(/[\\%_]/g, (c) => `\\${c}`);

const fmtUsd = (value) => {
  const n = Number(value) || 0;
  return n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
};

const totalTokens = (t) => (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);

/* ------------------------------------------------------------------ */
/* upstream: OpenCode usage                                            */
/* ------------------------------------------------------------------ */

async function fetchUsage(key) {
  const upstream = await fetch(UPSTREAM, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
      'User-Agent': 'opencode-spend/1.0',
    },
    signal: AbortSignal.timeout(15_000),
  });

  const raw = await upstream.text();
  const parsed = safeParse(raw);

  if (!upstream.ok) {
    const detail =
      parsed?.error?.message ||
      parsed?.message ||
      (upstream.status === 401
        ? 'Invalid or expired API key.'
        : upstream.status === 429
          ? 'OpenCode is rate limiting this key. Try again in a moment.'
          : `OpenCode returned HTTP ${upstream.status}.`);
    const error = new Error(detail);
    error.status = upstream.status;
    throw error;
  }

  if (!parsed?.usage) {
    const error = new Error('Unexpected response from OpenCode (no usage payload).');
    error.status = 502;
    throw error;
  }

  for (const name of ['rolling', 'weekly', 'monthly']) {
    const w = parsed.usage[name];
    if (!w || typeof w.percent !== 'number') {
      const error = new Error(`Unexpected response from OpenCode (missing "${name}" window).`);
      error.status = 502;
      throw error;
    }
  }

  return {
    usage: parsed.usage,
    fetchedAt: new Date().toISOString(),
    source: UPSTREAM,
  };
}

/* ------------------------------------------------------------------ */
/* model pricing (for sessions where OpenCode stopped storing cost)   */
/* ------------------------------------------------------------------ */

const PRICING_SOURCES = [
  { provider: 'opencode-go', url: 'https://opencode.ai/zen/go/v1/models' },
  { provider: 'opencode', url: 'https://opencode.ai/zen/v1/models' },
];

const FALLBACK_PRICING = new Map([
  ['opencode-go\u0000deepseek-v4.1-flash', { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 }],
  ['opencode-go\u0000deepseek-v4-pro', { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 }],
  ['opencode-go\u0000glm-5.3-flash', { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 }],
  ['opencode-go\u0000glm-5.3', { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
  ['opencode-go\u0000glm-5.2', { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }],
  ['opencode-go\u0000kimi-k3', { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 }],
  ['opencode-go\u0000minimax-m3', { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 }],
  ['opencode-go\u0000qwen3.8-flash', { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 }],
]);

let pricing = {
  at: 0,
  map: new Map(FALLBACK_PRICING),
  source: 'fallback',
  updatedAt: null,
};
let pricingPromise = null;

const pricingKey = (provider, model) => `${provider || 'unknown'}\u0000${model || 'unknown'}`;

function parsePricing(cost) {
  const text = cost?.text;
  if (!text?.input || !text?.output) return null;
  const input = Number(text.input.price);
  const output = Number(text.output.price);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return {
    input,
    output,
    cacheRead: Number(text.input.cache?.read) || 0,
    cacheWrite: Number(text.input.cache?.write) || 0,
  };
}

async function fetchPricing() {
  const map = new Map(FALLBACK_PRICING);
  let loaded = 0;

  await Promise.all(
    PRICING_SOURCES.map(async ({ provider, url }) => {
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'opencode-spend/1.2', Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) return;
        const data = await res.json();
        for (const model of data?.data || []) {
          const p = parsePricing(model.cost);
          if (p) {
            map.set(pricingKey(provider, model.id), p);
            loaded += 1;
          }
        }
      } catch {
        /* fall back to the built-in table */
      }
    }),
  );

  pricing = {
    at: Date.now(),
    map,
    source: loaded > 0 ? 'live' : 'fallback',
    updatedAt: new Date().toISOString(),
  };
  assistantCache = null;
  indexCache = null;
  summaryCache.clear();
  return pricing;
}

async function ensurePricing() {
  if (pricing.map.size && Date.now() - pricing.at < 6 * 60 * 60 * 1000) return pricing;
  if (!pricingPromise) {
    pricingPromise = fetchPricing().finally(() => {
      pricingPromise = null;
    });
  }
  return pricingPromise;
}

const costFromTokens = (tokens, price) =>
  (tokens.input * price.input +
    (tokens.output + tokens.reasoning) * price.output +
    tokens.cacheRead * price.cacheRead +
    tokens.cacheWrite * price.cacheWrite) /
  1e6;

function effectiveCost(row) {
  const recorded = Number(row.cost) || 0;
  if (recorded > 0) return { total: recorded, recorded, estimated: 0, source: 'recorded' };

  const price = pricing.map.get(pricingKey(row.provider, row.model));
  if (!price) return { total: 0, recorded: 0, estimated: 0, source: 'unknown' };

  const tokens = {
    input: Number(row.input) || 0,
    output: Number(row.output) || 0,
    reasoning: Number(row.reasoning) || 0,
    cacheRead: Number(row.cacheRead) || 0,
    cacheWrite: Number(row.cacheWrite) || 0,
  };
  const total = costFromTokens(tokens, price);
  if (total <= 0) return { total: 0, recorded: 0, estimated: 0, source: 'free' };
  return { total, recorded: 0, estimated: total, source: 'estimated' };
}

/* ------------------------------------------------------------------ */
/* local database                                                     */
/* ------------------------------------------------------------------ */

let db = null;
let dbFailure = null;

function getDb() {
  if (db) return db;
  if (dbFailure) throw dbFailure;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 4000');
    return db;
  } catch (err) {
    dbFailure = err;
    throw err;
  }
}

const emptyTokens = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });

function addTokens(target, row) {
  target.input += Number(row.input) || 0;
  target.output += Number(row.output) || 0;
  target.reasoning += Number(row.reasoning) || 0;
  target.cacheRead += Number(row.cacheRead) || 0;
  target.cacheWrite += Number(row.cacheWrite) || 0;
}

function providerMatches(provider, mode) {
  if (mode === 'all') return true;
  if (mode === 'opencode') return provider === 'opencode' || provider === 'opencode-go';
  if (mode === 'opencode-zen') return provider === 'opencode';
  return provider === mode;
}

function sessionMatchesProvider(session, mode) {
  if (mode === 'all') return true;
  return session.providers.some((p) => providerMatches(p.provider, mode));
}

const CACHE_MS = 10_000;

let storage = null;
function getStorage() {
  if (storage) return storage;
  const conn = getDb();
  let v2 = false;
  try {
    const row = conn.prepare('SELECT COUNT(*) AS n FROM session_v2').get();
    v2 = Number(row?.n) > 0;
  } catch {
    v2 = false;
  }
  storage = { v2 };
  return storage;
}

/* ----- assistant message rows (v2 + legacy v1 leftovers) ----------- */

let assistantCache = null;

function getAssistantRows() {
  if (assistantCache && assistantCache.expires > Date.now()) return assistantCache.rows;
  const conn = getDb();
  let rows;

  if (getStorage().v2) {
    const v2 = conn
      .prepare(
        `SELECT
           session_id AS sessionId,
           id,
           time_created AS createdAt,
           json_extract(data, '$.model.providerID') AS provider,
           json_extract(data, '$.model.id') AS model,
           json_extract(data, '$.cost') AS cost,
           json_extract(data, '$.tokens.input') AS input,
           json_extract(data, '$.tokens.output') AS output,
           json_extract(data, '$.tokens.reasoning') AS reasoning,
           json_extract(data, '$.tokens.cache.read') AS cacheRead,
           json_extract(data, '$.tokens.cache.write') AS cacheWrite
         FROM session_message a
         WHERE a.type = 'assistant'
           AND NOT EXISTS (
             SELECT 1 FROM session_message b
             WHERE b.type = 'assistant'
               AND b.time_created = a.time_created
               AND b.data = a.data
               AND b.rowid < a.rowid
           )`,
      )
      .all();

    // A small number of old messages only exist in the v1 table.
    const legacy = conn
      .prepare(
        `SELECT
           session_id AS sessionId,
           id,
           time_created AS createdAt,
           json_extract(data, '$.providerID') AS provider,
           json_extract(data, '$.modelID') AS model,
           json_extract(data, '$.cost') AS cost,
           json_extract(data, '$.tokens.input') AS input,
           json_extract(data, '$.tokens.output') AS output,
           json_extract(data, '$.tokens.reasoning') AS reasoning,
           json_extract(data, '$.tokens.cache.read') AS cacheRead,
           json_extract(data, '$.tokens.cache.write') AS cacheWrite
         FROM message a
         WHERE json_extract(a.data, '$.role') = 'assistant'
           AND NOT EXISTS (SELECT 1 FROM session_message sm WHERE sm.id = a.id)
           AND NOT EXISTS (
             SELECT 1 FROM message b
             WHERE json_extract(b.data, '$.role') = 'assistant'
               AND b.time_created = a.time_created
               AND b.data = a.data
               AND b.rowid < a.rowid
           )`,
      )
      .all();

    rows = v2.concat(legacy);
  } else {
    rows = conn
      .prepare(
        `SELECT
           session_id AS sessionId,
           id,
           time_created AS createdAt,
           json_extract(data, '$.providerID') AS provider,
           json_extract(data, '$.modelID') AS model,
           json_extract(data, '$.cost') AS cost,
           json_extract(data, '$.tokens.input') AS input,
           json_extract(data, '$.tokens.output') AS output,
           json_extract(data, '$.tokens.reasoning') AS reasoning,
           json_extract(data, '$.tokens.cache.read') AS cacheRead,
           json_extract(data, '$.tokens.cache.write') AS cacheWrite
         FROM message a
         WHERE json_extract(a.data, '$.role') = 'assistant'
           AND NOT EXISTS (
             SELECT 1 FROM message b
             WHERE json_extract(b.data, '$.role') = 'assistant'
               AND b.time_created = a.time_created
               AND b.data = a.data
               AND b.rowid < a.rowid
           )`,
      )
      .all();
  }

  assistantCache = { expires: Date.now() + CACHE_MS, rows };
  return rows;
}

/* ----- session metadata -------------------------------------------- */

let metaCache = null;

function getSessionMeta() {
  if (metaCache && metaCache.expires > Date.now()) return metaCache.map;
  const conn = getDb();
  let rows;

  if (getStorage().v2) {
    const v2Rows = conn
      .prepare(
        `SELECT id, title, directory, parent_id AS parentID,
                fork_session_id AS forkID,
                time_created AS createdAt, time_updated AS updatedAt,
                model, agent
         FROM session_v2`,
      )
      .all();

    // Keep legacy sessions that were never migrated into session_v2.
    const legacyRows = conn
      .prepare(
        `SELECT id, title, directory, parent_id AS parentID,
                NULL AS forkID,
                time_created AS createdAt, time_updated AS updatedAt,
                model, agent
         FROM session
         WHERE NOT EXISTS (SELECT 1 FROM session_v2 sv WHERE sv.id = session.id)`,
      )
      .all();

    rows = v2Rows.concat(legacyRows);
  } else {
    rows = conn
      .prepare(
        `SELECT id, title, directory, parent_id AS parentID,
                NULL AS forkID,
                time_created AS createdAt, time_updated AS updatedAt,
                model, agent
         FROM session`,
      )
      .all();
  }

  const map = new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        title: r.title || 'Untitled session',
        directory: r.directory || '',
        parentID: r.parentID || null,
        forkID: r.forkID || null,
        createdAt: Number(r.createdAt) || 0,
        updatedAt: Number(r.updatedAt) || 0,
        model: r.model || '',
        agent: r.agent || '',
      },
    ]),
  );
  metaCache = { expires: Date.now() + CACHE_MS, map };
  return map;
}

/* ----- fork trees --------------------------------------------------- */

/**
 * A fork copies its parent's messages (new IDs, same time + JSON), so summing
 * sessions would count the copied history twice. Every session belongs to the
 * tree of its top-most parent; the dashboard treats that tree as one
 * conversation.
 */
function getSessionTrees() {
  const meta = getSessionMeta();

  const rootOf = (id) => {
    let current = id;
    const seen = new Set();
    while (current && !seen.has(current)) {
      seen.add(current);
      const parent = meta.get(current)?.forkID;
      if (!parent || !meta.has(parent)) break;
      current = parent;
    }
    return current;
  };

  const treeOf = new Map();
  for (const id of meta.keys()) {
    const root = rootOf(id);
    const members = treeOf.get(root) || [];
    members.push(id);
    treeOf.set(root, members);
  }

  return { rootOf, treeOf };
}

/* ----- conversation index ------------------------------------------ */

let indexCache = null;

function getConversationIndex() {
  if (indexCache && indexCache.expires > Date.now()) return indexCache.list;

  const conn = getDb();
  const meta = getSessionMeta();
  const { rootOf, treeOf } = getSessionTrees();
  const byId = new Map();

  for (const m of meta.values()) {
    const root = rootOf(m.id);
    const rootMeta = meta.get(root) || m;
    let s = byId.get(root);
    if (!s) {
      s = {
        id: root,
        title: rootMeta.title,
        directory: rootMeta.directory,
        parentID: rootMeta.parentID,
        createdAt: rootMeta.createdAt,
        updatedAt: rootMeta.updatedAt,
        messages: 0,
        userMessages: 0,
        assistantMessages: 0,
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        tokens: emptyTokens(),
        lastAt: rootMeta.updatedAt || rootMeta.createdAt,
        forkCount: Math.max(0, (treeOf.get(root) || []).length - 1),
        models: new Map(),
        providers: new Map(),
      };
      byId.set(root, s);
    }
    s.updatedAt = Math.max(s.updatedAt, m.updatedAt || 0);
    s.lastAt = Math.max(s.lastAt, m.updatedAt || m.createdAt || 0);
  }

  const counts = getStorage().v2
    ? conn
        .prepare(
          `SELECT a.session_id AS sessionId,
                  COUNT(*) AS messages,
                  SUM(CASE WHEN a.type = 'user' THEN 1 ELSE 0 END) AS userMessages,
                  SUM(CASE WHEN a.type = 'assistant' THEN 1 ELSE 0 END) AS assistantMessages,
                  MIN(a.time_created) AS firstAt,
                  MAX(a.time_created) AS lastAt
           FROM session_message a
           WHERE NOT EXISTS (
             SELECT 1 FROM session_message b
             WHERE b.time_created = a.time_created
               AND b.type = a.type
               AND b.data = a.data
               AND b.rowid < a.rowid
           )
           GROUP BY a.session_id`,
        )
        .all()
    : conn
        .prepare(
          `SELECT a.session_id AS sessionId,
                  COUNT(*) AS messages,
                  SUM(CASE WHEN json_extract(a.data, '$.role') = 'user' THEN 1 ELSE 0 END) AS userMessages,
                  SUM(CASE WHEN json_extract(a.data, '$.role') = 'assistant' THEN 1 ELSE 0 END) AS assistantMessages,
                  MIN(a.time_created) AS firstAt,
                  MAX(a.time_created) AS lastAt
           FROM message a
           WHERE NOT EXISTS (
             SELECT 1 FROM message b
             WHERE b.time_created = a.time_created
               AND b.data = a.data
               AND b.rowid < a.rowid
           )
           GROUP BY a.session_id`,
        )
        .all();

  for (const c of counts) {
    const root = rootOf(c.sessionId);
    const rootMeta = meta.get(root);
    let s = byId.get(root);
    if (!s) {
      s = {
        id: root,
        title: rootMeta?.title || 'Untitled session',
        directory: rootMeta?.directory || '',
        parentID: rootMeta?.parentID || null,
        createdAt: Number(c.firstAt) || 0,
        updatedAt: Number(c.lastAt) || 0,
        messages: 0,
        userMessages: 0,
        assistantMessages: 0,
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        tokens: emptyTokens(),
        lastAt: 0,
        forkCount: 0,
        models: new Map(),
        providers: new Map(),
      };
      byId.set(root, s);
    }
    s.messages += Number(c.messages) || 0;
    s.userMessages += Number(c.userMessages) || 0;
    s.assistantMessages += Number(c.assistantMessages) || 0;
    const firstAt = Number(c.firstAt) || 0;
    if (firstAt && (!s.createdAt || firstAt < s.createdAt)) s.createdAt = firstAt;
    s.lastAt = Math.max(s.lastAt, Number(c.lastAt) || 0);
  }

  for (const row of getAssistantRows()) {
    const s = byId.get(rootOf(row.sessionId));
    if (!s) continue;
    const c = effectiveCost(row);
    const cost = c.total;
    const tokens = {
      input: Number(row.input) || 0,
      output: Number(row.output) || 0,
      reasoning: Number(row.reasoning) || 0,
      cacheRead: Number(row.cacheRead) || 0,
      cacheWrite: Number(row.cacheWrite) || 0,
    };
    s.cost += cost;
    s.recordedCost += c.recorded;
    s.estimatedCost += c.estimated;
    addTokens(s.tokens, tokens);
    s.lastAt = Math.max(s.lastAt, Number(row.createdAt) || 0);

    const provider = row.provider || 'unknown';
    const model = row.model || 'unknown';
    const modelKey = `${provider}\u0000${model}`;
    const modelEntry = s.models.get(modelKey) || {
      provider,
      model,
      cost: 0,
      recordedCost: 0,
      estimatedCost: 0,
      messages: 0,
      tokens: emptyTokens(),
    };
    modelEntry.cost += cost;
    modelEntry.recordedCost += c.recorded;
    modelEntry.estimatedCost += c.estimated;
    modelEntry.messages += 1;
    addTokens(modelEntry.tokens, tokens);
    s.models.set(modelKey, modelEntry);

    const p = s.providers.get(provider) || {
      provider,
      cost: 0,
      recordedCost: 0,
      estimatedCost: 0,
      messages: 0,
    };
    p.cost += cost;
    p.recordedCost += c.recorded;
    p.estimatedCost += c.estimated;
    p.messages += 1;
    s.providers.set(provider, p);
  }

  const list = [...byId.values()].map((s) => ({
    ...s,
    models: [...s.models.values()].sort((a, b) => b.cost - a.cost || totalTokens(b.tokens) - totalTokens(a.tokens)),
    providers: [...s.providers.values()].sort((a, b) => b.cost - a.cost || b.messages - a.messages),
  }));

  indexCache = { expires: Date.now() + CACHE_MS, list };
  return list;
}

/* ----- search helpers ---------------------------------------------- */

function searchSessionIds(query, deep) {
  const conn = getDb();
  const needle = `%${escapeLike(query.toLowerCase())}%`;
  let rows;
  if (getStorage().v2) {
    rows = conn
      .prepare(
        `SELECT session_id AS sessionId, COUNT(*) AS hits
         FROM session_message
         WHERE ${deep ? '' : "type = 'user' AND "}lower(data) LIKE ? ESCAPE '\\'
         GROUP BY session_id`,
      )
      .all(needle);
  } else if (deep) {
    rows = conn
      .prepare(
        `SELECT session_id AS sessionId, COUNT(*) AS hits
         FROM part
         WHERE lower(data) LIKE ? ESCAPE '\\'
         GROUP BY session_id`,
      )
      .all(needle);
  } else {
    rows = conn
      .prepare(
        `SELECT m.session_id AS sessionId, COUNT(*) AS hits
         FROM part p
         JOIN message m ON m.id = p.message_id
         WHERE json_extract(m.data, '$.role') = 'user'
           AND lower(p.data) LIKE ? ESCAPE '\\'
         GROUP BY m.session_id`,
      )
      .all(needle);
  }
  return new Map(rows.map((r) => [r.sessionId, Number(r.hits) || 0]));
}

function messageText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.text === 'string' && data.text.trim()) return data.text;
  if (typeof data.content === 'string' && data.content.trim()) return data.content;
  if (Array.isArray(data.content)) {
    return data.content
      .map((part) => partText(part))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function partText(part) {
  if (!part || typeof part !== 'object') return '';
  if (typeof part.text === 'string' && part.text.trim()) return part.text;
  if (typeof part.content === 'string' && part.content.trim()) return part.content;
  if (part.type === 'tool') {
    const state = part.state || {};
    const input = state.input ? clampText(JSON.stringify(state.input), 500) : '';
    const output = typeof state.output === 'string' ? clampText(state.output, 500) : '';
    return [part.name || part.tool || 'tool', input, output].filter(Boolean).join(' ');
  }
  return '';
}

function snippetAround(text, query, max = 260) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (!query) return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  const start = Math.max(0, idx - 80);
  const end = Math.min(clean.length, idx + query.length + 150);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function buildSnippets(items, query, deep) {
  const conn = getDb();
  const rootIds = items.map((i) => i.id);
  const { rootOf, treeOf } = getSessionTrees();
  const rootBySession = new Map();
  const sessionIds = [];
  for (const root of rootIds) {
    for (const id of treeOf.get(root) || [root]) {
      if (rootBySession.has(id)) continue;
      rootBySession.set(id, root);
      sessionIds.push(id);
    }
  }
  const snippets = new Map();
  if (!rootIds.length) return snippets;

  const placeholders = sessionIds.map(() => '?').join(',');

  // First prompt gives every row some context, even without a search query.
  if (getStorage().v2) {
    const rows = conn
      .prepare(
        `SELECT session_id AS sessionId, data, time_created AS createdAt
         FROM session_message
         WHERE session_id IN (${placeholders}) AND type = 'user'
         ORDER BY time_created`,
      )
      .all(...sessionIds);
    for (const row of rows) {
      const root = rootBySession.get(row.sessionId);
      if (!root || snippets.has(root)) continue;
      const d = safeParse(row.data) || {};
      const text = messageText(d);
      if (text) snippets.set(root, { text: snippetAround(text, query), match: false });
    }
  } else {
    const rows = conn
      .prepare(
        `SELECT m.session_id AS sessionId, p.data AS partData
         FROM message m
         JOIN part p ON p.message_id = m.id
         WHERE m.session_id IN (${placeholders})
           AND json_extract(m.data, '$.role') = 'user'
           AND json_extract(p.data, '$.type') = 'text'
         ORDER BY m.time_created`,
      )
      .all(...sessionIds);
    for (const row of rows) {
      const root = rootBySession.get(row.sessionId);
      if (!root || snippets.has(root)) continue;
      const part = safeParse(row.partData) || {};
      if (part.text) snippets.set(root, { text: snippetAround(part.text, query), match: false });
    }
  }

  if (query) {
    const needle = `%${escapeLike(query.toLowerCase())}%`;
    const table = getStorage().v2
      ? `SELECT session_id AS sessionId, data, time_created AS createdAt
         FROM session_message
         WHERE session_id IN (${placeholders})
           ${deep ? '' : "AND type = 'user'"}
           AND lower(data) LIKE ? ESCAPE '\\'
         ORDER BY time_created`
      : deep
        ? `SELECT session_id AS sessionId, data, time_created AS createdAt
           FROM part
           WHERE session_id IN (${placeholders}) AND lower(data) LIKE ? ESCAPE '\\'
           ORDER BY time_created`
        : `SELECT p.session_id AS sessionId, p.data AS data, p.time_created AS createdAt
           FROM part p
           JOIN message m ON m.id = p.message_id
           WHERE p.session_id IN (${placeholders})
             AND json_extract(m.data, '$.role') = 'user'
             AND lower(p.data) LIKE ? ESCAPE '\\'
           ORDER BY p.time_created`;
    const rows = conn.prepare(table).all(...sessionIds, needle);
    const counts = new Map();
    for (const row of rows) {
      const root = rootBySession.get(row.sessionId);
      if (!root) continue;
      const count = counts.get(root) || 0;
      if (count >= 2) continue;
      const d = safeParse(row.data) || {};
      const text = messageText(d);
      const snippet = snippetAround(text, query);
      if (snippet) {
        snippets.set(root, { text: snippet, match: true });
        counts.set(root, count + 1);
      }
    }
  }

  return snippets;
}

const conversationSummary = (s, match) => ({
  id: s.id,
  title: s.title,
  directory: s.directory,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
  lastAt: s.lastAt,
  messages: s.messages,
  userMessages: s.userMessages,
  assistantMessages: s.assistantMessages,
  cost: s.cost,
  recordedCost: s.recordedCost || 0,
  estimatedCost: s.estimatedCost || 0,
  costEstimated: (s.estimatedCost || 0) > 0,
  tokens: s.tokens,
  totalTokens: totalTokens(s.tokens),
  parentID: s.parentID,
  forkCount: s.forkCount || 0,
  models: s.models.slice(0, 4),
  providers: s.providers,
  matchHits: match?.hits || 0,
  matchInTitle: Boolean(match?.title),
  snippet: match?.snippet || '',
  snippetIsMatch: Boolean(match?.snippetMatch),
});

function buildConversations({ query, provider, sort, limit, offset, deep }) {
  const q = (query || '').trim();
  const list = getConversationIndex().filter((s) => sessionMatchesProvider(s, provider));

  let matches = null;
  let filtered = list;
  if (q) {
    const raw = searchSessionIds(q, deep);
    const { rootOf } = getSessionTrees();
    matches = new Map();
    for (const [sessionId, hits] of raw) {
      const root = rootOf(sessionId);
      matches.set(root, (matches.get(root) || 0) + hits);
    }
    const lower = q.toLowerCase();
    filtered = list.filter((s) => matches.has(s.id) || s.title.toLowerCase().includes(lower));
  }

  const score = (s) => (matches?.get(s.id) || 0) + (s.title.toLowerCase().includes(q.toLowerCase()) ? 5 : 0);

  if (q && sort === 'relevance') {
    filtered = [...filtered].sort((a, b) => score(b) - score(a) || b.lastAt - a.lastAt);
  } else if (sort === 'cost') {
    filtered = [...filtered].sort((a, b) => b.cost - a.cost || b.lastAt - a.lastAt);
  } else if (sort === 'tokens') {
    filtered = [...filtered].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens) || b.lastAt - a.lastAt);
  } else {
    filtered = [...filtered].sort((a, b) => b.lastAt - a.lastAt || b.updatedAt - a.updatedAt);
  }

  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit);
  const snippets = buildSnippets(page, q, deep);

  const items = page.map((s) => {
    const snippet = snippets.get(s.id);
    return conversationSummary(s, {
      hits: matches?.get(s.id) || 0,
      title: q && s.title.toLowerCase().includes(q.toLowerCase()),
      snippet: snippet?.text || '',
      snippetMatch: snippet?.match || false,
    });
  });

  return {
    items,
    total,
    hasMore: offset + items.length < total,
    offset,
    limit,
    query: q,
    provider,
    sort,
    deep: Boolean(deep),
    pricing: { source: pricing.source, updatedAt: pricing.updatedAt },
    generatedAt: new Date().toISOString(),
  };
}

/* ----- conversation detail ----------------------------------------- */

function normalizeTokens(tok) {
  const t = tok || {};
  return {
    input: Number(t.input) || 0,
    output: Number(t.output) || 0,
    reasoning: Number(t.reasoning) || 0,
    cacheRead: Number(t.cache?.read ?? t.cacheRead) || 0,
    cacheWrite: Number(t.cache?.write ?? t.cacheWrite) || 0,
  };
}

function normalizeTool(part) {
  const state = part.state || {};
  return {
    name: part.name || part.tool || 'tool',
    status: state.status || 'unknown',
    title: typeof state.title === 'string' ? clampText(state.title, 120) : '',
  };
}

function normalizeV2Message(row) {
  const d = safeParse(row.data) || {};
  const content = Array.isArray(d.content) ? d.content : [];
  const model = d.model || {};
  const textParts = content.filter((p) => p.type === 'text').map((p) => p.text).filter(Boolean);
  const reasoningParts = content.filter((p) => p.type === 'reasoning').map((p) => p.text).filter(Boolean);
  const tools = content.filter((p) => p.type === 'tool').map(normalizeTool);
  const text = (row.type === 'user' ? d.text : textParts.join('\n')) || '';
  const reasoning = reasoningParts.join('\n');
  const tokens = normalizeTokens(d.tokens);
  const provider = model.providerID || '';
  const modelId = model.id || '';
  const time = Number(d.time?.created) || Number(row.createdAt) || 0;
  const c = effectiveCost({ cost: d.cost, provider, model: modelId, ...tokens, createdAt: time });

  return {
    id: row.id,
    role: row.type,
    time,
    model: modelId,
    provider,
    cost: c.total,
    recordedCost: c.recorded,
    estimatedCost: c.estimated,
    costSource: c.source,
    tokens,
    text: clampText(text, 4000),
    reasoning: clampText(reasoning, 4000),
    tools,
    parts: content.length,
  };
}

function normalizeV1Message(row, parts) {
  const d = safeParse(row.data) || {};
  const textParts = parts.filter((p) => p.type === 'text').map((p) => p.text).filter(Boolean);
  const reasoningParts = parts.filter((p) => p.type === 'reasoning').map((p) => p.text).filter(Boolean);
  const tools = parts.filter((p) => p.type === 'tool').map(normalizeTool);
  const tokens = normalizeTokens(d.tokens);
  const provider = d.providerID || '';
  const modelId = d.modelID || '';
  const time = Number(row.createdAt) || 0;
  const c = effectiveCost({ cost: d.cost, provider, model: modelId, ...tokens, createdAt: time });

  return {
    id: row.id,
    role: d.role || 'assistant',
    time,
    model: modelId,
    provider,
    cost: c.total,
    recordedCost: c.recorded,
    estimatedCost: c.estimated,
    costSource: c.source,
    tokens,
    text: clampText((d.text || textParts.join('\n')) ?? '', 4000),
    reasoning: clampText(reasoningParts.join('\n'), 4000),
    tools,
    parts: parts.length,
  };
}

function buildConversation(id) {
  const conn = getDb();
  const requested = getSessionMeta().get(id);
  if (!requested) {
    const error = new Error('Conversation not found.');
    error.status = 404;
    throw error;
  }

  const { rootOf, treeOf } = getSessionTrees();
  const root = rootOf(id);
  const meta = getSessionMeta().get(root) || requested;
  const treeIds = treeOf.get(root) || [root];
  const placeholders = treeIds.map(() => '?').join(',');

  let timeline = [];

  if (getStorage().v2) {
    const rows = conn
      .prepare(
        `SELECT a.id, a.type, a.time_created AS createdAt, a.data
         FROM session_message a
         WHERE a.session_id IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM session_message b
             WHERE b.session_id IN (${placeholders})
               AND b.time_created = a.time_created
               AND b.type = a.type
               AND b.data = a.data
               AND b.rowid < a.rowid
           )
         ORDER BY a.time_created, a.seq`,
      )
      .all(...treeIds, ...treeIds);
    timeline = rows.map(normalizeV2Message);

    const legacy = conn
      .prepare(
        `SELECT a.id, a.time_created AS createdAt, a.data
         FROM message a
         WHERE a.session_id IN (${placeholders})
           AND NOT EXISTS (SELECT 1 FROM session_message sm WHERE sm.id = a.id)
           AND NOT EXISTS (
             SELECT 1 FROM message b
             WHERE b.session_id IN (${placeholders})
               AND b.time_created = a.time_created
               AND b.data = a.data
               AND b.rowid < a.rowid
           )
         ORDER BY a.time_created`,
      )
      .all(...treeIds, ...treeIds);

    if (legacy.length) {
      const partRows = conn
        .prepare(`SELECT message_id AS messageId, data FROM part WHERE session_id IN (${placeholders})`)
        .all(...treeIds);
      const partsByMessage = new Map();
      for (const p of partRows) {
        const list = partsByMessage.get(p.messageId) || [];
        list.push(safeParse(p.data) || {});
        partsByMessage.set(p.messageId, list);
      }
      for (const row of legacy) {
        timeline.push(normalizeV1Message(row, partsByMessage.get(row.id) || []));
      }
      timeline.sort((a, b) => a.time - b.time);
    }
  } else {
    const rows = conn
      .prepare(
        `SELECT a.id, a.time_created AS createdAt, a.data
         FROM message a
         WHERE a.session_id IN (${placeholders})
           AND NOT EXISTS (
             SELECT 1 FROM message b
             WHERE b.session_id IN (${placeholders})
               AND b.time_created = a.time_created
               AND b.data = a.data
               AND b.rowid < a.rowid
           )
         ORDER BY a.time_created`,
      )
      .all(...treeIds, ...treeIds);
    const partRows = conn
      .prepare(`SELECT message_id AS messageId, data FROM part WHERE session_id IN (${placeholders})`)
      .all(...treeIds);
    const partsByMessage = new Map();
    for (const p of partRows) {
      const list = partsByMessage.get(p.messageId) || [];
      list.push(safeParse(p.data) || {});
      partsByMessage.set(p.messageId, list);
    }
    timeline = rows.map((row) => normalizeV1Message(row, partsByMessage.get(row.id) || []));
  }

  const stats = {
    cost: 0,
    recordedCost: 0,
    estimatedCost: 0,
    messages: timeline.length,
    userMessages: 0,
    assistantMessages: 0,
    tokens: emptyTokens(),
    durationMs: 0,
    cacheHitRate: 0,
    avgCostPerAssistant: 0,
  };
  const models = new Map();
  const providers = new Map();
  const tools = new Map();
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, cost: 0, messages: 0 }));

  for (const m of timeline) {
    stats.cost += m.cost;
    stats.recordedCost += m.recordedCost || 0;
    stats.estimatedCost += m.estimatedCost || 0;
    addTokens(stats.tokens, m.tokens);
    if (m.role === 'user') stats.userMessages += 1;
    if (m.role === 'assistant') stats.assistantMessages += 1;

    if (m.time) {
      const hour = new Date(m.time).getHours();
      hourly[hour].messages += 1;
      hourly[hour].cost += m.cost;
    }

    if (m.role === 'assistant') {
      const provider = m.provider || 'unknown';
      const modelName = m.model || 'unknown';
      const key = `${provider}\u0000${modelName}`;
      const entry = models.get(key) || {
        provider,
        model: modelName,
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        messages: 0,
        tokens: emptyTokens(),
      };
      entry.cost += m.cost;
      entry.recordedCost += m.recordedCost || 0;
      entry.estimatedCost += m.estimatedCost || 0;
      entry.messages += 1;
      addTokens(entry.tokens, m.tokens);
      models.set(key, entry);

      const p = providers.get(provider) || {
        provider,
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        messages: 0,
      };
      p.cost += m.cost;
      p.recordedCost += m.recordedCost || 0;
      p.estimatedCost += m.estimatedCost || 0;
      p.messages += 1;
      providers.set(provider, p);
    }

    for (const tool of m.tools) {
      const entry = tools.get(tool.name) || { name: tool.name, count: 0 };
      entry.count += 1;
      tools.set(tool.name, entry);
    }
  }

  const start = meta.createdAt || timeline[0]?.time || 0;
  const end = meta.updatedAt || timeline[timeline.length - 1]?.time || 0;
  stats.durationMs = Math.max(0, end - start);
  stats.avgCostPerAssistant = stats.assistantMessages ? stats.cost / stats.assistantMessages : 0;
  const cacheBase = stats.tokens.cacheRead + stats.tokens.input;
  stats.cacheHitRate = cacheBase ? (stats.tokens.cacheRead / cacheBase) * 100 : 0;

  const modelList = [...models.values()].sort(
    (a, b) => b.cost - a.cost || totalTokens(b.tokens) - totalTokens(a.tokens),
  );
  const toolList = [...tools.values()].sort((a, b) => b.count - a.count);
  const expensive = [...timeline]
    .filter((m) => m.cost > 0)
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 5)
    .map((m) => ({
      id: m.id,
      time: m.time,
      role: m.role,
      model: m.model,
      cost: m.cost,
      costSource: m.costSource,
      tokens: m.tokens,
      preview: clampText((m.text || m.reasoning || '').replace(/\s+/g, ' '), 220),
    }));

  const topModel = modelList[0];
  const topTool = toolList[0];
  const busiestHour = [...hourly].sort((a, b) => b.cost - a.cost || b.messages - a.messages)[0];
  const insights = [];

  if (stats.cost > 0 && topModel) {
    const share = (topModel.cost / stats.cost) * 100;
    insights.push(
      `${topModel.model} drove ${share.toFixed(0)}% of the spend (${topModel.messages} responses).`,
    );
  } else if (stats.assistantMessages > 0) {
    insights.push(
      `No pay-as-you-go cost was recorded for ${stats.assistantMessages} assistant responses — covered by a Go subscription or a free model.`,
    );
  }

  if (cacheBase > 0) {
    insights.push(
      `Cache reads covered ${stats.cacheHitRate.toFixed(0)}% of the input context (${stats.tokens.cacheRead.toLocaleString('en-US')} cached tokens).`,
    );
  }

  if (stats.estimatedCost > 0) {
    insights.push(
      `${fmtUsd(stats.estimatedCost)} of this cost was reconstructed from token counts — OpenCode stored no price for these responses.`,
    );
  }

  if (topTool) {
    insights.push(`${topTool.name} was the most-used tool, with ${topTool.count} calls.`);
  }

  if (busiestHour?.cost > 0) {
    insights.push(
      `Hour ${pad(busiestHour.hour)}:00 was the most expensive hour (${fmtUsd(busiestHour.cost)}).`,
    );
  }

  const timelineOut = timeline.map((m) => ({
    id: m.id,
    role: m.role,
    time: m.time,
    model: m.model,
    provider: m.provider,
    cost: m.cost,
    recordedCost: m.recordedCost || 0,
    estimatedCost: m.estimatedCost || 0,
    costSource: m.costSource,
    tokens: m.tokens,
    tools: m.tools,
    preview: clampText((m.text || m.reasoning || '').replace(/\s+/g, ' '), 600),
    hasReasoning: Boolean(m.reasoning),
  }));

  return {
    ok: true,
    session: {
      id: meta.id,
      title: meta.title,
      directory: meta.directory,
      parentID: meta.parentID,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      model: meta.model,
      agent: meta.agent,
    },
    stats,
    models: modelList,
    providers: [...providers.values()].sort((a, b) => b.cost - a.cost || b.messages - a.messages),
    tools: toolList,
    hourly,
    expensive,
    insights,
    timeline: timelineOut,
    pricing: { source: pricing.source, updatedAt: pricing.updatedAt },
    generatedAt: new Date().toISOString(),
  };
}

/* ----- aggregate dashboard ----------------------------------------- */

const summaryCache = new Map();

function buildLocalSummary(days, providerMode) {
  const cacheKey = `${days}:${providerMode}`;
  const cached = summaryCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.data;

  const now = new Date();
  const startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  const rows = getAssistantRows();
  const meta = getSessionMeta();
  const { rootOf } = getSessionTrees();

  const allTime = { cost: 0, recordedCost: 0, estimatedCost: 0, messages: 0, tokens: emptyTokens() };
  const range = {
    cost: 0,
    recordedCost: 0,
    estimatedCost: 0,
    messages: 0,
    tokens: emptyTokens(),
    start: new Date(startMs).toISOString(),
    end: new Date().toISOString(),
  };
  const today = { cost: 0, recordedCost: 0, estimatedCost: 0, messages: 0 };
  const dailyMap = new Map();
  const modelMap = new Map();
  const providerMap = new Map();
  const sessionMap = new Map();

  for (let i = 0; i < days; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1) + i);
    dailyMap.set(dayKey(d.getTime()), {
      date: dayKey(d.getTime()),
      cost: 0,
      recordedCost: 0,
      estimatedCost: 0,
      messages: 0,
    });
  }

  for (const row of rows) {
    const provider = row.provider || 'unknown';
    if (!providerMatches(provider, providerMode)) continue;

    const c = effectiveCost(row);
    const cost = c.total;
    const ts = Number(row.createdAt) || 0;
    const tokens = {
      input: Number(row.input) || 0,
      output: Number(row.output) || 0,
      reasoning: Number(row.reasoning) || 0,
      cacheRead: Number(row.cacheRead) || 0,
      cacheWrite: Number(row.cacheWrite) || 0,
    };

    allTime.cost += cost;
    allTime.recordedCost += c.recorded;
    allTime.estimatedCost += c.estimated;
    allTime.messages += 1;
    addTokens(allTime.tokens, tokens);

    if (ts >= startMs) {
      range.cost += cost;
      range.recordedCost += c.recorded;
      range.estimatedCost += c.estimated;
      range.messages += 1;
      addTokens(range.tokens, tokens);

      const dk = dayKey(ts);
      const day = dailyMap.get(dk) || {
        date: dk,
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        messages: 0,
      };
      day.cost += cost;
      day.recordedCost += c.recorded;
      day.estimatedCost += c.estimated;
      day.messages += 1;
      dailyMap.set(dk, day);

      const modelKey = `${provider}\u0000${row.model || 'unknown'}`;
      const m = modelMap.get(modelKey) || {
        provider,
        model: row.model || 'unknown',
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        messages: 0,
        tokens: emptyTokens(),
      };
      m.cost += cost;
      m.recordedCost += c.recorded;
      m.estimatedCost += c.estimated;
      m.messages += 1;
      addTokens(m.tokens, tokens);
      modelMap.set(modelKey, m);

      const p = providerMap.get(provider) || {
        provider,
        cost: 0,
        recordedCost: 0,
        estimatedCost: 0,
        messages: 0,
      };
      p.cost += cost;
      p.recordedCost += c.recorded;
      p.estimatedCost += c.estimated;
      p.messages += 1;
      providerMap.set(provider, p);

      if (ts >= todayStart) {
        today.cost += cost;
        today.recordedCost += c.recorded;
        today.estimatedCost += c.estimated;
        today.messages += 1;
      }

      if (row.sessionId) {
        const sessionId = rootOf(row.sessionId);
        const s = sessionMap.get(sessionId) || {
          id: sessionId,
          cost: 0,
          recordedCost: 0,
          estimatedCost: 0,
          messages: 0,
          model: row.model || 'unknown',
          lastAt: 0,
        };
        s.cost += cost;
        s.recordedCost += c.recorded;
        s.estimatedCost += c.estimated;
        s.messages += 1;
        if (ts >= s.lastAt) {
          s.lastAt = ts;
          s.model = row.model || 'unknown';
        }
        sessionMap.set(sessionId, s);
      }
    }
  }

  let daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (days > 400) {
    const first = daily.findIndex((d) => d.messages > 0);
    daily = first > 0 ? daily.slice(first) : first === -1 ? daily.slice(-1) : daily;
  }
  const models = [...modelMap.values()].sort((a, b) => b.cost - a.cost || b.messages - a.messages);
  const providers = [...providerMap.values()].sort((a, b) => b.cost - a.cost);
  const sessions = [...sessionMap.values()].sort((a, b) => b.cost - a.cost).slice(0, 12);

  for (const s of sessions) {
    const t = meta.get(s.id);
    s.title = t?.title || 'Untitled session';
    s.createdAt = t?.createdAt || s.lastAt;
  }

  const data = {
    available: true,
    dbPath: DB_PATH,
    storage: getStorage().v2 ? 'v2' : 'v1',
    pricing: { source: pricing.source, updatedAt: pricing.updatedAt },
    generatedAt: new Date().toISOString(),
    rangeDays: days,
    provider: providerMode,
    allTime,
    range,
    today,
    daily,
    models: models.slice(0, 20),
    providers,
    sessions,
  };

  summaryCache.set(cacheKey, { expires: Date.now() + CACHE_MS, data });
  return data;
}

function toCsv(summary) {
  const head = [
    'date',
    'provider',
    'model',
    'messages',
    'cost_usd',
    'recorded_cost_usd',
    'estimated_cost_usd',
    'input_tokens',
    'output_tokens',
    'reasoning_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
  ];
  const lines = [head.join(',')];

  for (const d of summary.daily) {
    lines.push(
      [
        d.date,
        'all',
        'all',
        d.messages,
        d.cost.toFixed(6),
        (d.recordedCost || 0).toFixed(6),
        (d.estimatedCost || 0).toFixed(6),
        '',
        '',
        '',
        '',
        '',
      ].join(','),
    );
  }
  lines.push('');
  for (const m of summary.models) {
    lines.push(
      [
        'total',
        m.provider,
        m.model,
        m.messages,
        m.cost.toFixed(6),
        (m.recordedCost || 0).toFixed(6),
        (m.estimatedCost || 0).toFixed(6),
        m.tokens.input,
        m.tokens.output,
        m.tokens.reasoning,
        m.tokens.cacheRead,
        m.tokens.cacheWrite,
      ].join(','),
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* static assets                                                       */
/* ------------------------------------------------------------------ */

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const file = path.resolve(PUBLIC_DIR, rel);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    return fail(res, 404, 'Not found');
  }
  try {
    const data = await readFile(file);
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  } catch {
    fail(res, 404, 'Not found');
  }
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  // Optional shared secret for LAN / Tailscale access from the iOS app.
  // Loopback stays open so the local browser dashboard keeps working.
  const remote = req.socket?.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if ((LAN_TOKEN || LAN_TOKEN_SHA256) && pathname.startsWith('/api/') && !isLoopback) {
    const supplied = req.headers['x-spend-token'];
    const tokenOk =
      typeof supplied === 'string' &&
      ((LAN_TOKEN && supplied === LAN_TOKEN) ||
        (LAN_TOKEN_SHA256 && sha256(supplied) === LAN_TOKEN_SHA256));
    if (!tokenOk) {
      return fail(res, 401, 'Invalid access token.');
    }
  }

  try {
    if (pathname === '/api/config') {
      if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
      return sendJson(res, 200, {
        ok: true,
        name: SERVER_NAME,
        hasLocalKey: Boolean(getLocalKey()),
        autoKey: AUTO_KEY,
        authRequired: Boolean(LAN_TOKEN || LAN_TOKEN_SHA256) && !isLoopback,
        tokenFingerprint: LAN_TOKEN_SHA256 ? LAN_TOKEN_SHA256.slice(0, 12) : '',
        pricing: { source: pricing.source, updatedAt: pricing.updatedAt },
        generatedAt: new Date().toISOString(),
      });
    }

    if (pathname === '/api/usage') {
      if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
      const key = getKey(req);
      if (!key) return fail(res, 400, 'Missing API key.');
      if (key.length > 512) return fail(res, 400, 'API key looks too long.');

      const result = await fetchUsage(key);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/local') {
      if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
      const days = Math.min(3650, Math.max(1, Number(url.searchParams.get('days')) || 30));
      const requested = url.searchParams.get('provider');
      const provider = PROVIDER_MODES.includes(requested) ? requested : 'opencode';
      try {
        await ensurePricing().catch(() => {});
        const summary = buildLocalSummary(days, provider);
        return sendJson(res, 200, { ok: true, ...summary });
      } catch (err) {
        return sendJson(res, 200, {
          ok: true,
          available: false,
          reason: `Could not read the local OpenCode database at ${DB_PATH}.`,
          detail: err?.message || String(err),
          generatedAt: new Date().toISOString(),
        });
      }
    }

    if (pathname === '/api/conversations') {
      if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
      const query = (url.searchParams.get('q') || '').slice(0, 200);
      const requested = url.searchParams.get('provider');
      const provider = PROVIDER_MODES.includes(requested) ? requested : 'opencode';
      const requestedSort = url.searchParams.get('sort');
      const sort = SORTS.includes(requestedSort) ? requestedSort : query.trim() ? 'relevance' : 'recent';
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 40));
      const offset = Math.min(100000, Math.max(0, Number(url.searchParams.get('offset')) || 0));
      const deepParam = url.searchParams.get('deep');
      const deep = deepParam === '1' || deepParam === 'true';

      try {
        getDb();
        await ensurePricing().catch(() => {});
        const result = buildConversations({ query, provider, sort, limit, offset, deep });
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        return sendJson(res, 200, {
          ok: true,
          available: false,
          reason: `Could not read the local OpenCode database at ${DB_PATH}.`,
          detail: err?.message || String(err),
          items: [],
          total: 0,
          hasMore: false,
        });
      }
    }

    const conversationMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
    if (conversationMatch) {
      if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
      const id = decodeURIComponent(conversationMatch[1]);
      try {
        getDb();
        await ensurePricing().catch(() => {});
        const result = buildConversation(id);
        return sendJson(res, 200, result);
      } catch (err) {
        if (typeof err?.status === 'number') return fail(res, err.status, err.message);
        return fail(res, 500, err?.message || 'Could not analyze this conversation.');
      }
    }

    if (pathname === '/api/export.csv') {
      if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
      const days = Math.min(3650, Math.max(1, Number(url.searchParams.get('days')) || 30));
      const requested = url.searchParams.get('provider');
      const provider = PROVIDER_MODES.includes(requested) ? requested : 'opencode';
      try {
        await ensurePricing().catch(() => {});
        const summary = buildLocalSummary(days, provider);
        const csv = toCsv(summary);
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="opencode-spend-${stamp}.csv"`,
          'Cache-Control': 'no-store',
        });
        return res.end(csv);
      } catch (err) {
        return fail(res, 500, err?.message || 'Could not build CSV.');
      }
    }

    if (pathname.startsWith('/api/')) {
      return fail(res, 404, 'Unknown endpoint');
    }

    return await serveStatic(req, res, pathname);
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return fail(res, 504, 'OpenCode did not respond in time.');
    }
    if (typeof err?.status === 'number') return fail(res, err.status, err.message);
    console.error(`[${new Date().toISOString()}] ${req.method} ${pathname}:`, err?.message || err);
    return fail(res, 500, 'Unexpected server error.');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  OpenCode Spend  ->  http://${HOST}:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family === 'IPv4' && !ni.internal) {
          console.log(`  LAN             ->  http://${ni.address}:${PORT}`);
        }
      }
    }
  }
  console.log('');
  console.log(`  Local database  ->  ${DB_PATH}\n`);

  // Warm pricing and the local caches so the first search feels instant.
  setTimeout(async () => {
    try {
      await ensurePricing();
      getAssistantRows();
      getConversationIndex();
    } catch {
      /* the DB may not exist yet; endpoints report it */
    }
  }, 50);
});
