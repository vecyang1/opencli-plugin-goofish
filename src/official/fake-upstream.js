/**
 * Deterministic in-memory fake XianGuanjia upstream for tests and browser E2E.
 * NEVER called by production paths; no network; only used by injecting
 * `createDashboardServer({ officialFetchImpl: fake.fetchImpl })` or
 * `createOfficialService({ fetchImpl: fake.fetchImpl, env })`.
 *
 * Default fixtures:
 *   app key/secret : FAKE_TEST_APP_KEY / FAKE_TEST_APP_SECRET (set the same in env)
 *   shops          : demo_shop (valid, non-trial, authorize_expires = now + 30d)
 *   order          : 2226688164543566229 (order_status 12, awaiting shipment)
 *   cards          : two raw cards for that order (with pwd) returned only after 21/22
 *   categories     : one category e11455b218c06e7ae10cfa39bf43dc0f (item_biz_type 2, sp 2)
 *
 * Fault injection: `fake.failNext('/api/open/product/create', 'timeout')` etc.
 * modes: 'timeout' (throws before handler), 'timeout_after' (handler commits then throws),
 *        'error' (JSON code != 0), 'http500', 'invalid_json'.
 */

import { createHash } from 'node:crypto';
import { resolveNowMs, sleep } from './util.js';

export const FAKE_TEST_APP_KEY = 'test-app-key-0001';
export const FAKE_TEST_APP_SECRET = 'test-app-secret-0001';

function md5(s) {
  return createHash('md5').update(String(s), 'utf8').digest('hex');
}

function clone(o) {
  return o === undefined ? undefined : JSON.parse(JSON.stringify(o));
}

function timeoutError() {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  return e;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function createOfficialFakeUpstream(options = {}) {
  const nowFn = options.now || (() => Date.now());
  const nowSec = () => Math.floor(resolveNowMs(nowFn) / 1000);
  const appKey = options.appKey || FAKE_TEST_APP_KEY;
  const appSecret = options.appSecret || FAKE_TEST_APP_SECRET;

  const baseShop = {
    authorize_id: 2670420985643008,
    authorize_expires: nowSec() + 30 * 86400,
    user_identity: 'FAKE-IDENTITY-SECRET',
    user_name: options.shopUserName || 'demo_shop',
    user_nick: '示例店主',
    shop_name: '示例官方店',
    service_support: 'SDR',
    is_deposit_enough: true,
    is_pro: true,
    is_valid: true,
    is_trial: false,
    valid_start_time: nowSec() - 86400,
    valid_end_time: nowSec() + 30 * 86400,
    item_biz_types: '2,10,19',
  };

  const defaultOrder = {
    order_no: '2226688164543566229',
    order_type: 1,
    order_status: 12,
    order_time: nowSec() - 3600,
    total_amount: 16000,
    pay_amount: 16000,
    pay_time: nowSec() - 3500,
    pay_no: 'PAYNO-SECRET-0001',
    refund_status: 0,
    refund_amount: 0,
    refund_time: 0,
    receiver_name: '张三',
    receiver_mobile: '13800138000',
    prov_name: '广东省',
    city_name: '深圳市',
    area_name: '南山区',
    town_name: '粤海街道',
    address: '桂庙新村100室',
    waybill_no: '',
    express_code: '',
    express_name: '',
    express_fee: 0,
    consign_time: 0,
    consign_type: 0,
    confirm_time: 0,
    cancel_reason: '',
    cancel_time: 0,
    create_time: nowSec() - 3610,
    update_time: nowSec() - 3600,
    buyer_eid: 'BUYER-EID-SECRET',
    buyer_nick: '示例买家昵称',
    seller_eid: 'SELLER-EID-SECRET',
    seller_name: 'demo_shop',
    seller_remark: '',
    idle_biz_type: 20,
    pin_group_status: 1,
    is_tax_included: false,
    goods: {
      quantity: 1,
      price: 16000,
      product_id: 430000000000001,
      item_id: 710000000001,
      outer_id: 'DEMO-ORDER-1',
      sku_id: 219530767978567,
      sku_outer_id: '',
      sku_text: '规格:标准',
      title: '示例虚拟商品 100 元',
      images: ['https://cdn.example.test/order.jpg'],
      service_support: '',
    },
    is_privacy: false,
  };

  const defaultCards = [
    { card_no: 'CARD-DEMO-202612170001', card_pwd: 'SECRET-PWD-DEMO-001', cost: 500, sold_type: 11 },
    { card_no: 'CARD-DEMO-202612170002', card_pwd: 'SECRET-PWD-DEMO-002', cost: 500, sold_type: 12 },
  ];

  const state = {
    shops: options.shops ? clone(options.shops) : [baseShop],
    products: new Map(),
    skus: new Map(),
    orders: new Map(),
    cards: new Map(),
    categories: options.categories ? clone(options.categories) : [
      { sp_biz_type: 2, sp_biz_name: '潮品', channel_cat_id: 'e11455b218c06e7ae10cfa39bf43dc0f', channel_cat_name: '潮玩' },
      { sp_biz_type: 1, sp_biz_name: '手机', channel_cat_id: '4d8b31d719602249ac899d2620c5df2b', channel_cat_name: '手机' },
    ],
    attributes: options.attributes ? clone(options.attributes) : [
      {
        property_id: '83b8f62c43df34e6', property_name: '品牌', required: 0,
        items: [
          { value_id: 'dfecf6220abed89f7f53da204ec105a7', value_name: 'Acer/宏碁', sub_property_id: 'df02d9b4e2128c5d' },
          { value_id: 'e3c2363addc58529', value_name: 'Apple/苹果', sub_property_id: '86b26a5409c17ccd' },
        ],
      },
    ],
    nextProductId: options.nextProductId || 440000000000101,
    nextSkuId: options.nextSkuId || 540000000000101,
    calls: [],
    failNext: [],
    delayMs: 0,
    signFailures: 0,
  };

  const orderList = options.orders ? clone(options.orders) : [defaultOrder];
  for (const o of orderList) state.orders.set(String(o.order_no), o);
  if (options.cards) {
    for (const [k, v] of Object.entries(options.cards)) state.cards.set(String(k), clone(v));
  } else {
    state.cards.set(String(defaultOrder.order_no), clone(defaultCards));
  }

  function makeProduct(product) {
    const ts = nowSec();
    const p = {
      product_id: state.nextProductId++,
      product_status: 21,
      item_biz_type: 2,
      sp_biz_type: 2,
      channel_cat_id: 'e11455b218c06e7ae10cfa39bf43dc0f',
      channel_pv: [],
      title: '',
      price: 100,
      original_price: 100,
      express_fee: 0,
      stock: 1,
      outer_id: '',
      stuff_status: 0,
      spec_type: 0,
      publish_status: 1,
      publish_shop: [],
      create_time: ts,
      update_time: ts,
      online_time: 0,
      offline_time: 0,
      sold_time: 0,
      specify_publish_time: '',
      ...clone(product),
      product_id: product.product_id != null ? Number(product.product_id) : state.nextProductId++,
    };
    if (p.product_id >= state.nextProductId) state.nextProductId = p.product_id + 1;
    state.products.set(String(p.product_id), p);
    if (Array.isArray(product.sku_items)) {
      state.skus.set(String(p.product_id), product.sku_items.map((it) => ({
        sku_id: it.sku_id != null ? it.sku_id : state.nextSkuId++,
        price: it.price, stock: it.stock, sku_text: it.sku_text, outer_id: it.outer_id || '',
      })));
      p.spec_type = 1;
    }
    return p;
  }

  function handle(pathname, body) {
    switch (pathname) {
      case '/api/open/user/authorize/list':
        return { code: 0, msg: 'OK', data: { list: clone(state.shops) } };

      case '/api/open/product/create': {
        const shop = (Array.isArray(body.publish_shop) && body.publish_shop[0]) || {};
        const pid = state.nextProductId++;
        const skuItems = Array.isArray(body.sku_items) ? body.sku_items : [];
        const ts = nowSec();
        const product = {
          product_id: pid,
          product_status: 21,
          item_biz_type: body.item_biz_type,
          sp_biz_type: body.sp_biz_type,
          channel_cat_id: body.channel_cat_id,
          channel_pv: clone(body.channel_pv || []),
          title: shop.title || '',
          price: body.price,
          original_price: body.price,
          express_fee: body.express_fee ?? 0,
          stock: body.stock,
          outer_id: body.outer_id || '',
          stuff_status: body.stuff_status ?? 0,
          spec_type: skuItems.length ? 1 : 0,
          publish_status: 1,
          publish_shop: [{ ...clone(shop), images: clone(shop.images || []) }],
          create_time: ts,
          update_time: ts,
          online_time: 0,
          offline_time: 0,
          sold_time: 0,
          specify_publish_time: '',
        };
        state.products.set(String(pid), product);
        if (skuItems.length) {
          state.skus.set(String(pid), skuItems.map((it) => ({
            sku_id: state.nextSkuId++,
            price: it.price,
            stock: it.stock,
            sku_text: it.sku_text,
            outer_id: it.outer_id || '',
          })));
        }
        return { code: 0, msg: 'OK', data: { product_id: pid, product_status: 21 } };
      }

      case '/api/open/product/list': {
        const pageNo = Math.max(1, Number(body.page_no) || 1);
        const pageSize = Math.min(Math.max(1, Number(body.page_size) || 50), 100);
        let list = [...state.products.values()];
        if (body.product_status !== undefined && body.product_status !== null) {
          list = list.filter((p) => Number(p.product_status) === Number(body.product_status));
        }
        if (Array.isArray(body.create_time) && body.create_time.length === 2) {
          list = list.filter((p) => p.create_time >= Number(body.create_time[0]) && p.create_time <= Number(body.create_time[1]));
        }
        list.sort((a, b) => (b.create_time - a.create_time) || (b.product_id - a.product_id));
        const total = list.length;
        const page = list.slice((pageNo - 1) * pageSize, pageNo * pageSize).map(clone);
        return { code: 0, msg: 'OK', data: { list: page, count: total, page_no: pageNo, page_size: pageSize } };
      }

      case '/api/open/product/detail': {
        const p = state.products.get(String(body.product_id));
        if (!p) return { code: 100001, msg: 'product not found', data: {} };
        return { code: 0, msg: 'OK', data: clone(p) };
      }

      case '/api/open/product/sku/list': {
        const ids = Array.isArray(body.product_id) ? body.product_id : [body.product_id];
        const list = [];
        for (const rawId of ids) {
          const id = String(rawId);
          if (state.skus.has(id)) {
            list.push({ product_id: Number(rawId), sku_items: clone(state.skus.get(id)) });
          } else if (state.products.has(id)) {
            return { code: 100004, msg: '仅多规格商品才能查询', data: {} };
          }
        }
        if (!list.length) return { code: 100001, msg: 'product not found', data: {} };
        return { code: 0, msg: 'OK', data: { list } };
      }

      case '/api/open/product/publish': {
        const p = state.products.get(String(body.product_id));
        if (!p) return { code: 100001, msg: 'product not found', data: {} };
        p.product_status = 22;
        p.publish_status = 2;
        p.online_time = nowSec();
        p.update_time = nowSec();
        return { code: 0, msg: 'OK', data: {} };
      }

      case '/api/open/product/category/list': {
        let list = state.categories;
        if (body.sp_biz_type !== undefined && body.sp_biz_type !== null) {
          const filtered = list.filter((c) => Number(c.sp_biz_type) === Number(body.sp_biz_type));
          if (filtered.length) list = filtered;
        }
        return { code: 0, msg: 'OK', data: { list: clone(list) } };
      }

      case '/api/open/product/pv/list':
        return { code: 0, msg: 'OK', data: { list: clone(state.attributes) } };

      case '/api/open/order/list': {
        const pageNo = Math.max(1, Number(body.page_no) || 1);
        const pageSize = Math.min(Math.max(1, Number(body.page_size) || 50), 100);
        let list = [...state.orders.values()];
        if (body.order_status !== undefined && body.order_status !== null) {
          list = list.filter((o) => Number(o.order_status) === Number(body.order_status));
        }
        if (body.refund_status !== undefined && body.refund_status !== null) {
          list = list.filter((o) => Number(o.refund_status) === Number(body.refund_status));
        }
        list.sort((a, b) => (Number(b.order_time) - Number(a.order_time)) || String(b.order_no).localeCompare(String(a.order_no)));
        const total = list.length;
        const page = list.slice((pageNo - 1) * pageSize, pageNo * pageSize).map(clone);
        return { code: 0, msg: 'OK', data: { list: page, count: total, page_no: pageNo, page_size: pageSize } };
      }

      case '/api/open/order/detail': {
        const o = state.orders.get(String(body.order_no));
        if (!o) return { code: 100001, msg: 'order not found', data: {} };
        return { code: 0, msg: 'OK', data: clone(o) };
      }

      case '/api/open/order/kam/list': {
        const no = String(body.order_no);
        if (!state.orders.has(no)) return { code: 100001, msg: 'order not found', data: {} };
        return { code: 0, msg: 'OK', data: { list: clone(state.cards.get(no) || []) } };
      }

      case '/api/open/trade/logistics/dummy/send': {
        const o = state.orders.get(String(body.order_no));
        if (!o) return { code: 100001, msg: 'order not found', data: {} };
        if (Number(o.order_status) !== 12) {
          return { code: 100010, msg: 'order status is not awaiting shipment', data: {} };
        }
        o.order_status = 21;
        o.consign_type = Number(body.send_way) === 2 ? 2 : 1;
        o.consign_time = nowSec();
        o.update_time = nowSec();
        return { code: 0, msg: 'ok', data: {} };
      }

      default:
        return { code: 404, msg: `unknown path ${pathname}`, data: {} };
    }
  }

  async function fetchImpl(url, init = {}) {
    const u = new URL(String(url));
    const bodyText = typeof init.body === 'string' ? init.body : '';
    let body = {};
    try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { body = {}; }
    const query = {
      appid: u.searchParams.get('appid'),
      timestamp: u.searchParams.get('timestamp'),
      sign: u.searchParams.get('sign'),
    };
    state.calls.push({ path: u.pathname, body: clone(body), query, at: nowSec() });
    if (state.delayMs > 0) await sleep(state.delayMs);

    // Verify the signature exactly like the documented scheme.
    const expected = md5(`${query.appid},${md5(bodyText)},${query.timestamp},${appSecret}`);
    if (query.appid !== appKey || query.sign !== expected) {
      state.signFailures++;
      return jsonResponse({ code: 401, msg: 'sign invalid', data: {} });
    }

    const fi = state.failNext.findIndex((d) => !d.path || u.pathname.includes(d.path));
    let directive = null;
    if (fi >= 0) {
      directive = state.failNext.splice(fi, 1)[0];
      if (directive.mode === 'timeout' || directive.mode === 'network') throw timeoutError();
      if (directive.mode === 'http500') {
        return new Response('Internal Server Error', { status: 500, headers: { 'content-type': 'text/plain' } });
      }
      if (directive.mode === 'invalid_json') {
        return new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (directive.mode === 'error') {
        return jsonResponse({ code: directive.code ?? 500, msg: directive.msg ?? 'mock upstream error', data: {} });
      }
    }

    const result = handle(u.pathname, body);
    if (directive && directive.mode === 'timeout_after') throw timeoutError();
    return jsonResponse(result);
  }

  return {
    fetchImpl,
    state,
    appKey,
    appSecret,
    /** Inject a remote product (e.g. to simulate an unknown create that actually landed). */
    addProduct(product) {
      return makeProduct(product);
    },
    /** Mutate an order's status/refund state (e.g. buyer confirms delivery -> 22). */
    setOrderStatus(orderNo, orderStatus, refundStatus) {
      const o = state.orders.get(String(orderNo));
      if (!o) throw new Error(`fake order not found: ${orderNo}`);
      o.order_status = Number(orderStatus);
      if (refundStatus !== undefined) o.refund_status = Number(refundStatus);
      o.update_time = nowSec();
      return o;
    },
    setOrder(orderNo, patch = {}) {
      const o = state.orders.get(String(orderNo));
      if (!o) throw new Error(`fake order not found: ${orderNo}`);
      Object.assign(o, patch);
      return o;
    },
    addOrder(order) {
      state.orders.set(String(order.order_no), clone(order));
      return order;
    },
    setCards(orderNo, cards) {
      state.cards.set(String(orderNo), clone(cards));
    },
    /** Queue a fault: failNext('/api/open/product/create', 'timeout_after'). */
    failNext(pathSubstr, mode = 'error', extra = {}) {
      state.failNext.push({ path: pathSubstr, mode, ...extra });
    },
    callsFor(pathSubstr) {
      return state.calls.filter((c) => c.path.includes(pathSubstr));
    },
    resetCalls() {
      state.calls.length = 0;
    },
  };
}
