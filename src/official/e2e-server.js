/**
 * DEV / E2E LAUNCHER ONLY — never use in production.
 *
 * Starts the normal Goofish dashboard server with the official-channel client
 * wired to the deterministic in-memory fake upstream (src/official/fake-upstream.js).
 * No real network is possible: credentials are the documented FAKE test values
 * and fetchImpl is the fake. Writes require a GOOFISH_DB path (a temp DB).
 *
 * Usage:
 *   GOOFISH_DB=/tmp/official-e2e.db PORT=3848 node src/official/e2e-server.js
 *   GOOFISH_DB=/tmp/official-e2e.db PORT=3848 OFFICIAL_E2E_SEED=1 node src/official/e2e-server.js
 *
 * OFFICIAL_E2E_SEED=1 additionally arms the safety gates with fake env values,
 * allowlists the demo category/shop, creates one preflight-passed draft, and
 * syncs the default awaiting order so the UI has real data to click through.
 * It never touches the real ~/data/goofish.db: GOOFISH_DB is mandatory here.
 */

import path from 'node:path';
import { createDashboardServer } from '../server.js';
import { getDb } from '../../clis/goofish/_db.js';
import {
  createOfficialService, createOfficialFakeUpstream, initOfficialSchema,
  FAKE_TEST_APP_KEY, FAKE_TEST_APP_SECRET,
} from './index.js';

if (!process.env.GOOFISH_DB) {
  console.error('[official-e2e] GOOFISH_DB must point to a temp database path, e.g. GOOFISH_DB=/tmp/official-e2e.db');
  process.exit(1);
}
const dbPath = path.resolve(process.env.GOOFISH_DB);
const port = Number(process.env.PORT || 3848);
const host = process.env.HOST || '127.0.0.1';
const env = { XIAN_GUANJIA_APP_KEY: FAKE_TEST_APP_KEY, XIAN_GUANJIA_APP_SECRET: FAKE_TEST_APP_SECRET };

const fake = createOfficialFakeUpstream();
const service = createOfficialService({ env, fetchImpl: fake.fetchImpl });
initOfficialSchema(getDb());

if (process.env.OFFICIAL_E2E_SEED === '1') {
  const settings = service.getSettings().settings;
  service.patchSettings({
    allowed_categories: ['e11455b218c06e7ae10cfa39bf43dc0f'],
    allowed_shops: ['demo_shop'],
    daily_publish_cap: Math.max(20, settings.daily_publish_cap),
    daily_delivery_cap: Math.max(20, settings.daily_delivery_cap),
  });
  service.armWrites({ armed: true, confirmation: 'ARM LIVE WRITES' });
  service.acknowledgePolicy({ version: '2026-10-07', confirmed: true });
  service.acknowledgePartner({ confirmed: true, note: 'E2E seed: fake upstream only', expires_at: '2027-12-31T00:00:00.000Z' });
  service.connectTest();
  const draft = service.createSku({
    title: 'E2E 示例商品 iPhone 保护壳',
    content: '这是一段用于端到端演示的商品描述文本，共五个字符以上。',
    shop_user_name: 'demo_shop',
    channel_cat_id: 'e11455b218c06e7ae10cfa39bf43dc0f',
    item_biz_type: 2,
    sp_biz_type: 2,
    stuff_status: 99,
    express_way: 1,
    province: 110000,
    city: 110100,
    district: 110101,
    outer_id: 'E2E-OUTER-001',
    source_url: 'https://www.goofish.com/item?id=710000000777',
    express_fee: 0,
    service_support: 'SDR',
    images: ['https://cdn.example.test/e2e-a.jpg', 'https://cdn.example.test/e2e-b.jpg'],
    channel_pv: [{ property_id: 'p1', property_name: '品牌', value_id: 'v1', value_name: '无品牌' }],
    sku_items: [
      { sku_text: '颜色:黑色;内存:128G', price_cents: 199900, stock: 3, outer_id: 'E2E-SKU-A' },
      { sku_text: '颜色:白色;内存:256G', price_cents: 259900, stock: 2, outer_id: 'E2E-SKU-B' },
    ],
  });
  service.preflightSku(draft.sku.id);
  await service.syncOrders({ scope: 'awaiting' });
  console.log(`[official-e2e] seeded draft ${draft.sku.id} (preflight_passed) + awaiting order 2226688164543566229 (ready)`);
}

const dashboard = createDashboardServer({ officialService: service });
const addr = await dashboard.listen(port, host);
console.log(`[official-e2e] fake upstream server ready: http://${host}:${addr.port}/official  (GOOFISH_DB=${dbPath})`);
console.log(`[official-e2e] fake app key=${FAKE_TEST_APP_KEY} (env-only credentials; no real network)`);
console.log('[official-e2e] Ctrl+C to stop.');
process.on('SIGINT', async () => { try { await dashboard.close(); } catch {} process.exit(0); });
process.on('SIGTERM', async () => { try { await dashboard.close(); } catch {} process.exit(0); });
