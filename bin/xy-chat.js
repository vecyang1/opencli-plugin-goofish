#!/usr/bin/env node

import { execFileSync, execSync, spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { 
  saveOrders, queryOrders, 
  saveFavorites, queryFavorites, 
  saveSessions, querySessions, 
  saveMessages, queryMessages, 
  saveCandidates, queryCandidates, purgeJunkCandidates,
  saveSellerReview, getSellerReview, querySellerReviews,
  syncSellerReviewsFromSessionsAndMessages,
  getDbStats, resolveDbPath 
} from '../src/db.js';
import { isAccessoryTitle, inferCategory, getProductSpec } from '../src/contract.js';
import { humanDelay } from '../clis/goofish/_shared.js';
import { startDashboardServer } from '../src/server.js';
import { syncWithNotion } from '../src/notion-sync.js';
import {
  parseOpenCliJson,
  extractOpenCliRows,
  findConnectedProfile,
  resolveChromeProfileDir,
  resolveOpenCliBin,
  buildChildEnv,
} from '../src/bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const args = process.argv.slice(2);
const command = args[0] || 'help';
const subArgs = args.slice(1);

const openCliBin = resolveOpenCliBin();
const defaultBrowserEnv = buildChildEnv({
  ...process.env,
  OPENCLI_BROWSER_COMMAND_TIMEOUT: process.env.OPENCLI_BROWSER_COMMAND_TIMEOUT || '120',
}, [openCliBin, process.execPath]);

function getConnectedBridgeStatus() {
  const raw = execFileSync(openCliBin, ['daemon', 'status'], {
    stdio: 'pipe',
    encoding: 'utf-8',
    env: defaultBrowserEnv,
    timeout: 8000,
  });
  return findConnectedProfile(raw);
}

function ensureBridgeConnected() {
  try {
    const status = getConnectedBridgeStatus();
    if (status.connected) return status;

    const profileDir = resolveChromeProfileDir();
    if (!profileDir) {
      const hint = status.preferred
        ? `未检测到指定 OpenCLI profile (${status.preferred}) 已连接，请先在对应 Chrome 窗口打开闲鱼并确认扩展已连接。`
        : '未检测到已连接的 OpenCLI 浏览器扩展；请先打开已登录闲鱼的 Chrome 窗口（或通过 GOOFISH_CHROME_PROFILE / GOOFISH_PROFILE_CONTEXT 指定）。';
      console.warn(`⚠️ ${hint}`);
      return status;
    }

    console.warn(`⚠️ 检测到 Chrome ${profileDir} 桥接未连接，正在自动拉起并接入...`);
    execSync(`open -na "Google Chrome" --args --profile-directory=${JSON.stringify(profileDir)} https://www.goofish.com`, { stdio: 'ignore' });
    // Poll bridge readiness up to 10s (5 x 2s) to avoid cold-start cookie/session hydration races
    for (let i = 0; i < 5; i++) {
      execSync('sleep 2');
      try {
        const next = getConnectedBridgeStatus();
        if (next.connected) return next;
      } catch (e) {}
    }
    return status;
  } catch (err) {
    // 忽略预检偶发错误，由后续常规流程承接
    return { connected: false, profile: null, preferred: '' };
  }
}

function runOpenCli(siteCmd, extraArgs = []) {
  const fullCmd = ['xianyu', siteCmd, ...extraArgs];
  const res = spawnSync(openCliBin, fullCmd, { 
    stdio: 'pipe', 
    encoding: 'utf-8',
    env: defaultBrowserEnv,
    timeout: 150000,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function spawnOpenCli(openCliArgs, opts = {}) {
  return spawnSync(openCliBin, openCliArgs, {
    stdio: 'inherit',
    env: defaultBrowserEnv,
    timeout: 150000,
    ...opts,
  });
}

function printTable(rows, columns) {
  if (!rows || rows.length === 0) {
    console.log('（无匹配记录）');
    return;
  }
  console.table(rows, columns);
}

function parseCliArgs(args) {
  const flagsWithValue = new Set([
    '--limit', '-n',
    '--status', '-s',
    '--format', '-f',
    '--tab',
    '--scrolls',
    '--category',
    '--keyword', '-q',
    '--page-num',
    '--sort',
    '--region',
    '--min-price',
    '--max-price',
    '--tags',
    '--exclude',
    '--output',
    '--file-type',
    '--msg-limit',
    '--note',
    '--interval',
    '--iterations',
    '--webhook',
    '--webhook-token',
    '--port', '-p',
    '--db',
    '--parent',
    '--target-price',
    '--price-floor',
    '--require',
  ]);
  const positionals = [];
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('-')) {
      if (flagsWithValue.has(arg) && i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options[arg] = args[i + 1];
        i++;
      } else {
        options[arg] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, options };
}

async function main() {
  switch (command) {
    case 'doctor': {
      const quickMode = subArgs.includes('--quick');
      console.log('🔍 正在诊断闲鱼 CLI 与浏览器环境...');
      const bridgeStatus = ensureBridgeConnected();
      const doc = runOpenCli('whoami', ['-f', 'json']);
      const docCombined = `${doc.stdout}\n${doc.stderr}`;
      const docParsed = parseOpenCliJson(doc.stdout);
      const docRows = extractOpenCliRows(doc.stdout);
      let bridgeOk = false;
      let authOk = false;
      let searchOk = false;
      let searchGateMsg = '⏭️ 已跳过 (--quick)';
      let nick = '-';

      if (doc.status === 77 || docCombined.includes('AUTH_REQUIRED')) {
        bridgeOk = true;
        authOk = false;
      } else if (docParsed && docParsed.ok === false) {
        bridgeOk = bridgeStatus.connected;
        authOk = false;
      } else if (docRows.length > 0 && (docRows[0]?.nick || docRows[0]?.status)) {
        bridgeOk = true;
        const row = docRows[0];
        nick = row?.nick || '已登录用户';
        authOk = !['登录', '立即登录', '扫码登录', '请登录', ''].includes(String(nick).trim());
      } else if (doc.stdout.includes('已登录')) {
        bridgeOk = true;
        nick = '已登录用户';
        authOk = true;
      }

      if (bridgeOk && authOk && !quickMode) {
        const searchProbe = runOpenCli('search', ['吉他', '--limit', '1', '-f', 'json']);
        const probeCombined = `${searchProbe.stdout}\n${searchProbe.stderr}`;
        if (searchProbe.status === 77 || probeCombined.includes('AUTH_REQUIRED')) {
          searchOk = false;
          searchGateMsg = '⚠️ 个人主页已登录，但 /search 触发 Baxia 二次登录校验 (退出码 77，请在已连接浏览器打开搜索页扫码)';
        } else if (searchProbe.status === 0) {
          searchOk = true;
          searchGateMsg = '✅ 正常 (MTOP 搜索通道畅通)';
        } else {
          searchOk = false;
          searchGateMsg = `⚠️ 搜索探活异常 (退出码 ${searchProbe.status ?? 'unknown'})`;
        }
      } else if (!authOk) {
        searchOk = false;
        searchGateMsg = '⚠️ 未登录，搜索通道不可用';
      } else {
        searchOk = true;
      }

      const profileLabel = bridgeStatus.profile?.contextId || (bridgeStatus.connected ? 'connected' : 'none');
      console.log(`[1/4] OpenCLI 桥接状态 : ${bridgeOk ? `✅ 正常 (profile: ${profileLabel})` : '❌ 未就绪 (请检查 opencli daemon 与浏览器扩展)'}`);
      console.log(`[2/4] 闲鱼账号登录态   : ${authOk ? `✅ 已登录 (${nick})` : '⚠️ 未登录 (退出码 77, 请在已连接浏览器扫码)'}`);
      console.log(`[3/4] 搜索通道风控态   : ${searchGateMsg}`);
      console.log(`[4/4] SQLite 离线真理库: ✅ 已挂载 (${resolveDbPath()})`);

      if (!bridgeOk) process.exit(1);
      if (!authOk || !searchOk) process.exit(3);
      process.exit(0);
      break;
    }

    case 'whoami': {
      const res = spawnOpenCli(['xianyu', 'whoami', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'personal': {
      const res = spawnOpenCli(['xianyu', 'personal', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'account': {
      const res = spawnOpenCli(['xianyu', 'account', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'orders': {
      // If user asks for live or passes flags, pass through to opencli and cache
      const isLive = subArgs.includes('--live');
      const cleanArgs = subArgs.filter(a => a !== '--live');
      const { positionals, options } = parseCliArgs(cleanArgs);
      const query = positionals[0] || '';
      const limit = parseInt(options['--limit'] || options['-n'] || '50', 10);

      const localOrders = queryOrders({ query, limit });
      if (!isLive && localOrders.length > 0) {
        console.log(`📦 从本地 SQLite SSOT 命中 ${localOrders.length} 条订单 (加 --live 强制线上刷新):`);
        printTable(localOrders.map((o, idx) => ({
          '#': idx + 1,
          '订单号': o.order_id,
          '卖家': o.seller,
          '状态': o.status,
          '标题': o.title.slice(0, 35),
          '实付': o.price,
        })));
        process.exit(0);
      }

      console.log('🔄 正在从闲鱼线上实时拉取订单...');
      const res = spawnOpenCli(['xianyu', 'orders', ...cleanArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'favorites': {
      const isLive = subArgs.includes('--live');
      const cleanArgs = subArgs.filter(a => a !== '--live');
      const { positionals, options } = parseCliArgs(cleanArgs);
      const query = positionals[0] || '';
      const limit = parseInt(options['--limit'] || options['-n'] || '50', 10);

      const localFavs = queryFavorites({ query, limit });
      if (!isLive && localFavs.length > 0) {
        console.log(`⭐ 从本地 SQLite SSOT 命中 ${localFavs.length} 条收藏宝贝 (加 --live 强制线上刷新):`);
        printTable(localFavs.map((f, idx) => ({
          '#': idx + 1,
          '商品ID': f.item_id,
          '标题': f.title.slice(0, 35),
          '价格': f.price,
          '降价': f.discount,
          '状态': f.status,
        })));
        process.exit(0);
      }

      const res = spawnOpenCli(['xianyu', 'favorites', ...cleanArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'inbox': {
      const isLive = subArgs.includes('--live');
      const cleanArgs = subArgs.filter(a => a !== '--live');
      const { positionals, options } = parseCliArgs(cleanArgs);
      const query = positionals[0] || '';
      const limit = parseInt(options['--limit'] || options['-n'] || '50', 10);

      const localSessions = querySessions({ query, limit });
      if (!isLive && localSessions.length > 0) {
        console.log(`💬 从本地 SQLite SSOT 命中 ${localSessions.length} 个私信会话 (加 --live 强制线上刷新):`);
        printTable(localSessions.map((s, idx) => ({
          '#': idx + 1,
          '联系人': s.contact_name,
          '最新消息': (s.last_message || '-').slice(0, 35),
          '时间': s.time,
          '未读': s.unread,
          '关联宝贝': s.has_item,
        })));
        process.exit(0);
      }

      console.log('🔄 正在从闲鱼线上实时拉取私信会话...');
      const res = spawnOpenCli(['xianyu', 'inbox', ...cleanArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'messages': {
      const isLive = subArgs.includes('--live');
      const cleanArgs = subArgs.filter(a => a !== '--live');
      const { positionals, options } = parseCliArgs(cleanArgs);
      const contact = positionals[0] || '';
      const limit = parseInt(options['--limit'] || options['-n'] || '50', 10);

      if (contact && !isLive) {
        const localMsgs = queryMessages(contact, { limit });
        if (localMsgs.length > 0) {
          console.log(`✉️ 从本地 SQLite SSOT 命中与 [${contact}] 的 ${localMsgs.length} 条聊天记录 (加 --live 强制线上刷新):`);
          printTable(localMsgs.map((m, idx) => ({
            '#': idx + 1,
            '发送方': m.sender,
            '我是买家': m.is_self,
            '内容': m.content.slice(0, 50),
            '状态': m.read_status,
          })));
          process.exit(0);
        }
      }

      console.log(`🔄 正在从闲鱼线上实时拉取与 [${contact || '未知'}] 的聊天记录...`);
      const res = spawnOpenCli(['xianyu', 'messages', ...cleanArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'chat':
    case 'reply': {
      const res = spawnOpenCli(['xianyu', command, ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'search': {
      const res = spawnOpenCli(['xianyu', 'search', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'detail': {
      const res = spawnOpenCli(['xianyu', 'detail', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'sku':
    case 'skus': {
      const { positionals, options } = parseCliArgs(subArgs);
      const itemId = positionals[0] || options['--id'] || '';
      if (!itemId) {
        console.error('用法: xy-chat sku <商品ID>');
        process.exit(1);
      }
      console.log(`🔍 正在深度解析商品 [${itemId}] 的多规格与不同选项 (SKU 列表)...`);
      const detRes = runOpenCli('detail', [itemId, '-f', 'json']);
      const parsed = extractOpenCliRows(detRes.stdout);

      if (!parsed || parsed.length === 0) {
        console.error('❌ 获取商品详情失败或商品已下架');
        process.exit(1);
      }

      const item = parsed[0];
      console.log(`\n📦 商品标题: ${item.title}`);
      console.log(`💰 标价/区间: ${item.price}`);
      console.log(`👤 卖家: ${item.seller} (${item.location})`);

      let skus = [];
      if (item.skus_json) {
        try {
          skus = JSON.parse(item.skus_json);
        } catch (e) {}
      }

      if (skus.length > 0) {
        console.log(`\n🎯 命中 ${skus.length} 个独立规格选项 (SKU 列表):`);
        printTable(skus.map((s, idx) => ({
          '#': idx + 1,
          '规格/选项名称': s.name,
          '真实价格': `¥${s.price}`,
          '库存': s.quantity ?? '-',
          'SKU ID': s.sku_id || s.skuId || '-',
        })));
      } else if (item.specs && item.specs !== '-') {
        console.log(`\n📋 规格信息: ${item.specs}`);
      } else {
        console.log('\n（该商品未设置多规格选项，为单一一口价商品）');
      }
      process.exit(0);
      break;
    }

    case 'seller': {
      const res = spawnOpenCli(['xianyu', 'seller', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'sync': {
      console.log('🚀 开始将闲鱼线上资产全量同步至本地 SQLite SSOT 数据库...');
      
      // 1. Sync orders
      console.log('⏳ [1/3] 同步历史订单中...');
      const ordRes = runOpenCli('orders', ['--limit', '100', '-f', 'json']);
      let ordCount = 0;
      const orders = extractOpenCliRows(ordRes.stdout);
      if (orders.length > 0) {
        ordCount = saveOrders(orders);
      }
      console.log(`✅ 已同步 ${ordCount} 笔订单`);

      // 2. Sync favorites
      console.log('⏳ [2/3] 同步宝贝收藏夹中...');
      const favRes = runOpenCli('favorites', ['--limit', '50', '-f', 'json']);
      let favCount = 0;
      const favs = extractOpenCliRows(favRes.stdout);
      if (favs.length > 0) {
        favCount = saveFavorites(favs);
      }
      console.log(`✅ 已同步 ${favCount} 个收藏宝贝`);

      // 3. Sync inbox contacts
      console.log('⏳ [3/3] 同步私信会话列表中...');
      const inRes = runOpenCli('inbox', ['--limit', '50', '-f', 'json']);
      let sessCount = 0;
      const sess = extractOpenCliRows(inRes.stdout);
      if (sess.length > 0) {
        sessCount = saveSessions(sess);
      }
      console.log(`✅ 已同步 ${sessCount} 个私信会话`);

      console.log('\n📊 本地 SQLite 单一事实来源 (SSOT) 状态:');
      console.table([getDbStats()]);
      process.exit(0);
      break;
    }

    case 'stats': {
      console.log('📊 闲鱼本地离线知识库统计:');
      console.table([getDbStats()]);
      process.exit(0);
      break;
    }

    case 'candidates': {
      const { positionals, options } = parseCliArgs(subArgs);
      const rawPos = positionals[0] || '';
      let category = options['--category'] || '';
      let keyword = options['--keyword'] || options['-q'] || '';

      if (!category && rawPos) {
        const spec = getProductSpec(rawPos);
        if (spec && !spec.isDynamic) {
          category = spec.category;
        } else {
          const inferred = inferCategory({ category: rawPos, keyword: rawPos });
          if (inferred !== 'other') {
            category = inferred;
          } else {
            keyword = keyword ? `${keyword} ${rawPos}` : rawPos;
          }
        }
      }

      const minPrice = options['--min-price'] || null;
      const maxPrice = options['--max-price'] || null;
      const excludeGhosted = !!options['--exclude-ghosted'];
      const excludeAccessories = !options['--include-accessories'];
      const sort = options['--sort'] || 'price_asc';
      const limit = parseInt(options['--limit'] || options['-n'] || '50', 10);

      const results = queryCandidates({ category, keyword, minPrice, maxPrice, excludeGhosted, excludeAccessories, sort, limit });
      if (results.length === 0) {
        console.log('（本地 SQLite SSOT 中暂无匹配候选宝贝，请运行 xy-chat pick 或 search 同步）');
        process.exit(0);
      }
      console.log(`🎯 从本地 SQLite SSOT 命中 ${results.length} 个候选宝贝:`);
      printTable(results.map((c, idx) => ({
        '#': idx + 1,
        '商品ID': c.item_id,
        '标题': c.title.slice(0, 24),
        '价格': c.price,
        '成色': c.condition,
        '规格/选项(SKU)': c.specs ? (c.specs.length > 25 ? c.specs.slice(0, 25) + '...' : c.specs) : '-',
        '多图质检注记': c.defect_notes ? (c.defect_notes.length > 22 ? c.defect_notes.slice(0, 22) + '...' : c.defect_notes) : '封面完好待深检',
        '卖家': c.seller,
        '卖家状态': c.seller_status === 'responsive' ? '✅ 活跃报价' : (c.seller_status === 'ghosted' ? '⚠️ 已读不回' : (c.seller_status === 'unfit' ? '❌ 明确无货' : '❓ 待沟通')),
        '所在地': c.location,
      })));
      process.exit(0);
      break;
    }

    case 'purge':
    case 'clean': {
      console.log('🧹 正在清理本地 SQLite SSOT 中的配件、噪音及异常低价无效记录...');
      const purged = purgeJunkCandidates();
      console.log(`✅ 已清理 ${purged} 条无效候选记录！`);
      console.log('\n📊 当前本地离线知识库统计:');
      console.table([getDbStats()]);
      process.exit(0);
      break;
    }

    case 'reviews': {
      const { positionals, options } = parseCliArgs(subArgs);
      if (options['--sync']) {
        const count = syncSellerReviewsFromSessionsAndMessages();
        console.log(`🔄 卖家评估档案已同步更新 (${count} 条会话消息分析完成)`);
      }
      const seller = positionals[0] || options['--seller'] || '';
      if (seller) {
        const rev = getSellerReview(seller);
        if (!rev) {
          console.log(`未找到卖家 ${seller} 的沟通评估记录`);
        } else {
          console.log(`📋 卖家 [${seller}] 评估详情:`);
          console.table([rev]);
        }
      } else {
        const limit = parseInt(options['--limit'] || options['-n'] || '50', 10);
        const revs = querySellerReviews({ limit });
        console.log(`📋 卖家沟通评估记录表 (${revs.length} 位卖家):`);
        printTable(revs.map((r, idx) => ({
          '#': idx + 1,
          '卖家': r.seller,
          '评级': r.status === 'responsive' ? '✅ 活跃沟通/已报价' : (r.status === 'ghosted' ? '⚠️ 曾已读不回' : (r.status === 'unfit' ? '❌ 明确无货/已关闭' : '❓ 未知')),
          '原因/最近消息': r.reason,
          '最近消息': r.last_message.slice(0, 30),
        })));
      }
      process.exit(0);
      break;
    }

    case 'sync-chats': {
      const { options } = parseCliArgs(subArgs);
      console.log('🔍 正在全量同步私信联系人与关键卖家聊天记录...');
      const inRes = runOpenCli('inbox', ['--limit', '50', '-f', 'json']);
      const sess = extractOpenCliRows(inRes.stdout);
      if (sess.length > 0) saveSessions(sess);

      console.log(`✅ 已读取 ${sess.length} 个会话`);

      // Discover sellers present in candidates table to ensure their chat history is never skipped
      const candSellers = new Set(queryCandidates({ limit: 500 }).map(c => c.seller).filter(s => s && s !== '-'));

      const targetSellers = sess.filter(s => {
        if (options['--all']) return true;
        const name = s.contact_name;
        if (candSellers.has(name)) return true;
        const msg = s.last_message || '';
        return msg.includes('吉他') || msg.includes('nexg') || msg.includes('lava') || msg.includes('琴') || msg.includes('air') || 
               msg.includes('拓展坞') || msg.includes('扩展坞') || msg.includes('绿联') || msg.includes('15375') || msg.includes('hub') || msg.includes('dock') ||
               name.includes('琴') || name.includes('乐器') || name.includes('吉他') || name.includes('音乐') || name.includes('数码') || name.includes('绿联');
      });

      console.log(`🎸 识别到 ${targetSellers.length} 位重点沟通卖家 (包含候选商品卖家、乐器与 3C 拓展坞沟通)，正在拉取聊天记录...`);
      for (const s of targetSellers) {
        try {
          console.log(`  -> 拉取 [${s.contact_name}] 聊天记录 (模拟人类随机思考间歇)...`);
          const msgRes = runOpenCli('messages', [s.contact_name, '--limit', '30', '-f', 'json']);
          const msgs = extractOpenCliRows(msgRes.stdout);
          if (msgs.length > 0) {
            saveMessages(s.contact_name, msgs);
          }
          await humanDelay(3500, 6500);
        } catch (e) {}
      }

      const revCount = syncSellerReviewsFromSessionsAndMessages();
      console.log(`\n✅ 卖家沟通评估分析完成，更新了 ${revCount} 条卖家档案！`);
      console.table(querySellerReviews({ limit: 20 }));
      process.exit(0);
      break;
    }

    case 'pick': {
      const res = spawnOpenCli(['xianyu', 'pick', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }


    case 'watch': {
      console.log('📡 正在启动闲鱼新上架与降价实时监听 (推送式实时订阅)...');
      ensureBridgeConnected();
      const isDaemonWatch = subArgs.includes('--daemon');
      const runWatchAttempt = () => (isDaemonWatch
        ? spawnOpenCli(['xianyu', 'watch', ...subArgs])
        : spawnOpenCli(['xianyu', 'watch', ...subArgs], { stdio: 'pipe', encoding: 'utf-8' }));
      const flushWatchAttempt = (attempt) => {
        if (!isDaemonWatch) {
          if (attempt.stdout) process.stdout.write(attempt.stdout);
          if (attempt.stderr) process.stderr.write(attempt.stderr);
        }
      };

      let res = runWatchAttempt();
      let retried = false;
      // 核心脆弱点自愈：若遇到浏览器扩展桥接冷启动抖动 (退出码 69)，自动等待并重试 1 次
      if (res.status === 69) {
        console.warn('⚠️ 检测到 Browser Bridge 处于冷启动或重连状态 (退出码 69)，等待 2.5s 后自动重试...');
        await new Promise((resolve) => setTimeout(resolve, 2500));
        res = runWatchAttempt();
        retried = true;
      } else if (res.status === 77) {
        // 冷唤醒态 xdomain-storage 水合竞态自愈：先用 whoami 探活并预热会话，仅在确认已登录时重试 1 次
        // 缓冲首次输出，避免重试成功后在 stdout 残留 AUTH_REQUIRED 错误 JSON 污染下游解析
        const probe = runOpenCli('whoami', ['-f', 'json']);
        if (probe.status === 0 && !probe.stdout.includes('AUTH_REQUIRED') && extractOpenCliRows(probe.stdout).length > 0) {
          console.warn('⚠️ 检测到冷唤醒会话水合竞态 (whoami 在线但首次 watch 返回 77)，等待 2.5s 后自动重试...');
          await new Promise((resolve) => setTimeout(resolve, 2500));
          res = runWatchAttempt();
          retried = true;
        }
      }
      flushWatchAttempt(res);
      if (retried && res.status === 0) {
        console.warn('✅ watch 自动重试已恢复成功，已抑制首次瞬态错误 JSON 输出');
      }
      process.exit(res.status ?? 0);
      break;
    }

    case 'track': {
      const res = spawnOpenCli(['xianyu', 'track', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'history': {
      const res = spawnOpenCli(['xianyu', 'history', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'explain':
    case 'diagnose': {
      const res = spawnOpenCli(['xianyu', 'explain', ...subArgs]);
      process.exit(res.status ?? 0);
      break;
    }

    case 'ui':
    case 'serve':
    case 'dashboard': {
      const { options } = parseCliArgs(subArgs);
      const port = Number(options['--port'] || options['-p'] || '3838');
      const noOpen = options['--no-open'] || false;
      const { url } = await startDashboardServer({ port });
      if (!noOpen) {
        const openCmd = process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
        execSync(openCmd, { stdio: 'ignore' });
      }
      console.log('按 Ctrl+C 停止 Web 服务\n');
      // Keep process running
      await new Promise(() => {});
      break;
    }

    case 'notion-sync':
    case 'notion': {
      const { options } = parseCliArgs(subArgs);
      const dbId = options['--db'] || null;
      const parentPageId = options['--parent'] || null;
      console.log('🔄 正在执行闲鱼低价监控与 Notion 数据库双向对账同步...');
      const res = await syncWithNotion({ databaseId: dbId, parentPageId });
      console.log('✅ Notion 同步完成！');
      console.log(`📋 数据库链接: ${res.notion_url}`);
      console.log(`⬇️ 从 Notion 拉回修改: ${res.pulled_from_notion} 条`);
      console.log(`⬆️ 新推送到 Notion: ${res.pushed_new_to_notion} 个任务`);
      console.log(`🔄 更新 Notion 任务指标: ${res.updated_in_notion} 个任务`);
      console.log(`⏱️ 耗时: ${res.duration_ms}ms (${res.synced_at})`);
      process.exit(0);
      break;
    }

    case 'help':
    default: {
      console.log(`
闲鱼买手情报、SQLite SSOT 与证据链监控套件 (xy-chat / xy-chat-mcp / opencli xianyu)

使用方式:
  xy-chat doctor                     诊断环境与浏览器登录态 (动态 Profile 探测)
  xy-chat whoami                     查看当前登录闲鱼身份与信用
  xy-chat personal                   查看个人主页完整概览
  xy-chat account                    查看实名与实人认证状态
  xy-chat orders [query] [--live]    查询已买到的宝贝 (本地优先 / --live 线上刷新)
  xy-chat favorites [query] [--live] 查询收藏夹 (本地优先 / --live 线上刷新)
  xy-chat inbox [query]              查看私信会话列表与未读数
  xy-chat messages <联系人>          查看指定卖家的聊天历史
  xy-chat chat <联系人> <消息>       [legacy-write · 非合规自动发货] 发送私信 (--dry-run 空跑测试)
  xy-chat search <关键词>            全网多维度二手搜索
  xy-chat detail <商品ID>            查看商品详情与卖家信用档案
  xy-chat sku <商品ID>               深度解析商品多规格/选项 (SKU 列表、各选项价格与库存)
  xy-chat seller <卖家ID/商品链接>   深度分析卖家在售SKU与砍价策略
  xy-chat candidates [category]      查询已沉淀的候选商品库 (SSOT, 支持吉他与 3C 拓展坞)
  xy-chat reviews [卖家]             查询卖家聊天评估档案 (排除已读不回/无货卖家)
  xy-chat sync-chats                 全量同步私信记录并分析卖家沟通状态 (支持吉他与数码卖家)
  xy-chat pick [target] [options]    全自动搜索、比价、风控过滤并输出最优推荐 (支持吉他预设或任意关键词如 "绿联 15375")
  xy-chat watch [query] [options]    周期性/实时监听新上架宝贝与降价动态 (支持 --webhook, --notify, --diff-only, --category, --max-price, --exclude, --iterations)
  xy-chat track [query] [options]    低价监控任务队列管理 (添加/查询/暂停/恢复/删除, 支持 --target-price, --price-floor)
  xy-chat history [query] [options]  历史价格走势、底价分析、中位数与捡漏突刺查询 (支持 --spikes-only, --target-price)
  xy-chat explain <标题/商品ID> [options] 契约可解释性诊断与底价对账 (支持 --price, --category, --exclude, --require)
  xy-chat ui [--port 3838]           启动人机协同 Web 管理中控台 (含证据链抽屉、只读本地对账与规则诊断器)
  xy-chat notion-sync                触发与 Notion 数据库双向对账同步
  xy-chat purge                      清理本地 SQLite SSOT 中的配件、噪音及异常低价无效记录
  xy-chat sync                       全量同步线上资产至本地 SQLite SSOT
  xy-chat stats                      查看本地离线库统计数据
  xy-chat-mcp                        启动只读 stdio MCP Server (纯本地 SQLite SSOT 与规则对账)

合规与双栈定位:
  - 2026-10-07 平台规则边界: 浏览器 RPA 写入不可作为合规自动发货/无人值守回复；商用卖家写操作请走官方/授权通道 (闲管家 open.goofish.pro / 阿奇索 / 官方 ISV)。
  - 双栈共存: 本包仅注册 xy-chat 与 xy-chat-mcp，不占用 goofish 命令名，可与社区 fancyboi999/goofish-cli (goofish + MCP) 并行安装。
      `);
      process.exit(0);
    }
  }
}

main().catch(err => {
  console.error('执行出错:', err);
  process.exit(1);
});
