#!/usr/bin/env node
/**
 * selftest.mjs — 零依赖自测脚本（node scripts/selftest.mjs / npm test）
 *
 * 覆盖范围：
 *  1. SSRF 过滤 isSafeTarget（含 IPv4 映射 IPv6、十进制/十六进制 IP 等绕过写法）
 *  2. 口令校验：旧格式（无盐 / 加盐 SHA-256）兼容 + 登录后自动升级为 PBKDF2
 *  3. 会话：令牌哈希存储、校验、过期、吊销、清理
 *  4. /api/setup 密码强度与非法 JSON、/api/login 限流
 *  5. Turnstile 判定（严格 / 宽松 / 密钥无效降级 / 应急关闭）
 *  6. /api/data 未登录过滤私有分组、私有链接与便签
 *  7. /api/meta 鉴权与 URL 白名单
 *  8. 响应头：CSP（nonce 覆盖全部内联脚本）、无通配 CORS、no-store
 *  9. 登录弹窗不变量（x-if 按需渲染 + autocomplete 标注）与 SRI 完整性标记
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workerSrc = readFileSync(resolve(root, '_worker.js'), 'utf8');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

const worker = await import('../_worker.js');
const {
  default: nexus, isSafeTarget, verifyCreds, makeCreds, hashText, createSession, revokeSession,
  pruneExpired, checkAuth, verifyTurnstile, adjudicateTurnstile, resolveTurnstile,
} = worker;
// Workers 运行时不允许导出字符串常量，因此版本号从源码解析
const APP_VERSION = (workerSrc.match(/const APP_VERSION = "([^"]+)"/) || [])[1];

// ---------- 测试基础设施 ----------
let passed = 0, failed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; failures.push({ name, e }); console.log('  ✗ ' + name + '\n      ' + (e && e.message)); }
}
function section(t) { console.log('\n' + t); }

/** 内存版 R2 桩：只实现 Worker 用到的 get/put/delete/list */
function makeR2(initial = {}) {
  const store = new Map(Object.entries(initial));
  const wrap = (v) => ({ json: async () => JSON.parse(v), text: async () => v });
  return {
    store,
    async get(key) { return store.has(key) ? wrap(store.get(key)) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = '', limit = 1000 } = {}) {
      return { objects: [...store.keys()].filter(k => k.startsWith(prefix)).slice(0, limit).map(key => ({ key })) };
    },
  };
}
const makeEnv = (r2, extra = {}) => ({ NAV_R2: r2, ...extra });
const jsonReq = (path, body, headers = {}) => new Request('https://nav.test' + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const originalFetch = globalThis.fetch;

// ---------- 1. SSRF 过滤 ----------
section('1. SSRF 过滤 isSafeTarget');
await test('放行正常公网地址', () => {
  for (const u of ['https://example.com', 'http://example.com/a?b=1', 'https://8.8.8.8/', 'https://[2606:4700:4700::1111]/', 'https://[2a00:1450:4001:80b::200e]/']) {
    assert.equal(isSafeTarget(u), true, u);
  }
});
await test('拦截内网 / 保留地址 / 非 http 协议', () => {
  const bad = [
    'ftp://example.com', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x',
    'http://localhost', 'http://a.localhost', 'http://foo.local', 'http://x.internal', 'http://printer.home.arpa',
    'http://127.0.0.1', 'http://10.1.2.3', 'http://172.16.0.1', 'http://172.31.255.255', 'http://192.168.1.1',
    'http://169.254.169.254', 'http://100.64.0.1', 'http://0.0.0.0', 'http://224.0.0.1', 'http://255.255.255.255',
    'http://198.18.0.1', 'http://192.0.2.1', 'http://198.51.100.1', 'http://203.0.113.1', 'http://192.0.0.1',
    'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/',
  ];
  for (const u of bad) assert.equal(isSafeTarget(u), false, u);
});
await test('拦截 IPv6 本地 / 映射地址（旧版可被 [::ffff:127.0.0.1] 绕过）', () => {
  for (const u of ['http://[::1]/', 'http://[::]/', 'http://[fc00::1]/', 'http://[fd12::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:192.168.1.1]/']) {
    assert.equal(isSafeTarget(u), false, u);
  }
});

// ---------- 2. 口令校验与升级 ----------
section('2. 口令校验（旧格式兼容 + PBKDF2 升级）');
await test('旧格式：无盐 SHA-256 可通过并标记升级', async () => {
  const r2 = makeR2({ admin_hash: JSON.stringify({ username: 'admin', password: await hashText('oldpass') }) });
  const r = await verifyCreds(makeEnv(r2), 'admin', 'oldpass');
  assert.deepEqual(r, { username: 'admin', needsUpgrade: true });
  assert.equal(await verifyCreds(makeEnv(r2), 'admin', 'wrong'), null);
});
await test('旧格式：加盐 SHA-256 可通过并标记升级', async () => {
  const salt = 'a1b2c3d4e5f60718';
  const r2 = makeR2({ admin_hash: JSON.stringify({ username: 'admin', salt, password: await hashText(salt + 's3cret!') }) });
  assert.deepEqual(await verifyCreds(makeEnv(r2), 'admin', 's3cret!'), { username: 'admin', needsUpgrade: true });
  assert.equal(await verifyCreds(makeEnv(r2), 'admin', 's3cret'), null);
});
await test('PBKDF2 格式：正确通过、错误拒绝、无需升级', async () => {
  const creds = await makeCreds('boss', 'correct horse battery');
  assert.equal(creds.algo, 'pbkdf2-sha256');
  assert.equal(creds.iterations, 100000);
  assert.match(creds.salt, /^[a-f0-9]{32}$/);
  assert.match(creds.password, /^[a-f0-9]{64}$/);
  const r2 = makeR2({ admin_hash: JSON.stringify(creds) });
  assert.deepEqual(await verifyCreds(makeEnv(r2), 'boss', 'correct horse battery'), { username: 'boss', needsUpgrade: false });
  assert.equal(await verifyCreds(makeEnv(r2), 'boss', 'wrong'), null);
  assert.equal(await verifyCreds(makeEnv(r2), 'other', 'correct horse battery'), null);
  assert.equal(await verifyCreds(makeEnv(r2), 'boss', undefined), null);
  assert.equal(await verifyCreds(makeEnv(r2), 'boss', ''), null);
});
await test('PBKDF2 同口令不同盐产生不同哈希', async () => {
  const a = await makeCreds('u', 'same-password-1');
  const b = await makeCreds('u', 'same-password-1');
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.password, b.password);
});

// ---------- 3. 会话 ----------
section('3. 会话令牌（哈希存储 / 过期 / 吊销 / 清理）');
await test('createSession 返回 Bearer 令牌，R2 中只存哈希不存明文', async () => {
  const r2 = makeR2();
  const hdr = await createSession(makeEnv(r2), 'admin');
  assert.match(hdr, /^Bearer [a-f0-9]{64}$/);
  const raw = hdr.slice(7);
  assert.equal(r2.store.has('session_' + raw), false, 'R2 不应存明文令牌');
  assert.equal(r2.store.has('session_' + (await hashText(raw))), true, 'R2 应存 sha256(token)');
});
await test('checkAuth 认可有效令牌、拒绝伪造与过期令牌', async () => {
  const r2 = makeR2();
  const env = makeEnv(r2);
  const hdr = await createSession(env, 'admin');
  assert.equal(await checkAuth(new Request('https://nav.test/api/check', { headers: { Authorization: hdr } }), env), true);
  assert.equal(await checkAuth(new Request('https://nav.test/api/check', { headers: { Authorization: 'Bearer ' + 'a'.repeat(64) } }), env), false);
  assert.equal(await checkAuth(new Request('https://nav.test/api/check'), env), false);
  // 手动把过期时间改到过去
  const key = 'session_' + (await hashText(hdr.slice(7)));
  r2.store.set(key, JSON.stringify({ u: 'admin', exp: Date.now() - 1000 }));
  assert.equal(await checkAuth(new Request('https://nav.test/api/check', { headers: { Authorization: hdr } }), env), false);
});
await test('revokeSession 按哈希删除令牌', async () => {
  const r2 = makeR2();
  const env = makeEnv(r2);
  const hdr = await createSession(env, 'admin');
  await revokeSession(env, hdr);
  assert.equal(await checkAuth(new Request('https://nav.test/x', { headers: { Authorization: hdr } }), env), false);
});
await test('pruneExpired 清理过期键、保留有效键', async () => {
  const future = Date.now() + 60000, past = Date.now() - 1000;
  const r2 = makeR2({
    session_old: JSON.stringify({ u: 'a', exp: past }), session_ok: JSON.stringify({ u: 'a', exp: future }),
    login_fail_1: JSON.stringify({ count: 2, until: past }), diag_2: JSON.stringify({ count: 1, until: future }),
    admin_hash: '{"keep":true}',
  });
  await pruneExpired(makeEnv(r2));
  assert.deepEqual([...r2.store.keys()].sort(), ['admin_hash', 'diag_2', 'session_ok']);
});

// ---------- 4. setup / login 路由 ----------
section('4. /api/setup 与 /api/login');
await test('setup：短密码 400、非法 JSON 400、空用户名 400', async () => {
  const env = makeEnv(makeR2());
  let res = await nexus.fetch(jsonReq('/api/setup', { username: 'admin', password: '1234567' }), env);
  assert.equal(res.status, 400); assert.match((await res.json()).message, /至少需要 8 位/);
  res = await nexus.fetch(jsonReq('/api/setup', '{not json'), env);
  assert.equal(res.status, 400);
  res = await nexus.fetch(jsonReq('/api/setup', { username: '  ', password: 'longenough' }), env);
  assert.equal(res.status, 400);
});
await test('setup：成功写入 PBKDF2 记录并返回可用令牌；重复 setup 403', async () => {
  const r2 = makeR2(); const env = makeEnv(r2);
  const res = await nexus.fetch(jsonReq('/api/setup', { username: 'admin', password: 'strong-pass-1' }), env);
  assert.equal(res.status, 200);
  const { token } = await res.json();
  const saved = JSON.parse(r2.store.get('admin_hash'));
  assert.equal(saved.algo, 'pbkdf2-sha256'); assert.equal(saved.salt.length, 32);
  assert.equal(await checkAuth(new Request('https://nav.test/x', { headers: { Authorization: token } }), env), true);
  const again = await nexus.fetch(jsonReq('/api/setup', { username: 'hacker', password: 'strong-pass-2' }), env);
  assert.equal(again.status, 403);
});
await test('login：旧格式登录成功后自动升级为 PBKDF2，且新口令可继续登录', async () => {
  const salt = '0123456789abcdef';
  const r2 = makeR2({ admin_hash: JSON.stringify({ username: 'admin', salt, password: await hashText(salt + 'legacy-pass') }) });
  const env = makeEnv(r2);
  const res = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'legacy-pass' }), env);
  assert.equal(res.status, 200);
  const saved = JSON.parse(r2.store.get('admin_hash'));
  assert.equal(saved.algo, 'pbkdf2-sha256');
  assert.notEqual(saved.salt, salt);
  const res2 = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'legacy-pass' }), env);
  assert.equal(res2.status, 200);
  const bad = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'nope' }), env);
  assert.equal(bad.status, 401);
});
await test('login：同一 IP 连续失败 8 次后第 9 次返回 429', async () => {
  const env = makeEnv(makeR2({ admin_hash: JSON.stringify(await makeCreds('admin', 'right-password')) }));
  const ip = { 'CF-Connecting-IP': '203.0.113.9' };
  for (let i = 0; i < 8; i++) {
    const r = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'wrong-' + i }, ip), env);
    assert.equal(r.status, 401, '第 ' + (i + 1) + ' 次应为 401');
  }
  const locked = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'right-password' }, ip), env);
  assert.equal(locked.status, 429);
  const d = await locked.json();
  assert.equal(d.error, 'too_many_attempts'); assert.ok(d.retryAfter > 0);
});
await test('login：非法 JSON 返回 400 而非 500', async () => {
  const env = makeEnv(makeR2());
  const res = await nexus.fetch(jsonReq('/api/login', '{bad'), env);
  assert.equal(res.status, 400);
});

// ---------- 5. Turnstile ----------
section('5. Turnstile 判定');
function stubSiteverify() {
  globalThis.fetch = async (url, init) => {
    const fd = init.body;
    const secret = fd.get('secret'), token = fd.get('response');
    let out;
    if (secret === 'bad-secret') out = { success: false, 'error-codes': ['invalid-input-secret'] };
    else if (token === 'valid-token') out = { success: true, 'error-codes': [] };
    else out = { success: false, 'error-codes': ['invalid-input-response'] };
    return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } });
  };
}
await test('resolveTurnstile：未配置 / 环境变量 / 应急关闭', async () => {
  assert.equal((await resolveTurnstile(makeEnv(makeR2()))).enabled, false);
  const envTs = makeEnv(makeR2(), { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' });
  const r = await resolveTurnstile(envTs);
  assert.equal(r.enabled, true); assert.equal(r.source, 'env');
  const r2 = makeR2({ sys_turnstile_off: '1' });
  assert.equal((await resolveTurnstile(makeEnv(r2, { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' }))).source, 'emergency-off');
});
await test('verifyTurnstile / adjudicateTurnstile：严格、宽松、密钥无效降级', async () => {
  stubSiteverify();
  const strict = { enabled: true, secretKey: 'good-secret', mode: 'strict' };
  assert.equal((await adjudicateTurnstile('valid-token', strict, '1.1.1.1')).pass, true);
  const missing = await adjudicateTurnstile('', strict, '1.1.1.1');
  assert.equal(missing.pass, false); assert.deepEqual(missing.codes, ['missing-input-response']);
  const lenient = await adjudicateTurnstile('', { ...strict, mode: 'lenient' }, '1.1.1.1');
  assert.equal(lenient.pass, true); assert.match(lenient.warning, /宽松模式/);
  const broken = await adjudicateTurnstile('', { ...strict, secretKey: 'bad-secret' }, '1.1.1.1');
  assert.equal(broken.pass, true); assert.match(broken.warning, /密钥无效/);
  const v = await verifyTurnstile('valid-token', 'bad-secret', '1.1.1.1');
  assert.equal(v.ok, false); assert.equal(v.configError, true);
});
globalThis.fetch = originalFetch;

// ---------- 6. /api/data 未登录过滤 ----------
section('6. /api/data 匿名访问过滤');
await test('未登录：隐藏私有分组、私有链接与 memo，保留公开内容', async () => {
  const nav = [
    { id: 'g1', name: '公开', isPrivate: false, items: [{ id: 'a', title: 'A', url: 'https://a.com', isPrivate: false }, { id: 'b', title: 'B', url: 'https://b.com', isPrivate: true }] },
    { id: 'g2', name: '私密', isPrivate: true, items: [{ id: 'c', title: 'C', url: 'https://c.com', isPrivate: false }] },
  ];
  const settings = { bgType: 'bing', memo: 'secret memo', customSearchUrl: 'https://s/' };
  const env = makeEnv(makeR2({ nav_data: JSON.stringify(nav), nav_settings: JSON.stringify(settings) }));
  const res = await nexus.fetch(new Request('https://nav.test/api/data'), env);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.data.length, 1);
  assert.deepEqual(d.data[0].items.map(i => i.id), ['a']);
  assert.equal(d.settings.memo, undefined);
  assert.equal(d.settings.bgType, 'bing');
});
await test('未登录 POST /api/data 返回 401', async () => {
  const env = makeEnv(makeR2());
  const res = await nexus.fetch(jsonReq('/api/data', { groups: [] }), env);
  assert.equal(res.status, 401);
});

// ---------- 7. /api/meta 鉴权 ----------
section('7. /api/meta 鉴权与白名单');
await test('未登录 401；已登录但内网地址 400；非法 URL 400', async () => {
  const r2 = makeR2(); const env = makeEnv(r2);
  let res = await nexus.fetch(new Request('https://nav.test/api/meta?url=' + encodeURIComponent('https://example.com')), env);
  assert.equal(res.status, 401);
  const token = await createSession(env, 'admin');
  const auth = { Authorization: token };
  res = await nexus.fetch(new Request('https://nav.test/api/meta?url=' + encodeURIComponent('http://127.0.0.1/'), { headers: auth }), env);
  assert.equal(res.status, 400);
  res = await nexus.fetch(new Request('https://nav.test/api/meta?url=' + encodeURIComponent('http://[::ffff:127.0.0.1]/'), { headers: auth }), env);
  assert.equal(res.status, 400);
  res = await nexus.fetch(new Request('https://nav.test/api/meta', { headers: auth }), env);
  assert.equal(res.status, 400);
});
await test('safeFetch 拒绝重定向到内网地址', async () => {
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/admin' } });
  await assert.rejects(() => worker.safeFetch('https://example.com'), /url_not_allowed/);
  globalThis.fetch = originalFetch;
});

// ---------- 8. 响应头 ----------
section('8. 响应头（CSP / CORS / no-store）');
await test('HTML 响应带 CSP，nonce 覆盖所有内联脚本', async () => {
  const res = await nexus.fetch(new Request('https://nav.test/'), makeEnv(makeR2()));
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-src https:\/\/challenges\.cloudflare\.com/);
  const nonce = (csp.match(/'nonce-([a-f0-9]+)'/) || [])[1];
  assert.ok(nonce && nonce.length >= 16, 'CSP 应包含随机 nonce');
  const html = await res.text();
  const inlineScripts = html.match(/<script(?![^>]*\bsrc=)[^>]*>/g) || [];
  assert.ok(inlineScripts.length >= 3, '应至少有 3 个内联脚本');
  for (const tag of inlineScripts) assert.ok(tag.includes('nonce="' + nonce + '"'), '内联脚本缺少 nonce: ' + tag);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
});
await test('两次请求 nonce 不同', async () => {
  const env = makeEnv(makeR2());
  const a = (await nexus.fetch(new Request('https://nav.test/'), env)).headers.get('content-security-policy');
  const b = (await nexus.fetch(new Request('https://nav.test/'), env)).headers.get('content-security-policy');
  assert.notEqual((a.match(/nonce-([a-f0-9]+)/) || [])[1], (b.match(/nonce-([a-f0-9]+)/) || [])[1]);
});
await test('API 响应无通配 CORS，带 no-store 与 nosniff', async () => {
  const env = makeEnv(makeR2());
  for (const req of [new Request('https://nav.test/api/status'), new Request('https://nav.test/api/data'), new Request('https://nav.test/api/meta?url=https://example.com', { method: 'OPTIONS' })]) {
    const res = await nexus.fetch(req, env);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
});

// ---------- 9. 前端不变量与版本 ----------
section('9. 登录弹窗不变量 / SRI / 版本一致性');
await test('登录弹窗保持 x-if 按需渲染，且用户名/密码框保留 autocomplete', () => {
  assert.ok(workerSrc.includes('<template x-if="modals.login">'));
  assert.ok(!workerSrc.includes('x-show="modals.login"'));
  assert.ok(workerSrc.includes('autocomplete="username"'));
  assert.ok(workerSrc.includes('autocomplete="current-password"'));
  assert.ok(workerSrc.includes('autocomplete="new-password"'));
});
await test('页面不再包含内联事件处理器（onerror/onload/onclick=）', () => {
  const htmlPart = workerSrc.slice(workerSrc.indexOf('const HTML_TEMPLATE'), workerSrc.indexOf('async function hashText'));
  assert.equal(/\son(click|error|load|change|input|submit)="/.test(htmlPart), false);
});
await test('Alpine / Sortable / FontAwesome 带 SRI 与 crossorigin', () => {
  assert.ok(workerSrc.includes('alpinejs@3.13.3/dist/cdn.min.js" integrity="sha384-'));
  assert.ok(workerSrc.includes('sortablejs@1.15.0/Sortable.min.js" integrity="sha384-'));
  assert.ok(workerSrc.includes('font-awesome/6.4.2/css/all.min.css" integrity="sha384-'));
  assert.ok((workerSrc.match(/crossorigin="anonymous"/g) || []).length >= 3);
});
await test('前端调用 /api/meta 时携带 Authorization 头', () => {
  assert.ok(workerSrc.includes("'/api/meta?url=' + encodeURIComponent(this.linkForm.url), { headers: this.token"));
});
await test('版本号三处对齐（_worker.js / package.json / 页脚派生）', () => {
  assert.equal(APP_VERSION, pkg.version);
  assert.ok(workerSrc.includes('Nexus v${APP_VERSION}'));
});
await test('worker 源码不再使用单轮 SHA-256 存储新口令', () => {
  const credsBlock = workerSrc.slice(workerSrc.indexOf('async function makeCreds'), workerSrc.indexOf('async function revokeSession'));
  assert.ok(credsBlock.includes('pbkdf2Hash'));
  assert.ok(!/password:\s*await hashText/.test(credsBlock));
});

// ---------- 汇总 ----------
console.log('\n' + '─'.repeat(48));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  for (const f of failures) console.error('\n[FAIL] ' + f.name + '\n' + (f.e && f.e.stack || f.e));
  process.exit(1);
}
console.log('全部通过 ✅');
