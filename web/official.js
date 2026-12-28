/*
 * Goofish Ops · 官方卖家通道 Console
 * Plain DOM JS, no build step, no external libraries.
 *
 * Safety model (mirrors the server, never replaces it):
 *  - Default is dry-run. Live writes are only attempted after explicit confirmation.
 *  - Every non-GET /api/official/* request carries X-Official-Console: 1.
 *  - HTTP success is shown as "accepted"; only a readback verification shows "verified".
 *  - Unknown outcomes are never auto-retried: the UI directs the operator to reconcile.
 */
(() => {
  'use strict';

  // =====================================================================
  // Constants & labels
  // =====================================================================
  const API_BASE = '/api/official';
  const PAGES = ['sku', 'fulfillment', 'risk', 'audit'];
  const PAGE_TITLES = {
    sku: 'SKU 发布队列',
    fulfillment: '订单履约',
    risk: '风险中心',
    audit: '审计日志',
  };
  const POLICY_VERSION = '2026-10-07';
  const ARM_PHRASE = 'ARM LIVE WRITES';

  const SKU_STATUS = {
    draft: { label: '草稿', tone: 'muted' },
    preflight_passed: { label: '预检通过', tone: 'info' },
    preflight_failed: { label: '预检失败', tone: 'danger' },
    create_submitting: { label: '创建提交中', tone: 'warn' },
    created: { label: '已创建 · 待上架', tone: 'violet' },
    create_unknown: { label: '创建结果未知', tone: 'warn' },
    publish_submitting: { label: '上架提交中', tone: 'warn' },
    publishing: { label: '已上架 · 待读回', tone: 'warn' },
    published: { label: '已验证上架', tone: 'ok' },
    mismatch: { label: '远端不一致', tone: 'danger' },
    needs_attention: { label: '需人工核对', tone: 'warn' },
    failed: { label: '失败', tone: 'danger' },
  };

  const FULFILL_STATE = {
    ready: { label: '待发货', tone: 'info' },
    sending: { label: '发送中', tone: 'warn' },
    accepted: { label: '已接受 · 待读回', tone: 'warn' },
    unknown: { label: '未知 · 需对账', tone: 'danger' },
    delivered: { label: '已读回确认', tone: 'ok' },
    failed: { label: '失败', tone: 'danger' },
    blocked: { label: '阻塞 · 需人工', tone: 'danger' },
  };

  const ORDER_STATUS = {
    11: '待付款', 12: '待发货', 21: '已发货', 22: '已完成', 23: '已退款', 24: '已关闭',
  };
  const ORDER_STATUS_TONE = {
    11: 'muted', 12: 'info', 21: 'ok', 22: 'ok', 23: 'muted', 24: 'muted',
  };

  const AUDIT_STATUS = {
    ok: { label: '成功', tone: 'ok' },
    failed: { label: '失败', tone: 'danger' },
    blocked: { label: '被门控拦截', tone: 'warn' },
    unknown: { label: '结果未知', tone: 'danger' },
  };
  const AUDIT_MODE = {
    preview: '预检 / 演练',
    live_read: '实时读取',
    live_write: '实时写入',
    settings: '设置变更',
  };
  const AUDIT_MODE_TONE = {
    preview: 'muted', live_read: 'info', live_write: 'warn', settings: 'violet',
  };
  const ACTION_LABELS = {
    'settings.update': '保存控制参数',
    'settings.arm': '写入开关',
    'settings.policy_ack': '确认平台规则',
    'settings.partner_ack': '确认合作授权',
    'connection.test': '测试连接',
    'catalog.categories': '读取类目',
    'catalog.attributes': '读取类目属性',
    'sku.preflight': 'SKU 预检',
    'sku.create': '创建到闲管家',
    'sku.publish': '上架到闲管家',
    'sku.reconcile': 'SKU 读回核对',
    'sku.delete': '删除草稿',
    'order.sync': '同步订单',
    'order.preview': '发货演练',
    'order.send': '发货',
    'order.reconcile': '订单对账',
  };
  const ENTITY_LABELS = {
    sku: 'SKU 草稿', sku_draft: 'SKU 草稿', order: '订单', order_fulfillment: '履约',
    settings: '设置', shop: '店铺', connection: '连接', catalog: '类目', audit: '审计',
  };
  const DETAIL_LABELS = {
    request: '请求', planned_request: '计划请求', response: '响应', error: '错误',
    payload: '创建载荷', blockers: '阻塞项', issues: '校验问题', diffs: '差异',
    before: '变更前', after: '变更后', changed: '变更字段', upstream_code: '上游错误码',
    upstream_msg: '上游错误信息', result_status: '结果状态', remote_product_id: '远端商品 ID',
  };
  const DRAFT_FLAG_LABELS = {
    editable: '可编辑', can_preflight: '可预检', can_create_live: '可 live 创建',
    can_publish_live: '可 live 上架', can_reconcile: '可读回核对', can_delete: '可删除',
  };

  const SKU_FILTER_STATUSES = [
    'draft', 'preflight_passed', 'preflight_failed', 'create_submitting', 'created',
    'create_unknown', 'publish_submitting', 'publishing', 'published', 'mismatch',
    'needs_attention', 'failed',
  ];
  const FULFILL_CHIP_VALUES = ['', 'ready', 'waiting_verify', 'delivered', 'needs_manual'];

  // =====================================================================
  // Small utilities
  // =====================================================================
  const $ = (id) => document.getElementById(id);

  function esc(value) {
    return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function arr(value) {
    return Array.isArray(value) ? value : [];
  }

  function safeParse(text) {
    if (typeof text !== 'string') return text;
    try { return JSON.parse(text); } catch (err) { return undefined; }
  }

  function isNum(value) {
    return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
  }

  function fmtMoney(cents) {
    if (!isNum(cents)) return '—';
    const n = Number(cents);
    return '¥' + (n / 100).toFixed(2);
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function toDateValue(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value === 'number') {
      const ms = value < 1e12 ? value * 1000 : value;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function fmtDate(value) {
    const d = toDateValue(value);
    if (!d) return '—';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function fmtDateTime(value) {
    const d = toDateValue(value);
    if (!d) return '—';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtClock(value) {
    const d = toDateValue(value);
    if (!d) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function fmtDuration(ms) {
    if (!isNum(ms)) return '—';
    const n = Number(ms);
    if (n < 1000) return `${Math.max(0, Math.round(n))} ms`;
    return `${(n / 1000).toFixed(2)} s`;
  }

  function toDateInput(value) {
    const d = toDateValue(value);
    if (!d) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function toLocalInput(value) {
    const d = toDateValue(value);
    if (!d) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function toIsoOrRaw(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  }

  function weightedLen(text) {
    let n = 0;
    for (const ch of String(text || '')) n += ch.codePointAt(0) > 0x7f ? 2 : 1;
    return n;
  }

  function parseYuanToCents(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
    const n = Number(text);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100);
  }

  function parseIntStrict(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!/^\d+$/.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : null;
  }

  function fmtAny(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'object') { try { return JSON.stringify(value); } catch (err) { return String(value); } }
    return String(value);
  }

  function splitLines(text) {
    return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  function listFromSetting(value) {
    if (Array.isArray(value)) return value.map((s) => String(s));
    if (typeof value === 'string') {
      const t = value.trim();
      if (!t) return [];
      if (t.startsWith('[')) {
        const parsed = safeParse(t);
        if (Array.isArray(parsed)) return parsed.map((s) => String(s));
      }
      return splitLines(t);
    }
    return [];
  }

  function debounce(fn, wait) {
    let timer = null;
    return function debounced(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  function formatBytes() { return ''; }

  // =====================================================================
  // API client — every non-GET includes X-Official-Console: 1
  // =====================================================================
  class ApiError extends Error {
    constructor(status, code, message, details) {
      super(message || '请求失败');
      this.name = 'ApiError';
      this.status = status || 0;
      this.code = code || 'UNKNOWN';
      this.details = details === undefined ? null : details;
    }
  }

  async function apiRequest(path, opts) {
    const options = opts || {};
    const method = String(options.method || 'GET').toUpperCase();
    const url = new URL(API_BASE + path, window.location.origin);
    if (options.query) {
      for (const key of Object.keys(options.query)) {
        const val = options.query[key];
        if (val !== undefined && val !== null && val !== '') url.searchParams.set(key, String(val));
      }
    }
    const headers = { Accept: 'application/json' };
    const init = { method, headers, cache: 'no-store' };
    if (method !== 'GET') headers['X-Official-Console'] = '1';
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    let res;
    try {
      res = await fetch(url.toString(), init);
    } catch (err) {
      throw new ApiError(0, 'NETWORK_ERROR', '无法连接本地服务：' + (err && err.message ? err.message : err), null);
    }
    const text = await res.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch (err) { payload = null; }
    }
    if (!res.ok) {
      const e = payload && payload.error ? payload.error : {};
      throw new ApiError(res.status, e.code || `HTTP_${res.status}`, e.message || `请求失败（HTTP ${res.status}）`, e.details === undefined ? null : e.details);
    }
    if (payload && payload.ok === false) {
      const e = payload.error || {};
      throw new ApiError(res.status, e.code || 'ERROR', e.message || '请求失败', e.details === undefined ? null : e.details);
    }
    return payload ? (payload.data === undefined ? null : payload.data) : null;
  }

  // Mutations (including audit-emitting preview/preflight/reconcile) bump a
  // counter so SSE-triggered refreshes do not race our own follow-up loads.
  async function apiMutate(path, opts) {
    const options = opts || {};
    const method = String(options.method || 'POST').toUpperCase();
    state.writesInFlight += 1;
    try {
      return await apiRequest(path, { method, body: options.body, query: options.query });
    } finally {
      state.writesInFlight = Math.max(0, state.writesInFlight - 1);
    }
  }

  // =====================================================================
  // Error formatting
  // =====================================================================
  function errorLines(err) {
    if (!err) return ['未知错误'];
    const lines = [];
    if (err instanceof ApiError) {
      const d = err.details;
      const unknownOutcome = err.status === 504 || err.code === 'UPSTREAM_UNKNOWN' || (d && (d.state === 'unknown' || d.state === 'create_unknown'));
      if (unknownOutcome) lines.push('结果未知：不要重复提交，请先执行对账 / 读回核对。');
      lines.push(err.message || '请求失败');
      if (d && typeof d === 'object') {
        const blockers = arr(d.blockers).length ? arr(d.blockers) : arr(d.issues);
        for (const b of blockers) {
          if (!b) continue;
          if (typeof b === 'string') { lines.push('· ' + b); continue; }
          const path = b.path ? `[${b.path}] ` : '';
          const remedy = b.remedy ? `（处理：${b.remedy}）` : '';
          lines.push(`· ${path}${b.message || b.code || ''}${remedy}`);
        }
        if (arr(d.missing).length) {
          lines.push(`缺少服务端环境变量：${arr(d.missing).join('、')}。请在启动服务的进程环境中设置后重启；凭据不会出现在浏览器。`);
        }
        if (d.state && d.state !== 'unknown' && d.state !== 'create_unknown') lines.push(`当前状态：${d.state}`);
        if (d.upstream_code !== undefined || d.upstream_msg !== undefined) {
          lines.push('上游返回：' + [d.upstream_code, d.upstream_msg].filter((x) => x !== undefined && x !== null && x !== '').join(' '));
        }
        if (d.note) lines.push(String(d.note));
        if (d.remedy) lines.push(`处理：${d.remedy}`);
        if (d.message && d.message !== err.message) lines.push(String(d.message));
      }
      lines.push(`错误码：${err.code || 'UNKNOWN'}${err.status ? ` · HTTP ${err.status}` : ''}`);
    } else {
      lines.push(err && err.message ? err.message : String(err));
    }
    return Array.from(new Set(lines.filter(Boolean)));
  }

  function errorBannerHtml(err, opts) {
    const options = opts || {};
    const lines = errorLines(err);
    let html = `<strong>${esc(lines[0])}</strong>` +
      lines.slice(1).map((line) => `<span class="error-detail">${esc(line)}</span>`).join('');
    if (options.retryAction) {
      const attrs = [];
      if (options.retryId) attrs.push(`data-id="${esc(options.retryId)}"`);
      if (options.retryOrderNo) attrs.push(`data-order-no="${esc(options.retryOrderNo)}"`);
      html += `<div class="error-retry"><button type="button" class="btn btn-xs btn-secondary" data-action="${esc(options.retryAction)}" ${attrs.join(' ')}>重试</button></div>`;
    }
    return html;
  }

  function setErrorHtml(id, html) {
    const node = $(id);
    if (!node) return;
    node.hidden = !html;
    node.innerHTML = html || '';
  }

  function clearErrorBox(id) { setErrorHtml(id, ''); }

  function setErrorBox(id, err, opts) {
    setErrorHtml(id, err ? errorBannerHtml(err, opts) : '');
  }

  function setFieldError(id, text) {
    const node = $(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || '';
  }

  // =====================================================================
  // Toast / announcements
  // =====================================================================
  let toastSeq = 0;

  function toast(message, tone) {
    const region = $('toastRegion');
    if (!region) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.tone = tone || 'info';
    el.dataset.toastId = String(++toastSeq);
    el.textContent = message;
    region.appendChild(el);
    while (region.children.length > 4) region.removeChild(region.firstElementChild);
    const ttl = tone === 'danger' ? 8000 : 5200;
    setTimeout(() => {
      if (!el.isConnected) return;
      el.classList.add('is-leaving');
      setTimeout(() => { if (el.isConnected) el.remove(); }, 240);
    }, ttl);
  }

  function announce(message) {
    const node = $('srStatus');
    if (!node) return;
    node.textContent = '';
    setTimeout(() => { node.textContent = message; }, 30);
  }

  // =====================================================================
  // Application state
  // =====================================================================
  const state = {
    route: null,
    lastRoute: null,
    params: {},
    overview: null,
    overviewError: null,
    risk: null,
    riskError: null,
    riskSeq: 0,
    riskFormsDirty: { settings: false, partner: false },
    sku: { items: [], total: 0, key: '', loaded: false, loading: false, error: null, seq: 0 },
    orders: { items: [], total: 0, counts: null, key: '', loaded: false, loading: false, error: null, seq: 0 },
    audit: { items: [], total: 0, hasMore: false, loading: false, loadingMore: false, error: null, loadMoreError: null, seq: 0 },
    writesInFlight: 0,
    drawer: { open: false, kind: null, key: null },
    skuDetail: null,
    orderDetail: null,
    orderPreview: null,
    orderLastResult: null,
    confirm: null,
    skuFormId: null,
    savingSku: false,
    catalog: [],
    sse: 'connecting',
    overlayOrder: [],
    overlayReturnFocus: {},
    auditObserver: null,
    lastClickTrigger: null,
  };

  // =====================================================================
  // URL routing (#sku / #fulfillment / #risk / #audit + query params)
  // =====================================================================
  let lastHref = '';

  function parseHash() {
    const raw = location.hash.replace(/^#/, '');
    const qIndex = raw.indexOf('?');
    const routeRaw = (qIndex === -1 ? raw : raw.slice(0, qIndex)).trim();
    const queryRaw = qIndex === -1 ? '' : raw.slice(qIndex + 1);
    const route = PAGES.includes(routeRaw) ? routeRaw : 'sku';
    const params = {};
    new URLSearchParams(queryRaw).forEach((value, key) => {
      if (value !== '') params[key] = value;
    });
    return { route, params };
  }

  function hashFor(route, params) {
    const sp = new URLSearchParams();
    const src = params || {};
    for (const key of Object.keys(src).sort()) {
      const val = src[key];
      if (val !== undefined && val !== null && val !== '') sp.set(key, val);
    }
    const qs = sp.toString();
    return `#${route}${qs ? `?${qs}` : ''}`;
  }

  function pushUrl(route, params, opts) {
    const options = opts || {};
    const hash = hashFor(route, params);
    if (hash === location.hash) {
      state.params = params || {};
      if (options.apply !== false) applyRoute();
      return;
    }
    if (options.replace) history.replaceState(null, '', hash);
    else history.pushState(null, '', hash);
    lastHref = location.href;
    if (options.apply !== false) applyRoute();
  }

  function onLocationChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    applyRoute();
  }

  function setActiveNav(route) {
    document.querySelectorAll('.side-item').forEach((link) => {
      const active = link.dataset.nav === route;
      link.classList.toggle('is-active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    for (const page of PAGES) {
      const section = $('page-' + page);
      if (section) section.hidden = page !== route;
    }
  }

  async function applyRoute() {
    const parsed = parseHash();
    const { route, params } = parsed;
    const routePart = location.hash.replace(/^#/, '').split('?')[0];
    if (!PAGES.includes(routePart)) {
      history.replaceState(null, '', hashFor(route, params));
      lastHref = location.href;
    }
    const routeChanged = state.lastRoute !== route;
    state.route = route;
    state.params = params;
    setActiveNav(route);
    document.title = `${PAGE_TITLES[route]} · 官方卖家通道 · Goofish Ops`;
    if (routeChanged) {
      state.lastRoute = route;
      window.scrollTo(0, 0);
      announce(`已切换到${PAGE_TITLES[route]}`);
      if (!$('confirmModal').hidden && !(state.confirm && state.confirm.busy)) closeConfirm();
      if (!$('skuModal').hidden && !state.savingSku) closeSkuModal(true);
    }

    const wantsOrder = route === 'fulfillment' && !!params.order;
    if (!wantsOrder && state.drawer.open) closeDrawer({ fromRoute: true });

    if (route === 'sku') fillSkuControls();
    else if (route === 'fulfillment') fillFulfillmentControls();
    else if (route === 'audit') fillAuditControls();

    const tasks = [loadOverview()];
    if (route === 'sku') tasks.push(loadSkuList());
    else if (route === 'fulfillment') tasks.push(loadOrders());
    else if (route === 'risk') tasks.push(loadRisk());
    else if (route === 'audit') tasks.push(loadAudit({ reset: true }));

    await Promise.allSettled(tasks);

    if (wantsOrder) {
      const already = state.drawer.open && state.drawer.kind === 'order' && String(state.drawer.key) === String(params.order);
      if (!already) await openOrderDrawer(params.order, { fromRoute: true });
    }
  }

  function reloadActivePage() {
    if (state.route === 'sku') syncSkuFromControls({ replace: true });
    else if (state.route === 'fulfillment') syncFulfillmentFromControls({ replace: true, status: state.params.status || '' });
    else if (state.route === 'audit') syncAuditFromControls({ replace: true });
    else if (state.route === 'risk') { loadOverview({ silent: true }); loadRisk(); }
  }

  // =====================================================================
  // Overlay manager (drawer + confirm modal + SKU form modal)
  // =====================================================================
  function getFocusable(root) {
    if (!root) return [];
    const selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(root.querySelectorAll(selector)).filter((el) => {
      if (el.closest('[hidden]')) return false;
      if (el.closest('[inert]')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  }

  function syncOverlayState() {
    const any = state.overlayOrder.length > 0;
    const app = $('appRoot');
    if (app) app.inert = any;
    for (const id of ['drawer', 'confirmModal', 'skuModal']) {
      const el = $(id);
      if (!el) continue;
      if (el.hidden) { el.inert = false; continue; }
      const top = state.overlayOrder[state.overlayOrder.length - 1];
      el.inert = top !== id;
    }
    document.body.style.overflow = any ? 'hidden' : '';
    document.body.classList.toggle('has-open-drawer', !!($('drawer') && !$('drawer').hidden));
  }

  function openOverlay(id) {
    const el = $(id);
    if (!el) return;
    if (el.hidden) {
      const active = document.activeElement;
      const trigger = state.lastClickTrigger;
      const usableActive = active && active !== document.body && active !== document.documentElement ? active : null;
      state.overlayReturnFocus[id] = usableActive || (trigger && trigger.isConnected ? trigger : active);
      el.hidden = false;
      if (!state.overlayOrder.includes(id)) state.overlayOrder.push(id);
      syncOverlayState();
      requestAnimationFrame(() => {
        const target = el.querySelector('[data-autofocus]') || el.querySelector('.modal, .drawer-panel') || el;
        try { target.focus({ preventScroll: true }); } catch (err) { /* noop */ }
      });
    } else if (!state.overlayOrder.includes(id)) {
      state.overlayOrder.push(id);
      syncOverlayState();
    }
  }

  function closeOverlay(id) {
    const el = $(id);
    const index = state.overlayOrder.indexOf(id);
    if (index !== -1) state.overlayOrder.splice(index, 1);
    if (el) el.hidden = true;
    syncOverlayState();
    const back = state.overlayReturnFocus[id];
    delete state.overlayReturnFocus[id];
    if (back && back.isConnected) {
      try { back.focus({ preventScroll: true }); } catch (err) { /* noop */ }
    } else if (!state.overlayOrder.length) {
      const main = $('mainContent');
      if (main) { try { main.focus({ preventScroll: true }); } catch (err) { /* noop */ } }
    }
  }

  function initOverlayKeyboard() {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const top = state.overlayOrder[state.overlayOrder.length - 1];
        if (!top) return;
        if (top === 'confirmModal') {
          if (state.confirm && state.confirm.busy) return;
          e.preventDefault();
          closeConfirm();
        } else if (top === 'skuModal') {
          if (state.savingSku) return;
          e.preventDefault();
          closeSkuModal();
        } else if (top === 'drawer') {
          e.preventDefault();
          closeDrawer();
        }
        return;
      }
      if (e.key === 'Tab' && state.overlayOrder.length) {
        const topId = state.overlayOrder[state.overlayOrder.length - 1];
        const root = $(topId);
        if (!root) return;
        const focusables = getFocusable(root);
        if (!focusables.length) {
          e.preventDefault();
          const panel = root.querySelector('.modal, .drawer-panel');
          if (panel) panel.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !root.contains(active)) { e.preventDefault(); last.focus(); }
        } else if (active === last || !root.contains(active)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element) {
        const row = e.target.closest('tr[data-action="audit-open"]');
        if (row && e.target === row) {
          e.preventDefault();
          row.click();
        }
      }
    });
  }

  // =====================================================================
  // Confirm modal
  // =====================================================================
  function updateConfirmReady() {
    const cfg = state.confirm;
    const ok = $('confirmOk');
    if (!cfg || !ok) return;
    let ready = !cfg.busy && !cfg.blocked;
    if (cfg.checkboxLabel && !$('confirmCheck').checked) ready = false;
    if (cfg.phrase && $('confirmPhrase').value.trim() !== cfg.phrase) ready = false;
    ok.disabled = !ready;
  }

  function openConfirm(cfg) {
    state.confirm = Object.assign({ busy: false, blocked: false }, cfg);
    $('confirmEyebrow').textContent = cfg.eyebrow || 'CONFIRM';
    $('confirmTitle').textContent = cfg.title || '确认操作';
    $('confirmBody').innerHTML = cfg.bodyHtml || '';
    const checkWrap = $('confirmCheckWrap');
    if (cfg.checkboxLabel) {
      checkWrap.hidden = false;
      $('confirmCheck').checked = false;
      $('confirmCheckLabel').textContent = cfg.checkboxLabel;
    } else {
      checkWrap.hidden = true;
      $('confirmCheck').checked = false;
    }
    const phraseWrap = $('confirmPhraseWrap');
    if (cfg.phrase) {
      phraseWrap.hidden = false;
      $('confirmPhraseLabel').innerHTML = cfg.phraseLabel || `请输入确认短语 <code>${esc(cfg.phrase)}</code>（区分大小写）`;
      $('confirmPhrase').value = '';
      $('confirmPhrase').placeholder = cfg.phrase;
    } else {
      phraseWrap.hidden = true;
      $('confirmPhrase').value = '';
    }
    const ok = $('confirmOk');
    ok.textContent = cfg.okLabel || '确认';
    ok.className = 'btn ' + (cfg.danger ? 'btn-danger' : 'btn-primary');
    ok.dataset.testid = cfg.okTestId || 'confirm-ok';
    ok.classList.remove('is-busy');
    $('confirmNote').textContent = cfg.note || '';
    clearErrorBox('confirmError');
    openOverlay('confirmModal');
    updateConfirmReady();
    requestAnimationFrame(() => {
      const target = cfg.phrase ? $('confirmPhrase') : (cfg.checkboxLabel ? $('confirmCheck') : ok);
      try { target.focus({ preventScroll: true }); } catch (err) { /* noop */ }
    });
  }

  function closeConfirm() {
    if (!state.confirm) return;
    state.confirm = null;
    $('confirmOk').classList.remove('is-busy');
    closeOverlay('confirmModal');
  }

  function confirmIsReady() {
    const cfg = state.confirm;
    if (!cfg || cfg.busy || cfg.blocked) return false;
    if (cfg.checkboxLabel && !$('confirmCheck').checked) return false;
    if (cfg.phrase && $('confirmPhrase').value.trim() !== cfg.phrase) return false;
    return true;
  }

  async function handleConfirmOk() {
    const cfg = state.confirm;
    if (!cfg || !confirmIsReady()) return;
    cfg.busy = true;
    const ok = $('confirmOk');
    ok.disabled = true;
    ok.classList.add('is-busy');
    clearErrorBox('confirmError');
    try {
      await cfg.onConfirm();
      if (state.confirm === cfg) closeConfirm();
    } catch (err) {
      if (state.confirm === cfg) {
        setErrorHtml('confirmError', errorBannerHtml(err));
        cfg.busy = false;
        ok.classList.remove('is-busy');
        updateConfirmReady();
      }
    }
  }

  // =====================================================================
  // Drawer
  // =====================================================================
  function setDrawer(view) {
    state.drawer = { open: true, kind: view.kind, key: view.key };
    $('drawerEyebrow').textContent = view.eyebrow || 'DETAIL';
    $('drawerTitle').textContent = view.title || '详情';
    $('drawerSub').innerHTML = view.subHtml || '';
    $('drawerBody').innerHTML = view.bodyHtml || '';
    if ($('drawer').hidden) {
      openOverlay('drawer');
    } else {
      $('drawerBody').scrollTop = 0;
    }
  }

  function closeDrawer(opts) {
    const options = opts || {};
    if (!state.drawer.open && $('drawer').hidden) return;
    state.drawer = { open: false, kind: null, key: null };
    state.skuDetail = null;
    state.orderDetail = null;
    state.orderPreview = null;
    state.orderLastResult = null;
    closeOverlay('drawer');
    if (!options.fromRoute && state.route === 'fulfillment' && state.params.order) {
      const next = Object.assign({}, state.params);
      delete next.order;
      state.params = next;
      history.replaceState(null, '', hashFor('fulfillment', next));
      lastHref = location.href;
    }
  }

  // =====================================================================
  // Overview, readiness rail, global chrome
  // =====================================================================
  async function loadOverview(opts) {
    const options = opts || {};
    try {
      const data = await apiRequest('/overview');
      state.overview = data || {};
      state.overviewError = null;
    } catch (err) {
      state.overviewError = err;
      if (!options.silent && !state.overview) toast('读取就绪状态失败：' + err.message, 'danger');
    }
    renderGlobalChrome();
  }

  function currentSource() {
    return state.overview || state.risk || null;
  }

  function gateBlockersFor(scope) {
    const src = currentSource();
    const gates = arr(src && src.gates);
    return gates.filter((g) => g && g.ok === false && (g.scope === 'live_any' || g.scope === scope));
  }

  function credentialsOf(src) {
    const s = src || currentSource() || {};
    const creds = s.credentials || s.credential_status || {};
    const missing = arr(creds.missing);
    return {
      configured: creds.configured === true,
      source: creds.source || (creds.configured ? 'env' : 'missing'),
      missing: missing.length ? missing : ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET'],
    };
  }

  function partnerExpired(settings, expiresAt) {
    if (!settings || settings.partner_authorization_confirmed !== true) return false;
    const d = toDateValue(expiresAt !== undefined ? expiresAt : settings.partner_authorization_expires_at);
    return !!(d && d.getTime() < Date.now());
  }

  function renderReadinessRail() {
    const rail = $('readinessRail');
    if (!rail) return;
    const src = currentSource();
    if (!src) {
      rail.innerHTML = state.overviewError
        ? '<a class="rail-chip" href="#risk" data-tone="danger" data-testid="rail-error"><span class="rail-dot"></span><span class="rail-value">就绪状态读取失败</span></a>'
        : '<span class="rail-loading">就绪状态读取中…</span>';
      return;
    }
    const creds = credentialsOf(src);
    const settings = src.settings || {};
    const policy = src.policy || {};
    const counts = src.counts || {};
    const armed = settings.live_writes_armed === true;
    const policyOk = policy.acknowledged === true && policy.stale !== true;
    const policyValue = policyOk ? '已确认' : (policy.stale ? '版本过期' : '未确认');
    const partnerConfirmed = settings.partner_authorization_confirmed === true;
    const expired = partnerExpired(settings);
    const partnerOk = partnerConfirmed && !expired;
    const partnerValue = partnerOk ? '已确认' : (expired ? '已过期' : '未确认');
    const unknown = isNum(counts.unknown_fulfillments) ? Number(counts.unknown_fulfillments) : 0;
    const chips = [
      {
        testid: 'rail-credentials', label: '凭据', value: creds.configured ? '已配置' : '未连接',
        tone: creds.configured ? 'ok' : 'danger',
        title: creds.configured ? '服务端 env 凭据已配置（不显示值）' : `缺少服务端环境变量：${creds.missing.join('、')}`,
      },
      {
        testid: 'rail-writes', label: '写入', value: armed ? '实时写入' : 'dry-run',
        tone: armed ? 'warn' : 'muted',
        title: armed ? 'live 写入已启用（仍需每次全部门控 + 确认）' : 'live 写入已停用；所有 live 操作都会被服务端拒绝',
      },
      {
        testid: 'rail-policy', label: '规则', value: policyValue,
        tone: policyOk ? 'ok' : 'danger',
        title: policyOk ? `已确认规则版本 ${policy.ack_version || POLICY_VERSION}` : `需要确认规则版本 ${policy.current_version || POLICY_VERSION}`,
      },
      {
        testid: 'rail-partner', label: '授权', value: partnerValue,
        tone: partnerOk ? 'ok' : 'danger',
        title: partnerOk ? '合作授权人工确认有效' : (expired ? '合作授权人工确认已过期' : '尚未确认合作授权'),
      },
      {
        testid: 'rail-unknown', label: '未知履约', value: unknown > 0 ? `${unknown} 待对账` : '0',
        tone: unknown > 0 ? 'danger' : 'ok',
        title: unknown > 0 ? '存在未知履约，需先对账；会阻断 live 写入' : '没有未知履约',
      },
    ];
    rail.innerHTML = chips.map((c) => (
      `<a class="rail-chip" href="#risk" data-tone="${c.tone}" data-testid="${c.testid}" title="${esc(c.title)}">` +
      `<span class="rail-dot"></span><span class="rail-label">${esc(c.label)}</span><span class="rail-value">${esc(c.value)}</span></a>`
    )).join('');
  }

  function renderGlobalChrome() {
    renderReadinessRail();
    const src = currentSource();
    const counts = (src && src.counts) || {};
    const creds = credentialsOf(src);
    const settings = (src && src.settings) || {};
    const gates = arr(src && src.gates);
    const failing = gates.filter((g) => g && g.ok === false);
    const uniqFail = new Set(failing.map((g) => g.code || g.message || 'gate'));

    // sidebar mode
    const mode = $('sidebarMode');
    if (mode) {
      if (!src) mode.textContent = state.overviewError ? '读取失败' : '读取中…';
      else if (!creds.configured) mode.textContent = '未连接 · dry-run';
      else if (settings.live_writes_armed === true) mode.textContent = '已连接 · 实时写入已启用';
      else mode.textContent = '已连接 · 仅演练 / 只读';
    }

    // nav counts
    const setNav = (id, value, title, danger) => {
      const node = $(id);
      if (!node) return;
      node.textContent = value === undefined || value === null ? '–' : String(value);
      if (title) node.title = title;
      if (danger) node.dataset.tone = 'danger'; else delete node.dataset.tone;
    };
    setNav('navCountSku', src ? (counts.sku_total ?? '–') : '–', 'SKU 草稿总数');
    setNav('navCountOrders', src ? (counts.orders_ready ?? '–') : '–', '待发货订单数');
    setNav('navCountRisk', src ? String(uniqFail.size) : '–', uniqFail.size ? `${uniqFail.size} 项 gate 未通过` : '全部 gate 通过', uniqFail.size > 0);

    // SKU form shop options
    const shops = arr(src && src.shops);
    const datalist = $('shopOptions');
    if (datalist) {
      datalist.innerHTML = shops.map((s) => {
        const userName = String(s.user_name || '');
        const label = [s.shop_name || s.nick || userName, userName].filter(Boolean).join(' · ');
        return `<option value="${esc(userName)}">${esc(label)}</option>`;
      }).join('');
    }
    const shopHint = $('fShopHint');
    if (shopHint) {
      shopHint.textContent = shops.length
        ? `已缓存 ${shops.length} 个店铺，可从列表选择或手填 user_name。`
        : '尚未缓存店铺：可先到风险中心「测试连接」，也可直接填写 user_name。';
    }

    // SKU page stats & gate notice
    renderSkuStats();
    renderGateNotice('skuGateNotice', 'live_sku', 'SKU 创建 / 上架');
    renderFulfillmentStats();
    renderGateNotice('fulfillmentGateNotice', 'live_fulfill', '发货');

    // fulfillment credential hint + sync button
    const syncBtn = $('fulfillmentSync');
    const credHint = $('fulfillmentCredHint');
    const knownSrc = !!src;
    const credMissing = creds.configured ? [] : creds.missing;
    if (syncBtn) {
      if (knownSrc && !creds.configured) {
        syncBtn.disabled = true;
        syncBtn.title = `未连接：缺少服务端环境变量 ${credMissing.join('、')}`;
      } else {
        syncBtn.disabled = false;
        syncBtn.removeAttribute('title');
      }
    }
    if (credHint) {
      if (knownSrc && !creds.configured) {
        credHint.hidden = false;
        credHint.innerHTML = `<strong>未连接：</strong>服务端缺少环境变量 ${esc(credMissing.join('、'))}，同步待发货订单与实时读取暂不可用。在启动服务的进程环境中设置后重启即可；` +
          `<span class="notice-links"><a href="#risk">查看风险中心 →</a></span>`;
      } else {
        credHint.hidden = true;
        credHint.innerHTML = '';
      }
    }
  }

  function renderGateNotice(id, scope, actionLabel) {
    const node = $(id);
    if (!node) return;
    const src = currentSource();
    if (!src) { node.hidden = true; node.innerHTML = ''; return; }
    const blockers = gateBlockersFor(scope);
    if (!blockers.length) { node.hidden = true; node.innerHTML = ''; return; }
    const msgs = blockers.map((b) => b.message || b.code || 'gate 未通过').filter(Boolean);
    const uniq = Array.from(new Set(msgs));
    node.hidden = false;
    node.dataset.tone = 'warn';
    node.innerHTML = `<strong>Live ${esc(actionLabel)} 当前被门控拦截：</strong>${esc(uniq.join('；'))}。` +
      `<span class="notice-links"><a href="#risk">前往风险中心处理 →</a></span>`;
  }

  function setStat(id, value) {
    const node = $(id);
    if (node) node.textContent = value === undefined || value === null || value === '' ? '–' : String(value);
  }

  function renderSkuStats() {
    const src = currentSource();
    if (!src) return;
    const c = src.counts || {};
    setStat('skuStatTotal', c.sku_total);
    setStat('skuStatReady', c.sku_preflight_passed);
    setStat('skuStatProgress', c.sku_in_progress);
    setStat('skuStatLive', c.sku_published);
  }

  function renderFulfillmentStats() {
    const src = currentSource();
    const c = (src && src.counts) || state.orders.counts || null;
    if (!c) return;
    setStat('fStatReady', c.orders_ready);
    setStat('fStatVerify', c.orders_waiting_verify);
    setStat('fStatDelivered', c.orders_delivered);
    setStat('fStatManual', c.orders_needs_manual);
  }

  // =====================================================================
  // Shared badge / blocker helpers
  // =====================================================================
  function skuBadge(status) {
    const m = SKU_STATUS[status] || { label: status || '未知', tone: 'muted' };
    return `<span class="badge" data-tone="${m.tone}" data-status="${esc(status || '')}">${esc(m.label)}</span>`;
  }

  function fulfillBadge(value) {
    const m = FULFILL_STATE[value] || { label: value || '未知', tone: 'muted' };
    return `<span class="badge" data-tone="${m.tone}" data-state="${esc(value || '')}">${esc(m.label)}</span>`;
  }

  function orderBadge(status) {
    const n = Number(status);
    const label = ORDER_STATUS[n] || '未知状态';
    return `<span class="badge" data-tone="${ORDER_STATUS_TONE[n] || 'muted'}">${isNum(status) ? `${n} · ` : ''}${esc(label)}</span>`;
  }

  function auditStatusBadge(status) {
    const m = AUDIT_STATUS[status] || { label: status || '—', tone: 'muted' };
    return `<span class="badge" data-tone="${m.tone}">${esc(m.label)}</span>`;
  }

  function sendWayLabel(way) {
    if (Number(way) === 1) return '1 · 仅更新状态';
    if (Number(way) === 2) return '2 · 发卡密并更新状态';
    return '未指定';
  }

  function nextStepLabel(code) {
    if (!code) return '读回核对';
    const map = {
      reconcile: '读回核对', sku_reconcile: '读回核对', readback: '读回核对',
      publish_live: '上架', publish: '上架', create_live: '创建到闲管家', send: '发货',
    };
    return map[code] || String(code);
  }

  function blockerListHtml(list) {
    const clean = arr(list).filter(Boolean);
    if (!clean.length) return '';
    return '<div class="blocker-list">' + clean.map((b) => {
      if (typeof b === 'string') {
        return `<div class="blocker-item" data-severity="blocker"><div class="blocker-msg">${esc(b)}</div></div>`;
      }
      const sev = b.severity || 'blocker';
      const sevLabel = sev === 'blocker' ? 'BLOCKER 阻塞' : (sev === 'warning' ? 'WARNING 提示' : 'INFO');
      return `<div class="blocker-item" data-severity="${esc(sev)}">` +
        `<div class="blocker-head"><span class="blocker-sev">${sevLabel}</span>${b.code ? `<span class="blocker-code">${esc(b.code)}</span>` : ''}</div>` +
        `<div class="blocker-msg">${esc(b.message || '')}</div>` +
        (b.remedy ? `<div class="blocker-remedy">${esc(b.remedy)}</div>` : '') +
        '</div>';
    }).join('') + '</div>';
  }

  function dedupeBlockers(...lists) {
    const out = [];
    const seen = new Set();
    for (const list of lists) {
      for (const b of arr(list)) {
        if (!b) continue;
        const key = typeof b === 'string' ? b : `${b.code || ''}|${b.message || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(b);
      }
    }
    return out;
  }

  function gateBlockersHtml(blockers, hint) {
    const list = arr(blockers);
    if (!list.length) return '';
    return `<p class="confirm-danger" style="margin:0"><strong>当前门控未通过：</strong></p>${blockerListHtml(list)}` +
      (hint ? `<p class="hint">${esc(hint)}</p>` : '');
  }

  // =====================================================================
  // SKU · list + stats
  // =====================================================================
  function safeSourceUrl(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw) return '';
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (u.username || u.password) return '';
      return u.href;
    } catch (err) {
      return '';
    }
  }

  function goofishItemUrl(itemId) {
    const id = String(itemId == null ? '' : itemId).trim();
    return /^\d{1,30}$/.test(id) ? `https://www.goofish.com/item?id=${id}` : '';
  }

  function normalizeSku(item) {
    const raw = item || {};
    const draft = raw.draft && typeof raw.draft === 'object' ? raw.draft : {};
    return {
      id: raw.id,
      title: raw.title || '（无标题）',
      shop_user_name: raw.shop_user_name || '',
      channel_cat_id: raw.channel_cat_id || '',
      status: raw.status || 'draft',
      sku_count: isNum(raw.sku_count) ? Number(raw.sku_count) : 0,
      price_cents: raw.price_cents,
      stock: raw.stock,
      remote_product_id: raw.remote_product_id || null,
      remote_product_status: raw.remote_product_status === undefined ? null : raw.remote_product_status,
      last_error: raw.last_error || '',
      created_at: raw.created_at || null,
      updated_at: raw.updated_at || null,
      preflight_passed: raw.preflight_passed,
      preflight_blockers: isNum(raw.preflight_blockers) ? Number(raw.preflight_blockers) : arr(raw.preflight_blockers).length,
      preflight_warnings: isNum(raw.preflight_warnings) ? Number(raw.preflight_warnings) : arr(raw.preflight_warnings).length,
      source_url: raw.source_url || draft.source_url || '',
      editable: raw.editable === true,
      can_preflight: raw.can_preflight === true,
      can_create_live: raw.can_create_live === true,
      can_publish_live: raw.can_publish_live === true,
      can_reconcile: raw.can_reconcile === true,
      can_delete: raw.can_delete === true,
    };
  }

  function skuActionButtons(item, opts) {
    const options = opts || {};
    const id = String(item.id || '');
    const eid = esc(id);
    const parts = [];
    const add = (action, label, cls, testid, disabled, title) => {
      parts.push(`<button type="button" class="btn btn-xs ${cls}" data-action="${action}" data-id="${eid}" data-testid="${testid}"${disabled ? ' disabled' : ''}${title ? ` title="${esc(title)}"` : ''}>${esc(label)}</button>`);
    };
    if (!options.inDrawer) add('sku-detail', '详情', 'btn-ghost', `sku-detail-${id}`, false, '查看草稿、预检结果与 payload');
    if (item.editable) add('sku-edit', '编辑', 'btn-ghost', `sku-edit-${id}`, false, '仅未进入 live 状态的草稿可编辑');
    if (item.can_preflight) add('sku-preflight', '预检', 'btn-ghost', `sku-preflight-${id}`, false, '本地校验，不发起网络请求');
    if (item.status === 'preflight_passed') {
      add('sku-create', '创建到闲管家', 'btn-secondary', `sku-create-${id}`, !item.can_create_live,
        item.can_create_live ? '实时写入：创建商品到闲管家（需确认）' : '当前不可创建：请确认 live 门控全部通过，且类目 / 店铺在白名单内（风险中心）');
    }
    if (item.status === 'created') {
      add('sku-publish', '上架', 'btn-secondary', `sku-publish-${id}`, !item.can_publish_live,
        item.can_publish_live ? '实时写入：上架到闲管家（需确认）' : '当前不可上架：请确认 live 门控全部通过');
    }
    if (item.can_reconcile) {
      const label = item.status === 'create_unknown' ? '对账' : '读回核对';
      add('sku-reconcile', label, 'btn-ghost', `sku-reconcile-${id}`, false,
        item.status === 'create_unknown' ? '实时读取：按 outer_id 在最近商品中对账，不会重复创建' : '实时读取：拉取远端商品与 SKU，核对并更新状态');
    }
    if (item.can_delete) add('sku-delete', '删除', 'btn-danger-ghost', `sku-delete-${id}`, false, '仅未进入 live 状态的草稿可删除；会写入审计');
    return parts.join('');
  }

  function fillSkuControls() {
    const status = state.params.status || '';
    const sel = $('skuStatusFilter');
    if (sel) sel.value = Array.from(sel.options).some((o) => o.value === status) ? status : '';
    const search = $('skuSearch');
    if (search && search.value !== (state.params.q || '')) search.value = state.params.q || '';
  }

  function syncSkuFromControls(opts) {
    const options = opts || {};
    const p = {};
    const status = $('skuStatusFilter').value;
    const q = $('skuSearch').value.trim();
    if (status) p.status = status;
    if (q) p.q = q;
    pushUrl('sku', p, { replace: !!options.replace, apply: true });
  }

  async function loadSkuList(opts) {
    const options = opts || {};
    const params = state.params;
    const query = { limit: 200 };
    if (params.status) query.status = params.status;
    if (params.q) query.q = params.q;
    const key = JSON.stringify(query);
    const sameKey = state.sku.key === key && state.sku.loaded;
    const silent = options.silent === true || sameKey;
    const seq = ++state.sku.seq;
    const hadItems = state.sku.items.length > 0;
    if (!silent) {
      state.sku.loading = true;
      state.sku.error = null;
      state.sku.loaded = false;
      state.sku.items = [];
      state.sku.key = key;
      renderSkuListState();
    }
    try {
      const data = await apiRequest('/skus', { query });
      if (seq !== state.sku.seq) return;
      state.sku.items = arr(data && data.items).map(normalizeSku);
      state.sku.total = isNum(data && data.total) ? Number(data.total) : state.sku.items.length;
      state.sku.key = key;
      state.sku.loaded = true;
      state.sku.loading = false;
      state.sku.error = null;
      renderSkuListState();
    } catch (err) {
      if (seq !== state.sku.seq) return;
      state.sku.loading = false;
      state.sku.error = err;
      if (silent && hadItems && !options.silent) {
        // keep previous rows for a failed refresh; banner explains the error
      } else {
        state.sku.items = [];
        state.sku.total = 0;
        state.sku.loaded = false;
        state.sku.key = key;
      }
      renderSkuListState();
    }
  }

  let skuSearchTimer = null;

  function renderSkuListState() {
    renderSkuStats();
    const s = state.sku;
    const tbody = $('skuTbody');
    const loadingNode = $('skuLoading');
    const emptyNode = $('skuEmpty');
    const errorNode = $('skuError');
    const countNode = $('skuCount');
    const footNode = $('skuFoot');
    const hasFilter = !!(state.params.status || state.params.q);

    if (loadingNode) loadingNode.hidden = !(s.loading && !s.items.length);
    if (errorNode) {
      if (s.error) {
        errorNode.hidden = false;
        errorNode.innerHTML = errorBannerHtml(s.error, { retryAction: 'sku-reload' });
      } else {
        errorNode.hidden = true;
        errorNode.innerHTML = '';
      }
    }

    if (tbody) {
      tbody.innerHTML = s.items.map((item) => {
        const statusMeta = SKU_STATUS[item.status] || { label: item.status, tone: 'muted' };
        const remote = item.remote_product_id
          ? `<span class="mono" title="远端商品 ID">#${esc(item.remote_product_id)}</span>${item.remote_product_status !== null ? `<span>远端状态 ${esc(item.remote_product_status)}</span>` : ''}`
          : '';
        const sourceHref = safeSourceUrl(item.source_url);
        const skuLabel = item.sku_count > 0 ? `${item.sku_count} 规格` : '单规格';
        const stockLabel = isNum(item.stock) ? `库存 ${esc(item.stock)}` : '';
        return `<tr data-testid="sku-row-${esc(item.id)}" data-sku-id="${esc(item.id)}">` +
          `<td class="cell-title"><span class="row-title" title="${esc(item.title)}">${esc(item.title)}</span>` +
          `<div class="row-sub">${remote || `<span class="mono">${esc(String(item.id || '').slice(0, 12))}</span>`}${sourceHref ? `<a class="source-link" href="${esc(sourceHref)}" target="_blank" rel="noopener noreferrer" data-testid="sku-source-link-${esc(item.id)}" title="打开原始 SKU（仅内部对照）">原始 SKU ↗</a>` : ''}${item.preflight_blockers > 0 ? `<span>预检 blocker ${esc(item.preflight_blockers)}</span>` : ''}</div>` +
          (item.last_error ? `<span class="row-error" title="${esc(item.last_error)}">${esc(item.last_error)}</span>` : '') +
          `</td>` +
          `<td class="cell-shop">${esc(item.shop_user_name || '—')}</td>` +
          `<td class="num"><span class="mono">${esc(skuLabel)}</span><div class="row-sub" style="justify-content:flex-end">${stockLabel ? `<span>${stockLabel}</span>` : ''}</div></td>` +
          `<td class="num"><span class="price">${fmtMoney(item.price_cents)}</span></td>` +
          `<td>${skuBadge(item.status)}${item.status === 'create_unknown' ? '<div class="row-note">仅可对账，勿重复创建</div>' : ''}${item.status === 'publishing' ? '<div class="row-note">下一步：读回核对</div>' : ''}${item.status === 'mismatch' ? '<div class="row-note">查看 diffs 后人工处理</div>' : ''}</td>` +
          `<td class="cell-time"><span class="mono">${esc(fmtDateTime(item.updated_at))}</span><small>创建 ${esc(fmtDateTime(item.created_at))}</small></td>` +
          `<td class="actions-col"><div class="row-actions">${skuActionButtons(item, {})}</div></td>` +
          `</tr>`;
      }).join('');
    }

    if (emptyNode) {
      const showEmpty = !s.loading && !s.error && s.items.length === 0;
      emptyNode.hidden = !showEmpty;
      if (showEmpty) {
        if (hasFilter) {
          emptyNode.innerHTML = `<strong>没有匹配当前筛选的 SKU 草稿</strong>共 0 条。调整状态 / 搜索条件，或清空筛选查看全部。<div><button type="button" class="btn btn-secondary btn-sm" data-action="sku-clear-filter" data-testid="sku-clear-filter">清除筛选</button></div>`;
        } else {
          emptyNode.innerHTML = `<strong>还没有 SKU 草稿</strong>新建草稿后，先保存到本地 SQLite，再预检 → 创建到闲管家 → 上架 → 读回核对。<div><button type="button" class="btn btn-primary btn-sm" data-action="sku-new" data-testid="sku-empty-new">新建草稿</button></div>`;
        }
      } else {
        emptyNode.innerHTML = '';
      }
    }

    if (countNode) {
      if (s.loading) countNode.textContent = '加载中…';
      else if (s.error) countNode.textContent = '—';
      else countNode.textContent = `共 ${s.total} 条${hasFilter ? '（已筛选）' : ''}`;
    }

    if (footNode) {
      if (s.loaded) {
        const bits = [`已显示 ${s.items.length} / ${s.total} 条`];
        if (s.total > s.items.length) bits.push(`仅显示前 ${s.items.length} 条，请用筛选缩小范围`);
        bits.push('预检为本地校验；live 写操作均需服务端 gate + 确认');
        footNode.innerHTML = bits.map((b) => `<span>${esc(b)}</span>`).join('') + '<span class="scroll-hint">左右滑动表格查看全部列</span>';
      } else {
        footNode.innerHTML = '';
      }
    }
  }

  // =====================================================================
  // SKU · actions
  // =====================================================================
  async function withBusy(btn, fn) {
    if (btn && btn.dataset.busy === '1') return undefined;
    let prevDisabled = false;
    if (btn) {
      prevDisabled = btn.disabled === true;
      btn.dataset.busy = '1';
      btn.classList.add('is-busy');
      btn.disabled = true;
    }
    try {
      return await fn();
    } finally {
      if (btn) {
        btn.dataset.busy = '';
        btn.classList.remove('is-busy');
        if (btn.isConnected) btn.disabled = prevDisabled;
      }
    }
  }

  async function refreshSkuData(opts) {
    await Promise.allSettled([
      loadOverview({ silent: true }),
      loadSkuList({ silent: true }),
    ]);
  }

  async function runSkuPreflight(id, btn) {
    await withBusy(btn, async () => {
      try {
        const res = await apiMutate(`/skus/${encodeURIComponent(id)}/preflight`, { method: 'POST', body: {} });
        const passed = res && (res.passed !== undefined ? res.passed : (res.preflight && res.preflight.passed));
        toast(passed ? '预检通过（本地校验，无网络）。可进入「创建到闲管家」。' : '预检未通过（本地校验，无网络）：存在 blocker，请查看问题列表。', passed ? 'ok' : 'warn');
        await refreshSkuData({ silent: true });
        await openSkuDetail(id);
      } catch (err) {
        toast('预检失败：' + err.message, 'danger');
        await refreshSkuData({ silent: true });
        setErrorBox('skuError', err, { retryAction: 'sku-reload' });
      }
    });
  }

  function skuReconcileSummary(res) {
    const status = (res && (res.status || (res.sku && res.sku.status))) || '';
    const remoteStatus = res && (res.remote_product_status !== undefined ? res.remote_product_status : (res.remote && res.remote.product_status));
    const diffs = arr(res && res.diffs);
    const matched = res && res.matched;
    const remoteId = res && (res.remote_product_id || (res.sku && res.sku.remote_product_id) || (res.remote && res.remote.product_id));
    if (status === 'published') {
      return { tone: 'ok', text: `读回核对通过（实时读取）：远端商品状态 ${remoteStatus !== undefined && remoteStatus !== null ? remoteStatus : 22}，${matched === false || diffs.length ? `但存在 ${diffs.length} 项差异，请查看 diffs` : '标题 / 价格 / 库存 / SKU 数量一致'}；本地状态已标记 published。` };
    }
    if (status === 'publishing') {
      return { tone: 'info', text: `读回核对（实时读取）：远端商品状态仍为 ${remoteStatus !== undefined && remoteStatus !== null ? remoteStatus : 21}（上架中），保持 publishing；稍后可再次读回核对。` };
    }
    if (status === 'mismatch') {
      return { tone: 'danger', text: `读回核对发现差异（实时读取）：状态 mismatch，共 ${diffs.length} 项差异；请查看下方 diffs 后人工处理。` };
    }
    if (status === 'created') {
      return { tone: 'ok', text: `对账完成（实时读取）：已定位远端商品 ${remoteId || ''}，本地状态 created；下一步：上架。` };
    }
    if (status === 'needs_attention') {
      return { tone: 'warn', text: '读回核对（实时读取）：需要人工核对（needs_attention）；请检查远端状态与下方详情。' };
    }
    return { tone: 'info', text: `读回核对完成（实时读取）：当前状态 ${status || '未知'}${remoteStatus !== undefined && remoteStatus !== null ? `，远端商品状态 ${remoteStatus}` : ''}。` };
  }

  async function runSkuReconcile(id, btn) {
    await withBusy(btn, async () => {
      try {
        const res = await apiMutate(`/skus/${encodeURIComponent(id)}/reconcile`, { method: 'POST', body: {} });
        const summary = skuReconcileSummary(res);
        toast(summary.text, summary.tone === 'danger' ? 'danger' : summary.tone === 'warn' ? 'warn' : 'ok');
        await refreshSkuData({ silent: true });
        await openSkuDetail(id, { reconcile: res });
      } catch (err) {
        toast('读回核对失败：' + err.message, 'danger');
        await refreshSkuData({ silent: true });
        if (state.drawer.open && state.drawer.kind === 'sku' && String(state.drawer.key) === String(id) && state.skuDetail && state.skuDetail.data) {
          state.skuDetail.reconcileError = err;
          renderSkuDrawer();
        } else {
          setErrorBox('skuError', err, { retryAction: 'sku-reload' });
        }
      }
    });
  }

  function openCreateConfirm(id) {
    const row = state.sku.items.find((s) => String(s.id) === String(id));
    if (!row) return;
    if (row.status !== 'preflight_passed') {
      toast('仅预检通过（preflight_passed）的草稿可以创建到闲管家。', 'warn');
      return;
    }
    const gateBlockers = gateBlockersFor('live_sku');
    const blocked = !row.can_create_live || gateBlockers.length > 0;
    const bodyHtml =
      `<p>即将调用闲管家官方接口 <strong>创建商品</strong>（<strong>实时写入</strong>）。HTTP 成功只代表请求已被接受，状态记为 <code>created</code>；之后还需要「上架」与「读回核对」。</p>` +
      `<dl class="kv">` +
      `<dt>草稿</dt><dd>${esc(row.title)}</dd>` +
      `<dt>草稿 ID</dt><dd class="mono">${esc(row.id)}</dd>` +
      `<dt>店铺</dt><dd>${esc(row.shop_user_name || '—')}</dd>` +
      `<dt>价格 / 库存</dt><dd class="mono">${fmtMoney(row.price_cents)} / ${isNum(row.stock) ? esc(row.stock) : '—'}</dd>` +
      `</dl>` +
      gateBlockersHtml(gateBlockers, '服务端还会校验逐项草稿门控（类目 / 店铺白名单、预检结果、上限等）。') +
      (!row.can_create_live && !gateBlockers.length ? '<p class="confirm-danger">服务端当前判定该草稿不可创建（can_create_live = false）：请重新预检并到风险中心检查类目 / 店铺白名单。</p>' : '');
    openConfirm({
      eyebrow: 'LIVE WRITE · CREATE',
      title: '创建到闲管家？',
      bodyHtml,
      checkboxLabel: '我已确认向闲管家发出真实创建请求（实时写入），并知悉请求成功后不会自动回滚',
      okLabel: '确认创建到闲管家',
      okTestId: 'confirm-create',
      blocked,
      note: '确认后服务端会再次校验全部门控；结果未知时只能对账，绝不自动重试。',
      onConfirm: async () => {
        try {
          const res = await apiMutate(`/skus/${encodeURIComponent(row.id)}/create-live`, { method: 'POST', body: { confirmation: 'LIVE_CREATE' } });
          const remoteId = (res && (res.remote_product_id || (res.sku && res.sku.remote_product_id))) || '';
          toast(`创建请求已被官方接口接受（created）${remoteId ? ` · 远端商品 #${remoteId}` : ''}。下一步：上架 → 读回核对。`, 'ok');
          await refreshSkuData({ silent: true });
          closeConfirm();
          await openSkuDetail(row.id);
        } catch (err) {
          await refreshSkuData({ silent: true });
          throw err;
        }
      },
    });
  }

  function openPublishConfirm(id) {
    const row = state.sku.items.find((s) => String(s.id) === String(id));
    if (!row) return;
    if (row.status !== 'created') {
      toast('仅已创建（created）且仍有远端商品 ID 的草稿可以上架。', 'warn');
      return;
    }
    const gateBlockers = gateBlockersFor('live_sku');
    const blocked = !row.can_publish_live || gateBlockers.length > 0;
    const bodyHtml =
      `<p>即将调用闲管家官方接口 <strong>上架商品</strong>（<strong>实时写入</strong>）。成功只代表请求已被接受，状态记为 <code>publishing</code>；需要随后执行「读回核对」确认远端一致。</p>` +
      `<dl class="kv">` +
      `<dt>草稿</dt><dd>${esc(row.title)}</dd>` +
      `<dt>远端商品 ID</dt><dd class="mono">#${esc(row.remote_product_id || '—')}</dd>` +
      `<dt>店铺</dt><dd>${esc(row.shop_user_name || '—')}</dd>` +
      `</dl>` +
      gateBlockersHtml(gateBlockers, '服务端会再次校验全部门控与草稿状态。');
    openConfirm({
      eyebrow: 'LIVE WRITE · PUBLISH',
      title: '上架到闲管家？',
      bodyHtml,
      checkboxLabel: '我已确认向闲管家发出真实上架请求（实时写入）',
      okLabel: '确认上架',
      okTestId: 'confirm-publish',
      blocked,
      note: '上架后请立即执行「读回核对」；未核对前不会显示为已验证上架。',
      onConfirm: async () => {
        try {
          const res = await apiMutate(`/skus/${encodeURIComponent(row.id)}/publish-live`, { method: 'POST', body: { confirmation: 'LIVE_PUBLISH' } });
          const nextStep = nextStepLabel(res && res.next_step);
          toast(`上架请求已被官方接口接受（publishing）。下一步：${nextStep}。`, 'ok');
          await refreshSkuData({ silent: true });
          closeConfirm();
          await openSkuDetail(row.id);
        } catch (err) {
          await refreshSkuData({ silent: true });
          throw err;
        }
      },
    });
  }

  function openDeleteConfirm(id) {
    const row = state.sku.items.find((s) => String(s.id) === String(id));
    if (!row) return;
    const bodyHtml =
      `<p>即将删除本地 SKU 草稿（<strong>仅本地</strong>，不会调用闲管家）。服务端只允许删除从未进入 live 状态且没有远端商品 ID 的草稿。</p>` +
      `<dl class="kv"><dt>草稿</dt><dd>${esc(row.title)}</dd><dt>草稿 ID</dt><dd class="mono">${esc(row.id)}</dd><dt>当前状态</dt><dd>${skuBadge(row.status)}</dd></dl>`;
    openConfirm({
      eyebrow: 'LOCAL DELETE',
      title: '删除这份草稿？',
      bodyHtml,
      checkboxLabel: '我已确认删除该草稿，删除会写入审计日志',
      okLabel: '确认删除',
      okTestId: 'confirm-delete',
      danger: true,
      note: '如果服务端判定该草稿已进入 live 状态，会返回 409 并保持原样。',
      onConfirm: async () => {
        try {
          await apiMutate(`/skus/${encodeURIComponent(row.id)}`, { method: 'DELETE' });
          toast('草稿已删除并写入审计日志。', 'ok');
          await refreshSkuData({ silent: true });
          if (state.drawer.open && state.drawer.kind === 'sku' && String(state.drawer.key) === String(row.id)) closeDrawer();
        } catch (err) {
          await refreshSkuData({ silent: true });
          throw err;
        }
      },
    });
  }

  // =====================================================================
  // SKU · detail drawer
  // =====================================================================
  function renderIssueList(issues) {
    const list = arr(issues);
    if (!list.length) return '';
    return '<div class="issue-list">' + list.map((it) => {
      const sev = it.severity || 'blocker';
      const sevLabel = sev === 'blocker' ? 'BLOCKER' : 'WARNING';
      return `<div class="issue-item"><span class="issue-sev" data-sev="${esc(sev)}">${sevLabel}</span>` +
        `<span class="issue-msg">${esc(it.message || it.code || '')}</span>` +
        `<span class="issue-path">${esc(it.path || '')}</span></div>`;
    }).join('') + '</div>';
  }

  function renderSkuReconcileSection(res) {
    if (!res) return '';
    const s = skuReconcileSummary(res);
    const diffs = arr(res.diffs);
    const remote = res.remote;
    const remoteRows = remote && typeof remote === 'object'
      ? Object.keys(remote).map((k) => `<dt>${esc(k)}</dt><dd>${esc(fmtAny(remote[k]))}</dd>`).join('')
      : '';
    const diffsHtml = diffs.length
      ? '<div class="diff-list">' + diffs.map((d) => (
        `<div class="diff-row"><span class="diff-field">${esc(d.field || '')}</span>` +
        `<span class="diff-expected"><span class="diff-head">期望</span>${esc(fmtAny(d.expected))}</span>` +
        `<span class="diff-actual"><span class="diff-head">实际</span>${esc(fmtAny(d.actual))}</span></div>`
      )).join('') + '</div>'
      : '<p class="detail-empty">未返回字段差异（diffs 为空）。</p>';
    return `<section class="detail-section" data-testid="sku-reconcile-result">` +
      `<h3>本次读回核对结果 <span class="sec-hint">实时读取 · ${esc(fmtDate(res.verified_at))}</span></h3>` +
      `<div class="notice" data-tone="${s.tone}" style="margin-bottom:8px">${esc(s.text)}</div>` +
      (diffs.length ? diffsHtml : '') +
      (remoteRows ? `<details class="fold"><summary>远端商品摘要</summary><dl class="kv">${remoteRows}</dl></details>` : '') +
      '</section>';
  }

  function renderSkuDrawer() {
    const s = state.skuDetail;
    if (!s) return;
    if (!s.data) {
      if (s.error) {
        setDrawer({
          kind: 'sku', key: s.id, eyebrow: 'SKU DRAFT', title: 'SKU 详情',
          subHtml: `<span class="mono">${esc(s.id)}</span>`,
          bodyHtml: errorBannerHtml(s.error, { retryAction: 'sku-detail', retryId: s.id }),
        });
      } else {
        setDrawer({
          kind: 'sku', key: s.id, eyebrow: 'SKU DRAFT', title: 'SKU 详情',
          subHtml: `<span class="mono">${esc(s.id)}</span>`,
          bodyHtml: '<div class="state-block">加载 SKU 详情…</div>',
        });
      }
      return;
    }
    const data = s.data || {};
    const sku = data.sku || {};
    const draft = data.draft || sku.draft || {};
    const preflight = data.preflight || sku.preflight || null;
    const ops = data.ops || {};
    const id = sku.id || s.id;
    const status = sku.status || 'draft';
    const flags = {
      editable: ops.editable !== undefined ? ops.editable : sku.editable,
      can_preflight: ops.can_preflight !== undefined ? ops.can_preflight : sku.can_preflight,
      can_create_live: ops.can_create_live !== undefined ? ops.can_create_live : sku.can_create_live,
      can_publish_live: ops.can_publish_live !== undefined ? ops.can_publish_live : sku.can_publish_live,
      can_reconcile: ops.can_reconcile !== undefined ? ops.can_reconcile : sku.can_reconcile,
      can_delete: ops.can_delete !== undefined ? ops.can_delete : sku.can_delete,
      status,
    };
    const u = Object.assign({}, normalizeSku(sku), flags, { id });
    const failingGates = arr(data.gates).filter((g) => g && g.ok === false);
    const createBlockers = dedupeBlockers(ops.create_blockers, gateBlockersFor('live_sku'));
    const publishBlockers = dedupeBlockers(ops.publish_blockers, gateBlockersFor('live_sku'));
    const title = draft.title || sku.title || '未命名草稿';
    const sourceHref = safeSourceUrl(draft.source_url || sku.source_url || '');
    const remoteLabel = u.remote_product_id ? `远端 #${esc(u.remote_product_id)}${isNum(u.remote_product_status) ? ` · 状态 ${esc(u.remote_product_status)}` : ''}` : '';
    const sub = `${skuBadge(status)} <span class="mono">${esc(id)}</span>${remoteLabel ? ` <span>${remoteLabel}</span>` : ''}`;

    const parts = [];
    if (s.reconcileError) {
      parts.push(`<div class="error-banner" role="alert">${errorBannerHtml(s.reconcileError)}</div>`);
    }
    if (s.reconcile) parts.push(renderSkuReconcileSection(s.reconcile));

    const blockersForNow = status === 'preflight_passed' ? createBlockers : (status === 'created' ? publishBlockers : []);
    parts.push(`<section class="detail-section">` +
      `<h3>操作 <span class="sec-hint">服务端 flag 驱动；live 写入需确认</span></h3>` +
      `<div class="detail-actions">${skuActionButtons(u, { inDrawer: true })}</div>` +
      (u.last_error ? `<p class="row-error" style="margin-top:8px">最近错误：${esc(u.last_error)}</p>` : '') +
      (blockersForNow.length ? `<div style="margin-top:10px"><div class="card-meta" style="margin-bottom:4px">当前写入门控 / 阻塞项</div>${blockerListHtml(blockersForNow)}</div>` : '') +
      `<p class="stage-note">状态机：草稿 → 预检 → 创建（created）→ 上架（publishing）→ 读回核对（published）。读回一致前不会显示为已验证上架；<strong>create_unknown 仅可对账，不会重复创建</strong>。</p>` +
      `</section>`);

    // Preflight
    if (preflight) {
      const passed = preflight.passed === true;
      const issues = arr(preflight.issues);
      const warnings = arr(preflight.warnings);
      parts.push(`<section class="detail-section" data-testid="sku-preflight-result">` +
        `<h3>预检结果 <span class="sec-hint">本地校验 · 无网络 · ${esc(fmtDate(preflight.checked_at || preflight.checkedAt))}</span></h3>` +
        `<div class="detail-split">${passed ? '<span class="badge" data-tone="ok">预检通过</span>' : '<span class="badge" data-tone="danger">预检未通过</span>'}` +
        `<span class="hint">关联状态：${skuBadge(status)}</span></div>` +
        (issues.length ? renderIssueList(issues) : '<p class="detail-empty">没有 blocker / warning 问题。</p>') +
        (warnings.length ? `<div class="card-meta" style="margin-top:8px">warnings（不阻断）</div>${warnings.map((w) => `<div class="detail-empty">· ${esc(typeof w === 'string' ? w : (w.message || w.code || ''))}</div>`).join('')}` : '') +
        (preflight.derived ? `<dl class="kv"><dt>派生 price_cents</dt><dd class="mono">${esc(preflight.derived.price_cents)}（${fmtMoney(preflight.derived.price_cents)}）</dd><dt>派生 stock</dt><dd class="mono">${esc(preflight.derived.stock)}</dd></dl>` : '') +
        `</section>`);
    } else {
      parts.push(`<section class="detail-section"><h3>预检结果</h3><p class="detail-empty">尚未预检。预检为<strong>本地校验，不发起网络请求</strong>；预检通过后才能创建到闲管家。</p></section>`);
    }

    // Draft summary
    const images = arr(draft.images);
    const pv = arr(draft.channel_pv);
    const skuItems = arr(draft.sku_items);
    const skuListHtml = skuItems.length
      ? '<div class="history-list">' + skuItems.map((it) => (
        `<div class="history-item"><div class="history-time">${esc(it.sku_text || '')}</div><div class="history-body">` +
        `<span class="mono">${fmtMoney(it.price_cents)}</span> · 库存 <span class="mono">${esc(it.stock)}</span>` +
        `${it.outer_id ? ` · outer_id <span class="mono">${esc(it.outer_id)}</span>` : ''}</div></div>`
      )).join('') + '</div>'
      : `<p class="detail-empty">单规格：${fmtMoney(draft.price_cents)} · 库存 ${esc(draft.stock ?? '—')}</p>`;
    parts.push(`<section class="detail-section"><h3>本地草稿摘要</h3>` +
      `<dl class="kv">` +
      `<dt>标题</dt><dd>${esc(draft.title || '—')}</dd>` +
      `<dt>店铺</dt><dd>${esc(draft.shop_user_name || '—')}</dd>` +
      `<dt>类目 ID</dt><dd class="mono">${esc(draft.channel_cat_id ?? '—')}</dd>` +
      `<dt>item / sp / 成色</dt><dd class="mono">${esc(draft.item_biz_type ?? '—')} / ${esc(draft.sp_biz_type ?? '—')} / ${esc(draft.stuff_status ?? '—')}</dd>` +
      `<dt>物流方式 / 运费</dt><dd>${esc(draft.express_way ?? '—')} · <span class="mono">${fmtMoney(draft.express_fee)}</span></dd>` +
      `<dt>省 / 市 / 区</dt><dd class="mono">${esc(draft.province ?? '—')} / ${esc(draft.city ?? '—')} / ${esc(draft.district ?? '—')}</dd>` +
      `<dt>outer_id</dt><dd class="mono">${esc(draft.outer_id || '—')}</dd>` +
      `<dt>原始 SKU 链接</dt><dd>${sourceHref ? `<a class="source-link" href="${esc(sourceHref)}" target="_blank" rel="noopener noreferrer" data-testid="sku-detail-source-link">打开原始 SKU ↗</a><div class="source-url mono">${esc(sourceHref)}</div>` : '—'}</dd>` +
      `<dt>service_support</dt><dd>${esc(draft.service_support || '—')}</dd>` +
      `<dt>图片</dt><dd>${images.length} 张${images.length ? ` · <span class="mono">${esc(images[0])}</span>` : ''}</dd>` +
      `<dt>channel_pv</dt><dd>${pv.length} 条${pv.length ? ' · <span class="mono">已填写</span>' : ' · 未填写'}</dd>` +
      `<dt>价格 / 库存</dt><dd class="mono">${fmtMoney(draft.price_cents)} / ${esc(draft.stock ?? '—')}</dd>` +
      `<dt>创建 / 更新</dt><dd>${esc(fmtDate(sku.created_at))} / ${esc(fmtDate(sku.updated_at))}</dd>` +
      `</dl>` +
      `<div class="card-meta" style="margin-top:10px">描述 content</div><p class="detail-empty" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(draft.content ?? draft.description ?? '—')}</p>` +
      `<div class="card-meta" style="margin-top:10px">规格 sku_items（${skuItems.length} 行${skuItems.length === 0 ? ' · 单规格' : ''}）</div>${skuListHtml}` +
      `</section>`);

    // Payload
    const payload = sku.payload || data.payload || (preflight && preflight.payload) || draft.payload || null;
    if (payload) {
      parts.push(`<section class="detail-section"><h3>创建 payload <span class="sec-hint">发送给闲管家的 canonical 请求体</span></h3>` +
        `<div class="json-block"><div class="json-block-head"><span>payload</span><span class="mono">POST /api/open/product/create</span></div><pre>${esc(JSON.stringify(payload, null, 2))}</pre></div></section>`);
    }

    setDrawer({ kind: 'sku', key: id, eyebrow: 'SKU DRAFT', title, subHtml: sub, bodyHtml: parts.join('') });
  }

  async function openSkuDetail(id, opts) {
    if (!id) return;
    const options = opts || {};
    state.skuDetail = { id, data: null, error: null, reconcile: options.reconcile || null, reconcileError: null, loading: true };
    if (!(state.drawer.open && state.drawer.kind === 'sku' && String(state.drawer.key) === String(id))) {
      state.drawer = { open: true, kind: 'sku', key: id };
      $('drawerEyebrow').textContent = 'SKU DRAFT';
      $('drawerTitle').textContent = 'SKU 详情';
      $('drawerSub').innerHTML = `<span class="mono">${esc(id)}</span>`;
      $('drawerBody').innerHTML = '<div class="state-block">加载 SKU 详情…</div>';
      if ($('drawer').hidden) openOverlay('drawer');
    }
    renderSkuDrawer();
    try {
      const detail = await apiRequest(`/skus/${encodeURIComponent(id)}`);
      if (!state.drawer.open || state.drawer.kind !== 'sku' || String(state.drawer.key) !== String(id)) return;
      state.skuDetail = {
        id, data: detail || {}, error: null,
        reconcile: state.skuDetail ? state.skuDetail.reconcile : null,
        reconcileError: null,
        loading: false,
      };
      renderSkuDrawer();
    } catch (err) {
      if (!state.drawer.open || state.drawer.kind !== 'sku' || String(state.drawer.key) !== String(id)) return;
      state.skuDetail = { id, data: null, error: err, reconcile: null, reconcileError: null, loading: false };
      renderSkuDrawer();
    }
  }

  // =====================================================================
  // SKU · draft form modal
  // =====================================================================
  function setSelectValue(id, value) {
    const sel = $(id);
    if (!sel) return;
    const v = String(value);
    if (!Array.from(sel.options).some((o) => o.value === v)) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = `${v}（当前值）`;
      sel.appendChild(opt);
    }
    sel.value = v;
  }

  function updateCounters() {
    const tCount = weightedLen($('fTitle').value);
    const cCount = weightedLen($('fContent').value);
    const tNode = $('fTitleCount');
    const cNode = $('fContentCount');
    if (tNode) { tNode.textContent = `${tCount} / 60`; tNode.dataset.over = tCount > 60 ? 'true' : 'false'; }
    if (cNode) { cNode.textContent = `${cCount} / 5000`; cNode.dataset.over = (cCount > 5000 || (cCount > 0 && cCount < 5)) ? 'true' : 'false'; }
  }

  function addSkuRow(item, opts) {
    const it = item || {};
    const options = opts || {};
    const wrap = $('skuRows');
    if (!wrap) return;
    const priceYuan = isNum(it.price_cents) ? (Number(it.price_cents) / 100).toFixed(2) : '';
    const html = `<div class="sku-row">` +
      `<div class="form-field field-sku-text"><label>sku_text</label><input class="input mono" data-field="sku_text" type="text" autocomplete="off" spellcheck="false" placeholder="颜色:黑色;内存:512G" value="${esc(it.sku_text || '')}"></div>` +
      `<div class="form-field"><label>价格（元）</label><input class="input" data-field="price_yuan" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="0.00" value="${esc(priceYuan)}"></div>` +
      `<div class="form-field"><label>库存</label><input class="input" data-field="stock" type="number" min="0" max="9999" step="1" inputmode="numeric" placeholder="0" value="${esc(isNum(it.stock) ? String(it.stock) : '')}"></div>` +
      `<div class="form-field"><label>outer_id（可选）</label><input class="input mono" data-field="outer_id" type="text" autocomplete="off" spellcheck="false" value="${esc(it.outer_id || '')}"></div>` +
      `<button type="button" class="btn btn-ghost btn-xs row-remove" aria-label="移除该规格行">移除</button>` +
      `</div>`;
    wrap.insertAdjacentHTML('beforeend', html);
    if (options.focus !== false) {
      const input = wrap.querySelector('.sku-row:last-child [data-field="sku_text"]');
      if (input) input.focus();
    }
  }

  function readSkuRows() {
    return Array.from($('skuRows').querySelectorAll('.sku-row')).map((row) => ({
      sku_text: (row.querySelector('[data-field="sku_text"]') || {}).value || '',
      priceYuan: (row.querySelector('[data-field="price_yuan"]') || {}).value || '',
      stock: (row.querySelector('[data-field="stock"]') || {}).value || '',
      outer_id: (row.querySelector('[data-field="outer_id"]') || {}).value || '',
    }));
  }

  function updateSkuRowsState() {
    const rows = readSkuRows();
    const n = rows.length;
    const multi = n >= 2;
    const priceInput = $('fPriceYuan');
    const stockInput = $('fStock');
    if (priceInput) priceInput.disabled = multi;
    if (stockInput) stockInput.disabled = multi;
    const derived = $('fDerived');
    const rowsError = $('skuRowsError');
    const rowsEmpty = $('skuRowsEmpty');
    let derivedText = '';
    let rowErrorText = '';
    if (n === 0) {
      derivedText = '单规格：使用上方基础价 / 库存';
    } else if (n === 1) {
      derivedText = '无效：多规格至少 2 行，或移除该行改用单规格';
      rowErrorText = '恰好 1 行规格无效：请再添加至少 1 行，或移除该行改用单规格。';
    } else if (n > 100) {
      derivedText = `超过上限：当前 ${n} 行，最多 100 行`;
      rowErrorText = `SKU 行最多 100 行，当前 ${n} 行。`;
    } else {
      const parsed = rows.map((r) => ({ price: parseYuanToCents(r.priceYuan), stock: parseIntStrict(r.stock) }));
      const allValid = parsed.every((p) => p.price !== null && p.price >= 1 && p.stock !== null && p.stock <= 9999);
      if (allValid) {
        const minCents = Math.min(...parsed.map((p) => p.price));
        const sumStock = parsed.reduce((a, p) => a + p.stock, 0);
        derivedText = `多规格：最低价 ${fmtMoney(minCents)} / 总库存 ${sumStock}（由 ${n} 行派生，基础价 / 库存不可手改）`;
      } else {
        derivedText = '多规格：请先为每一行填写有效价格（≥ 0.01 元）与库存（0–9999 整数）';
      }
    }
    if (derived) derived.textContent = derivedText;
    if (rowsEmpty) rowsEmpty.hidden = n > 0;
    if (rowsError) {
      rowsError.hidden = !rowErrorText;
      rowsError.textContent = rowErrorText;
    }
    updateCounters();
  }

  function fillSkuForm(draft, id) {
    const form = $('skuForm');
    form.reset();
    $('skuRows').innerHTML = '';
    clearErrorBox('skuFormError');
    setFieldError('skuRowsError', '');
    $('skuRowsError').hidden = true;
    $('catalogResult').hidden = true;
    $('catalogResult').innerHTML = '';
    $('catalogHint').textContent = '需要服务端凭据；不读取也可直接粘贴类目 ID。';
    state.catalog = [];
    $('skuFormId').value = id || '';
    if (!draft) {
      const shops = arr(currentSource() && currentSource().shops);
      $('fShop').value = shops.length === 1 ? String(shops[0].user_name || '') : '';
      $('fSourceUrl').value = '';
      $('fExpressFee').value = '0';
      $('fItemBizType').value = '2';
      $('fSpBizType').value = '2';
      $('fStuffStatus').value = '0';
      $('fExpressWay').value = '1';
    } else {
      const d = draft;
      $('fTitle').value = d.title || '';
      $('fContent').value = d.content !== undefined ? d.content : (d.description || '');
      $('fShop').value = d.shop_user_name || '';
      $('fCatId').value = d.channel_cat_id !== undefined && d.channel_cat_id !== null ? String(d.channel_cat_id) : '';
      if (d.item_biz_type !== undefined && d.item_biz_type !== null) setSelectValue('fItemBizType', d.item_biz_type);
      if (d.sp_biz_type !== undefined && d.sp_biz_type !== null) setSelectValue('fSpBizType', d.sp_biz_type);
      if (d.stuff_status !== undefined && d.stuff_status !== null) setSelectValue('fStuffStatus', d.stuff_status);
      if (d.express_way !== undefined && d.express_way !== null) setSelectValue('fExpressWay', d.express_way);
      $('fProvince').value = d.province !== undefined && d.province !== null ? String(d.province) : '';
      $('fCity').value = d.city !== undefined && d.city !== null ? String(d.city) : '';
      $('fDistrict').value = d.district !== undefined && d.district !== null ? String(d.district) : '';
      $('fOuterId').value = d.outer_id || '';
      $('fSourceUrl').value = d.source_url || '';
      $('fExpressFee').value = isNum(d.express_fee) ? (Number(d.express_fee) / 100).toFixed(2) : '0';
      $('fServiceSupport').value = d.service_support || '';
      $('fImages').value = arr(d.images).join('\n');
      $('fChannelPv').value = arr(d.channel_pv).length ? JSON.stringify(d.channel_pv, null, 2) : '';
      $('fPriceYuan').value = isNum(d.price_cents) ? (Number(d.price_cents) / 100).toFixed(2) : '';
      $('fStock').value = d.stock !== undefined && d.stock !== null ? String(d.stock) : '';
      arr(d.sku_items).forEach((it) => addSkuRow(it, { focus: false }));
    }
    updateCounters();
    updateSkuRowsState();
  }

  function openSkuModal() {
    clearErrorBox('skuFormError');
    openOverlay('skuModal');
    requestAnimationFrame(() => {
      try { $('fTitle').focus({ preventScroll: true }); } catch (err) { /* noop */ }
    });
  }

  function closeSkuModal(force) {
    if (state.savingSku && !force) return;
    closeOverlay('skuModal');
    state.skuFormId = null;
  }

  async function openSkuForm(id, trigger) {
    if (!id) {
      $('skuFormTitle').textContent = '新建 SKU 草稿';
      $('skuFormModeHint').textContent = '保存后仅写入本地 SQLite，不会调用上游。保存并预检会紧接着做本地校验。';
      fillSkuForm(null, '');
      state.skuFormId = null;
      openSkuModal();
      return;
    }
    const run = async () => {
      try {
        const detail = await apiRequest(`/skus/${encodeURIComponent(id)}`);
        const draft = (detail && (detail.draft || (detail.sku && detail.sku.draft))) || {};
        const skuId = (detail && detail.sku && detail.sku.id) || id;
        $('skuFormTitle').textContent = '编辑 SKU 草稿';
        $('skuFormModeHint').textContent = `正在编辑草稿 ${skuId}。保存只更新本地 SQLite；若草稿已进入 live 状态，服务端会返回 409。`;
        fillSkuForm(draft, skuId);
        state.skuFormId = skuId;
        openSkuModal();
      } catch (err) {
        toast('加载草稿失败：' + err.message, 'danger');
        if (state.drawer.open && state.drawer.kind === 'sku') {
          state.skuDetail = { id, data: null, error: err, reconcile: null, reconcileError: null, loading: false };
          renderSkuDrawer();
        }
      }
    };
    if (trigger) await withBusy(trigger, run);
    else await run();
  }

  function collectSkuForm() {
    const errors = [];
    const id = $('skuFormId').value || null;
    const title = $('fTitle').value.trim();
    const content = $('fContent').value.trim();
    const shop = $('fShop').value.trim();
    const cat = $('fCatId').value.trim();
    const images = splitLines($('fImages').value);
    const outer_id = $('fOuterId').value.trim();
    const source_url = $('fSourceUrl').value.trim();
    const service_support = $('fServiceSupport').value.trim();
    const item_biz_type = parseInt($('fItemBizType').value, 10);
    const sp_biz_type = parseInt($('fSpBizType').value, 10);
    const stuff_status = parseInt($('fStuffStatus').value, 10);
    const express_way = parseInt($('fExpressWay').value, 10);
    const province = parseIntStrict($('fProvince').value);
    const city = parseIntStrict($('fCity').value);
    const district = parseIntStrict($('fDistrict').value);

    if (!title) errors.push('标题（title）必填。');
    else if (weightedLen(title) > 60) errors.push(`标题加权长度 ${weightedLen(title)} 超过 60。`);
    if (!content) errors.push('描述（content）必填。');
    else if (weightedLen(content) < 5) errors.push(`描述加权长度 ${weightedLen(content)} 小于 5。`);
    else if (weightedLen(content) > 5000) errors.push(`描述加权长度 ${weightedLen(content)} 超过 5000。`);
    if (!shop) errors.push('店铺 user_name 必填。');
    if (!cat) errors.push('类目 ID（channel_cat_id）必填。');
    if (!images.length) errors.push('至少需要 1 张图片 URL（每行一个）。');
    else if (images.length > 30) errors.push(`图片最多 30 张，当前 ${images.length} 张。`);
    if (!Number.isFinite(item_biz_type)) errors.push('item_biz_type 无效。');
    if (!Number.isFinite(sp_biz_type)) errors.push('sp_biz_type 无效。');
    if (!Number.isFinite(stuff_status)) errors.push('stuff_status 无效。');
    if (![1, 2, 3, 5].includes(express_way)) errors.push('express_way 必须是 1 / 2 / 3 / 5。');
    if (province === null || province <= 0) errors.push('province 必须是正整数数字代码。');
    if (city === null || city <= 0) errors.push('city 必须是正整数数字代码。');
    if (district === null || district <= 0) errors.push('district 必须是正整数数字代码。');
    if (outer_id && weightedLen(outer_id) > 64) errors.push('outer_id 不能超过 64 加权字符。');
    if (source_url) {
      if (source_url.length > 2048) errors.push('原始 SKU 链接最多 2048 个字符。');
      else {
        try {
          const sourceU = new URL(source_url);
          if (sourceU.protocol !== 'http:' && sourceU.protocol !== 'https:') errors.push('原始 SKU 链接必须是 http(s) 绝对 URL。');
          else if (sourceU.username || sourceU.password) errors.push('原始 SKU 链接不能携带用户名或密码。');
        } catch (e) {
          errors.push('原始 SKU 链接不是合法 URL。');
        }
      }
    }

    let express_fee = 0;
    const feeRaw = $('fExpressFee').value.trim();
    if (feeRaw !== '') {
      const parsedFee = parseYuanToCents(feeRaw);
      if (parsedFee === null) errors.push('运费 express_fee 必须是非负金额（最多两位小数）。');
      else express_fee = parsedFee;
    }

    let channel_pv = [];
    const pvRaw = $('fChannelPv').value.trim();
    if (pvRaw) {
      try {
        const parsed = JSON.parse(pvRaw);
        if (!Array.isArray(parsed)) errors.push('channel_pv 必须是 JSON 数组。');
        else channel_pv = parsed;
      } catch (e) {
        errors.push('channel_pv 不是合法 JSON：' + e.message);
      }
    }

    const rows = readSkuRows();
    let sku_items = [];
    let price_cents = null;
    let stock = null;
    if (rows.length === 1) {
      errors.push('多规格至少需要 2 行；恰好 1 行无效。请再添加一行，或移除该行改用单规格。');
    } else if (rows.length >= 2) {
      if (rows.length > 100) errors.push(`SKU 行最多 100 行，当前 ${rows.length} 行。`);
      const seen = new Set();
      const computed = [];
      rows.forEach((r, i) => {
        const idx = `第 ${i + 1} 行`;
        const text = r.sku_text.trim();
        if (!text) errors.push(`${idx}：sku_text 必填。`);
        else {
          if (seen.has(text)) errors.push(`${idx}：sku_text 重复（${text}）。`);
          seen.add(text);
        }
        const pc = parseYuanToCents(r.priceYuan);
        if (pc === null || pc < 1) errors.push(`${idx}：价格必须 ≥ 0.01 元且最多两位小数。`);
        else if (pc > 9999999900) errors.push(`${idx}：价格超过上限。`);
        const st = parseIntStrict(r.stock);
        if (st === null || st < 0 || st > 9999) errors.push(`${idx}：库存必须是 0–9999 的整数。`);
        const oid = r.outer_id.trim();
        if (oid && weightedLen(oid) > 64) errors.push(`${idx}：outer_id 超过 64 加权字符。`);
        if (text && pc !== null && pc >= 1 && pc <= 9999999900 && st !== null && st >= 0 && st <= 9999) {
          computed.push({ sku_text: text, price_cents: pc, stock: st, ...(oid ? { outer_id: oid } : {}) });
        }
      });
      if (computed.length === rows.length) {
        sku_items = computed;
        price_cents = Math.min(...computed.map((s) => s.price_cents));
        stock = computed.reduce((a, s) => a + s.stock, 0);
      }
    } else {
      const pc = parseYuanToCents($('fPriceYuan').value);
      if (pc === null || pc < 1) errors.push('单规格：基础价必须 ≥ 0.01 元（最多两位小数）。');
      const st = parseIntStrict($('fStock').value);
      if (st === null || st < 1 || st > 399960) errors.push('单规格：基础库存必须是 1–399960 的整数。');
      price_cents = pc;
      stock = st;
    }

    const draft = {
      title, content,
      shop_user_name: shop,
      channel_cat_id: cat,
      item_biz_type, sp_biz_type, stuff_status, express_way,
      province, city, district,
      outer_id,
      source_url,
      express_fee,
      service_support,
      images,
      channel_pv,
      sku_items,
      price_cents,
      stock,
    };
    return { id, draft, errors };
  }

  function setSkuFormErrors(lines) {
    const node = $('skuFormError');
    if (!node) return;
    const list = arr(lines).filter(Boolean);
    if (!list.length) { node.hidden = true; node.innerHTML = ''; return; }
    node.hidden = false;
    node.innerHTML = `<strong>请修正以下问题后再保存（${list.length}）：</strong>` +
      list.map((line) => `<span class="error-detail">· ${esc(line)}</span>`).join('');
    node.scrollIntoView({ block: 'nearest' });
  }

  async function saveSkuForm(opts) {
    const options = opts || {};
    if (state.savingSku) return;
    let collected;
    try {
      collected = collectSkuForm();
    } catch (err) {
      setSkuFormErrors([err.message || String(err)]);
      return;
    }
    if (collected.errors.length) {
      setSkuFormErrors(collected.errors);
      toast(`请先修正 ${collected.errors.length} 个表单问题。`, 'warn');
      return;
    }
    const id = collected.id;
    state.savingSku = true;
    setBusyButton('skuSaveBtn', true);
    setBusyButton('skuSavePreflightBtn', true);
    clearErrorBox('skuFormError');
    let savedId = id;
    try {
      let saved;
      if (id) saved = await apiMutate(`/skus/${encodeURIComponent(id)}`, { method: 'PATCH', body: collected.draft });
      else saved = await apiMutate('/skus', { method: 'POST', body: collected.draft });
      savedId = (saved && saved.sku && saved.sku.id) || (saved && saved.id) || id;
    } catch (err) {
      setSkuFormErrors(errorLines(err));
      toast('保存草稿失败：' + err.message, 'danger');
      state.savingSku = false;
      setBusyButton('skuSaveBtn', false);
      setBusyButton('skuSavePreflightBtn', false);
      return;
    }
    state.savingSku = false;
    setBusyButton('skuSaveBtn', false);
    setBusyButton('skuSavePreflightBtn', false);
    closeSkuModal(true);
    await refreshSkuData({ silent: true });

    if (!options.preflight) {
      toast(id ? '草稿已更新并保存到本地 SQLite。' : '草稿已创建并保存到本地 SQLite。', 'ok');
      if (state.drawer.open && state.drawer.kind === 'sku' && String(state.drawer.key) === String(savedId)) await openSkuDetail(savedId);
      return;
    }

    // Save succeeded; run local preflight separately so a preflight error does not look like a save failure.
    try {
      const res = await apiMutate(`/skus/${encodeURIComponent(savedId)}/preflight`, { method: 'POST', body: {} });
      const passed = res && (res.passed !== undefined ? res.passed : (res.preflight && res.preflight.passed));
      toast(passed ? '草稿已保存；预检通过（本地校验，无网络）。' : '草稿已保存；预检未通过（本地校验，无网络），请查看 blocker。', passed ? 'ok' : 'warn');
      await refreshSkuData({ silent: true });
      await openSkuDetail(savedId);
    } catch (err) {
      toast('草稿已保存，但预检失败：' + err.message, 'danger');
      await refreshSkuData({ silent: true });
      await openSkuDetail(savedId);
    }
  }

  function setBusyButton(id, busy) {
    const btn = $(id);
    if (!btn) return;
    btn.classList.toggle('is-busy', !!busy);
    btn.disabled = !!busy;
  }

  async function loadCatalog(btn) {
    const item = $('fItemBizType').value;
    const sp = $('fSpBizType').value;
    const result = $('catalogResult');
    const hint = $('catalogHint');
    await withBusy(btn, async () => {
      hint.textContent = '读取中（实时读取）…';
      try {
        const data = await apiRequest('/catalog/categories', { query: { item_biz_type: item, sp_biz_type: sp } });
        const items = arr(data && data.items);
        state.catalog = items;
        result.hidden = false;
        if (!items.length) {
          result.innerHTML = '<div class="catalog-empty">未读取到可用类目（可能是授权范围内没有该行业类目）。仍可直接粘贴类目 ID。</div>';
          hint.textContent = '实时读取完成：0 条。';
          return;
        }
        const shown = items.slice(0, 80);
        result.innerHTML = shown.map((c, idx) => (
          `<button type="button" class="catalog-option" data-action="catalog-pick" data-idx="${idx}">` +
          `<span>${esc(c.channel_cat_name || '(未命名类目)')}</span><span class="mono">${esc(c.channel_cat_id || '')}</span></button>`
        )).join('') + (items.length > shown.length ? `<div class="catalog-empty">仅显示前 ${shown.length} / ${items.length} 条；可直接粘贴目标类目 ID。</div>` : '');
        hint.textContent = `实时读取完成：${items.length} 条类目。点击某条填入 channel_cat_id。`;
      } catch (err) {
        result.hidden = false;
        result.innerHTML = `<div class="catalog-empty">${esc(errorLines(err).join(' '))}</div>`;
        hint.textContent = '读取类目失败（需要服务端凭据）。仍可直接粘贴类目 ID。';
      }
    });
  }

  function pickCatalog(idx) {
    const cat = state.catalog[Number(idx)];
    if (!cat) return;
    $('fCatId').value = String(cat.channel_cat_id || '');
    $('catalogHint').textContent = `已选择：${cat.channel_cat_name || ''}（${cat.channel_cat_id}）`;
  }

  // =====================================================================
  // Fulfillment · list
  // =====================================================================
  function normalizeOrderItem(item) {
    const raw = item || {};
    const st = raw.state || raw.fulfillment_state || 'ready';
    return {
      order_no: String(raw.order_no || ''),
      title: raw.title || '',
      sku_text: raw.sku_text || '',
      sku_id: raw.sku_id || '',
      product_id: raw.product_id || '',
      item_id: raw.item_id == null ? '' : String(raw.item_id),
      quantity: raw.quantity === undefined || raw.quantity === null ? 1 : raw.quantity,
      pay_amount_cents: raw.pay_amount_cents,
      order_status: Number(raw.order_status),
      refund_status: raw.refund_status === undefined ? null : raw.refund_status,
      order_time: raw.order_time || null,
      synced_at: raw.synced_at || null,
      state: st,
      send_way: raw.send_way === undefined ? null : raw.send_way,
      attempts: raw.attempts === undefined ? 0 : raw.attempts,
      last_error: raw.last_error || '',
      last_operation_id: raw.last_operation_id || '',
      last_accepted_at: raw.last_accepted_at || null,
      last_reconciled_at: raw.last_reconciled_at || null,
      remote_order_status: raw.remote_order_status === undefined ? null : raw.remote_order_status,
      updated_at: raw.updated_at || null,
      note: raw.note || '',
      has_cards: raw.has_cards === true,
      cards_count: Number(raw.cards_count || 0),
    };
  }

  function normalizeOrderDetail(raw) {
    const data = raw || {};
    const o = data.order || {};
    const f = data.fulfillment || {};
    const stateName = data.state || f.state || 'ready';
    return {
      order: {
        order_no: String(o.order_no || data.order_no || ''),
        title: o.title || '',
        sku_text: o.sku_text || '',
        sku_id: o.sku_id || '',
        product_id: o.product_id || '',
        item_id: o.item_id == null ? '' : String(o.item_id),
        quantity: o.quantity === undefined || o.quantity === null ? 1 : o.quantity,
        pay_amount_cents: o.pay_amount_cents,
        order_status: Number(o.order_status !== undefined ? o.order_status : (f.remote_order_status !== undefined ? f.remote_order_status : NaN)),
        refund_status: o.refund_status === undefined ? null : o.refund_status,
        order_time: o.order_time || null,
        synced_at: o.synced_at || null,
      },
      fulfillment: {
        state: stateName,
        send_way: f.send_way === undefined ? null : f.send_way,
        attempts: f.attempts === undefined ? 0 : f.attempts,
        last_operation_id: f.last_operation_id || '',
        last_error: f.last_error || '',
        last_accepted_at: f.last_accepted_at || null,
        last_reconciled_at: f.last_reconciled_at || null,
        remote_order_status: f.remote_order_status === undefined ? null : f.remote_order_status,
        updated_at: f.updated_at || null,
        note: f.note || '',
      },
      state: stateName,
      cards: data.cards || null,
      gates: arr(data.gates),
      ops: data.ops || {},
      audit: arr(data.audit),
      history: arr(data.history),
    };
  }

  function fillFulfillmentControls() {
    const search = $('fulfillmentSearch');
    if (search && search.value !== (state.params.q || '')) search.value = state.params.q || '';
  }

  function syncFulfillmentFromControls(opts) {
    const options = opts || {};
    const p = {};
    const statusVal = options.status !== undefined ? options.status : (state.params.status || '');
    const q = $('fulfillmentSearch').value.trim();
    if (statusVal) p.status = statusVal;
    if (q) p.q = q;
    pushUrl('fulfillment', p, { replace: !!options.replace, apply: true });
  }

  async function loadOrders(opts) {
    const options = opts || {};
    const params = state.params;
    const query = { limit: 200 };
    if (params.status) query.status = params.status;
    if (params.q) query.q = params.q;
    const key = JSON.stringify(query);
    const sameKey = state.orders.key === key && state.orders.loaded;
    const silent = options.silent === true || sameKey;
    const seq = ++state.orders.seq;
    if (!silent) {
      state.orders.loading = true;
      state.orders.error = null;
      state.orders.loaded = false;
      state.orders.items = [];
      state.orders.key = key;
      renderOrdersState();
    }
    try {
      const data = await apiRequest('/orders', { query });
      if (seq !== state.orders.seq) return;
      state.orders.items = arr(data && data.items).map(normalizeOrderItem);
      state.orders.total = isNum(data && data.total) ? Number(data.total) : state.orders.items.length;
      state.orders.counts = (data && data.counts) || null;
      state.orders.key = key;
      state.orders.loaded = true;
      state.orders.loading = false;
      state.orders.error = null;
      renderOrdersState();
      renderFulfillmentStats();
    } catch (err) {
      if (seq !== state.orders.seq) return;
      state.orders.loading = false;
      state.orders.error = err;
      state.orders.items = [];
      state.orders.total = 0;
      state.orders.loaded = false;
      state.orders.key = key;
      renderOrdersState();
    }
  }

  function orderStateExtra(o) {
    switch (o.state) {
      case 'ready': return '可演练 / 发货';
      case 'sending': return '发送中，勿重复操作';
      case 'accepted': return '待读回核对';
      case 'unknown': return '仅可对账，勿重发';
      case 'delivered': return '已读回确认';
      case 'failed': return '需人工处理';
      case 'blocked': return '阻塞，需人工核对';
      default: return '';
    }
  }

  function renderOrdersState() {
    const s = state.orders;
    const tbody = $('fulfillmentTbody');
    const loadingNode = $('fulfillmentLoading');
    const emptyNode = $('fulfillmentEmpty');
    const errorNode = $('fulfillmentError');
    const countNode = $('fulfillmentCount');
    const footNode = $('fulfillmentFoot');
    const hasFilter = !!(state.params.status || state.params.q);

    if (loadingNode) loadingNode.hidden = !(s.loading && !s.items.length);
    if (errorNode) {
      if (s.error) { errorNode.hidden = false; errorNode.innerHTML = errorBannerHtml(s.error, { retryAction: 'fulfillment-reload' }); }
      else { errorNode.hidden = true; errorNode.innerHTML = ''; }
    }
    document.querySelectorAll('#fulfillmentChips .chip').forEach((chip) => {
      const on = (chip.dataset.fulfillView || '') === (state.params.status || '');
      chip.classList.toggle('is-active', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    if (tbody) {
      tbody.innerHTML = s.items.map((o) => {
        const isReady = o.state === 'ready' || o.state === 'failed';
        const canSendNow = isReady && o.order_status === 12;
        const gateBlockers = gateBlockersFor('live_fulfill');
        let quickBtn = '';
        if (isReady) {
          const disabled = !canSendNow || gateBlockers.length > 0;
          const title = !canSendNow
            ? `缓存订单状态为 ${isNum(o.order_status) ? o.order_status : '未知'}，仅 12 待发货可发货；请先对账刷新。`
            : (gateBlockers.length ? 'live 发货门控未通过；请到风险中心处理：' + gateBlockers.map((b) => b.message || b.code).join('；') : '实时写入：发货（需确认）');
          quickBtn = `<button type="button" class="btn btn-xs btn-secondary" data-action="order-send" data-order-no="${esc(o.order_no)}" data-testid="order-send-${esc(o.order_no)}"${disabled ? ' disabled' : ''} title="${esc(title)}">发货</button>`;
        } else {
          quickBtn = `<button type="button" class="btn btn-xs btn-ghost" data-action="order-reconcile" data-order-no="${esc(o.order_no)}" data-testid="order-reconcile-${esc(o.order_no)}" title="实时读取订单详情与卡密回执，更新本地状态">对账</button>`;
        }
        const metaBits = [];
        if (o.sku_text) metaBits.push(`<span>${esc(o.sku_text)}</span>`);
        if (o.product_id) metaBits.push(`<span class="mono">商品 ${esc(o.product_id)}</span>`);
        if (o.sku_id) metaBits.push(`<span class="mono">SKU ${esc(o.sku_id)}</span>`);
        const orderItemHref = goofishItemUrl(o.item_id);
        if (orderItemHref) metaBits.push(`<a class="source-link" href="${esc(orderItemHref)}" target="_blank" rel="noopener noreferrer" data-testid="order-item-link-${esc(o.order_no)}" title="打开原商品链接（仅内部对照）">原商品 ↗</a>`);
        const refundBad = o.refund_status !== null && Number(o.refund_status) !== 0;
        return `<tr data-testid="order-row-${esc(o.order_no)}" data-order-no="${esc(o.order_no)}">` +
          `<td><span class="mono" style="color:var(--text);font-size:12px">${esc(o.order_no)}</span><div class="row-sub"><span>下单 ${esc(fmtDateTime(o.order_time))}</span></div></td>` +
          `<td class="cell-title"><span class="row-title" title="${esc(o.title)}">${esc(o.title || '（无标题）')}</span><div class="row-sub">${metaBits.join('')}</div>${o.last_error ? `<span class="row-error" title="${esc(o.last_error)}">${esc(o.last_error)}</span>` : ''}</td>` +
          `<td class="num"><span class="price">${fmtMoney(o.pay_amount_cents)}</span><div class="row-sub" style="justify-content:flex-end"><span>× ${esc(o.quantity)}</span></div></td>` +
          `<td>${orderBadge(o.order_status)}${refundBad ? `<div class="row-note" style="color:var(--danger)">退款状态 ${esc(o.refund_status)} · 需人工</div>` : ''}</td>` +
          `<td>${fulfillBadge(o.state)}<div class="row-note">${esc(orderStateExtra(o))}</div>${o.attempts ? `<div class="row-note">尝试 ${esc(o.attempts)} 次</div>` : ''}</td>` +
          `<td class="cell-time"><span class="mono">${esc(fmtDateTime(o.synced_at))}</span><small>核对 ${esc(fmtDateTime(o.last_reconciled_at))}</small></td>` +
          `<td class="actions-col"><div class="row-actions"><button type="button" class="btn btn-xs btn-ghost" data-action="order-detail" data-order-no="${esc(o.order_no)}" data-testid="order-detail-${esc(o.order_no)}">详情</button>${quickBtn}</div></td>` +
          `</tr>`;
      }).join('');
    }

    if (emptyNode) {
      const showEmpty = !s.loading && !s.error && s.items.length === 0;
      emptyNode.hidden = !showEmpty;
      if (showEmpty) {
        const creds = credentialsOf(currentSource());
        if (hasFilter) {
          emptyNode.innerHTML = `<strong>没有符合当前筛选的订单</strong>共 0 条。调整状态筛选或搜索词，或清空筛选查看全部。<div><button type="button" class="btn btn-secondary btn-sm" data-action="order-clear-filter">清除筛选</button></div>`;
        } else if (!creds.configured) {
          emptyNode.innerHTML = `<strong>还没有缓存的订单</strong>尚未连接闲管家：服务端缺少环境变量 ${esc(creds.missing.join('、'))}。配置并重启后，点击「同步待发货订单」读取待发货订单。<div><a class="btn btn-secondary btn-sm" href="#risk">前往风险中心查看阻塞项</a></div>`;
        } else {
          emptyNode.innerHTML = `<strong>还没有缓存的订单</strong>点击右上角「同步待发货订单」从闲管家读取待发货（状态 12）订单；同步为实时读取，会写入审计日志。`;
        }
      } else {
        emptyNode.innerHTML = '';
      }
    }

    if (countNode) {
      if (s.loading) countNode.textContent = '加载中…';
      else if (s.error) countNode.textContent = '—';
      else countNode.textContent = `共 ${s.total} 条${hasFilter ? '（已筛选）' : ''}`;
    }
    if (footNode) {
      if (s.loaded) {
        const bits = [`已显示 ${s.items.length} / ${s.total} 条`];
        if (s.total > s.items.length) bits.push(`仅显示前 ${s.items.length} 条，请用筛选缩小范围`);
        bits.push('发货结果未知时仅可对账，不会自动重试');
        footNode.innerHTML = bits.map((b) => `<span>${esc(b)}</span>`).join('') + '<span class="scroll-hint">左右滑动表格查看全部列</span>';
      } else {
        footNode.innerHTML = '';
      }
    }
  }

  async function syncOrders(btn) {
    clearErrorBox('fulfillmentError');
    await withBusy(btn, async () => {
      try {
        const res = await apiMutate('/orders/sync', { method: 'POST', body: { scope: 'awaiting' } });
        const fetched = res && res.fetched !== undefined ? res.fetched : '?';
        const created = res && res.created !== undefined ? res.created : '?';
        const updated = res && res.updated !== undefined ? res.updated : '?';
        toast(`同步完成（实时读取）：获取 ${fetched} 条，新增 ${created} 条，更新 ${updated} 条。`, 'ok');
        await Promise.allSettled([loadOverview({ silent: true }), loadOrders({ silent: true })]);
      } catch (err) {
        setErrorBox('fulfillmentError', err);
        toast('同步失败：' + err.message, 'danger');
      }
    });
  }

  // =====================================================================
  // Fulfillment · order drawer
  // =====================================================================
  function sendWayRadios(prefix, selected) {
    const sel = Number(selected) === 2 ? 2 : 1;
    return `<div class="send-way-options" role="radiogroup" aria-label="发货方式 send_way">` +
      `<label class="send-way-option"><input type="radio" name="${prefix}" value="1"${sel === 1 ? ' checked' : ''}><span><strong>1 · 仅更新状态</strong><small>只更新发货状态，不发送卡密。虚拟卡密商品请谨慎选择：买家可能收不到卡密。</small></span></label>` +
      `<label class="send-way-option warn"><input type="radio" name="${prefix}" value="2"${sel === 2 ? ' checked' : ''}><span><strong>2 · 发卡密并更新状态</strong><small>发卡密 + 发货声明；部分商品可能需要买家确认后才会发放。卡密库存与发卡规则在闲管家后台维护。</small></span></label>` +
      `</div>`;
  }

  function getSelectedSendWay(prefix) {
    const el = document.querySelector(`input[name="${prefix}"]:checked`);
    const n = el ? Number(el.value) : 1;
    return n === 2 ? 2 : 1;
  }

  function renderPreviewBlock(res) {
    const blockers = arr(res.blockers);
    const planned = res.planned_request || {};
    const allowed = res.allowed === true;
    const warning = res.warning || '';
    const stateName = res.state || '';
    return `<div class="preview-plan" data-testid="order-preview-result">` +
      `<div class="detail-strong">演练结果 · 不会发送</div>` +
      `<div class="preview-allowed" data-allowed="${allowed ? 'true' : 'false'}">` +
      (allowed ? '本地校验通过；真正发货前服务端会重新读取订单详情并再次校验全部 gate。' : '存在 blocker，当前不可发送；请先处理下方阻塞项。') +
      `</div>` +
      (blockers.length ? `<div style="margin-top:8px">${blockerListHtml(blockers)}</div>` : '') +
      (warning ? `<div class="notice" data-tone="warn" style="margin:8px 0 0">${esc(warning)}</div>` : '') +
      `<div class="planned-req"><div class="card-meta" style="margin-bottom:4px">计划请求 planned_request（演练，不会发送）</div>` +
      `<div class="json-block"><div class="json-block-head"><span>${esc(planned.method || 'POST')} ${esc(planned.path || '/api/open/trade/logistics/dummy/send')}</span><span class="mono">live: ${planned.live === true ? 'true' : 'false'}</span></div>` +
      `<pre>${esc(JSON.stringify(planned.body || planned, null, 2))}</pre></div></div>` +
      `<p class="stage-note">send_way=<strong>${esc(res.send_way)}</strong>（${esc(res.send_way_label || sendWayLabel(res.send_way))}）` +
      `${res.confirmation_token ? ` · 确认短语 <code>${esc(res.confirmation_token)}</code>` : ''}` +
      `${stateName ? ` · 当前状态 <code>${esc(stateName)}</code>` : ''}` +
      ` · 演练已记录审计（mode=preview）。</p>` +
      `</div>`;
  }

  function renderOrderDrawer() {
    const d = state.orderDetail;
    if (!d) return;
    if (!d.data) {
      if (d.error) {
        setDrawer({
          kind: 'order', key: d.orderNo, eyebrow: 'ORDER FULFILLMENT', title: d.orderNo,
          subHtml: `<span class="mono">${esc(d.orderNo)}</span>`,
          bodyHtml: errorBannerHtml(d.error, { retryAction: 'order-retry', retryOrderNo: d.orderNo }),
        });
      } else {
        setDrawer({
          kind: 'order', key: d.orderNo, eyebrow: 'ORDER FULFILLMENT', title: d.orderNo,
          subHtml: `<span class="mono">${esc(d.orderNo)}</span>`,
          bodyHtml: '<div class="state-block">加载订单详情…</div>',
        });
      }
      return;
    }
    const v = d.data;
    const o = v.order;
    const f = v.fulfillment;
    const stateName = v.state || f.state || 'ready';
    const ops = v.ops || {};
    const cards = v.cards || null;
    const orderNo = o.order_no || d.orderNo;
    const orderItemHref = goofishItemUrl(o.item_id);
    const canSend = ops.can_send === true && (stateName === 'ready' || stateName === 'failed') && o.order_status === 12;
    const sendBlockers = dedupeBlockers(ops.send_blockers, gateBlockersFor('live_fulfill'));
    let sendTitle = '';
    if (!canSend) {
      if (stateName !== 'ready' && stateName !== 'failed') sendTitle = `当前履约状态为 ${stateName}，仅 ready / failed 可发货；未知 / 已接受请先对账。`;
      else if (o.order_status !== 12) sendTitle = `缓存订单状态为 ${o.order_status}，仅 12 待发货可发货；请先对账刷新。`;
      else sendTitle = 'live 发货门控未通过：' + sendBlockers.map((b) => (typeof b === 'string' ? b : (b.message || b.code))).join('；');
    }

    const parts = [];
    if (state.orderLastResult && String(state.orderLastResult.orderNo) === String(orderNo)) {
      const lr = state.orderLastResult;
      if (lr.error) {
        parts.push(`<div class="error-banner" role="alert">${errorBannerHtml(lr.error)}</div>`);
      } else if (lr.kind === 'reconcile' && lr.data) {
        const r = lr.data;
        const rs = r.state || '';
        let tone = 'info';
        let text = '';
        const cardsCount = r.cards && r.cards.count !== undefined ? r.cards.count : arr(r.cards && r.cards.items).length;
        if (rs === 'delivered') {
          tone = 'ok';
          text = `对账完成（实时读取）：订单状态 ${r.order_status} → 本地状态 delivered${cardsCount ? `；读取到 ${cardsCount} 张卡密回执（已脱敏）` : '；未读取到卡密回执'}。`;
        } else if (r.still_awaiting === true) {
          if (rs === 'accepted') { tone = 'info'; text = '对账完成（实时读取）：远端仍为 12 待发货；保持 accepted，继续等待读回，不要重复发货。'; }
          else { tone = 'ok'; text = '对账完成（实时读取）：远端仍为 12 待发货；本地状态回到 ready，可在确认后重新发货。'; }
        } else {
          tone = 'warn';
          text = `对账完成（实时读取）：订单状态 ${r.order_status} → 本地状态 ${rs || '未知'}，需人工核对。`;
        }
        if (r.card_error) text += ` 卡密读取失败：${r.card_error}（可稍后重新对账）。`;
        if (r.note) text += ` ${r.note}`;
        parts.push(`<div class="notice" data-tone="${tone}" data-testid="order-reconcile-result">${esc(text)}</div>`);
      }
    }

    // action section
    const stateBadgeHtml = fulfillBadge(stateName);
    const orderStatusBadge = orderBadge(o.order_status);
    parts.push(`<section class="detail-section">` +
      `<h3>履约操作 <span class="sec-hint">实时读取 / 写入均记录审计</span></h3>` +
      `<div class="detail-split" style="margin-bottom:8px">${stateBadgeHtml}${orderStatusBadge}<span class="hint">缓存快照：${esc(fmtDateTime(o.synced_at))}</span></div>` +
      sendWayRadios('orderSendWay', f.send_way) +
      `<div class="detail-actions">` +
      `<button type="button" class="btn btn-secondary btn-sm" data-action="order-preview" data-order-no="${esc(orderNo)}" data-testid="order-preview-${esc(orderNo)}">演练（不会发送）</button>` +
      `<button type="button" class="btn btn-secondary btn-sm" data-action="order-reconcile" data-order-no="${esc(orderNo)}" data-testid="order-reconcile-drawer-${esc(orderNo)}">同步 / 对账（实时读取）</button>` +
      `<button type="button" class="btn btn-primary btn-sm" data-action="order-send" data-order-no="${esc(orderNo)}" data-testid="order-send-drawer-${esc(orderNo)}"${canSend ? '' : ' disabled'}${sendTitle ? ` title="${esc(sendTitle)}"` : ''}>发货（实时写入）</button>` +
      `</div>` +
      `<div class="order-preview-result" id="orderPreviewResult" data-testid="order-preview-container" hidden></div>` +
      `<p class="stage-note">演练：<strong>不会发送</strong>，仅本地检查并返回 planned_request，不发起网络调用。发货：服务端会先重新读取订单详情，确认状态 12 待发货且未退款，再调用官方发货接口；<strong>结果未知时只允许对账，绝不自动重试</strong>。</p>` +
      `</section>`);

    if (sendTitle && (stateName === 'ready' || stateName === 'failed')) {
      parts.push(`<section class="detail-section"><h3>当前发送阻塞 <span class="sec-hint">服务端 send_blockers / gates</span></h3>` +
        (sendBlockers.length ? blockerListHtml(sendBlockers) : `<p class="detail-empty">${esc(sendTitle)}</p>`) + `</section>`);
    }

    // snapshot
    parts.push(`<section class="detail-section"><h3>订单快照 <span class="sec-hint">仅缓存摘要；不含手机号 / 地址 / 买家 PII</span></h3>` +
      `<dl class="kv">` +
      `<dt>订单号</dt><dd class="mono">${esc(o.order_no || '—')}</dd>` +
      `<dt>标题</dt><dd>${esc(o.title || '—')}</dd>` +
      `<dt>规格 / SKU</dt><dd>${esc(o.sku_text || '—')}${o.sku_id ? ` · <span class="mono">sku_id ${esc(o.sku_id)}</span>` : ''}</dd>` +
      `<dt>商品 / SKU ID</dt><dd class="mono">${esc(o.product_id || '—')} / ${esc(o.sku_id || '—')}</dd>` +
      `<dt>原商品链接</dt><dd>${orderItemHref ? `<a class="source-link" href="${esc(orderItemHref)}" target="_blank" rel="noopener noreferrer" data-testid="order-item-link-detail">打开原商品 ↗</a><div class="source-url mono">${esc(orderItemHref)}</div>` : '—'}</dd>` +
      `<dt>实付金额</dt><dd class="mono">${fmtMoney(o.pay_amount_cents)}（数量 ${esc(o.quantity)}）</dd>` +
      `<dt>订单状态</dt><dd>${orderStatusBadge}${isNum(o.order_status) ? ` ${esc(ORDER_STATUS[Number(o.order_status)] || '')}` : ''}</dd>` +
      `<dt>退款状态</dt><dd>${esc(o.refund_status === null || o.refund_status === undefined ? '—' : o.refund_status)}${o.refund_status !== null && o.refund_status !== undefined && Number(o.refund_status) !== 0 ? ' · 非 0，需人工核对' : ''}</dd>` +
      `<dt>订单时间</dt><dd>${esc(fmtDate(o.order_time))}</dd>` +
      `<dt>最近同步</dt><dd>${esc(fmtDate(o.synced_at))}</dd>` +
      `</dl></section>`);

    // local fulfillment state
    parts.push(`<section class="detail-section"><h3>本地履约状态</h3><dl class="kv">` +
      `<dt>状态</dt><dd>${stateBadgeHtml}</dd>` +
      `<dt>发货方式</dt><dd>${f.send_way === null || f.send_way === undefined ? '—' : esc(sendWayLabel(f.send_way))}</dd>` +
      `<dt>尝试次数</dt><dd class="mono">${esc(f.attempts)}</dd>` +
      `<dt>最近接受</dt><dd>${esc(fmtDate(f.last_accepted_at))}</dd>` +
      `<dt>最近对账</dt><dd>${esc(fmtDate(f.last_reconciled_at))}</dd>` +
      `<dt>远端订单状态</dt><dd>${f.remote_order_status === null || f.remote_order_status === undefined ? '—' : esc(f.remote_order_status)}</dd>` +
      `<dt>最近操作 ID</dt><dd class="mono">${esc(f.last_operation_id || '—')}</dd>` +
      `<dt>最近错误</dt><dd>${f.last_error ? esc(f.last_error) : '—'}</dd>` +
      `<dt>备注</dt><dd>${esc(f.note || '—')}</dd>` +
      `<dt>更新时间</dt><dd>${esc(fmtDate(f.updated_at))}</dd>` +
      `</dl></section>`);

    // cards (masked)
    let cardsHtml = '';
    const cardItems = arr(cards && cards.items);
    if (cards && (Number(cards.count) > 0 || cardItems.length > 0)) {
      cardsHtml = `<div class="detail-split" style="margin-bottom:6px"><span class="badge" data-tone="info">${esc(cards.count !== undefined ? cards.count : cardItems.length)} 张卡密回执</span><span class="hint">读取于 ${esc(fmtDate(cards.synced_at))} · 仅脱敏摘要</span></div>` +
        '<div class="cards-list">' + cardItems.map((c) => (
          `<div class="card-mask-row"><span class="masked-no">${esc(c.card_no_masked || '—')}</span><span class="masked-pwd">${esc(c.card_pwd_masked || '—')}</span><span class="sold-type">${esc(c.sold_type_label || c.sold_type || '')}</span></div>`
        )).join('') + '</div>' +
        '<p class="stage-note">仅展示脱敏卡号 / 卡密占位与类型；本控制台不保存卡密明文。</p>';
    } else if (cards && Number(cards.count) === 0) {
      cardsHtml = `<p class="detail-empty">本次对账未读取到卡密（count = 0）；该订单可能不是卡密自动发货商品。</p>`;
    } else {
      cardsHtml = `<p class="detail-empty">尚未读取卡密回执；订单状态为 21 / 22 时执行「同步 / 对账」会按需读取脱敏回执。</p>`;
    }
    if (state.orderLastResult && state.orderLastResult.kind === 'reconcile' && state.orderLastResult.data && state.orderLastResult.data.card_error) {
      cardsHtml += `<div class="notice" data-tone="warn" style="margin-top:8px">卡密读取失败：${esc(state.orderLastResult.data.card_error)}。订单状态仍已更新，可稍后重新对账。</div>`;
    }
    parts.push(`<section class="detail-section" data-testid="order-cards"><h3>卡密回执（脱敏）</h3>` +
      `<p class="card-desc">卡密库存与发卡规则在闲管家后台维护；本控制台仅按订单读取脱敏发放回执，不保存卡密明文。</p>${cardsHtml}</section>`);

    // history
    const history = arr(v.history);
    const historyHtml = history.length
      ? '<div class="history-list">' + history.map((h) => {
        const st = AUDIT_STATUS[h.status] || { label: h.status || '—', tone: 'muted' };
        const act = ACTION_LABELS[h.action] || h.action || '—';
        return `<div class="history-item"><div class="history-time">${esc(fmtDate(h.at))}</div><div class="history-body">` +
          `<span class="badge" data-tone="${st.tone}">${esc(st.label)}</span> ${esc(act)}` +
          `<div class="history-summary">${esc(h.summary || '')}</div></div></div>`;
      }).join('') + '</div>'
      : '<p class="detail-empty">暂无状态变更历史。</p>';
    parts.push(`<section class="detail-section"><h3>本地状态历史</h3>${historyHtml}</section>`);

    // audit
    const auditRows = arr(v.audit);
    const auditHtml = auditRows.length
      ? '<div class="history-list">' + auditRows.map((a) => (
        `<div class="history-item"><div class="history-time">${esc(fmtDate(a.created_at))}</div><div class="history-body">` +
        `${auditStatusBadge(a.status)} ${esc(ACTION_LABELS[a.action] || a.action || '')}` +
        `<div class="history-summary">${esc(a.summary || '')}</div></div></div>`
      )).join('') + '</div>'
      : '<p class="detail-empty">暂无审计记录。</p>';
    parts.push(`<section class="detail-section"><h3>最近审计 <span class="sec-hint">服务端已脱敏</span></h3>${auditHtml}` +
      `<div class="detail-actions"><a class="btn btn-ghost btn-sm" href="#audit?q=${encodeURIComponent(orderNo)}">在审计日志中查看该订单 →</a></div></section>`);

    setDrawer({
      kind: 'order', key: orderNo, eyebrow: 'ORDER FULFILLMENT',
      title: o.title || `订单 ${orderNo}`,
      subHtml: `${stateBadgeHtml} ${orderStatusBadge} <span class="mono">${esc(orderNo)}</span>`,
      bodyHtml: parts.join(''),
    });

    // Re-render preview result container if we have one for this order.
    const previewBox = $('orderPreviewResult');
    if (previewBox && state.orderPreview && String(state.orderPreview.orderNo) === String(orderNo)) {
      previewBox.hidden = false;
      previewBox.innerHTML = renderPreviewBlock(state.orderPreview.data);
    }
  }

  async function openOrderDrawer(orderNo, opts) {
    if (!orderNo) return;
    const options = opts || {};
    const existing = state.orderDetail;
    const sameOrder = existing && String(existing.orderNo) === String(orderNo);
    if (!sameOrder) {
      state.orderLastResult = null;
      state.orderPreview = null;
    }
    state.orderDetail = {
      orderNo,
      loading: true,
      error: null,
      data: sameOrder ? existing.data : null,
    };
    state.drawer = { open: true, kind: 'order', key: orderNo };
    if ($('drawer').hidden) openOverlay('drawer');
    renderOrderDrawer();
    try {
      const raw = await apiRequest(`/orders/${encodeURIComponent(orderNo)}`);
      if (!state.drawer.open || state.drawer.kind !== 'order' || String(state.drawer.key) !== String(orderNo)) return;
      state.orderDetail = { orderNo, loading: false, error: null, data: normalizeOrderDetail(raw) };
      renderOrderDrawer();
    } catch (err) {
      if (!state.drawer.open || state.drawer.kind !== 'order' || String(state.drawer.key) !== String(orderNo)) return;
      state.orderDetail = { orderNo, loading: false, error: err, data: sameOrder ? existing.data : null };
      renderOrderDrawer();
    }
  }

  async function showOrderDrawer(orderNo) {
    if (!orderNo) return;
    const hasDetail = state.orderDetail && String(state.orderDetail.orderNo) === String(orderNo) && state.orderDetail.data;
    const next = Object.assign({}, state.params, { order: orderNo });
    pushUrl('fulfillment', next, { apply: false });
    state.params = next;
    await openOrderDrawer(orderNo, { fromRoute: hasDetail });
  }

  function fillOrderDrawerAndPreview() {
    const previewBox = $('orderPreviewResult');
    if (previewBox && state.orderPreview) {
      previewBox.hidden = false;
      previewBox.innerHTML = renderPreviewBlock(state.orderPreview.data);
    }
  }

  async function runOrderPreview(orderNo, btn) {
    const way = getSelectedSendWay('orderSendWay');
    const target = $('orderPreviewResult');
    if (!target) return;
    target.hidden = false;
    target.innerHTML = '<div class="empty-inline">演练中（本地校验，无网络）…</div>';
    await withBusy(btn, async () => {
      try {
        const res = await apiMutate(`/orders/${encodeURIComponent(orderNo)}/preview`, { method: 'POST', body: { send_way: way } });
        state.orderPreview = { orderNo, data: res || {} };
        target.hidden = false;
        target.innerHTML = renderPreviewBlock(state.orderPreview.data);
        toast('演练完成（本地校验，无网络）：未发送任何请求。', 'info');
      } catch (err) {
        target.hidden = false;
        target.innerHTML = errorBannerHtml(err);
        toast('演练失败：' + err.message, 'danger');
      }
    });
  }

  async function runOrderReconcile(orderNo, btn) {
    await withBusy(btn, async () => {
      try {
        const res = await apiMutate(`/orders/${encodeURIComponent(orderNo)}/reconcile`, { method: 'POST', body: {} });
        state.orderPreview = null;
        state.orderLastResult = { orderNo, kind: 'reconcile', data: res || {} };
        const rs = (res && res.state) || '';
        let tone = 'info';
        if (rs === 'delivered') tone = 'ok';
        else if (rs === 'ready') tone = 'ok';
        else if (rs === 'blocked') tone = 'warn';
        const cardsCount = res && res.cards && res.cards.count !== undefined ? res.cards.count : arr(res && res.cards && res.cards.items).length;
        let msg = '';
        if (rs === 'delivered') msg = `对账完成（实时读取）：已确认发货 / 完成，本地状态 delivered${cardsCount ? `；${cardsCount} 张卡密回执（已脱敏）` : ''}。`;
        else if (rs === 'accepted') msg = '对账完成（实时读取）：远端仍为 12 待发货，保持 accepted，继续等待。';
        else if (rs === 'ready') msg = '对账完成（实时读取）：仍未发货，本地状态回到 ready，可在确认后重新发货。';
        else msg = `对账完成（实时读取）：本地状态 ${rs || '未知'}，请查看结果与门控。`;
        toast(msg, tone);
        if (res && res.card_error) toast('卡密读取失败：' + res.card_error + '（订单状态已更新，可稍后重新对账）', 'warn');
        await Promise.allSettled([loadOverview({ silent: true }), loadOrders({ silent: true })]);
        if (state.drawer.open && state.drawer.kind === 'order' && String(state.drawer.key) === String(orderNo)) await openOrderDrawer(orderNo, { fromRoute: true });
        else if (state.route === 'fulfillment') await showOrderDrawer(orderNo);
      } catch (err) {
        state.orderLastResult = { orderNo, kind: 'reconcile', error: err };
        toast('对账失败：' + err.message, 'danger');
        if (state.drawer.open && state.drawer.kind === 'order' && String(state.drawer.key) === String(orderNo)) {
          if (state.orderDetail && state.orderDetail.data) renderOrderDrawer();
          else await openOrderDrawer(orderNo, { fromRoute: true });
        } else {
          setErrorBox('fulfillmentError', err, { retryAction: 'fulfillment-reload' });
        }
      }
    });
  }

  function openSendConfirm(orderNo) {
    const d = state.orderDetail && String(state.orderDetail.orderNo) === String(orderNo) && state.orderDetail.data ? state.orderDetail.data : null;
    const row = state.orders.items.find((o) => String(o.order_no) === String(orderNo));
    const stateName = d ? d.state : (row ? row.state : '');
    const orderStatus = d ? d.order.order_status : (row ? row.order_status : NaN);
    const title = d ? d.order.title : (row ? row.title : orderNo);
    const pay = d ? d.order.pay_amount_cents : (row ? row.pay_amount_cents : null);
    const prefillWay = d && d.fulfillment.send_way !== null ? d.fulfillment.send_way : (row && row.send_way !== null ? row.send_way : 1);
    const ops = d ? (d.ops || {}) : {};
    const gateBlockers = gateBlockersFor('live_fulfill');
    const stateBlockers = [];
    if (stateName !== 'ready' && stateName !== 'failed') {
      stateBlockers.push({ code: 'state_not_sendable', severity: 'blocker', message: `当前履约状态为 ${stateName || '未知'}，仅 ready / failed 可以发货；已接受 / 未知状态请先对账，不要重复发送。` });
    }
    if (orderStatus !== 12) {
      stateBlockers.push({ code: 'order_not_awaiting_shipment', severity: 'blocker', message: `缓存订单状态为 ${isNum(orderStatus) ? orderStatus : '未知'}，仅 12 待发货可以发货。服务端会在发送前重新读取订单状态。` });
    }
    const sendBlockers = dedupeBlockers(ops.send_blockers, gateBlockers, stateBlockers);
    const blocked = sendBlockers.length > 0 || (d ? ops.can_send === false : false);
    const bodyHtml =
      `<p>即将调用闲管家官方接口 <strong>发货</strong>（<strong>实时写入</strong>）。服务端会在发送前<strong>重新读取订单详情</strong>，确认订单状态仍为 12 待发货且未退款，然后校验全部 gate。</p>` +
      `<dl class="kv"><dt>订单</dt><dd class="mono">${esc(orderNo)}</dd><dt>商品</dt><dd>${esc(title || '—')}</dd>` +
      `<dt>履约状态</dt><dd>${fulfillBadge(stateName)}</dd><dt>订单状态</dt><dd>${orderBadge(orderStatus)}</dd><dt>实付</dt><dd class="mono">${fmtMoney(pay)}</dd></dl>` +
      sendWayRadios('confirmSendWay', prefillWay) +
      (sendBlockers.length ? `<div>${blockerListHtml(sendBlockers)}</div>` : '') +
      `<p>成功返回只代表官方接口已接受，状态记为 <code>accepted</code>；需要随后「同步 / 对账」读回确认。结果未知会记为 <code>unknown</code>，<strong>绝不自动重试</strong>，只能先对账。</p>`;
    openConfirm({
      eyebrow: 'LIVE WRITE · FULFILL',
      title: '确认发货？',
      bodyHtml,
      checkboxLabel: '我已确认向闲管家发出真实发货请求（实时写入），并已知悉 send_way 对应的发卡行为',
      okLabel: '确认发货（实时写入）',
      okTestId: 'confirm-send',
      blocked,
      note: '确认后服务端会重新读取订单状态；未知结果不会自动重试。',
      onConfirm: async () => {
        const way = getSelectedSendWay('confirmSendWay');
        try {
          const res = await apiMutate(`/orders/${encodeURIComponent(orderNo)}/send`, { method: 'POST', body: { send_way: way, confirmation: 'LIVE_SEND' } });
          state.orderPreview = null;
          toast(`发货请求已被官方接口接受（accepted，send_way=${way}）。请立即「同步 / 对账」读回确认；勿重复发送。`, 'ok');
          await Promise.allSettled([loadOverview({ silent: true }), loadOrders({ silent: true })]);
          closeConfirm();
          if (state.drawer.open && state.drawer.kind === 'order' && String(state.drawer.key) === String(orderNo)) {
            await openOrderDrawer(orderNo, { fromRoute: true });
          }
        } catch (err) {
          state.orderPreview = null;
          await Promise.allSettled([loadOverview({ silent: true }), loadOrders({ silent: true })]);
          if (state.drawer.open && state.drawer.kind === 'order' && String(state.drawer.key) === String(orderNo)) {
            state.orderLastResult = { orderNo, kind: 'send', error: err };
            await openOrderDrawer(orderNo, { fromRoute: true });
          }
          throw err;
        }
      },
    });
  }

  // =====================================================================
  // Risk center
  // =====================================================================
  async function loadRisk(opts) {
    const options = opts || {};
    const silent = options.silent === true;
    const fillForms = options.fillForms !== undefined ? options.fillForms : !silent;
    const seq = ++state.riskSeq;
    clearErrorBox('riskError');
    if (!silent) setRiskLoading();
    try {
      const data = await apiRequest('/risk');
      if (seq !== state.riskSeq) return;
      state.risk = data || {};
      state.riskError = null;
      renderRiskPage({ fillForms });
      renderGlobalChrome();
    } catch (err) {
      if (seq !== state.riskSeq) return;
      state.riskError = err;
      setErrorBox('riskError', err, { retryAction: 'risk-reload' });
      if (!state.risk) {
        $('riskReadiness').innerHTML = '<div class="empty-inline">无法加载就绪状态。</div>';
        $('riskBlockers').innerHTML = '<div class="empty-inline">无法加载阻塞项。</div>';
        $('riskGates').innerHTML = '<div class="empty-inline">无法加载 gate 列表。</div>';
      }
    }
  }

  function setRiskLoading() {
    $('riskReadiness').innerHTML = '<div class="empty-inline">加载就绪状态…</div>';
    $('riskBlockers').innerHTML = '<div class="empty-inline">加载阻塞项…</div>';
    $('riskGates').innerHTML = '<div class="empty-inline">加载 gate 列表…</div>';
    $('riskBlockersMeta').textContent = '…';
  }

  function readinessCardHtml(card) {
    return `<div class="readiness-card" data-tone="${card.tone}" data-testid="${card.testid}">` +
      `<div class="readiness-label">${esc(card.label)}</div>` +
      `<div class="readiness-value">${esc(card.value)}</div>` +
      `<div class="readiness-hint">${card.hint || ''}</div>` +
      `</div>`;
  }

  function renderRiskPage(opts) {
    const options = opts || {};
    const fillForms = options.fillForms !== false;
    const r = state.risk;
    if (!r) return;
    const rd = r.readiness || {};
    const creds = r.credentials || rd.credentials || {};
    const settings = r.settings || {};
    const policy = r.policy || {};
    const counts = r.counts || {};
    const shops = arr(r.shops);
    const missing = arr(creds.missing).length ? arr(creds.missing) : ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET'];
    const configured = creds.configured === true;
    const armed = settings.live_writes_armed === true;
    const policyOk = policy.acknowledged === true && policy.stale !== true;
    const partnerConfirmed = settings.partner_authorization_confirmed === true;
    const expired = partnerExpired(settings);
    const partnerOk = partnerConfirmed && !expired;
    const unknown = isNum(rd.unknown_fulfillments) ? Number(rd.unknown_fulfillments) : Number(counts.unknown_fulfillments || 0);
    const allowedCats = listFromSetting(settings.allowed_categories);
    const allowedShops = listFromSetting(settings.allowed_shops);
    const pCap = rd.publish_cap || {
      used: Number(counts.publish_used_today || 0),
      cap: Number(settings.daily_publish_cap || 0),
      remaining: Number(counts.publish_cap_remaining || 0),
      reached: Number(counts.publish_used_today || 0) >= Number(settings.daily_publish_cap || 0),
    };
    const dCap = rd.delivery_cap || {
      used: Number(counts.delivery_used_today || 0),
      cap: Number(settings.daily_delivery_cap || 0),
      remaining: Number(counts.delivery_cap_remaining || 0),
      reached: Number(counts.delivery_used_today || 0) >= Number(settings.daily_delivery_cap || 0),
    };

    const cards = [
      {
        label: '凭据 credentials', testid: 'risk-readiness-credentials',
        value: configured ? '已配置' : '未连接',
        tone: configured ? 'ok' : 'danger',
        hint: configured
          ? '来源 env · <code>XIAN_GUANJIA_APP_KEY</code> / <code>XIAN_GUANJIA_APP_SECRET</code>（不显示值）'
          : `缺少服务端环境变量：${esc(missing.join(' / '))}。设置后重启服务；浏览器不保存凭据。`,
      },
      {
        label: 'Live 写入', testid: 'risk-readiness-writes',
        value: armed ? '已启用 · live_write' : '已停用 · dry-run',
        tone: armed ? 'warn' : 'muted',
        hint: armed ? '每次 live 写入仍需通过全部门控 + 显式确认。' : '服务端会拒绝所有 live 写入，直到在此启用。',
      },
      {
        label: '平台规则', testid: 'risk-readiness-policy',
        value: policyOk ? '已确认' : (policy.stale ? '版本过期' : '未确认'),
        tone: policyOk ? 'ok' : 'danger',
        hint: `要求版本 <code>${esc(policy.current_version || POLICY_VERSION)}</code>${policy.ack_at ? ` · 确认于 ${esc(fmtDate(policy.ack_at))}` : ' · 尚未确认'}`,
      },
      {
        label: '合作授权', testid: 'risk-readiness-partner',
        value: partnerOk ? '已确认' : (expired ? '已过期' : '未确认'),
        tone: partnerOk ? 'ok' : 'danger',
        hint: partnerConfirmed
          ? `人工确认${expired ? ' · 已过期' : ''}${settings.partner_authorization_expires_at ? ` · 到期 ${esc(fmtDate(settings.partner_authorization_expires_at))}` : ' · 未设到期'}`
          : '人工确认尚未完成；不是平台自动校验。',
      },
      {
        label: '未知履约', testid: 'risk-readiness-unknown',
        value: `${unknown} 笔`,
        tone: unknown > 0 ? 'danger' : 'ok',
        hint: unknown > 0 ? '先到「订单履约」对账；未知未清会阻断 live 写入。' : '没有待对账的未知履约。',
      },
      {
        label: '允许类目', testid: 'risk-readiness-categories',
        value: `${allowedCats.length} 个`,
        tone: allowedCats.length ? 'ok' : 'warn',
        hint: allowedCats.length ? esc(allowedCats.slice(0, 4).join('、') + (allowedCats.length > 4 ? ' …' : '')) : '空名单 = 拒绝所有类目（服务端默认安全）。',
      },
      {
        label: '允许店铺', testid: 'risk-readiness-shops',
        value: `${allowedShops.length} 个`,
        tone: allowedShops.length ? 'ok' : 'warn',
        hint: allowedShops.length ? esc(allowedShops.slice(0, 4).join('、') + (allowedShops.length > 4 ? ' …' : '')) : '空名单 = 拒绝所有店铺（服务端默认安全）。',
      },
      {
        label: '每日发布上限', testid: 'risk-readiness-publish-cap',
        value: `${pCap.used} / ${pCap.cap}`,
        tone: pCap.reached ? 'danger' : 'ok',
        hint: pCap.reached ? '今日发布上限已达，live 创建会被拒绝。' : `今日剩余 ${pCap.remaining} 次；服务端本地日计算。`,
      },
      {
        label: '每日发货上限', testid: 'risk-readiness-delivery-cap',
        value: `${dCap.used} / ${dCap.cap}`,
        tone: dCap.reached ? 'danger' : 'ok',
        hint: dCap.reached ? '今日发货上限已达，live 发货会被拒绝。' : `今日剩余 ${dCap.remaining} 次；服务端本地日计算。`,
      },
    ];
    $('riskReadiness').innerHTML = cards.map(readinessCardHtml).join('');

    // meta line
    const lr = r.last_reviewed || {};
    const lastSync = (state.overview && state.overview.last_sync) || {};
    const metaBits = [
      ['规则确认', lr.policy_ack_at],
      ['授权确认', lr.partner_ack_at],
      ['店铺缓存', lr.shops_synced_at || lastSync.shops_at],
      ['订单缓存', lr.orders_synced_at || lastSync.orders_at],
    ].map(([label, val]) => `${label} ${val ? fmtDate(val) : '—'}`);
    $('riskMeta').textContent = `最近复核：${metaBits.join(' · ')}${r.server_time ? ` · 服务端时间 ${fmtDate(r.server_time)}` : ''}`;

    // blockers + warnings
    const blockers = arr(r.blockers);
    const warnings = arr(r.warnings);
    const all = blockers.concat(warnings);
    $('riskBlockersMeta').textContent = `${blockers.length} 个阻塞 · ${warnings.length} 个提示`;
    $('riskBlockers').innerHTML = all.length
      ? blockerListHtml(all)
      : '<div class="empty-inline">当前没有阻塞项或提示。</div>';

    // gates
    const gates = arr(r.gates);
    const scopeShort = { live_any: 'ANY', live_sku: 'SKU', live_fulfill: 'FULFILL' };
    $('riskGates').innerHTML = gates.length
      ? '<div class="gate-list">' + gates.map((g) => (
        `<div class="gate-item" data-testid="gate-${esc(g.code || '')}">` +
        `<span class="gate-scope" title="${esc(g.scope || '')}">${esc(scopeShort[g.scope] || g.scope || '—')}</span>` +
        `<div class="gate-copy"><div class="gate-code">${esc(g.code || '')}</div><div class="gate-msg">${esc(g.message || '')}${g.remedy ? ` · 处理：${esc(g.remedy)}` : ''}</div></div>` +
        `<span class="gate-state" data-ok="${g.ok === true ? 'true' : 'false'}">${g.ok === true ? '通过' : '阻断'}</span>` +
        `</div>`
      )).join('') + '</div>'
      : '<div class="empty-inline">服务端未返回 gate 列表。</div>';

    // arm
    const armBadge = $('armBadge');
    if (armBadge) {
      armBadge.dataset.tone = armed ? 'warn' : 'ok';
      armBadge.textContent = armed ? '已启用 · live_write' : '已停用 · dry-run';
    }
    $('armEnableBtn').disabled = armed;
    $('armDisableBtn').disabled = !armed;
    $('armHint').textContent = armed
      ? 'live 写入处于启用状态：每次写操作仍会重新校验 gates，并在弹窗中要求确认。停用立即生效。'
      : '当前为 dry-run：所有 live 写入都会被服务端拒绝。启用需要输入确认短语 ARM LIVE WRITES，并写入审计。';

    // policy
    const policyBadge = $('policyBadge');
    if (policyBadge) {
      policyBadge.dataset.tone = policyOk ? 'ok' : (policy.stale ? 'warn' : 'danger');
      policyBadge.textContent = policyOk ? '已确认' : (policy.stale ? '版本过期' : '未确认');
    }
    $('policyMeta').innerHTML =
      `<dt>要求版本</dt><dd class="mono">${esc(policy.current_version || POLICY_VERSION)}</dd>` +
      `<dt>已确认版本</dt><dd class="mono">${esc(policy.ack_version || '—')}</dd>` +
      `<dt>确认时间</dt><dd>${esc(fmtDate(policy.ack_at))}</dd>` +
      `<dt>状态</dt><dd>${policyOk ? '当前版本已确认' : (policy.stale ? '已确认版本与当前要求不一致，需要重新确认' : '尚未确认，会阻断 live 写入')}</dd>`;
    $('policyAckBtn').textContent = policyOk ? '重新确认已阅读平台规则' : '确认已阅读平台规则';

    // partner
    const partnerBadge = $('partnerBadge');
    if (partnerBadge) {
      partnerBadge.dataset.tone = partnerOk ? 'ok' : (expired ? 'danger' : 'danger');
      partnerBadge.textContent = partnerOk ? '已确认' : (expired ? '已过期' : '未确认');
    }
    $('partnerMeta').innerHTML =
      `<dt>确认状态</dt><dd>${partnerOk ? '已确认（有效）' : (expired ? '已确认但已过期' : '未确认')}</dd>` +
      `<dt>确认时间</dt><dd>${esc(fmtDate(settings.partner_authorization_ack_at))}</dd>` +
      `<dt>到期时间</dt><dd>${esc(fmtDate(settings.partner_authorization_expires_at))}</dd>` +
      `<dt>备注</dt><dd>${esc(settings.partner_authorization_note || '—')}</dd>`;
    if (fillForms) {
      state.riskFormsDirty.settings = false;
      state.riskFormsDirty.partner = false;
      fillSettingsForm(settings);
      $('partnerNote').value = settings.partner_authorization_note || '';
      $('partnerExpiry').value = toDateInput(settings.partner_authorization_expires_at);
      $('partnerConfirm').checked = false;
      setFieldError('partnerError', '');
      setFieldError('settingsError', '');
      $('settingsHint').textContent = settings.updated_at ? `上次更新 ${fmtDate(settings.updated_at)}` : '';
    } else {
      $('settingsMeta').textContent = settings.updated_at ? `上次更新 ${fmtDate(settings.updated_at)}` : '—';
    }
    $('settingsMeta').textContent = settings.updated_at ? `上次更新 ${fmtDate(settings.updated_at)}` : '—';

    // shops
    const riskSync = r.last_sync || {};
    const shopsAt = lr.shops_synced_at || lastSync.shops_at || riskSync.shops_at || (shops[0] && shops[0].synced_at);
    $('shopsMeta').textContent = `缓存 ${shops.length} 个 · ${shopsAt ? fmtDate(shopsAt) : '尚未同步'}`;
    $('shopsList').innerHTML = shops.length
      ? shops.map(shopCardHtml).join('')
      : '<div class="empty-inline">尚未缓存店铺。配置凭据后点击「测试连接（读取店铺列表）」；这是实时读取，会写入审计。</div>';
  }

  function shopCardHtml(shop) {
    const name = shop.shop_name || shop.nick || shop.user_name || '(未命名店铺)';
    const nick = shop.nick && shop.nick !== name ? shop.nick : '';
    const expiry = toDateValue(shop.authorize_expires);
    let days = null;
    if (isNum(shop.days_left)) days = Number(shop.days_left);
    else if (expiry) days = Math.floor((expiry.getTime() - Date.now()) / 86400000);
    const flags = [];
    if (shop.is_valid === false) flags.push(['danger', '授权无效']);
    else if (shop.is_valid === true) flags.push(['ok', '有效']);
    if (shop.is_pro === true) flags.push(['info', 'Pro']);
    if (shop.is_trial === true) flags.push(['warn', '试用']);
    if (days !== null && days < 0) flags.push(['danger', '已过期']);
    else if (shop.expiring_soon === true || (days !== null && days <= 14)) flags.push(['warn', '≤14 天到期']);
    const meta = [];
    meta.push(`<span>user_name <span class="mono">${esc(shop.user_name || '—')}</span></span>`);
    if (shop.authorize_id) meta.push(`<span>authorize_id <span class="mono">${esc(shop.authorize_id)}</span></span>`);
    meta.push(`<span>到期 ${esc(fmtDate(shop.authorize_expires))}${days !== null ? `（${days < 0 ? '已过期' : `还剩 ${days} 天`}）` : ''}</span>`);
    if (shop.service_support) {
      const ss = Array.isArray(shop.service_support) ? shop.service_support.join(',') : String(shop.service_support);
      meta.push(`<span>service_support <span class="mono">${esc(ss)}</span></span>`);
    }
    if (shop.item_biz_types) {
      const bt = Array.isArray(shop.item_biz_types) ? shop.item_biz_types.join(',') : String(shop.item_biz_types);
      meta.push(`<span>item_biz_types <span class="mono">${esc(bt)}</span></span>`);
    }
    return `<div class="shop-card" data-testid="shop-${esc(shop.user_name || '')}">` +
      `<div class="shop-head"><span class="shop-name">${esc(name)}</span>${nick ? `<span class="shop-nick">${esc(nick)}</span>` : ''}` +
      `<span class="shop-flags">${flags.map(([tone, text]) => `<span class="flag" data-tone="${tone}">${esc(text)}</span>`).join('')}</span></div>` +
      `<div class="shop-meta">${meta.join('')}</div></div>`;
  }

  function fillSettingsForm(settings) {
    $('settingsPublishCap').value = settings.daily_publish_cap !== undefined && settings.daily_publish_cap !== null ? String(settings.daily_publish_cap) : '';
    $('settingsDeliveryCap').value = settings.daily_delivery_cap !== undefined && settings.daily_delivery_cap !== null ? String(settings.daily_delivery_cap) : '';
    $('settingsAllowedCategories').value = listFromSetting(settings.allowed_categories).join('\n');
    $('settingsAllowedShops').value = listFromSetting(settings.allowed_shops).join('\n');
    $('settingsBlockedTerms').value = listFromSetting(settings.blocked_terms).join('\n');
  }

  async function refreshRiskAfterWrite() {
    await Promise.allSettled([
      loadOverview({ silent: true }),
      loadRisk({ silent: true, fillForms: true }),
    ]);
  }

  async function saveSettings(btn) {
    const errors = [];
    const pcapRaw = $('settingsPublishCap').value.trim();
    const dcapRaw = $('settingsDeliveryCap').value.trim();
    const pcap = pcapRaw === '' ? null : parseIntStrict(pcapRaw);
    const dcap = dcapRaw === '' ? null : parseIntStrict(dcapRaw);
    if (pcap === null || pcap < 0 || pcap > 100000) errors.push('每日发布上限必须是 0–100000 的整数。');
    if (dcap === null || dcap < 0 || dcap > 100000) errors.push('每日发货上限必须是 0–100000 的整数。');
    if (errors.length) {
      setFieldError('settingsError', errors.join('\n'));
      return;
    }
    setFieldError('settingsError', '');
    await withBusy(btn, async () => {
      try {
        const body = {
          daily_publish_cap: pcap,
          daily_delivery_cap: dcap,
          allowed_categories: splitLines($('settingsAllowedCategories').value),
          allowed_shops: splitLines($('settingsAllowedShops').value),
          blocked_terms: splitLines($('settingsBlockedTerms').value),
        };
        await apiMutate('/settings', { method: 'PATCH', body });
        toast('控制参数已保存并写入审计。', 'ok');
        state.riskFormsDirty.settings = false;
        await refreshRiskAfterWrite();
      } catch (err) {
        setFieldError('settingsError', errorLines(err).join('\n'));
        toast('保存控制参数失败：' + err.message, 'danger');
      }
    });
  }

  function openArmConfirm() {
    const bodyHtml =
      `<div class="confirm-danger"><strong>启用 live 写入</strong> 后，本控制台可以调用闲管家官方接口创建商品、上架商品和发货（仍需每次通过全部门控并在确认弹窗中确认）。</div>` +
      `<p>请确认：已配置凭据、已确认平台规则、已人工核实书面合作授权、白名单与每日上限已设置，且没有待对账的未知履约。</p>` +
      `<p>输入确认短语 <code>${ARM_PHRASE}</code>（区分大小写）以启用。该操作会写入审计日志。</p>`;
    openConfirm({
      eyebrow: 'ARM LIVE WRITES',
      title: '启用 live 写入？',
      bodyHtml,
      phrase: ARM_PHRASE,
      okLabel: '启用 live 写入',
      okTestId: 'arm-confirm',
      danger: true,
      note: '启用不代表跳出门控：每次 live 操作仍会重新校验全部 gates。',
      onConfirm: async () => {
        await apiMutate('/settings/arm', { method: 'POST', body: { armed: true, confirmation: ARM_PHRASE } });
        toast('live 写入已启用，并写入审计日志。每次 live 操作仍需全部门控与确认。', 'warn');
        await refreshRiskAfterWrite();
      },
    });
  }

  async function disarmWrites(btn) {
    await withBusy(btn, async () => {
      try {
        await apiMutate('/settings/arm', { method: 'POST', body: { armed: false } });
        toast('live 写入已停用（dry-run）。停用立即生效。', 'ok');
        await refreshRiskAfterWrite();
      } catch (err) {
        toast('停用失败：' + err.message, 'danger');
        setErrorBox('riskError', err, { retryAction: 'risk-reload' });
      }
    });
  }

  function openPolicyAckConfirm() {
    const r = state.risk || {};
    const policy = r.policy || {};
    const bodyHtml =
      `<p>本次确认将记录规则版本 <code>${esc(policy.current_version || POLICY_VERSION)}</code> 与确认时间，并写入审计日志。</p>` +
      `<p>确认仅表示操作员已阅读闲鱼《法律声明》与站外引流治理要求，<strong>不构成平台授权</strong>，也不替代与闲鱼 / 闲管家的书面合作授权。</p>` +
      `<p>请确认：商品标题 / 描述 / SKU 文本不含站外联系方式或链接；不绕过平台风控、验证码或人机校验。</p>`;
    openConfirm({
      eyebrow: 'POLICY ACK',
      title: '确认已阅读平台规则',
      bodyHtml,
      checkboxLabel: `我已阅读并知悉规则版本 ${policy.current_version || POLICY_VERSION} 的相关要求`,
      okLabel: '确认已阅读',
      okTestId: 'policy-ack-confirm',
      note: '确认会持久化 policy_ack_version 与 policy_ack_at，并写入审计日志。',
      onConfirm: async () => {
        const res = await apiMutate('/settings/policy-ack', { method: 'POST', body: { version: POLICY_VERSION, confirmed: true } });
        toast('平台规则确认已保存并写入审计日志。', 'ok');
        if (res && res.policy && res.policy.ack_version && res.policy.ack_version !== POLICY_VERSION) {
          toast(`服务端记录版本 ${res.policy.ack_version}，与界面要求 ${POLICY_VERSION} 不一致，请刷新检查。`, 'warn');
        }
        await refreshRiskAfterWrite();
      },
    });
  }

  async function savePartnerAck(btn) {
    setFieldError('partnerError', '');
    if (!$('partnerConfirm').checked) {
      setFieldError('partnerError', '请先勾选「我确认已核实合作授权（人工确认，非平台自动校验）」再保存。');
      $('partnerConfirm').focus();
      return;
    }
    const note = $('partnerNote').value.trim();
    const expiryRaw = $('partnerExpiry').value;
    let expiresAt = null;
    if (expiryRaw) {
      const parsed = new Date(expiryRaw + 'T23:59:59');
      if (Number.isNaN(parsed.getTime())) {
        setFieldError('partnerError', '授权到期日格式无效。');
        return;
      }
      expiresAt = parsed.toISOString();
    }
    await withBusy(btn, async () => {
      try {
        await apiMutate('/settings/partner-ack', { method: 'POST', body: { confirmed: true, note, expires_at: expiresAt } });
        toast('合作授权人工确认已保存并写入审计日志。', 'ok');
        state.riskFormsDirty.partner = false;
        await refreshRiskAfterWrite();
      } catch (err) {
        setFieldError('partnerError', errorLines(err).join('\n'));
        toast('保存合作授权确认失败：' + err.message, 'danger');
      }
    });
  }

  function openPartnerClearConfirm() {
    openConfirm({
      eyebrow: 'CLEAR PARTNER ACK',
      title: '清除合作授权确认？',
      bodyHtml: '<p>清除后 <code>partner_authorization_confirmed</code> 置为 false，live 写入会被服务端门控阻断，直到重新确认。</p>',
      checkboxLabel: '我已确认清除合作授权的人工确认记录（会写入审计日志）',
      okLabel: '清除确认',
      okTestId: 'partner-clear-confirm',
      danger: true,
      onConfirm: async () => {
        await apiMutate('/settings/partner-ack', { method: 'POST', body: { confirmed: false, note: '', expires_at: null } });
        toast('合作授权确认已清除，live 写入将受门控阻断。', 'warn');
        state.riskFormsDirty.partner = false;
        await refreshRiskAfterWrite();
      },
    });
  }

  async function connectTest(btn, errorBoxId) {
    const boxId = errorBoxId || 'connectError';
    clearErrorBox(boxId);
    const resultNode = $('connectResult');
    if (resultNode && boxId === 'connectError') resultNode.hidden = true;
    await withBusy(btn, async () => {
      try {
        const res = await apiMutate('/connect/test', { method: 'POST', body: {} });
        const shopsResp = arr(res && (res.shops || res.items)).length ? arr(res.shops || res.items) : [];
        let count = isNum(res && res.count) ? Number(res.count) : (isNum(res && res.shop_count) ? Number(res.shop_count) : shopsResp.length);
        if (!count && state.overview && Array.isArray(state.overview.shops)) count = state.overview.shops.length;
        toast(`连接成功（实时读取）：已缓存 ${count} 个店铺。`, 'ok');
        if (resultNode && boxId === 'connectError') {
          resultNode.hidden = false;
          resultNode.innerHTML = `<strong>连接成功（实时读取）</strong>：已从闲管家读取并缓存 ${esc(count)} 个授权店铺；元数据保存在服务端 SQLite，审计已记录。`;
        }
        await Promise.allSettled([
          loadOverview({ silent: true }),
          state.route === 'risk' ? loadRisk({ silent: true, fillForms: false }) : loadOrders({ silent: true }),
        ]);
        renderGlobalChrome();
      } catch (err) {
        setErrorBox(boxId, err, boxId === 'connectError' ? null : { retryAction: 'fulfillment-reload' });
        toast('连接测试失败：' + err.message, 'danger');
        if (state.route === 'fulfillment') {
          // error is displayed in the page-level fulfillment error banner
          setErrorBox('fulfillmentError', err);
        }
      }
    });
  }

  // =====================================================================
  // Audit log
  // =====================================================================
  function fillAuditControls() {
    const p = state.params;
    $('auditActionFilter').value = p.action || '';
    $('auditStatusFilter').value = p.status || '';
    $('auditModeFilter').value = p.mode || '';
    const search = $('auditSearch');
    if (search && search.value !== (p.q || '')) search.value = p.q || '';
    const fromVal = toLocalInput(p.from || '');
    const toVal = toLocalInput(p.to || '');
    if ($('auditFrom').value !== fromVal) $('auditFrom').value = fromVal;
    if ($('auditTo').value !== toVal) $('auditTo').value = toVal;
    $('auditLimit').value = ['50', '100', '200'].includes(p.limit) ? p.limit : '50';
  }

  function readAuditControls() {
    const p = {};
    const action = $('auditActionFilter').value;
    const status = $('auditStatusFilter').value;
    const mode = $('auditModeFilter').value;
    const q = $('auditSearch').value.trim();
    const from = $('auditFrom').value;
    const to = $('auditTo').value;
    const limit = $('auditLimit').value;
    if (action) p.action = action;
    if (status) p.status = status;
    if (mode) p.mode = mode;
    if (q) p.q = q;
    if (from) p.from = from;
    if (to) p.to = to;
    if (limit && limit !== '50') p.limit = limit;
    return p;
  }

  function syncAuditFromControls(opts) {
    const options = opts || {};
    pushUrl('audit', readAuditControls(), { replace: !!options.replace, apply: options.apply !== false });
  }

  function buildAuditQuery(offset) {
    const p = state.params;
    const query = { limit: Number(p.limit) || 50, offset: offset || 0 };
    if (p.action) query.action = p.action;
    if (p.status) query.status = p.status;
    if (p.mode) query.mode = p.mode;
    if (p.q) query.q = p.q;
    if (p.from) query.from = toIsoOrRaw(p.from);
    if (p.to) query.to = toIsoOrRaw(p.to);
    return query;
  }

  function auditDateError() {
    const p = state.params;
    if (p.from && p.to) {
      const f = new Date(p.from).getTime();
      const t = new Date(p.to).getTime();
      if (Number.isFinite(f) && Number.isFinite(t) && f > t) return '开始时间必须早于结束时间。';
    }
    return '';
  }

  async function loadAudit(opts) {
    const options = opts || {};
    const seq = ++state.audit.seq;
    state.audit.loading = true;
    state.audit.loadingMore = false;
    state.audit.error = null;
    state.audit.loadMoreError = null;
    state.audit.items = [];
    state.audit.total = 0;
    state.audit.hasMore = false;
    fillAuditControls();
    const dateErr = auditDateError();
    if (dateErr) {
      state.audit.loading = false;
      state.audit.error = new ApiError(400, 'INVALID_DATE_RANGE', dateErr, null);
      renderAuditState();
      return;
    }
    renderAuditState();
    try {
      const data = await apiRequest('/audit', { query: buildAuditQuery(0) });
      if (seq !== state.audit.seq) return;
      state.audit.items = arr(data && data.items);
      state.audit.total = isNum(data && data.total) ? Number(data.total) : state.audit.items.length;
      state.audit.hasMore = data && data.has_more !== undefined ? data.has_more === true : (state.audit.items.length < state.audit.total);
      state.audit.loading = false;
      state.audit.error = null;
      renderAuditState();
    } catch (err) {
      if (seq !== state.audit.seq) return;
      state.audit.loading = false;
      state.audit.error = err;
      state.audit.items = [];
      state.audit.total = 0;
      state.audit.hasMore = false;
      renderAuditState();
    }
  }

  async function loadAuditMore() {
    const a = state.audit;
    if (a.loading || a.loadingMore || !a.hasMore) return;
    const seq = a.seq;
    const offset = a.items.length;
    a.loadingMore = true;
    a.loadMoreError = null;
    renderAuditFootOnly();
    try {
      const data = await apiRequest('/audit', { query: buildAuditQuery(offset) });
      if (seq !== state.audit.seq) return;
      const newItems = arr(data && data.items);
      state.audit.items = state.audit.items.concat(newItems);
      state.audit.total = isNum(data && data.total) ? Number(data.total) : state.audit.total;
      state.audit.hasMore = data && data.has_more !== undefined ? data.has_more === true : (state.audit.items.length < state.audit.total);
      state.audit.loadingMore = false;
      state.audit.loadMoreError = null;
      renderAuditState();
    } catch (err) {
      if (seq !== state.audit.seq) return;
      state.audit.loadingMore = false;
      state.audit.loadMoreError = err;
      renderAuditState();
    }
  }

  function auditRowsHtml() {
    return state.audit.items.map((item) => {
      const st = AUDIT_STATUS[item.status] || { label: item.status || '—', tone: 'muted' };
      const mode = AUDIT_MODE[item.mode] || item.mode || '—';
      const modeTone = AUDIT_MODE_TONE[item.mode] || 'muted';
      const label = ACTION_LABELS[item.action] || item.action || '—';
      const entityType = ENTITY_LABELS[item.entity_type] || item.entity_type || '';
      const eid = String(item.entity_id === undefined || item.entity_id === null ? '' : item.entity_id);
      const shortEid = eid.length > 18 ? eid.slice(0, 16) + '…' : eid;
      const opKey = item.operation_id || String(item.id || '');
      return `<tr tabindex="0" data-action="audit-open" data-id="${esc(opKey)}" data-testid="audit-row-${esc(opKey)}" title="点击或按 Enter 查看审计详情">` +
        `<td class="audit-time"><span class="mono">${esc(fmtDateTime(item.created_at))}</span><small>${esc(fmtClock(item.created_at))}</small></td>` +
        `<td><div class="audit-action"><span class="zh">${esc(label)}</span><span class="code">${esc(item.action || '')}</span></div></td>` +
        `<td><span class="badge" data-tone="${st.tone}">${esc(st.label)}</span></td>` +
        `<td><span class="badge no-dot" data-tone="${modeTone}">${esc(mode)}</span></td>` +
        `<td><span class="entity-chip">${entityType ? `<span>${esc(entityType)}</span>` : ''}${eid ? `<span class="mono" title="${esc(eid)}">${esc(shortEid)}</span>` : '<span class="mono">—</span>'}</span></td>` +
        `<td><div class="audit-summary" title="${esc(item.summary || '')}">${esc(item.summary || '—')}</div></td>` +
        `<td class="num dur">${esc(fmtDuration(item.duration_ms))}</td>` +
        `</tr>`;
    }).join('');
  }

  function renderAuditFootOnly() {
    const a = state.audit;
    const foot = $('auditFoot');
    if (!foot) return;
    const bits = [];
    if (a.loadMoreError) {
      bits.push(`<span>加载更多失败：${esc(a.loadMoreError.message || '')}</span><button type="button" class="btn btn-ghost btn-xs" data-action="audit-load-more" data-testid="audit-load-more-retry">重试加载</button>`);
    } else if (a.loadingMore) {
      bits.push(`<span>正在加载更多…（已加载 ${a.items.length} / ${a.total}）</span>`);
    } else if (a.hasMore) {
      bits.push(`<span>已加载 ${a.items.length} / ${a.total} 条 · 向下滚动自动加载</span>`);
    } else if (!a.loading && !a.error && a.items.length > 0) {
      bits.push(`<span>共 ${a.total} 条 · 已全部加载</span>`);
    }
    if (!a.loading && !a.error && a.items.length > 0) bits.push('<span class="scroll-hint">左右滑动表格查看全部列</span>');
    foot.innerHTML = bits.join('');
  }

  function renderAuditState() {
    const a = state.audit;
    const loadingNode = $('auditLoading');
    const emptyNode = $('auditEmpty');
    const errorNode = $('auditError');
    const tbody = $('auditTbody');
    const countNode = $('auditCount');

    if (loadingNode) loadingNode.hidden = !a.loading;
    if (errorNode) {
      if (a.error) { errorNode.hidden = false; errorNode.innerHTML = errorBannerHtml(a.error, { retryAction: 'audit-retry' }); }
      else { errorNode.hidden = true; errorNode.innerHTML = ''; }
    }
    if (emptyNode) emptyNode.hidden = !(!a.loading && !a.error && a.items.length === 0);
    if (tbody) tbody.innerHTML = a.loading ? '' : auditRowsHtml();
    if (countNode) {
      if (a.loading) countNode.textContent = '加载中…';
      else if (a.error) countNode.textContent = '—';
      else countNode.textContent = `共 ${a.total} 条 · 已加载 ${a.items.length}`;
    }
    renderAuditFootOnly();
    if (!a.loading && !a.error && a.hasMore) setTimeout(maybeLoadMoreAudit, 90);
  }

  function maybeLoadMoreAudit() {
    const a = state.audit;
    if (state.route !== 'audit' || !a.hasMore || a.loading || a.loadingMore || a.loadMoreError) return;
    const sentinel = $('auditSentinel');
    if (!sentinel) return;
    const rect = sentinel.getBoundingClientRect();
    if (rect.top < window.innerHeight + 340) loadAuditMore();
  }

  function initAuditObserver() {
    const sentinel = $('auditSentinel');
    if (!sentinel || !('IntersectionObserver' in window)) return;
    state.auditObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        if (state.route !== 'audit') continue;
        if (state.audit.hasMore && !state.audit.loading && !state.audit.loadingMore && !state.audit.loadMoreError) loadAuditMore();
      }
    }, { rootMargin: '340px 0px' });
    state.auditObserver.observe(sentinel);
  }

  function findAuditItem(key) {
    return state.audit.items.find((item) => String(item.operation_id || item.id) === String(key)) || null;
  }

  function openAuditDrawer(item) {
    if (!item) return;
    const st = AUDIT_STATUS[item.status] || { label: item.status || '—', tone: 'muted' };
    const mode = AUDIT_MODE[item.mode] || item.mode || '—';
    const label = ACTION_LABELS[item.action] || item.action || '审计记录';
    const sub = `<span class="badge" data-tone="${st.tone}">${esc(st.label)}</span> <span class="badge no-dot" data-tone="${AUDIT_MODE_TONE[item.mode] || 'muted'}">${esc(mode)}</span> <span class="mono">${esc(fmtDate(item.created_at))}</span>`;
    let details = item.details;
    if (typeof details === 'string') {
      const parsed = safeParse(details);
      details = parsed !== undefined ? parsed : { value: details };
    }
    if (!details || typeof details !== 'object') details = details === null || details === undefined ? {} : { value: details };

    const parts = [];
    parts.push(`<section class="detail-section"><h3>元数据</h3><dl class="kv">` +
      `<dt>operation_id</dt><dd><div class="copy-row"><code style="word-break:break-all">${esc(item.operation_id || '—')}</code>` +
      (item.operation_id ? `<button type="button" class="btn btn-ghost btn-xs" data-action="copy-op" data-op="${esc(item.operation_id)}" data-testid="audit-copy-op">复制</button>` : '') +
      `</div></dd>` +
      `<dt>action</dt><dd><code>${esc(item.action || '—')}</code> · ${esc(label)}</dd>` +
      `<dt>status</dt><dd><span class="badge" data-tone="${st.tone}">${esc(st.label)}</span></dd>` +
      `<dt>mode</dt><dd><span class="badge no-dot" data-tone="${AUDIT_MODE_TONE[item.mode] || 'muted'}">${esc(mode)}</span></dd>` +
      `<dt>entity_type</dt><dd>${esc(ENTITY_LABELS[item.entity_type] || item.entity_type || '—')}</dd>` +
      `<dt>entity_id</dt><dd class="mono" style="word-break:break-all">${esc(item.entity_id || '—')}</dd>` +
      `<dt>duration</dt><dd class="mono">${esc(fmtDuration(item.duration_ms))}</dd>` +
      `<dt>created_at</dt><dd class="mono">${esc(fmtDate(item.created_at))}</dd>` +
      `<dt>record id</dt><dd class="mono">${esc(item.id === undefined ? '—' : item.id)}</dd>` +
      `</dl></section>`);

    parts.push(`<section class="detail-section"><h3>操作摘要</h3><p class="detail-empty" style="color:var(--text-2);font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(item.summary || '—')}</p></section>`);

    const errorBits = [];
    for (const key of ['error', 'upstream_code', 'upstream_msg', 'message']) {
      if (details[key] !== undefined && details[key] !== null && details[key] !== '') {
        errorBits.push(`${key}: ${typeof details[key] === 'object' ? JSON.stringify(details[key]) : details[key]}`);
      }
    }
    if (errorBits.length) {
      parts.push(`<section class="detail-section"><h3>错误 / 上游返回</h3><div class="json-block"><pre>${esc(errorBits.join('\n'))}</pre></div></section>`);
    }

    const priority = ['request', 'planned_request', 'response', 'payload', 'blockers', 'diffs', 'before', 'after'];
    const keys = Object.keys(details).sort((a, b) => {
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    if (keys.length) {
      parts.push(`<section class="detail-section"><h3>请求与响应 <span class="sec-hint">服务端已脱敏 · 不含密钥 / 卡密明文 / 买家 PII</span></h3>` +
        keys.map((key) => (
          `<div class="json-block" style="margin-top:6px"><div class="json-block-head"><span>${esc(DETAIL_LABELS[key] || key)}</span><span class="mono">${esc(key)}</span></div>` +
          `<pre>${esc(JSON.stringify(details[key], null, 2))}</pre></div>`
        )).join('') + `</section>`);
    } else {
      parts.push(`<section class="detail-section"><h3>请求与响应</h3><p class="detail-empty">此记录没有附加 details。</p></section>`);
    }

    const entityForLink = item.entity_id || item.operation_id || '';
    parts.push(`<section class="detail-section"><h3>相关记录</h3><div class="detail-actions">` +
      (entityForLink ? `<a class="btn btn-ghost btn-sm" href="#audit?q=${encodeURIComponent(entityForLink)}">在审计日志中搜索该实体 →</a>` : '') +
      `</div></section>`);

    setDrawer({
      kind: 'audit', key: item.operation_id || String(item.id || ''),
      eyebrow: 'AUDIT RECORD', title: label, subHtml: sub, bodyHtml: parts.join(''),
    });
  }

  async function copyOperationId(text, btn) {
    if (!text) return;
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch (err) { copied = false; }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        ta.remove();
      } catch (err) { copied = false; }
    }
    toast(copied ? '已复制 operation_id。' : '复制失败，请手动选择文本复制。', copied ? 'ok' : 'warn');
  }

  async function exportAudit(btn) {
    await withBusy(btn, async () => {
      try {
        const p = readAuditControls();
        const query = { limit: 1000, offset: 0 };
        if (p.action) query.action = p.action;
        if (p.status) query.status = p.status;
        if (p.mode) query.mode = p.mode;
        if (p.q) query.q = p.q;
        if (p.from) query.from = toIsoOrRaw(p.from);
        if (p.to) query.to = toIsoOrRaw(p.to);
        const data = await apiRequest('/audit', { query });
        const items = arr(data && data.items);
        const total = isNum(data && data.total) ? Number(data.total) : items.length;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const payload = {
          exported_at: new Date().toISOString(),
          filters: {
            action: p.action || null, status: p.status || null, mode: p.mode || null,
            q: p.q || null, from: p.from ? toIsoOrRaw(p.from) : null, to: p.to ? toIsoOrRaw(p.to) : null,
          },
          total,
          count: items.length,
          truncated: total > items.length,
          items,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `official-audit-${stamp}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast(`已导出 ${items.length} 条审计记录（JSON）${total > items.length ? `；当前筛选共 ${total} 条，仅导出前 1000 条，建议缩小筛选范围` : ''}。`, total > items.length ? 'warn' : 'ok');
      } catch (err) {
        setErrorBox('auditError', err, { retryAction: 'audit-retry' });
        toast('导出失败：' + err.message, 'danger');
      }
    });
  }

  // =====================================================================
  // SSE — refresh on official_* mutations (never triggers the audit table)
  // =====================================================================
  let sseSource = null;
  let sseRefreshTimer = null;

  function setSseState(next) {
    state.sse = next;
    const pill = $('ssePill');
    const text = $('sseText');
    if (!pill || !text) return;
    pill.dataset.state = next;
    if (next === 'live') text.textContent = '实时刷新已连接';
    else if (next === 'retry') text.textContent = '实时刷新重连中';
    else if (next === 'unavailable') text.textContent = '浏览器不支持 SSE';
    else text.textContent = '实时刷新连接中';
  }

  function scheduleSseRefresh() {
    clearTimeout(sseRefreshTimer);
    sseRefreshTimer = setTimeout(async () => {
      if (state.writesInFlight > 0) { scheduleSseRefresh(); return; }
      await loadOverview({ silent: true });
      if (state.route === 'sku') await loadSkuList({ silent: true });
      else if (state.route === 'fulfillment') await loadOrders({ silent: true });
      else if (state.route === 'risk') await loadRisk({ silent: true, fillForms: false });
    }, 550);
  }

  function initSse() {
    if (!('EventSource' in window)) { setSseState('unavailable'); return; }
    try {
      sseSource = new EventSource('/api/events');
    } catch (err) {
      setSseState('retry');
      return;
    }
    sseSource.onopen = () => setSseState('live');
    sseSource.onerror = () => setSseState('retry');
    sseSource.onmessage = (evt) => {
      let data;
      try { data = JSON.parse(evt.data); } catch (err) { return; }
      if (!data || data.type === 'connected') return;
      const table = String(data.table || '');
      const action = String(data.action || '');
      if (!/official/i.test(table) && !/official/i.test(action)) return;
      setSseState('live');
      scheduleSseRefresh();
    };
  }

  // =====================================================================
  // Delegated actions
  // =====================================================================
  const ACTIONS = {
    'sku-new': () => openSkuForm(),
    'sku-reload': () => { loadOverview({ silent: true }); loadSkuList(); },
    'sku-clear-filter': () => pushUrl('sku', {}, { replace: false }),
    'sku-detail': (el) => openSkuDetail(el.dataset.id),
    'sku-edit': (el) => openSkuForm(el.dataset.id, el),
    'sku-preflight': (el) => runSkuPreflight(el.dataset.id, el),
    'sku-create': (el) => openCreateConfirm(el.dataset.id),
    'sku-publish': (el) => openPublishConfirm(el.dataset.id),
    'sku-reconcile': (el) => runSkuReconcile(el.dataset.id, el),
    'sku-delete': (el) => openDeleteConfirm(el.dataset.id),
    'catalog-pick': (el) => pickCatalog(el.dataset.idx),
    'order-detail': (el) => showOrderDrawer(el.dataset.orderNo),
    'order-retry': (el) => openOrderDrawer(el.dataset.orderNo || el.dataset.id),
    'order-preview': (el) => runOrderPreview(el.dataset.orderNo, el),
    'order-reconcile': (el) => runOrderReconcile(el.dataset.orderNo, el),
    'order-send': (el) => openSendConfirm(el.dataset.orderNo),
    'order-clear-filter': () => pushUrl('fulfillment', {}, { replace: false }),
    'fulfillment-reload': () => { loadOverview({ silent: true }); loadOrders(); },
    'fulfillment-sync': (el) => syncOrders(el),
    'risk-reload': () => { loadOverview({ silent: true }); loadRisk(); },
    'audit-open': (el) => openAuditDrawer(findAuditItem(el.dataset.id)),
    'audit-load-more': () => loadAuditMore(),
    'audit-retry': () => loadAudit({ reset: true }),
    'copy-op': (el) => copyOperationId(el.dataset.op, el),
  };

  function handleDelegatedClick(event) {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest('[data-action]');
    if (!trigger) return;
    const action = trigger.dataset.action;
    const fn = ACTIONS[action];
    if (!fn) return;
    if (trigger.disabled === true) return;
    if (trigger.dataset.busy === '1') return;
    event.preventDefault();
    state.lastClickTrigger = trigger;
    Promise.resolve()
      .then(() => fn(trigger))
      .catch((err) => {
        toast('操作失败：' + (err && err.message ? err.message : err), 'danger');
      });
  }

  // =====================================================================
  // Static event bindings
  // =====================================================================
  function bindStaticEvents() {
    document.addEventListener('click', handleDelegatedClick);

    // SKU page
    $('skuRefresh').addEventListener('click', () => reloadActivePage());
    $('skuNew').addEventListener('click', () => openSkuForm());
    $('skuStatusFilter').addEventListener('change', () => { clearTimeout(skuSearchTimer); syncSkuFromControls({ replace: false }); });
    $('skuSearch').addEventListener('input', () => {
      clearTimeout(skuSearchTimer);
      skuSearchTimer = setTimeout(() => syncSkuFromControls({ replace: true }), 320);
    });

    // Fulfillment page
    $('fulfillmentRefresh').addEventListener('click', () => reloadActivePage());
    $('fulfillmentSync').addEventListener('click', (e) => syncOrders(e.currentTarget));
    $('fulfillmentConnectTest').addEventListener('click', (e) => connectTest(e.currentTarget, 'fulfillmentError'));
    $('fulfillmentChips').addEventListener('click', (e) => {
      const chip = e.target instanceof Element ? e.target.closest('[data-fulfill-view]') : null;
      if (!chip) return;
      syncFulfillmentFromControls({ status: chip.dataset.fulfillView || '' });
    });
    let fulfillSearchTimer = null;
    $('fulfillmentSearch').addEventListener('input', () => {
      clearTimeout(fulfillSearchTimer);
      fulfillSearchTimer = setTimeout(() => syncFulfillmentFromControls({ replace: true, status: state.params.status || '' }), 320);
    });

    // Risk page
    $('riskRefresh').addEventListener('click', () => { loadOverview({ silent: true }); loadRisk(); });
    $('connectTestBtn').addEventListener('click', (e) => connectTest(e.currentTarget, 'connectError'));
    $('armEnableBtn').addEventListener('click', () => openArmConfirm());
    $('armDisableBtn').addEventListener('click', (e) => disarmWrites(e.currentTarget));
    $('policyAckBtn').addEventListener('click', () => openPolicyAckConfirm());
    $('partnerAckBtn').addEventListener('click', (e) => savePartnerAck(e.currentTarget));
    $('partnerClearBtn').addEventListener('click', () => openPartnerClearConfirm());
    $('settingsForm').addEventListener('submit', (e) => { e.preventDefault(); saveSettings($('settingsSave')); });
    $('settingsCard').addEventListener('input', () => { state.riskFormsDirty.settings = true; });
    $('partnerCard').addEventListener('input', () => { state.riskFormsDirty.partner = true; });

    // Audit page
    $('auditFilterForm').addEventListener('submit', (e) => { e.preventDefault(); syncAuditFromControls({ replace: false }); });
    $('auditReset').addEventListener('click', () => {
      $('auditActionFilter').value = '';
      $('auditStatusFilter').value = '';
      $('auditModeFilter').value = '';
      $('auditSearch').value = '';
      $('auditFrom').value = '';
      $('auditTo').value = '';
      $('auditLimit').value = '50';
      pushUrl('audit', {}, { replace: false, apply: true });
    });
    $('auditRefresh').addEventListener('click', () => loadAudit({ reset: true }));
    $('auditExport').addEventListener('click', (e) => exportAudit(e.currentTarget));
    for (const id of ['auditActionFilter', 'auditStatusFilter', 'auditModeFilter', 'auditLimit']) {
      $(id).addEventListener('change', () => syncAuditFromControls({ replace: false }));
    }
    for (const id of ['auditFrom', 'auditTo']) {
      $(id).addEventListener('change', () => syncAuditFromControls({ replace: false }));
    }
    let auditSearchTimer = null;
    $('auditSearch').addEventListener('input', () => {
      clearTimeout(auditSearchTimer);
      auditSearchTimer = setTimeout(() => syncAuditFromControls({ replace: true }), 340);
    });

    // Confirm modal
    $('confirmOk').addEventListener('click', handleConfirmOk);
    $('confirmCancel').addEventListener('click', () => { if (state.confirm && state.confirm.busy) return; closeConfirm(); });
    $('confirmClose').addEventListener('click', () => { if (state.confirm && state.confirm.busy) return; closeConfirm(); });
    $('confirmCheck').addEventListener('change', updateConfirmReady);
    $('confirmPhrase').addEventListener('input', updateConfirmReady);
    $('confirmPhrase').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); handleConfirmOk(); } });

    // Drawer
    $('drawerClose').addEventListener('click', () => closeDrawer());
    $('drawerBackdrop').addEventListener('click', () => closeDrawer());

    // SKU form modal
    $('skuModalClose').addEventListener('click', () => closeSkuModal());
    $('skuCancelBtn').addEventListener('click', () => closeSkuModal());
    $('skuModal').addEventListener('mousedown', (e) => { if (e.target === $('skuModal')) closeSkuModal(); });
    $('confirmModal').addEventListener('mousedown', (e) => { if (e.target === $('confirmModal')) { if (state.confirm && !state.confirm.busy) closeConfirm(); } });
    $('skuForm').addEventListener('input', () => {
      const node = $('skuFormError');
      if (node && !node.hidden) { node.hidden = true; node.innerHTML = ''; }
    });
    $('skuForm').addEventListener('submit', (e) => { e.preventDefault(); saveSkuForm({ preflight: false }); });
    $('skuSavePreflightBtn').addEventListener('click', () => saveSkuForm({ preflight: true }));
    $('addSkuRow').addEventListener('click', () => { addSkuRow({}, { focus: true }); updateSkuRowsState(); });
    $('skuRows').addEventListener('input', () => updateSkuRowsState());
    $('skuRows').addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('.row-remove') : null;
      if (!btn) return;
      const row = btn.closest('.sku-row');
      if (row) row.remove();
      updateSkuRowsState();
      try { $('addSkuRow').focus(); } catch (err) { /* noop */ }
    });
    $('fTitle').addEventListener('input', updateCounters);
    $('fContent').addEventListener('input', updateCounters);
    $('fPriceYuan').addEventListener('input', updateSkuRowsState);
    $('fStock').addEventListener('input', updateSkuRowsState);
    $('catalogLoadBtn').addEventListener('click', (e) => loadCatalog(e.currentTarget));
  }

  function observeTopbarHeight() {
    const bar = document.querySelector('.topbar');
    if (!bar) return;
    const apply = () => {
      const h = bar.getBoundingClientRect().height;
      if (h > 0) document.documentElement.style.setProperty('--topbar-h', `${Math.round(h)}px`);
    };
    apply();
    if ('ResizeObserver' in window) {
      try { new ResizeObserver(apply).observe(bar); } catch (err) { /* noop */ }
    }
    window.addEventListener('resize', apply);
  }

  function init() {
    bindStaticEvents();
    initOverlayKeyboard();
    initSse();
    initAuditObserver();
    observeTopbarHeight();
    window.addEventListener('popstate', onLocationChange);
    window.addEventListener('hashchange', onLocationChange);
    if (!location.hash) {
      history.replaceState(null, '', '#sku');
    }
    lastHref = location.href;
    applyRoute();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
