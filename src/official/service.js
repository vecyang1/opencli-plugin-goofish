/**
 * Official Channel Console service layer.
 *
 * Owns the server-enforced safety gates, the SKU draft state machine, the
 * order/fulfillment state machine, audit logging (with redaction) and the
 * read-only projections used by the routes. All live network calls go through
 * the injected XianGuanjia client (documented endpoints only).
 *
 * Design notes:
 * - Every live write is guarded by BOTH an in-process per-key mutex and an
 *   atomic SQLite compare-and-set status transition, so double-click or
 *   concurrent requests can never double-create / double-send.
 * - A live-operation audit row is written BEFORE the network call with
 *   provisional status 'unknown'; it is finalized after the outcome. A crash
 *   mid-call therefore leaves an honest 'unknown' trail.
 * - On service start, interrupted in-flight states are recovered:
 *     create_submitting -> create_unknown; publish_submitting -> publishing;
 *     sending -> unknown. Nothing is ever auto-retried.
 * - Unknown outcomes are only resolved by an explicit read-only reconcile.
 * - Daily caps count accepted/unknown live_write audits in the server-local
 *   calendar day of the injected clock: publish cap counts `sku.create`,
 *   delivery cap counts `order.send`.
 * - buyer_nick is accepted in the schema but never persisted (privacy-first;
 *   no buyer PII). Raw cards / addresses / phones never leave upstream parsing.
 */

import { getDb, dbEmitter } from '../../clis/goofish/_db.js';
import * as store from './store.js';
import {
  validateDraft, normalizeDraftInput, ITEM_BIZ_TYPES, SP_BIZ_TYPES,
} from './validation.js';
import {
  createXianGuanjiaClient, UpstreamError, UpstreamUnknownError,
  redactForAudit, maskCards, credentialStatus as readCredentialStatus,
} from './client.js';
import * as gates from './gates.js';
import {
  OfficialError, resolveNowMs, localDayBounds, normalizeStringList,
  truncate, createKeyedMutex,
} from './util.js';

export const OFFICIAL_AUDIT_ACTIONS = [
  'settings.update', 'settings.arm', 'settings.policy_ack', 'settings.partner_ack',
  'connection.test', 'catalog.categories', 'catalog.attributes',
  'sku.preflight', 'sku.create', 'sku.publish', 'sku.reconcile', 'sku.delete',
  'order.sync', 'order.preview', 'order.send', 'order.reconcile',
];

function safeErrText(err) {
  const raw = err && err.message ? err.message : String(err === undefined ? 'unknown' : err);
  return truncate(redactForAudit(raw), 300);
}

const SETTINGS_PATCH_KEYS = ['daily_publish_cap', 'daily_delivery_cap', 'allowed_categories', 'allowed_shops', 'blocked_terms'];
const LIST_PATCH_KEYS = ['allowed_categories', 'allowed_shops', 'blocked_terms'];

function initialStateForOrderStatus(orderStatus) {
  const s = Number(orderStatus);
  if (s === 12) return 'ready';
  if (s === 21 || s === 22) return 'delivered';
  return 'blocked';
}

function validateSendWay(body) {
  const sw = Number(body && body.send_way);
  if (!Number.isInteger(sw) || (sw !== 1 && sw !== 2)) {
    throw new OfficialError('VALIDATION_ERROR', 'send_way 必须是 1（仅更新状态）或 2（发卡密并更新状态）', {
      httpStatus: 400,
      details: { field: 'send_way', allowed: [1, 2] },
    });
  }
  return sw;
}

/**
 * Extract only whitelisted, non-PII order fields from an upstream order list/detail
 * object. Address, phone, receiver name, pay_no, eids and buyer identifiers are
 * dropped here and are never stored, logged, audited or returned.
 */
function extractRemoteOrder(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const g = o.goods && typeof o.goods === 'object' ? o.goods : {};
  const status = o.order_status != null ? Number(o.order_status) : null;
  const refund = o.refund_status != null ? Number(o.refund_status) : 0;
  const pay = o.pay_amount != null ? Number(o.pay_amount) : (o.total_amount != null ? Number(o.total_amount) : 0);
  const qty = g.quantity != null ? Number(g.quantity) : 1;
  const out = {
    order_no: o.order_no == null ? '' : String(o.order_no),
    authorize_id: o.authorize_id == null ? null : String(o.authorize_id),
    order_status: Number.isFinite(status) ? status : null,
    refund_status: Number.isFinite(refund) ? refund : 0,
    pay_amount_cents: Number.isFinite(pay) ? Math.trunc(pay) : 0,
    order_time: o.order_time != null && Number.isFinite(Number(o.order_time)) ? Math.trunc(Number(o.order_time)) : null,
    title: typeof g.title === 'string' ? g.title : '',
    sku_text: typeof g.sku_text === 'string' ? g.sku_text : '',
    sku_id: g.sku_id != null && g.sku_id !== '' ? String(g.sku_id) : null,
    product_id: g.product_id != null && g.product_id !== '' ? String(g.product_id) : null,
    item_id: g.item_id != null && g.item_id !== '' ? String(g.item_id) : null,
    quantity: Number.isFinite(qty) ? Math.trunc(qty) : 1,
    buyer_nick: null, // privacy: buyer PII is never persisted
  };
  out.raw_summary = {
    order_no: out.order_no,
    order_status: out.order_status,
    refund_status: out.refund_status,
    pay_amount: out.pay_amount_cents,
    order_time: out.order_time,
    goods: {
      title: out.title, sku_text: out.sku_text, sku_id: out.sku_id,
      product_id: out.product_id, item_id: out.item_id, quantity: out.quantity,
    },
  };
  return out;
}

/**
 * Create the official channel service.
 * @param {{db?: object, env?: object, fetchImpl?: Function, now?: Function|number|Date, client?: object, timeoutMs?: number}} options
 */
export function createOfficialService(options = {}) {
  const db = options.db || getDb();
  store.initOfficialSchema(db);
  const env = options.env || process.env;
  const clock = options.now;
  const nowMs = () => resolveNowMs(clock);
  const iso = () => new Date(nowMs()).toISOString();
  const client = options.client || createXianGuanjiaClient({
    fetchImpl: options.fetchImpl,
    now: clock,
    env,
    timeoutMs: options.timeoutMs,
  });
  const withLock = createKeyedMutex();

  // Server restart / first access recovery of interrupted in-flight states.
  const recovery = store.recoverInterruptedRows(db, iso());

  /* ----------------------------- plumbing ----------------------------- */

  function emit(table, action, entityId) {
    try {
      dbEmitter.emit('mutation', {
        type: 'mutation', table, action,
        entity_id: entityId === undefined ? null : entityId,
        at: iso(),
      });
    } catch { /* SSE listeners must never break writes */ }
  }

  function credentialStatus() {
    return readCredentialStatus(env);
  }

  function usageNow() {
    const b = localDayBounds(nowMs());
    const u = store.countLiveWritesBetween(db, b.startIso, b.endIso);
    return { publish_used: u.publish_used, delivery_used: u.delivery_used, day: b.dateKey };
  }

  function globalContext() {
    const settings = store.getSettingsRow(db);
    const credentials = credentialStatus();
    const unknown = store.getOrderStateCounts(db).unknown_fulfillments;
    const usage = usageNow();
    const globalGates = gates.evaluateGlobalGates({
      settings, credentials, unknownFulfillments: unknown, usage, nowMs: nowMs(),
    });
    return { settings, credentials, unknown, usage, gates: globalGates };
  }

  function countsNow() {
    const settings = store.getSettingsRow(db);
    const usage = usageNow();
    const sku = store.getSkuStateCounts(db);
    const orders = store.getOrderStateCounts(db);
    return {
      ...sku,
      ...orders,
      publish_used_today: usage.publish_used,
      delivery_used_today: usage.delivery_used,
      publish_cap_remaining: Math.max(0, settings.daily_publish_cap - usage.publish_used),
      delivery_cap_remaining: Math.max(0, settings.daily_delivery_cap - usage.delivery_used),
    };
  }

  function lastSync() {
    return {
      shops_at: store.getSyncState(db, 'shops_synced_at'),
      orders_at: store.getSyncState(db, 'orders_synced_at'),
    };
  }

  function shopsPublic() {
    return store.listShopRows(db).map((s) => {
      const expMs = s.authorize_expires == null ? null : s.authorize_expires * 1000;
      const days = expMs == null ? null : Math.floor((expMs - nowMs()) / 86400000);
      return {
        user_name: s.user_name,
        authorize_id: s.authorize_id,
        nick: s.nick,
        shop_name: s.shop_name,
        authorize_expires: s.authorize_expires,
        is_trial: s.is_trial,
        is_pro: s.is_pro,
        is_valid: s.is_valid,
        service_support: s.service_support,
        item_biz_types: s.item_biz_types,
        synced_at: s.synced_at,
        days_left: days,
        expiring_soon: days !== null && days >= 0 && days <= 14,
        expired: days !== null && days < 0,
      };
    });
  }

  /** Append a completed audit row (non-live ops). */
  function auditComplete({ action, mode, status, entity_type, entity_id, summary, details, startedAt }) {
    const created_at = iso();
    const duration_ms = startedAt == null ? 0 : Math.max(0, nowMs() - startedAt);
    const operation_id = store.newId();
    const row = store.insertAuditRow(db, {
      operation_id, action, mode, status: status || 'ok',
      entity_type: entity_type ?? null, entity_id: entity_id == null ? null : String(entity_id),
      summary: summary || '', details: redactForAudit(details || {}),
      duration_ms, created_at,
    });
    emit('official_audit', action, entity_id ?? null);
    return row;
  }

  /** Insert the provisional audit row BEFORE a live network call. */
  function auditBegin({ operation_id, action, mode, entity_type, entity_id, summary, details, created_at, startedMs }) {
    const opId = operation_id || store.newId();
    const ts = created_at || iso();
    const started = startedMs == null ? nowMs() : startedMs;
    store.insertAuditStartRow(db, {
      operation_id: opId, action, mode: mode || 'live_write', status: 'unknown',
      entity_type: entity_type ?? null, entity_id: entity_id == null ? null : String(entity_id),
      summary: summary || '', details: redactForAudit(details || {}),
      created_at: ts,
    });
    emit('official_audit', action, entity_id ?? null);
    return { operation_id: opId, startedMs: started, created_at: ts, action, entity_type, entity_id };
  }

  function auditFinish(op, { status, summary, details }) {
    const duration_ms = Math.max(0, nowMs() - op.startedMs);
    const row = store.finishAuditRow(db, op.operation_id, {
      status, summary: summary || '',
      details: redactForAudit(details || {}), duration_ms,
    });
    emit('official_audit', op.action, op.entity_id ?? null);
    return row;
  }

  /** Record a failed/unknown upstream read and return the OfficialError to throw. */
  function upstreamReadFailure({ action, mode, entity_type, entity_id, startedAt, err, context = {}, prefix = '上游调用' }) {
    const unknown = err instanceof UpstreamUnknownError;
    const status = unknown ? 'unknown' : 'failed';
    const details = { ...context, error: safeErrText(err) };
    if (err instanceof UpstreamError) {
      details.upstream_code = err.upstreamCode;
      details.upstream_msg = err.upstreamMsg;
    }
    auditComplete({
      action, mode: mode || 'live_read', status, entity_type, entity_id,
      summary: `${prefix}${unknown ? '结果未知（超时/网络异常）' : '失败'}`,
      details, startedAt,
    });
    return new OfficialError(
      unknown ? 'UPSTREAM_UNKNOWN' : 'UPSTREAM_ERROR',
      `${prefix}${unknown ? '结果未知，请稍后对账' : '失败'}：${safeErrText(err)}`,
      { httpStatus: unknown ? 504 : 502, details: { ...context, ...(err instanceof UpstreamError ? { upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg } : {}) } }
    );
  }

  function requireCredentials(action, mode, entityType, entityId) {
    const creds = credentialStatus();
    if (!creds.configured) {
      auditComplete({
        action, mode: mode || 'live_read', status: 'blocked',
        entity_type: entityType, entity_id: entityId,
        summary: '缺少官方通道凭据（仅从服务进程 env 读取）',
        details: { missing: creds.missing },
      });
      throw new OfficialError(
        'CREDENTIALS_MISSING',
        `缺少官方通道凭据：${creds.missing.join('、')}。请在服务进程环境变量中配置后重启。`,
        { httpStatus: 412, details: { missing: creds.missing, source: 'env' } }
      );
    }
    return creds;
  }

  /* ----------------------------- settings ----------------------------- */

  function settingsBundle() {
    const ctx = globalContext();
    return {
      settings: ctx.settings,
      policy: gates.policyInfo(ctx.settings),
      credentials: ctx.credentials,
      credential_status: ctx.credentials,
      gates: ctx.gates,
      counts: countsNow(),
      usage: { publish_used: ctx.usage.publish_used, delivery_used: ctx.usage.delivery_used, day: ctx.usage.day },
      server_time: iso(),
    };
  }

  function getSettings() {
    return settingsBundle();
  }

  function getOverview() {
    const bundle = settingsBundle();
    const last = lastSync();
    return {
      ...bundle,
      shops: shopsPublic(),
      last_sync: last,
      last_sync_at: last.orders_at || last.shops_at || null,
      today: bundle.usage.day,
    };
  }

  function getRisk() {
    const ctx = globalContext();
    const shops = shopsPublic();
    const risk = gates.buildRisk({
      settings: ctx.settings, credentials: ctx.credentials, shops,
      unknownFulfillments: ctx.unknown, usage: ctx.usage, nowMs: nowMs(), counts: countsNow(),
    });
    const last = lastSync();
    return {
      credentials: ctx.credentials,
      credential_status: ctx.credentials,
      settings: ctx.settings,
      policy: risk.policy,
      readiness: risk.readiness,
      gates: risk.gates,
      blockers: risk.blockers,
      warnings: risk.warnings,
      counts: countsNow(),
      shops,
      last_reviewed: {
        policy_ack_at: ctx.settings.policy_ack_at,
        partner_ack_at: ctx.settings.partner_authorization_ack_at,
        shops_synced_at: last.shops_at,
        orders_synced_at: last.orders_at,
      },
      last_sync: last,
      server_time: iso(),
    };
  }

  function patchSettings(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    if (!src) throw new OfficialError('INVALID_BODY', '请求体必须是 JSON 对象', { httpStatus: 400 });
    const before = store.getSettingsRow(db);
    const issues = [];
    const patch = {};
    const changes = {};
    const changed = [];
    for (const key of SETTINGS_PATCH_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
      const v = src[key];
      if (key === 'daily_publish_cap' || key === 'daily_delivery_cap') {
        if (!Number.isInteger(v) || v < 0 || v > 100000) {
          issues.push({ path: key, code: 'invalid_cap', message: `${key} 必须是 0–100000 的整数` });
          continue;
        }
        if (before[key] !== v) {
          changes[key] = { before: before[key], after: v };
          changed.push(key);
          patch[key] = v;
        }
      } else {
        if (typeof v !== 'string' && !Array.isArray(v)) {
          issues.push({ path: key, code: 'invalid_list', message: `${key} 必须是字符串数组（或换行分隔文本）` });
          continue;
        }
        const arr = normalizeStringList(v);
        if (arr.length > 1000) {
          issues.push({ path: key, code: 'list_too_long', message: `${key} 最多 1000 项` });
          continue;
        }
        const prev = before[key];
        if (JSON.stringify(prev) !== JSON.stringify(arr)) {
          changes[key] = { before: prev, after: arr };
          changed.push(key);
          patch[`${key}_json`] = JSON.stringify(arr);
        }
      }
    }
    if (issues.length) {
      throw new OfficialError('VALIDATION_ERROR', `控制参数校验失败：${issues[0].message}`, {
        httpStatus: 400, details: { issues },
      });
    }
    if (!Object.keys(patch).length && !changed.length) {
      const hasRecognized = SETTINGS_PATCH_KEYS.some((k) => Object.prototype.hasOwnProperty.call(src, k));
      if (!hasRecognized) {
        throw new OfficialError('VALIDATION_ERROR', `没有可更新的控制参数（支持：${SETTINGS_PATCH_KEYS.join(', ')}）`, {
          httpStatus: 400, details: { allowed_fields: SETTINGS_PATCH_KEYS },
        });
      }
    }
    const startedAt = nowMs();
    const ts = iso();
    if (changed.length) {
      patch.updated_at = ts;
      store.updateSettingsRow(db, patch);
    }
    auditComplete({
      action: 'settings.update', mode: 'settings', status: 'ok',
      entity_type: 'settings', entity_id: 'settings',
      summary: changed.length ? `更新控制参数：${changed.join(', ')}` : '控制参数未变化',
      details: { changed: changes, changed_keys: changed },
      startedAt,
    });
    if (changed.length) emit('official_settings', 'settings.update', 'settings');
    const bundle = settingsBundle();
    return { ...bundle, changed, changes };
  }

  function armWrites(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (typeof src.armed !== 'boolean') {
      throw new OfficialError('VALIDATION_ERROR', 'armed 必须是布尔值', { httpStatus: 400, details: { field: 'armed' } });
    }
    const before = store.getSettingsRow(db);
    const startedAt = nowMs();
    if (src.armed === true && src.confirmation !== 'ARM LIVE WRITES') {
      auditComplete({
        action: 'settings.arm', mode: 'settings', status: 'blocked',
        entity_type: 'settings', entity_id: 'settings',
        summary: '启用 live 写入被拒绝：确认短语不匹配',
        details: { armed: true, reason: 'confirmation_required' }, startedAt,
      });
      throw new OfficialError('CONFIRMATION_REQUIRED', '启用 live 写入需输入确认短语 ARM LIVE WRITES', {
        httpStatus: 400, details: { expected: 'ARM LIVE WRITES' },
      });
    }
    const ts = iso();
    if (before.live_writes_armed !== src.armed) {
      store.updateSettingsRow(db, { live_writes_armed: src.armed ? 1 : 0, updated_at: ts });
      emit('official_settings', src.armed ? 'settings.arm.on' : 'settings.arm.off', 'settings');
    }
    auditComplete({
      action: 'settings.arm', mode: 'settings', status: 'ok',
      entity_type: 'settings', entity_id: 'settings',
      summary: src.armed ? '启用 live 写入（已确认 ARM LIVE WRITES）' : '停用 live 写入',
      details: { live_writes_armed: { before: before.live_writes_armed, after: src.armed } }, startedAt,
    });
    return { ...settingsBundle(), changed: before.live_writes_armed !== src.armed ? ['live_writes_armed'] : [] };
  }

  function acknowledgePolicy(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const startedAt = nowMs();
    if (src.version !== store.CURRENT_POLICY_VERSION) {
      auditComplete({
        action: 'settings.policy_ack', mode: 'settings', status: 'blocked',
        entity_type: 'settings', entity_id: 'settings',
        summary: '平台规则确认被拒绝：版本不匹配',
        details: { got_version: src.version ?? null, expected_version: store.CURRENT_POLICY_VERSION }, startedAt,
      });
      throw new OfficialError(
        'POLICY_VERSION_MISMATCH',
        `平台规则版本必须是 ${store.CURRENT_POLICY_VERSION}（收到 ${src.version === undefined ? '空' : src.version}）`,
        { httpStatus: 400, details: { expected_version: store.CURRENT_POLICY_VERSION, got_version: src.version ?? null } }
      );
    }
    if (src.confirmed !== true) {
      auditComplete({
        action: 'settings.policy_ack', mode: 'settings', status: 'blocked',
        entity_type: 'settings', entity_id: 'settings',
        summary: '平台规则确认被拒绝：缺少 confirmed:true',
        details: { version: src.version }, startedAt,
      });
      throw new OfficialError('CONFIRMATION_REQUIRED', '确认平台规则需要 confirmed: true', {
        httpStatus: 400, details: { field: 'confirmed', expected: true },
      });
    }
    const ts = iso();
    store.updateSettingsRow(db, { policy_ack_version: store.CURRENT_POLICY_VERSION, policy_ack_at: ts, updated_at: ts });
    emit('official_settings', 'settings.policy_ack', 'settings');
    auditComplete({
      action: 'settings.policy_ack', mode: 'settings', status: 'ok',
      entity_type: 'settings', entity_id: 'settings',
      summary: `确认已阅读平台规则（版本 ${store.CURRENT_POLICY_VERSION}）`,
      details: { version: store.CURRENT_POLICY_VERSION, ack_at: ts }, startedAt,
    });
    return { ...settingsBundle(), changed: ['policy_ack_version', 'policy_ack_at'] };
  }

  function acknowledgePartner(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const startedAt = nowMs();
    if (typeof src.confirmed !== 'boolean') {
      throw new OfficialError('VALIDATION_ERROR', 'confirmed 必须是布尔值', { httpStatus: 400, details: { field: 'confirmed' } });
    }
    const before = store.getSettingsRow(db);
    let note = null;
    let expiresAt = null;
    if (src.confirmed) {
      if (src.note !== undefined && src.note !== null && typeof src.note !== 'string') {
        throw new OfficialError('VALIDATION_ERROR', 'note 必须是文本', { httpStatus: 400, details: { field: 'note' } });
      }
      note = src.note == null ? null : String(src.note).trim().slice(0, 1000) || null;
      if (src.expires_at !== undefined && src.expires_at !== null && src.expires_at !== '') {
        const t = Date.parse(src.expires_at);
        if (!Number.isFinite(t)) {
          throw new OfficialError('VALIDATION_ERROR', 'expires_at 必须是合法的日期/ISO 时间', { httpStatus: 400, details: { field: 'expires_at' } });
        }
        expiresAt = new Date(t).toISOString();
      }
    }
    const ts = iso();
    store.updateSettingsRow(db, {
      partner_authorization_confirmed: src.confirmed ? 1 : 0,
      partner_authorization_note: src.confirmed ? note : null,
      partner_authorization_expires_at: src.confirmed ? expiresAt : null,
      partner_authorization_ack_at: src.confirmed ? ts : null,
      updated_at: ts,
    });
    emit('official_settings', 'settings.partner_ack', 'settings');
    auditComplete({
      action: 'settings.partner_ack', mode: 'settings', status: 'ok',
      entity_type: 'settings', entity_id: 'settings',
      summary: src.confirmed ? '确认合作授权已核实（操作者声明）' : '清除合作授权确认',
      details: {
        confirmed: src.confirmed,
        note: src.confirmed ? note : null,
        expires_at: src.confirmed ? expiresAt : null,
        before_confirmed: before.partner_authorization_confirmed,
      }, startedAt,
    });
    return { ...settingsBundle(), changed: ['partner_authorization_confirmed', 'partner_authorization_expires_at'] };
  }

  /* -------------------------- connection / catalog -------------------------- */

  function normalizeShop(raw) {
    const o = raw && typeof raw === 'object' ? raw : {};
    const user_name = String(o.user_name ?? '').trim();
    if (!user_name) return null;
    const n = (v) => v === true || v === 1 || v === '1' || v === 'true';
    return {
      user_name,
      authorize_id: o.authorize_id == null ? null : String(o.authorize_id),
      nick: String(o.user_nick ?? o.nick ?? ''),
      shop_name: String(o.shop_name ?? ''),
      authorize_expires: o.authorize_expires != null && Number.isFinite(Number(o.authorize_expires)) ? Math.trunc(Number(o.authorize_expires)) : null,
      is_trial: n(o.is_trial),
      is_pro: n(o.is_pro),
      is_valid: n(o.is_valid),
      service_support: String(o.service_support ?? ''),
      item_biz_types: String(o.item_biz_types ?? ''),
      // Only non-secret whitelisted shop metadata is kept in raw_json.
      raw_json: {
        authorize_id: o.authorize_id ?? null,
        authorize_expires: o.authorize_expires ?? null,
        user_name,
        user_nick: o.user_nick ?? '',
        shop_name: o.shop_name ?? '',
        service_support: o.service_support ?? '',
        is_deposit_enough: o.is_deposit_enough ?? null,
        is_pro: n(o.is_pro),
        is_valid: n(o.is_valid),
        is_trial: n(o.is_trial),
        valid_start_time: o.valid_start_time ?? null,
        valid_end_time: o.valid_end_time ?? null,
        item_biz_types: o.item_biz_types ?? '',
      },
    };
  }

  async function connectTest() {
    requireCredentials('connection.test', 'live_read', 'connection', 'shops');
    const startedAt = nowMs();
    let data;
    try {
      data = await client.listShops();
    } catch (err) {
      throw upstreamReadFailure({
        action: 'connection.test', mode: 'live_read', entity_type: 'connection', entity_id: 'shops',
        startedAt, err, context: {}, prefix: '连接测试',
      });
    }
    const rawList = Array.isArray(data) ? data : (Array.isArray(data && data.list) ? data.list : []);
    const shops = rawList.map(normalizeShop).filter(Boolean);
    const ts = iso();
    store.replaceShops(db, shops, ts);
    store.setSyncState(db, 'shops_synced_at', ts, ts);
    emit('official_shops', 'shops.synced', 'shops');
    auditComplete({
      action: 'connection.test', mode: 'live_read', entity_type: 'connection', entity_id: 'shops',
      status: 'ok', summary: `连接测试成功：读取 ${shops.length} 个授权店铺`,
      details: { count: shops.length, shops: shops.map((s) => s.user_name), synced_at: ts }, startedAt,
    });
    return { shops: shopsPublic(), count: shops.length, synced_at: ts, last_sync: lastSync() };
  }

  function parseCatalogQuery(query, { needCategory }) {
    const issues = [];
    const itemBiz = Number(query.item_biz_type);
    const spBiz = Number(query.sp_biz_type);
    if (!Number.isInteger(itemBiz) || !ITEM_BIZ_TYPES.includes(itemBiz)) {
      issues.push({ path: 'item_biz_type', code: 'invalid_item_biz_type', message: `item_biz_type 必填且需为枚举值：${ITEM_BIZ_TYPES.join('/')}` });
    }
    if (!Number.isInteger(spBiz) || !SP_BIZ_TYPES.includes(spBiz)) {
      issues.push({ path: 'sp_biz_type', code: 'invalid_sp_biz_type', message: 'sp_biz_type 必填且需为文档枚举值' });
    }
    let channelCatId = '';
    if (needCategory) {
      channelCatId = String(query.channel_cat_id ?? '').trim();
      if (!channelCatId) {
        issues.push({ path: 'channel_cat_id', code: 'channel_cat_id_required', message: 'channel_cat_id 必填' });
      }
    }
    if (issues.length) {
      throw new OfficialError('VALIDATION_ERROR', `目录查询参数无效：${issues[0].message}`, { httpStatus: 400, details: { issues } });
    }
    return { itemBiz, spBiz, channelCatId, subPropertyId: query.sub_property_id == null ? '' : String(query.sub_property_id) };
  }

  async function catalogCategories(query = {}) {
    const q = parseCatalogQuery(query, { needCategory: false });
    requireCredentials('catalog.categories', 'live_read', 'catalog', `categories:${q.itemBiz}:${q.spBiz}`);
    const startedAt = nowMs();
    let data;
    try {
      data = await client.listCategories({ item_biz_type: q.itemBiz, sp_biz_type: q.spBiz });
    } catch (err) {
      throw upstreamReadFailure({
        action: 'catalog.categories', mode: 'live_read', entity_type: 'catalog',
        entity_id: `categories:${q.itemBiz}:${q.spBiz}`, startedAt, err, context: { item_biz_type: q.itemBiz, sp_biz_type: q.spBiz }, prefix: '读取类目',
      });
    }
    const list = Array.isArray(data) ? data : (Array.isArray(data && data.list) ? data.list : []);
    const items = list.map((it) => ({
      item_biz_type: q.itemBiz,
      sp_biz_type: (it && typeof it.sp_biz_type === 'object' && it.sp_biz_type !== null) ? q.spBiz : Number(it?.sp_biz_type ?? q.spBiz),
      sp_biz_name: String(it?.sp_biz_name ?? ''),
      channel_cat_id: String(it?.channel_cat_id ?? ''),
      channel_cat_name: String(it?.channel_cat_name ?? ''),
    }));
    auditComplete({
      action: 'catalog.categories', mode: 'live_read', entity_type: 'catalog',
      entity_id: `categories:${q.itemBiz}:${q.spBiz}`, status: 'ok',
      summary: `读取商品类目：${items.length} 条（item_biz_type=${q.itemBiz}, sp_biz_type=${q.spBiz}）`,
      details: { item_biz_type: q.itemBiz, sp_biz_type: q.spBiz, count: items.length }, startedAt,
    });
    return { items, count: items.length };
  }

  async function catalogAttributes(query = {}) {
    const q = parseCatalogQuery(query, { needCategory: true });
    requireCredentials('catalog.attributes', 'live_read', 'catalog', `attributes:${q.itemBiz}:${q.spBiz}:${q.channelCatId}`);
    const startedAt = nowMs();
    let data;
    try {
      data = await client.listAttributes({
        item_biz_type: q.itemBiz, sp_biz_type: q.spBiz, channel_cat_id: q.channelCatId,
        sub_property_id: q.subPropertyId,
      });
    } catch (err) {
      throw upstreamReadFailure({
        action: 'catalog.attributes', mode: 'live_read', entity_type: 'catalog',
        entity_id: `attributes:${q.itemBiz}:${q.spBiz}:${q.channelCatId}`, startedAt, err,
        context: { item_biz_type: q.itemBiz, sp_biz_type: q.spBiz, channel_cat_id: q.channelCatId }, prefix: '读取类目属性',
      });
    }
    const list = Array.isArray(data) ? data : (Array.isArray(data && data.list) ? data.list : []);
    const items = list.map((it) => ({
      property_id: String(it?.property_id ?? ''),
      property_name: String(it?.property_name ?? ''),
      required: Number(it?.required ?? 0),
      items: Array.isArray(it?.items) ? it.items.map((v) => ({
        value_id: String(v?.value_id ?? ''),
        value_name: String(v?.value_name ?? ''),
        ...(v && v.sub_property_id ? { sub_property_id: String(v.sub_property_id) } : {}),
      })) : [],
    }));
    auditComplete({
      action: 'catalog.attributes', mode: 'live_read', entity_type: 'catalog',
      entity_id: `attributes:${q.itemBiz}:${q.spBiz}:${q.channelCatId}`, status: 'ok',
      summary: `读取类目属性：${items.length} 项`,
      details: { item_biz_type: q.itemBiz, sp_biz_type: q.spBiz, channel_cat_id: q.channelCatId, count: items.length }, startedAt,
    });
    return { items, count: items.length };
  }

  /* ----------------------------- SKU drafts ----------------------------- */

  function deriveTotals(draft, preflight) {
    if (preflight && preflight.derived) {
      return {
        price_cents: preflight.derived.price_cents ?? null,
        stock: preflight.derived.stock ?? null,
      };
    }
    const items = Array.isArray(draft && draft.sku_items) ? draft.sku_items : [];
    if (items.length >= 2) {
      const prices = items.map((i) => i && i.price_cents).filter((p) => Number.isInteger(p) && p >= 1);
      const stocks = items.map((i) => i && i.stock).filter((s) => Number.isInteger(s) && s >= 0);
      return {
        price_cents: prices.length ? Math.min(...prices) : null,
        stock: stocks.length === items.length ? stocks.reduce((a, b) => a + b, 0) : null,
      };
    }
    return {
      price_cents: Number.isInteger(draft?.price_cents) ? draft.price_cents : null,
      stock: Number.isInteger(draft?.stock) ? draft.stock : null,
    };
  }

  function skuNextStep(status) {
    switch (status) {
      case 'draft': case 'preflight_failed': return 'preflight';
      case 'preflight_passed': return 'create_live';
      case 'created': return 'publish_live';
      case 'create_unknown': case 'publishing': case 'mismatch': case 'needs_attention': return 'reconcile';
      case 'published': return 'done';
      case 'failed': return 'delete_or_recreate';
      default: return 'none';
    }
  }

  function skuGatesFor(sku, ctx) {
    return gates.evaluateDraftGates({
      sku: { ...sku, preflight: sku.preflight }, settings: ctx.settings,
      globalGates: ctx.gates, nowMs: nowMs(),
    });
  }

  function skuDetailOf(sku, ctx, dgates) {
    const preflight = sku.preflight;
    const draft = sku.draft || {};
    const skuCount = Array.isArray(draft.sku_items) ? draft.sku_items.length : 0;
    const totals = deriveTotals(draft, preflight);
    const blockers = gates.blockersFromGates(dgates);
    const editable = store.SKU_EDITABLE_STATUSES.includes(sku.status);
    const credsOk = !!ctx.credentials.configured;
    const canReconcile = credsOk && (!!sku.remote_product_id || sku.status === 'create_unknown');
    const ops = {
      editable,
      can_edit: editable,
      can_preflight: editable,
      can_create_live: sku.status === 'preflight_passed' && blockers.length === 0,
      can_publish_live: sku.status === 'created' && blockers.length === 0,
      can_reconcile: canReconcile,
      can_delete: !sku.remote_product_id && (editable || sku.status === 'failed'),
      create_blockers: blockers,
      publish_blockers: blockers,
      reconcile_blockers: dgates.filter((g) => !g.ok && g.code === 'credentials_missing').map((g) => ({
        code: g.code, severity: 'blocker', message: g.message, remedy: g.remedy || '配置 env 凭据后重启服务',
      })),
      next_step: skuNextStep(sku.status),
    };
    const publicSku = {
      id: sku.id,
      title: sku.title,
      shop_user_name: sku.shop_user_name,
      channel_cat_id: sku.channel_cat_id,
      status: sku.status,
      status_label: store.DRAFT_STATUS_LABELS[sku.status] || sku.status,
      draft,
      source_url: typeof draft.source_url === 'string' ? draft.source_url : '',
      payload: sku.payload,
      preflight,
      remote_product_id: sku.remote_product_id,
      remote_product_status: sku.remote_product_status,
      live_operation_id: sku.live_operation_id,
      last_error: sku.last_error,
      created_at: sku.created_at,
      updated_at: sku.updated_at,
      sku_count: skuCount,
      price_cents: totals.price_cents,
      stock: totals.stock,
      preflight_passed: preflight ? !!preflight.passed : null,
      preflight_blockers: preflight && Array.isArray(preflight.issues) ? preflight.issues.length : 0,
      preflight_warnings: preflight && Array.isArray(preflight.warnings) ? preflight.warnings.length : 0,
    };
    return {
      sku: publicSku,
      draft,
      preflight,
      payload: sku.payload,
      ops,
      gates: dgates,
      blockers,
      sku_id: sku.id,
      status: sku.status,
      status_label: publicSku.status_label,
      editable,
    };
  }

  function buildSkuDetail(sku, ctx = globalContext()) {
    const dgates = skuGatesFor(sku, ctx);
    return skuDetailOf(sku, ctx, dgates);
  }

  function getSkuRowOr404(id) {
    const sku = store.getSkuRow(db, id);
    if (!sku) throw new OfficialError('NOT_FOUND', `草稿 ${id} 不存在`, { httpStatus: 404 });
    return sku;
  }

  function listSkus(query = {}) {
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const q = typeof query.q === 'string' ? query.q.trim() : '';
    const status = typeof query.status === 'string' ? query.status.trim() : '';
    const { rows, total } = store.listSkuRows(db, { status: status || undefined, q: q || undefined, limit, offset });
    const ctx = globalContext();
    const items = rows.map((row) => {
      const d = skuDetailOf(row, ctx, skuGatesFor(row, ctx));
      return {
        ...d.sku,
        editable: d.ops.editable,
        can_preflight: d.ops.can_preflight,
        can_create_live: d.ops.can_create_live,
        can_publish_live: d.ops.can_publish_live,
        can_reconcile: d.ops.can_reconcile,
        can_delete: d.ops.can_delete,
        next_step: d.ops.next_step,
      };
    });
    return { items, total, limit, offset, status: status || null, q: q || null };
  }

  function getSku(id) {
    return buildSkuDetail(getSkuRowOr404(id));
  }

  function createSku(body) {
    const rawBody = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    let rawDraft = rawBody;
    if (Object.prototype.hasOwnProperty.call(rawBody, 'draft')) {
      if (!rawBody.draft || typeof rawBody.draft !== 'object' || Array.isArray(rawBody.draft)) {
        throw new OfficialError('VALIDATION_ERROR', 'draft 必须是对象', { httpStatus: 400, details: { field: 'draft' } });
      }
      rawDraft = rawBody.draft;
    }
    const draft = normalizeDraftInput(rawDraft);
    const id = store.newId();
    const ts = iso();
    const row = store.insertSkuRow(db, {
      id,
      title: typeof draft.title === 'string' ? draft.title : '',
      shop_user_name: draft.shop_user_name || '',
      channel_cat_id: draft.channel_cat_id || '',
      draft,
      created_at: ts,
    });
    emit('official_sku_drafts', 'draft.create', id);
    return buildSkuDetail(row);
  }

  function updateSku(id, body) {
    const sku = getSkuRowOr404(id);
    if (!store.SKU_EDITABLE_STATUSES.includes(sku.status)) {
      auditComplete({
        action: 'sku.preflight', mode: 'preview', status: 'blocked', entity_type: 'sku', entity_id: id,
        summary: `编辑草稿被拒绝：当前状态 ${sku.status} 不可编辑`, details: { state: sku.status, reason: 'not_editable' },
      });
      throw new OfficialError(
        'STATE_CONFLICT',
        `当前状态「${store.DRAFT_STATUS_LABELS[sku.status] || sku.status}」不可编辑；仅草稿 / 预检状态可编辑`,
        { httpStatus: 409, details: { state: sku.status, editable: false, sku_id: id } }
      );
    }
    const rawBody = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    let rawDraft = rawBody;
    if (Object.prototype.hasOwnProperty.call(rawBody, 'draft')) {
      if (!rawBody.draft || typeof rawBody.draft !== 'object' || Array.isArray(rawBody.draft)) {
        throw new OfficialError('VALIDATION_ERROR', 'draft 必须是对象', { httpStatus: 400, details: { field: 'draft' } });
      }
      rawDraft = rawBody.draft;
    } else {
      // Allow {"sku": {...}} wrapper from the frontend too.
      if (rawBody.sku && typeof rawBody.sku === 'object' && !Array.isArray(rawBody.sku) && rawBody.sku.draft && typeof rawBody.sku.draft === 'object') {
        rawDraft = rawBody.sku.draft;
      }
    }
    const draft = normalizeDraftInput(rawDraft);
    const ts = iso();
    // Editing invalidates the previous preflight result: back to draft, preflight cleared.
    store.updateSkuRow(db, id, {
      title: typeof draft.title === 'string' ? draft.title : '',
      shop_user_name: draft.shop_user_name || '',
      channel_cat_id: draft.channel_cat_id || '',
      status: 'draft',
      draft_json: JSON.stringify(draft),
      preflight_json: null,
      payload_json: null,
      last_error: null,
      updated_at: ts,
    });
    emit('official_sku_drafts', 'draft.update', id);
    return buildSkuDetail(store.getSkuRow(db, id));
  }

  function deleteSku(id) {
    const sku = getSkuRowOr404(id);
    const editable = store.SKU_EDITABLE_STATUSES.includes(sku.status);
    const canDelete = !sku.remote_product_id && (editable || sku.status === 'failed');
    if (!canDelete) {
      auditComplete({
        action: 'sku.delete', mode: 'settings', status: 'blocked', entity_type: 'sku', entity_id: id,
        summary: `删除被拒绝：草稿已进入 live 流程（${sku.status}）`,
        details: { state: sku.status, remote_product_id: sku.remote_product_id ?? null },
      });
      throw new OfficialError(
        'STATE_CONFLICT',
        `该草稿已有远端商品或处于 live 状态（${store.DRAFT_STATUS_LABELS[sku.status] || sku.status}），不能删除`,
        { httpStatus: 409, details: { state: sku.status, remote_product_id: sku.remote_product_id ?? null, sku_id: id } }
      );
    }
    auditComplete({
      action: 'sku.delete', mode: 'settings', status: 'ok', entity_type: 'sku', entity_id: id,
      summary: `删除草稿：${truncate(sku.title || '(无标题)', 40)}`,
      details: { title: sku.title, status: sku.status, channel_cat_id: sku.channel_cat_id, had_remote_product: false },
    });
    store.deleteSkuRow(db, id);
    emit('official_sku_drafts', 'draft.delete', id);
    return { deleted: true, id };
  }

  function preflightSku(id) {
    const sku = getSkuRowOr404(id);
    if (!store.SKU_EDITABLE_STATUSES.includes(sku.status)) {
      auditComplete({
        action: 'sku.preflight', mode: 'preview', status: 'blocked', entity_type: 'sku', entity_id: id,
        summary: `预检被拒绝：当前状态 ${sku.status} 不可预检`, details: { state: sku.status },
      });
      throw new OfficialError(
        'STATE_CONFLICT',
        `当前状态不能重新预检（仅草稿 / 预检状态可预检）；当前：${store.DRAFT_STATUS_LABELS[sku.status] || sku.status}`,
        { httpStatus: 409, details: { state: sku.status, sku_id: id } }
      );
    }
    const startedAt = nowMs();
    const settings = store.getSettingsRow(db);
    const draft = normalizeDraftInput(sku.draft);
    const shop = store.getShopRow(db, draft.shop_user_name);
    const result = validateDraft(draft, { blockedTerms: settings.blocked_terms, shop });
    const checkedAt = iso();
    const preflight = { ...result, checked_at: checkedAt };
    const ts = iso();
    store.updateSkuRow(db, id, {
      status: result.passed ? 'preflight_passed' : 'preflight_failed',
      draft_json: JSON.stringify(draft),
      preflight_json: JSON.stringify(preflight),
      payload_json: JSON.stringify(result.payload),
      last_error: null,
      updated_at: ts,
    });
    emit('official_sku_drafts', 'preflight.done', id);
    auditComplete({
      action: 'sku.preflight', mode: 'preview', status: result.passed ? 'ok' : 'blocked',
      entity_type: 'sku', entity_id: id,
      summary: result.passed
        ? `本地预检通过（${result.warnings.length} 条提醒）`
        : `本地预检未通过：${result.issues.length} 个阻断`,
      details: {
        passed: result.passed,
        blocker_count: result.issues.length,
        warning_count: result.warnings.length,
        blockers: result.issues.map((i) => ({ path: i.path, code: i.code })),
        derived: result.derived,
      },
      startedAt,
    });
    const fresh = store.getSkuRow(db, id);
    const detail = buildSkuDetail(fresh);
    return {
      ...detail,
      passed: result.passed,
      issues: result.issues,
      warnings: result.warnings,
      derived: result.derived,
      payload: result.payload,
      preflight,
      preflight_passed: result.passed,
    };
  }

  async function createSkuLive(id, body = {}) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (src.confirmation !== 'LIVE_CREATE') {
      if (store.getSkuRow(db, id)) {
        auditComplete({
          action: 'sku.create', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: '创建请求被拒绝：缺少确认短语 LIVE_CREATE',
          details: { reason: 'confirmation_required', expected: 'LIVE_CREATE' },
        });
      } else {
        throw new OfficialError('NOT_FOUND', `草稿 ${id} 不存在`, { httpStatus: 404 });
      }
      throw new OfficialError('CONFIRMATION_REQUIRED', '创建到闲管家需要确认短语 LIVE_CREATE', {
        httpStatus: 400, details: { expected: 'LIVE_CREATE' },
      });
    }
    return withLock(`sku:${id}`, async () => {
      const sku = getSkuRowOr404(id);
      if (sku.status !== 'preflight_passed') {
        auditComplete({
          action: 'sku.create', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: `创建请求被拒绝：当前状态 ${sku.status} 不允许创建`,
          details: { state: sku.status, expected: 'preflight_passed' },
        });
        throw new OfficialError(
          'STATE_CONFLICT',
          `当前状态「${store.DRAFT_STATUS_LABELS[sku.status] || sku.status}」不能创建；仅「预检通过」可创建`,
          { httpStatus: 409, details: { state: sku.status, expected: 'preflight_passed', sku_id: id } }
        );
      }
      const ctx = globalContext();
      const dgates = skuGatesFor(sku, ctx);
      let blockers = gates.blockersFromGates(dgates);
      if (blockers.length) {
        auditComplete({
          action: 'sku.create', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: `创建请求被阻断（${blockers.length} 个阻断）`,
          details: { blockers: blockers.map((b) => b.code), state: sku.status },
        });
        throw new OfficialError('GATE_BLOCKED', `创建请求被阻断：${blockers[0].message}`, {
          httpStatus: 403, details: { blockers, gates: dgates },
        });
      }
      // Re-validate against the current policy (blocked terms may have changed since preflight).
      const draft = normalizeDraftInput(sku.draft);
      const shop = store.getShopRow(db, draft.shop_user_name);
      const v = validateDraft(draft, { blockedTerms: ctx.settings.blocked_terms, shop });
      if (!v.passed) {
        const checkedAt = iso();
        const pf = { ...v, checked_at: checkedAt };
        store.updateSkuRow(db, id, {
          status: 'preflight_failed', preflight_json: JSON.stringify(pf),
          payload_json: JSON.stringify(v.payload), last_error: null, updated_at: checkedAt,
        });
        emit('official_sku_drafts', 'preflight.failed', id);
        const vBlockers = v.issues.map((it) => ({
          code: it.code, severity: 'blocker',
          message: `${it.path}: ${it.message}`, remedy: '修正后重新执行预检',
        }));
        auditComplete({
          action: 'sku.create', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: '创建请求被阻断：当前草稿校验未通过',
          details: { blockers: v.issues.map((i) => `${i.path}:${i.code}`), state: 'preflight_failed' },
        });
        throw new OfficialError('GATE_BLOCKED', '创建请求被阻断：草稿校验未通过，请修正后重新预检', {
          httpStatus: 403, details: { blockers: vBlockers, gates: dgates },
        });
      }
      const opId = store.newId();
      const startedMs = nowMs();
      const startedIso = new Date(startedMs).toISOString();
      const claimed = store.transitionSkuRow(db, id, 'preflight_passed', 'create_submitting', {
        live_operation_id: opId, last_error: null, updated_at: startedIso,
      });
      if (!claimed) {
        throw new OfficialError('STATE_CONFLICT', '草稿状态已变化，请刷新后重试', { httpStatus: 409, details: { sku_id: id } });
      }
      emit('official_sku_drafts', 'create.submitting', id);
      const op = auditBegin({
        operation_id: opId, action: 'sku.create', mode: 'live_write', entity_type: 'sku', entity_id: id,
        summary: '创建商品请求已发出，等待结果',
        details: { payload: v.payload, state: 'create_submitting' },
        created_at: startedIso, startedMs,
      });
      try {
        const data = await client.createProduct(v.payload);
        const pid = data && data.product_id;
        if (pid === undefined || pid === null || pid === '') {
          const doneIso = iso();
          store.updateSkuRow(db, id, {
            status: 'create_unknown',
            last_error: '上游返回 code=0 但缺少 product_id，结果未知，请执行对账',
            updated_at: doneIso,
          });
          auditFinish(op, {
            status: 'unknown',
            summary: '创建结果未知：上游未返回 product_id，请对账（禁止自动重试）',
            details: { payload: v.payload, state: 'create_unknown' },
          });
          emit('official_sku_drafts', 'create.unknown', id);
          throw new OfficialError('UPSTREAM_UNKNOWN', '创建结果未知：上游未返回 product_id，请执行读回对账', {
            httpStatus: 504, details: { state: 'create_unknown', sku_id: id, operation_id: opId },
          });
        }
        const productStatus = data.product_status != null ? Number(data.product_status) : 21;
        const doneIso = iso();
        store.updateSkuRow(db, id, {
          status: 'created',
          remote_product_id: String(pid),
          remote_product_status: Number.isFinite(productStatus) ? productStatus : 21,
          last_error: null,
          updated_at: doneIso,
        });
        auditFinish(op, {
          status: 'ok',
          summary: '创建请求已接受，待上架并读回核对',
          details: {
            payload: v.payload, remote_product_id: pid,
            remote_product_status: Number.isFinite(productStatus) ? productStatus : 21,
            result_status: 'created',
          },
        });
        emit('official_sku_drafts', 'create.accepted', id);
        const fresh = store.getSkuRow(db, id);
        const detail = buildSkuDetail(fresh);
        return {
          ...detail, status: 'created', remote_product_id: fresh.remote_product_id,
          remote_product_status: fresh.remote_product_status, operation_id: opId, next_step: 'publish_live',
        };
      } catch (err) {
        if (err instanceof OfficialError) throw err;
        const doneIso = iso();
        if (err instanceof UpstreamUnknownError) {
          store.updateSkuRow(db, id, { status: 'create_unknown', last_error: safeErrText(err), updated_at: doneIso });
          auditFinish(op, {
            status: 'unknown',
            summary: '创建请求结果未知，需对账（禁止自动重试）',
            details: { state: 'create_unknown', error: safeErrText(err) },
          });
          emit('official_sku_drafts', 'create.unknown', id);
          throw new OfficialError('UPSTREAM_UNKNOWN', '创建请求结果未知，请执行读回对账；不要重复创建', {
            httpStatus: 504,
            details: { state: 'create_unknown', sku_id: id, operation_id: opId, message: safeErrText(err) },
          });
        }
        if (err instanceof UpstreamError) {
          store.updateSkuRow(db, id, { status: 'failed', last_error: safeErrText(err), updated_at: doneIso });
          auditFinish(op, {
            status: 'failed', summary: '创建失败：上游明确返回错误',
            details: {
              state: 'failed', upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg,
              result_status: 'failed',
            },
          });
          emit('official_sku_drafts', 'create.failed', id);
          throw new OfficialError('UPSTREAM_ERROR', safeErrText(err), {
            httpStatus: 502,
            details: {
              state: 'failed', sku_id: id, operation_id: opId,
              upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg,
            },
          });
        }
        // Unexpected error after the network attempt: treat as unknown (never fake success).
        store.updateSkuRow(db, id, {
          status: 'create_unknown',
          last_error: `创建结果不确定：${safeErrText(err)}`, updated_at: doneIso,
        });
        auditFinish(op, {
          status: 'unknown', summary: '创建请求结果不确定，需对账（禁止自动重试）',
          details: { state: 'create_unknown', error: safeErrText(err) },
        });
        emit('official_sku_drafts', 'create.unknown', id);
        throw new OfficialError('UPSTREAM_UNKNOWN', '创建结果不确定，请执行读回对账', {
          httpStatus: 504, details: { state: 'create_unknown', sku_id: id, operation_id: opId },
        });
      }
    });
  }

  async function publishSkuLive(id, body = {}) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (src.confirmation !== 'LIVE_PUBLISH') {
      if (store.getSkuRow(db, id)) {
        auditComplete({
          action: 'sku.publish', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: '上架请求被拒绝：缺少确认短语 LIVE_PUBLISH',
          details: { reason: 'confirmation_required', expected: 'LIVE_PUBLISH' },
        });
      } else {
        throw new OfficialError('NOT_FOUND', `草稿 ${id} 不存在`, { httpStatus: 404 });
      }
      throw new OfficialError('CONFIRMATION_REQUIRED', '上架到闲管家需要确认短语 LIVE_PUBLISH', {
        httpStatus: 400, details: { expected: 'LIVE_PUBLISH' },
      });
    }
    return withLock(`sku:${id}`, async () => {
      const sku = getSkuRowOr404(id);
      if (sku.status !== 'created') {
        auditComplete({
          action: 'sku.publish', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: `上架请求被拒绝：当前状态 ${sku.status} 不允许上架`,
          details: { state: sku.status, expected: 'created' },
        });
        throw new OfficialError(
          'STATE_CONFLICT',
          `当前状态「${store.DRAFT_STATUS_LABELS[sku.status] || sku.status}」不能上架；仅「已创建（待上架）」可上架`,
          { httpStatus: 409, details: { state: sku.status, expected: 'created', sku_id: id } }
        );
      }
      const ctx = globalContext();
      const dgates = skuGatesFor(sku, ctx);
      const blockers = gates.blockersFromGates(dgates);
      if (blockers.length) {
        auditComplete({
          action: 'sku.publish', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: `上架请求被阻断（${blockers.length} 个阻断）`,
          details: { blockers: blockers.map((b) => b.code), state: sku.status },
        });
        throw new OfficialError('GATE_BLOCKED', `上架请求被阻断：${blockers[0].message}`, {
          httpStatus: 403, details: { blockers, gates: dgates },
        });
      }
      const draft = normalizeDraftInput(sku.draft);
      const shop = store.getShopRow(db, draft.shop_user_name);
      const v = validateDraft(draft, { blockedTerms: ctx.settings.blocked_terms, shop });
      if (!v.passed) {
        const vBlockers = v.issues.map((it) => ({
          code: it.code, severity: 'blocker',
          message: `${it.path}: ${it.message}`, remedy: '修正后重新执行预检',
        }));
        auditComplete({
          action: 'sku.publish', mode: 'live_write', status: 'blocked', entity_type: 'sku', entity_id: id,
          summary: '上架请求被阻断：当前草稿校验未通过',
          details: { blockers: v.issues.map((i) => `${i.path}:${i.code}`), state: sku.status },
        });
        throw new OfficialError('GATE_BLOCKED', '上架请求被阻断：草稿校验未通过', {
          httpStatus: 403, details: { blockers: vBlockers, gates: dgates },
        });
      }
      const opId = store.newId();
      const startedMs = nowMs();
      const startedIso = new Date(startedMs).toISOString();
      const claimed = store.transitionSkuRow(db, id, 'created', 'publish_submitting', {
        live_operation_id: opId, last_error: null, updated_at: startedIso,
      });
      if (!claimed) {
        throw new OfficialError('STATE_CONFLICT', '草稿状态已变化，请刷新后重试', { httpStatus: 409, details: { sku_id: id } });
      }
      emit('official_sku_drafts', 'publish.submitting', id);
      const op = auditBegin({
        operation_id: opId, action: 'sku.publish', mode: 'live_write', entity_type: 'sku', entity_id: id,
        summary: '上架请求已发出，等待结果',
        details: {
          payload: v.payload, remote_product_id: sku.remote_product_id,
          state: 'publish_submitting',
        },
        created_at: startedIso, startedMs,
      });
      const prevRemoteStatus = sku.remote_product_status;
      try {
        await client.publishProduct({
          product_id: sku.remote_product_id,
          user_name: [draft.shop_user_name],
        });
        const doneIso = iso();
        store.updateSkuRow(db, id, {
          status: 'publishing',
          remote_product_status: prevRemoteStatus == null ? 21 : prevRemoteStatus,
          last_error: null, updated_at: doneIso,
        });
        auditFinish(op, {
          status: 'ok',
          summary: '上架请求已接受，待读回核对',
          details: {
            payload: v.payload, remote_product_id: sku.remote_product_id,
            result_status: 'publishing',
          },
        });
        emit('official_sku_drafts', 'publish.accepted', id);
        const fresh = store.getSkuRow(db, id);
        const detail = buildSkuDetail(fresh);
        return {
          ...detail, status: 'publishing', remote_product_id: fresh.remote_product_id,
          remote_product_status: fresh.remote_product_status, operation_id: opId, next_step: 'reconcile',
        };
      } catch (err) {
        if (err instanceof OfficialError) throw err;
        const doneIso = iso();
        if (err instanceof UpstreamUnknownError) {
          // Could be accepted remotely: keep it in a non-publishable state; only readback resolves it.
          store.updateSkuRow(db, id, {
            status: 'publishing',
            last_error: `上架请求结果未知：${safeErrText(err)}`, updated_at: doneIso,
          });
          auditFinish(op, {
            status: 'unknown', summary: '上架请求结果未知，请读回核对（禁止重复上架）',
            details: { remote_product_id: sku.remote_product_id, state: 'publishing', error: safeErrText(err) },
          });
          emit('official_sku_drafts', 'publish.unknown', id);
          throw new OfficialError('UPSTREAM_UNKNOWN', '上架请求结果未知，请执行读回核对；不要重复上架', {
            httpStatus: 504,
            details: { state: 'publishing', sku_id: id, operation_id: opId, remote_product_id: sku.remote_product_id },
          });
        }
        if (err instanceof UpstreamError) {
          // Deterministic upstream error: revert to created so the operator can retry publish.
          store.updateSkuRow(db, id, { status: 'created', last_error: safeErrText(err), updated_at: doneIso });
          auditFinish(op, {
            status: 'failed', summary: '上架失败：上游明确返回错误，已回退到「已创建」',
            details: {
              remote_product_id: sku.remote_product_id, state: 'created',
              upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg,
            },
          });
          emit('official_sku_drafts', 'publish.failed', id);
          throw new OfficialError('UPSTREAM_ERROR', safeErrText(err), {
            httpStatus: 502,
            details: {
              state: 'created', sku_id: id, operation_id: opId,
              remote_product_id: sku.remote_product_id,
              upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg,
            },
          });
        }
        store.updateSkuRow(db, id, {
          status: 'publishing', last_error: `上架结果不确定：${safeErrText(err)}`, updated_at: doneIso,
        });
        auditFinish(op, {
          status: 'unknown', summary: '上架请求结果不确定，请读回核对（禁止重复上架）',
          details: { remote_product_id: sku.remote_product_id, state: 'publishing', error: safeErrText(err) },
        });
        emit('official_sku_drafts', 'publish.unknown', id);
        throw new OfficialError('UPSTREAM_UNKNOWN', '上架结果不确定，请执行读回核对', {
          httpStatus: 504, details: { state: 'publishing', sku_id: id, operation_id: opId },
        });
      }
    });
  }

  async function reconcileSku(id) {
    getSkuRowOr404(id);
    requireCredentials('sku.reconcile', 'live_read', 'sku', id);
    return withLock(`sku:${id}`, async () => {
      const cur = getSkuRowOr404(id);
      const startedAt = nowMs();
      const settings = store.getSettingsRow(db);
      const draft = normalizeDraftInput(cur.draft);
      let remoteId = cur.remote_product_id ? String(cur.remote_product_id) : null;
      let reconciledBy = remoteId ? 'remote_product_id' : null;
      let candidates = 0;

      if (!remoteId) {
        if (cur.status !== 'create_unknown') {
          auditComplete({
            action: 'sku.reconcile', mode: 'live_read', status: 'blocked', entity_type: 'sku', entity_id: id,
            summary: '读回核对被拒绝：草稿尚未进入可对账状态',
            details: { state: cur.status, expected: 'create_unknown' }, startedAt,
          });
          throw new OfficialError('STATE_CONFLICT', '草稿没有远端商品 ID，且不是「创建结果未知」状态，无需读回核对', {
            httpStatus: 409, details: { state: cur.status, sku_id: id },
          });
        }
        const outerId = String(draft.outer_id || '').trim();
        if (!outerId) {
          auditComplete({
            action: 'sku.reconcile', mode: 'live_read', status: 'blocked', entity_type: 'sku', entity_id: id,
            summary: '对账被拒绝：草稿缺少 outer_id', details: { state: cur.status, reason: 'outer_id_required' }, startedAt,
          });
          throw new OfficialError('OUTER_ID_REQUIRED', '创建结果未知且草稿缺少 outer_id，无法自动对账；请到闲管家后台人工核对', {
            httpStatus: 409, details: { state: 'create_unknown', sku_id: id },
          });
        }
        let products;
        try {
          products = await client.listProducts({ page_no: 1, page_size: 100 });
        } catch (err) {
          throw upstreamReadFailure({
            action: 'sku.reconcile', mode: 'live_read', entity_type: 'sku', entity_id: id,
            startedAt, err, context: { sku_id: id, phase: 'list_products', outer_id: outerId }, prefix: '对账查询商品列表',
          });
        }
        const list = Array.isArray(products) ? products : (Array.isArray(products && products.list) ? products.list : []);
        const matches = list.filter((p) => p && String(p.outer_id ?? '').trim() === outerId);
        candidates = matches.length;
        if (!matches.length) {
          auditComplete({
            action: 'sku.reconcile', mode: 'live_read', status: 'failed', entity_type: 'sku', entity_id: id,
            summary: '对账未找到 outer_id 匹配的商品，创建结果仍未知',
            details: { outer_id: outerId, searched: list.length }, startedAt,
          });
          throw new OfficialError('PRODUCT_NOT_FOUND', '未在最近商品中找到 outer_id 匹配的商品，创建结果仍未知；请人工核对闲管家后台', {
            httpStatus: 404, details: { state: 'create_unknown', outer_id: outerId, searched: list.length },
          });
        }
        matches.sort((a, b) => (Number(b.create_time || 0) - Number(a.create_time || 0))
          || String(b.product_id).localeCompare(String(a.product_id)));
        remoteId = String(matches[0].product_id);
        reconciledBy = 'outer_id';
      }

      let detail;
      try {
        detail = await client.getProduct(remoteId);
      } catch (err) {
        throw upstreamReadFailure({
          action: 'sku.reconcile', mode: 'live_read', entity_type: 'sku', entity_id: id,
          startedAt, err, context: { sku_id: id, remote_product_id: remoteId, phase: 'product_detail' }, prefix: '读回商品详情',
        });
      }
      const expectedSkuCount = Array.isArray(draft.sku_items) ? draft.sku_items.length : 0;
      const remoteSpecType = detail && detail.spec_type != null ? Number(detail.spec_type) : null;
      let remoteSkuItems = [];
      let skuListError = null;
      let skuListAttempted = false;
      if (expectedSkuCount >= 2 || remoteSpecType === 1) {
        skuListAttempted = true;
        try {
          const skuData = await client.listSkus([remoteId]);
          const list = Array.isArray(skuData) ? skuData : (Array.isArray(skuData && skuData.list) ? skuData.list : []);
          const entry = list.find((x) => String(x.product_id) === String(remoteId));
          remoteSkuItems = Array.isArray(entry && entry.sku_items) ? entry.sku_items : [];
        } catch (err) {
          if (err instanceof UpstreamUnknownError) {
            throw upstreamReadFailure({
              action: 'sku.reconcile', mode: 'live_read', entity_type: 'sku', entity_id: id,
              startedAt, err, context: { sku_id: id, remote_product_id: remoteId, phase: 'sku_list' }, prefix: '读回商品规格',
            });
          }
          // Deterministic sku-list failure (e.g. single-spec remote): surface as a diff, not a hard failure.
          skuListError = safeErrText(err);
          remoteSkuItems = null;
        }
      }

      const shop = store.getShopRow(db, draft.shop_user_name);
      const v = validateDraft(draft, { blockedTerms: settings.blocked_terms, shop });
      const expectedPrice = v.derived.price_cents;
      const expectedStock = v.derived.stock;
      const remoteTitle = detail.title != null
        ? String(detail.title)
        : String(detail.publish_shop && detail.publish_shop[0] ? detail.publish_shop[0].title ?? '' : '');
      const remotePrice = detail.price != null && Number.isFinite(Number(detail.price)) ? Number(detail.price) : null;
      const remoteStock = detail.stock != null && Number.isFinite(Number(detail.stock)) ? Number(detail.stock) : null;
      const remoteStatus = detail.product_status != null && Number.isFinite(Number(detail.product_status))
        ? Number(detail.product_status) : null;
      const diffs = [];
      if (String(draft.title).trim() !== remoteTitle.trim()) {
        diffs.push({ field: 'title', expected: draft.title, actual: remoteTitle });
      }
      if (expectedPrice != null && remotePrice !== expectedPrice) {
        diffs.push({ field: 'price_cents', expected: expectedPrice, actual: remotePrice });
      }
      if (expectedStock != null && remoteStock !== expectedStock) {
        diffs.push({ field: 'stock', expected: expectedStock, actual: remoteStock });
      }
      if (remoteSkuItems === null) {
        diffs.push({ field: 'sku_count', expected: expectedSkuCount, actual: null, message: `SKU 列表读取失败：${skuListError}` });
      } else if (remoteSkuItems.length !== expectedSkuCount) {
        diffs.push({ field: 'sku_count', expected: expectedSkuCount, actual: remoteSkuItems.length });
      }
      const matched = diffs.length === 0;
      let nextStatus;
      if (!matched) nextStatus = 'mismatch';
      else if (remoteStatus === 22) nextStatus = 'published';
      else if (remoteStatus === 21) nextStatus = cur.status === 'create_unknown' ? 'created' : 'publishing';
      else nextStatus = 'needs_attention';

      let lastError = null;
      if (nextStatus === 'mismatch') lastError = `读回不一致：${diffs.map((d) => d.field).join('、')}`;
      else if (nextStatus === 'needs_attention') lastError = `需人工处理：远程商品状态为 ${remoteStatus}`;

      const ts = iso();
      store.updateSkuRow(db, id, {
        status: nextStatus,
        remote_product_id: String(remoteId),
        remote_product_status: remoteStatus,
        last_error: lastError,
        updated_at: ts,
      });
      const remote = {
        product_id: Number.isSafeInteger(Number(remoteId)) ? Number(remoteId) : remoteId,
        title: remoteTitle,
        price: remotePrice,
        stock: remoteStock,
        product_status: remoteStatus,
        sku_count: remoteSkuItems === null ? null : remoteSkuItems.length,
        sku_items: remoteSkuItems === null ? [] : remoteSkuItems.map((it) => ({
          sku_id: it.sku_id ?? null, sku_text: it.sku_text ?? '', price: it.price ?? null,
          stock: it.stock ?? null, outer_id: it.outer_id ?? '',
        })),
      };
      auditComplete({
        action: 'sku.reconcile', mode: 'live_read', status: 'ok', entity_type: 'sku', entity_id: id,
        summary: `读回核对：${store.DRAFT_STATUS_LABELS[nextStatus] || nextStatus}${diffs.length ? `（${diffs.length} 项差异）` : ''}`,
        details: {
          remote_product_id: remote.product_id,
          remote_product_status: remoteStatus,
          status: nextStatus,
          matched,
          diffs,
          reconciled_by: reconciledBy,
          candidates_matched: candidates || undefined,
          sku_list_attempted: skuListAttempted,
          sku_list_error: skuListError || undefined,
          remote: { title: remoteTitle, price: remotePrice, stock: remoteStock, sku_count: remote.sku_count },
        },
        startedAt,
      });
      emit('official_sku_drafts', 'sku.reconciled', id);
      const fresh = store.getSkuRow(db, id);
      const detailOut = buildSkuDetail(fresh);
      return {
        ...detailOut,
        status: fresh.status,
        remote_product_id: fresh.remote_product_id,
        remote_product_status: fresh.remote_product_status,
        matched,
        diffs,
        remote,
        reconciled_by: reconciledBy,
        verified_at: ts,
      };
    });
  }

  /* ------------------------------ orders ------------------------------ */

  function publicOrder(order, fulfillment, cardsCount) {
    const f = fulfillment || {};
    return {
      ...order,
      state: f.state ?? null,
      fulfillment_state: f.state ?? null,
      state_label: store.FULFILLMENT_STATE_LABELS[f.state] || f.state || '',
      order_status_label: store.ORDER_STATUS_LABELS[order.order_status] || String(order.order_status),
      send_way: f.send_way ?? null,
      attempts: f.attempts ?? 0,
      last_error: f.last_error ?? null,
      last_operation_id: f.last_operation_id ?? null,
      last_accepted_at: f.last_accepted_at ?? null,
      last_reconciled_at: f.last_reconciled_at ?? null,
      remote_order_status: f.remote_order_status ?? null,
      updated_at: f.updated_at || order.synced_at || null,
      note: f.note ?? null,
      has_cards: (cardsCount || 0) > 0,
      cards_count: cardsCount || 0,
    };
  }

  function listOrders(query = {}) {
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const q = typeof query.q === 'string' ? query.q.trim() : '';
    const status = typeof query.status === 'string' ? query.status.trim() : '';
    const { rows, total } = store.listOrderRows(db, { status: status || undefined, q: q || undefined, limit, offset });
    const items = rows.map((r) => {
      const f = r.fulfillment || { state: 'ready', attempts: 0 };
      const cards = store.getCardsCache(db, r.order.order_no);
      return publicOrder(r.order, f, cards ? cards.count : 0);
    });
    return {
      items, total, limit, offset,
      counts: store.getOrderStateCounts(db),
      status: status || null, q: q || null,
    };
  }

  function getOrderDetail(orderNo) {
    const order = store.getOrderRow(db, orderNo);
    if (!order) {
      throw new OfficialError('NOT_FOUND', `订单 ${orderNo} 不存在（请先同步待发货订单）`, { httpStatus: 404 });
    }
    let fulfillment = store.getFulfillmentRow(db, orderNo);
    if (!fulfillment) {
      fulfillment = store.ensureFulfillmentRow(db, orderNo, initialStateForOrderStatus(order.order_status), iso());
    }
    const ctx = globalContext();
    const orderGates = gates.evaluateOrderGates({ order, fulfillment, globalGates: ctx.gates, nowMs: nowMs() });
    const blockers = gates.blockersFromGates(orderGates);
    const cardsCache = store.getCardsCache(db, orderNo);
    const cards = cardsCache || { count: 0, items: [], synced_at: null };
    const auditRows = store.listAuditForEntity(db, 'order', orderNo, 20);
    return {
      order: publicOrder(order, fulfillment, cards.count),
      fulfillment,
      state: fulfillment.state,
      state_label: store.FULFILLMENT_STATE_LABELS[fulfillment.state] || fulfillment.state,
      cards,
      gates: orderGates,
      blockers,
      ops: {
        can_preview: true,
        can_reconcile: !!ctx.credentials.configured,
        can_send: blockers.length === 0,
        send_blockers: blockers,
      },
      audit: auditRows,
      history: auditRows.map((r) => ({
        operation_id: r.operation_id, at: r.created_at, action: r.action,
        status: r.status, summary: r.summary,
      })),
      credentials: ctx.credentials,
      credential_status: ctx.credentials,
      policy: gates.policyInfo(ctx.settings),
    };
  }

  async function syncOrders(body = {}) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const rawScope = src.scope === undefined || src.scope === null || src.scope === '' ? 'awaiting' : String(src.scope);
    if (rawScope !== 'awaiting' && rawScope !== 'recent') {
      throw new OfficialError('VALIDATION_ERROR', 'scope 必须是 awaiting 或 recent', {
        httpStatus: 400, details: { field: 'scope', allowed: ['awaiting', 'recent'] },
      });
    }
    const pageNo = Math.min(Math.max(Number(src.page_no) || 1, 1), 100);
    const pageSize = Math.min(Math.max(Number(src.page_size) || 100, 1), 100);
    requireCredentials('order.sync', 'live_read', 'order', 'sync');
    const startedAt = nowMs();
    const payload = rawScope === 'awaiting'
      ? { order_status: 12, page_no: pageNo, page_size: pageSize }
      : { page_no: pageNo, page_size: pageSize };
    let data;
    try {
      data = await client.listOrders(payload);
    } catch (err) {
      throw upstreamReadFailure({
        action: 'order.sync', mode: 'live_read', entity_type: 'order', entity_id: 'sync',
        startedAt, err, context: { scope: rawScope, page_no: pageNo, page_size: pageSize }, prefix: '同步订单',
      });
    }
    const list = Array.isArray(data) ? data : (Array.isArray(data && data.list) ? data.list : []);
    const ts = iso();
    let created = 0;
    let updated = 0;
    let fulfillmentCreated = 0;
    let fetched = 0;
    for (const raw of list) {
      const order = extractRemoteOrder(raw);
      if (!order.order_no) continue;
      fetched++;
      order.synced_at = ts;
      const res = store.upsertOrderRow(db, order);
      if (res.created) created++; else updated++;
      const existing = store.getFulfillmentRow(db, order.order_no);
      if (!existing) {
        // New rows: awaiting -> ready; 21/22 -> delivered (stays on later syncs); others -> blocked.
        store.ensureFulfillmentRow(db, order.order_no, initialStateForOrderStatus(order.order_status), ts);
        fulfillmentCreated++;
      }
      // Existing fulfillment rows are never overwritten by sync (delivered stays, unknown stays unknown).
    }
    store.setSyncState(db, 'orders_synced_at', ts, ts);
    emit('official_orders', 'orders.synced', 'orders');
    emit('official_fulfillments', 'fulfillments.ensured', 'orders');
    auditComplete({
      action: 'order.sync', mode: 'live_read', status: 'ok', entity_type: 'order', entity_id: 'sync',
      summary: `同步订单（${rawScope === 'awaiting' ? '待发货' : '最近'}）：读取 ${fetched} 条`,
      details: {
        scope: rawScope, page_no: pageNo, page_size: pageSize,
        fetched, created, updated, fulfillment_created: fulfillmentCreated,
      },
      startedAt,
    });
    return {
      scope: rawScope, page_no: pageNo, page_size: pageSize,
      fetched, created, updated, fulfillment_created: fulfillmentCreated,
      total: fetched, synced_at: ts, last_sync: lastSync(),
      counts: store.getOrderStateCounts(db),
    };
  }

  function previewOrder(orderNo, body = {}) {
    const sw = validateSendWay(body);
    const order = store.getOrderRow(db, orderNo);
    if (!order) throw new OfficialError('NOT_FOUND', `订单 ${orderNo} 不存在（请先同步待发货订单）`, { httpStatus: 404 });
    let fulfillment = store.getFulfillmentRow(db, orderNo);
    if (!fulfillment) {
      fulfillment = store.ensureFulfillmentRow(db, orderNo, initialStateForOrderStatus(order.order_status), iso());
    }
    const startedAt = nowMs();
    const ctx = globalContext();
    const orderGates = gates.evaluateOrderGates({ order, fulfillment, globalGates: ctx.gates, nowMs: nowMs() });
    const blockers = gates.blockersFromGates(orderGates);
    const allowed = blockers.length === 0;
    const warning = sw === 1
      ? '仅更新订单状态，不会发送卡密（send_way=1）'
      : '发卡密并更新订单状态；若该卡密商品设置了发货声明，需买家确认后才会发送卡密（send_way=2）';
    auditComplete({
      action: 'order.preview', mode: 'preview', status: allowed ? 'ok' : 'blocked',
      entity_type: 'order', entity_id: orderNo,
      summary: `发货演练（send_way=${sw}）：${allowed ? '无阻断（演练不发送）' : `${blockers.length} 个阻断（演练不发送）`}`,
      details: { order_no: orderNo, send_way: sw, allowed, blockers: blockers.map((b) => b.code) },
      startedAt,
    });
    return {
      order_no: orderNo,
      send_way: sw,
      send_way_label: sw === 1 ? '仅更新订单状态' : '发卡密并更新状态',
      planned_request: {
        method: 'POST',
        path: '/api/open/trade/logistics/dummy/send',
        body: { order_no: orderNo, send_way: sw },
        live: false,
        note: '演练，不会发送',
      },
      blockers,
      gates: orderGates,
      allowed,
      confirmation_token: 'LIVE_SEND',
      warning,
      state: fulfillment.state,
      order_status: order.order_status,
      audit: true,
    };
  }

  async function sendOrder(orderNo, body = {}) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const sw = validateSendWay(src);
    if (src.confirmation !== 'LIVE_SEND') {
      if (store.getOrderRow(db, orderNo)) {
        auditComplete({
          action: 'order.send', mode: 'live_write', status: 'blocked', entity_type: 'order', entity_id: orderNo,
          summary: '发货请求被拒绝：缺少确认短语 LIVE_SEND',
          details: { order_no: orderNo, send_way: sw },
        });
      } else {
        throw new OfficialError('NOT_FOUND', `订单 ${orderNo} 不存在（请先同步待发货订单）`, { httpStatus: 404 });
      }
      throw new OfficialError('CONFIRMATION_REQUIRED', '发货需要确认短语 LIVE_SEND', {
        httpStatus: 400, details: { expected: 'LIVE_SEND' },
      });
    }
    return withLock(`order:${orderNo}`, async () => {
      const order = store.getOrderRow(db, orderNo);
      if (!order) throw new OfficialError('NOT_FOUND', `订单 ${orderNo} 不存在（请先同步待发货订单）`, { httpStatus: 404 });
      let fulfillment = store.getFulfillmentRow(db, orderNo);
      if (!fulfillment) {
        fulfillment = store.ensureFulfillmentRow(db, orderNo, initialStateForOrderStatus(order.order_status), iso());
      }
      const state = fulfillment.state;
      if (state !== 'ready' && state !== 'failed') {
        let msg;
        if (state === 'accepted') msg = '订单已提交发货，请先读回核对，不要重复发送';
        else if (state === 'unknown') msg = '上次发货结果未知，请先读回核对，禁止重复发送';
        else if (state === 'sending') msg = '订单发货请求正在发送中，请稍候后读回核对';
        else if (state === 'delivered') msg = '订单已读回确认，无需再次发送';
        else if (state === 'blocked') msg = '订单已阻塞，需人工核对；当前不可发货';
        else msg = '订单当前状态不允许发货，请先读回核对';
        auditComplete({
          action: 'order.send', mode: 'live_write', status: 'blocked', entity_type: 'order', entity_id: orderNo,
          summary: `发货请求被拒绝：${msg}`,
          details: { order_no: orderNo, send_way: sw },
        });
        throw new OfficialError('STATE_CONFLICT', msg, {
          httpStatus: 409, details: { state, order_no: orderNo, action: 'reconcile' },
        });
      }
      // Gates are re-evaluated on every live action.
      const ctx = globalContext();
      const ogates = gates.evaluateOrderGates({ order, fulfillment, globalGates: ctx.gates, nowMs: nowMs() });
      const blockers = gates.blockersFromGates(ogates);
      if (blockers.length) {
        auditComplete({
          action: 'order.send', mode: 'live_write', status: 'blocked', entity_type: 'order', entity_id: orderNo,
          summary: `发货请求被阻断（${blockers.length} 个阻断）`,
          details: { order_no: orderNo, send_way: sw },
        });
        throw new OfficialError('GATE_BLOCKED', `发货请求被阻断：${blockers[0].message}`, {
          httpStatus: 403, details: { blockers, gates: ogates },
        });
      }
      // Fresh read before sending: never trust cached status alone.
      const startedMs = nowMs();
      let fresh;
      try {
        fresh = await client.getOrder(orderNo);
      } catch (err) {
        // Fresh-read failure: nothing was sent. Keep the order.send audit details to
        // the PRD's minimal {order_no, send_way} shape; the failure reason is in summary.
        const unknown = err instanceof UpstreamUnknownError;
        auditComplete({
          // Nothing was sent, so the outcome is known (not sent): status failed (not cap-consuming).
          action: 'order.send', mode: 'live_write', status: 'failed',
          entity_type: 'order', entity_id: orderNo,
          summary: `发货前读单${unknown ? '结果未知（超时/网络异常）' : '失败'}，未发送：${safeErrText(err)}`,
          details: { order_no: orderNo, send_way: sw },
          startedAt: startedMs,
        });
        throw new OfficialError(
          unknown ? 'UPSTREAM_UNKNOWN' : 'UPSTREAM_ERROR',
          `发货前读单${unknown ? '结果未知' : '失败'}，未发送：${safeErrText(err)}`,
          {
            httpStatus: unknown ? 504 : 502,
            details: {
              order_no: orderNo, send_way: sw, sent: false, phase: 'fresh_read',
              state: fulfillment.state,
              ...(err instanceof UpstreamError ? { upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg } : {}),
            },
          }
        );
      }
      const freshFields = extractRemoteOrder(fresh);
      freshFields.synced_at = iso();
      store.upsertOrderRow(db, freshFields);
      const freshStatus = freshFields.order_status;
      const freshRefund = freshFields.refund_status;
      if (freshStatus !== 12 || freshRefund !== 0) {
        let nextState;
        let msg;
        if (freshStatus === 21 || freshStatus === 22) {
          nextState = 'delivered';
          msg = '订单已发货，无需发送';
        } else if (freshStatus === 12) {
          nextState = 'blocked';
          msg = `订单存在退款/售后状态（refund_status=${freshRefund}），不能发货`;
        } else {
          nextState = 'blocked';
          msg = `订单状态为 ${freshStatus}${store.ORDER_STATUS_LABELS[freshStatus] ? `（${store.ORDER_STATUS_LABELS[freshStatus]}）` : ''}，不是待发货，不能发送`;
        }
        const ts = iso();
        store.updateFulfillmentRow(db, orderNo, {
          state: nextState,
          remote_order_status: freshStatus,
          last_error: nextState === 'blocked' ? msg : null,
          note: nextState === 'delivered' ? '发货前读单确认已发货' : null,
          last_reconciled_at: null,
          updated_at: ts,
        });
        emit('official_fulfillments', 'order.send.blocked', orderNo);
        emit('official_orders', 'order.updated', orderNo);
        auditComplete({
          action: 'order.send', mode: 'live_write', status: 'blocked', entity_type: 'order', entity_id: orderNo,
          summary: `发货请求被阻断：${msg}（未发送）`,
          details: { order_no: orderNo, send_way: sw }, startedAt: startedMs,
        });
        throw new OfficialError('ORDER_NOT_SENDABLE', msg, {
          httpStatus: 409,
          details: {
            state: nextState, order_status: freshStatus, refund_status: freshRefund,
            sent: false, order_no: orderNo,
          },
        });
      }
      // Atomic transition ready/failed -> sending, then create the audit row BEFORE the network call.
      const opId = store.newId();
      const startedIso = new Date(startedMs).toISOString();
      const claimed = store.transitionFulfillmentRow(db, orderNo, ['ready', 'failed'], 'sending', {
        send_way: sw,
        attempts: Number(fulfillment.attempts || 0) + 1,
        last_operation_id: opId,
        last_error: null,
        note: null,
        remote_order_status: freshStatus,
        updated_at: startedIso,
      });
      if (!claimed) {
        auditComplete({
          action: 'order.send', mode: 'live_write', status: 'blocked', entity_type: 'order', entity_id: orderNo,
          summary: '发货请求被拒绝：状态已被并发修改',
          details: { order_no: orderNo, send_way: sw },
        });
        throw new OfficialError('STATE_CONFLICT', '订单状态已变化，请刷新后先读回核对', {
          httpStatus: 409, details: { order_no: orderNo, action: 'reconcile' },
        });
      }
      emit('official_fulfillments', 'order.send.submitting', orderNo);
      const op = auditBegin({
        operation_id: opId, action: 'order.send', mode: 'live_write', entity_type: 'order', entity_id: orderNo,
        summary: '发货请求已发出，等待结果',
        details: { order_no: orderNo, send_way: sw },
        created_at: startedIso, startedMs,
      });
      try {
        await client.dummySend(orderNo, sw);
        const ts = iso();
        store.updateFulfillmentRow(db, orderNo, {
          state: 'accepted',
          last_accepted_at: ts,
          last_error: null,
          note: null,
          updated_at: ts,
        });
        auditFinish(op, {
          status: 'ok',
          summary: '官方接口已接受，待读回核对',
          details: { order_no: orderNo, send_way: sw },
        });
        emit('official_fulfillments', 'order.send.accepted', orderNo);
        const detail = getOrderDetail(orderNo);
        return {
          ...detail,
          order_no: orderNo, state: 'accepted', send_way: sw,
          accepted: true, operation_id: opId, next_step: '读回核对',
        };
      } catch (err) {
        const ts = iso();
        if (err instanceof UpstreamUnknownError) {
          store.updateFulfillmentRow(db, orderNo, {
            state: 'unknown', last_error: safeErrText(err), note: null, updated_at: ts,
          });
          auditFinish(op, {
            status: 'unknown',
            summary: '发货请求结果未知，需读回核对（禁止自动重试）',
            details: { order_no: orderNo, send_way: sw },
          });
          emit('official_fulfillments', 'order.send.unknown', orderNo);
          throw new OfficialError('UPSTREAM_UNKNOWN', '发货请求结果未知，请执行读回核对；不要重复发送', {
            httpStatus: 504,
            details: { state: 'unknown', order_no: orderNo, operation_id: opId, sent: true, message: safeErrText(err) },
          });
        }
        if (err instanceof UpstreamError) {
          store.updateFulfillmentRow(db, orderNo, {
            state: 'failed', last_error: safeErrText(err), note: null, updated_at: ts,
          });
          auditFinish(op, {
            status: 'failed', summary: '发货失败：上游明确返回错误',
            details: { order_no: orderNo, send_way: sw },
          });
          emit('official_fulfillments', 'order.send.failed', orderNo);
          throw new OfficialError('UPSTREAM_ERROR', safeErrText(err), {
            httpStatus: 502,
            details: {
              state: 'failed', order_no: orderNo, operation_id: opId, sent: true,
              upstream_code: err.upstreamCode, upstream_msg: err.upstreamMsg,
            },
          });
        }
        store.updateFulfillmentRow(db, orderNo, {
          state: 'unknown', last_error: `发货结果不确定：${safeErrText(err)}`, note: null, updated_at: ts,
        });
        auditFinish(op, {
          status: 'unknown', summary: '发货请求结果不确定，需读回核对（禁止自动重试）',
          details: { order_no: orderNo, send_way: sw },
        });
        emit('official_fulfillments', 'order.send.unknown', orderNo);
        throw new OfficialError('UPSTREAM_UNKNOWN', '发货结果不确定，请执行读回核对', {
          httpStatus: 504, details: { state: 'unknown', order_no: orderNo, operation_id: opId, sent: true },
        });
      }
    });
  }

  async function reconcileOrder(orderNo) {
    const order = store.getOrderRow(db, orderNo);
    if (!order) throw new OfficialError('NOT_FOUND', `订单 ${orderNo} 不存在（请先同步待发货订单）`, { httpStatus: 404 });
    requireCredentials('order.reconcile', 'live_read', 'order', orderNo);
    let fulfillment = store.getFulfillmentRow(db, orderNo);
    if (!fulfillment) {
      fulfillment = store.ensureFulfillmentRow(db, orderNo, initialStateForOrderStatus(order.order_status), iso());
    }
    const startedAt = nowMs();
    let fresh;
    try {
      fresh = await client.getOrder(orderNo);
    } catch (err) {
      throw upstreamReadFailure({
        action: 'order.reconcile', mode: 'live_read', entity_type: 'order', entity_id: orderNo,
        startedAt, err, context: { order_no: orderNo }, prefix: '读回订单',
      });
    }
    const fields = extractRemoteOrder(fresh);
    fields.synced_at = iso();
    store.upsertOrderRow(db, fields);
    const status = fields.order_status;
    const refund = fields.refund_status;
    const prevState = fulfillment.state;
    let newState = prevState;
    let note = null;
    let lastError = null;
    let stillAwaiting = false;
    let cardError = null;
    let cards = store.getCardsCache(db, orderNo) || { count: 0, items: [], synced_at: null };
    const ts = iso();
    if (status === 21 || status === 22) {
      try {
        const cardData = await client.listOrderCards(orderNo);
        const rawList = Array.isArray(cardData) ? cardData : (Array.isArray(cardData && cardData.list) ? cardData.list : []);
        const masked = maskCards(rawList);
        store.saveCardsCache(db, orderNo, masked, ts);
        cards = { count: masked.count, items: masked.items, synced_at: ts };
        emit('official_order_cards_cache', 'cards.synced', orderNo);
      } catch (err) {
        // Card read is best effort: delivery is confirmed by order status; surface a warning.
        cardError = safeErrText(err);
        cards = store.getCardsCache(db, orderNo) || { count: 0, items: [], synced_at: null };
      }
      newState = 'delivered';
      note = status === 22 ? '订单已完成' : '订单已发货';
      store.updateFulfillmentRow(db, orderNo, {
        state: 'delivered', remote_order_status: status, last_reconciled_at: ts,
        last_error: null, note, updated_at: ts,
      });
    } else if (status === 12 && refund !== 0) {
      newState = 'blocked';
      lastError = `订单存在退款/售后状态（refund_status=${refund}），需人工核对`;
      store.updateFulfillmentRow(db, orderNo, {
        state: 'blocked', remote_order_status: status, last_reconciled_at: ts,
        last_error: lastError, note: null, updated_at: ts,
      });
    } else if (status === 12) {
      stillAwaiting = true;
      if (prevState === 'accepted') {
        newState = 'accepted';
        note = '已读回：仍未发货，等待确认';
      } else if (prevState === 'unknown' || prevState === 'sending') {
        newState = 'ready';
        note = '已对账：仍未发货';
        lastError = null;
      } else if (prevState === 'delivered') {
        newState = 'delivered';
        note = '已读回：远程仍为待发货（保留已读回确认状态，请人工核对）';
      } else {
        newState = prevState;
        note = '已读回：仍待发货';
      }
      store.updateFulfillmentRow(db, orderNo, {
        state: newState, remote_order_status: status, last_reconciled_at: ts,
        last_error: lastError, note, updated_at: ts,
      });
    } else {
      newState = 'blocked';
      lastError = `订单状态 ${status}${store.ORDER_STATUS_LABELS[status] ? `（${store.ORDER_STATUS_LABELS[status]}）` : ''}，需人工核对`;
      note = status === 23 ? '已退款，需人工核对' : status === 24 ? '已关闭，需人工核对' : null;
      store.updateFulfillmentRow(db, orderNo, {
        state: 'blocked', remote_order_status: status, last_reconciled_at: ts,
        last_error: lastError, note, updated_at: ts,
      });
    }
    emit('official_fulfillments', 'order.reconciled', orderNo);
    emit('official_orders', 'order.updated', orderNo);
    auditComplete({
      action: 'order.reconcile', mode: 'live_read', status: 'ok', entity_type: 'order', entity_id: orderNo,
      summary: `读回核对：${store.FULFILLMENT_STATE_LABELS[newState] || newState}${stillAwaiting ? '（仍未发货）' : ''}`,
      details: {
        order_no: orderNo, order_status: status, still_awaiting: stillAwaiting,
        cards_count: cards.count, ...(cardError ? { card_error: cardError } : {}),
        prev_state: prevState, state: newState,
      },
      startedAt,
    });
    const detail = getOrderDetail(orderNo);
    return {
      ...detail,
      order_no: orderNo,
      state: newState,
      order_status: status,
      refund_status: refund,
      still_awaiting: stillAwaiting,
      cards,
      ...(cardError ? { card_error: cardError } : {}),
      note,
      reconciled_at: ts,
    };
  }

  /* ------------------------------- audit ------------------------------- */

  function normalizeAuditBound(raw, isEnd) {
    if (raw === undefined || raw === null || raw === '') return null;
    const s = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return isEnd ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
    }
    const t = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
    if (!Number.isFinite(t)) {
      throw new OfficialError('VALIDATION_ERROR', `时间过滤参数不合法：${s.slice(0, 40)}`, {
        httpStatus: 400, details: { field: isEnd ? 'to' : 'from' },
      });
    }
    return new Date(t).toISOString();
  }

  function auditList(query = {}) {
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 1000);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const from = normalizeAuditBound(query.from, false);
    const to = normalizeAuditBound(query.to, true);
    const q = typeof query.q === 'string' ? query.q.trim() : '';
    return store.queryAudit(db, {
      action: query.action ? String(query.action).trim() : undefined,
      status: query.status ? String(query.status).trim() : undefined,
      mode: query.mode ? String(query.mode).trim() : undefined,
      q: q || undefined, from: from || undefined, to: to || undefined, limit, offset,
    });
  }

  function getAuditOperation(operationId) {
    return store.getAuditRowByOperationId(db, operationId);
  }

  function recoverInterruptedState() {
    const res = store.recoverInterruptedRows(db, iso());
    return res;
  }

  return {
    db, client, env,
    // lifecycle
    init: () => store.initOfficialSchema(db),
    recoverInterruptedState, initialRecovery: recovery,
    // reads
    getOverview, getSettings, getRisk, listSkus, getSku, listOrders, getOrderDetail,
    auditList, getAuditOperation,
    // settings writes
    patchSettings, armWrites, acknowledgePolicy, acknowledgePartner,
    // live reads / catalog
    connectTest, catalogCategories, catalogAttributes, syncOrders, reconcileSku, reconcileOrder,
    // sku writes
    createSku, updateSku, deleteSku, preflightSku, createSkuLive, publishSkuLive,
    // order writes
    previewOrder, sendOrder,
  };
}
