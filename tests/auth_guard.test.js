import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkAuth,
  dismissBaxiaDialog,
  getGoofishPageState,
  AuthRequiredError,
} from '../clis/goofish/_shared.js';

function makeMockPage({ url = 'https://www.goofish.com/personal', elements = {}, bodyText = '', spies = {} }) {
  return {
    tryNativeDrag: spies.tryNativeDrag,
    tryNativeClick: spies.tryNativeClick,
    evaluate: async (fn) => {
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      globalThis.window = { location: { href: url } };
      globalThis.document = {
        body: { innerText: bodyText },
        querySelectorAll: (selector) => {
          const matched = [];
          for (const [key, list] of Object.entries(elements)) {
            if (selector.includes(key)) matched.push(...list);
          }
          return matched;
        },
        querySelector: (selector) => {
          for (const [key, list] of Object.entries(elements)) {
            if (selector.includes(key) && list.length > 0) return list[0];
          }
          // Support attribute substring checks like iframe[src*="passport.goofish.com"]
          if (selector.includes('passport.goofish.com') || selector.includes('login.m.taobao.com')) {
            const iframes = elements.iframe || [];
            const found = iframes.find(f => {
              const s = String(f.src || '');
              return s.includes('passport.goofish.com') || s.includes('login.m.taobao.com');
            });
            if (found) return found;
          }
          return null;
        },
      };
      try {
        return fn();
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
      }
    },
  };
}

test('Auth Guard: rejects logged-out Goofish DOM containing <a href="/personal">登录</a>', async () => {
  const loggedOutPage = makeMockPage({
    url: 'https://www.goofish.com/personal',
    elements: {
      'a[href*="/personal"]': [{ innerText: '登录', children: [] }],
      'button, a, span': [{ innerText: '登录', children: [] }],
    },
    bodyText: '登录 首页 我的闲鱼',
  });

  await assert.rejects(
    () => checkAuth(loggedOutPage),
    (err) => err instanceof AuthRequiredError || err.exitCode === 77
  );
});

test('Auth Guard: accepts genuine logged-in Goofish DOM with non-login nickname', async () => {
  const loggedInPage = makeMockPage({
    url: 'https://www.goofish.com/personal',
    elements: {
      'a[href*="/personal"]': [{ innerText: '测试买家账号', children: [] }],
      'div[class*="infoCenter--"]': [{ innerText: '16 粉丝 11 关注', children: [] }],
    },
    bodyText: '编辑资料 16 粉丝 11 关注',
  });

  const ok = await checkAuth(loggedInPage);
  assert.equal(ok, true);
});

test('Auth Guard: rejects /search page embedding passport.goofish.com mini_login iframe despite background feed', async () => {
  const searchWithLoginModal = makeMockPage({
    url: 'https://www.goofish.com/search?q=nexg%202n',
    elements: {
      iframe: [{
        src: 'https://passport.goofish.com/mini_login.htm?appName=xianyu',
        getBoundingClientRect: () => ({ width: 856, height: 454, left: 100, top: 100 }),
      }],
      'a[href*="/personal"]': [],
    },
    bodyText: '登录 订单 发闲置 消息',
  });

  await assert.rejects(
    () => checkAuth(searchWithLoginModal),
    (err) => err instanceof AuthRequiredError || err.exitCode === 77
  );
});

test('Baxia Guard: dismissBaxiaDialog ignores mini_login and xdomain-storage iframes', async () => {
  let dragged = false;
  let clicked = false;
  const pageWithLoginIframe = makeMockPage({
    url: 'https://www.goofish.com/search?q=nexg',
    elements: {
      iframe: [{
        src: 'https://passport.goofish.com/mini_login.htm',
        getBoundingClientRect: () => ({ width: 856, height: 454, left: 100, top: 100 }),
      }],
    },
    spies: {
      tryNativeDrag: async () => { dragged = true; },
      tryNativeClick: async () => { clicked = true; },
    },
  });

  await dismissBaxiaDialog(pageWithLoginIframe);
  assert.equal(dragged, false);
  assert.equal(clicked, false);
});

test('Baxia Guard: ordinary listing text does not spoof a security challenge', async () => {
  const page = makeMockPage({
    url: 'https://www.goofish.com/item?id=100000000010',
    bodyText: '商品说明：该设备支持安全验证，并提供验证码登录说明。',
  });

  assert.equal(await getGoofishPageState(page), 'ok');
});

test('Adapter Contract Gate: watch.js, search.js, and checkout.js enforce unconditional checkAuth', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['clis/goofish/watch.js', 'clis/goofish/search.js', 'clis/goofish/checkout.js']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf-8');
    assert.match(src, /await\s+checkAuth\s*\(\s*page\s*\)/, `${rel} must invoke await checkAuth(page)`);
    assert.doesNotMatch(
      src,
      /if\s*\(\s*!Array\.isArray\(items\)\s*\|\|\s*items\.length\s*===\s*0\s*\)\s*\{\s*await\s+checkAuth/,
      `${rel} must NOT gate checkAuth behind items.length === 0`
    );
  }
});

test('Doctor & Bridge Contract Gate: xy-chat doctor probes search Baxia gate and polls bridge readiness', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cliSrc = fs.readFileSync(path.join(root, 'bin/xy-chat.js'), 'utf-8');
  assert.match(cliSrc, /getConnectedBridgeStatus/, 'bin/xy-chat.js must poll bridge readiness after launch');
  assert.match(cliSrc, /resolveChromeProfileDir/, 'bin/xy-chat.js must avoid launching missing Chrome profile dirs');
  assert.match(cliSrc, /runOpenCli\('search'/, 'bin/xy-chat.js doctor must probe /search Baxia auth gate');
  assert.match(cliSrc, /!authOk \|\| !searchOk/, 'bin/xy-chat.js doctor must fail non-zero when /search is Baxia-gated');
  assert.match(cliSrc, /res\.status === 77[\s\S]*runOpenCli\('whoami'/, 'bin/xy-chat.js watch must probe whoami before retrying transient exit 77');
});

test('Auth Guard Hydration Retry: recovers when xdomain-storage hydrates after initial shell without masking real logouts', async () => {
  let evalCount = 0;
  const hydratingPage = {
    evaluate: async (fn) => {
      evalCount += 1;
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      globalThis.window = { location: { href: 'https://www.goofish.com/personal' } };
      const isHydrated = evalCount >= 2;
      globalThis.document = {
        body: { innerText: isHydrated ? '编辑资料 18 粉丝 11 关注' : '登录 首页' },
        querySelectorAll: (selector) => {
          if (selector.includes('a[href*="/personal"]')) {
            return [{ innerText: isHydrated ? '测试用户' : '登录', children: [] }];
          }
          if (selector.includes('button, a, span')) {
            return [{ innerText: isHydrated ? '测试用户' : '登录', children: [] }];
          }
          return [];
        },
        querySelector: () => null,
      };
      try {
        return fn();
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
      }
    },
  };

  const ok = await checkAuth(hydratingPage, { allowHydrationRetry: true, hydrationWaitSec: 0.01 });
  assert.equal(ok, true);
  assert.equal(evalCount, 2);

  const trulyLoggedOut = makeMockPage({
    url: 'https://www.goofish.com/personal',
    elements: {
      'a[href*="/personal"]': [{ innerText: '登录', children: [] }],
      'button, a, span': [{ innerText: '登录', children: [] }],
    },
    bodyText: '登录 首页',
  });
  await assert.rejects(
    () => checkAuth(trulyLoggedOut, { allowHydrationRetry: true, hydrationWaitSec: 0.01 }),
    (err) => err instanceof AuthRequiredError || err.exitCode === 77
  );
});

test('Auth Guard Progressive Hydration Schedule: recovers on later poll attempt and fails closed after schedule', async () => {
  let evalCount = 0;
  const waited = [];
  const slowHydratingPage = {
    wait: async (sec) => { waited.push(sec); },
    evaluate: async (fn) => {
      evalCount += 1;
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      globalThis.window = { location: { href: 'https://www.goofish.com/search?q=test' } };
      const isHydrated = evalCount >= 3;
      globalThis.document = {
        body: { innerText: isHydrated ? '消息 发闲置 我的闲鱼' : '登录 首页' },
        querySelectorAll: (selector) => {
          if (selector.includes('a[href*="/personal"]')) {
            return isHydrated ? [{ innerText: '测试买家', children: [] }] : [{ innerText: '登录', children: [] }];
          }
          if (selector.includes('button, a, span')) {
            return isHydrated ? [] : [{ innerText: '登录', children: [] }];
          }
          return [];
        },
        querySelector: () => null,
      };
      try {
        return fn();
      } finally {
        globalThis.window = prevWindow;
        globalThis.document = prevDocument;
      }
    },
  };

  const ok = await checkAuth(slowHydratingPage, { allowHydrationRetry: true, hydrationWaitSchedule: [0.01, 0.02] });
  assert.equal(ok, true);
  assert.equal(evalCount, 3);
  assert.deepEqual(waited, [0.01, 0.02]);

  const stayedLoggedOutWaits = [];
  const loggedOutPage = makeMockPage({
    url: 'https://www.goofish.com/search?q=test',
    elements: {
      'a[href*="/personal"]': [{ innerText: '登录', children: [] }],
      'button, a, span': [{ innerText: '登录', children: [] }],
    },
    bodyText: '登录 首页',
  });
  loggedOutPage.wait = async (sec) => { stayedLoggedOutWaits.push(sec); };
  await assert.rejects(
    () => checkAuth(loggedOutPage, { allowHydrationRetry: true, hydrationWaitSchedule: [0.01, 0.02] }),
    (err) => err instanceof AuthRequiredError || err.exitCode === 77
  );
  assert.deepEqual(stayedLoggedOutWaits, [0.01, 0.02]);
});

test('Watch Retry Output Purity: suppresses transient AUTH_REQUIRED JSON on recovered retry and preserves exit 77 on real logout', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'goofish-watch-retry-'));
  try {
    const stateFile = path.join(tmpDir, 'count');
    const stubBin = path.join(tmpDir, 'opencli');
    const stubCode = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = process.env.STUB_MODE || 'recover';
if (args[0] === 'daemon' && args[1] === 'status') {
  console.log(JSON.stringify({ ok: true, data: { extensionConnected: true, profiles: [{ contextId: 'stub', extensionConnected: true, default: true }] } }));
  process.exit(0);
}
if (args[0] === 'xianyu' && args[1] === 'whoami') {
  if (mode === 'logged_out') {
    console.log(JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', exitCode: 77 } }));
    process.exit(77);
  }
  if (mode === 'empty_whoami') {
    console.log(JSON.stringify({ ok: true, data: [] }));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: true, data: [{ nick: 'TestUser', status: 'active' }] }));
  process.exit(0);
}
if (args[0] === 'xianyu' && args[1] === 'watch') {
  const n = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8')) : 0;
  fs.writeFileSync(${JSON.stringify(stateFile)}, String(n + 1));
  if (n === 0 || mode !== 'recover') {
    console.log(JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'Not logged in to goofish', exitCode: 77 } }));
    process.exit(77);
  }
  console.log(JSON.stringify({ ok: true, data: [] }));
  process.exit(0);
}
process.exit(1);
`;
    fs.writeFileSync(stubBin, stubCode, { mode: 0o755 });

    // Case 1: transient 77 recovers after whoami -> stdout has NO AUTH_REQUIRED JSON, stderr records recovery
    const recovered = spawnSync(process.execPath, ['bin/xy-chat.js', 'watch', '--iterations', '1', '--diff-only'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, OPENCLI_BIN: stubBin, STUB_MODE: 'recover' },
      timeout: 20000,
    });
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.doesNotMatch(recovered.stdout, /AUTH_REQUIRED/);
    assert.match(recovered.stdout, /\{"ok":true,"data":\[\]\}/);
    assert.match(recovered.stderr, /冷唤醒会话水合竞态/);
    assert.match(recovered.stderr, /已抑制首次瞬态错误 JSON 输出/);

    // Case 2: real logout -> preserves original AUTH_REQUIRED envelope and exits 77 without retry
    fs.rmSync(stateFile, { force: true });
    const loggedOut = spawnSync(process.execPath, ['bin/xy-chat.js', 'watch', '--iterations', '1', '--diff-only'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, OPENCLI_BIN: stubBin, STUB_MODE: 'logged_out' },
      timeout: 20000,
    });
    assert.equal(loggedOut.status, 77);
    assert.match(loggedOut.stdout, /AUTH_REQUIRED/);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), '1');

    // Case 3: empty whoami envelope must not trigger a spurious retry
    fs.rmSync(stateFile, { force: true });
    const emptyProbe = spawnSync(process.execPath, ['bin/xy-chat.js', 'watch', '--iterations', '1', '--diff-only'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, OPENCLI_BIN: stubBin, STUB_MODE: 'empty_whoami' },
      timeout: 20000,
    });
    assert.equal(emptyProbe.status, 77);
    assert.match(emptyProbe.stdout, /AUTH_REQUIRED/);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), '1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auth Guard Diagnostics: emits sanitized failure reason without query tokens on AUTH_REQUIRED', async () => {
  const cases = [
    {
      name: 'auth_redirect',
      page: makeMockPage({
        url: 'https://passport.goofish.com/mini_login.htm?token=secret123',
        bodyText: '扫码登录',
      }),
      expectedReason: 'auth_redirect',
      expectedUrl: 'https://passport.goofish.com/mini_login.htm',
    },
    {
      name: 'login_iframe',
      page: makeMockPage({
        url: 'https://www.goofish.com/search?q=nexg&secret=abc',
        elements: {
          iframe: [{ src: 'https://passport.goofish.com/mini_login.htm' }],
        },
        bodyText: '搜索结果',
      }),
      expectedReason: 'login_iframe',
      expectedUrl: 'https://www.goofish.com/search',
    },
    {
      name: 'login_button',
      page: makeMockPage({
        url: 'https://www.goofish.com/personal?sid=xyz',
        elements: {
          'a[href*="/personal"]': [{ innerText: '登录', children: [] }],
          'button, a, span': [{ innerText: '登录', children: [] }],
        },
        bodyText: '登录 首页',
      }),
      expectedReason: 'login_button',
      expectedUrl: 'https://www.goofish.com/personal',
    },
    {
      name: 'missing_markers',
      page: makeMockPage({
        url: 'https://www.goofish.com/personal?tab=1',
        bodyText: '加载中',
      }),
      expectedReason: 'missing_markers',
      expectedUrl: 'https://www.goofish.com/personal',
    },
  ];

  for (const tc of cases) {
    const diagnostics = [];
    tc.page.wait = async () => {};
    await assert.rejects(
      () => checkAuth(tc.page, {
        allowHydrationRetry: true,
        hydrationWaitSchedule: [0.01],
        onDiagnostic: (line) => diagnostics.push(line),
      }),
      (err) => err instanceof AuthRequiredError || err.exitCode === 77,
      tc.name
    );
    assert.equal(diagnostics.length, 1, tc.name);
    assert.match(diagnostics[0], new RegExp(`reason=${tc.expectedReason}\\b`), tc.name);
    assert.match(diagnostics[0], new RegExp(`url=${tc.expectedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`), tc.name);
    assert.match(diagnostics[0], /attempts=2 waited_sec=0\.01/, tc.name);
    assert.doesNotMatch(diagnostics[0], /secret123|secret=abc|sid=xyz/, tc.name);
  }
});
