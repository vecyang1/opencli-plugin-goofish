/**
 * Pure server-side validation for Official Channel SKU drafts.
 * No I/O, no network, no DB access: validateDraft(draft, opts) can be tested standalone.
 *
 * Return shape:
 *   { passed, issues:[{path, code, message, severity:'blocker'}],
 *     warnings:[{path, code, message, severity:'warning'}],
 *     derived:{price_cents, stock}, payload }
 *
 * Enums/bounds are transcribed from the XianGuanjia Open API docs
 * (https://s.apifox.cn/3ac13d69-5a38-4536-ae9b-a54001854ef8/api-93586377.md).
 */

import { weightedLength } from './util.js';

export const ITEM_BIZ_TYPES = [2, 0, 10, 16, 19, 24, 26, 35, 40];
export const SP_BIZ_TYPES = [1, 2, 3, 8, 9, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 27, 28, 29, 30, 31, 33, 99];
export const STUFF_STATUSES = [100, -1, 99, 95, 90, 80, 70, 60, 50, 40, 30, 20, 10, 0];
export const EXPRESS_WAYS = [1, 2, 3, 5];
export const SERVICE_SUPPORTS = [
  'SDR', 'NFR', 'VNR', 'FD_10MS', 'FD_24HS', 'FD_48HS', 'FD_GPA', 'NFGC',
  'NFR_30D', 'RSI', 'F3P', 'RISK_30D', 'RISK_90D', 'YX_SELLER',
];
export const MAX_PRODUCT_PRICE_CENTS = 9999999900;
export const MAX_SINGLE_STOCK = 399960;
export const MAX_SKU_STOCK = 9999;
export const MAX_SKU_ROWS = 100;
export const MAX_IMAGES = 30;
export const MAX_SOURCE_URL_LENGTH = 2048;

/**
 * Hard-coded baseline blocked terms. Always applied; settings.blocked_terms is merged on top.
 * External contact solicitation is a blocker, never a warning.
 */
export const BASELINE_BLOCKED_TERMS = [
  'http://', 'https://', 'www.', '微信', '加我', 'vx', 'v信', 'QQ', '二维码', '扫码',
  '站外', '网盘', '链接',
];

export const EXTERNAL_CONTACT_BASELINE = BASELINE_BLOCKED_TERMS;

const HTML_TAG_RE = /<[^>]*>/;
const PLACEHOLDER_RE = /(placeholder|待补充|todo|请输入图片|图片url)/i;

/** Normalize an arbitrary request body into the canonical draft (no validation). */
export function normalizeDraftInput(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
  let serviceSupport = src.service_support;
  if (Array.isArray(serviceSupport)) serviceSupport = serviceSupport.filter(Boolean).join(',');
  const images = Array.isArray(src.images) ? src.images.slice(0, 200) : [];
  const channelPv = Array.isArray(src.channel_pv)
    ? src.channel_pv.slice(0, 200).map((it) => (it && typeof it === 'object' && !Array.isArray(it) ? { ...it } : it))
    : [];
  const skuItems = Array.isArray(src.sku_items)
    ? src.sku_items.slice(0, 300).map((it) => {
        if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
        const out = { ...it };
        if (out.price_cents === undefined && out.price !== undefined) out.price_cents = out.price;
        if (out.sku_text !== undefined) out.sku_text = typeof out.sku_text === 'string' ? out.sku_text.trim() : out.sku_text;
        if (out.outer_id !== undefined) out.outer_id = typeof out.outer_id === 'string' ? out.outer_id.trim() : out.outer_id;
        return out;
      })
    : [];
  return {
    title: src.title === undefined || src.title === null ? '' : src.title,
    content: src.content === undefined || src.content === null ? '' : src.content,
    shop_user_name: str(src.shop_user_name).trim(),
    channel_cat_id: str(src.channel_cat_id).trim(),
    item_biz_type: src.item_biz_type === undefined ? null : src.item_biz_type,
    sp_biz_type: src.sp_biz_type === undefined ? null : src.sp_biz_type,
    stuff_status: src.stuff_status === undefined || src.stuff_status === null ? 0 : src.stuff_status,
    express_way: src.express_way === undefined ? null : src.express_way,
    province: src.province === undefined ? null : src.province,
    city: src.city === undefined ? null : src.city,
    district: src.district === undefined ? null : src.district,
    outer_id: str(src.outer_id).trim(),
    // Internal reference only: shown in the local console, never sent to XianGuanjia.
    source_url: str(src.source_url).trim(),
    express_fee: src.express_fee === undefined || src.express_fee === null || src.express_fee === '' ? 0 : src.express_fee,
    service_support: str(serviceSupport).trim(),
    white_images: str(src.white_images).trim(),
    is_self_pickup: src.is_self_pickup === true,
    images,
    channel_pv: channelPv,
    sku_items: skuItems,
    price_cents: src.price_cents === undefined || src.price_cents === null || src.price_cents === '' ? null : src.price_cents,
    stock: src.stock === undefined || src.stock === null || src.stock === '' ? null : src.stock,
  };
}

export function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  // IPv4 literals
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  if (h.startsWith('::ffff:127.') || h.startsWith('::ffff:10.') || h.startsWith('::ffff:192.168.')) return true;
  return false;
}

function validateImageUrl(value) {
  if (typeof value !== 'string') return { ok: false, code: 'image_invalid_url', message: '图片必须是 URL 文本' };
  const s = value.trim();
  if (!s) return { ok: false, code: 'image_invalid_url', message: '图片 URL 不能为空' };
  if (PLACEHOLDER_RE.test(s)) return { ok: false, code: 'image_placeholder', message: '图片 URL 不能是占位文本' };
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, code: 'image_invalid_url', message: `图片地址不是合法 URL：${s.slice(0, 80)}` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, code: 'image_protocol', message: '图片地址必须是 http(s) 绝对 URL（禁止 file:/data: 等协议）' };
  }
  if (!u.hostname || isPrivateHostname(u.hostname)) {
    return { ok: false, code: 'image_private_host', message: `图片地址不能指向本机或内网主机：${u.hostname || '(空)'}` };
  }
  if (u.username || u.password) {
    return { ok: false, code: 'image_credentials', message: '图片地址不能携带用户名/密码' };
  }
  if (u.hostname.toLowerCase() === 'example.invalid') {
    return { ok: false, code: 'image_placeholder', message: '图片 URL 不能是占位域名' };
  }
  return { ok: true, url: s };
}

/**
 * Validate the optional internal "original SKU link".
 * This field is a local reference for operators: it is never copied into
 * product content or the XianGuanjia payload, so platform-side off-site
 * contact rules do not apply to it. Still restrict it to public http(s) URLs
 * to keep the stored value and the rendered anchor safe.
 */
export function validateSourceUrl(value) {
  if (value === undefined || value === null || value === '') return { ok: true, url: '' };
  if (typeof value !== 'string') {
    return { ok: false, code: 'source_url_invalid', message: '原始 SKU 链接必须是文本' };
  }
  const s = value.trim();
  if (!s) return { ok: true, url: '' };
  if (s.length > MAX_SOURCE_URL_LENGTH) {
    return { ok: false, code: 'source_url_too_long', message: `原始 SKU 链接最多 ${MAX_SOURCE_URL_LENGTH} 个字符` };
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, code: 'source_url_invalid', message: '原始 SKU 链接不是合法的 http(s) 绝对 URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, code: 'source_url_protocol', message: '原始 SKU 链接必须是 http(s) 绝对 URL（禁止 javascript:/file:/data: 等协议）' };
  }
  if (!u.hostname || isPrivateHostname(u.hostname)) {
    return { ok: false, code: 'source_url_private_host', message: `原始 SKU 链接不能指向本机或内网主机：${u.hostname || '(空)'}` };
  }
  if (u.username || u.password) {
    return { ok: false, code: 'source_url_credentials', message: '原始 SKU 链接不能携带用户名/密码' };
  }
  return { ok: true, url: s };
}

function addIssue(issues, path, code, message) {
  issues.push({ path, code, message, severity: 'blocker' });
}

function addWarning(warnings, path, code, message) {
  warnings.push({ path, code, message, severity: 'warning' });
}

/** Validate SKU text `规格:属性(;规格:属性)*`; segment name 1–4 chars, value 1–20 chars. */
export function validateSkuText(text) {
  if (typeof text !== 'string') return { valid: false, reason: '规格文本必须是字符串' };
  const raw = text.trim();
  if (!raw) return { valid: false, reason: '规格文本不能为空' };
  if (raw.includes('\n') || raw.includes('\r')) return { valid: false, reason: '规格文本不能包含换行' };
  const segments = raw.split(';');
  if (segments.length > 12) return { valid: false, reason: '规格段数过多（最多 12 段）' };
  for (const seg of segments) {
    if (!seg) return { valid: false, reason: '存在空的规格段（检查多余的分号）' };
    const idx = seg.indexOf(':');
    if (idx <= 0) return { valid: false, reason: `规格段必须为「规格:属性」：${seg.slice(0, 30)}` };
    const name = seg.slice(0, idx).trim();
    const value = seg.slice(idx + 1).trim();
    if (!name || !value) return { valid: false, reason: `规格或属性为空：${seg.slice(0, 30)}` };
    if ([...name].length > 4) return { valid: false, reason: `规格名称最多 4 个字：${name}` };
    if ([...value].length > 20) return { valid: false, reason: `规格属性最多 20 个字：${value.slice(0, 30)}` };
  }
  return { valid: true, normalized: raw };
}

function mergedBlockedTerms(extra) {
  const seen = new Set();
  const out = [];
  for (const t of [...BASELINE_BLOCKED_TERMS, ...(Array.isArray(extra) ? extra : [])]) {
    if (t === null || t === undefined) continue;
    const s = String(t).trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function findBlockedTerm(text, terms) {
  if (typeof text !== 'string' || !text) return null;
  const hay = text.toLowerCase();
  for (const term of terms) {
    if (hay.includes(term.toLowerCase())) return term;
  }
  return null;
}

/**
 * Build the documented create-product payload from canonical draft + derived values.
 * Note: per XianGuanjia Open API docs `express_way` lives inside each `publish_shop` item.
 */
export function buildPayload(draft, derived) {
  const d = normalizeDraftInput(draft);
  const price = derived && derived.price_cents != null ? derived.price_cents : d.price_cents;
  const stock = derived && derived.stock != null ? derived.stock : d.stock;
  const payload = {
    item_biz_type: d.item_biz_type,
    sp_biz_type: d.sp_biz_type,
    channel_cat_id: d.channel_cat_id,
  };
  if (Array.isArray(d.channel_pv) && d.channel_pv.length) payload.channel_pv = d.channel_pv;
  payload.price = price;
  payload.express_fee = d.express_fee;
  payload.stock = stock;
  if (d.outer_id) payload.outer_id = d.outer_id;
  payload.stuff_status = d.stuff_status;
  const shop = {
    user_name: d.shop_user_name,
    province: d.province,
    city: d.city,
    district: d.district,
    title: d.title,
    content: d.content,
    images: d.images,
    express_way: d.express_way,
  };
  if (d.service_support) shop.service_support = d.service_support;
  if (d.white_images) shop.white_images = d.white_images;
  if (d.is_self_pickup === true) shop.is_self_pickup = true;
  payload.publish_shop = [shop];
  if (Array.isArray(d.sku_items) && d.sku_items.length) {
    payload.sku_items = d.sku_items.map((it) => {
      const o = it && typeof it === 'object' ? it : {};
      const row = {
        sku_text: typeof o.sku_text === 'string' ? o.sku_text.trim() : o.sku_text,
        price: o.price_cents,
        stock: o.stock,
      };
      if (typeof o.outer_id === 'string' && o.outer_id.trim()) row.outer_id = o.outer_id.trim();
      return row;
    });
  }
  return payload;
}

/**
 * Validate a canonical draft. `options` = { blockedTerms?: string[], shop?: {is_trial?} }.
 * Pure function; never throws on malformed values.
 */
export function validateDraft(input, options = {}) {
  const draft = normalizeDraftInput(input);
  const issues = [];
  const warnings = [];
  const blocked = mergedBlockedTerms(options.blockedTerms);

  // ---- title ----
  if (typeof draft.title !== 'string') {
    addIssue(issues, 'title', 'title_required', '标题必须是文本');
  } else {
    if (draft.title !== draft.title.trim()) {
      addIssue(issues, 'title', 'title_whitespace', '标题首尾不能有空白字符');
    }
    const tLen = weightedLength(draft.title);
    if (tLen < 1 || tLen > 60) {
      addIssue(issues, 'title', 'title_length', `标题长度需为 1–60（中文按 2 字符计，当前 ${tLen}）`);
    } else if (tLen >= 56) {
      addWarning(warnings, 'title', 'title_near_limit', `标题接近 60 字符上限（当前 ${tLen}）`);
    }
    if (HTML_TAG_RE.test(draft.title)) {
      addIssue(issues, 'title', 'title_html', '标题不支持 HTML 标签');
    }
    const hit = findBlockedTerm(draft.title, blocked);
    if (hit) addIssue(issues, 'title', 'blocked_term', `标题包含站外导流/联系方式敏感词「${hit}」`);
  }

  // ---- content ----
  if (typeof draft.content !== 'string') {
    addIssue(issues, 'content', 'content_required', '描述必须是文本');
  } else {
    const cLen = weightedLength(draft.content);
    if (cLen < 5 || cLen > 5000) {
      addIssue(issues, 'content', 'content_length', `描述长度需为 5–5000（中文按 2 字符计，当前 ${cLen}）`);
    }
    if (HTML_TAG_RE.test(draft.content)) {
      addIssue(issues, 'content', 'content_html', '描述不支持 HTML 标签');
    }
    const hit = findBlockedTerm(draft.content, blocked);
    if (hit) addIssue(issues, 'content', 'blocked_term', `描述包含站外导流/联系方式敏感词「${hit}」`);
  }

  // ---- images ----
  if (!Array.isArray(draft.images) || draft.images.length === 0) {
    addIssue(issues, 'images', 'images_required', '至少需要 1 张商品图片');
  } else {
    if (draft.images.length > MAX_IMAGES) {
      addIssue(issues, 'images', 'images_too_many', `最多 ${MAX_IMAGES} 张图片（当前 ${draft.images.length}）`);
    }
    const seen = new Map();
    draft.images.forEach((img, i) => {
      const res = validateImageUrl(img);
      if (!res.ok) {
        addIssue(issues, `images[${i}]`, res.code, res.message);
        return;
      }
      if (seen.has(res.url)) {
        addIssue(issues, `images[${i}]`, 'image_duplicate', `图片地址重复（与第 ${seen.get(res.url) + 1} 张相同）`);
      } else {
        seen.set(res.url, i);
      }
    });
  }

  // ---- channel / enums / logistics ----
  if (typeof draft.channel_cat_id !== 'string' || !draft.channel_cat_id) {
    addIssue(issues, 'channel_cat_id', 'channel_cat_id_required', '类目 ID（channel_cat_id）不能为空');
  }
  if (!Number.isInteger(draft.item_biz_type) || !ITEM_BIZ_TYPES.includes(draft.item_biz_type)) {
    addIssue(issues, 'item_biz_type', 'invalid_item_biz_type', `商品类型需为文档枚举值：${ITEM_BIZ_TYPES.join('/')}`);
  }
  if (!Number.isInteger(draft.sp_biz_type) || !SP_BIZ_TYPES.includes(draft.sp_biz_type)) {
    addIssue(issues, 'sp_biz_type', 'invalid_sp_biz_type', '行业类型需为闲管家文档枚举值');
  }
  if (!Number.isInteger(draft.stuff_status) || !STUFF_STATUSES.includes(draft.stuff_status)) {
    addIssue(issues, 'stuff_status', 'invalid_stuff_status', `成色需为文档枚举值：${STUFF_STATUSES.join('/')}`);
  }
  if (!Number.isInteger(draft.express_way) || !EXPRESS_WAYS.includes(draft.express_way)) {
    addIssue(issues, 'express_way', 'invalid_express_way', '物流方式需为 1/2/3/5（1 包邮、2 按距离、3 统一运费、5 无需邮寄）');
  }
  if (!Number.isInteger(draft.express_fee) || draft.express_fee < 0 || draft.express_fee > MAX_PRODUCT_PRICE_CENTS) {
    addIssue(issues, 'express_fee', 'invalid_express_fee', '运费必须是非负整数（单位：分）');
  }
  if (draft.express_way === 5 && Number.isInteger(draft.express_fee) && draft.express_fee > 0) {
    addWarning(warnings, 'express_fee', 'express_fee_without_shipping', '无需邮寄（express_way=5）时运费通常应为 0');
  }
  if (draft.service_support) {
    const parts = draft.service_support.split(',').map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      if (!SERVICE_SUPPORTS.includes(p)) {
        addIssue(issues, 'service_support', 'invalid_service_support', `未知服务项：${p}`);
      }
    }
  }
  if (draft.white_images) {
    if (typeof draft.white_images !== 'string' || !/^https?:\/\//i.test(draft.white_images) || isPrivateHostname(safeHost(draft.white_images))) {
      addIssue(issues, 'white_images', 'invalid_white_images', '白底图 white_images 需为公开的 http(s) URL 字符串');
    }
  }

  // ---- location + shop ----
  for (const key of ['province', 'city', 'district']) {
    if (!Number.isInteger(draft[key]) || draft[key] <= 0) {
      addIssue(issues, key, `${key}_invalid`, '省/市/区需为大于 0 的数值区划代码');
    }
  }
  if (typeof draft.shop_user_name !== 'string' || !draft.shop_user_name.trim()) {
    addIssue(issues, 'shop_user_name', 'shop_required', '店铺（闲鱼会员名）不能为空');
  }
  if (draft.outer_id) {
    if (typeof draft.outer_id !== 'string') {
      addIssue(issues, 'outer_id', 'outer_id_invalid', '商家编码必须是文本');
    } else if (weightedLength(draft.outer_id) > 64) {
      addIssue(issues, 'outer_id', 'outer_id_too_long', '商家编码最多 64 字符（中文按 2 字符计）');
    }
    const hit = findBlockedTerm(draft.outer_id, blocked);
    if (hit) addIssue(issues, 'outer_id', 'blocked_term', `商家编码包含敏感词「${hit}」`);
  }
  if (draft.source_url) {
    const srcRes = validateSourceUrl(draft.source_url);
    if (!srcRes.ok) addIssue(issues, 'source_url', srcRes.code, srcRes.message);
  }

  // ---- channel_pv ----
  if (!Array.isArray(draft.channel_pv)) {
    addIssue(issues, 'channel_pv', 'channel_pv_invalid', 'channel_pv 必须是数组');
  } else {
    if (draft.channel_pv.length > 100) {
      addIssue(issues, 'channel_pv', 'channel_pv_too_many', 'channel_pv 最多 100 行');
    }
    draft.channel_pv.forEach((pv, i) => {
      if (!pv || typeof pv !== 'object' || Array.isArray(pv)) {
        addIssue(issues, `channel_pv[${i}]`, 'channel_pv_invalid', 'channel_pv 每行必须是对象');
        return;
      }
      for (const f of ['property_id', 'property_name', 'value_id', 'value_name']) {
        if (typeof pv[f] !== 'string' || !pv[f].trim()) {
          addIssue(issues, `channel_pv[${i}].${f}`, 'channel_pv_field_required', `类目属性 ${f} 不能为空`);
        }
      }
      for (const f of ['property_name', 'value_name']) {
        const hit = typeof pv[f] === 'string' ? findBlockedTerm(pv[f], blocked) : null;
        if (hit) addIssue(issues, `channel_pv[${i}].${f}`, 'blocked_term', `类目属性包含敏感词「${hit}」`);
      }
    });
    if (draft.channel_pv.length === 0) {
      addWarning(warnings, 'channel_pv', 'no_channel_pv', '未填写类目属性（channel_pv）；部分类目为必填，请以类目属性接口为准');
    }
  }

  // ---- SKU rows ----
  let derived = { price_cents: null, stock: null };
  if (!Array.isArray(draft.sku_items)) {
    addIssue(issues, 'sku_items', 'sku_items_invalid', 'sku_items 必须是数组（0 行表示单规格）');
  } else {
    const items = draft.sku_items;
    if (items.length === 1) {
      addIssue(issues, 'sku_items', 'sku_count_invalid', '恰好 1 行 SKU 无效：0 行表示单规格，多规格至少 2 行');
    } else if (items.length > MAX_SKU_ROWS) {
      addIssue(issues, 'sku_items', 'sku_count_too_many', `多规格最多 ${MAX_SKU_ROWS} 行（当前 ${items.length}）`);
    }
    const seenText = new Map();
    let validPrices = [];
    let validStocks = [];
    items.slice(0, MAX_SKU_ROWS + 1).forEach((it, i) => {
      const base = `sku_items[${i}]`;
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        addIssue(issues, base, 'sku_item_invalid', 'SKU 行必须是对象');
        return;
      }
      const textRes = validateSkuText(it.sku_text);
      if (!textRes.valid) {
        addIssue(issues, `${base}.sku_text`, 'sku_text_format', textRes.reason);
      } else {
        const norm = textRes.normalized;
        if (seenText.has(norm)) {
          addIssue(issues, `${base}.sku_text`, 'sku_text_duplicate', `SKU 规格重复（与第 ${seenText.get(norm) + 1} 行相同）`);
        } else {
          seenText.set(norm, i);
        }
        const hit = findBlockedTerm(norm, blocked);
        if (hit) addIssue(issues, `${base}.sku_text`, 'blocked_term', `SKU 规格包含敏感词「${hit}」`);
      }
      const p = it.price_cents;
      if (!Number.isInteger(p) || p < 1 || p > MAX_PRODUCT_PRICE_CENTS) {
        addIssue(issues, `${base}.price_cents`, 'sku_price_invalid', `SKU 价格需为 1–${MAX_PRODUCT_PRICE_CENTS} 的整数（单位：分）`);
      } else {
        validPrices.push(p);
      }
      const st = it.stock;
      if (!Number.isInteger(st) || st < 0 || st > MAX_SKU_STOCK) {
        addIssue(issues, `${base}.stock`, 'sku_stock_invalid', `SKU 库存需为 0–${MAX_SKU_STOCK} 的整数`);
      } else {
        validStocks.push(st);
      }
      if (it.outer_id !== undefined && it.outer_id !== null && it.outer_id !== '') {
        if (typeof it.outer_id !== 'string') {
          addIssue(issues, `${base}.outer_id`, 'sku_outer_id_invalid', 'SKU 商家编码必须是文本');
        } else if (weightedLength(it.outer_id) > 64) {
          addIssue(issues, `${base}.outer_id`, 'sku_outer_id_too_long', 'SKU 商家编码最多 64 字符（中文按 2 字符计）');
        }
        const hit = typeof it.outer_id === 'string' ? findBlockedTerm(it.outer_id, blocked) : null;
        if (hit) addIssue(issues, `${base}.outer_id`, 'blocked_term', `SKU 商家编码包含敏感词「${hit}」`);
      }
    });

    if (items.length >= 2) {
      // Multi-spec: derive base price = min SKU price; base stock = sum SKU stock.
      const prices = items.map((it) => (it && typeof it === 'object' ? it.price_cents : null)).filter((p) => Number.isInteger(p) && p >= 1);
      const stocks = items.map((it) => (it && typeof it === 'object' ? it.stock : null)).filter((s) => Number.isInteger(s) && s >= 0);
      const minPrice = prices.length ? Math.min(...prices) : null;
      const sumStock = stocks.length === items.length ? stocks.reduce((a, b) => a + b, 0) : null;
      derived = { price_cents: minPrice, stock: sumStock };
      if (sumStock !== null && sumStock === 0) {
        addIssue(issues, 'stock', 'stock_empty', '多规格总库存需大于 0');
      } else if (sumStock !== null && sumStock > MAX_SINGLE_STOCK) {
        addIssue(issues, 'stock', 'stock_invalid', `多规格总库存不能超过 ${MAX_SINGLE_STOCK}（当前 ${sumStock}）`);
      }
    } else if (items.length === 0) {
      // Single-spec: base price/stock are authoritative.
      const p = draft.price_cents;
      const st = draft.stock;
      const priceOk = Number.isInteger(p) && p >= 1 && p <= MAX_PRODUCT_PRICE_CENTS;
      const stockOk = Number.isInteger(st) && st >= 1 && st <= MAX_SINGLE_STOCK;
      if (!priceOk) {
        addIssue(issues, 'price_cents', 'price_invalid', `单规格售价需为 1–${MAX_PRODUCT_PRICE_CENTS} 的整数（单位：分）`);
      }
      if (!stockOk) {
        addIssue(issues, 'stock', 'stock_invalid', `单规格库存需为 1–${MAX_SINGLE_STOCK} 的整数`);
      }
      derived = {
        price_cents: Number.isInteger(p) ? p : null,
        stock: Number.isInteger(st) ? st : null,
      };
    }
  }

  // ---- warnings (not blockers) ----
  if (options.shop && options.shop.is_trial === true) {
    addWarning(warnings, 'shop_user_name', 'shop_trial', '当前店铺为试用版（is_trial），请确认授权与功能满足发布要求');
  }
  const virtualHint = /卡密|虚拟|自动发货|兑换码|激活码/.test(String(draft.content || ''))
    || String(draft.service_support || '').split(',').some((s) => s.trim().startsWith('FD_'));
  if (virtualHint) {
    addWarning(warnings, 'content', 'card_declaration_reminder', '虚拟/卡密类商品：请在闲管家后台配置发货声明；send_way=2 时买家未确认不会收到卡密');
  }

  const passed = issues.every((it) => it.severity !== 'blocker');
  const payload = buildPayload(draft, derived);
  return { passed, issues, warnings, derived, payload };
}

function safeHost(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}
