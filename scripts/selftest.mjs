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
 *  8. 响应头：CSP（nonce 覆盖全部内联脚本）、无通配 CORS、no-store、HSTS / Permissions-Policy
 *  9. 登录弹窗不变量（x-if 按需渲染 + autocomplete 标注）、搜索框防自动填充与 SRI 完整性标记
 * 10. 修改密码：鉴权、当前密码校验、强度校验、吊销其他会话
 * 11. 数据接口健壮性：损坏 JSON 容错、非法结构 400、字节级 4MB 限制
 * 12. JSON 请求体校验（null / 数组 / 非法 JSON）与 SSRF 规则补充
 * 13. 弹窗无障碍属性与版本一致性
 * 14. 设置面板事务回滚（快照 / 确认 / 回滚 / 提交）与全局快捷键守卫、IME 组合保护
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
  revokeOtherSessions, readJsonObject, pruneExpired, checkAuth, verifyTurnstile, adjudicateTurnstile, resolveTurnstile,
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

/** 取首页 HTML 中最大的内联脚本（前端 app()）并真实执行，返回 app 实例；调用方负责准备 window/document/localStorage 桩 */
async function loadPageApp() {
  const res = await nexus.fetch(new Request('https://nav.test/'), makeEnv(makeR2()));
  const html = await res.text();
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const big = scripts.reduce((a, b) => a.length > b.length ? a : b);
  return new Function(big + '; return app();')();
}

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
await test('setup：重新初始化后旧会话全部失效，新令牌可用', async () => {
  const r2 = makeR2(); const env = makeEnv(r2);
  const old = await createSession(env, 'admin');
  const res = await nexus.fetch(jsonReq('/api/setup', { username: 'admin', password: 'strong-pass-1' }), env);
  assert.equal(res.status, 200);
  assert.equal(await checkAuth(new Request('https://nav.test/x', { headers: { Authorization: old } }), env), false);
  const { token } = await res.json();
  assert.equal(await checkAuth(new Request('https://nav.test/x', { headers: { Authorization: token } }), env), true);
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
});
await test('设置面板不再使用 type="password"（改用 CSS 遮蔽），避免打开设置时触发密码管理器灌入搜索框', () => {
  // 页面里不应存在任何静态 type="password" 输入框：唯一的口令框在登录弹窗内，由 :type 动态切换
  assert.ok(!/<input\b[^>]*\btype="password"/.test(workerSrc), '不应存在静态 type="password" 输入框');
  const start = workerSrc.lastIndexOf('<template x-if="modals.settings">');
  const end = workerSrc.indexOf('<div x-show="confirmBox.show"', start);
  assert.ok(start > 0 && end > start, '应能定位设置面板模板');
  const settingsBlock = workerSrc.slice(start, end);
  assert.ok(!/autocomplete="(current|new)-password"/.test(settingsBlock), '设置面板不应带口令类 autocomplete 标注');
  assert.ok(settingsBlock.includes('secret-input'), '设置面板敏感输入框应使用 .secret-input 遮蔽');
  assert.ok(workerSrc.includes('.secret-input { -webkit-text-security: disc;'));
  assert.ok(settingsBlock.includes('pwdReveal') && settingsBlock.includes('tsReveal'), '应提供显示 / 隐藏切换');
});
await test('搜索框防自动填充：无 name、autocomplete=off、忽略标记齐全且有常驻运行时守护', () => {
  const tag = (workerSrc.match(/<input x-ref="searchInput"[\s\S]*?>/) || [''])[0];
  assert.ok(tag, '应存在搜索输入框');
  assert.ok(tag.includes('autocomplete="off"'));
  assert.ok(!/\sname\s*=/.test(tag), '搜索框不应带 name 属性（避免浏览器表单历史）');
  for (const marker of ['data-form-type="other"', 'data-lpignore="true"', 'data-1p-ignore', 'data-bwignore="true"']) {
    assert.ok(tag.includes(marker), '缺少忽略标记 ' + marker);
  }
  // 运行时守护：事件拦截 + 持续轮询 + 生命周期兜底
  assert.ok(workerSrc.includes("searchEl.addEventListener('input', scrubSearch)"));
  assert.ok(workerSrc.includes("searchEl.addEventListener('change', scrubSearch)"));
  assert.ok(workerSrc.includes("window.addEventListener('pageshow', () => scrubSearch())"));
  assert.ok(workerSrc.includes("window.addEventListener('focus', () => scrubSearch())"));
  assert.ok(workerSrc.includes('this._searchAccepted'));
  assert.ok(workerSrc.includes('this._searchUserEdit'));
  assert.ok(workerSrc.includes('insertReplacementText'));
  assert.ok(workerSrc.includes('setInterval(() => { scrubSearch(); }, 400)'), '守护应常驻轮询，不能 60 秒后自动退出');
  assert.ok(!workerSrc.includes('this._searchTyped'), '守护不应再依赖一次性的 _searchTyped 开关');
  // 其它常驻 DOM 的文本框也要带 autocomplete=off，避免被当成用户名框
  assert.ok(!/<textarea[^>]*x-model="settings\.memo"(?![^>]*autocomplete="off")/.test(workerSrc));
  assert.ok(workerSrc.includes('x-model="linkForm.url" @blur="fetchMetadata()" autocomplete="off"'));
  assert.ok(workerSrc.includes('x-model="groupForm.name" autocomplete="off"'));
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

// ---------- 10. 修改密码 ----------
section('10. /api/password 修改密码');
const authReq = (path, body, token) => jsonReq(path, body, { Authorization: token });
await test('password：未登录 401；非法 JSON / null 400', async () => {
  const env = makeEnv(makeR2({ admin_hash: JSON.stringify(await makeCreds('admin', 'right-password')) }));
  let res = await nexus.fetch(jsonReq('/api/password', { currentPassword: 'right-password', newPassword: 'new-password-1' }), env);
  assert.equal(res.status, 401);
  const token = await createSession(env, 'admin');
  res = await nexus.fetch(authReq('/api/password', 'null', token), env);
  assert.equal(res.status, 400);
  res = await nexus.fetch(authReq('/api/password', '{bad', token), env);
  assert.equal(res.status, 400);
});
await test('password：当前密码错误 403 且不修改凭据；短密码 / 与旧密码相同 400', async () => {
  const creds = await makeCreds('admin', 'right-password');
  const r2 = makeR2({ admin_hash: JSON.stringify(creds) });
  const env = makeEnv(r2);
  const token = await createSession(env, 'admin');
  const ip = { 'CF-Connecting-IP': '203.0.113.77' };
  let res = await nexus.fetch(jsonReq('/api/password', { currentPassword: 'wrong-password', newPassword: 'new-password-1' }, { Authorization: token, ...ip }), env);
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(r2.store.get('admin_hash')).salt, creds.salt, '凭据不应被修改');
  res = await nexus.fetch(jsonReq('/api/password', { currentPassword: 'right-password', newPassword: 'short' }, { Authorization: token, ...ip }), env);
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /至少需要 8 位/);
  res = await nexus.fetch(jsonReq('/api/password', { currentPassword: 'right-password', newPassword: 'right-password' }, { Authorization: token, ...ip }), env);
  assert.equal(res.status, 400);
  // 正确修改一次，清掉失败计数
  res = await nexus.fetch(jsonReq('/api/password', { currentPassword: 'right-password', newPassword: 'new-password-1' }, { Authorization: token, ...ip }), env);
  assert.equal(res.status, 200);
});
await test('password：修改成功后再吊销其他会话，当前会话保留，旧密码失效', async () => {
  const r2 = makeR2({ admin_hash: JSON.stringify(await makeCreds('admin', 'right-password')) });
  const env = makeEnv(r2);
  const tokenA = await createSession(env, 'admin');
  const tokenB = await createSession(env, 'admin');
  const res = await nexus.fetch(authReq('/api/password', { currentPassword: 'right-password', newPassword: 'brand-new-pass-9' }, tokenA), env);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.ok, true);
  assert.equal(d.revoked, 1, '应恰好吊销 1 个其他会话');
  const authA = new Request('https://nav.test/x', { headers: { Authorization: tokenA } });
  const authB = new Request('https://nav.test/x', { headers: { Authorization: tokenB } });
  assert.equal(await checkAuth(authA, env), true, '当前会话应保留');
  assert.equal(await checkAuth(authB, env), false, '其他会话应被吊销');
  assert.equal(await verifyCreds(env, 'admin', 'right-password'), null, '旧密码应失效');
  assert.deepEqual(await verifyCreds(env, 'admin', 'brand-new-pass-9'), { username: 'admin', needsUpgrade: false });
  const oldLogin = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'right-password' }), env);
  assert.equal(oldLogin.status, 401);
  const newLogin = await nexus.fetch(jsonReq('/api/login', { username: 'admin', password: 'brand-new-pass-9' }), env);
  assert.equal(newLogin.status, 200);
});
await test('revokeOtherSessions 只保留指定令牌', async () => {
  const r2 = makeR2(); const env = makeEnv(r2);
  const keep = await createSession(env, 'admin');
  await createSession(env, 'admin');
  await createSession(env, 'admin');
  assert.equal(await revokeOtherSessions(env, keep), 2);
  assert.equal(r2.store.size, 1);
  assert.equal(await checkAuth(new Request('https://nav.test/x', { headers: { Authorization: keep } }), env), true);
});

// ---------- 11. 数据接口健壮性 ----------
section('11. /api/data 健壮性与字节级体积限制');
await test('损坏的 nav_data / nav_settings 回退为空数据而非 500', async () => {
  const env = makeEnv(makeR2({ nav_data: '{broken', nav_settings: 'not-json' }));
  const res = await nexus.fetch(new Request('https://nav.test/api/data'), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: [], settings: {} });
});
await test('POST /api/data 校验结构：非对象 / 缺字段 / groups 非数组 / settings 非对象 → 400', async () => {
  const r2 = makeR2(); const env = makeEnv(r2);
  const token = await createSession(env, 'admin');
  for (const body of ['null', '[]', '"str"', '{}', '{"groups":{}}', '{"settings":[]}', '{"settings":null}']) {
    const res = await nexus.fetch(authReq('/api/data', body, token), env);
    assert.equal(res.status, 400, body);
  }
  assert.equal(r2.store.has('nav_data'), false);
  const ok = await nexus.fetch(authReq('/api/data', { groups: [{ id: 'g1', name: 'G', items: [] }], settings: { engine: 'bing' } }, token), env);
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(r2.store.get('nav_data'))[0].id, 'g1');
  assert.equal(JSON.parse(r2.store.get('nav_settings')).engine, 'bing');
});
await test('POST /api/data 超过 4MB（UTF-8 字节）返回 413，中文不再被少算', async () => {
  const env = makeEnv(makeR2());
  const token = await createSession(env, 'admin');
  // 每个中文字符 3 字节：1.5M 字符 ≈ 4.5MB > 4MB（旧的 raw.length 判定会放行）
  const big = JSON.stringify({ settings: { memo: '中'.repeat(1500000) } });
  assert.ok(big.length < 4 * 1024 * 1024);
  const res = await nexus.fetch(authReq('/api/data', big, token), env);
  assert.equal(res.status, 413);
});

// ---------- 12. JSON 体校验与 SSRF 补充 ----------
section('12. JSON 请求体校验与 SSRF 规则补充');
await test('readJsonObject：只接受纯对象', async () => {
  const mk = (s) => new Request('https://nav.test/x', { method: 'POST', body: s });
  assert.deepEqual(await readJsonObject(mk('{"a":1}')), { a: 1 });
  assert.equal(await readJsonObject(mk('null')), null);
  assert.equal(await readJsonObject(mk('[1,2]')), null);
  assert.equal(await readJsonObject(mk('"str"')), null);
  assert.equal(await readJsonObject(mk('{bad')), null);
});
await test('setup / login / turnstile 设置接口收到 JSON null 时返回 400 而非 500', async () => {
  const env = makeEnv(makeR2());
  let res = await nexus.fetch(jsonReq('/api/setup', 'null'), env);
  assert.equal(res.status, 400);
  res = await nexus.fetch(jsonReq('/api/login', 'null'), env);
  assert.equal(res.status, 400);
  const token = await createSession(env, 'admin');
  res = await nexus.fetch(authReq('/api/settings/turnstile', 'null', token), env);
  assert.equal(res.status, 400);
});
await test('isSafeTarget 补充拦截 .localdomain / .svc / .cluster.local / 192.88.99.0/24', () => {
  for (const u of ['http://db.localdomain', 'http://api.default.svc', 'http://redis.cluster.local', 'http://192.88.99.1/']) {
    assert.equal(isSafeTarget(u), false, u);
  }
});
await test('/api/meta 拒绝超长 URL', async () => {
  const env = makeEnv(makeR2());
  const token = await createSession(env, 'admin');
  const longUrl = 'https://example.com/' + 'a'.repeat(2100);
  const res = await nexus.fetch(new Request('https://nav.test/api/meta?url=' + encodeURIComponent(longUrl), { headers: { Authorization: token } }), env);
  assert.equal(res.status, 400);
});

// ---------- 13. 无障碍与响应头补充 ----------
section('13. 无障碍属性与安全响应头');
await test('HTML / API / 404 均带 Permissions-Policy 与 HSTS，404 也带 no-store', async () => {
  const env = makeEnv(makeR2());
  for (const [req, status] of [[new Request('https://nav.test/'), 200], [new Request('https://nav.test/api/status'), 200], [new Request('https://nav.test/nope'), 404]]) {
    const res = await nexus.fetch(req, env);
    assert.equal(res.status, status);
    assert.match(res.headers.get('permissions-policy') || '', /geolocation=\(self\)/);
    assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/);
    if (status === 404) { assert.equal(res.headers.get('cache-control'), 'no-store'); assert.equal(res.headers.get('x-content-type-options'), 'nosniff'); }
  }
});
await test('弹窗带 role="dialog" 与 aria-modal，修改密码 UI 已接入', () => {
  assert.ok((workerSrc.match(/role="dialog"/g) || []).length >= 6);
  assert.ok((workerSrc.match(/aria-modal="true"/g) || []).length >= 6);
  assert.ok(workerSrc.includes('/api/password'));
  assert.ok(workerSrc.includes('changePassword()'));
  assert.ok(workerSrc.includes('normalizeUrl(raw)'));
  assert.ok(workerSrc.includes('max-w-2xl h-[640px] max-h-[88vh]'), '设置面板应为固定尺寸');
});
await test('前端 normalizeUrl 只放行 http/https（真实执行页面脚本，防止模板字符串吞掉正则转义）', async () => {
  const prev = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => '', setItem() {}, removeItem() {} };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { addEventListener() {}, activeElement: null, visibilityState: 'visible' };
  try {
    const app = await loadPageApp();
    assert.equal(app.normalizeUrl('https://example.com'), 'https://example.com/');
    assert.equal(app.normalizeUrl('example.com/a?b=1'), 'https://example.com/a?b=1');
    assert.equal(app.normalizeUrl('localhost:3000'), 'https://localhost:3000/');
    assert.equal(app.normalizeUrl('http://localhost:3000/x'), 'http://localhost:3000/x');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@b.com', 'ftp://example.com', '', null]) {
      assert.equal(app.normalizeUrl(bad), '', String(bad));
    }
    // sanitizeLinks：丢弃非 http(s) 链接并补全协议
    app.groups = [{ id: 'g1', items: [{ id: '1', url: 'https://ok.com' }, { id: '2', url: 'javascript:alert(1)' }, null, { id: '3', url: 'example.net' }] }];
    assert.equal(app.sanitizeLinks(), 2);
    assert.deepEqual(app.groups[0].items.map(i => i.url), ['https://ok.com/', 'https://example.net/']);
  } finally {
    globalThis.window = prev.window; globalThis.document = prev.document;
    globalThis.localStorage = prev.localStorage; globalThis.sessionStorage = prev.sessionStorage;
  }
});
await test('搜索框守护：用户输入前 / 后都能回滚自动填充，且不误伤真实输入（v22.11.3 回归）', async () => {
  const prev = {
    window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage,
    setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout,
  };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => '', setItem() {}, removeItem() {} };
  globalThis.window = { addEventListener() {} };
  const doc = { addEventListener() {}, activeElement: null, visibilityState: 'visible' };
  globalThis.document = doc;
  globalThis.setInterval = () => 0;
  globalThis.setTimeout = () => 0;
  try {
    const app = await loadPageApp();
    const listeners = {};
    const el = { value: '', addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); } };
    const fire = (type, evt) => (listeners[type] || []).forEach(fn => fn(evt));
    app.$refs = { searchInput: el };
    app.installSearchGuard(el);

    // 1) 打开设置时密码管理器灌值（只改 value 不发事件）→ 轮询回滚
    el.value = 'admin'; app.search = 'admin';
    assert.equal(app._scrubSearch(), true);
    assert.equal(el.value, ''); assert.equal(app.search, '');

    // 2) 自动填充派发 input（inputType=insertReplacementText）→ 当场回滚
    el.value = 'admin'; app.search = 'admin';
    fire('input', { type: 'input', isTrusted: true, inputType: 'insertReplacementText' });
    assert.equal(el.value, ''); assert.equal(app.search, '');

    // 3) 真实输入（聚焦 + 可信 inputType）→ 接受并记为基准值
    doc.activeElement = el;
    fire('beforeinput', { type: 'beforeinput', inputType: 'insertText' });
    el.value = 'g'; app.search = 'g';
    fire('input', { type: 'input', isTrusted: true, inputType: 'insertText' });
    assert.equal(el.value, 'g'); assert.equal(app._searchAccepted, 'g');

    // 4) 用户搜过之后，再打开设置被灌值 → 仍回滚到用户输入的内容（旧版 _searchTyped 会放行）
    doc.activeElement = null;
    el.value = 'admin'; app.search = 'admin';
    fire('input', { type: 'input', isTrusted: true, inputType: 'insertReplacementText' });
    assert.equal(el.value, 'g'); assert.equal(app.search, 'g');

    // 5) 搜索框未聚焦时的 input（即便 inputType=insertText）也不算用户输入
    el.value = 'injected';
    fire('input', { type: 'input', isTrusted: true, inputType: 'insertText' });
    assert.equal(el.value, 'g'); assert.equal(app.search, 'g');

    // 6) clearSearch 同步基准值，之后灌值仍回滚为空
    app.clearSearch();
    assert.equal(app.search, ''); assert.equal(app._searchAccepted, '');
    el.value = 'admin';
    assert.equal(app._scrubSearch(), true);
    assert.equal(el.value, ''); assert.equal(app.search, '');
  } finally {
    globalThis.window = prev.window; globalThis.document = prev.document;
    globalThis.localStorage = prev.localStorage; globalThis.sessionStorage = prev.sessionStorage;
    globalThis.setInterval = prev.setInterval; globalThis.setTimeout = prev.setTimeout;
  }
});

// ---------- 14. 设置事务与快捷键 ----------
section('14. 设置事务回滚与全局快捷键守卫');
async function withPageEnv(fn) {
  const prev = {
    window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage,
    setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout,
  };
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => '', setItem() {}, removeItem() {} };
  globalThis.window = { addEventListener() {} };
  const doc = { addEventListener() {}, activeElement: null, visibilityState: 'visible', documentElement: { style: { setProperty() {} } } };
  globalThis.document = doc;
  globalThis.setInterval = () => 0;
  globalThis.setTimeout = () => 0;
  try {
    const app = await loadPageApp();
    app.loadTurnstile = () => {};
    await fn(app, doc);
  } finally {
    globalThis.window = prev.window; globalThis.document = prev.document;
    globalThis.localStorage = prev.localStorage; globalThis.sessionStorage = prev.sessionStorage;
    globalThis.setInterval = prev.setInterval; globalThis.setTimeout = prev.setTimeout;
  }
}
await test('设置面板：打开时快照，未保存关闭先确认，放弃后回滚且不影响 memo', async () => {
  await withPageEnv(async (app) => {
    app.settings.engine = 'google'; app.settings.memo = 'keep me';
    app.openSettings();
    assert.equal(app.settingsDirty, false);
    app.settings.engine = 'bing'; app.settings.customSearchUrl = 'https://s/';
    assert.equal(app.settingsDirty, true);
    app.closeSettings();
    assert.equal(app.modals.settings, true, '有未保存改动时应先弹确认');
    assert.equal(app.confirmBox.show, true);
    app.doConfirm();
    assert.equal(app.modals.settings, false);
    assert.equal(app.settings.engine, 'google');
    assert.equal(app.settings.customSearchUrl, '');
    assert.equal(app.settings.memo, 'keep me', 'memo 不在设置面板快照范围内');
    assert.equal(app.settingsDirty, false);
    // 无改动时直接关闭，不弹确认
    app.openSettings();
    app.closeSettings();
    assert.equal(app.modals.settings, false);
    assert.equal(app.confirmBox.show, false);
  });
});
await test('设置面板：保存更改提交改动且不再回滚', async () => {
  await withPageEnv(async (app) => {
    let saved = 0; app.saveSettings = async () => { saved++; return true; };
    app.openSettings(); app.settings.engine = 'bing';
    await app.saveSettingsAndClose();
    assert.equal(saved, 1);
    assert.equal(app.modals.settings, false);
    assert.equal(app.settings.engine, 'bing');
    assert.equal(app.settingsBackup, null);
  });
});
await test('快捷键：Ctrl/⌘+K 聚焦搜索；弹窗打开时屏蔽全局快捷键；Esc 只关最上层', async () => {
  await withPageEnv(async (app, doc) => {
    let focused = 0; app.$refs = { searchInput: { focus() { focused++; } } };
    doc.activeElement = { tagName: 'BODY' };
    app.handleKeydown({ key: 'k', ctrlKey: true, preventDefault() {} });
    assert.equal(focused, 1);
    app.handleKeydown({ key: 'k', metaKey: true, preventDefault() {} });
    assert.equal(focused, 2);
    // 弹窗打开：/ 不再把焦点送到遮罩后面的搜索框，Shift+N 也不叠加便签
    app.modals.settings = true;
    app.handleKeydown({ key: '/', preventDefault() {} });
    assert.equal(focused, 2);
    app.isLoggedIn = true;
    app.handleKeydown({ key: 'N', shiftKey: true });
    assert.equal(app.modals.memo, false);
    // Esc 只关最上层：确认框优先于设置面板
    app.confirmBox.show = true;
    app.handleKeydown({ key: 'Escape' });
    assert.equal(app.confirmBox.show, false);
    assert.equal(app.modals.settings, true, 'Esc 不应一次关掉所有弹窗');
    app.handleKeydown({ key: 'Escape' });
    assert.equal(app.modals.settings, false);
    // 初始化管理员流程不可被 Esc 关闭
    app.needsSetup = true; app.modals.login = true;
    app.handleKeydown({ key: 'Escape' });
    assert.equal(app.modals.login, true);
  });
});
await test('静态不变量：设置面板接入事务方法，搜索 / 分组输入有输入法组合保护', () => {
  assert.ok(workerSrc.includes('@click="closeSettings()"'));
  assert.ok(workerSrc.includes('@click="saveSettingsAndClose()"'));
  assert.ok(workerSrc.includes('x-show="settingsDirty"'));
  assert.ok(workerSrc.includes('get settingsDirty()'));
  assert.ok(workerSrc.includes('@keydown.enter="!($event.isComposing || $event.keyCode === 229) && doSearch()"'));
  assert.ok(workerSrc.includes('@keydown.enter="!($event.isComposing || $event.keyCode === 229) && saveGroup()"'));
});

// ---------- 汇总 ----------
console.log('\n' + '─'.repeat(48));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  for (const f of failures) console.error('\n[FAIL] ' + f.name + '\n' + (f.e && f.e.stack || f.e));
  process.exit(1);
}
console.log('全部通过 ✅');
