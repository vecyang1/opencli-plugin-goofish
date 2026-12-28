/**
 * Single shared gate engine for the Official Channel Console.
 *
 * The risk page, overview, draft detail, order detail, and every live write
 * handler call these functions; gate logic is never duplicated in the UI.
 *
 * Gate object: { scope:'live_any'|'live_sku'|'live_fulfill', code, ok, message, remedy? }
 * Blocker:     { code, severity:'blocker'|'warning'|'info', message, remedy }
 */

import { CURRENT_POLICY_VERSION, ORDER_STATUS_LABELS, FULFILLMENT_STATE_LABELS } from './store.js';

export function policyInfo(settings) {
  const ackVersion = settings?.policy_ack_version || null;
  const ackAt = settings?.policy_ack_at || null;
  const acknowledged = ackVersion === CURRENT_POLICY_VERSION && !!ackAt;
  return {
    current_version: CURRENT_POLICY_VERSION,
    acknowledged,
    stale: !!ackVersion && ackVersion !== CURRENT_POLICY_VERSION,
    ack_version: ackVersion,
    ack_at: ackAt,
  };
}

export function partnerExpiry(settings, nowMs) {
  const expires = settings?.partner_authorization_expires_at || null;
  if (!expires) return { expires_at: null, expired: false, days_left: null };
  const t = Date.parse(expires);
  if (!Number.isFinite(t)) return { expires_at: expires, expired: true, days_left: null };
  const daysLeft = Math.floor((t - nowMs) / 86400000);
  return { expires_at: expires, expired: t <= nowMs, days_left: daysLeft };
}

function gate(scope, code, ok, message, remedy) {
  return remedy ? { scope, code, ok, message, remedy } : { scope, code, ok, message };
}

/** Global gates evaluated for overview / risk / live writes. */
export function evaluateGlobalGates({ settings, credentials, unknownFulfillments = 0, usage = { publish_used: 0, delivery_used: 0 }, nowMs = Date.now() } = {}) {
  const gates = [];
  const creds = credentials || { configured: false, missing: ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET'] };
  gates.push(gate(
    'live_any', 'credentials_missing', !!creds.configured,
    creds.configured ? '官方通道凭据已配置（来源：env）' : `缺少环境变量：${(creds.missing || []).join('、')}`,
    creds.configured ? undefined : '在启动服务的进程中设置 XIAN_GUANJIA_APP_KEY 与 XIAN_GUANJIA_APP_SECRET 后重启服务（凭据只从 env 读取）'
  ));
  gates.push(gate(
    'live_any', 'writes_disarmed', !!settings.live_writes_armed,
    settings.live_writes_armed ? 'live 写入已启用' : 'live 写入未启用（安全默认）',
    settings.live_writes_armed ? undefined : '在风险中心输入确认短语 ARM LIVE WRITES 并启用 live 写入'
  ));
  const policy = policyInfo(settings);
  gates.push(gate(
    'live_any', 'policy_unacknowledged', policy.acknowledged,
    policy.acknowledged ? `平台规则已确认（版本 ${CURRENT_POLICY_VERSION}）`
      : policy.stale ? `平台规则确认版本已过期（已确认 ${policy.ack_version}，当前 ${CURRENT_POLICY_VERSION}）`
        : '平台规则尚未确认',
    policy.acknowledged ? undefined : `阅读平台规则并确认当前版本 ${CURRENT_POLICY_VERSION}`
  ));
  gates.push(gate(
    'live_any', 'partner_authorization_unconfirmed', !!settings.partner_authorization_confirmed,
    settings.partner_authorization_confirmed ? '合作授权已由操作者书面核实确认' : '合作授权尚未核实确认',
    settings.partner_authorization_confirmed ? undefined : '书面确认合作授权范围后，在风险中心勾选「确认合作授权已核实」'
  ));
  const ex = partnerExpiry(settings, nowMs);
  gates.push(gate(
    'live_any', 'partner_authorization_expired', !ex.expired,
    ex.expired ? `合作授权确认已过期（${ex.expires_at}）` : (ex.expires_at ? `合作授权有效期至 ${ex.expires_at}` : '未设置合作授权到期时间'),
    ex.expired ? '重新核实合作授权并更新有效期（expires_at）' : undefined
  ));
  gates.push(gate(
    'live_any', 'unknown_fulfillments_pending', unknownFulfillments === 0,
    unknownFulfillments === 0 ? '无发货结果未知的订单' : `有 ${unknownFulfillments} 笔订单发货结果未知，需先读回核对`,
    unknownFulfillments === 0 ? undefined : '到「订单履约」对状态为「未知需对账」的订单执行「读回核对」'
  ));

  const pubCap = settings.daily_publish_cap;
  const pubUsed = usage.publish_used || 0;
  gates.push(gate(
    'live_sku', 'publish_cap_reached', pubUsed < pubCap,
    pubUsed < pubCap ? `今日发布额度 ${pubUsed}/${pubCap}` : `今日发布额度已用尽（${pubUsed}/${pubCap}）`,
    pubUsed < pubCap ? undefined : '等待次日（服务器本地时间）或由操作者调高 daily_publish_cap'
  ));
  const delCap = settings.daily_delivery_cap;
  const delUsed = usage.delivery_used || 0;
  gates.push(gate(
    'live_fulfill', 'delivery_cap_reached', delUsed < delCap,
    delUsed < delCap ? `今日发货额度 ${delUsed}/${delCap}` : `今日发货额度已用尽（${delUsed}/${delCap}）`,
    delUsed < delCap ? undefined : '等待次日（服务器本地时间）或由操作者调高 daily_delivery_cap'
  ));
  return gates;
}

function filterForScope(globalGates, scope) {
  return (globalGates || []).filter((g) => g.scope === 'live_any' || g.scope === scope);
}

/**
 * Per-draft gates (scope live_sku): global live_any + publish cap + preflight
 * + category/shop allowlists. `preflight` = parsed preflight_json or null.
 */
export function evaluateDraftGates({ sku, settings, globalGates, nowMs = Date.now() } = {}) {
  const gates = filterForScope(globalGates, 'live_sku').map((g) => ({ ...g }));
  const preflight = sku?.preflight || null;
  const draft = sku?.draft || {};
  gates.push(gate(
    'live_sku', 'preflight_required', !!preflight,
    preflight ? '已执行本地预检' : '尚未执行本地预检',
    preflight ? undefined : '先点击「预检」并通过全部阻断项'
  ));
  gates.push(gate(
    'live_sku', 'preflight_failed', !(preflight && preflight.passed === false),
    preflight && preflight.passed === false ? `最近一次预检未通过（${(preflight.issues || []).length} 个阻断）` : '最近一次预检无阻断',
    preflight && preflight.passed === false ? '修正预检问题后重新执行预检' : undefined
  ));
  const allowedCats = Array.isArray(settings?.allowed_categories) ? settings.allowed_categories : [];
  const catId = String(draft.channel_cat_id || '').trim();
  const catOk = !!catId && allowedCats.includes(catId);
  gates.push(gate(
    'live_sku', 'category_not_allowlisted', catOk,
    catOk ? '类目在允许清单内' : `类目 ${catId || '(空)'} 不在允许清单内`,
    catOk ? undefined : '在风险中心「控制参数」的 allowed_categories 中添加该类目 ID'
  ));
  const allowedShopsList = Array.isArray(settings?.allowed_shops) ? settings.allowed_shops : [];
  const shopName = String(draft.shop_user_name || '').trim();
  const shopOk = !!shopName && allowedShopsList.includes(shopName);
  gates.push(gate(
    'live_sku', 'shop_not_allowlisted', shopOk,
    shopOk ? '店铺在允许清单内' : `店铺 ${shopName || '(空)'} 不在允许清单内`,
    shopOk ? undefined : '在风险中心「控制参数」的 allowed_shops 中添加该店铺 user_name'
  ));
  return gates;
}

/**
 * Per-order gates (scope live_fulfill): global live_any + delivery cap
 * + order_status/refund + local state precondition + fresh-read reminder.
 */
export function evaluateOrderGates({ order, fulfillment, globalGates, nowMs = Date.now() } = {}) {
  const gates = filterForScope(globalGates, 'live_fulfill').map((g) => ({ ...g }));
  const orderStatus = order ? Number(order.order_status) : null;
  const awaiting = orderStatus === 12;
  gates.push(gate(
    'live_fulfill', 'order_not_awaiting_shipment', awaiting,
    awaiting ? '订单状态为待发货（12）'
      : order ? `订单状态为 ${orderStatus}${ORDER_STATUS_LABELS[orderStatus] ? `（${ORDER_STATUS_LABELS[orderStatus]}）` : ''}，不是待发货`
        : '缺少订单缓存，请先同步订单',
    awaiting ? undefined : '先执行「同步/对账」刷新订单状态；非待发货订单不能发货'
  ));
  const refund = order ? Number(order.refund_status ?? 0) : 0;
  const refundOk = refund === 0;
  gates.push(gate(
    'live_fulfill', 'refund_not_zero', refundOk,
    refundOk ? '无退款/售后标记（refund_status=0）' : `订单存在退款/售后状态（refund_status=${refund}）`,
    refundOk ? undefined : '人工核对退款/售后状态后再处理'
  ));
  const state = fulfillment?.state ?? null;
  const sendable = state === 'ready' || state === 'failed';
  let stateMsg = '订单本地状态可发货（待发货/发送失败）';
  if (!sendable) {
    if (state === 'accepted') stateMsg = '官方接口已接受发货，请先「读回核对」';
    else if (state === 'unknown') stateMsg = '发货结果未知，必须先「读回核对」，不会自动重试';
    else if (state === 'sending') stateMsg = '发货请求正在发送中，请稍候后读回核对';
    else if (state === 'delivered') stateMsg = '订单已读回确认，无需再次发货';
    else if (state === 'blocked') stateMsg = '订单已阻塞，需人工核对';
    else stateMsg = `当前本地状态 ${state || '未知'} 不允许发货`;
  }
  gates.push(gate(
    'live_fulfill', 'order_state_not_sendable', sendable, stateMsg,
    sendable ? undefined : '先执行「同步/对账」读回确认状态'
  ));
  gates.push(gate(
    'live_fulfill', 'fresh_state_required', !!order,
    order ? '发货前服务器将强制重新读取订单详情并校验状态 12 与退款状态'
      : '缺少订单缓存；发货前需要先同步订单',
    order ? undefined : '先执行「同步/对账」缓存订单'
  ));
  return gates;
}

/** Convert failed gates into the blocker list shown by the UI. */
export function blockersFromGates(gates) {
  const out = [];
  const seen = new Set();
  for (const g of gates || []) {
    if (g.ok) continue;
    if (seen.has(g.code)) continue;
    seen.add(g.code);
    out.push({
      code: g.code,
      severity: 'blocker',
      message: g.message,
      remedy: g.remedy || '解决阻断项后再重试',
    });
  }
  return out;
}

/**
 * Risk center payload pieces: gates, blockers, warnings, readiness.
 */
export function buildRisk({ settings, credentials, shops = [], unknownFulfillments = 0, usage, nowMs = Date.now(), counts = {} } = {}) {
  const globalGates = evaluateGlobalGates({ settings, credentials, unknownFulfillments, usage, nowMs });
  const policy = policyInfo(settings);
  const exp = partnerExpiry(settings, nowMs);
  const publishCap = {
    used: usage?.publish_used || 0,
    cap: settings.daily_publish_cap,
    remaining: Math.max(0, settings.daily_publish_cap - (usage?.publish_used || 0)),
    reached: (usage?.publish_used || 0) >= settings.daily_publish_cap,
  };
  const deliveryCap = {
    used: usage?.delivery_used || 0,
    cap: settings.daily_delivery_cap,
    remaining: Math.max(0, settings.daily_delivery_cap - (usage?.delivery_used || 0)),
    reached: (usage?.delivery_used || 0) >= settings.daily_delivery_cap,
  };

  const blockers = blockersFromGates(globalGates);
  const warnings = [];

  if (!settings.allowed_categories.length) {
    blockers.push({
      code: 'no_allowed_categories',
      severity: 'blocker',
      message: '允许类目清单为空：所有草稿都会被 category_not_allowlisted 阻断',
      remedy: '在「控制参数」的 allowed_categories 中添加允许的 channel_cat_id（每行一个）',
    });
  }
  if (!settings.allowed_shops.length) {
    blockers.push({
      code: 'no_allowed_shops',
      severity: 'blocker',
      message: '允许店铺清单为空：所有草稿都会被 shop_not_allowlisted 阻断',
      remedy: '在「控制参数」的 allowed_shops 中添加允许的店铺 user_name（每行一个）',
    });
  }
  if (settings.partner_authorization_confirmed && exp.expires_at && !exp.expired && exp.days_left !== null && exp.days_left <= 14) {
    warnings.push({
      code: 'partner_authorization_expiring',
      severity: 'warning',
      message: `合作授权确认将在 ${exp.days_left} 天内到期（${exp.expires_at}）`,
      remedy: '到期前重新核实并更新确认有效期',
    });
  }
  for (const s of shops) {
    if (s.expired) {
      warnings.push({
        code: 'shop_authorization_expired',
        severity: 'warning',
        message: `店铺 ${s.user_name} 授权已过期（expires=${s.authorize_expires}）`,
        remedy: '在闲管家后台重新授权该店铺，并重新执行「测试连接」',
      });
    } else if (s.expiring_soon) {
      warnings.push({
        code: 'shop_authorization_expiring',
        severity: 'warning',
        message: `店铺 ${s.user_name} 授权将在 ${s.days_left} 天内到期`,
        remedy: '在闲管家后台续期授权，并重新执行「测试连接」',
      });
    }
  }
  if (!shops.length) {
    warnings.push({
      code: 'no_shops_cached',
      severity: 'info',
      message: '尚未缓存店铺（未执行「测试连接」）',
      remedy: '配置 env 凭据后点击「测试连接」读取授权店铺',
    });
  }

  const readiness = {
    credentials: {
      ok: !!credentials.configured,
      configured: !!credentials.configured,
      source: credentials.source || (credentials.configured ? 'env' : 'missing'),
      missing: credentials.missing || [],
    },
    writes_armed: !!settings.live_writes_armed,
    policy_acknowledged: policy.acknowledged,
    policy_stale: policy.stale,
    partner_authorized: !!settings.partner_authorization_confirmed && !exp.expired,
    partner_authorization_confirmed: !!settings.partner_authorization_confirmed,
    partner_authorization_expires_at: settings.partner_authorization_expires_at || null,
    partner_authorization_expired: exp.expired,
    partner_authorization_days_left: exp.days_left,
    unknown_fulfillments: unknownFulfillments,
    allowed_categories: settings.allowed_categories.length,
    allowed_shops: settings.allowed_shops.length,
    publish_cap: publishCap,
    delivery_cap: deliveryCap,
  };

  return { gates: globalGates, blockers, warnings, readiness, policy, counts };
}

export { FULFILLMENT_STATE_LABELS, ORDER_STATUS_LABELS };
