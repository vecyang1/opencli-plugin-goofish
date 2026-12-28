/**
 * XianGuanjia Open API client (documented endpoints only).
 *
 * Base: https://open.goofish.pro (fixed; never configurable through the UI).
 * Docs:  https://s.apifox.cn/3ac13d69-5a38-4536-ae9b-a54001854ef8/
 * Auth:  POST bodyString = JSON.stringify(payload) exactly as sent
 *        timestamp = floor(now/1000)
 *        bodyMd5 = md5(bodyString); sign = md5(`${appKey},${bodyMd5},${timestamp},${appSecret}`)
 *        URL = /path?appid=<appKey>&timestamp=<ts>&sign=<sign>; header Content-Type: application/json
 *
 * Nothing here logs or returns the signed URL. Credentials are resolved from
 * env only (`XIAN_GUANJIA_APP_KEY`, `XIAN_GUANJIA_APP_SECRET`), injected for tests.
 * A timeout / network / parse-uncertain outcome throws UpstreamUnknownError
 * (never an implied failure); an explicit HTTP/JSON error throws UpstreamError.
 */

import { createHash } from 'node:crypto';
import { resolveNowMs, truncate } from './util.js';

export const XGJ_BASE_URL = 'https://open.goofish.pro';
export const CREDENTIAL_ENV_NAMES = ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET'];
export const DEFAULT_TIMEOUT_MS = 15000;

export const SOLD_TYPE_LABELS = {
  11: '自动发货',
  12: '手动发货',
  21: '手动提卡',
  22: '手动标识已售',
};

export class UpstreamError extends Error {
  constructor(message, { upstreamCode = null, upstreamMsg = '', httpStatus = null } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.upstreamCode = upstreamCode;
    this.upstreamMsg = upstreamMsg;
    this.httpStatus = httpStatus;
  }
}

export class UpstreamUnknownError extends Error {
  constructor(message, { causeName = null } = {}) {
    super(message);
    this.name = 'UpstreamUnknownError';
    this.causeName = causeName;
  }
}

export function md5Hex(text) {
  return createHash('md5').update(String(text), 'utf8').digest('hex');
}

/**
 * Compute the XianGuanjia body signature.
 * Doc example (documentation dummy values):
 *   signBody('{"product_id":"219530767978565"}', {appKey:'203413189371893',
 *     appSecret:'<DOC_EXAMPLE_APP_SECRET>', timestamp:1636087298}).sign
 *   === 'c26c8a48809141f3dd80bd9b9ddb41ea'
 */
export function signBody(bodyString, { appKey, appSecret, timestamp } = {}) {
  const ts = Math.floor(Number(timestamp));
  const bodyMd5 = md5Hex(bodyString);
  const sign = md5Hex(`${appKey},${bodyMd5},${ts},${appSecret}`);
  return { bodyMd5, timestamp: ts, sign };
}

/** Resolve env-only credentials (never persisted, never logged). */
export function appCredentials(env = process.env) {
  const e = env || {};
  const appKey = typeof e.XIAN_GUANJIA_APP_KEY === 'string' ? e.XIAN_GUANJIA_APP_KEY.trim() : '';
  const appSecret = typeof e.XIAN_GUANJIA_APP_SECRET === 'string' ? e.XIAN_GUANJIA_APP_SECRET.trim() : '';
  const missing = [];
  if (!appKey) missing.push('XIAN_GUANJIA_APP_KEY');
  if (!appSecret) missing.push('XIAN_GUANJIA_APP_SECRET');
  return { appKey, appSecret, missing, configured: missing.length === 0 };
}

export function credentialStatus(env = process.env) {
  const c = appCredentials(env);
  return {
    configured: c.configured,
    source: c.configured ? 'env' : 'missing',
    missing: c.missing,
  };
}

const SENSITIVE_COMPACT_KEYS = new Set([
  'appsecret', 'appkey', 'appid', 'sign', 'secret', 'password', 'passwd', 'pwd',
  'cardpwd', 'cardpassword', 'cardno', 'cardnumber', 'receivername', 'receivermobile',
  'receiverphone', 'receiveraddress', 'address', 'phone', 'mobile', 'buyereid',
  'sellereid', 'buyernick', 'payno', 'authorization', 'cookie', 'token',
  'accesstoken', 'refreshtoken', 'idnumber', 'identitynumber',
]);

function isSensitiveKey(key) {
  const compact = String(key).toLowerCase().replace(/[_\-\s]/g, '');
  if (SENSITIVE_COMPACT_KEYS.has(compact)) return true;
  if (compact.endsWith('secret') || compact.endsWith('password') || compact.endsWith('pwd') || compact.endsWith('token')) return true;
  return false;
}

function redactString(s) {
  let out = String(s);
  // Strip query strings from any URL-ish text (signed URLs carry appid/sign/timestamp).
  out = out.replace(/https?:\/\/[^\s"']+/g, (m) => {
    const q = m.indexOf('?');
    return q >= 0 ? m.slice(0, q) + '?[REDACTED]' : m;
  });
  // Mask phone-number-like digit runs and long identity-like numbers.
  out = out.replace(/\b1[3-9]\d{9}\b/g, '[REDACTED_PHONE]');
  out = out.replace(/\b\d{17}[\dXx]\b/g, '[REDACTED_ID]');
  if (out.length > 4000) out = out.slice(0, 4000) + '…';
  return out;
}

/**
 * Deep-redact an arbitrary value before it is written to the audit ledger or
 * any log. Removes credentials, signatures, card data and contact/PII fields.
 * Returns a JSON-safe clone; never mutates the input.
 */
export function redactForAudit(value, _depth = 0, _seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function') return undefined;
  if (value instanceof Date) return value.toISOString();
  if (_depth > 8) return '[TRUNCATED]';
  if (typeof value === 'object') {
    if (_seen.has(value)) return '[CIRCULAR]';
    _seen.add(value);
    let out;
    if (Array.isArray(value)) {
      out = value.map((v) => redactForAudit(v, _depth + 1, _seen));
    } else {
      out = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (isSensitiveKey(k)) out[k] = '[REDACTED]';
        else out[k] = redactForAudit(v, _depth + 1, _seen);
      }
    }
    _seen.delete(value);
    return out;
  }
  return String(value);
}

/** Mask only the last 4 characters of a card number. */
export function maskCardNo(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (!s) return '***';
  if (s.length <= 4) return '***' + s;
  return '***' + s.slice(-4);
}

/**
 * Convert raw `/api/open/order/kam/list` cards into a masked summary.
 * Raw card_no / card_pwd never leave this function.
 */
export function maskCards(rawCards) {
  const list = Array.isArray(rawCards) ? rawCards : [];
  const items = list.map((c) => {
    const soldType = c && c.sold_type != null ? Number(c.sold_type) : null;
    return {
      card_no_masked: maskCardNo(c ? c.card_no : ''),
      card_pwd_masked: '***',
      sold_type: soldType,
      sold_type_label: SOLD_TYPE_LABELS[soldType] || '未知',
    };
  });
  return { count: items.length, items };
}

function wireId(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  return v;
}

function compactObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Create a client with injectable dependencies for tests/E2E.
 * @param {{fetchImpl?: Function, now?: Function|number|Date, env?: object, timeoutMs?: number}} deps
 */
export function createXianGuanjiaClient({ fetchImpl, now, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const getFetch = () => (typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch);
  const getEnv = () => env || process.env;
  const nowMs = () => resolveNowMs(now);
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;

  async function request(path, payload = {}) {
    const creds = appCredentials(getEnv());
    if (!creds.configured) {
      // Guard: never touch the network without env credentials.
      throw new UpstreamError(`官方通道凭据未配置（缺少 ${creds.missing.join(', ')}）`, {
        upstreamCode: 'CREDENTIALS_MISSING', upstreamMsg: 'missing env credentials', httpStatus: null,
      });
    }
    const bodyString = JSON.stringify(payload ?? {});
    const timestamp = Math.floor(nowMs() / 1000);
    const { sign } = signBody(bodyString, { appKey: creds.appKey, appSecret: creds.appSecret, timestamp });
    const url = `${XGJ_BASE_URL}${path}?appid=${encodeURIComponent(creds.appKey)}&timestamp=${timestamp}&sign=${sign}`;
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyString,
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      try { init.signal = AbortSignal.timeout(timeout); } catch { /* ignore */ }
    }
    let res;
    try {
      const f = getFetch();
      if (typeof f !== 'function') throw new Error('fetch is not available');
      res = await f(url, init);
    } catch (err) {
      throw new UpstreamUnknownError(`上游请求超时或网络异常（${path}）`, { causeName: err?.name || 'Error' });
    }
    let json;
    try {
      if (res && typeof res.text === 'function') {
        const text = await res.text();
        json = text ? JSON.parse(text) : {};
      } else if (res && typeof res.json === 'function') {
        json = await res.json();
      } else {
        throw new Error('unexpected response object');
      }
    } catch (err) {
      if (err instanceof UpstreamUnknownError) throw err;
      throw new UpstreamUnknownError(`上游响应无法解析（${path}）`, { causeName: err?.name || 'ParseError' });
    }
    const httpOk = typeof res?.ok === 'boolean' ? res.ok : (res?.status == null || (res.status >= 200 && res.status < 300));
    if (!httpOk) {
      const status = res?.status ?? 0;
      const um = typeof json?.msg === 'string' ? truncate(json.msg, 300) : '';
      throw new UpstreamError(`上游接口返回 HTTP ${status}（${path}）`, {
        upstreamCode: json?.code ?? status, upstreamMsg: um, httpStatus: status,
      });
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new UpstreamUnknownError(`上游响应结构异常（${path}）`);
    }
    if (Number(json.code) !== 0) {
      const um = json.msg == null ? '' : truncate(String(json.msg), 300);
      throw new UpstreamError(`上游接口错误（${json.code ?? 'unknown'}）${um ? '：' + um : ''}`, {
        upstreamCode: json.code ?? null, upstreamMsg: um, httpStatus: res?.status ?? 200,
      });
    }
    return json.data === undefined || json.data === null ? {} : json.data;
  }

  return {
    baseUrl: XGJ_BASE_URL,
    hasCredentials: () => appCredentials(getEnv()).configured,
    credentialStatus: () => credentialStatus(getEnv()),
    request,

    // --- user ---
    listShops() {
      return request('/api/open/user/authorize/list', {});
    },

    // --- product ---
    listProducts({ page_no = 1, page_size = 50, create_time, update_time, product_status, sale_status } = {}) {
      return request('/api/open/product/list', compactObject({
        page_no, page_size, create_time, update_time, product_status, sale_status,
      }));
    },
    getProduct(product_id) {
      return request('/api/open/product/detail', { product_id: wireId(product_id) });
    },
    listSkus(product_ids) {
      let ids;
      if (Array.isArray(product_ids)) ids = product_ids;
      else if (product_ids && typeof product_ids === 'object' && 'product_id' in product_ids) {
        ids = Array.isArray(product_ids.product_id) ? product_ids.product_id : [product_ids.product_id];
      } else ids = [product_ids];
      // Docs: /api/open/product/sku/list body is {product_id: [int, ...]} (array).
      return request('/api/open/product/sku/list', { product_id: ids.map(wireId) });
    },
    createProduct(payload) {
      return request('/api/open/product/create', payload ?? {});
    },
    publishProduct({ product_id, user_name, specify_publish_time, notify_url } = {}) {
      const names = Array.isArray(user_name) ? user_name : [user_name];
      return request('/api/open/product/publish', compactObject({
        product_id: wireId(product_id),
        user_name: names.filter((n) => n !== undefined && n !== null && n !== ''),
        specify_publish_time,
        notify_url,
      }));
    },
    listCategories({ item_biz_type, sp_biz_type } = {}) {
      return request('/api/open/product/category/list', compactObject({ item_biz_type, sp_biz_type }));
    },
    listAttributes({ item_biz_type, sp_biz_type, channel_cat_id, sub_property_id } = {}) {
      return request('/api/open/product/pv/list', compactObject({
        item_biz_type, sp_biz_type, channel_cat_id,
        sub_property_id: sub_property_id === undefined ? '' : sub_property_id,
      }));
    },

    // --- order ---
    listOrders(payload = {}) {
      const allowed = ['authorize_id', 'order_status', 'refund_status', 'order_time', 'pay_time',
        'consign_time', 'confirm_time', 'refund_time', 'update_time', 'page_no', 'page_size'];
      const body = {};
      for (const k of allowed) if (payload[k] !== undefined) body[k] = payload[k];
      return request('/api/open/order/list', body);
    },
    getOrder(order_no) {
      return request('/api/open/order/detail', { order_no: String(order_no) });
    },
    listOrderCards(order_no) {
      return request('/api/open/order/kam/list', { order_no: String(order_no) });
    },
    dummySend(order_no, send_way) {
      return request('/api/open/trade/logistics/dummy/send', {
        order_no: String(order_no), send_way: Number(send_way),
      });
    },
  };
}
