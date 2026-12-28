/**
 * SQLite persistence for the Official Channel Console.
 *
 * One SSOT: every table lives in the same database returned by getDb()
 * (clis/goofish/_db.js) and is prefixed `official_`. Schema is created lazily
 * via initOfficialSchema(); no second DB / JSON store / in-memory state.
 *
 * All timestamps are ISO UTC strings. Source epoch fields (order_time,
 * authorize_expires) stay epoch seconds as delivered by the official API.
 */

import crypto from 'node:crypto';
import { getDb } from '../../clis/goofish/_db.js';
import { parseJsonSafe, likePattern, toPublicId } from './util.js';

export const CURRENT_POLICY_VERSION = '2026-10-07';
export const DEFAULT_DAILY_PUBLISH_CAP = 5;
export const DEFAULT_DAILY_DELIVERY_CAP = 10;
export const SKU_EDITABLE_STATUSES = ['draft', 'preflight_passed', 'preflight_failed'];
export const SKU_LIVE_STATUSES = [
  'create_submitting', 'created', 'create_unknown', 'publish_submitting',
  'publishing', 'published', 'mismatch', 'needs_attention',
];
export const SKU_ALL_STATUSES = [
  'draft', 'preflight_passed', 'preflight_failed', 'create_submitting', 'created',
  'create_unknown', 'publish_submitting', 'publishing', 'published', 'mismatch',
  'needs_attention', 'failed',
];
export const FULFILLMENT_STATES_ALL = ['ready', 'sending', 'accepted', 'unknown', 'delivered', 'failed', 'blocked'];
export const ORDER_STATUS_LABELS = {
  11: '待付款', 12: '待发货', 21: '已发货', 22: '已完成', 23: '已退款', 24: '已关闭',
};
export const DRAFT_STATUS_LABELS = {
  draft: '草稿', preflight_passed: '预检通过', preflight_failed: '预检未通过',
  create_submitting: '创建中', created: '已创建（待上架）', create_unknown: '创建结果未知（需对账）',
  publish_submitting: '上架中', publishing: '上架待读回', published: '已核对在售',
  mismatch: '读回不一致', needs_attention: '需人工处理', failed: '操作失败',
};
export const FULFILLMENT_STATE_LABELS = {
  ready: '待发货', sending: '发送中', accepted: '已接受待读回', unknown: '结果未知需对账',
  delivered: '已读回确认', failed: '发送失败', blocked: '阻塞需人工处理',
};

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS official_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    live_writes_armed INTEGER NOT NULL DEFAULT 0,
    daily_publish_cap INTEGER NOT NULL DEFAULT ${DEFAULT_DAILY_PUBLISH_CAP},
    daily_delivery_cap INTEGER NOT NULL DEFAULT ${DEFAULT_DAILY_DELIVERY_CAP},
    allowed_categories_json TEXT NOT NULL DEFAULT '[]',
    allowed_shops_json TEXT NOT NULL DEFAULT '[]',
    blocked_terms_json TEXT NOT NULL DEFAULT '[]',
    policy_ack_version TEXT,
    policy_ack_at TEXT,
    partner_authorization_confirmed INTEGER NOT NULL DEFAULT 0,
    partner_authorization_note TEXT,
    partner_authorization_expires_at TEXT,
    partner_authorization_ack_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS official_shops (
    user_name TEXT PRIMARY KEY,
    authorize_id TEXT,
    nick TEXT,
    shop_name TEXT,
    authorize_expires INTEGER,
    is_trial INTEGER,
    is_pro INTEGER,
    is_valid INTEGER,
    service_support TEXT,
    item_biz_types TEXT,
    synced_at TEXT,
    raw_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS official_sku_drafts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    shop_user_name TEXT NOT NULL DEFAULT '',
    channel_cat_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    draft_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT,
    preflight_json TEXT,
    remote_product_id TEXT,
    remote_product_status INTEGER,
    live_operation_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_official_sku_drafts_status ON official_sku_drafts(status)`,
  `CREATE INDEX IF NOT EXISTS idx_official_sku_drafts_updated ON official_sku_drafts(updated_at)`,
  `CREATE TABLE IF NOT EXISTS official_orders (
    order_no TEXT PRIMARY KEY,
    authorize_id TEXT,
    order_status INTEGER,
    refund_status INTEGER,
    pay_amount_cents INTEGER,
    order_time INTEGER,
    title TEXT,
    sku_text TEXT,
    sku_id TEXT,
    product_id TEXT,
    item_id TEXT,
    quantity INTEGER,
    buyer_nick TEXT,
    synced_at TEXT,
    raw_summary_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_official_orders_status ON official_orders(order_status)`,
  `CREATE INDEX IF NOT EXISTS idx_official_orders_time ON official_orders(order_time)`,
  `CREATE TABLE IF NOT EXISTS official_fulfillments (
    order_no TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    send_way INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_operation_id TEXT,
    last_error TEXT,
    last_accepted_at TEXT,
    last_reconciled_at TEXT,
    remote_order_status INTEGER,
    updated_at TEXT NOT NULL,
    note TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_official_fulfillments_state ON official_fulfillments(state)`,
  `CREATE TABLE IF NOT EXISTS official_order_cards_cache (
    order_no TEXT PRIMARY KEY,
    cards_json TEXT NOT NULL,
    synced_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS official_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    entity_type TEXT,
    entity_id TEXT,
    summary TEXT,
    details_json TEXT,
    duration_ms INTEGER,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_official_audit_created ON official_audit(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_official_audit_action ON official_audit(action)`,
  `CREATE INDEX IF NOT EXISTS idx_official_audit_status ON official_audit(status)`,
  `CREATE TABLE IF NOT EXISTS official_sync_state (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
  )`,
];

const _initialized = new WeakSet();

/** Idempotently create official_* tables + default settings row. */
export function initOfficialSchema(db = getDb()) {
  if (_initialized.has(db)) return db;
  for (const sql of SCHEMA_SQL) db.exec(sql);
  // Safe additive migrations for databases created by earlier builds.
  try {
    const cols = db.prepare("PRAGMA table_info('official_fulfillments')").all();
    if (cols.length > 0 && !cols.some((c) => c.name === 'note')) {
      db.exec('ALTER TABLE official_fulfillments ADD COLUMN note TEXT;');
    }
    const orderCols = db.prepare("PRAGMA table_info('official_orders')").all();
    if (orderCols.length > 0 && !orderCols.some((c) => c.name === 'item_id')) {
      db.exec('ALTER TABLE official_orders ADD COLUMN item_id TEXT;');
    }
  } catch { /* best effort */ }
  db.prepare(
    'INSERT OR IGNORE INTO official_settings (id, updated_at) VALUES (1, ?)'
  ).run(new Date().toISOString());
  _initialized.add(db);
  return db;
}

/* ------------------------------------------------------------------ */
/* Settings                                                             */
/* ------------------------------------------------------------------ */

export function getSettingsRow(db = getDb()) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_settings WHERE id = 1').get();
  return mapSettingsRow(row);
}

export function mapSettingsRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    live_writes_armed: !!row.live_writes_armed,
    daily_publish_cap: Number(row.daily_publish_cap),
    daily_delivery_cap: Number(row.daily_delivery_cap),
    allowed_categories: parseJsonSafe(row.allowed_categories_json, []) || [],
    allowed_shops: parseJsonSafe(row.allowed_shops_json, []) || [],
    blocked_terms: parseJsonSafe(row.blocked_terms_json, []) || [],
    policy_ack_version: row.policy_ack_version ?? null,
    policy_ack_at: row.policy_ack_at ?? null,
    partner_authorization_confirmed: !!row.partner_authorization_confirmed,
    partner_authorization_note: row.partner_authorization_note ?? null,
    partner_authorization_expires_at: row.partner_authorization_expires_at ?? null,
    partner_authorization_ack_at: row.partner_authorization_ack_at ?? null,
    updated_at: row.updated_at,
  };
}

const SETTINGS_COLUMNS = [
  'live_writes_armed', 'daily_publish_cap', 'daily_delivery_cap',
  'allowed_categories_json', 'allowed_shops_json', 'blocked_terms_json',
  'policy_ack_version', 'policy_ack_at',
  'partner_authorization_confirmed', 'partner_authorization_note',
  'partner_authorization_expires_at', 'partner_authorization_ack_at', 'updated_at',
];

/** Patch settings with column names from SETTINGS_COLUMNS (values already encoded). */
export function updateSettingsRow(db, patch) {
  initOfficialSchema(db);
  const sets = [];
  const vals = [];
  for (const key of SETTINGS_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      sets.push(`${key} = ?`);
      vals.push(patch[key]);
    }
  }
  if (sets.length) {
    db.prepare(`UPDATE official_settings SET ${sets.join(', ')} WHERE id = 1`).run(...vals);
  }
  return getSettingsRow(db);
}

/* ------------------------------------------------------------------ */
/* Shops                                                                */
/* ------------------------------------------------------------------ */

export function replaceShops(db, shops, syncedAt) {
  initOfficialSchema(db);
  const upsert = db.prepare(`INSERT INTO official_shops
    (user_name, authorize_id, nick, shop_name, authorize_expires, is_trial, is_pro, is_valid,
     service_support, item_biz_types, synced_at, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_name) DO UPDATE SET
      authorize_id = excluded.authorize_id, nick = excluded.nick, shop_name = excluded.shop_name,
      authorize_expires = excluded.authorize_expires, is_trial = excluded.is_trial,
      is_pro = excluded.is_pro, is_valid = excluded.is_valid,
      service_support = excluded.service_support, item_biz_types = excluded.item_biz_types,
      synced_at = excluded.synced_at, raw_json = excluded.raw_json`);
  const existing = db.prepare('SELECT user_name FROM official_shops').all().map((r) => r.user_name);
  const incoming = new Set(shops.map((s) => s.user_name));
  db.exec('BEGIN');
  try {
    for (const s of shops) {
      upsert.run(
        s.user_name, s.authorize_id == null ? null : String(s.authorize_id),
        s.nick ?? '', s.shop_name ?? '', s.authorize_expires ?? null,
        s.is_trial ? 1 : 0, s.is_pro ? 1 : 0, s.is_valid ? 1 : 0,
        s.service_support ?? '', s.item_biz_types ?? '', syncedAt,
        JSON.stringify(s.raw_json || {})
      );
    }
    for (const name of existing) {
      if (!incoming.has(name)) db.prepare('DELETE FROM official_shops WHERE user_name = ?').run(name);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

export function listShopRows(db = getDb()) {
  initOfficialSchema(db);
  return db.prepare('SELECT * FROM official_shops ORDER BY user_name').all().map(mapShopRow);
}

export function getShopRow(db, userName) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_shops WHERE user_name = ?').get(String(userName || ''));
  return row ? mapShopRow(row) : null;
}

export function mapShopRow(row) {
  if (!row) return null;
  return {
    user_name: row.user_name,
    authorize_id: row.authorize_id == null ? null : toPublicId(row.authorize_id),
    nick: row.nick ?? '',
    shop_name: row.shop_name ?? '',
    authorize_expires: row.authorize_expires == null ? null : Number(row.authorize_expires),
    is_trial: !!row.is_trial,
    is_pro: !!row.is_pro,
    is_valid: !!row.is_valid,
    service_support: row.service_support ?? '',
    item_biz_types: row.item_biz_types ?? '',
    synced_at: row.synced_at ?? null,
    raw: parseJsonSafe(row.raw_json, {}) || {},
  };
}

/* ------------------------------------------------------------------ */
/* SKU drafts                                                           */
/* ------------------------------------------------------------------ */

export function newId() {
  return crypto.randomUUID();
}

export function mapSkuRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title ?? '',
    shop_user_name: row.shop_user_name ?? '',
    channel_cat_id: row.channel_cat_id ?? '',
    status: row.status,
    draft: parseJsonSafe(row.draft_json, {}) || {},
    payload: parseJsonSafe(row.payload_json, null),
    preflight: parseJsonSafe(row.preflight_json, null),
    remote_product_id: row.remote_product_id == null ? null : toPublicId(row.remote_product_id),
    remote_product_status: row.remote_product_status == null ? null : Number(row.remote_product_status),
    live_operation_id: row.live_operation_id ?? null,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function insertSkuRow(db, { id, title, shop_user_name, channel_cat_id, draft, created_at }) {
  initOfficialSchema(db);
  db.prepare(`INSERT INTO official_sku_drafts
    (id, title, shop_user_name, channel_cat_id, status, draft_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`)
    .run(id, title ?? '', shop_user_name ?? '', channel_cat_id ?? '', JSON.stringify(draft || {}), created_at, created_at);
  return getSkuRow(db, id);
}

export function getSkuRow(db, id) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_sku_drafts WHERE id = ?').get(String(id));
  return row ? mapSkuRow(row) : null;
}

function expandSkuStatuses(status) {
  const raw = String(status || '').trim();
  if (!raw || raw === 'all') return null;
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (p === 'editable') out.push(...SKU_EDITABLE_STATUSES);
    else if (p === 'live') out.push(...SKU_LIVE_STATUSES);
    else if (p === 'all') return null;
    else out.push(p);
  }
  return out.length ? [...new Set(out)] : null;
}

export function listSkuRows(db, { status, q, limit = 100, offset = 0 } = {}) {
  initOfficialSchema(db);
  const where = [];
  const params = [];
  const statuses = expandSkuStatuses(status);
  if (statuses) {
    where.push(`status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (q) {
    where.push(`(title LIKE ? ESCAPE '\\' OR shop_user_name LIKE ? ESCAPE '\\' OR COALESCE(remote_product_id,'') LIKE ? ESCAPE '\\' OR channel_cat_id LIKE ? ESCAPE '\\')`);
    const pat = likePattern(q);
    params.push(pat, pat, pat, pat);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM official_sku_drafts ${clause}`).get(...params).c;
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const off = Math.max(Number(offset) || 0, 0);
  const rows = db.prepare(
    `SELECT * FROM official_sku_drafts ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(...params, lim, off).map(mapSkuRow);
  return { rows, total, limit: lim, offset: off };
}

const SKU_COLUMNS = [
  'title', 'shop_user_name', 'channel_cat_id', 'status', 'draft_json', 'payload_json',
  'preflight_json', 'remote_product_id', 'remote_product_status', 'live_operation_id',
  'last_error', 'updated_at',
];

export function updateSkuRow(db, id, patch) {
  initOfficialSchema(db);
  const sets = [];
  const vals = [];
  for (const key of SKU_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      sets.push(`${key} = ?`);
      vals.push(patch[key]);
    }
  }
  if (!sets.length) return getSkuRow(db, id);
  vals.push(String(id));
  const res = db.prepare(`UPDATE official_sku_drafts SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return res.changes ? getSkuRow(db, id) : null;
}

/** Atomic compare-and-set of status. Returns true only for the single winner. */
export function transitionSkuRow(db, id, fromStatuses, toStatus, patch = {}) {
  initOfficialSchema(db);
  const froms = Array.isArray(fromStatuses) ? fromStatuses : [fromStatuses];
  const sets = ['status = ?'];
  const vals = [toStatus];
  for (const key of SKU_COLUMNS) {
    if (key === 'status') continue;
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      sets.push(`${key} = ?`);
      vals.push(patch[key]);
    }
  }
  const placeholders = froms.map(() => '?').join(',');
  const res = db.prepare(
    `UPDATE official_sku_drafts SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`
  ).run(...vals, String(id), ...froms);
  return res.changes === 1;
}

export function deleteSkuRow(db, id) {
  initOfficialSchema(db);
  return db.prepare('DELETE FROM official_sku_drafts WHERE id = ?').run(String(id)).changes === 1;
}

/* ------------------------------------------------------------------ */
/* Orders + fulfillments                                                */
/* ------------------------------------------------------------------ */

export function mapOrderRow(row) {
  if (!row) return null;
  return {
    order_no: row.order_no,
    authorize_id: row.authorize_id == null ? null : toPublicId(row.authorize_id),
    order_status: row.order_status == null ? null : Number(row.order_status),
    refund_status: row.refund_status == null ? 0 : Number(row.refund_status),
    pay_amount_cents: row.pay_amount_cents == null ? 0 : Number(row.pay_amount_cents),
    order_time: row.order_time == null ? null : Number(row.order_time),
    title: row.title ?? '',
    sku_text: row.sku_text ?? '',
    sku_id: row.sku_id == null ? null : toPublicId(row.sku_id),
    product_id: row.product_id == null ? null : toPublicId(row.product_id),
    item_id: row.item_id == null ? null : toPublicId(row.item_id),
    quantity: row.quantity == null ? 1 : Number(row.quantity),
    buyer_nick: row.buyer_nick ?? null,
    synced_at: row.synced_at ?? null,
  };
}

/** Upsert cached order snapshot (minimal, non-PII fields only). Returns {created}. */
export function upsertOrderRow(db, order) {
  initOfficialSchema(db);
  const existed = !!db.prepare('SELECT 1 AS x FROM official_orders WHERE order_no = ?').get(order.order_no);
  db.prepare(`INSERT INTO official_orders
    (order_no, authorize_id, order_status, refund_status, pay_amount_cents, order_time,
     title, sku_text, sku_id, product_id, item_id, quantity, buyer_nick, synced_at, raw_summary_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(order_no) DO UPDATE SET
      authorize_id = COALESCE(excluded.authorize_id, official_orders.authorize_id),
      order_status = excluded.order_status, refund_status = excluded.refund_status,
      pay_amount_cents = excluded.pay_amount_cents, order_time = COALESCE(excluded.order_time, official_orders.order_time),
      title = excluded.title, sku_text = excluded.sku_text, sku_id = excluded.sku_id,
      product_id = excluded.product_id, item_id = COALESCE(excluded.item_id, official_orders.item_id),
      quantity = excluded.quantity,
      buyer_nick = excluded.buyer_nick, synced_at = excluded.synced_at,
      raw_summary_json = excluded.raw_summary_json`)
    .run(
      order.order_no, order.authorize_id == null ? null : String(order.authorize_id),
      order.order_status ?? null, order.refund_status ?? 0, order.pay_amount_cents ?? 0,
      order.order_time ?? null, order.title ?? '', order.sku_text ?? '',
      order.sku_id == null ? null : String(order.sku_id),
      order.product_id == null ? null : String(order.product_id),
      order.item_id == null ? null : String(order.item_id),
      order.quantity ?? 1, order.buyer_nick == null ? null : String(order.buyer_nick),
      order.synced_at, JSON.stringify(order.raw_summary || {})
    );
  return { created: !existed };
}

const ORDER_COLUMNS = [
  'order_status', 'refund_status', 'pay_amount_cents', 'order_time', 'title', 'sku_text',
  'sku_id', 'product_id', 'item_id', 'quantity', 'buyer_nick', 'synced_at', 'raw_summary_json',
];

export function updateOrderRow(db, orderNo, patch) {
  initOfficialSchema(db);
  const sets = [];
  const vals = [];
  for (const key of ORDER_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      sets.push(`${key} = ?`);
      vals.push(patch[key]);
    }
  }
  if (!sets.length) return;
  vals.push(String(orderNo));
  db.prepare(`UPDATE official_orders SET ${sets.join(', ')} WHERE order_no = ?`).run(...vals);
}

export function getOrderRow(db, orderNo) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_orders WHERE order_no = ?').get(String(orderNo));
  return mapOrderRow(row);
}

export function mapFulfillmentRow(row) {
  if (!row) return null;
  return {
    order_no: row.order_no,
    state: row.state,
    send_way: row.send_way == null ? null : Number(row.send_way),
    attempts: Number(row.attempts || 0),
    last_operation_id: row.last_operation_id ?? null,
    last_error: row.last_error ?? null,
    last_accepted_at: row.last_accepted_at ?? null,
    last_reconciled_at: row.last_reconciled_at ?? null,
    remote_order_status: row.remote_order_status == null ? null : Number(row.remote_order_status),
    updated_at: row.updated_at,
    note: row.note ?? null,
  };
}

export function getFulfillmentRow(db, orderNo) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_fulfillments WHERE order_no = ?').get(String(orderNo));
  return mapFulfillmentRow(row);
}

/** Insert a fulfillment row only when absent; never overwrites an existing state. */
export function ensureFulfillmentRow(db, orderNo, initialState, nowIso) {
  initOfficialSchema(db);
  db.prepare(`INSERT OR IGNORE INTO official_fulfillments
    (order_no, state, attempts, updated_at) VALUES (?, ?, 0, ?)`)
    .run(String(orderNo), initialState, nowIso);
  return getFulfillmentRow(db, orderNo);
}

const FULFILLMENT_COLUMNS = [
  'state', 'send_way', 'attempts', 'last_operation_id', 'last_error', 'last_accepted_at',
  'last_reconciled_at', 'remote_order_status', 'updated_at', 'note',
];

export function updateFulfillmentRow(db, orderNo, patch) {
  initOfficialSchema(db);
  const sets = [];
  const vals = [];
  for (const key of FULFILLMENT_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      sets.push(`${key} = ?`);
      vals.push(patch[key]);
    }
  }
  if (!sets.length) return getFulfillmentRow(db, orderNo);
  vals.push(String(orderNo));
  db.prepare(`UPDATE official_fulfillments SET ${sets.join(', ')} WHERE order_no = ?`).run(...vals);
  return getFulfillmentRow(db, orderNo);
}

/** Atomic state transition guarded by current states. Returns true only for the winner. */
export function transitionFulfillmentRow(db, orderNo, fromStates, toState, patch = {}) {
  initOfficialSchema(db);
  const froms = Array.isArray(fromStates) ? fromStates : [fromStates];
  const sets = ['state = ?'];
  const vals = [toState];
  for (const key of FULFILLMENT_COLUMNS) {
    if (key === 'state') continue;
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      sets.push(`${key} = ?`);
      vals.push(patch[key]);
    }
  }
  const placeholders = froms.map(() => '?').join(',');
  const res = db.prepare(
    `UPDATE official_fulfillments SET ${sets.join(', ')} WHERE order_no = ? AND state IN (${placeholders})`
  ).run(...vals, String(orderNo), ...froms);
  return res.changes === 1;
}

/** Orders joined with their local fulfillment state, filtered + paginated. */
export function listOrderRows(db, { status, q, limit = 100, offset = 0 } = {}) {
  initOfficialSchema(db);
  const where = [];
  const params = [];
  const stateFilter = expandFulfillmentStatuses(status);
  if (stateFilter) {
    where.push(`COALESCE(f.state, 'ready') IN (${stateFilter.map(() => '?').join(',')})`);
    params.push(...stateFilter);
  }
  if (q) {
    const pat = likePattern(q);
    where.push(`(o.order_no LIKE ? ESCAPE '\\' OR o.title LIKE ? ESCAPE '\\' OR o.sku_text LIKE ? ESCAPE '\\' OR COALESCE(o.buyer_nick,'') LIKE ? ESCAPE '\\')`);
    params.push(pat, pat, pat, pat);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(
    `SELECT COUNT(*) AS c FROM official_orders o LEFT JOIN official_fulfillments f ON f.order_no = o.order_no ${clause}`
  ).get(...params).c;
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const off = Math.max(Number(offset) || 0, 0);
  const rows = db.prepare(
    `SELECT o.order_no AS o_order_no, o.authorize_id AS o_authorize_id, o.order_status AS o_order_status,
            o.refund_status AS o_refund_status, o.pay_amount_cents AS o_pay_amount_cents,
            o.order_time AS o_order_time, o.title AS o_title, o.sku_text AS o_sku_text,
            o.sku_id AS o_sku_id, o.product_id AS o_product_id, o.item_id AS o_item_id, o.quantity AS o_quantity,
            o.buyer_nick AS o_buyer_nick, o.synced_at AS o_synced_at,
            f.state AS f_state, f.send_way AS f_send_way, f.attempts AS f_attempts,
            f.last_operation_id AS f_last_operation_id, f.last_error AS f_last_error,
            f.last_accepted_at AS f_last_accepted_at, f.last_reconciled_at AS f_last_reconciled_at,
            f.remote_order_status AS f_remote_order_status, f.updated_at AS f_updated_at,
            f.note AS f_note
     FROM official_orders o LEFT JOIN official_fulfillments f ON f.order_no = o.order_no
     ${clause} ORDER BY o.order_time DESC, o.order_no DESC LIMIT ? OFFSET ?`
  ).all(...params, lim, off).map((r) => ({
    order: {
      order_no: r.o_order_no, authorize_id: r.o_authorize_id, order_status: r.o_order_status,
      refund_status: r.o_refund_status, pay_amount_cents: r.o_pay_amount_cents,
      order_time: r.o_order_time, title: r.o_title, sku_text: r.o_sku_text, sku_id: r.o_sku_id,
      product_id: r.o_product_id, item_id: r.o_item_id, quantity: r.o_quantity, buyer_nick: r.o_buyer_nick,
      synced_at: r.o_synced_at,
    },
    fulfillment: r.f_state == null ? null : {
      order_no: r.o_order_no, state: r.f_state, send_way: r.f_send_way, attempts: r.f_attempts,
      last_operation_id: r.f_last_operation_id, last_error: r.f_last_error,
      last_accepted_at: r.f_last_accepted_at, last_reconciled_at: r.f_last_reconciled_at,
      remote_order_status: r.f_remote_order_status, updated_at: r.f_updated_at, note: r.f_note,
    },
  }));
  return { rows, total, limit: lim, offset: off };
}

export function expandFulfillmentStatuses(status) {
  const raw = String(status || '').trim();
  if (!raw || raw === 'all') return null;
  const out = [];
  for (const p of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (p === 'waiting' || p === 'waiting_verify' || p === 'waiting_for_verify') out.push('accepted', 'unknown', 'sending');
    else if (p === 'needs_manual' || p === 'failed_blocked') out.push('failed', 'blocked');
    else if (p === 'confirmed') out.push('delivered');
    else if (p === 'pending') out.push('ready');
    else if (p === 'all') return null;
    else out.push(p);
  }
  return out.length ? [...new Set(out)] : null;
}

export function getOrderStateCounts(db) {
  initOfficialSchema(db);
  const total = db.prepare('SELECT COUNT(*) AS c FROM official_orders').get().c;
  const rows = db.prepare(
    `SELECT COALESCE(f.state, 'ready') AS state, COUNT(*) AS c
     FROM official_orders o LEFT JOIN official_fulfillments f ON f.order_no = o.order_no
     GROUP BY COALESCE(f.state, 'ready')`
  ).all();
  const by = Object.fromEntries(rows.map((r) => [r.state, r.c]));
  return {
    orders_total: total,
    orders_ready: by.ready || 0,
    orders_waiting_verify: (by.accepted || 0) + (by.unknown || 0) + (by.sending || 0),
    orders_delivered: by.delivered || 0,
    orders_needs_manual: (by.failed || 0) + (by.blocked || 0),
    orders_failed: by.failed || 0,
    orders_blocked: by.blocked || 0,
    orders_accepted: by.accepted || 0,
    orders_unknown: by.unknown || 0,
    orders_sending: by.sending || 0,
    unknown_fulfillments: by.unknown || 0,
  };
}

export function getSkuStateCounts(db) {
  initOfficialSchema(db);
  const rows = db.prepare('SELECT status, COUNT(*) AS c FROM official_sku_drafts GROUP BY status').all();
  const by = Object.fromEntries(rows.map((r) => [r.status, r.c]));
  const total = rows.reduce((a, r) => a + r.c, 0);
  return {
    sku_total: total,
    sku_draft: by.draft || 0,
    sku_preflight_passed: by.preflight_passed || 0,
    sku_preflight_failed: by.preflight_failed || 0,
    sku_in_progress: (by.create_submitting || 0) + (by.created || 0) + (by.create_unknown || 0)
      + (by.publish_submitting || 0) + (by.publishing || 0),
    sku_published: by.published || 0,
    sku_mismatch: by.mismatch || 0,
    sku_needs_attention: by.needs_attention || 0,
    sku_failed: by.failed || 0,
  };
}

/* ------------------------------------------------------------------ */
/* Cards cache (masked only)                                            */
/* ------------------------------------------------------------------ */

export function saveCardsCache(db, orderNo, summary, syncedAt) {
  initOfficialSchema(db);
  db.prepare(`INSERT INTO official_order_cards_cache (order_no, cards_json, synced_at)
    VALUES (?, ?, ?) ON CONFLICT(order_no) DO UPDATE SET cards_json = excluded.cards_json, synced_at = excluded.synced_at`)
    .run(String(orderNo), JSON.stringify(summary || { count: 0, items: [] }), syncedAt);
}

export function getCardsCache(db, orderNo) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_order_cards_cache WHERE order_no = ?').get(String(orderNo));
  if (!row) return null;
  const parsed = parseJsonSafe(row.cards_json, { count: 0, items: [] }) || { count: 0, items: [] };
  return {
    count: Number(parsed.count || (Array.isArray(parsed.items) ? parsed.items.length : 0)),
    items: Array.isArray(parsed.items) ? parsed.items : [],
    synced_at: row.synced_at,
  };
}

export function countCardsCache(db) {
  initOfficialSchema(db);
  return db.prepare('SELECT COUNT(*) AS c FROM official_order_cards_cache').get().c;
}

/* ------------------------------------------------------------------ */
/* Audit                                                                */
/* ------------------------------------------------------------------ */

export function mapAuditRow(row) {
  if (!row) return null;
  const details = parseJsonSafe(row.details_json, {}) || {};
  return {
    id: row.id,
    operation_id: row.operation_id,
    action: row.action,
    mode: row.mode,
    status: row.status,
    entity_type: row.entity_type ?? null,
    entity_id: row.entity_id ?? null,
    summary: row.summary ?? '',
    details,
    duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
    created_at: row.created_at,
  };
}

/** Insert an audit row that is immediately complete (non-live ops). */
export function insertAuditRow(db, row) {
  initOfficialSchema(db);
  db.prepare(`INSERT INTO official_audit
    (operation_id, action, mode, status, entity_type, entity_id, summary, details_json, duration_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      row.operation_id, row.action, row.mode, row.status,
      row.entity_type ?? null, row.entity_id ?? null, row.summary ?? '',
      JSON.stringify(row.details || {}), row.duration_ms == null ? null : Math.round(row.duration_ms),
      row.created_at
    );
  return getAuditRowByOperationId(db, row.operation_id);
}

/**
 * Insert a live-operation audit row BEFORE the network call. Its provisional
 * status is 'unknown' so a crash mid-request can never read as success.
 */
export function insertAuditStartRow(db, row) {
  return insertAuditRow(db, { ...row, status: row.status || 'unknown', duration_ms: null });
}

export function finishAuditRow(db, operationId, { status, summary, details, duration_ms }) {
  initOfficialSchema(db);
  db.prepare(`UPDATE official_audit SET status = ?, summary = COALESCE(?, summary),
    details_json = ?, duration_ms = ? WHERE operation_id = ?`)
    .run(status, summary ?? null, JSON.stringify(details || {}), duration_ms == null ? null : Math.round(duration_ms), operationId);
  return getAuditRowByOperationId(db, operationId);
}

export function getAuditRowByOperationId(db, operationId) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT * FROM official_audit WHERE operation_id = ?').get(String(operationId));
  return row ? mapAuditRow(row) : null;
}

export function queryAudit(db, { action, status, mode, q, from, to, limit = 50, offset = 0 } = {}) {
  initOfficialSchema(db);
  const where = [];
  const params = [];
  if (action) { where.push('action = ?'); params.push(String(action)); }
  if (status) { where.push('status = ?'); params.push(String(status)); }
  if (mode) { where.push('mode = ?'); params.push(String(mode)); }
  if (q) {
    const pat = likePattern(q);
    where.push(`(action LIKE ? ESCAPE '\\' OR COALESCE(entity_id,'') LIKE ? ESCAPE '\\' OR COALESCE(summary,'') LIKE ? ESCAPE '\\' OR COALESCE(details_json,'') LIKE ? ESCAPE '\\' OR operation_id LIKE ? ESCAPE '\\')`);
    params.push(pat, pat, pat, pat, pat);
  }
  if (from) { where.push('created_at >= ?'); params.push(String(from)); }
  if (to) { where.push('created_at <= ?'); params.push(String(to)); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM official_audit ${clause}`).get(...params).c;
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 1000);
  const off = Math.max(Number(offset) || 0, 0);
  const rows = db.prepare(
    `SELECT * FROM official_audit ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(...params, lim, off).map(mapAuditRow);
  return { items: rows, total, limit: lim, offset: off, has_more: off + rows.length < total };
}

export function listAuditForEntity(db, entityType, entityId, limit = 20) {
  initOfficialSchema(db);
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  return db.prepare(
    `SELECT * FROM official_audit WHERE entity_type = ? AND entity_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(String(entityType), String(entityId), lim).map(mapAuditRow);
}

export function getLastAuditAt(db) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT MAX(created_at) AS at FROM official_audit').get();
  return row?.at ?? null;
}

/**
 * Count today's live-write usage from the audit ledger.
 * - publish cap counts accepted/unknown `sku.create` operations (each accepted create consumes a publish slot).
 * - delivery cap counts accepted/unknown `order.send` operations.
 * Unknown counts too (conservative: the remote may have accepted).
 * Uses [startIso, endIso) of the server-local day for the injected clock.
 */
export function countLiveWritesBetween(db, startIso, endIso) {
  initOfficialSchema(db);
  const q = (actions) => db.prepare(
    `SELECT COUNT(*) AS c FROM official_audit WHERE action IN (${actions.map(() => '?').join(',')})
      AND mode = 'live_write' AND status IN ('ok','unknown') AND created_at >= ? AND created_at < ?`
  ).get(...actions, startIso, endIso).c;
  return {
    publish_used: q(['sku.create']),
    delivery_used: q(['order.send']),
  };
}

/* ------------------------------------------------------------------ */
/* Sync state + recovery                                                */
/* ------------------------------------------------------------------ */

export function setSyncState(db, key, value, updatedAt) {
  initOfficialSchema(db);
  db.prepare(`INSERT INTO official_sync_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(String(key), String(value), updatedAt);
}

export function getSyncState(db, key) {
  initOfficialSchema(db);
  const row = db.prepare('SELECT value FROM official_sync_state WHERE key = ?').get(String(key));
  return row?.value ?? null;
}

/**
 * On service start / server restart:
 * - create_submitting  -> create_unknown (outcome unknown; reconcile only)
 * - publish_submitting -> publishing     (outcome unknown; readback only)
 * - sending            -> unknown        (never auto-retry)
 * Never touches healthy states. Returns counts of recovered rows.
 */
export function recoverInterruptedRows(db, nowIso) {
  initOfficialSchema(db);
  const r1 = db.prepare(`UPDATE official_sku_drafts
      SET status = 'create_unknown',
          last_error = COALESCE(last_error, '服务重启：创建请求结果未知，请执行对账'),
          updated_at = ?
      WHERE status = 'create_submitting'`).run(nowIso);
  const r2 = db.prepare(`UPDATE official_sku_drafts
      SET status = 'publishing',
          last_error = COALESCE(last_error, '服务重启：上架请求结果未知，请读回核对'),
          updated_at = ?
      WHERE status = 'publish_submitting'`).run(nowIso);
  const r3 = db.prepare(`UPDATE official_fulfillments
      SET state = 'unknown',
          last_error = COALESCE(last_error, '服务重启：发货请求结果未知，请读回核对'),
          updated_at = ?
      WHERE state = 'sending'`).run(nowIso);
  return {
    sku_create: Number(r1.changes || 0),
    sku_publish: Number(r2.changes || 0),
    fulfillments: Number(r3.changes || 0),
  };
}

/* ------------------------------------------------------------------ */
/* Debug helper used by tests (guards secret/PII leakage)               */
/* ------------------------------------------------------------------ */

export function countAuditRows(db) {
  initOfficialSchema(db);
  return db.prepare('SELECT COUNT(*) AS c FROM official_audit').get().c;
}

export function countSkuRows(db) {
  initOfficialSchema(db);
  return db.prepare('SELECT COUNT(*) AS c FROM official_sku_drafts').get().c;
}
