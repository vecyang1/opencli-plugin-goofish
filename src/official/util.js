/**
 * Shared small utilities for the Official Channel Console backend.
 * Node built-ins only. No secrets are ever logged or persisted here.
 */

/** Explicit error type carrying HTTP status + machine code for the API envelope. */
export class OfficialError extends Error {
  constructor(code, message, { httpStatus = 400, details } = {}) {
    super(message);
    this.name = 'OfficialError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (details !== undefined) this.details = details;
  }
}

/** Normalize a `now` dependency (function | Date | epoch ms | ISO string | undefined) to epoch ms. */
export function resolveNowMs(now) {
  let v;
  try {
    v = typeof now === 'function' ? now() : now;
  } catch {
    v = undefined;
  }
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const p = Date.parse(v);
    if (Number.isFinite(p)) return p;
  }
  return Date.now();
}

export function isoAt(now) {
  return new Date(resolveNowMs(now)).toISOString();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * "Today" caps use the server-local calendar day, based on the injected `now`.
 * Returns ISO UTC bounds [start, end) that can be compared lexicographically
 * against persisted ISO UTC timestamps.
 */
export function localDayBounds(nowMs) {
  const ms = typeof nowMs === 'number' ? nowMs : resolveNowMs(nowMs);
  const d = new Date(ms);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return {
    startMs: start.getTime(),
    endMs: end.getTime(),
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    dateKey: `${yyyy}-${mm}-${dd}`,
  };
}

export function parseJsonSafe(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  if (typeof text === 'object') return text;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function toBool(v) {
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  return false;
}

export function toIntOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * Public IDs (product_id / sku_id / authorize_id) are JSON integers in the official docs.
 * Stored as TEXT; emit as Number when it is a safe integer so the UI can compare ids.
 */
export function toPublicId(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v);
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return n;
  }
  return s;
}

export function truncate(text, max = 300) {
  const s = text === null || text === undefined ? '' : String(text);
  if (s.length <= max) return s;
  return s.slice(0, max) + '…';
}

/** In-process keyed async mutex (cheap, per draft/order; SQLite transitions are the durable guard). */
export function createKeyedMutex() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const prev = tails.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const next = prev.then(() => current);
    tails.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === next) tails.delete(key);
    }
  };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Trim and dedupe a list of strings; accepts array or newline/comma separated text. */
export function normalizeStringList(input) {
  const parts = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,，]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const raw of parts) {
    if (raw === null || raw === undefined) continue;
    const s = String(raw).trim();
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function weightedLength(str) {
  const s = str === null || str === undefined ? '' : String(str);
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    n += cp > 127 ? 2 : 1;
  }
  return n;
}

/** Escape LIKE wildcards; use with `LIKE ? ESCAPE '\'`. */
export function likePattern(q) {
  return '%' + String(q).replace(/[\\%_]/g, '\\$&') + '%';
}
