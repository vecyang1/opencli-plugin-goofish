import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { 
  SCHEMA_CONTRACT,
  generateDdl, 
  validateCandidate, 
  validateSellerReview, 
  validateOrder,
  validateMonitoringTask,
  validatePriceHistoryRecord,
  computePriceHistoryStats,
  isAccessoryTitle,
  inferCategory,
  classifySellerCommunication,
  getPriceFloor
} from './_contract.js';

/**
 * Event emitter for push-style live queries and real-time synchronization.
 */
export const dbEmitter = new EventEmitter();
dbEmitter.setMaxListeners(100);

/**
 * Resolve the SQLite database path with configurable environment precedence:
 * 1. GOOFISH_DB environment variable
 * 2. GOOFISH_DATA_DIR environment variable
 * 3. User SSOT (~/data/goofish.db) if ~/data directory exists
 * 4. Local workspace data directory (<cwd>/data/goofish.db)
 */
export function resolveDbPath() {
  if (process.env.GOOFISH_DB) return path.resolve(process.env.GOOFISH_DB);
  if (process.env.GOOFISH_DATA_DIR) {
    return path.join(path.resolve(process.env.GOOFISH_DATA_DIR), 'goofish.db');
  }
  const homeDataDir = path.join(os.homedir(), 'data');
  const homeDbPath = path.join(homeDataDir, 'goofish.db');
  if (fs.existsSync(homeDbPath) || fs.existsSync(homeDataDir)) {
    return homeDbPath;
  }
  const dir = path.resolve(process.cwd(), 'data');
  return path.join(dir, 'goofish.db');
}

const _dbCache = new Map();

export function getDb() {
  const dbFile = resolveDbPath();
  const cached = _dbCache.get(dbFile);
  if (cached) return cached;

  const dir = path.dirname(dbFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbFile);
  initSchema(db);
  _dbCache.set(dbFile, db);
  return db;
}

/**
 * Initialize SQLite schema from Contract DDL.
 * Configures WAL mode and busy timeout for non-blocking concurrency.
 */
export function initSchema(db) {
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA synchronous = NORMAL;');
  } catch (e) {}

  // Migrate existing seller_reviews table if seller_user_id column is missing
  try {
    const cols = db.prepare("PRAGMA table_info('seller_reviews');").all();
    if (cols.length > 0 && !cols.some(c => c.name === 'seller_user_id')) {
      db.exec("ALTER TABLE seller_reviews ADD COLUMN seller_user_id TEXT DEFAULT '';");
    }
  } catch (e) {}

  // Migrate existing candidates table if images, defect_notes, specs, min_price, max_price, skus_json columns are missing
  try {
    const cCols = db.prepare("PRAGMA table_info('candidates');").all();
    if (cCols.length > 0) {
      if (!cCols.some(c => c.name === 'images')) {
        db.exec("ALTER TABLE candidates ADD COLUMN images TEXT DEFAULT '';");
      }
      if (!cCols.some(c => c.name === 'defect_notes')) {
        db.exec("ALTER TABLE candidates ADD COLUMN defect_notes TEXT DEFAULT '';");
      }
      if (!cCols.some(c => c.name === 'specs')) {
        db.exec("ALTER TABLE candidates ADD COLUMN specs TEXT DEFAULT '';");
      }
      if (!cCols.some(c => c.name === 'min_price')) {
        db.exec("ALTER TABLE candidates ADD COLUMN min_price REAL DEFAULT 0;");
      }
      if (!cCols.some(c => c.name === 'max_price')) {
        db.exec("ALTER TABLE candidates ADD COLUMN max_price REAL DEFAULT 0;");
      }
      if (!cCols.some(c => c.name === 'skus_json')) {
        db.exec("ALTER TABLE candidates ADD COLUMN skus_json TEXT DEFAULT '';");
      }
      if (!cCols.some(c => c.name === 'pricing_json')) {
        db.exec("ALTER TABLE candidates ADD COLUMN pricing_json TEXT DEFAULT '';");
      }
      if (!cCols.some(c => c.name === 'price_basis')) {
        db.exec("ALTER TABLE candidates ADD COLUMN price_basis TEXT DEFAULT 'legacy';");
      }
      if (!cCols.some(c => c.name === 'price_source')) {
        db.exec("ALTER TABLE candidates ADD COLUMN price_source TEXT DEFAULT '';");
      }
    }
  } catch (e) {}

  try {
    const hCols = db.prepare("PRAGMA table_info('price_history');").all();
    if (hCols.length > 0 && !hCols.some(c => c.name === 'pricing_json')) {
      db.exec("ALTER TABLE price_history ADD COLUMN pricing_json TEXT DEFAULT '';");
    }
    if (hCols.length > 0 && !hCols.some(c => c.name === 'price_basis')) {
      db.exec("ALTER TABLE price_history ADD COLUMN price_basis TEXT DEFAULT 'legacy';");
    }
    if (hCols.length > 0 && !hCols.some(c => c.name === 'price_source')) {
      db.exec("ALTER TABLE price_history ADD COLUMN price_source TEXT DEFAULT '';");
    }
  } catch (e) {}


  // Drop views before recreating so view definitions always stay synchronized with SCHEMA_CONTRACT
  for (const viewName of Object.keys(SCHEMA_CONTRACT.views)) {
    try {
      db.exec(`DROP VIEW IF EXISTS ${viewName};`);
    } catch (e) {}
  }

  const ddlStatements = generateDdl();
  for (const ddl of ddlStatements) {
    db.exec(ddl);
  }
}

/**
 * Subscribe to a live query.
 * Unidirectional Data Flow & Push-Style Realtime Sync:
 * - Immediately executes queryFn and pushes the current snapshot.
 * - Whenever mutations occur on specified tables, re-evaluates queryFn and pushes the fresh result.
 * 
 * @param {Object} options
 * @param {string[]} [options.tables] - Tables to listen to (e.g. ['candidates', 'seller_reviews'])
 * @param {Function} options.queryFn - Function querying SQLite SSOT
 * @param {Function} options.onChange - Callback (freshData, eventPayload)
 * @returns {{ unsubscribe: Function, getCurrent: Function }}
 */
export function subscribeLiveQuery({ tables = [], queryFn, onChange }) {
  if (typeof queryFn !== 'function') throw new TypeError('queryFn must be a function');
  if (typeof onChange !== 'function') throw new TypeError('onChange must be a function');

  let current = queryFn();
  try {
    onChange(current, { initial: true });
  } catch (err) {
    console.error('Error in initial live query invocation:', err);
  }

  const listener = (event) => {
    try {
      current = queryFn();
      onChange(current, event);
    } catch (err) {
      console.error('Error in live query update:', err);
    }
  };

  const registeredEvents = [];
  if (tables.length === 0) {
    dbEmitter.on('change', listener);
    registeredEvents.push(['change', listener]);
  } else {
    for (const t of tables) {
      const evt = `table:${t}`;
      dbEmitter.on(evt, listener);
      registeredEvents.push([evt, listener]);
    }
  }

  return {
    getCurrent: () => current,
    unsubscribe: () => {
      for (const [evt, fn] of registeredEvents) {
        dbEmitter.off(evt, fn);
      }
    },
  };
}

/**
 * Upsert orders into SQLite and sync FTS.
 */
export function saveOrders(orders) {
  const db = getDb();
  const now = new Date().toISOString();
  const insertOrder = db.prepare(`
    INSERT INTO orders (order_id, seller, seller_user_id, status, title, price, spec_tag, item_id, order_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET
      seller = excluded.seller,
      seller_user_id = excluded.seller_user_id,
      status = excluded.status,
      title = excluded.title,
      price = excluded.price,
      spec_tag = excluded.spec_tag,
      item_id = excluded.item_id,
      order_url = excluded.order_url,
      updated_at = excluded.updated_at;
  `);

  const deleteFts = db.prepare(`DELETE FROM orders_fts WHERE order_id = ?;`);
  const insertFts = db.prepare(`INSERT INTO orders_fts (order_id, title, seller, spec_tag, status) VALUES (?, ?, ?, ?, ?);`);

  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (const raw of orders) {
      if (!raw.order_id || raw.order_id === '-') continue;
      let o;
      try {
        o = validateOrder(raw);
      } catch (e) {
        continue;
      }

      insertOrder.run(
        o.order_id,
        o.seller || '',
        o.seller_user_id || '',
        o.status || '',
        o.title || '',
        o.price || '',
        o.spec_tag || '',
        o.item_id || '',
        o.order_url || '',
        now
      );
      deleteFts.run(o.order_id);
      insertFts.run(o.order_id, o.title || '', o.seller || '', o.spec_tag || '', o.status || '');
      count++;
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  if (count > 0) {
    dbEmitter.emit('table:orders', { count, action: 'upsert' });
    dbEmitter.emit('change', { table: 'orders', count, action: 'upsert' });
  }

  return count;
}

export function queryOrders({ query = '', status = '', limit = 50 } = {}) {
  const db = getDb();
  let sql = 'SELECT * FROM orders WHERE 1=1';
  const params = [];

  if (status && status !== '全部') {
    sql += ' AND status LIKE ?';
    params.push(`%${status}%`);
  }

  if (query) {
    sql += ' AND (title LIKE ? OR seller LIKE ? OR order_id LIKE ? OR spec_tag LIKE ?)';
    const q = `%${query}%`;
    params.push(q, q, q, q);
  }

  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(limit);

  return db.prepare(sql).all(...params);
}

/**
 * Upsert favorites into SQLite.
 */
export function saveFavorites(items) {
  const db = getDb();
  const now = new Date().toISOString();
  const insertFav = db.prepare(`
    INSERT INTO favorites (item_id, title, price, discount, status, item_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET
      title = excluded.title,
      price = excluded.price,
      discount = excluded.discount,
      status = excluded.status,
      item_url = excluded.item_url,
      updated_at = excluded.updated_at;
  `);

  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (const it of items) {
      if (!it.item_id || it.item_id === '-') continue;
      insertFav.run(
        String(it.item_id).trim(),
        it.title || '',
        it.price || '',
        it.discount || '',
        it.status || '',
        it.item_url || '',
        now
      );
      count++;
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  if (count > 0) {
    dbEmitter.emit('table:favorites', { count, action: 'upsert' });
    dbEmitter.emit('change', { table: 'favorites', count, action: 'upsert' });
  }

  return count;
}

export function queryFavorites({ query = '', limit = 50 } = {}) {
  const db = getDb();
  let sql = 'SELECT * FROM favorites WHERE 1=1';
  const params = [];

  if (query) {
    sql += ' AND (title LIKE ? OR item_id LIKE ?)';
    const q = `%${query}%`;
    params.push(q, q);
  }

  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(limit);

  return db.prepare(sql).all(...params);
}

/**
 * Upsert sessions (inbox contacts) into SQLite.
 */
export function saveSessions(sessions) {
  const db = getDb();
  const now = new Date().toISOString();
  const insertSess = db.prepare(`
    INSERT INTO sessions (contact_name, trade_status, last_message, time, unread, has_item, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contact_name) DO UPDATE SET
      trade_status = excluded.trade_status,
      last_message = excluded.last_message,
      time = excluded.time,
      unread = excluded.unread,
      has_item = excluded.has_item,
      updated_at = excluded.updated_at;
  `);

  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (const s of sessions) {
      if (!s.contact_name || s.contact_name === '未知联系人') continue;
      insertSess.run(
        s.contact_name,
        s.trade_status || '-',
        s.last_message || '-',
        s.time || '-',
        s.unread || '-',
        s.has_item || '-',
        now
      );
      count++;
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  if (count > 0) {
    dbEmitter.emit('table:sessions', { count, action: 'upsert' });
    dbEmitter.emit('change', { table: 'sessions', count, action: 'upsert' });
  }

  return count;
}

export function querySessions({ query = '', limit = 50 } = {}) {
  const db = getDb();
  let sql = 'SELECT * FROM sessions WHERE 1=1';
  const params = [];

  if (query) {
    sql += ' AND (contact_name LIKE ? OR last_message LIKE ? OR trade_status LIKE ?)';
    const q = `%${query}%`;
    params.push(q, q, q);
  }

  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(limit);

  return db.prepare(sql).all(...params);
}

/**
 * Upsert messages into SQLite and sync messages_fts.
 */
export function saveMessages(contactName, messages) {
  const db = getDb();
  const now = new Date().toISOString();
  const insertMsg = db.prepare(`
    INSERT INTO messages (contact_name, sender, is_self, content, read_status, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(contact_name, sender, content) DO UPDATE SET
      read_status = excluded.read_status;
  `);

  const deleteFts = db.prepare(`DELETE FROM messages_fts WHERE contact_name = ? AND sender = ? AND content = ?;`);
  const insertFts = db.prepare(`INSERT INTO messages_fts (contact_name, sender, content) VALUES (?, ?, ?);`);

  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (const m of messages) {
      if (!m.content) continue;
      try {
        insertMsg.run(
          contactName,
          m.sender || '',
          m.is_self || '否',
          m.content || '',
          m.read_status || '-',
          now
        );
        deleteFts.run(contactName, m.sender || '', m.content || '');
        insertFts.run(contactName, m.sender || '', m.content || '');
        count++;
      } catch (e) {}
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  if (count > 0) {
    dbEmitter.emit('table:messages', { contact: contactName, count, action: 'upsert' });
    dbEmitter.emit('change', { table: 'messages', contact: contactName, count, action: 'upsert' });
  }

  return count;
}

export function queryMessages(contactOrOpts, maybeOpts = {}) {
  const db = getDb();
  let contactName = '';
  let limit = 100;
  let query = '';

  if (typeof contactOrOpts === 'string') {
    contactName = contactOrOpts;
    if (typeof maybeOpts === 'number') {
      limit = maybeOpts;
    } else if (maybeOpts && typeof maybeOpts === 'object') {
      limit = maybeOpts.limit || 100;
      query = maybeOpts.query || '';
    }
  } else if (contactOrOpts && typeof contactOrOpts === 'object') {
    contactName = contactOrOpts.contactName || contactOrOpts.contact_name || '';
    limit = contactOrOpts.limit || 100;
    query = contactOrOpts.query || '';
  }

  let sql = 'SELECT * FROM messages WHERE 1=1';
  const params = [];

  if (contactName) {
    sql += ' AND contact_name = ?';
    params.push(contactName);
  }

  if (query) {
    sql += ' AND (content LIKE ? OR sender LIKE ?)';
    params.push(`%${query}%`, `%${query}%`);
  }

  sql += ' ORDER BY id ASC LIMIT ?';
  params.push(limit);

  return db.prepare(sql).all(...params);
}

/**
 * Upsert candidates into SQLite SSOT.
 * Enforces contract validation, accessory exclusion, and emits reactive change events.
 */
export function saveCandidates(items, { keyword = '', category = '', filterAccessories = true } = {}) {
  const db = getDb();
  const now = new Date().toISOString();

  const insertCandidate = db.prepare(`
    INSERT INTO candidates (
      item_id, keyword, category, title, price, price_num, price_basis, price_source, original_price,
      price_drop, publish_time, location, seller, seller_user_id,
      seller_tag, condition, guarantee, item_url, image_url,
      images, defect_notes, specs, min_price, max_price, skus_json, pricing_json,
      seller_status, seller_note, status, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET
      keyword = COALESCE(NULLIF(excluded.keyword, ''), candidates.keyword),
      category = CASE WHEN excluded.category != 'other' AND excluded.category != '' THEN excluded.category ELSE candidates.category END,
      title = CASE WHEN excluded.title != '闲鱼商品' AND excluded.title != '' THEN excluded.title ELSE candidates.title END,
      price = CASE
        WHEN excluded.price_basis = 'listing' AND excluded.price_num > 0 THEN excluded.price
        WHEN COALESCE(candidates.price_basis, 'legacy') = 'listing' THEN candidates.price
        WHEN excluded.price_num > 0 THEN excluded.price
        ELSE candidates.price
      END,
      price_num = CASE
        WHEN excluded.price_basis = 'listing' AND excluded.price_num > 0 THEN excluded.price_num
        WHEN COALESCE(candidates.price_basis, 'legacy') = 'listing' THEN candidates.price_num
        WHEN excluded.price_num > 0 THEN excluded.price_num
        ELSE candidates.price_num
      END,
      price_basis = CASE
        WHEN excluded.price_basis = 'listing' AND excluded.price_num > 0 THEN 'listing'
        WHEN COALESCE(candidates.price_basis, 'legacy') = 'listing' THEN candidates.price_basis
        WHEN excluded.price_num > 0 THEN excluded.price_basis
        ELSE candidates.price_basis
      END,
      price_source = CASE
        WHEN excluded.price_basis = 'listing' AND excluded.price_num > 0 THEN excluded.price_source
        WHEN COALESCE(candidates.price_basis, 'legacy') = 'listing' THEN candidates.price_source
        WHEN excluded.price_num > 0 THEN excluded.price_source
        ELSE candidates.price_source
      END,
      original_price = COALESCE(NULLIF(excluded.original_price, '-'), candidates.original_price),
      price_drop = COALESCE(NULLIF(excluded.price_drop, '-'), candidates.price_drop),
      publish_time = COALESCE(NULLIF(excluded.publish_time, '-'), candidates.publish_time),
      location = COALESCE(NULLIF(excluded.location, '-'), candidates.location),
      seller = CASE WHEN excluded.seller != '闲鱼卖家' AND excluded.seller != '-' AND excluded.seller != '' THEN excluded.seller ELSE candidates.seller END,
      seller_user_id = COALESCE(NULLIF(excluded.seller_user_id, '-'), candidates.seller_user_id),
      seller_tag = COALESCE(NULLIF(excluded.seller_tag, '-'), candidates.seller_tag),
      condition = COALESCE(NULLIF(excluded.condition, '-'), candidates.condition),
      guarantee = COALESCE(NULLIF(excluded.guarantee, '普通'), candidates.guarantee),
      item_url = excluded.item_url,
      image_url = COALESCE(NULLIF(excluded.image_url, ''), candidates.image_url),
      images = COALESCE(NULLIF(excluded.images, ''), candidates.images),
      defect_notes = COALESCE(NULLIF(excluded.defect_notes, ''), candidates.defect_notes),
      specs = COALESCE(NULLIF(excluded.specs, ''), candidates.specs),
      min_price = CASE WHEN excluded.min_price > 0 THEN excluded.min_price ELSE candidates.min_price END,
      max_price = CASE WHEN excluded.max_price > 0 THEN excluded.max_price ELSE candidates.max_price END,
      skus_json = COALESCE(NULLIF(excluded.skus_json, ''), candidates.skus_json),
      pricing_json = CASE
        WHEN excluded.price_basis = 'listing' AND excluded.price_num > 0 THEN excluded.pricing_json
        WHEN COALESCE(candidates.price_basis, 'legacy') = 'listing' THEN candidates.pricing_json
        WHEN excluded.price_num > 0 THEN excluded.pricing_json
        ELSE candidates.pricing_json
      END,
      status = excluded.status,
      updated_at = excluded.updated_at;
  `);

  const deleteFts = db.prepare(`DELETE FROM candidates_fts WHERE item_id = ?;`);
  const insertFts = db.prepare(`INSERT INTO candidates_fts (item_id, title, seller, keyword, category) VALUES (?, ?, ?, ?, ?);`);

  let count = 0;
  db.exec('BEGIN TRANSACTION;');
  try {
    for (const raw of items) {
      if (!raw.item_id || raw.item_id === '-') continue;

      const effectiveCat = category || raw.category || inferCategory({ keyword: keyword || raw.keyword, title: raw.title });

      // Filter out accessories before writing to SSOT
      if (filterAccessories && isAccessoryTitle(raw.title, effectiveCat)) {
        continue;
      }

      let valid;
      try {
        valid = validateCandidate({
          ...raw,
          keyword: keyword || raw.keyword,
          category: (effectiveCat && effectiveCat !== 'other') ? effectiveCat : (category || raw.category || ''),
        });
      } catch (e) {
        continue;
      }

      // Sanity check: reject invalid zero/negative price items or items under category price floor
      if (filterAccessories) {
        if (valid.price_num <= 0) {
          continue;
        }
        const floor = getPriceFloor(valid.category || category);
        if (floor > 0 && valid.price_num < floor) {
          continue;
        }
      }

      insertCandidate.run(
        valid.item_id,
        valid.keyword,
        valid.category,
        valid.title,
        valid.price,
        valid.price_num,
        valid.price_basis,
        valid.price_source,
        valid.original_price,
        valid.price_drop,
        valid.publish_time,
        valid.location,
        valid.seller,
        valid.seller_user_id,
        valid.seller_tag,
        valid.condition,
        valid.guarantee,
        valid.item_url,
        valid.image_url,
        valid.images,
        valid.defect_notes,
        valid.specs,
        valid.min_price,
        valid.max_price,
        valid.skus_json,
        valid.pricing_json,
        valid.seller_status,
        valid.seller_note,
        valid.status,
        now
      );

      deleteFts.run(valid.item_id);
      insertFts.run(valid.item_id, valid.title, valid.seller, valid.keyword, valid.category);
      count++;
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  if (count > 0) {
    dbEmitter.emit('table:candidates', { count, action: 'upsert' });
    dbEmitter.emit('change', { table: 'candidates', count, action: 'upsert' });
  }

  return count;
}

/**
 * Query candidates from authoritative SSOT projection (candidates_view).
 * Joins seller_reviews dynamically so that seller reputation changes are instantly reflected.
 * Correctly handles 'all' / '全部' / empty category without dropping records.
 */
export function queryCandidates({
  category = '',
  keyword = '',
  minPrice = null,
  maxPrice = null,
  excludeGhosted = false,
  excludeAccessories = true,
  sort = 'price_asc',
  limit = 50,
} = {}) {
  const db = getDb();
  let sql = 'SELECT * FROM candidates_view WHERE 1=1';
  const params = [];

  const catTrim = String(category || '').trim();
  const catLower = catTrim.toLowerCase();

  // If category is not 'all', '全部', or empty, apply category filter
  if (catTrim && catLower !== 'all' && catLower !== '全部') {
    let mapped = inferCategory({ category: catTrim });
    if (mapped === 'other' && catTrim) {
      mapped = catTrim;
    }
    sql += ' AND (category = ? OR category LIKE ? OR keyword LIKE ?)';
    params.push(mapped, `%${catTrim}%`, `%${catTrim}%`);
  }

  if (keyword) {
    sql += ' AND (title LIKE ? OR keyword LIKE ? OR seller LIKE ?)';
    const q = `%${keyword}%`;
    params.push(q, q, q);
  }

  if (minPrice !== null && minPrice !== undefined && minPrice !== '') {
    const numMin = typeof minPrice === 'number' ? minPrice : parseFloat(String(minPrice).replace(/[^\d.]/g, ''));
    if (!Number.isNaN(numMin)) {
      sql += ' AND price_num >= ?';
      params.push(numMin);
    }
  } else {
    sql += ' AND price_num > 0';
  }

  if (maxPrice !== null && maxPrice !== undefined && maxPrice !== '') {
    const numMax = typeof maxPrice === 'number' ? maxPrice : parseFloat(String(maxPrice).replace(/[^\d.]/g, ''));
    if (!Number.isNaN(numMax)) {
      sql += ' AND price_num <= ?';
      params.push(numMax);
    }
  }

  if (excludeGhosted) {
    sql += " AND seller_status NOT IN ('ghosted', 'unfit')";
  }

  if (sort === 'price_asc') {
    sql += ' ORDER BY price_num ASC, updated_at DESC';
  } else if (sort === 'price_desc') {
    sql += ' ORDER BY price_num DESC, updated_at DESC';
  } else {
    sql += ' ORDER BY updated_at DESC';
  }

  sql += ' LIMIT ?';
  params.push(limit * 2);

  const rows = db.prepare(sql).all(...params);

  let filtered = rows;
  if (excludeAccessories) {
    filtered = rows.filter(r => !isAccessoryTitle(r.title, r.category));
  }

  return filtered.slice(0, limit);
}

/**
 * Purge junk non-guitar accessories and invalid low-price items from candidates table.
 */
export function purgeJunkCandidates() {
  const db = getDb();
  const all = db.prepare('SELECT item_id, title, category, price_num FROM candidates').all();
  let purged = 0;
  const deleteCand = db.prepare('DELETE FROM candidates WHERE item_id = ?');
  const deleteFts = db.prepare('DELETE FROM candidates_fts WHERE item_id = ?');

  db.exec('BEGIN TRANSACTION;');
  try {
    for (const it of all) {
      const floor = getPriceFloor(it.category);
      const isJunk = isAccessoryTitle(it.title, it.category) || 
        it.price_num <= 0 ||
        (floor > 0 && it.price_num < floor);
      if (isJunk) {
        deleteCand.run(it.item_id);
        try { deleteFts.run(it.item_id); } catch (e) {}
        purged++;
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  if (purged > 0) {
    dbEmitter.emit('table:candidates', { count: purged, action: 'purge' });
    dbEmitter.emit('change', { table: 'candidates', count: purged, action: 'purge' });
  }

  return purged;
}

/**
 * Upsert seller review / reputation into SQLite SSOT.
 * Zero Redundant State: seller_reviews is the single source of truth.
 * candidates_view automatically projects status and reason without requiring manual updates to candidates table.
 */
export function saveSellerReview(reviewData) {
  const valid = validateSellerReview(reviewData);
  const db = getDb();
  const now = valid.updated_at || new Date().toISOString();

  const insert = db.prepare(`
    INSERT INTO seller_reviews (seller, seller_user_id, status, reason, last_message, interaction_count, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(seller) DO UPDATE SET
      seller_user_id = COALESCE(NULLIF(excluded.seller_user_id, ''), seller_reviews.seller_user_id),
      status = excluded.status,
      reason = excluded.reason,
      last_message = excluded.last_message,
      interaction_count = seller_reviews.interaction_count + 1,
      updated_at = excluded.updated_at;
  `);

  insert.run(valid.seller, valid.seller_user_id || '', valid.status, valid.reason, valid.last_message, now);

  dbEmitter.emit('table:seller_reviews', { action: 'upsert', seller: valid.seller, status: valid.status });
  dbEmitter.emit('change', { table: 'seller_reviews', action: 'upsert', seller: valid.seller });
}

export function getSellerReview(seller) {
  const db = getDb();
  return db.prepare('SELECT * FROM seller_reviews WHERE seller = ?').get(seller) || null;
}

export function querySellerReviews({ status = '', limit = 50 } = {}) {
  const db = getDb();
  if (status) {
    return db.prepare('SELECT * FROM seller_reviews WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, limit);
  }
  return db.prepare('SELECT * FROM seller_reviews ORDER BY updated_at DESC LIMIT ?').all(limit);
}

/**
 * Automatically inspect recent chat records and session logs to classify sellers into:
 * - 'ghosted': automated reply only, never responded, or left chat unanswered
 * - 'unfit': explicitly stated no stock ("没有", "只有se"), or trade was closed/canceled
 * - 'responsive': gave active quote or verified stock ("1980全新", "air1998", "是的全新正品")
 */
export function syncSellerReviewsFromSessionsAndMessages() {
  const db = getDb();
  const sessions = db.prepare('SELECT * FROM sessions').all();
  let count = 0;

  for (const sess of sessions) {
    const seller = sess.contact_name;
    if (!seller || seller === '-' || seller === '未知联系人') continue;

    const msgs = db.prepare('SELECT * FROM messages WHERE contact_name = ? ORDER BY id ASC').all(seller);

    // Look up seller_user_id from orders or candidates if available
    let sellerUserId = '';
    const orderMatch = db.prepare("SELECT seller_user_id FROM orders WHERE seller = ? AND seller_user_id != '' LIMIT 1").get(seller);
    if (orderMatch) {
      sellerUserId = orderMatch.seller_user_id;
    } else {
      const candMatch = db.prepare("SELECT seller_user_id FROM candidates WHERE seller = ? AND seller_user_id != '' AND seller_user_id != '-' LIMIT 1").get(seller);
      if (candMatch) sellerUserId = candMatch.seller_user_id;
    }

    const review = classifySellerCommunication({ session: sess, messages: msgs });

    if (review.status !== 'unknown') {
      saveSellerReview({
        seller: review.seller,
        seller_user_id: sellerUserId,
        status: review.status,
        reason: review.reason,
        last_message: review.last_message,
      });
      count++;
    }
  }

  return count;
}

/**
 * Global database statistics.
 */
export function getDbStats() {
  const db = getDb();
  const orderCount = db.prepare('SELECT COUNT(*) as count FROM orders').get().count;
  const favCount = db.prepare('SELECT COUNT(*) as count FROM favorites').get().count;
  const sessionCount = db.prepare('SELECT COUNT(*) as count FROM sessions').get().count;
  const msgCount = db.prepare('SELECT COUNT(*) as count FROM messages').get().count;
  const candidateCount = db.prepare('SELECT COUNT(*) as count FROM candidates').get().count;
  const reviewCount = db.prepare('SELECT COUNT(*) as count FROM seller_reviews').get().count;

  const spentRow = db.prepare(`
    SELECT SUM(CAST(REPLACE(REPLACE(price, '¥', ''), '￥', '') AS REAL)) as total 
    FROM orders 
    WHERE status LIKE '%交易成功%'
  `).get();

  return {
    orders_stored: orderCount,
    favorites_stored: favCount,
    sessions_stored: sessionCount,
    messages_stored: msgCount,
    candidates_stored: candidateCount,
    seller_reviews_stored: reviewCount,
    tasks_stored: db.prepare('SELECT COUNT(*) as count FROM monitoring_tasks').get()?.count || 0,
    price_history_stored: db.prepare('SELECT COUNT(*) as count FROM price_history').get()?.count || 0,
    total_spent: '¥' + (spentRow.total || 0).toFixed(2),
  };
}

/**
 * Saves or updates a monitoring task in SQLite SSOT.
 * Emits 'table:monitoring_tasks' on dbEmitter.
 */
export function saveMonitoringTask(taskData = {}) {
  const db = getDb();
  const task = validateMonitoringTask(taskData);

  const stmt = db.prepare(`
    INSERT INTO monitoring_tasks (
      task_id, keyword, category, target_price, price_floor, max_price,
      require_keywords, exclude_keywords, historical_low_price, historical_low_item_id,
      historical_low_url, current_low_price, total_spotted_count, below_target_count,
      status, interval_sec, notify_channels, webhook_url, last_checked_at,
      last_alert_at, notes, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?
    )
    ON CONFLICT(task_id) DO UPDATE SET
      keyword = excluded.keyword,
      category = excluded.category,
      target_price = excluded.target_price,
      price_floor = excluded.price_floor,
      max_price = excluded.max_price,
      require_keywords = excluded.require_keywords,
      exclude_keywords = excluded.exclude_keywords,
      historical_low_price = CASE 
        WHEN excluded.historical_low_price > 0 AND (monitoring_tasks.historical_low_price = 0 OR excluded.historical_low_price < monitoring_tasks.historical_low_price)
        THEN excluded.historical_low_price 
        ELSE monitoring_tasks.historical_low_price 
      END,
      historical_low_item_id = CASE
        WHEN excluded.historical_low_price > 0 AND (monitoring_tasks.historical_low_price = 0 OR excluded.historical_low_price < monitoring_tasks.historical_low_price)
        THEN excluded.historical_low_item_id
        ELSE monitoring_tasks.historical_low_item_id
      END,
      historical_low_url = CASE
        WHEN excluded.historical_low_price > 0 AND (monitoring_tasks.historical_low_price = 0 OR excluded.historical_low_price < monitoring_tasks.historical_low_price)
        THEN excluded.historical_low_url
        ELSE monitoring_tasks.historical_low_url
      END,
      current_low_price = CASE WHEN excluded.current_low_price > 0 THEN excluded.current_low_price ELSE monitoring_tasks.current_low_price END,
      total_spotted_count = MAX(monitoring_tasks.total_spotted_count, excluded.total_spotted_count),
      below_target_count = MAX(monitoring_tasks.below_target_count, excluded.below_target_count),
      status = excluded.status,
      interval_sec = excluded.interval_sec,
      notify_channels = excluded.notify_channels,
      webhook_url = excluded.webhook_url,
      last_checked_at = CASE WHEN excluded.last_checked_at != '' THEN excluded.last_checked_at ELSE monitoring_tasks.last_checked_at END,
      last_alert_at = CASE WHEN excluded.last_alert_at != '' THEN excluded.last_alert_at ELSE monitoring_tasks.last_alert_at END,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `);

  stmt.run(
    task.task_id, task.keyword, task.category, task.target_price, task.price_floor, task.max_price,
    task.require_keywords, task.exclude_keywords, task.historical_low_price, task.historical_low_item_id,
    task.historical_low_url, task.current_low_price, task.total_spotted_count, task.below_target_count,
    task.status, task.interval_sec, task.notify_channels, task.webhook_url, task.last_checked_at,
    task.last_alert_at, task.notes, task.created_at, task.updated_at
  );

  dbEmitter.emit('table:monitoring_tasks', { action: 'save', task_id: task.task_id });
  dbEmitter.emit('change', { table: 'monitoring_tasks', action: 'save', task_id: task.task_id });
  return task;
}

/**
 * Queries monitoring tasks with optional filters.
 */
export function queryMonitoringTasks({ status, keyword, category, limit = 100 } = {}) {
  const db = getDb();
  let sql = 'SELECT * FROM monitoring_tasks WHERE 1=1';
  const params = [];

  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  if (keyword) {
    sql += ' AND (keyword LIKE ? OR require_keywords LIKE ?)';
    params.push(`%${keyword}%`, `%${keyword}%`);
  }
  if (category) {
    sql += ' AND category = ?';
    params.push(category);
  }

  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(Number(limit) || 100);

  return db.prepare(sql).all(...params);
}

/**
 * Retrieves a single monitoring task by ID.
 */
export function getMonitoringTask(taskId) {
  if (!taskId) return null;
  const db = getDb();
  return db.prepare('SELECT * FROM monitoring_tasks WHERE task_id = ?').get(String(taskId)) || null;
}

/**
 * Updates specific fields of a monitoring task.
 */
export function updateMonitoringTask(taskId, updates = {}) {
  if (!taskId) return null;
  const db = getDb();
  const existing = getMonitoringTask(taskId);
  if (!existing) return null;

  const allowedFields = [
    'keyword', 'category', 'target_price', 'price_floor', 'max_price',
    'require_keywords', 'exclude_keywords', 'historical_low_price',
    'historical_low_item_id', 'historical_low_url', 'current_low_price',
    'total_spotted_count', 'below_target_count', 'status', 'interval_sec',
    'notify_channels', 'webhook_url', 'last_checked_at', 'last_alert_at', 'notes'
  ];

  const setClauses = [];
  const params = [];

  for (const field of allowedFields) {
    if (updates[field] !== undefined) {
      setClauses.push(`${field} = ?`);
      params.push(updates[field]);
    }
  }

  if (setClauses.length === 0) return existing;

  const nowIso = new Date().toISOString();
  setClauses.push('updated_at = ?');
  params.push(nowIso);
  params.push(String(taskId));

  db.prepare(`UPDATE monitoring_tasks SET ${setClauses.join(', ')} WHERE task_id = ?`).run(...params);
  dbEmitter.emit('table:monitoring_tasks', { action: 'update', task_id: taskId, updates });
  dbEmitter.emit('change', { table: 'monitoring_tasks', action: 'update', task_id: taskId });
  return getMonitoringTask(taskId);
}

/**
 * Deletes a monitoring task by ID.
 */
export function deleteMonitoringTask(taskId) {
  if (!taskId) return false;
  const db = getDb();
  const res = db.prepare('DELETE FROM monitoring_tasks WHERE task_id = ?').run(String(taskId));
  if (res.changes > 0) {
    dbEmitter.emit('table:monitoring_tasks', { action: 'delete', task_id: taskId });
    dbEmitter.emit('change', { table: 'monitoring_tasks', action: 'delete', task_id: taskId });
    return true;
  }
  return false;
}

/**
 * Records price snapshots for candidate items into price_history and updates matching tasks.
 */
export function recordPriceHistory(items = [], metadata = {}) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const db = getDb();

  const insertStmt = db.prepare(`
    INSERT INTO price_history (
      item_id, task_id, keyword, category, title, price, price_num, price_basis, price_source,
      original_price, pricing_json, seller, seller_user_id, condition, defect_notes,
      item_url, image_url, status, is_below_target, spotted_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?
    )
  `);

  const taskId = metadata.task_id || '';
  const task = taskId ? getMonitoringTask(taskId) : null;
  const targetPrice = task ? task.target_price : (Number(metadata.target_price) || 0);

  let inserted = 0;
  let currentLow = Infinity;
  let belowTargetCount = 0;
  let lowestItem = null;

  for (const raw of items) {
    try {
      const priceNum = typeof raw.price_num === 'number' && !isNaN(raw.price_num)
        ? raw.price_num
        : parseFloat(String(raw.price || '0').replace(/[^\d.]/g, '')) || 0;

      if (priceNum <= 0) continue;

      const priceBasis = String(raw.price_basis || 'legacy').trim() || 'legacy';
      const trustedForTarget = priceBasis === 'listing';
      const isBelow = trustedForTarget && targetPrice > 0 && priceNum <= targetPrice;
      if (trustedForTarget) {
        if (isBelow) belowTargetCount++;
        if (priceNum < currentLow) {
          currentLow = priceNum;
          lowestItem = raw;
        }
      }

      const rec = validatePriceHistoryRecord({
        ...raw,
        price_basis: priceBasis,
        task_id: taskId,
        keyword: metadata.keyword || raw.keyword || '',
        category: metadata.category || raw.category || '',
        is_below_target: isBelow ? 1 : 0,
        spotted_at: metadata.spotted_at || new Date().toISOString(),
      });

      insertStmt.run(
        rec.item_id, rec.task_id, rec.keyword, rec.category, rec.title, rec.price,
        rec.price_num, rec.price_basis, rec.price_source, rec.original_price,
        rec.pricing_json, rec.seller, rec.seller_user_id,
        rec.condition, rec.defect_notes, rec.item_url, rec.image_url,
        rec.status, rec.is_below_target, rec.spotted_at
      );
      inserted++;
    } catch (e) {}
  }

  // Update task metrics if task exists
  if (task && inserted > 0) {
    const histLow = task.historical_low_price > 0 && task.historical_low_price < currentLow
      ? task.historical_low_price
      : (currentLow !== Infinity ? currentLow : task.historical_low_price);

    const histLowItemId = (currentLow !== Infinity && (task.historical_low_price === 0 || currentLow <= task.historical_low_price) && lowestItem)
      ? lowestItem.item_id
      : task.historical_low_item_id;

    const histLowUrl = (currentLow !== Infinity && (task.historical_low_price === 0 || currentLow <= task.historical_low_price) && lowestItem)
      ? lowestItem.item_url
      : task.historical_low_url;

    const newStatus = (belowTargetCount > 0 && task.status !== 'paused') ? 'alerting' : task.status;
    const nowIso = new Date().toISOString();

    updateMonitoringTask(task.task_id, {
      current_low_price: currentLow !== Infinity ? currentLow : task.current_low_price,
      historical_low_price: histLow,
      historical_low_item_id: histLowItemId,
      historical_low_url: histLowUrl,
      total_spotted_count: task.total_spotted_count + inserted,
      below_target_count: task.below_target_count + belowTargetCount,
      status: newStatus,
      last_checked_at: nowIso,
      last_alert_at: belowTargetCount > 0 ? nowIso : task.last_alert_at,
    });
  }

  if (inserted > 0) {
    dbEmitter.emit('table:price_history', { action: 'record', count: inserted, task_id: taskId });
    dbEmitter.emit('change', { table: 'price_history', action: 'record', count: inserted });
  }

  return inserted;
}

/**
 * Queries price history records with optional filters.
 */
export function queryPriceHistory({ keyword, category, task_id, is_below_target, limit = 100 } = {}) {
  const db = getDb();
  let sql = 'SELECT * FROM price_history WHERE 1=1';
  const params = [];

  if (task_id) {
    sql += ' AND task_id = ?';
    params.push(task_id);
  }
  if (keyword) {
    sql += ' AND (keyword LIKE ? OR title LIKE ?)';
    params.push(`%${keyword}%`, `%${keyword}%`);
  }
  if (category) {
    sql += ' AND category = ?';
    params.push(category);
  }
  if (is_below_target !== undefined && is_below_target !== null) {
    sql += ' AND is_below_target = ?';
    params.push(is_below_target ? 1 : 0);
  }

  sql += ' ORDER BY spotted_at DESC, id DESC LIMIT ?';
  params.push(Number(limit) || 100);

  return db.prepare(sql).all(...params);
}

/**
 * Aggregates price history statistics for a keyword or category.
 */
export function getPriceHistorySummary({ keyword, category, task_id, target_price = 0 } = {}) {
  const records = queryPriceHistory({ keyword, category, task_id, limit: 1000 });
  return computePriceHistoryStats(records, target_price);
}

function toValidTimestampMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : null;
}

function deriveItemUrl(itemUrl, itemId) {
  const rawUrl = String(itemUrl || '').trim();
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  const id = String(itemId || '').trim();
  if (/^\d{6,}$/.test(id)) return `https://www.goofish.com/item?id=${id}`;
  return '';
}

/**
 * Compute alert-evidence summary and observation timeline for a monitoring task.
 * Read-only: never mutates SQLite state.
 * A single scan batch (multiple rows in the same minute) is reported as a single
 * snapshot with null span rather than fabricating ongoing duration.
 */
export function getTaskEvidence(taskOrId, { limit = 500, now = new Date() } = {}) {
  const db = getDb();
  const task = typeof taskOrId === 'string'
    ? getMonitoringTask(taskOrId)
    : (taskOrId && taskOrId.task_id ? taskOrId : null);
  if (!task) return null;

  const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 1000));
  const agg = db.prepare(`
    SELECT
      COUNT(*) AS history_count,
      MIN(spotted_at) AS first_seen_at,
      MAX(spotted_at) AS last_seen_at,
      COUNT(DISTINCT substr(spotted_at, 1, 16)) AS observation_batches,
      SUM(CASE WHEN is_below_target = 1 THEN 1 ELSE 0 END) AS low_count,
      MIN(CASE WHEN is_below_target = 1 THEN spotted_at ELSE NULL END) AS first_low_seen_at,
      MAX(CASE WHEN is_below_target = 1 THEN spotted_at ELSE NULL END) AS last_low_seen_at,
      COUNT(DISTINCT CASE WHEN is_below_target = 1 THEN substr(spotted_at, 1, 16) ELSE NULL END) AS low_batches
    FROM price_history
    WHERE task_id = ?
  `).get(String(task.task_id)) || {};

  const records = db.prepare(`
    SELECT * FROM price_history
    WHERE task_id = ?
    ORDER BY spotted_at DESC, id DESC
    LIMIT ?
  `).all(String(task.task_id), safeLimit);

  const lowestRow = db.prepare(`
    SELECT item_id, item_url, price, price_num, price_basis
    FROM price_history
    WHERE task_id = ? AND price_num > 0
    ORDER BY CASE WHEN price_basis = 'listing' THEN 0 ELSE 1 END ASC, price_num ASC, spotted_at DESC
    LIMIT 1
  `).get(String(task.task_id)) || null;

  const historyCount = Number(agg.history_count) || 0;
  const lowCount = Number(agg.low_count) || 0;
  const observationBatches = Number(agg.observation_batches) || 0;
  const lowBatches = Number(agg.low_batches) || 0;

  const firstSeenAt = agg.first_seen_at || null;
  const lastSeenAt = agg.last_seen_at || null;
  const firstLowSeenAt = agg.first_low_seen_at || null;
  const lastLowSeenAt = agg.last_low_seen_at || null;

  const firstSeenMs = toValidTimestampMs(firstSeenAt);
  const lastSeenMs = toValidTimestampMs(lastSeenAt);
  const firstLowMs = toValidTimestampMs(firstLowSeenAt);
  const lastLowMs = toValidTimestampMs(lastLowSeenAt);

  const monitoringSpanSeconds = (observationBatches > 1 && firstSeenMs !== null && lastSeenMs !== null)
    ? Math.max(0, Math.round((lastSeenMs - firstSeenMs) / 1000))
    : null;
  const lowSpanSeconds = (lowBatches > 1 && firstLowMs !== null && lastLowMs !== null)
    ? Math.max(0, Math.round((lastLowMs - firstLowMs) / 1000))
    : null;

  const nowMs = now instanceof Date ? now.getTime() : (toValidTimestampMs(now) ?? Date.now());
  const refIso = lastSeenAt || task.last_checked_at || '';
  const refMs = toValidTimestampMs(refIso);
  const dataAgeSeconds = refMs !== null ? Math.max(0, Math.round((nowMs - refMs) / 1000)) : null;

  const intervalSec = Math.max(0, Number(task.interval_sec) || 1800);
  const staleAfterSeconds = Math.max(2 * intervalSec, 26 * 3600);
  const freshness = dataAgeSeconds === null
    ? 'never'
    : (dataAgeSeconds > staleAfterSeconds ? 'stale' : 'fresh');

  const sourceItemId = String(task.historical_low_item_id || lowestRow?.item_id || '').trim();
  const sourceUrl = deriveItemUrl(task.historical_low_url || lowestRow?.item_url || '', sourceItemId);
  const historyTruncated = historyCount > records.length;

  const evidence = {
    source_url: sourceUrl,
    source_item_id: sourceItemId,
    first_seen_at: firstSeenAt,
    last_seen_at: lastSeenAt,
    first_low_seen_at: firstLowSeenAt,
    last_low_seen_at: lastLowSeenAt,
    history_count: historyCount,
    low_count: lowCount,
    observation_batches: observationBatches,
    low_batches: lowBatches,
    monitoring_span_seconds: monitoringSpanSeconds,
    low_span_seconds: lowSpanSeconds,
    is_single_snapshot: historyCount > 0 && observationBatches <= 1,
    data_age_seconds: dataAgeSeconds,
    stale_after_seconds: staleAfterSeconds,
    freshness,
    history_truncated: historyTruncated,
  };

  return {
    task,
    evidence,
    records,
    history_count: historyCount,
    returned_history: records.length,
    history_truncated: historyTruncated,
  };
}

/**
 * Retrieve configuration value from system_config.
 */
export function getConfig(key, defaultValue = null) {
  const db = getDb();
  initSchema(db);
  const row = db.prepare('SELECT value FROM system_config WHERE key = ?').get(key);
  if (!row) return defaultValue;
  try {
    return JSON.parse(row.value);
  } catch (e) {
    return row.value;
  }
}

/**
 * Persist configuration value into system_config.
 */
export function setConfig(key, value) {
  const db = getDb();
  initSchema(db);
  const now = new Date().toISOString();
  const valStr = typeof value === 'object' ? JSON.stringify(value) : String(value);
  db.prepare(`
    INSERT INTO system_config (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(key, valStr, now);
  dbEmitter.emit('mutation', { table: 'system_config', action: 'set', key });
  return true;
}

