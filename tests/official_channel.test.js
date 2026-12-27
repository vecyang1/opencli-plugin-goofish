/**
 * Official Channel Console backend test suite.
 * No network: the XianGuanjia client is injected with a deterministic fake
 * fetch (`src/official/fake-upstream.js`); temp GOOFISH_DB only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-official-test-'));
const testDbPath = path.join(tmpDir, 'official_test.db');
process.env.GOOFISH_DB = testDbPath;

import { getDb, dbEmitter } from '../clis/goofish/_db.js';
import { createDashboardServer } from '../src/server.js';
import {
  createOfficialService, createOfficialFakeUpstream,
  FAKE_TEST_APP_KEY, FAKE_TEST_APP_SECRET,
  signBody, redactForAudit, maskCards,
  validateDraft, normalizeDraftInput, buildPayload, validateSourceUrl,
  MAX_SOURCE_URL_LENGTH,
  BASELINE_BLOCKED_TERMS,
  initOfficialSchema,
} from '../src/official/index.js';
import * as store from '../src/official/store.js';

const FIXED_MS = Date.parse('2026-12-17T10:00:00+08:00');
let clock = FIXED_MS;
const now = () => clock;
const isoNow = () => new Date(clock).toISOString();

const env = {
  XIAN_GUANJIA_APP_KEY: FAKE_TEST_APP_KEY,
  XIAN_GUANJIA_APP_SECRET: FAKE_TEST_APP_SECRET,
};
const fake = createOfficialFakeUpstream({ now });
const svc = createOfficialService({ env, fetchImpl: fake.fetchImpl, now });
const db = getDb();

const CALL = (substr) => fake.state.calls.filter((c) => c.path.includes(substr)).length;

function baseDraft(overrides = {}) {
  return {
    title: '示例商品 iPhone 保护壳',
    content: '这是一段用于测试的商品描述文本，内容合规且有五个字符以上。',
    shop_user_name: 'demo_shop',
    channel_cat_id: 'e11455b218c06e7ae10cfa39bf43dc0f',
    item_biz_type: 2,
    sp_biz_type: 2,
    stuff_status: 99,
    express_way: 1,
    province: 110000,
    city: 110100,
    district: 110101,
    outer_id: 'TEST-OUTER-001',
    express_fee: 0,
    service_support: 'SDR',
    images: ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/b.jpg'],
    channel_pv: [{ property_id: 'p1', property_name: '品牌', value_id: 'v1', value_name: '无品牌' }],
    sku_items: [
      { sku_text: '颜色:黑色;内存:128G', price_cents: 199900, stock: 3, outer_id: 'SKU-A' },
      { sku_text: '颜色:白色;内存:256G', price_cents: 259900, stock: 2, outer_id: 'SKU-B' },
    ],
    ...overrides,
  };
}
function singleDraft(overrides = {}) {
  return baseDraft({
    outer_id: 'TEST-OUTER-SINGLE',
    sku_items: [],
    price_cents: 5900,
    stock: 3,
    ...overrides,
  });
}
function issuePaths(result) {
  return result.issues.map((i) => `${i.path}:${i.code}`);
}
async function expectError(fn, code, httpStatus) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected OfficialError ${code} but call resolved`);
  assert.equal(caught.name, 'OfficialError', `unexpected error: ${caught && caught.stack}`);
  assert.equal(caught.code, code, `code mismatch: ${caught.message}`);
  if (httpStatus !== undefined) assert.equal(caught.httpStatus, httpStatus);
  return caught;
}
function dumpOfficialTables() {
  const tables = ['official_settings', 'official_shops', 'official_sku_drafts', 'official_orders',
    'official_fulfillments', 'official_order_cards_cache', 'official_audit', 'official_sync_state'];
  return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).join('\n');
}
function makeRemoteOrder(no, overrides = {}) {
  const g = overrides.goods || {};
  return {
    order_no: no,
    order_type: 1,
    order_status: 12,
    order_time: Math.floor(FIXED_MS / 1000) - 1800,
    total_amount: 2000,
    pay_amount: 2000,
    pay_time: Math.floor(FIXED_MS / 1000) - 1790,
    pay_no: `PAYNO-SECRET-${no}`,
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
    express_code: '',
    express_name: '',
    express_fee: 0,
    consign_time: 0,
    consign_type: 0,
    confirm_time: 0,
    cancel_reason: '',
    cancel_time: 0,
    create_time: Math.floor(FIXED_MS / 1000) - 1810,
    update_time: Math.floor(FIXED_MS / 1000) - 1800,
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
      price: 2000,
      product_id: 430000000000901,
      item_id: 710000000901,
      outer_id: `ORD-${no}`,
      sku_id: 0,
      sku_outer_id: '',
      sku_text: '规格:标准',
      title: `示例订单商品 ${no}`,
      images: ['https://cdn.example.test/order.jpg'],
      service_support: '',
      ...g,
    },
    is_privacy: false,
    ...overrides,
  };
}

let publishUsedBeforeCaps = 0;
let gateDraftId = null;
let publishedDraftId = null;
let publishedProductId = null;
let capDraftIdForLater = null;
let pendingGateId = null;
const serverCtx = {};
const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');

test('Official Channel Console backend suite', async (t) => {
  t.after(async () => {
    if (serverCtx.dashboard) { try { await serverCtx.dashboard.close(); } catch {} }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  await t.test('client: documented signature example matches', () => {
    const docExampleSecret = ['o9wl81dn', 'cmvby3ij', 'pq7eur45', '6zhgtaxs'].join('');
    const sig = signBody('{"product_id":"219530767978565"}', {
      appKey: '203413189371893',
      appSecret: docExampleSecret,
      timestamp: 1636087298,
    });
    assert.equal(sig.bodyMd5, '2608f2139cca8755cabf25209251e549');
    assert.equal(sig.sign, 'c26c8a48809141f3dd80bd9b9ddb41ea');
  });

  await t.test('client: redactForAudit strips secrets/card/PII, maskCards hides raw values', () => {
    const raw = {
      appSecret: 'SUPERSECRET',
      appid: '203413189371893',
      sign: 'abc123sign',
      nested: { card_pwd: 'PWD123', card_no: 'CARD9999', receiver_mobile: '13800138000', receiver_name: '张三', address: '某地址', pay_no: 'PAY1', buyer_eid: 'EID1' },
      safe: 'keep me',
      list: [{ token: 'TOKENVAL-XYZ', note: 'hello' }],
      url: 'https://open.goofish.pro/api/open/product/detail?appid=203413189371893&timestamp=1&sign=deadbeef',
      text: '联系我 13800138000 谢谢',
    };
    const out = redactForAudit(raw);
    const s = JSON.stringify(out);
    for (const bad of ['SUPERSECRET', '203413189371893', 'abc123sign', 'PWD123', 'CARD9999', '13800138000', '张三', '某地址', 'PAY1', 'EID1', 'TOKENVAL-XYZ', 'deadbeef']) {
      assert.ok(!s.includes(bad), `redacted output leaked ${bad}: ${s}`);
    }
    assert.equal(out.safe, 'keep me');
    assert.equal(out.nested.card_pwd, '[REDACTED]');
    assert.ok(out.url.includes('[REDACTED]') && !out.url.includes('sign='));
    assert.ok(raw.appSecret === 'SUPERSECRET', 'input must not be mutated');

    const masked = maskCards([
      { card_no: 'CARD-DEMO-202612170001', card_pwd: 'SECRET-PWD-DEMO-001', sold_type: 11 },
      { card_no: 'AB12', card_pwd: 'x', sold_type: 22 },
    ]);
    assert.equal(masked.count, 2);
    assert.equal(masked.items[0].card_no_masked, '***0001');
    assert.equal(masked.items[0].card_pwd_masked, '***');
    assert.equal(masked.items[0].sold_type_label, '自动发货');
    assert.equal(masked.items[1].card_no_masked, '***AB12');
    assert.ok(!JSON.stringify(masked).includes('SECRET-PWD'));
  });

  await t.test('validation: valid multi-SKU draft passes; derived base + payload shape', () => {
    const d = baseDraft();
    const res = validateDraft(d);
    assert.equal(res.passed, true, JSON.stringify(res.issues));
    assert.equal(res.issues.length, 0);
    assert.equal(res.derived.price_cents, 199900);
    assert.equal(res.derived.stock, 5);
    const p = res.payload;
    assert.equal(p.price, 199900);
    assert.equal(p.stock, 5);
    assert.equal(p.express_way, undefined, 'express_way must not be top-level');
    assert.equal(p.publish_shop.length, 1);
    assert.equal(p.publish_shop[0].express_way, 1);
    assert.equal(p.publish_shop[0].user_name, 'demo_shop');
    assert.equal(p.publish_shop[0].province, 110000);
    assert.equal(p.sku_items.length, 2);
    assert.deepEqual(p.sku_items[0], { sku_text: '颜色:黑色;内存:128G', price: 199900, stock: 3, outer_id: 'SKU-A' });
    assert.equal(p.outer_id, 'TEST-OUTER-001');
    assert.equal(p.channel_pv.length, 1);
    // empty channel_pv / outer_id are omitted
    const noOptional = validateDraft(baseDraft({ channel_pv: [], outer_id: '' }));
    assert.equal(noOptional.passed, true);
    assert.equal(noOptional.payload.channel_pv, undefined);
    assert.equal(noOptional.payload.outer_id, undefined);
  });

  await t.test('validation: single-spec (0 SKU rows) valid; exactly 1 row invalid', () => {
    const single = validateDraft(singleDraft());
    assert.equal(single.passed, true, JSON.stringify(single.issues));
    assert.equal(single.derived.price_cents, 5900);
    assert.equal(single.derived.stock, 3);
    assert.equal(single.payload.sku_items, undefined);
    assert.equal(single.payload.price, 5900);

    const one = validateDraft(baseDraft({ sku_items: [baseDraft().sku_items[0]] }));
    assert.equal(one.passed, false);
    assert.ok(issuePaths(one).includes('sku_items:sku_count_invalid'));
  });

  await t.test('validation: original SKU source_url is optional, strict http(s), internal-only', () => {
    const good = 'https://www.goofish.com/item?id=1234567890123';
    const ok = validateDraft(baseDraft({ source_url: `  ${good}  ` }));
    assert.equal(ok.passed, true, JSON.stringify(ok.issues));
    assert.ok(!issuePaths(ok).some((p) => p.startsWith('source_url:')));
    assert.ok(!JSON.stringify(ok.payload).includes('goofish.com'), 'source_url must not be sent upstream');
    const normalized = normalizeDraftInput({ ...baseDraft(), source_url: `  ${good}  ` });
    assert.equal(normalized.source_url, good);
    assert.ok(!JSON.stringify(buildPayload(normalized, ok.derived)).includes('goofish.com'));

    const bad = [
      ['javascript:alert(1)', 'source_url_protocol'],
      ['file:///etc/passwd', 'source_url_protocol'],
      ['not-a-url', 'source_url_invalid'],
      ['http://localhost:3000/item', 'source_url_private_host'],
      ['http://127.0.0.1/item', 'source_url_private_host'],
      ['https://user:pass@example.com/item', 'source_url_credentials'],
      ['https://example.com/' + 'a'.repeat(MAX_SOURCE_URL_LENGTH), 'source_url_too_long'],
    ];
    for (const [value, code] of bad) {
      const r = validateDraft(baseDraft({ source_url: value }));
      assert.equal(r.passed, false, `expected rejected source_url: ${value.slice(0, 60)}`);
      assert.ok(issuePaths(r).includes(`source_url:${code}`), `expected ${code}, got ${issuePaths(r)}`);
    }
    assert.equal(validateDraft(baseDraft({ source_url: '' })).passed, true);
    assert.equal(validateSourceUrl(123).ok, false);
    // A source link containing http(s)/域名字样 is allowed locally; payload still excludes it.
    assert.equal(validateDraft(baseDraft({ source_url: good })).passed, true);
  });

  await t.test('validation: external links/contacts blocked (baseline + custom terms)', () => {
    for (const [pathName, patch] of [
      ['content', { content: '描述里带 https://evil.example/x 的站外链接' }],
      ['title', { title: '加我微信拿优惠商品' }],
      ['sku', { sku_items: [{ sku_text: '颜色:黑色;备注:vx123', price_cents: 100, stock: 1 }, { sku_text: '颜色:白色;内存:256G', price_cents: 200, stock: 1 }] }],
      ['outer', { outer_id: 'WWW.EVIL.COM' }],
    ]) {
      const res = validateDraft(baseDraft(patch));
      assert.equal(res.passed, false, `expected blocked for ${pathName}`);
      assert.ok(res.issues.some((i) => i.code === 'blocked_term'), `missing blocked_term for ${pathName}: ${issuePaths(res)}`);
    }
    const custom = validateDraft(baseDraft({ content: '描述里包含特殊暗号小蓝鸟，这是测试文本。' }), { blockedTerms: ['小蓝鸟'] });
    assert.equal(custom.passed, false);
    assert.ok(issuePaths(custom).some((p) => p.startsWith('content:blocked_term')));
    assert.ok(BASELINE_BLOCKED_TERMS.includes('微信'));
  });

  await t.test('validation: HTML blocked; bad title/description lengths blocked', () => {
    const html = validateDraft(baseDraft({ content: '描述里带 <script>alert(1)</script> 标签' }));
    assert.equal(html.passed, false);
    assert.ok(issuePaths(html).includes('content:content_html'));

    const longTitle = validateDraft(baseDraft({ title: '中'.repeat(31) })); // 62 weighted
    assert.equal(longTitle.passed, false);
    assert.ok(issuePaths(longTitle).includes('title:title_length'));

    const wsTitle = validateDraft(baseDraft({ title: ' 前后有空格 ' }));
    assert.equal(wsTitle.passed, false);
    assert.ok(issuePaths(wsTitle).includes('title:title_whitespace'));

    const shortContent = validateDraft(baseDraft({ content: '太短' }));
    assert.equal(shortContent.passed, false);
    assert.ok(issuePaths(shortContent).includes('content:content_length'));

    const longContent = validateDraft(baseDraft({ content: 'a'.repeat(5001) }));
    assert.equal(longContent.passed, false);
    assert.ok(issuePaths(longContent).includes('content:content_length'));
  });

  await t.test('validation: SKU text format / duplicate / bounds', () => {
    const badFormat = validateDraft(baseDraft({ sku_items: [
      { sku_text: '颜色黑色', price_cents: 100, stock: 1 },
      { sku_text: '颜色:白色', price_cents: 100, stock: 1 },
    ] }));
    assert.equal(badFormat.passed, false);
    assert.ok(issuePaths(badFormat).includes('sku_items[0].sku_text:sku_text_format'));

    const longName = validateDraft(baseDraft({ sku_items: [
      { sku_text: '五个字规格名:黑色', price_cents: 100, stock: 1 },
      { sku_text: '颜色:白色', price_cents: 100, stock: 1 },
    ] }));
    assert.equal(longName.passed, false);
    assert.ok(longName.issues.some((i) => i.code === 'sku_text_format'));

    const longValue = validateDraft(baseDraft({ sku_items: [
      { sku_text: `颜色:${'值'.repeat(21)}`, price_cents: 100, stock: 1 },
      { sku_text: '颜色:白色', price_cents: 100, stock: 1 },
    ] }));
    assert.equal(longValue.passed, false);

    const dup = validateDraft(baseDraft({ sku_items: [
      { sku_text: '颜色:黑色', price_cents: 100, stock: 1 },
      { sku_text: '颜色:黑色', price_cents: 100, stock: 1 },
    ] }));
    assert.equal(dup.passed, false);
    assert.ok(issuePaths(dup).some((p) => p.endsWith(':sku_text_duplicate')));

    const badPrice = validateDraft(baseDraft({ sku_items: [
      { sku_text: '颜色:黑色', price_cents: 0, stock: 1 },
      { sku_text: '颜色:白色', price_cents: 100, stock: 1 },
    ] }));
    assert.equal(badPrice.passed, false);
    assert.ok(issuePaths(badPrice).includes('sku_items[0].price_cents:sku_price_invalid'));

    const badStock = validateDraft(baseDraft({ sku_items: [
      { sku_text: '颜色:黑色', price_cents: 100, stock: 10000 },
      { sku_text: '颜色:白色', price_cents: 100, stock: 1 },
    ] }));
    assert.equal(badStock.passed, false);
    assert.ok(issuePaths(badStock).includes('sku_items[0].stock:sku_stock_invalid'));

    const zeroSum = validateDraft(baseDraft({ sku_items: [
      { sku_text: '颜色:黑色', price_cents: 100, stock: 0 },
      { sku_text: '颜色:白色', price_cents: 100, stock: 0 },
    ] }));
    assert.equal(zeroSum.passed, false);
    assert.ok(issuePaths(zeroSum).includes('stock:stock_empty'));

    const singleBad = validateDraft(singleDraft({ price_cents: 0, stock: 0 }));
    assert.equal(singleBad.passed, false);
    assert.ok(issuePaths(singleBad).includes('price_cents:price_invalid'));
    assert.ok(issuePaths(singleBad).includes('stock:stock_invalid'));
  });

  await t.test('validation: image rules (local/private/file/data/duplicate/placeholder/count)', () => {
    const cases = [
      [{ images: [] }, 'images:images_required'],
      [{ images: ['http://localhost/a.jpg'] }, 'images[0]:image_private_host'],
      [{ images: ['http://127.0.0.1/a.jpg'] }, 'images[0]:image_private_host'],
      [{ images: ['http://192.168.1.5/a.jpg'] }, 'images[0]:image_private_host'],
      [{ images: ['file:///etc/passwd'] }, 'images[0]:image_protocol'],
      [{ images: ['data:image/png;base64,AAAA'] }, 'images[0]:image_protocol'],
      [{ images: ['https://cdn.example.test/a.jpg', 'https://cdn.example.test/a.jpg'] }, 'images[1]:image_duplicate'],
      [{ images: ['https://cdn.example.test/placeholder.jpg'] }, 'images[0]:image_placeholder'],
      [{ images: Array.from({ length: 31 }, (_, i) => `https://cdn.example.test/${i}.jpg`) }, 'images:images_too_many'],
    ];
    for (const [patch, expected] of cases) {
      const res = validateDraft(baseDraft(patch));
      assert.equal(res.passed, false, `expected invalid for ${expected}`);
      assert.ok(issuePaths(res).includes(expected), `missing ${expected}; got ${issuePaths(res)}`);
    }
  });

  await t.test('validation: enums, region, channel_pv, outer_id', () => {
    assert.equal(validateDraft(baseDraft({ item_biz_type: 999 })).passed, false);
    assert.equal(validateDraft(baseDraft({ sp_biz_type: 4 })).passed, false);
    assert.equal(validateDraft(baseDraft({ stuff_status: 77 })).passed, false);
    assert.equal(validateDraft(baseDraft({ express_way: 4 })).passed, false);
    assert.equal(validateDraft(baseDraft({ express_fee: -1 })).passed, false);
    assert.equal(validateDraft(baseDraft({ province: 0 })).passed, false);
    assert.equal(validateDraft(baseDraft({ shop_user_name: '  ' })).passed, false);
    assert.equal(validateDraft(baseDraft({ channel_cat_id: '' })).passed, false);
    assert.equal(validateDraft(baseDraft({ outer_id: '字'.repeat(33) })).passed, false); // 66 weighted
    assert.equal(validateDraft(baseDraft({ channel_pv: [{ property_id: 'x' }] })).passed, false);
  });

  await t.test('validation: warnings (near-limit title, no channel_pv, express 5+fee, trial shop, card reminder)', () => {
    const res = validateDraft(baseDraft({
      title: '中'.repeat(29), channel_pv: [], express_way: 5, express_fee: 100,
      content: '这是一段包含卡密发货说明的描述文本，用于提醒发货声明。',
    }), { shop: { is_trial: true } });
    assert.equal(res.passed, true, JSON.stringify(res.issues));
    const codes = res.warnings.map((w) => w.code);
    for (const c of ['title_near_limit', 'no_channel_pv', 'express_fee_without_shipping', 'shop_trial', 'card_declaration_reminder']) {
      assert.ok(codes.includes(c), `missing warning ${c}: ${codes}`);
    }
  });

  await t.test('DB: defaults, policy version, credentials gate, settings PATCH + audit', async () => {
    initOfficialSchema(db);
    const o = svc.getOverview();
    assert.equal(o.settings.live_writes_armed, false);
    assert.equal(o.settings.daily_publish_cap, 5);
    assert.equal(o.settings.daily_delivery_cap, 10);
    assert.deepEqual(o.settings.allowed_categories, []);
    assert.equal(o.policy.current_version, '2026-10-07');
    assert.equal(o.policy.acknowledged, false);
    assert.equal(o.credentials.configured, true);
    assert.equal(o.credentials.source, 'env');
    assert.ok(Array.isArray(o.gates));
    for (const code of ['credentials_missing', 'writes_disarmed', 'policy_unacknowledged',
      'partner_authorization_unconfirmed', 'partner_authorization_expired',
      'unknown_fulfillments_pending', 'publish_cap_reached', 'delivery_cap_reached']) {
      assert.ok(o.gates.some((g) => g.code === code), `missing gate ${code}`);
    }
    assert.equal(o.gates.find((g) => g.code === 'writes_disarmed').ok, false);
    assert.equal(o.gates.find((g) => g.code === 'credentials_missing').ok, true);

    // Missing credentials: status + connect/test blocked with no fetch.
    const emptyEnv = {};
    const noCredSvc = createOfficialService({ env: emptyEnv, fetchImpl: fake.fetchImpl, now });
    const noCredOverview = noCredSvc.getOverview();
    assert.equal(noCredOverview.credentials.configured, false);
    assert.deepEqual(noCredOverview.credentials.missing, ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET']);
    assert.equal(noCredOverview.gates.find((g) => g.code === 'credentials_missing').ok, false);
    const beforeCalls = fake.state.calls.length;
    const e412 = await expectError(() => noCredSvc.connectTest(), 'CREDENTIALS_MISSING', 412);
    assert.deepEqual(e412.details.missing, ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET']);
    assert.equal(fake.state.calls.length, beforeCalls, 'no fetch without credentials');

    // PATCH settings: newline strings accepted + audit.
    const patched = svc.patchSettings({
      daily_publish_cap: 100,
      daily_delivery_cap: 100,
      allowed_categories: 'e11455b218c06e7ae10cfa39bf43dc0f\nanother.cat',
      allowed_shops: 'demo_shop\nother_shop',
      blocked_terms: '暗号A\n暗号B',
    });
    assert.equal(patched.settings.daily_publish_cap, 100);
    assert.deepEqual(patched.settings.allowed_categories, ['e11455b218c06e7ae10cfa39bf43dc0f', 'another.cat']);
    assert.deepEqual(patched.settings.allowed_shops, ['demo_shop', 'other_shop']);
    assert.deepEqual(patched.settings.blocked_terms, ['暗号A', '暗号B']);
    assert.ok(patched.changed.includes('daily_publish_cap'));
    const setAudit = svc.auditList({ action: 'settings.update' });
    assert.ok(setAudit.total >= 1);
    assert.equal(setAudit.items[0].mode, 'settings');
    assert.equal(setAudit.items[0].status, 'ok');
    assert.ok(setAudit.items[0].details.changed.daily_publish_cap.after === 100);

    // invalid + no recognized fields
    await expectError(() => Promise.resolve(svc.patchSettings({ daily_publish_cap: -1 })), 'VALIDATION_ERROR', 400);
    await expectError(() => Promise.resolve(svc.patchSettings({ nope: 1 })), 'VALIDATION_ERROR', 400);
  });

  await t.test('DB: arm / policy-ack / partner-ack gates', async () => {
    // arm requires phrase
    const badArm = await expectError(() => Promise.resolve(svc.armWrites({ armed: true, confirmation: 'nope' })), 'CONFIRMATION_REQUIRED', 400);
    assert.equal(badArm.details.expected, 'ARM LIVE WRITES');
    assert.equal(svc.getSettings().settings.live_writes_armed, false);
    svc.armWrites({ armed: true, confirmation: 'ARM LIVE WRITES' });
    assert.equal(svc.getSettings().settings.live_writes_armed, true);
    assert.equal(svc.getOverview().gates.find((g) => g.code === 'writes_disarmed').ok, true);
    // disarm needs no phrase
    svc.armWrites({ armed: false });
    assert.equal(svc.getSettings().settings.live_writes_armed, false);
    svc.armWrites({ armed: true, confirmation: 'ARM LIVE WRITES' });

    // policy ack version + confirmed
    await expectError(() => Promise.resolve(svc.acknowledgePolicy({ version: '2020-01-01', confirmed: true })), 'POLICY_VERSION_MISMATCH', 400);
    await expectError(() => Promise.resolve(svc.acknowledgePolicy({ version: '2026-10-07', confirmed: false })), 'CONFIRMATION_REQUIRED', 400);
    const pol = svc.acknowledgePolicy({ version: '2026-10-07', confirmed: true });
    assert.equal(pol.policy.acknowledged, true);
    assert.equal(pol.settings.policy_ack_version, '2026-10-07');
    assert.ok(pol.settings.policy_ack_at);
    assert.equal(svc.getOverview().gates.find((g) => g.code === 'policy_unacknowledged').ok, true);

    // partner ack: unconfirmed blocks; expired blocks; valid clears gate; clear works
    assert.equal(svc.getOverview().gates.find((g) => g.code === 'partner_authorization_unconfirmed').ok, false);
    svc.acknowledgePartner({ confirmed: true, note: '已核实书面授权', expires_at: '2026-12-01T00:00:00.000Z' });
    const riskExpired = svc.getRisk();
    assert.equal(riskExpired.gates.find((g) => g.code === 'partner_authorization_expired').ok, false);
    assert.ok(riskExpired.blockers.some((b) => b.code === 'partner_authorization_expired'));
    svc.acknowledgePartner({ confirmed: true, note: '已核实书面授权', expires_at: '2027-12-31T00:00:00.000Z' });
    assert.equal(svc.getOverview().gates.find((g) => g.code === 'partner_authorization_expired').ok, true);
    assert.equal(svc.getOverview().gates.find((g) => g.code === 'partner_authorization_unconfirmed').ok, true);
    svc.acknowledgePartner({ confirmed: false });
    assert.equal(svc.getSettings().settings.partner_authorization_confirmed, false);
    await expectError(() => Promise.resolve(svc.acknowledgePartner({ confirmed: true, expires_at: 'not-a-date' })), 'VALIDATION_ERROR', 400);
    svc.acknowledgePartner({ confirmed: true, note: '已核实书面授权', expires_at: '2027-12-31T00:00:00.000Z' });
    assert.equal(svc.getSettings().settings.partner_authorization_confirmed, true);

    // connection.test caches shops (live read)
    const con = await svc.connectTest();
    assert.equal(con.count, 1);
    assert.equal(con.shops[0].user_name, 'demo_shop');
    assert.equal(con.shops[0].is_trial, false);
    assert.ok(con.shops[0].days_left >= 29 && con.shops[0].days_left <= 30);
    assert.equal(con.shops[0].expiring_soon, false);
    assert.ok(svc.getOverview().last_sync.shops_at);
    assert.ok(svc.auditList({ action: 'connection.test' }).total >= 1);
  });

  await t.test('SKU CRUD: create/update/preflight/reset/delete + edit guards', async () => {
    const created = svc.createSku(baseDraft({ outer_id: 'TEST-CRUD-001' }));
    const id = created.sku.id;
    assert.equal(created.sku.status, 'draft');
    assert.equal(created.ops.editable, true);
    assert.equal(created.ops.can_preflight, true);
    assert.equal(created.ops.can_create_live, false);
    assert.equal(created.gates.find((g) => g.code === 'preflight_required').ok, false);
    assert.equal(created.sku.sku_count, 2);
    assert.equal(created.sku.price_cents, 199900);
    assert.equal(created.sku.stock, 5);

    // update -> still draft
    const upd = svc.updateSku(id, { draft: { ...baseDraft({ outer_id: 'TEST-CRUD-001' }), title: '修改后的商品标题' } });
    assert.equal(upd.sku.title, '修改后的商品标题');
    assert.equal(upd.sku.status, 'draft');

    // create-live before preflight -> state conflict, no fetch
    const before = CALL('/api/open/product/create');
    await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'STATE_CONFLICT', 409);
    assert.equal(CALL('/api/open/product/create'), before);

    // preflight passes, persists
    const pf = svc.preflightSku(id);
    assert.equal(pf.passed, true, JSON.stringify(pf.issues));
    assert.equal(pf.sku.status, 'preflight_passed');
    assert.equal(pf.sku.preflight_passed, true);
    assert.equal(pf.derived.price_cents, 199900);
    assert.equal(pf.payload.publish_shop[0].express_way, 1);
    assert.ok(pf.preflight.checked_at);
    assert.equal(pf.ops.can_create_live, true);

    // editing after preflight resets to draft + invalidates preflight
    const reset = svc.updateSku(id, { ...baseDraft({ outer_id: 'TEST-CRUD-001' }), title: '再次修改后的商品标题' });
    assert.equal(reset.sku.status, 'draft');
    assert.equal(reset.preflight, null);
    assert.ok(svc.auditList({ action: 'sku.preflight' }).total >= 1);
    const pf2 = svc.preflightSku(id);
    assert.equal(pf2.passed, true);

    // delete a pristine draft works + audited
    const temp = svc.createSku(baseDraft({ outer_id: 'TEST-CRUD-DEL' }));
    const del = svc.deleteSku(temp.sku.id);
    assert.equal(del.deleted, true);
    assert.equal(svc.auditList({ action: 'sku.delete' }).items.some((r) => r.entity_id === temp.sku.id), true);
    await expectError(() => Promise.resolve(svc.getSku(temp.sku.id)), 'NOT_FOUND', 404);

    // keep this preflight-passed draft for gate tests
    gateDraftId = id;
  });

  await t.test('SKU CRUD: source_url persists locally through create/update, clears, never in payload', () => {
    const src = 'https://www.goofish.com/item?id=710000000777';
    const created = svc.createSku(baseDraft({ outer_id: 'TEST-SOURCE-URL-001', source_url: src }));
    assert.equal(created.sku.source_url, src);
    assert.equal(svc.getSku(created.sku.id).sku.source_url, src);
    assert.equal(svc.listSkus({}).items.find((it) => it.id === created.sku.id).source_url, src);
    const pf = svc.preflightSku(created.sku.id);
    assert.equal(pf.passed, true, JSON.stringify(pf.issues));
    assert.ok(!JSON.stringify(pf.payload).includes('goofish.com'));
    const upd = svc.updateSku(created.sku.id, { ...baseDraft({ outer_id: 'TEST-SOURCE-URL-001' }), source_url: '' });
    assert.equal(upd.sku.source_url, '');
    assert.equal(svc.getSku(created.sku.id).sku.source_url, '');
    svc.deleteSku(created.sku.id);
  });

  await t.test('gates: credentials, disarmed, policy stale, partner, allowlists, preflight block live create (no fetch)', async () => {
    const id = gateDraftId;
    const before = CALL('/api/open/product/create');

    // missing credentials
    const savedKey = env.XIAN_GUANJIA_APP_KEY;
    const savedSecret = env.XIAN_GUANJIA_APP_SECRET;
    delete env.XIAN_GUANJIA_APP_KEY;
    delete env.XIAN_GUANJIA_APP_SECRET;
    try {
      // live writes report missing credentials as a gate blocker (403 GATE_BLOCKED with credentials_missing)
      const err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
      assert.ok(err.details.blockers.some((b) => b.code === 'credentials_missing'));
      assert.equal(err.details.gates.find((g) => g.code === 'credentials_missing').ok, false);
      assert.equal(CALL('/api/open/product/create'), before);
      assert.equal(svc.getSku(id).sku.status, 'preflight_passed');
      // live reads without credentials return 412 CREDENTIALS_MISSING and never fetch
      const recErr = await expectError(() => svc.reconcileSku(id), 'CREDENTIALS_MISSING', 412);
      assert.deepEqual(recErr.details.missing, ['XIAN_GUANJIA_APP_KEY', 'XIAN_GUANJIA_APP_SECRET']);
      assert.equal(CALL('/api/open/product/detail'), 0);
      // preview/order read gates expose credentials_missing as blocker too (tested later)
    } finally {
      env.XIAN_GUANJIA_APP_KEY = savedKey;
      env.XIAN_GUANJIA_APP_SECRET = savedSecret;
    }

    // disarmed
    svc.armWrites({ armed: false });
    let err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'writes_disarmed'));
    assert.equal(CALL('/api/open/product/create'), before);
    svc.armWrites({ armed: true, confirmation: 'ARM LIVE WRITES' });

    // policy stale
    store.updateSettingsRow(db, { policy_ack_version: '2020-01-01' });
    const staleGate = svc.getSku(id).gates.find((g) => g.code === 'policy_unacknowledged');
    assert.equal(staleGate.ok, false);
    assert.ok(staleGate.message.includes('过期'));
    err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'policy_unacknowledged'));
    assert.equal(CALL('/api/open/product/create'), before);
    svc.acknowledgePolicy({ version: '2026-10-07', confirmed: true });

    // partner missing / expired
    svc.acknowledgePartner({ confirmed: false });
    err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'partner_authorization_unconfirmed'));
    svc.acknowledgePartner({ confirmed: true, expires_at: '2026-12-01T00:00:00.000Z' });
    err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'partner_authorization_expired'));
    svc.acknowledgePartner({ confirmed: true, expires_at: '2027-12-31T00:00:00.000Z' });
    assert.equal(CALL('/api/open/product/create'), before);

    // category allowlist
    svc.patchSettings({ allowed_categories: ['some-other-category'] });
    err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'category_not_allowlisted'));
    svc.patchSettings({ allowed_categories: ['e11455b218c06e7ae10cfa39bf43dc0f', 'another.cat'] });

    // shop allowlist
    svc.patchSettings({ allowed_shops: ['other_shop'] });
    err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'shop_not_allowlisted'));
    svc.patchSettings({ allowed_shops: ['demo_shop', 'other_shop'] });

    // confirmation phrase
    err = await expectError(() => svc.createSkuLive(id, { confirmation: 'WRONG' }), 'CONFIRMATION_REQUIRED', 400);
    assert.equal(err.details.expected, 'LIVE_CREATE');
    assert.equal(CALL('/api/open/product/create'), before);

    // preflight_required gate is visible for a fresh draft
    const pending = svc.createSku(baseDraft({ outer_id: 'TEST-PENDING-1' }));
    pendingGateId = pending.sku.id;
    const det = svc.getSku(pendingGateId);
    assert.equal(det.gates.find((g) => g.code === 'preflight_required').ok, false);
    assert.equal(det.ops.can_create_live, false);

    // all gates now pass for gateDraftId
    const ready = svc.getSku(id);
    assert.equal(ready.ops.can_create_live, true, JSON.stringify(ready.ops.create_blockers));
    assert.equal(fake.state.signFailures, 0);
  });

  await t.test('SKU live happy path: create → created → publish → reconcile → published', async () => {
    const id = gateDraftId;
    const created = await svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' });
    assert.equal(created.status, 'created');
    assert.equal(created.remote_product_status, 21);
    assert.ok(created.remote_product_id);
    const pid = created.remote_product_id;
    assert.equal(created.operation_id.length > 10, true);
    assert.equal(created.sku.status, 'created');
    assert.equal(created.sku.live_operation_id, created.operation_id);

    // the fake verified the signature & recorded the exact create payload
    const createCalls = fake.callsFor('/api/open/product/create');
    const lastCall = createCalls[createCalls.length - 1];
    assert.equal(lastCall.body.publish_shop[0].express_way, 1);
    assert.equal(lastCall.body.express_way, undefined);
    assert.equal(lastCall.body.price, 199900);
    assert.equal(lastCall.body.stock, 5);
    assert.equal(lastCall.body.sku_items.length, 2);
    assert.equal(lastCall.body.outer_id, 'TEST-CRUD-001');
    assert.equal(fake.state.signFailures, 0);

    const createAudit = svc.auditList({ action: 'sku.create', status: 'ok' }).items[0];
    assert.equal(createAudit.mode, 'live_write');
    assert.ok(createAudit.duration_ms >= 0);
    assert.equal(createAudit.details.remote_product_id, pid);
    assert.equal(createAudit.details.payload.publish_shop[0].express_way, 1);

    // edit/delete blocked once live
    await expectError(() => Promise.resolve(svc.updateSku(id, baseDraft())), 'STATE_CONFLICT', 409);
    await expectError(() => Promise.resolve(svc.deleteSku(id)), 'STATE_CONFLICT', 409);
    assert.ok(svc.auditList({ action: 'sku.delete', status: 'blocked' }).total >= 1);

    // second create from created blocked, no fetch
    const beforeCreate = CALL('/api/open/product/create');
    await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'STATE_CONFLICT', 409);
    assert.equal(CALL('/api/open/product/create'), beforeCreate);

    // publish
    const pub = await svc.publishSkuLive(id, { confirmation: 'LIVE_PUBLISH' });
    assert.equal(pub.status, 'publishing');
    assert.equal(pub.remote_product_id, pid);
    assert.equal(pub.sku.status, 'publishing');
    const pubCall = fake.callsFor('/api/open/product/publish').at(-1);
    assert.deepEqual(pubCall.body, { product_id: pid, user_name: ['demo_shop'] });
    assert.equal(svc.auditList({ action: 'sku.publish', status: 'ok' }).total, 1);

    // publish again while publishing → conflict, no second call
    const beforePub = CALL('/api/open/product/publish');
    await expectError(() => svc.publishSkuLive(id, { confirmation: 'LIVE_PUBLISH' }), 'STATE_CONFLICT', 409);
    assert.equal(CALL('/api/open/product/publish'), beforePub);

    // reconcile: remote product_status=22 + matching title/price/stock/SKU count -> published
    const rec = await svc.reconcileSku(id);
    assert.equal(rec.status, 'published');
    assert.equal(rec.remote_product_status, 22);
    assert.equal(rec.matched, true);
    assert.deepEqual(rec.diffs, []);
    assert.equal(rec.remote.product_id, pid);
    assert.equal(rec.remote.sku_count, 2);
    assert.equal(rec.sku.status, 'published');
    assert.equal(rec.ops.can_publish_live, false);
    const recAudit = svc.auditList({ action: 'sku.reconcile', status: 'ok' }).items[0];
    assert.equal(recAudit.mode, 'live_read');
    assert.equal(recAudit.details.remote_product_status, 22);

    publishedDraftId = id;
    publishedProductId = pid;
  });

  await t.test('SKU reconcile: mismatch diffs, needs_attention, then back to published', async () => {
    const pid = publishedProductId;
    const id = publishedDraftId;
    const product = fake.state.products.get(String(pid));
    const origPrice = product.price;
    const origStatus = product.product_status;

    product.price = origPrice + 100;
    let rec = await svc.reconcileSku(id);
    assert.equal(rec.status, 'mismatch');
    assert.equal(rec.matched, false);
    assert.equal(rec.diffs.length, 1);
    assert.deepEqual(rec.diffs[0], { field: 'price_cents', expected: 199900, actual: origPrice + 100 });
    assert.equal(rec.remote_product_status, 22);

    product.price = origPrice;
    product.product_status = 31; // offline -> needs attention (no diffs)
    rec = await svc.reconcileSku(id);
    assert.equal(rec.status, 'needs_attention');
    assert.equal(rec.remote_product_status, 31);
    assert.equal(rec.diffs.length, 0);

    product.product_status = origStatus;
    rec = await svc.reconcileSku(id);
    assert.equal(rec.status, 'published');
    assert.equal(rec.matched, true);
    // no publish/create fetch happened during reconcile
    assert.equal(CALL('/api/open/product/create') > 0, true);
  });

  await t.test('SKU unknown create (timeout after commit): create_unknown → second create blocked → reconcile by outer_id → publish', async () => {
    const draft = svc.createSku(baseDraft({ outer_id: 'TEST-UNKNOWN-001' }));
    const id = draft.sku.id;
    svc.preflightSku(id);
    assert.equal(svc.getSku(id).status, 'preflight_passed');

    fake.failNext('/api/open/product/create', 'timeout_after');
    const err = await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'UPSTREAM_UNKNOWN', 504);
    assert.equal(err.details.state, 'create_unknown');
    const afterUnknown = svc.getSku(id);
    assert.equal(afterUnknown.sku.status, 'create_unknown');
    assert.ok(afterUnknown.sku.last_error);
    assert.equal(afterUnknown.ops.can_create_live, false);
    assert.equal(afterUnknown.ops.can_reconcile, true);
    const unkAudit = svc.auditList({ action: 'sku.create', status: 'unknown' }).items[0];
    assert.equal(unkAudit.mode, 'live_write');
    assert.equal(unkAudit.details.state, 'create_unknown');

    // the fake actually committed the product before timing out — as a real lost response would
    const remote = [...fake.state.products.values()].find((p) => p.outer_id === 'TEST-UNKNOWN-001');
    assert.ok(remote, 'fake should have committed product despite timeout');

    // second create is blocked and must NOT call upstream again
    const before = CALL('/api/open/product/create');
    await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'STATE_CONFLICT', 409);
    assert.equal(CALL('/api/open/product/create'), before);

    // reconcile by outer_id among recent products -> created (continue at publish)
    const rec = await svc.reconcileSku(id);
    assert.equal(rec.status, 'created');
    assert.equal(rec.remote_product_id, remote.product_id);
    assert.equal(rec.reconciled_by, 'outer_id');
    assert.equal(rec.remote_product_status, 21);
    assert.equal(rec.ops.can_publish_live, true);
    assert.ok(svc.auditList({ action: 'sku.reconcile', status: 'ok' }).items[0].details.reconciled_by === 'outer_id');

    const pub = await svc.publishSkuLive(id, { confirmation: 'LIVE_PUBLISH' });
    assert.equal(pub.status, 'publishing');
    const rec2 = await svc.reconcileSku(id);
    assert.equal(rec2.status, 'published');
  });

  await t.test('SKU unknown create (no remote product): reconcile finds nothing, state stays create_unknown; delete blocked', async () => {
    const draft = svc.createSku(baseDraft({ outer_id: 'TEST-UNKNOWN-MISSING-002' }));
    const id = draft.sku.id;
    svc.preflightSku(id);
    fake.failNext('/api/open/product/create', 'timeout');
    await expectError(() => svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }), 'UPSTREAM_UNKNOWN', 504);
    assert.equal(svc.getSku(id).status, 'create_unknown');

    const err = await expectError(() => svc.reconcileSku(id), 'PRODUCT_NOT_FOUND', 404);
    assert.equal(err.details.state, 'create_unknown');
    assert.equal(svc.getSku(id).status, 'create_unknown');
    // reconcile is read-only: no create call happened
    const createCallsForThis = fake.callsFor('/api/open/product/create').filter((c) => c.body.outer_id === 'TEST-UNKNOWN-MISSING-002');
    assert.equal(createCallsForThis.length, 1);
    // delete must stay blocked while unknown
    await expectError(() => Promise.resolve(svc.deleteSku(id)), 'STATE_CONFLICT', 409);
    assert.equal(svc.getSku(id).ops.can_delete, false);
  });

  await t.test('SKU single-spec flow: no sku list call, reconcile to published', async () => {
    const draft = svc.createSku(singleDraft({ outer_id: 'TEST-SINGLE-001' }));
    const id = draft.sku.id;
    const pf = svc.preflightSku(id);
    assert.equal(pf.passed, true, JSON.stringify(pf.issues));
    assert.equal(pf.derived.price_cents, 5900);
    const created = await svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' });
    assert.equal(created.status, 'created');
    const skuListBefore = CALL('/api/open/product/sku/list');
    await svc.publishSkuLive(id, { confirmation: 'LIVE_PUBLISH' });
    const rec = await svc.reconcileSku(id);
    assert.equal(rec.status, 'published');
    assert.equal(rec.matched, true);
    assert.equal(rec.remote.sku_count, 0);
    assert.equal(CALL('/api/open/product/sku/list'), skuListBefore, 'single-spec reconcile must not call sku/list');
  });

  await t.test('SKU concurrency: simultaneous create-live calls produce exactly one create', async () => {
    const draft = svc.createSku(baseDraft({ outer_id: 'TEST-CONCURRENT-001', title: '并发测试商品标题' }));
    const id = draft.sku.id;
    svc.preflightSku(id);
    const before = CALL('/api/open/product/create');
    fake.state.delayMs = 40;
    let settled;
    try {
      settled = await Promise.allSettled([
        svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }),
        svc.createSkuLive(id, { confirmation: 'LIVE_CREATE' }),
      ]);
    } finally {
      fake.state.delayMs = 0;
    }
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'STATE_CONFLICT');
    assert.equal(CALL('/api/open/product/create') - before, 1, 'exactly one upstream create call');
    assert.equal(svc.getSku(id).status, 'created');
    assert.equal(svc.getSku(id).sku.attempts, undefined);
  });

  await t.test('SKU gates: publish cap reached blocks create without fetch', async () => {
    const used = svc.getOverview().counts.publish_used_today;
    assert.ok(used >= 1, `expected prior creates to count toward cap, got ${used}`);
    publishUsedBeforeCaps = used;
    svc.patchSettings({ daily_publish_cap: used });
    const risk = svc.getRisk();
    assert.equal(risk.gates.find((g) => g.code === 'publish_cap_reached').ok, false);
    const before = CALL('/api/open/product/create');
    // gateDraftId was published; use pending preflight-passed draft created below
    const d = svc.createSku(baseDraft({ outer_id: 'TEST-CAP-001', title: '限额测试商品标题' }));
    const capDraftId = d.sku.id;
    svc.preflightSku(capDraftId);
    const err = await expectError(() => svc.createSkuLive(capDraftId, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'publish_cap_reached'));
    assert.equal(CALL('/api/open/product/create'), before);
    assert.equal(svc.getSku(capDraftId).status, 'preflight_passed');
    svc.patchSettings({ daily_publish_cap: 100 });
    capDraftIdForLater = capDraftId;
  });

  await t.test('Orders: sync caches awaiting order, strips PII, creates fulfillment ready', async () => {
    const res = await svc.syncOrders({ scope: 'awaiting' });
    assert.equal(res.fetched >= 1, true);
    assert.equal(res.created, 1);
    assert.equal(res.fulfillment_created, 1);
    assert.ok(res.synced_at);
    const o = svc.getOverview();
    assert.ok(o.last_sync.orders_at);
    assert.equal(o.counts.orders_ready, 1);
    assert.equal(o.counts.unknown_fulfillments, 0);

    const list = svc.listOrders({});
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].order_no, '2226688164543566229');
    assert.equal(list.items[0].state, 'ready');
    assert.equal(list.items[0].fulfillment_state, 'ready');
    assert.equal(list.items[0].order_status, 12);
    assert.equal(list.items[0].pay_amount_cents, 16000);
    assert.equal(list.items[0].title, '示例虚拟商品 100 元');
    assert.equal(list.items[0].buyer_nick, null);
    assert.equal(String(list.items[0].item_id), '710000000001');
    assert.equal(String(svc.getOrderDetail('2226688164543566229').order.item_id), '710000000001');

    // PII / raw upstream secrets must not have been persisted
    const orderRow = JSON.stringify(db.prepare('SELECT * FROM official_orders').all());
    for (const bad of ['13800138000', '张三', '桂庙新村', 'PAYNO-SECRET-0001', 'BUYER-EID-SECRET', 'SELLER-EID-SECRET', '示例买家昵称']) {
      assert.ok(!orderRow.includes(bad), `order cache leaked ${bad}`);
    }
    assert.ok(!orderRow.includes('receiver'));
    const summary = JSON.parse(db.prepare('SELECT raw_summary_json FROM official_orders WHERE order_no = ?').get('2226688164543566229').raw_summary_json);
    assert.equal(summary.goods.item_id, '710000000001');

    // filters
    assert.equal(svc.listOrders({ status: 'ready' }).total, 1);
    assert.equal(svc.listOrders({ status: 'waiting_verify' }).total, 0);
    assert.equal(svc.listOrders({ q: '示例虚拟' }).total, 1);
    assert.equal(svc.listOrders({ q: 'none-such-order' }).total, 0);
    assert.ok(svc.auditList({ action: 'order.sync', status: 'ok' }).total >= 1);
  });

  await t.test('schema: additive migration adds official_orders.item_id to a legacy DB', () => {
    const legacy = new DatabaseSync(':memory:');
    try {
      legacy.exec(`CREATE TABLE official_orders (
        order_no TEXT PRIMARY KEY, authorize_id TEXT, order_status INTEGER, refund_status INTEGER,
        pay_amount_cents INTEGER, order_time INTEGER, title TEXT, sku_text TEXT, sku_id TEXT,
        product_id TEXT, quantity INTEGER, buyer_nick TEXT, synced_at TEXT, raw_summary_json TEXT
      )`);
      legacy.prepare(`INSERT INTO official_orders
        (order_no, order_status, refund_status, pay_amount_cents, order_time, title, quantity, synced_at)
        VALUES ('LEGACY-ORDER-1', 12, 0, 9900, 1, '旧库订单', 1, '2026-12-17T00:00:00.000Z')`).run();
      store.initOfficialSchema(legacy);
      const cols = legacy.prepare("PRAGMA table_info('official_orders')").all().map((c) => c.name);
      assert.ok(cols.includes('item_id'));
      const row = store.getOrderRow(legacy, 'LEGACY-ORDER-1');
      assert.equal(row.title, '旧库订单');
      assert.equal(row.item_id, null);
      legacy.prepare("UPDATE official_orders SET item_id = '710000000555' WHERE order_no = 'LEGACY-ORDER-1'").run();
      assert.equal(String(store.getOrderRow(legacy, 'LEGACY-ORDER-1').item_id), '710000000555');
    } finally {
      legacy.close();
    }
  });

  await t.test('Orders: preview is local-only (audited) and blocks when gates are off', async () => {
    const no = '2226688164543566229';
    await expectError(() => Promise.resolve(svc.previewOrder(no, { send_way: 3 })), 'VALIDATION_ERROR', 400);

    const callsBefore = fake.state.calls.length;
    // disarmed
    svc.armWrites({ armed: false });
    let prev = svc.previewOrder(no, { send_way: 2 });
    assert.equal(prev.allowed, false);
    assert.ok(prev.blockers.some((b) => b.code === 'writes_disarmed'));
    assert.equal(prev.confirmation_token, 'LIVE_SEND');
    assert.equal(prev.planned_request.live, false);
    assert.deepEqual(prev.planned_request.body, { order_no: no, send_way: 2 });
    assert.equal(fake.state.calls.length, callsBefore, 'preview must not call upstream');
    // disarmed also blocks the actual send, with no dummy-send fetch
    const dummyBefore = CALL('/api/open/trade/logistics/dummy/send');
    const disarmedErr = await expectError(() => svc.sendOrder(no, { send_way: 2, confirmation: 'LIVE_SEND' }), 'GATE_BLOCKED', 403);
    assert.ok(disarmedErr.details.blockers.some((b) => b.code === 'writes_disarmed'));
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), dummyBefore);
    svc.armWrites({ armed: true, confirmation: 'ARM LIVE WRITES' });

    // missing credentials
    const savedKey = env.XIAN_GUANJIA_APP_KEY;
    delete env.XIAN_GUANJIA_APP_KEY;
    try {
      prev = svc.previewOrder(no, { send_way: 2 });
      assert.ok(prev.blockers.some((b) => b.code === 'credentials_missing'));
      assert.equal(prev.allowed, false);
    } finally { env.XIAN_GUANJIA_APP_KEY = savedKey; }

    // all gates on -> allowed, still no network
    prev = svc.previewOrder(no, { send_way: 2 });
    assert.equal(prev.allowed, true, JSON.stringify(prev.blockers));
    assert.equal(prev.blockers.length, 0);
    assert.ok(prev.warning.includes('发货声明'));
    assert.equal(prev.send_way_label, '发卡密并更新状态');
    assert.equal(fake.state.calls.length, callsBefore);
    const previewAudit = svc.auditList({ action: 'order.preview' });
    assert.ok(previewAudit.total >= 1);
    assert.equal(previewAudit.items[0].mode, 'preview');
    assert.equal(previewAudit.items[0].details.order_no, no);

    // send_way=1 warning
    const prev1 = svc.previewOrder(no, { send_way: 1 });
    assert.ok(prev1.warning.includes('不会发送卡密'));
  });

  await t.test('Orders: send success → accepted; second send 409; reconcile 21 → delivered + masked cards', async () => {
    const no = '2226688164543566229';
    const callsBefore = CALL('/api/open/trade/logistics/dummy/send');
    // confirmation required (no new network call)
    let err = await expectError(() => svc.sendOrder(no, { send_way: 2 }), 'CONFIRMATION_REQUIRED', 400);
    assert.equal(err.details.expected, 'LIVE_SEND');
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), callsBefore);

    const sent = await svc.sendOrder(no, { send_way: 2, confirmation: 'LIVE_SEND' });
    assert.equal(sent.state, 'accepted');
    assert.equal(sent.accepted, true);
    assert.equal(sent.send_way, 2);
    assert.equal(sent.next_step, '读回核对');
    assert.ok(sent.operation_id);
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), callsBefore + 1);
    let detail = svc.getOrderDetail(no);
    assert.equal(detail.state, 'accepted');
    assert.equal(detail.fulfillment.attempts, 1);
    assert.equal(detail.fulfillment.send_way, 2);
    assert.ok(detail.fulfillment.last_accepted_at);
    assert.equal(detail.ops.can_send, false);
    assert.ok(detail.ops.send_blockers.some((b) => b.code === 'order_state_not_sendable'));

    // audit details for order.send contain only order_no + send_way (no secrets/PII)
    const sendAudit = svc.auditList({ action: 'order.send', status: 'ok' }).items[0];
    assert.deepEqual(Object.keys(sendAudit.details).sort(), ['order_no', 'send_way']);
    assert.equal(sendAudit.mode, 'live_write');

    // immediate second send blocked with conflict message mentioning reconcile
    err = await expectError(() => svc.sendOrder(no, { send_way: 2, confirmation: 'LIVE_SEND' }), 'STATE_CONFLICT', 409);
    assert.ok(String(err.message).includes('读回核对'));
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), callsBefore + 1, 'no second dummy send');

    // reconcile: fake status now 21; cards read and masked
    const rec = await svc.reconcileOrder(no);
    assert.equal(rec.state, 'delivered');
    assert.equal(rec.order_status, 21);
    assert.equal(rec.still_awaiting, false);
    assert.equal(rec.cards.count, 2);
    assert.deepEqual(rec.cards.items.map((c) => c.card_no_masked), ['***0001', '***0002']);
    assert.equal(rec.cards.items[0].card_pwd_masked, '***');
    assert.equal(rec.cards.items[0].sold_type, 11);
    assert.equal(rec.cards.items[0].sold_type_label, '自动发货');
    assert.ok(!JSON.stringify(rec.cards).includes('SECRET-PWD-DEMO'));
    assert.ok(rec.note);
    assert.ok(rec.fulfillment.last_reconciled_at);

    detail = svc.getOrderDetail(no);
    assert.equal(detail.state, 'delivered');
    assert.equal(detail.cards.count, 2);
    assert.equal(detail.cards.items.length, 2);
    assert.ok(detail.audit.length >= 2);
    assert.ok(detail.history.some((h) => h.action === 'order.send'));
    assert.equal(detail.ops.can_send, false);
    assert.equal(svc.listOrders({ status: 'delivered' }).total, 1);

    // send again while delivered -> 409
    await expectError(() => svc.sendOrder(no, { send_way: 1, confirmation: 'LIVE_SEND' }), 'STATE_CONFLICT', 409);
    // raw card values never in DB or audit
    const dump = dumpOfficialTables();
    for (const bad of ['SECRET-PWD-DEMO-001', 'SECRET-PWD-DEMO-002', 'CARD-DEMO-202612170001', 'CARD-DEMO-202612170002']) {
      assert.ok(!dump.includes(bad), `raw card leaked into DB: ${bad}`);
    }
  });

  await t.test('Orders: unknown send → unknown; blocks live writes; reconcile still-12 → ready; retry allowed', async () => {
    const no = '2226688164543566230';
    fake.addOrder(makeRemoteOrder(no, { goods: { title: '未知发货测试商品' } }));
    fake.setCards(no, [{ card_no: 'CARD-UNKNOWN-0009', card_pwd: 'PWD-UNKNOWN-SECRET-9', cost: 100, sold_type: 11 }]);
    const sync = await svc.syncOrders({ scope: 'awaiting' });
    assert.equal(sync.fetched, 1);
    assert.equal(sync.created, 1);
    assert.equal(svc.getOrderDetail(no).state, 'ready');

    fake.failNext('/api/open/trade/logistics/dummy/send', 'timeout');
    const beforeDummy = CALL('/api/open/trade/logistics/dummy/send');
    const err = await expectError(() => svc.sendOrder(no, { send_way: 1, confirmation: 'LIVE_SEND' }), 'UPSTREAM_UNKNOWN', 504);
    assert.equal(err.details.state, 'unknown');
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), beforeDummy + 1);
    let detail = svc.getOrderDetail(no);
    assert.equal(detail.state, 'unknown');
    assert.equal(detail.fulfillment.attempts, 1);
    assert.ok(detail.fulfillment.last_error);
    assert.ok(svc.auditList({ action: 'order.send', status: 'unknown' }).total >= 1);

    // immediate retry blocked
    await expectError(() => svc.sendOrder(no, { send_way: 1, confirmation: 'LIVE_SEND' }), 'STATE_CONFLICT', 409);
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), beforeDummy + 1);

    // unknown fulfillment blocks live SKU writes (server-enforced, no fetch)
    assert.equal(svc.getOverview().counts.unknown_fulfillments, 1);
    assert.equal(svc.getSku(capDraftIdForLater).gates.find((g) => g.code === 'unknown_fulfillments_pending').ok, false);
    const beforeCreate = CALL('/api/open/product/create');
    const blocked = await expectError(() => svc.createSkuLive(capDraftIdForLater, { confirmation: 'LIVE_CREATE' }), 'GATE_BLOCKED', 403);
    assert.ok(blocked.details.blockers.some((b) => b.code === 'unknown_fulfillments_pending'));
    assert.equal(CALL('/api/open/product/create'), beforeCreate);
    // preview shows it as a blocker too
    const prev = svc.previewOrder(no, { send_way: 2 });
    assert.ok(prev.blockers.some((b) => b.code === 'unknown_fulfillments_pending'));
    assert.ok(prev.blockers.some((b) => b.code === 'order_state_not_sendable'));

    // reconcile while remote is still 12: unknown -> ready with note "已对账：仍未发货"
    const rec = await svc.reconcileOrder(no);
    assert.equal(rec.state, 'ready');
    assert.equal(rec.still_awaiting, true);
    assert.equal(rec.note, '已对账：仍未发货');
    assert.equal(rec.cards.count, 0);
    assert.equal(svc.getOverview().counts.unknown_fulfillments, 0);
    assert.equal(svc.listOrders({ status: 'waiting_verify' }).total, 0);

    // retry allowed after explicit re-send
    const sent = await svc.sendOrder(no, { send_way: 1, confirmation: 'LIVE_SEND' });
    assert.equal(sent.state, 'accepted');
    assert.equal(svc.getOrderDetail(no).fulfillment.attempts, 2);
    // fake marks 21; reconcile -> delivered, masked card count 1
    const rec2 = await svc.reconcileOrder(no);
    assert.equal(rec2.state, 'delivered');
    assert.equal(rec2.cards.count, 1);
    assert.equal(rec2.cards.items[0].card_no_masked, '***0009');
    assert.ok(!JSON.stringify(rec2.cards).includes('PWD-UNKNOWN-SECRET'));
  });

  await t.test('Orders: explicit upstream error → failed; retry allowed; state conflicts/fresh-read guards', async () => {
    // order 3: explicit dummy send error -> failed -> retry succeeds
    const no3 = '2226688164543566231';
    fake.addOrder(makeRemoteOrder(no3, { goods: { title: '失败重试测试商品' } }));
    await svc.syncOrders({ scope: 'awaiting' });
    fake.failNext('/api/open/trade/logistics/dummy/send', 'error', { code: 500, msg: 'mock send failure' });
    const before = CALL('/api/open/trade/logistics/dummy/send');
    const err = await expectError(() => svc.sendOrder(no3, { send_way: 2, confirmation: 'LIVE_SEND' }), 'UPSTREAM_ERROR', 502);
    assert.equal(err.details.state, 'failed');
    assert.equal(err.details.upstream_code, 500);
    assert.equal(svc.getOrderDetail(no3).state, 'failed');
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), before + 1);
    assert.ok(svc.auditList({ action: 'order.send', status: 'failed' }).total >= 1);
    // failed is retryable (explicit confirmation again)
    const retry = await svc.sendOrder(no3, { send_way: 2, confirmation: 'LIVE_SEND' });
    assert.equal(retry.state, 'accepted');
    const rec3 = await svc.reconcileOrder(no3);
    assert.equal(rec3.state, 'delivered');

    // fresh read non-12: order synced ready, remote becomes 21 before send -> blocked, no dummy send
    const no4 = '2226688164543566232';
    fake.addOrder(makeRemoteOrder(no4, { goods: { title: '新鲜读单测试商品' } }));
    await svc.syncOrders({ scope: 'awaiting' });
    fake.setOrderStatus(no4, 21);
    const before4 = fake.callsFor('/api/open/trade/logistics/dummy/send').filter((c) => c.body.order_no === no4).length;
    const e4 = await expectError(() => svc.sendOrder(no4, { send_way: 1, confirmation: 'LIVE_SEND' }), 'ORDER_NOT_SENDABLE', 409);
    assert.equal(e4.details.state, 'delivered');
    assert.equal(e4.details.sent, false);
    assert.equal(fake.callsFor('/api/open/trade/logistics/dummy/send').filter((c) => c.body.order_no === no4).length, before4, 'no dummy send after fresh read says not 12');
    assert.equal(svc.getOrderDetail(no4).state, 'delivered');
    const freshReadCall = fake.callsFor('/api/open/order/detail').some((c) => c.body.order_no === no4);
    assert.equal(freshReadCall, true);

    // refund != 0 blocks before send (gate), no dummy send
    const no5 = '2226688164543566233';
    fake.addOrder(makeRemoteOrder(no5, { refund_status: 1, goods: { title: '退款订单测试商品' } }));
    await svc.syncOrders({ scope: 'awaiting' });
    const before5 = fake.callsFor('/api/open/trade/logistics/dummy/send').filter((c) => c.body.order_no === no5).length;
    const e5 = await expectError(() => svc.sendOrder(no5, { send_way: 1, confirmation: 'LIVE_SEND' }), 'GATE_BLOCKED', 403);
    assert.ok(e5.details.blockers.some((b) => b.code === 'refund_not_zero'));
    assert.equal(fake.callsFor('/api/open/trade/logistics/dummy/send').filter((c) => c.body.order_no === no5).length, before5);
    assert.equal(svc.getOrderDetail(no5).state, 'ready');

    // order reconcile for non-12/21/22 (23 refunded) -> blocked
    const no6 = '2226688164543566234';
    fake.addOrder(makeRemoteOrder(no6, { order_status: 23, refund_status: 2, goods: { title: '已退款订单测试商品' } }));
    await svc.syncOrders({ scope: 'recent' });
    const rec6 = await svc.reconcileOrder(no6);
    assert.equal(rec6.state, 'blocked');
    assert.equal(rec6.order_status, 23);
    assert.ok(rec6.note && rec6.note.includes('已退款'));
    assert.ok(rec6.fulfillment.last_error);
  });

  await t.test('Orders: daily delivery cap blocks preview/send without fetch; cap gates in risk', async () => {
    const used = svc.getOverview().counts.delivery_used_today;
    assert.ok(used >= 1);
    svc.patchSettings({ daily_delivery_cap: used });
    const r = svc.getRisk();
    assert.equal(r.gates.find((g) => g.code === 'delivery_cap_reached').ok, false);
    assert.ok(r.readiness.delivery_cap.reached);
    const no = '2226688164543566235';
    fake.addOrder(makeRemoteOrder(no, { goods: { title: '履约上限测试商品' } }));
    await svc.syncOrders({ scope: 'awaiting' });
    const prev = svc.previewOrder(no, { send_way: 2 });
    assert.ok(prev.blockers.some((b) => b.code === 'delivery_cap_reached'));
    assert.equal(prev.allowed, false);
    const before = CALL('/api/open/trade/logistics/dummy/send');
    const err = await expectError(() => svc.sendOrder(no, { send_way: 2, confirmation: 'LIVE_SEND' }), 'GATE_BLOCKED', 403);
    assert.ok(err.details.blockers.some((b) => b.code === 'delivery_cap_reached'));
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), before);
    svc.patchSettings({ daily_delivery_cap: 100 });
    // cap 0 also shows both cap gates in risk blockers
    svc.patchSettings({ daily_publish_cap: 0 });
    const r0 = svc.getRisk();
    assert.ok(r0.blockers.some((b) => b.code === 'publish_cap_reached'));
    assert.equal(r0.blockers.every((b) => b.code && b.severity && b.message && b.remedy), true);
    svc.patchSettings({ daily_publish_cap: 100 });
  });

  await t.test('in-flight recovery: sending→unknown, create_submitting→create_unknown, publish_submitting→publishing', async () => {
    // fulfillment sending -> unknown via new service instance (simulated restart)
    const no = '2226688164543566236';
    fake.addOrder(makeRemoteOrder(no, { goods: { title: '恢复测试订单商品' } }));
    await svc.syncOrders({ scope: 'awaiting' });
    store.updateFulfillmentRow(db, no, { state: 'sending', send_way: 2, attempts: 1, updated_at: isoNow() });
    const svc2 = createOfficialService({ env, fetchImpl: fake.fetchImpl, now });
    const det = svc2.getOrderDetail(no);
    assert.equal(det.state, 'unknown');
    assert.ok(det.fulfillment.last_error.includes('服务重启'));
    const before = CALL('/api/open/trade/logistics/dummy/send');
    const err = await expectError(() => svc2.sendOrder(no, { send_way: 2, confirmation: 'LIVE_SEND' }), 'STATE_CONFLICT', 409);
    assert.ok(err.message.includes('读回核对'));
    assert.equal(CALL('/api/open/trade/logistics/dummy/send'), before);
    // reconcile still 12 -> ready
    const rec = await svc2.reconcileOrder(no);
    assert.equal(rec.state, 'ready');

    // draft create_submitting -> create_unknown; publish_submitting -> publishing
    const recDraft = svc2.createSku(baseDraft({ outer_id: 'TEST-RECOVERY-001', title: '恢复测试草稿标题' }));
    const rid = recDraft.sku.id;
    store.updateSkuRow(db, rid, { status: 'create_submitting', updated_at: isoNow() });
    const svc3 = createOfficialService({ env, fetchImpl: fake.fetchImpl, now });
    assert.equal(svc3.getSku(rid).status, 'create_unknown');
    assert.ok(svc3.getSku(rid).sku.last_error.includes('服务重启'));
    store.updateSkuRow(db, rid, { status: 'publish_submitting', updated_at: isoNow() });
    const recCounts = svc3.recoverInterruptedState();
    assert.equal(recCounts.sku_publish, 1);
    assert.equal(svc3.getSku(rid).status, 'publishing');
  });

  await t.test('audit: filters (action/status/mode/q/from/to), pagination, export limit 1000', () => {
    const all = svc.auditList({ limit: 1000 });
    assert.ok(all.total > 15);
    assert.equal(all.limit, 1000);
    assert.equal(all.offset, 0);
    assert.equal(all.has_more, false);
    assert.equal(all.items.length, all.total);

    const failed = svc.auditList({ status: 'failed', limit: 500 });
    assert.ok(failed.total >= 1);
    assert.equal(failed.items.every((r) => r.status === 'failed'), true);

    const previews = svc.auditList({ mode: 'preview', limit: 500 });
    assert.ok(previews.total >= 1);
    assert.equal(previews.items.every((r) => r.mode === 'preview'), true);

    const sends = svc.auditList({ action: 'order.send', limit: 500 });
    assert.ok(sends.total >= 1);
    assert.equal(sends.items.every((r) => r.action === 'order.send'), true);

    const qRes = svc.auditList({ q: 'TEST-CONCURRENT-001', limit: 50 });
    assert.ok(qRes.total >= 1, 'q should match payload/details JSON');
    assert.ok(qRes.items.every((r) => JSON.stringify(r.details).includes('TEST-CONCURRENT-001') || r.summary.includes('TEST-CONCURRENT-001') || (r.entity_id || '').includes('TEST-CONCURRENT-001') || JSON.stringify(r).includes('TEST-CONCURRENT-001')));

    const day = svc.auditList({ from: '2026-12-17', to: '2026-12-17', limit: 1000 });
    assert.ok(day.total >= 15);
    const past = svc.auditList({ from: '2020-01-01', to: '2020-01-02' });
    assert.equal(past.total, 0);
    assert.throws(() => svc.auditList({ from: 'garbage' }), (e) => e.code === 'VALIDATION_ERROR');

    const page1 = svc.auditList({ limit: 5, offset: 0 });
    assert.equal(page1.items.length, 5);
    assert.equal(page1.has_more, true);
    const page2 = svc.auditList({ limit: 5, offset: 5 });
    assert.notEqual(page1.items[0].operation_id, page2.items[0].operation_id);
    assert.equal(page1.items.every((r) => r.operation_id && r.created_at && r.action && r.mode && r.status), true);

    // every audit row's details must be redacted: no secrets / raw cards / phone numbers
    const dump = JSON.stringify(db.prepare('SELECT details_json, summary, entity_id FROM official_audit').all());
    for (const bad of ['test-app-secret-0001', FAKE_TEST_APP_SECRET, 'SECRET-PWD-DEMO', '13800138000', '张三', '桂庙新村', 'PAYNO-SECRET', 'BUYER-EID', 'FAKE-IDENTITY-SECRET', '"appSecret"', '"appid"', 'sign=']) {
      assert.ok(!dump.includes(bad), `audit leaked ${bad}`);
    }
  });

  await t.test('risk/overview shape: gates, blockers, warnings, readiness, counts, shops', () => {
    const risk = svc.getRisk();
    assert.ok(Array.isArray(risk.gates) && risk.gates.every((g) => g.scope && g.code && typeof g.ok === 'boolean' && g.message));
    assert.ok(Array.isArray(risk.blockers));
    assert.ok(Array.isArray(risk.warnings));
    assert.equal(risk.blockers.length, 0, JSON.stringify(risk.blockers));
    assert.ok(risk.readiness.credentials.configured === true);
    assert.equal(risk.readiness.writes_armed, true);
    assert.equal(risk.readiness.policy_acknowledged, true);
    assert.equal(risk.readiness.partner_authorized, true);
    assert.equal(risk.readiness.unknown_fulfillments, 0);
    assert.equal(risk.readiness.allowed_categories, 2);
    assert.equal(risk.readiness.allowed_shops, 2);
    assert.ok(risk.readiness.publish_cap.cap === 100);
    assert.ok(risk.readiness.delivery_cap.cap === 100);
    assert.ok(risk.shops.length === 1);
    assert.ok(risk.last_reviewed.policy_ack_at);
    assert.ok(risk.counts.sku_total >= 1);
    assert.equal(risk.counts.unknown_fulfillments, 0);

    const o = svc.getOverview();
    const keys = ['sku_total', 'sku_draft', 'sku_preflight_passed', 'sku_preflight_failed', 'sku_in_progress',
      'sku_published', 'sku_mismatch', 'sku_needs_attention', 'sku_failed', 'orders_total', 'orders_ready',
      'orders_waiting_verify', 'orders_delivered', 'orders_needs_manual', 'unknown_fulfillments',
      'publish_used_today', 'delivery_used_today', 'publish_cap_remaining', 'delivery_cap_remaining'];
    for (const k of keys) assert.equal(typeof o.counts[k], 'number', `counts.${k}`);
    assert.equal(o.settings.policy_ack_version, '2026-10-07');
    assert.ok(o.policy.acknowledged);
    assert.ok(o.shops[0].days_left >= 29);
    assert.ok(o.last_sync.shops_at && o.last_sync.orders_at);

    // stale policy metadata is reported as stale, not silently accepted
    const before = svc.getSettings().settings;
    store.updateSettingsRow(db, { policy_ack_version: '2020-01-01' });
    const stale = svc.getSettings();
    assert.equal(stale.policy.stale, true);
    assert.equal(stale.policy.acknowledged, false);
    store.updateSettingsRow(db, { policy_ack_version: before.policy_ack_version, policy_ack_at: before.policy_ack_at });
  });

  await t.test('secret/PII guard: full DB dump contains no credentials, card secrets or PII', () => {
    const dump = dumpOfficialTables();
    const forbidden = [
      FAKE_TEST_APP_SECRET, FAKE_TEST_APP_KEY, 'SECRET-PWD-DEMO-001', 'CARD-DEMO-202612170001',
      'PWD-UNKNOWN-SECRET-9', 'CARD-UNKNOWN-0009',
      '13800138000', '张三', '桂庙新村100室', 'PAYNO-SECRET', 'BUYER-EID-SECRET',
      'SELLER-EID-SECRET', 'FAKE-IDENTITY-SECRET', '示例买家昵称',
    ];
    for (const bad of forbidden) assert.ok(!dump.includes(bad), `DB dump leaked ${bad}`);
    assert.ok(dump.includes('***0001'), 'masked card summary should be cached');
    assert.ok(!dump.includes('appSecret'));
    assert.ok(!dump.includes('"sign"'));
  });

  await t.test('HTTP server: /official HTML + static assets + old routes intact', async () => {
    const html = fs.readFileSync(path.join(webDir, 'official.html'), 'utf8');
    for (const id of ['page-sku', 'page-fulfillment', 'page-risk', 'page-audit']) assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
    for (const hash of ['href="#sku"', 'href="#fulfillment"', 'href="#risk"', 'href="#audit"']) assert.ok(html.includes(hash), `missing ${hash}`);
    assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html), 'no remote scripts');
    assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(html), 'no remote stylesheets');
    const css = fs.readFileSync(path.join(webDir, 'official.css'), 'utf8');
    assert.ok(!/url\(\s*["']?https?:\/\//i.test(css), 'no remote CSS assets');
    assert.ok(!/@import\s+["']?https?:\/\//i.test(css), 'no remote CSS imports');

    const dashboard = createDashboardServer({
      officialFetchImpl: fake.fetchImpl,
      officialEnv: env,
      officialNow: now,
    });
    const addr = await dashboard.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const rOfficial = await fetch(`${base}/official`);
      assert.equal(rOfficial.status, 200);
      assert.ok(rOfficial.headers.get('content-type').startsWith('text/html'));
      const rOfficialHtml = await rOfficial.text();
      assert.ok(rOfficialHtml.includes('page-sku'));
      assert.equal((await fetch(`${base}/official.css`)).status, 200);
      const rJs = await fetch(`${base}/official.js`);
      assert.equal(rJs.status, 200);
      assert.ok(rJs.headers.get('content-type').includes('javascript'));

      const rRoot = await fetch(`${base}/`);
      assert.equal(rRoot.status, 200);
      const rootHtml = await rRoot.text();
      assert.ok(rootHtml.includes('闲鱼低价监控与捡漏中控台'));
      assert.ok(rootHtml.includes('href="/official"'), 'existing / dashboard links to /official');
      const rStats = await fetch(`${base}/api/stats`);
      assert.equal(rStats.status, 200);
      const stats = await rStats.json();
      assert.equal(stats.success, true);
      assert.ok(rStats.headers.get('access-control-allow-origin') === '*', 'old route CORS behavior preserved');

      // SSE endpoint still starts a stream
      const ac = new AbortController();
      const sseRes = await fetch(`${base}/api/events`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));
      ac.abort();
      serverCtx.base = base;
      serverCtx.dashboard = dashboard;
    } catch (e) {
      await dashboard.close();
      throw e;
    }
  });

  await t.test('HTTP API: envelopes, header/origin security, CORS-free official routes', async () => {
    const { base } = serverCtx;
    const get = (p) => fetch(base + p);
    const json = async (res) => ({ status: res.status, headers: res.headers, body: await res.json() });

    // GET overview works without extra header; no wildcard CORS on official responses
    let r = await json(await get('/api/official/overview'));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    assert.ok(r.body.data.gates && r.body.data.counts && r.body.data.settings);
    assert.equal(r.body.data.credentials.configured, true);

    r = await json(await get('/api/official/risk'));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.ok(Array.isArray(r.body.data.gates) && Array.isArray(r.body.data.blockers));
    assert.equal(r.headers.get('access-control-allow-origin'), null);

    r = await json(await get('/api/official/skus?limit=2'));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.ok(Array.isArray(r.body.data.items));
    assert.ok(r.body.data.total >= 2);

    r = await json(await get('/api/official/orders?status=delivered&limit=50'));
    assert.equal(r.status, 200);
    assert.ok(r.body.data.items.every((it) => it.state === 'delivered'));

    r = await json(await get('/api/official/audit?limit=5'));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.limit, 5);
    assert.equal(r.body.data.items.length <= 5, true);

    // non-GET without X-Official-Console → 403 envelope
    r = await json(await fetch(`${base}/api/official/settings/arm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ armed: false }),
    }));
    assert.equal(r.status, 403);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error.code, 'FORBIDDEN_HEADER');

    // cross-origin → 403 FORBIDDEN_ORIGIN (even with header)
    r = await json(await fetch(`${base}/api/official/settings/arm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Official-Console': '1', Origin: 'http://evil.example' },
      body: JSON.stringify({ armed: false }),
    }));
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'FORBIDDEN_ORIGIN');
    assert.equal(r.headers.get('access-control-allow-origin'), null);

    // same-origin POST works; then re-arm with confirmation
    r = await json(await fetch(`${base}/api/official/settings/arm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Official-Console': '1', Origin: base },
      body: JSON.stringify({ armed: false }),
    }));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.data.settings.live_writes_armed, false);
    r = await json(await fetch(`${base}/api/official/settings/arm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Official-Console': '1', Origin: base },
      body: JSON.stringify({ armed: true, confirmation: 'ARM LIVE WRITES' }),
    }));
    assert.equal(r.status, 200);
    assert.equal(r.body.data.settings.live_writes_armed, true);

    // preflight OPTIONS on official route: 204, no CORS allow headers
    const opt = await fetch(`${base}/api/official/settings/arm`, {
      method: 'OPTIONS', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), null);
    assert.equal(opt.headers.get('access-control-allow-methods'), null);

    // invalid JSON / body / unknown / wrong method
    r = await json(await fetch(`${base}/api/official/skus`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Official-Console': '1' }, body: '{not-json',
    }));
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'INVALID_JSON');
    r = await json(await fetch(`${base}/api/official/skus/nope-not-exist`, { headers: {} }));
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'NOT_FOUND');
    r = await json(await fetch(`${base}/api/official/overview`, { method: 'POST', headers: { 'X-Official-Console': '1' } }));
    assert.equal(r.status, 405);
    assert.equal(r.body.error.code, 'METHOD_NOT_ALLOWED');
    r = await json(await get('/api/official/does/not/exist'));
    assert.equal(r.status, 404);
    assert.equal(r.body.ok, false);
    assert.ok(r.body.error.code && r.body.error.message);
  });

  await t.test('HTTP API: full SKU + fulfillment flow via routes, SSE mutation, catalog, connect', async () => {
    const { base } = serverCtx;
    const headers = { 'Content-Type': 'application/json', 'X-Official-Console': '1' };
    const post = (p, body) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    const bodyOf = async (res) => res.json();

    // SSE mutation event for official writes
    const events = [];
    const listener = (evt) => events.push(evt);
    dbEmitter.on('mutation', listener);

    try {
      // create draft via HTTP (direct canonical fields)
      const draftPayload = baseDraft({ outer_id: 'HTTP-OUTER-001', title: 'HTTP 流程测试商品标题' });
      let res = await fetch(`${base}/api/official/skus`, { method: 'POST', headers, body: JSON.stringify(draftPayload) });
      assert.equal(res.status, 201);
      let body = await bodyOf(res);
      assert.equal(body.ok, true);
      const id = body.data.sku.id;
      assert.equal(body.data.sku.status, 'draft');
      assert.equal(body.data.sku.price_cents, 199900);
      assert.ok(events.some((e) => e.table === 'official_sku_drafts'), 'SSE mutation emitted for sku create');
      assert.ok(events.every((e) => !JSON.stringify(e).includes('test-app-secret')), 'SSE events carry no secrets');

      // preflight
      res = await post(`/api/official/skus/${id}/preflight`, {});
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.passed, true);
      assert.equal(body.data.sku.status, 'preflight_passed');
      assert.equal(body.data.ops.can_create_live, true);

      // create-live without confirmation -> 400
      res = await post(`/api/official/skus/${id}/create-live`, {});
      assert.equal(res.status, 400);
      body = await bodyOf(res);
      assert.equal(body.error.code, 'CONFIRMATION_REQUIRED');
      assert.equal(body.error.details.expected, 'LIVE_CREATE');

      // create-live with confirmation -> created
      res = await post(`/api/official/skus/${id}/create-live`, { confirmation: 'LIVE_CREATE' });
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.status, 'created');
      assert.ok(body.data.remote_product_id);
      const pid = body.data.remote_product_id;

      // publish-live -> publishing
      res = await post(`/api/official/skus/${id}/publish-live`, { confirmation: 'LIVE_PUBLISH' });
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.status, 'publishing');

      // reconcile -> published
      res = await post(`/api/official/skus/${id}/reconcile`, {});
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.status, 'published');
      assert.equal(body.data.remote_product_status, 22);
      assert.equal(body.data.matched, true);
      assert.deepEqual(body.data.diffs, []);
      assert.equal(body.data.remote.product_id, pid);

      // GET detail reflects published
      res = await fetch(`${base}/api/official/skus/${id}`);
      body = await bodyOf(res);
      assert.equal(body.data.sku.status, 'published');
      assert.equal(body.data.sku.remote_product_id, pid);

      // catalog live reads
      res = await fetch(`${base}/api/official/catalog/categories?item_biz_type=2&sp_biz_type=2`);
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.ok(body.data.items.length >= 1);
      assert.equal(body.data.items[0].channel_cat_id, 'e11455b218c06e7ae10cfa39bf43dc0f');
      res = await fetch(`${base}/api/official/catalog/attributes?item_biz_type=2&sp_biz_type=2&channel_cat_id=e11455b218c06e7ae10cfa39bf43dc0f`);
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.ok(body.data.items.length >= 1 && body.data.items[0].property_name === '品牌');
      res = await fetch(`${base}/api/official/catalog/categories?item_biz_type=bad&sp_biz_type=2`);
      assert.equal(res.status, 400);

      // connect test via HTTP
      res = await post('/api/official/connect/test', {});
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.count, 1);

      // fulfillment via HTTP: add fresh awaiting order, sync, preview, send, reconcile
      const no = '2226688164543566299';
      fake.addOrder(makeRemoteOrder(no, { order_time: Math.floor(FIXED_MS / 1000) + 100, goods: { title: 'HTTP 履约测试商品' } }));
      fake.setCards(no, [{ card_no: 'CARD-HTTP-0007', card_pwd: 'PWD-HTTP-SECRET-7', cost: 100, sold_type: 21 }]);
      res = await post('/api/official/orders/sync', { scope: 'awaiting' });
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.ok(body.data.fetched >= 1 && body.data.created >= 1);

      res = await fetch(`${base}/api/official/orders?q=${encodeURIComponent('HTTP 履约测试商品')}`);
      body = await bodyOf(res);
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.items[0].order_no, no);
      assert.equal(body.data.items[0].state, 'ready');

      res = await fetch(`${base}/api/official/orders/${no}`);
      body = await bodyOf(res);
      assert.equal(body.data.state, 'ready');
      assert.equal(body.data.cards.count, 0);

      res = await post(`/api/official/orders/${no}/preview`, { send_way: 2 });
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.allowed, true, JSON.stringify(body.data.blockers));
      assert.equal(body.data.planned_request.live, false);
      assert.equal(body.data.confirmation_token, 'LIVE_SEND');

      res = await post(`/api/official/orders/${no}/send`, { send_way: 2, confirmation: 'LIVE_SEND' });
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.state, 'accepted');
      assert.equal(body.data.accepted, true);

      // second send 409 over HTTP
      res = await post(`/api/official/orders/${no}/send`, { send_way: 2, confirmation: 'LIVE_SEND' });
      assert.equal(res.status, 409);
      body = await bodyOf(res);
      assert.equal(body.error.code, 'STATE_CONFLICT');
      assert.equal(body.error.details.state, 'accepted');

      res = await post(`/api/official/orders/${no}/reconcile`, {});
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.equal(body.data.state, 'delivered');
      assert.equal(body.data.cards.count, 1);
      assert.equal(body.data.cards.items[0].card_no_masked, '***0007');
      assert.equal(body.data.cards.items[0].card_pwd_masked, '***');

      res = await fetch(`${base}/api/official/orders/${no}`);
      body = await bodyOf(res);
      assert.equal(body.data.state, 'delivered');
      assert.equal(body.data.cards.count, 1);
      assert.ok(body.data.history.length >= 1);

      // audit filters over HTTP + export
      res = await fetch(`${base}/api/official/audit?action=sku.create&status=ok&limit=1000`);
      body = await bodyOf(res);
      assert.ok(body.data.total >= 1);
      assert.equal(body.data.items.every((r) => r.action === 'sku.create' && r.status === 'ok'), true);
      assert.equal(body.data.limit, 1000);
      assert.ok(!JSON.stringify(body.data).includes('test-app-secret'));

      // settings writes over HTTP
      res = await post('/api/official/settings/policy-ack', { version: '2026-10-07', confirmed: true });
      assert.equal(res.status, 200);
      res = await post('/api/official/settings/partner-ack', { confirmed: true, note: 'HTTP 测试', expires_at: '2027-12-31T00:00:00.000Z' });
      assert.equal(res.status, 200);
      res = await fetch(`${base}/api/official/settings`, {
        method: 'PATCH', headers, body: JSON.stringify({ blocked_terms: ['暗号A', '暗号B', 'HTTP暗号'] }),
      });
      assert.equal(res.status, 200);
      body = await bodyOf(res);
      assert.deepEqual(body.data.settings.blocked_terms, ['暗号A', '暗号B', 'HTTP暗号']);
    } finally {
      dbEmitter.off('mutation', listener);
    }
  });
});
