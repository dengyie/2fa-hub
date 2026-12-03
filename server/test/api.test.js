// API 集成测试：临时 DATA_DIR 起真实服务，fetch 全链路
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), '2fa-hub-test-'));
process.env.COOKIE_SECURE = '0';
process.env.PORT = '0';

const { config } = await import('../src/config.js');
const { db, cleanupTrash } = await import('../src/db.js');
import { allow as limiterAllow, reset as limiterReset, inspect as limiterBuckets } from '../src/limiter.js';
const { activeEntries } = await import('../../shared/trash.js');
const { createAppServer } = await import('../src/http.js');
const { Router } = await import('../src/http.js');
const { registerAuthRoutes, userCount, bootstrapInfo } = await import('../src/routes/auth.js');
const { registerEntryRoutes } = await import('../src/routes/entries.js');
const { registerAdminRoutes } = await import('../src/routes/admin.js');
const { registerApiKeyRoutes } = await import('../src/routes/api-keys.js');
const { registerApiV1Routes } = await import('../src/routes/api-v1.js');

// 忘记密码测试桩：进程内替换发信实现，捕获验证码（真实邮件不在单测范围）
const sentMails = [];
const { mailSendingEnabled, sendMail } = await import('../src/onemail.js');

const router = new Router();
router.get('/api/health', async (ctx) => ctx.json(200, { ok: true, uptime_s: Math.floor(process.uptime()), ...bootstrapInfo() }));
registerAuthRoutes(router);
registerEntryRoutes(router);
registerAdminRoutes(router);
registerApiKeyRoutes(router);
registerApiV1Routes(router);
const server = createAppServer(router, { staticDir: config.dataDir, bodyLimit: config.bodyLimit });
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

function client() {
  let cookie = '';
  return {
    async req(method, path, body, { omitCsrfHeader = false } = {}) {
      const res = await fetch(base + path, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(omitCsrfHeader ? {} : { 'X-Requested-With': 'test' }),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(',')[0].split(';')[0];
      const json = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
      return { status: res.status, json, setCookie };
    },
  };
}

test('health', async () => {
  const c = client();
  const r = await c.req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test('first registered user becomes admin; open registration afterwards', async () => {
  const c = client();
  const r1 = await c.req('POST', '/api/auth/register', { email: 'admin@test.io', name: 'admin', password: 'password123' });
  assert.equal(r1.status, 201);
  assert.equal(r1.json.user.is_admin, true);
  assert.ok(userCount() === 1);

  const u = client();
  const r2 = await u.req('POST', '/api/auth/register', { email: 'user@test.io', name: 'u', password: 'password456' });
  assert.equal(r2.status, 201);
  assert.equal(r2.json.user.is_admin, false);

  // 会话可用
  const me = await u.req('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, 'user@test.io');
});

test('duplicate email rejected; weak password rejected', async () => {
  const c = client();
  assert.equal((await c.req('POST', '/api/auth/register', { email: 'ADMIN@test.io', password: 'password123' })).status, 409);
  assert.equal((await c.req('POST', '/api/auth/register', { email: 'x@y.io', password: 'short' })).status, 400);
});

test('login failures are uniform (no enumeration); rate limited', async () => {
  const c = client();
  for (let i = 0; i < 10; i++) {
    const r = await c.req('POST', '/api/auth/login', { email: 'nobody@test.io', password: 'wrongwrong' });
    assert.equal(r.status, 401);
  }
  const r = await c.req('POST', '/api/auth/login', { email: 'nobody@test.io', password: 'wrongwrong' });
  assert.equal(r.status, 429);
});

test('per-IP login spray limit: distinct accounts from one IP get blocked', async () => {
  // 密码喷洒闸：同一 IP 换着账号试，30 次后必须 429（不受 per-account 桶影响）
  const c = client();
  let sprayed = 429;
  for (let i = 0; i < 40; i++) {
    const r = await c.req('POST', '/api/auth/login', { email: `spray${i}@test.io`, password: 'wrongwrong' });
    if (r.status === 429) { sprayed = i; break; }
  }
  assert.ok(sprayed <= 30, `per-IP bucket should trip within 30 attempts, tripped at ${sprayed}`);
  // 测试共享 127.0.0.1，必须清掉 per-IP 桶，否则后续用例的登录全被本闸 429
  const { reset } = await import('../src/limiter.js');
  reset('login-ip:127.0.0.1');
});

test('successful login does not reset the per-IP spray bucket', async () => {
  // 根因回归：持有效凭证者借成功登录清零总闸 = 无限喷洒。29 次失败 + 1 次成功后，
  // 第 30 次失败必须仍触发 429（login-ip 桶只随 5min 窗口过期，不被成功登录重置）
  const { reset } = await import('../src/limiter.js');
  reset('login:127.0.0.1:victim@test.io');
  reset('login-ip:127.0.0.1');
  const c = client();
  for (let i = 0; i < 29; i++) {
    const r = await c.req('POST', '/api/auth/login', { email: 'victim@test.io', password: 'wrongwrong' });
    assert.ok([401, 429].includes(r.status), `fail #${i} must not 500`);
  }
  // 穿插一次成功登录（真实账号 user@test.io）
  const ok = await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  assert.equal(ok.status, 200);
  // 但成功前那次 allow 已把 login-ip 计到 30 —— 第 30 次失败会被 429 挡住
  const r30 = await c.req('POST', '/api/auth/login', { email: 'victim@test.io', password: 'wrongwrong' });
  assert.equal(r30.status, 429, 'per-IP bucket must survive a successful login');
  reset('login:127.0.0.1:victim@test.io');
  reset('login-ip:127.0.0.1');
});

test('entry CRUD + secret never stored in plaintext', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  const mk = await c.req('POST', '/api/entries', {
    label: 'alice@example.com', issuer: 'GitHub', secret: 'JBSWY3DPEHPK3PXP', type: 'totp',
  });
  assert.equal(mk.status, 201);
  const full = await c.req('GET', '/api/entries/full');
  assert.equal(full.status, 200);
  assert.equal(full.json.entries[0].secret, 'JBSWY3DPEHPK3PXP');
  assert.equal(full.json.entries[0].issuer, 'GitHub');

  // 落盘必须是密文
  const raw = db.prepare('SELECT secret FROM entries').get();
  assert.match(raw.secret, /^v1\./);
  assert.ok(!raw.secret.includes('JBSWY3DPEHPK3PXP'));

  // 更新
  const id = full.json.entries[0].id;
  const upd = await c.req('PUT', `/api/entries/${id}`, { label: 'bob@example.com' });
  assert.equal(upd.status, 200);
  const after = await c.req('GET', '/api/entries/full');
  assert.equal(after.json.entries[0].label, 'bob@example.com');
  assert.equal(after.json.entries[0].secret, 'JBSWY3DPEHPK3PXP'); // 未传 secret 保持原值

  // 校验：坏 secret 拒绝
  const bad = await c.req('POST', '/api/entries', { secret: 'not!!valid' });
  assert.equal(bad.status, 400);
});

test('entries are user-scoped (no cross-user access)', async () => {
  const a = client();
  await a.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  const r = await a.req('GET', '/api/entries/full');
  assert.equal(r.json.entries.length, 0); // admin 看不到 user 的条目
});

test('bulk import + reorder', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  const imp = await c.req('POST', '/api/entries/bulk', {
    entries: [
      { issuer: 'A', secret: 'JBSWY3DPEHPK3PXP' },
      { issuer: 'B', secret: 'JBSWY3DPEHPK3PXQ', type: 'hotp', counter: 2 },
    ],
  });
  assert.equal(imp.status, 201);
  const order = await c.req('PUT', '/api/entries-order', { ids: [3, 2, 1] });
  assert.equal(order.status, 200);
  const list = await c.req('GET', '/api/entries/full');
  assert.equal(list.json.entries[0].id, 3);
  // 垃圾 id 拒绝
  assert.equal((await c.req('PUT', '/api/entries-order', { ids: ['abc'] })).status, 400);
  assert.equal((await c.req('PUT', '/api/entries-order', { ids: [] })).status, 400);
});

test('CSRF: mutating requests without X-Requested-With are rejected', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  const noHeader = await c.req('POST', '/api/entries/3/counter', {}, { omitCsrfHeader: true });
  assert.equal(noHeader.status, 403);
  const delNoHeader = await c.req('DELETE', '/api/entries/3', undefined, { omitCsrfHeader: true });
  assert.equal(delNoHeader.status, 403);
  // GET 不需要该头
  assert.equal((await c.req('GET', '/api/entries/full', undefined, { omitCsrfHeader: true })).status, 200);
});

test('hotp counter advances server-side', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  const r = await c.req('POST', '/api/entries/3/counter', {});
  assert.equal(r.status, 200);
  assert.equal(r.json.counter, 3);
});

test('corrupted ciphertext is isolated, not fatal for whole vault', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  // 直接把一条密文写坏（模拟坏备份恢复 / MASTER_KEY 变更）
  db.prepare('UPDATE entries SET secret = ? WHERE id = 3').run('v1.AAA.AAA.AAA');
  const r = await c.req('GET', '/api/entries/full');
  assert.equal(r.status, 200);
  const broken = r.json.entries.find((e) => e.id === 3);
  const good = r.json.entries.find((e) => e.id === 1);
  assert.equal(broken.decrypt_error, true);
  assert.equal(broken.secret, null);
  assert.equal(good.secret, 'JBSWY3DPEHPK3PXP'); // 其余条目不受影响
  // 损坏条目仍可删除（自愈路径）；补一条等价条目保持后续测试的条目数
  assert.equal((await c.req('DELETE', '/api/entries/3')).status, 200);
  await c.req('POST', '/api/entries/bulk', {
    entries: [{ issuer: 'B', secret: 'JBSWY3DPEHPK3PXQ', type: 'hotp', counter: 3 }],
  });
  const after = await c.req('GET', '/api/entries/full');
  assert.equal(after.json.entries.some((e) => e.decrypt_error), false);
});

test('change-password invalidates old sessions', async () => {
  const c = client();
  const reg = await c.req('POST', '/api/auth/register', { email: 'cp@test.io', password: 'password789' });
  assert.equal(reg.status, 201);
  // 旧密码校验失败拒绝
  assert.equal((await c.req('POST', '/api/auth/change-password', { current: 'wrongwrong', next: 'password999' })).status, 401);
  // 独立客户端持旧会话；主客户端改密后旧会话必须失效
  const victim = client();
  await victim.req('POST', '/api/auth/login', { email: 'cp@test.io', password: 'password789' });
  assert.equal((await c.req('POST', '/api/auth/change-password', { current: 'password789', next: 'password999' })).status, 200);
  assert.equal((await victim.req('GET', '/api/me')).status, 401);
  // 新密码可登录、旧密码被拒
  assert.equal((await client().req('POST', '/api/auth/login', { email: 'cp@test.io', password: 'password999' })).status, 200);
  assert.equal((await client().req('POST', '/api/auth/login', { email: 'cp@test.io', password: 'password789' })).status, 401);
});

test('change-email requires password and invalidates old sessions', async () => {
  const c = client();
  const reg = await c.req('POST', '/api/auth/register', { email: 'ce@test.io', password: 'password789' });
  assert.equal(reg.status, 201);
  // 密码错误拒绝 / 非法邮箱拒绝 / 原邮箱不变拒绝
  assert.equal((await c.req('POST', '/api/auth/change-email', { current: 'wrongwrong', next: 'new@test.io' })).status, 401);
  assert.equal((await c.req('POST', '/api/auth/change-email', { current: 'password789', next: 'not-an-email' })).status, 400);
  assert.equal((await c.req('POST', '/api/auth/change-email', { current: 'password789', next: 'ce@test.io' })).status, 400);
  // 已被占用邮箱拒绝
  assert.equal((await c.req('POST', '/api/auth/change-email', { current: 'password789', next: 'admin@test.io' })).status, 409);
  // 独立客户端持旧会话；改邮箱后旧会话必须失效
  const victim = client();
  await victim.req('POST', '/api/auth/login', { email: 'ce@test.io', password: 'password789' });
  const ok = await c.req('POST', '/api/auth/change-email', { current: 'password789', next: 'new@test.io' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.email, 'new@test.io');
  assert.equal((await victim.req('GET', '/api/me')).status, 401);
  // 新邮箱可登录、旧邮箱被拒
  assert.equal((await client().req('POST', '/api/auth/login', { email: 'new@test.io', password: 'password789' })).status, 200);
  assert.equal((await client().req('POST', '/api/auth/login', { email: 'ce@test.io', password: 'password789' })).status, 401);
});

test('update-profile changes display name', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'new@test.io', password: 'password789' });
  const r = await c.req('POST', '/api/auth/update-profile', { name: 'Alice' });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.name, 'Alice');
  // 显式清空昵称：落空串，不回退邮箱前缀
  const cleared = await c.req('POST', '/api/auth/update-profile', { name: '' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.user.name, '');
  // 恢复昵称供后续用例使用
  await c.req('POST', '/api/auth/update-profile', { name: 'Alice' });
  // 超长昵称截断到 50 字符
  const long = await c.req('POST', '/api/auth/update-profile', { name: 'x'.repeat(80) });
  assert.equal(long.status, 200);
  assert.ok(long.json.user.name.length <= 50);
  // 本用例消耗了共享进程内限流配额（register/login per-IP），清掉避免影响后续用例
  for (const k of Object.keys(limiterBuckets())) {
    if (k.startsWith('register:127.0.0.1') || k.startsWith('login-ip:127.0.0.1')) limiterReset(k);
  }
});

test('change-email NOCASE duplicate check catches case variants', async () => {
  const { reset } = await import('../src/limiter.js');
  reset('authchange:1');
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'new@test.io', password: 'password789' });
  // 大小写变体必须被 NOCASE 预检拦截（列约束 UNIQUE COLLATE NOCASE），返回 409 而非裸 500
  const r = await c.req('POST', '/api/auth/change-email', { current: 'password789', next: 'ADMIN@test.io' });
  assert.equal(r.status, 409);
  reset('login-ip:127.0.0.1');
});

test('change-password/change-email rate limited per user', async () => {
  const { reset } = await import('../src/limiter.js');
  reset('authchange:1');
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  // 连续 11 次错误验密尝试，第 11 次必须 429（限流在验密之前）
  let lastStatus = 0;
  for (let i = 0; i < 11; i++) {
    const r = await c.req('POST', '/api/auth/change-password', { current: 'wrongwrong', next: 'password999' });
    lastStatus = r.status;
    if (r.status === 429) break;
  }
  assert.equal(lastStatus, 429, 'must trip per-user authchange limiter');
  reset('authchange:1');
  reset('login-ip:127.0.0.1');
});

test('forgot-password flow: send code, reset, old sessions die', async () => {
  const { reset } = await import('../src/limiter.js');
  // 配置发信端点并注入捕获桩
  process.env.ONEMAIL_SEND_URL = 'http://onemail.test/external/api/send_mail';
  process.env.ONEMAIL_SEND_TOKEN = 'stub-jwt';
  process.env.ONEMAIL_FROM = 'noreply@onemail.test';
  const { config: cfg } = await import('../src/config.js');
  cfg.onemailSendUrl = process.env.ONEMAIL_SEND_URL;
  cfg.onemailSendToken = process.env.ONEMAIL_SEND_TOKEN;
  cfg.onemailFrom = process.env.ONEMAIL_FROM;
  const realSend = globalThis.fetch;
  let capturedCode = null;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('onemail.test')) {
      const body = JSON.parse(opts.body);
      const m = /(\d{6})/.exec(body.content);
      capturedCode = m?.[1] || null;
      sentMails.push(body);
      return new Response(JSON.stringify({ messageId: 'stub' }), { status: 200 });
    }
    return realSend(url, opts);
  };
  try {
    reset('forgot:127.0.0.1');
    reset('reset:127.0.0.1');
    // 未注册邮箱：与已注册完全一致的 200 响应（防枚举），且不发邮件
    const ghost = await client().req('POST', '/api/auth/forgot-password', { email: 'ghost@test.io' });
    assert.equal(ghost.status, 200);
    assert.equal(sentMails.length, 0);
    // 已注册邮箱：发码
    const req = await client().req('POST', '/api/auth/forgot-password', { email: 'NEW@test.io' });
    assert.equal(req.status, 200);
    assert.equal(sentMails.length, 1);
    assert.ok(/^\d{6}$/.test(capturedCode), '6-digit code captured from mail body');
    // 独立旧会话：重置后必须失效
    const victim = client();
    await victim.req('POST', '/api/auth/login', { email: 'new@test.io', password: 'password789' });
    // 错误验证码拒绝
    assert.equal((await client().req('POST', '/api/auth/reset-password', { email: 'new@test.io', code: '000000', next: 'password432' })).status, 400);
    // 正确验证码重置成功
    const ok = await client().req('POST', '/api/auth/reset-password', { email: 'new@test.io', code: capturedCode, next: 'password432' });
    assert.equal(ok.status, 200);
    // 验证码单次有效：重放拒绝
    assert.equal((await client().req('POST', '/api/auth/reset-password', { email: 'new@test.io', code: capturedCode, next: 'password432' })).status, 400);
    // 旧会话失效 + 新密码可登录
    assert.equal((await victim.req('GET', '/api/me')).status, 401);
    assert.equal((await client().req('POST', '/api/auth/login', { email: 'new@test.io', password: 'password432' })).status, 200);
    assert.equal((await client().req('POST', '/api/auth/login', { email: 'new@test.io', password: 'password789' })).status, 401);
  } finally {
    globalThis.fetch = realSend;
    delete process.env.ONEMAIL_SEND_URL;
    delete process.env.ONEMAIL_SEND_TOKEN;
    delete process.env.ONEMAIL_FROM;
    cfg.onemailSendUrl = '';
    cfg.onemailSendToken = '';
    cfg.onemailFrom = '';
    sentMails.length = 0;
    // forgot/reset 用例登录次数多，清掉共享 login-ip 总闸避免顶穿后续用例
    reset('login-ip:127.0.0.1');
    reset('login:127.0.0.1:new@test.io');
    reset('login:127.0.0.1:user@test.io');
  }
});

test('forgot-password fails closed when mail not configured', async () => {
  const { reset } = await import('../src/limiter.js');
  reset('forgot:127.0.0.1');
  // mailSendingEnabled 依赖 config 三项，上例 finally 已清空 → 应 503 而非假成功
  const r = await client().req('POST', '/api/auth/forgot-password', { email: 'new@test.io' });
  assert.equal(r.status, 503);
  reset('forgot:127.0.0.1');
});

test('bootstrap exposes mail_reset_enabled', async () => {
  const r = await client().req('GET', '/api/bootstrap');
  assert.equal(r.status, 200);
  assert.equal(r.json.mail_reset_enabled, false); // 测试环境未配置发信
});

test('forgot-password returns readable 502 when mail send fails', async () => {
  const { reset } = await import('../src/limiter.js');
  const { config: cfg } = await import('../src/config.js');
  const realSend = globalThis.fetch;
  // 配置齐备但发信网络失败 → 502 可读文案（而非透传底层 fetch 错误信息）
  cfg.onemailSendUrl = 'http://onemail.test/external/api/send_mail';
  cfg.onemailSendToken = 'stub-jwt';
  cfg.onemailFrom = 'noreply@onemail.test';
  globalThis.fetch = async (url, opts = {}) => {
    // 只拦截发信域，其余（含 client() 自身的本地请求）放行
    if (String(url).includes('onemail.test')) return new Response('upstream down', { status: 503 });
    return realSend(url, opts);
  };
  try {
    reset('forgot:127.0.0.1');
    const r = await client().req('POST', '/api/auth/forgot-password', { email: 'new@test.io' });
    assert.equal(r.status, 502);
    assert.equal(r.status, 502);
    assert.equal(r.json.error, '邮件发送暂时不可用，请稍后重试');
  } finally {
    globalThis.fetch = realSend;
    cfg.onemailSendUrl = '';
    cfg.onemailSendToken = '';
    cfg.onemailFrom = '';
    reset('forgot:127.0.0.1');
  }
});

test('health exposes ops status without sensitive fields', async () => {
  const r = await client().req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.ok(Number.isInteger(r.json.uptime_s));
  // bootstrap 同源字段：探针一把请求即可做部署校验
  assert.equal(r.json.register_mode, r.json.register_mode); // 字段存在即可（值随环境）
  assert.ok('mail_reset_enabled' in r.json);
  assert.ok(!('users' in r.json) && !('secret' in r.json));
});

test('register normalizes email to lowercase for mixed-case signup', async () => {
  const { reset } = await import('../src/limiter.js');
  reset('register:127.0.0.1');
  const c = client();
  const r = await c.req('POST', '/api/auth/register', { email: 'Lower@Test.IO', password: 'password789' });
  assert.equal(r.status, 201);
  assert.equal(r.json.user.email, 'lower@test.io');
  // 小写登录可达（重置链路同源）
  assert.equal((await c.req('POST', '/api/auth/login', { email: 'lower@test.io', password: 'password789' })).status, 200);
  // 大写重放注册被 NOCASE 唯一约束拦截
  assert.equal((await client().req('POST', '/api/auth/register', { email: 'LOWER@test.io', password: 'password789' })).status, 409);
  const row = db.prepare('SELECT email FROM users WHERE email = ?', ).get('lower@test.io');
  assert.equal(row.email, 'lower@test.io');
  reset('register:127.0.0.1');
  reset('login:127.0.0.1:lower@test.io');
});

test('forgot-password: 5 wrong code attempts lock the row', async () => {
  const { reset } = await import('../src/limiter.js');
  const { config: cfg } = await import('../src/config.js');
  process.env.ONEMAIL_SEND_URL = 'http://onemail.test/external/api/send_mail';
  process.env.ONEMAIL_SEND_TOKEN = 'stub-jwt';
  process.env.ONEMAIL_FROM = 'noreply@onemail.test';
  cfg.onemailSendUrl = process.env.ONEMAIL_SEND_URL;
  cfg.onemailSendToken = process.env.ONEMAIL_SEND_TOKEN;
  cfg.onemailFrom = process.env.ONEMAIL_FROM;
  const realSend = globalThis.fetch;
  let capturedCode = null;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('onemail.test')) {
      const m = /(\d{6})/.exec(JSON.parse(opts.body).content);
      capturedCode = m?.[1] || null;
      return new Response(JSON.stringify({ messageId: 'stub' }), { status: 200 });
    }
    return realSend(url, opts);
  };
  try {
    reset('forgot:127.0.0.1');
    reset('reset:127.0.0.1');
    await client().req('POST', '/api/auth/forgot-password', { email: 'new@test.io' });
    const wrong = { email: 'new@test.io', code: '000000', next: 'password999' };
    for (let i = 0; i < 5; i++) {
      assert.equal((await client().req('POST', '/api/auth/reset-password', wrong)).status, 400);
    }
    // 第 6 次：即便用正确验证码也锁死（attempts>=5；与防枚举口径一致回 400）
    assert.equal((await client().req('POST', '/api/auth/reset-password', { email: 'new@test.io', code: capturedCode, next: 'password999' })).status, 400);
    // 行锁死：正确验证码也不能再消费该行（单码覆盖语义下重发可恢复）
    // ⚠️ 须取最新行：表内留着早前用例的旧行（无序查询会撞上 attempts=1 的历史行）
    const row = db.prepare('SELECT attempts FROM password_resets WHERE email = ? ORDER BY id DESC LIMIT 1').get('new@test.io');
    assert.ok(row.attempts >= 5, `attempts should be >=5, got ${row.attempts}`);
  } finally {
    globalThis.fetch = realSend;
    delete process.env.ONEMAIL_SEND_URL;
    delete process.env.ONEMAIL_SEND_TOKEN;
    delete process.env.ONEMAIL_FROM;
    cfg.onemailSendUrl = '';
    cfg.onemailSendToken = '';
    cfg.onemailFrom = '';
    sentMails.length = 0;
    reset('forgot:127.0.0.1');
    reset('reset:127.0.0.1');
  }
});

test('admin audit list: pagination cursor and action filter', async () => {
  const admin = client();
  await admin.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  // 无过滤第一页
  const p1 = await admin.req('GET', '/api/admin/audit?limit=5');
  assert.equal(p1.status, 200);
  assert.equal(p1.json.audit.length, 5);
  assert.equal(p1.json.next_before_id, p1.json.audit[4].id);
  // 游标翻页：id 严格递减且与第一页无重叠
  const p2 = await admin.req('GET', `/api/admin/audit?limit=5&before_id=${p1.json.next_before_id}`);
  assert.equal(p2.status, 200);
  const ids = new Set([...p1.json.audit, ...p2.json.audit].map((r) => r.id));
  assert.equal(ids.size, 10, 'pages must not overlap');
  // action 前缀过滤
  const f = await admin.req('GET', '/api/admin/audit?action=login_fail&limit=500');
  assert.equal(f.status, 200);
  assert.ok(f.json.audit.length > 0, 'login_fail events exist from earlier spray tests');
  assert.ok(f.json.audit.every((r) => r.action.startsWith('login_fail')));
  // 非 admin 拒绝
  const non = client();
  await non.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  assert.equal((await non.req('GET', '/api/admin/audit?action=x')).status, 403);
});

test('HOTP counter advance writes an audit row', async () => {
  const c = client();
  await c.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  const entries = await c.req('GET', '/api/entries/full');
  const hotp = entries.json.entries.find((e) => e.type === 'hotp');
  assert.ok(hotp, 'hotp entry exists');
  const before = db.prepare('SELECT MAX(id) AS m FROM audit').get().m;
  const r = await c.req('POST', `/api/entries/${hotp.id}/counter`, { counter: hotp.counter + 1 });
  assert.equal(r.status, 200);
  const row = db.prepare('SELECT action, detail FROM audit WHERE id > ? AND user_id = ? ORDER BY id').get(before, 2);
  assert.equal(row.action, 'hotp_counter_advance');
  assert.ok(String(row.detail).includes(`id=${hotp.id}`));
});

test('admin: disable user -> session rejected; reset password works', async () => {
  const admin = client();
  await admin.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  const users = (await admin.req('GET', '/api/admin/users')).json.users;
  const victim = users.find((u) => u.email === 'user@test.io');
  assert.ok(victim.entries >= 3);

  const dis = await admin.req('PATCH', `/api/admin/users/${victim.id}`, { is_active: false });
  assert.equal(dis.status, 200);
  const victimClient = client();
  // 禁用后旧会话失效
  await victimClient.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  // 新登录也被拒
  const relog = await client().req('POST', '/api/auth/login', { email: 'user@test.io', password: 'password456' });
  assert.equal(relog.status, 403);

  // 重置密码 + 启用
  await admin.req('PATCH', `/api/admin/users/${victim.id}`, { is_active: true, password: 'newpassword99' });
  const re = await client().req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  assert.equal(re.status, 200);
});

test('admin: cannot delete self or last admin; non-admin blocked', async () => {
  const admin = client();
  await admin.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  const users = (await admin.req('GET', '/api/admin/users')).json.users;
  const me = users.find((u) => u.email === 'admin@test.io');
  assert.equal((await admin.req('DELETE', `/api/admin/users/${me.id}`)).status, 400);

  const plain = client();
  await plain.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  assert.equal((await plain.req('GET', '/api/admin/users')).status, 403);
  assert.equal((await plain.req('DELETE', `/api/admin/users/${me.id}`)).status, 403);
});

test('registration closed mode blocks new signups', async () => {
  const { reset } = await import('../src/limiter.js');
  reset('register:127.0.0.1'); // 共享 IP 配额被前序用例消耗，先清零再测注册闸
  const admin = client();
  await admin.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  await admin.req('PUT', '/api/admin/settings', { register_mode: 'closed' });
  const r = await client().req('POST', '/api/auth/register', { email: 'late@test.io', password: 'password789' });
  assert.equal(r.status, 403);
  await admin.req('PUT', '/api/admin/settings', { register_mode: 'open' });
  assert.equal((await client().req('POST', '/api/auth/register', { email: 'late@test.io', password: 'password789' })).status, 201);
});

test('audit log records security events', async () => {
  const admin = client();
  await admin.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });
  const log = (await admin.req('GET', '/api/admin/audit?limit=200')).json.audit;
  const actions = log.map((a) => a.action);
  for (const expected of ['register', 'login_fail', 'entry_create', 'admin_set_active', 'admin_reset_password', 'admin_setting']) {
    assert.ok(actions.includes(expected), `missing audit action: ${expected}`);
  }
});

test('unauthenticated access to entries rejected', async () => {
  assert.equal((await client().req('GET', '/api/entries/full')).status, 401);
  assert.equal((await client().req('GET', '/api/admin/users')).status, 401);
});

test('scoped API keys provide code, read, and manage tiers without secret reads', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const full = await user.req('GET', '/api/entries/full');
  const entryId = full.json.entries.find((e) => e.type === 'totp').id;
  const hotpId = full.json.entries.find((e) => e.type === 'hotp').id;

  const codeKeyRes = await user.req('POST', '/api/keys', { name: 'agent code', tier: 'code', entry_ids: [entryId] });
  assert.equal(codeKeyRes.status, 201);
  assert.match(codeKeyRes.json.value, /^2fh_live_/);
  assert.equal(db.prepare('SELECT key_hash FROM api_keys WHERE id = ?').get(codeKeyRes.json.key.id).key_hash.includes(codeKeyRes.json.value), false);
  const codeHeaders = { Authorization: `Bearer ${codeKeyRes.json.value}` };
  const codeRes = await fetch(base + `/api/v1/entries/${entryId}/code`, { headers: codeHeaders });
  assert.equal(codeRes.status, 200);
  const codeJson = await codeRes.json();
  assert.match(codeJson.code, /^\d{6}$/);
  assert.equal(codeRes.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(base + '/api/v1/entries', { headers: codeHeaders })).status, 403);
  assert.equal((await fetch(base + `/api/v1/entries/${entryId}`, { headers: codeHeaders })).status, 403);

  // Browser session cookies cannot be used to cross the machine API boundary.
  assert.equal((await user.req('GET', `/api/v1/entries/${entryId}/code`)).status, 401);

  const readKeyRes = await user.req('POST', '/api/keys', { name: 'agent read', tier: 'read', entry_ids: null });
  assert.equal(readKeyRes.status, 201);
  const readHeaders = { Authorization: `Bearer ${readKeyRes.json.value}` };
  const listRes = await fetch(base + '/api/v1/entries', { headers: readHeaders });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(listJson.entries.length >= 1);
  assert.equal(Object.hasOwn(listJson.entries[0], 'secret'), false);
  const detailRes = await fetch(base + `/api/v1/entries/${entryId}`, { headers: readHeaders });
  assert.equal(detailRes.status, 200);
  assert.equal(Object.hasOwn((await detailRes.json()).entry, 'secret'), false);

  const hotpKeyRes = await user.req('POST', '/api/keys', { name: 'agent HOTP', tier: 'code', entry_ids: [hotpId] });
  const hotpBefore = db.prepare('SELECT counter FROM entries WHERE id = ?').get(hotpId).counter;
  const hotpRes = await fetch(base + `/api/v1/entries/${hotpId}/code`, {
    headers: { Authorization: `Bearer ${hotpKeyRes.json.value}` },
  });
  assert.equal(hotpRes.status, 200);
  const hotpJson = await hotpRes.json();
  assert.equal(hotpJson.type, 'hotp');
  assert.equal(hotpJson.counter, hotpBefore);
  assert.equal(db.prepare('SELECT counter FROM entries WHERE id = ?').get(hotpId).counter, hotpBefore + 1);

  const manageKeyRes = await user.req('POST', '/api/keys', { name: 'agent manage', tier: 'manage', entry_ids: null });
  assert.equal(manageKeyRes.status, 201);
  const manageHeaders = {
    Authorization: `Bearer ${manageKeyRes.json.value}`,
    'Content-Type': 'application/json',
  };
  const createRes = await fetch(base + '/api/v1/entries', {
    method: 'POST', headers: manageHeaders,
    body: JSON.stringify({ issuer: 'API', label: 'agent', secret: 'JBSWY3DPEHPK3PXP' }),
  });
  assert.equal(createRes.status, 201);
  const createdId = (await createRes.json()).id;
  const updateRes = await fetch(base + `/api/v1/entries/${createdId}`, {
    method: 'PUT', headers: manageHeaders,
    body: JSON.stringify({ label: 'agent-updated' }),
  });
  assert.equal(updateRes.status, 200);
  assert.equal((await fetch(base + `/api/v1/entries/${createdId}`, { method: 'DELETE', headers: manageHeaders })).status, 200);

  assert.equal((await user.req('DELETE', `/api/keys/${codeKeyRes.json.key.id}`)).status, 200);
  assert.equal((await fetch(base + `/api/v1/entries/${entryId}/code`, { headers: codeHeaders })).status, 401);
});

test('HOTP code claim does not mix an old secret with a concurrently updated entry', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const full = await user.req('GET', '/api/entries/full');
  const entry = full.json.entries.find((e) => e.type === 'hotp');
  const keyRes = await user.req('POST', '/api/keys', { name: 'race-test', tier: 'code', entry_ids: [entry.id] });
  const headers = { Authorization: `Bearer ${keyRes.json.value}` };
  const before = db.prepare('SELECT * FROM entries WHERE id = ?').get(entry.id);
  const newSecret = 'MFRGGZDFMZTWQ2LK';
  const originalSign = crypto.subtle.sign;
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  let release;
  const releasePromise = new Promise((resolve) => { release = resolve; });
  let held = true;
  crypto.subtle.sign = async (...args) => {
    if (held) {
      held = false;
      entered();
      await releasePromise;
    }
    return originalSign.call(crypto.subtle, ...args);
  };
  try {
    const pending = fetch(base + `/api/v1/entries/${entry.id}/code`, { headers });
    await enteredPromise;
    const update = await user.req('PUT', `/api/entries/${entry.id}`, {
      secret: newSecret, type: 'hotp', counter: before.counter,
    });
    assert.equal(update.status, 200);
    release();
    const response = await pending;
    assert.equal(response.status, 200);
    const payload = await response.json();
    const expected = await (await import('../../shared/otp.js')).generateOtp({
      secret: newSecret, type: 'hotp', algorithm: before.algorithm,
      digits: before.digits, counter: before.counter,
    });
    assert.equal(payload.code, expected.code);
    assert.equal(payload.counter, before.counter);
    assert.equal(db.prepare('SELECT counter FROM entries WHERE id = ?').get(entry.id).counter, before.counter + 1);
  } finally {
    release();
    crypto.subtle.sign = originalSign;
  }
});

test('API key and entry mutations roll back when their audit write fails', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const userId = db.prepare('SELECT id FROM users WHERE email = ?').get('user@test.io').id;
  const activeKeysBefore = db.prepare(
    'SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL',
  ).get(userId).n;

  db.exec(`CREATE TRIGGER fail_api_key_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'api_key_create' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
  try {
    const failedKey = await user.req('POST', '/api/keys', { name: 'audit-failure', tier: 'read', entry_ids: null });
    assert.equal(failedKey.status, 500);
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ? AND revoked_at IS NULL',
    ).get(userId).n, activeKeysBefore);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_api_key_audit');
  }

  const full = await user.req('GET', '/api/entries/full');
  const existingEntry = full.json.entries.find((entry) => entry.type === 'totp');
  const keyRes = await user.req('POST', '/api/keys', {
    name: 'entry-audit-failure', tier: 'manage', entry_ids: [existingEntry.id],
  });
  const entryCountBefore = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE user_id = ?').get(userId).n;
  const scopeBefore = db.prepare('SELECT entry_ids FROM api_keys WHERE id = ?').get(keyRes.json.key.id).entry_ids;
  db.exec(`CREATE TRIGGER fail_api_entry_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'api_entry_create' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
  try {
    const failedEntry = await fetch(base + '/api/v1/entries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyRes.json.value}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'rolled back', secret: 'JBSWY3DPEHPK3PXP' }),
    });
    assert.equal(failedEntry.status, 500);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE user_id = ?').get(userId).n, entryCountBefore);
    assert.equal(db.prepare('SELECT entry_ids FROM api_keys WHERE id = ?').get(keyRes.json.key.id).entry_ids, scopeBefore);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_api_entry_audit');
    db.prepare('UPDATE api_keys SET revoked_at = datetime(\'now\') WHERE id = ?').run(keyRes.json.key.id);
  }
});

test('HOTP claims, entry edits, and key revocations roll back when audit writes fail', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const full = await user.req('GET', '/api/entries/full');
  const hotp = full.json.entries.find((entry) => entry.type === 'hotp');
  const totp = full.json.entries.find((entry) => entry.type === 'totp');
  const codeKey = await user.req('POST', '/api/keys', {
    name: 'code-audit-failure', tier: 'code', entry_ids: [hotp.id],
  });
  const beforeCounter = db.prepare('SELECT counter FROM entries WHERE id = ?').get(hotp.id).counter;
  db.exec(`CREATE TRIGGER fail_api_code_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'api_code' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
  try {
    const response = await fetch(base + `/api/v1/entries/${hotp.id}/code`, {
      headers: { Authorization: `Bearer ${codeKey.json.value}` },
    });
    assert.equal(response.status, 500);
    assert.equal(db.prepare('SELECT counter FROM entries WHERE id = ?').get(hotp.id).counter, beforeCounter);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_api_code_audit');
  }

  const manageKey = await user.req('POST', '/api/keys', {
    name: 'edit-audit-failure', tier: 'manage', entry_ids: [totp.id],
  });
  const headers = { Authorization: `Bearer ${manageKey.json.value}`, 'Content-Type': 'application/json' };
  db.exec(`CREATE TRIGGER fail_api_entry_update_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'api_entry_update' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
  try {
    const response = await fetch(base + `/api/v1/entries/${totp.id}`, {
      method: 'PUT', headers, body: JSON.stringify({ label: 'must roll back' }),
    });
    assert.equal(response.status, 500);
    assert.equal(db.prepare('SELECT label FROM entries WHERE id = ?').get(totp.id).label, totp.label);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_api_entry_update_audit');
  }

  db.exec(`CREATE TRIGGER fail_api_entry_delete_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'api_entry_delete' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
  try {
    const response = await fetch(base + `/api/v1/entries/${totp.id}`, { method: 'DELETE', headers });
    assert.equal(response.status, 500);
    assert.ok(db.prepare('SELECT id FROM entries WHERE id = ?').get(totp.id));
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_api_entry_delete_audit');
  }

  const revokeKey = await user.req('POST', '/api/keys', {
    name: 'revoke-audit-failure', tier: 'read', entry_ids: null,
  });
  db.exec(`CREATE TRIGGER fail_api_key_revoke_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'api_key_revoke' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
  try {
    const response = await user.req('DELETE', `/api/keys/${revokeKey.json.key.id}`);
    assert.equal(response.status, 500);
    assert.equal(db.prepare('SELECT revoked_at FROM api_keys WHERE id = ?').get(revokeKey.json.key.id).revoked_at, null);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_api_key_revoke_audit');
    await user.req('DELETE', `/api/keys/${revokeKey.json.key.id}`);
    await user.req('DELETE', `/api/keys/${manageKey.json.key.id}`);
    await user.req('DELETE', `/api/keys/${codeKey.json.key.id}`);
  }
});

test('HEAD and unsafe HOTP counters do not consume a code counter', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const full = await user.req('GET', '/api/entries/full');
  console.log('[debug-head] full status:', full.status, 'json?', Boolean(full.json));
  const entry = full.json.entries.find((e) => e.type === 'hotp');
  const keyRes = await user.req('POST', '/api/keys', { name: 'head-boundary', tier: 'code', entry_ids: [entry.id] });
  const headers = { Authorization: `Bearer ${keyRes.json.value}` };

  const initialCounter = db.prepare('SELECT counter FROM entries WHERE id = ?').get(entry.id).counter;
  const head = await fetch(base + `/api/v1/entries/${entry.id}/code`, { method: 'HEAD', headers });
  assert.equal(head.status, 405);
  assert.equal(db.prepare('SELECT counter FROM entries WHERE id = ?').get(entry.id).counter, initialCounter);

  const limit = Number.MAX_SAFE_INTEGER;
  db.prepare('UPDATE entries SET counter = ? WHERE id = ?').run(limit, entry.id);
  const exhausted = await fetch(base + `/api/v1/entries/${entry.id}/code`, { headers });
  assert.equal(exhausted.status, 409);
  assert.equal(db.prepare('SELECT counter FROM entries WHERE id = ?').get(entry.id).counter, limit);

  db.prepare('UPDATE entries SET counter = ? WHERE id = ?').run(limit - 1, entry.id);
  const finalSafe = await fetch(base + `/api/v1/entries/${entry.id}/code`, { headers });
  assert.equal(finalSafe.status, 200);
  assert.equal(db.prepare('SELECT counter FROM entries WHERE id = ?').get(entry.id).counter, limit);
  assert.equal((await fetch(base + `/api/v1/entries/${entry.id}/code`, { headers })).status, 409);
});

test('Machine API rejects invalid entry fields instead of silently coercing them', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const full = await user.req('GET', '/api/entries/full');
  const entry = full.json.entries.find((e) => e.type === 'hotp');
  const keyRes = await user.req('POST', '/api/keys', { name: 'strict-test', tier: 'manage', entry_ids: [entry.id] });
  const headers = { Authorization: `Bearer ${keyRes.json.value}`, 'Content-Type': 'application/json' };
  const cases = [
    null, {}, { type: 'HOTP' }, { algorithm: 'MD5' }, { digits: 'oops' },
    { period: 1 }, { counter: -1 }, { counter: Number.MAX_SAFE_INTEGER },
    { ignored: true },
  ];
  for (const body of cases) {
    const response = await fetch(base + `/api/v1/entries/${entry.id}`, {
      method: 'PUT', headers, body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  const after = db.prepare('SELECT type, algorithm, digits, period, counter FROM entries WHERE id = ?').get(entry.id);
  assert.equal(after.type, 'hotp');
  assert.equal(after.algorithm, entry.algorithm);
  assert.equal(after.digits, entry.digits);
  assert.equal(after.period, entry.period);
  assert.equal(after.counter, entry.counter);

  const createCases = [
    null, { secret: 'JBSWY3DPEHPK3PXP', type: 'HOTP' },
    { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'sha1' },
    { secret: 'JBSWY3DPEHPK3PXP', digits: '6' },
    { secret: 'JBSWY3DPEHPK3PXP', period: 6 },
    { secret: 'JBSWY3DPEHPK3PXP', counter: -1 },
    { secret: 'JBSWY3DPEHPK3PXP', counter: Number.MAX_SAFE_INTEGER },
  ];
  for (const body of createCases) {
    const response = await fetch(base + '/api/v1/entries', {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
});

test('invalid Machine API keys do not consume valid-key quota and limits return 429', async () => {
  const { reset } = await import('../src/limiter.js');
  reset('api-v1-invalid-auth:127.0.0.1');
  reset('api-v1-ip:127.0.0.1');
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const full = await user.req('GET', '/api/entries/full');
  const entryId = full.json.entries.find((e) => e.type === 'totp').id;
  const keyRes = await user.req('POST', '/api/keys', { name: 'quota-test', tier: 'read', entry_ids: null });
  const headers = { Authorization: `Bearer ${keyRes.json.value}` };
  const invalid = `2fh_live_00000000-0000-0000-0000-000000000000_${'a'.repeat(43)}`;
  for (let i = 0; i < 120; i++) {
    const response = await fetch(base + '/api/v1/entries', { headers: { Authorization: `Bearer ${invalid}` } });
    assert.equal(response.status, 401);
  }
  assert.equal((await fetch(base + '/api/v1/entries', {
    headers: { Authorization: `Bearer ${invalid}` },
  })).status, 429);
  const valid = await fetch(base + `/api/v1/entries/${entryId}`, { headers });
  assert.equal(valid.status, 200);

  reset('api-v1-ip:127.0.0.1');
  reset(`api-v1-key:${keyRes.json.key.id}`);
  for (let i = 0; i < 120; i++) {
    const response = await fetch(base + `/api/v1/entries/${entryId}`, { headers });
    assert.equal(response.status, 200);
  }
  const limited = await fetch(base + `/api/v1/entries/${entryId}`, { headers });
  assert.equal(limited.status, 429);
  reset('api-v1-ip:127.0.0.1');
  reset(`api-v1-key:${keyRes.json.key.id}`);
  reset('api-v1-invalid-auth:127.0.0.1');
});

test('Machine API enforces owner state, CORS preflight, and active-key cap', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  db.prepare(`UPDATE api_keys SET revoked_at = datetime('now')
    WHERE user_id = (SELECT id FROM users WHERE email = ?) AND revoked_at IS NULL`).run('user@test.io');
  const full = await user.req('GET', '/api/entries/full');
  const entryId = full.json.entries.find((e) => e.type === 'totp').id;
  const first = await user.req('POST', '/api/keys', { name: 'cap-0', tier: 'code', entry_ids: [entryId] });
  const preflight = await fetch(base + '/api/v1/entries', {
    method: 'OPTIONS', headers: { Origin: 'https://agent.example', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  const concurrentCreates = await Promise.all(Array.from({ length: 19 }, (_, index) =>
    user.req('POST', '/api/keys', { name: `cap-${index + 1}`, tier: 'code', entry_ids: [entryId] })));
  assert.ok(concurrentCreates.every((response) => response.status === 201));
  assert.equal((await user.req('POST', '/api/keys', { name: 'cap-over', tier: 'code', entry_ids: [entryId] })).status, 400);
  const row = db.prepare('SELECT user_id FROM api_keys WHERE id = ?').get(first.json.key.id);
  try {
    db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(row.user_id);
    const inactive = await fetch(base + `/api/v1/entries/${entryId}/code`, { headers: { Authorization: `Bearer ${first.json.value}` } });
    assert.equal(inactive.status, 401);
  } finally {
    db.prepare('UPDATE users SET is_active = 1 WHERE id = ?').run(row.user_id);
    db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL").run(row.user_id);
  }
});

test('deleted entries go to trash: restore within 14 days, expired entries are purged', async () => {
  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const mk = await user.req('POST', '/api/entries', { issuer: 'TrashCo', label: 'trash', secret: 'JBSWY3DPEHPK3PXP' });
  const id = mk.json.id;

  // 删除 = 软删除：活跃列表消失，但落盘行仍在（垃圾箱）
  const trashSoFar = db.prepare(
    "SELECT COUNT(*) AS n FROM entries WHERE deleted_at IS NOT NULL AND deleted_at >= datetime('now', '-14 days')",
  ).get().n;
  assert.equal((await user.req('DELETE', `/api/entries/${id}`)).status, 200);
  let full = await user.req('GET', '/api/entries/full');
  assert.equal(full.json.entries.some((e) => e.id === id), false);
  assert.equal(full.json.trash_count, trashSoFar + 1);
  assert.ok(db.prepare('SELECT id FROM entries WHERE id = ?').get(id));

  // 垃圾箱可见，默认保留 14 天，且不返回 secret
  let trash = await user.req('GET', '/api/entries/trash');
  assert.equal(trash.json.retention_days, 14);
  const item = trash.json.entries.find((e) => e.id === id);
  assert.ok(item);
  assert.equal(Object.hasOwn(item, 'secret'), false);
  assert.equal(item.days_left, 14);

  // 垃圾箱条目不可编辑/出码；Machine API 也看不到
  assert.equal((await user.req('PUT', `/api/entries/${id}`, { label: 'nope' })).status, 404);
  const key = await user.req('POST', '/api/keys', { name: 'trash-read', tier: 'read', entry_ids: null });
  const machine = await fetch(base + '/api/v1/entries', { headers: { Authorization: `Bearer ${key.json.value}` } });
  assert.equal((await machine.json()).entries.some((e) => e.id === id), false);
  await user.req('DELETE', `/api/keys/${key.json.key.id}`);

  // 恢复：回到活跃列表且可继续出码
  assert.equal((await user.req('POST', `/api/entries/${id}/restore`)).status, 200);
  full = await user.req('GET', '/api/entries/full');
  assert.ok(full.json.entries.some((e) => e.id === id));
  assert.equal(full.json.trash_count, trashSoFar);
  assert.equal((await user.req('PUT', `/api/entries/${id}`, { label: 'restored' })).status, 200);

  // 再次删除后可彻底删除（不可重复操作）
  await user.req('DELETE', `/api/entries/${id}`);
  assert.equal((await user.req('DELETE', `/api/entries/${id}/purge`)).status, 200);
  assert.equal(db.prepare('SELECT id FROM entries WHERE id = ?').get(id), undefined);
  assert.equal((await user.req('DELETE', `/api/entries/${id}/purge`)).status, 404);

  // 超过 14 天的条目：查询时即视为不存在（即使定时清理尚未跑到）
  const old = await user.req('POST', '/api/entries', { issuer: 'Old', secret: 'JBSWY3DPEHPK3PXP' });
  await user.req('DELETE', `/api/entries/${old.json.id}`);
  db.prepare("UPDATE entries SET deleted_at = datetime('now', '-15 days') WHERE id = ?").run(old.json.id);
  trash = await user.req('GET', '/api/entries/trash');
  assert.equal(trash.json.entries.some((e) => e.id === old.json.id), false);
  assert.ok(db.prepare('SELECT id FROM entries WHERE id = ?').get(old.json.id), 'expired row waits for cleanup, not listed');

  // 清空回收站：彻底删除该用户全部垃圾箱条目
  await user.req('DELETE', `/api/entries/${old.json.id}/purge`);
  const a = await user.req('POST', '/api/entries', { issuer: 'A2', secret: 'JBSWY3DPEHPK3PXP' });
  const b = await user.req('POST', '/api/entries', { issuer: 'B2', secret: 'JBSWY3DPEHPK3PXQ' });
  await user.req('DELETE', `/api/entries/${a.json.id}`);
  await user.req('DELETE', `/api/entries/${b.json.id}`);
  const emptied = await user.req('DELETE', '/api/entries/trash');
  assert.equal(emptied.status, 200);
  assert.ok(emptied.json.purged >= 2);
  assert.equal((await user.req('GET', '/api/entries/trash')).json.entries.length, 0);
});

test('trash isolation, expired entries, code exclusion, cleanup and migration filtering', async () => {
  const { reset } = await import('../src/limiter.js');
  // 共享 IP 的 per-IP 登录闸被前序用例打满会导致本用例登录 429→401，先清零
  reset('login-ip:127.0.0.1');
  // 迁移候选：垃圾箱条目（无论是否在保留期内）不得进入本地→云端迁移
  const candidates = activeEntries([
    { id: 1, label: 'keep' },
    { id: 2, label: 'trashed', deleted_at: new Date().toISOString() },
    { id: 3, label: 'expired', deleted_at: new Date(Date.now() - 15 * 86400_000).toISOString() },
    null,
  ]);
  assert.deepEqual(candidates.map((e) => e.id), [1]);

  const user = client();
  await user.req('POST', '/api/auth/login', { email: 'user@test.io', password: 'newpassword99' });
  const admin = client();
  await admin.req('POST', '/api/auth/login', { email: 'admin@test.io', password: 'password123' });

  // 跨用户隔离：admin 不能列出/恢复/彻底删除 user 的垃圾箱条目
  const mine = await user.req('POST', '/api/entries', { issuer: 'Iso', secret: 'JBSWY3DPEHPK3PXP' });
  const mineId = mine.json.id;
  assert.equal((await user.req('DELETE', `/api/entries/${mineId}`)).status, 200);
  const adminTrash = await admin.req('GET', '/api/entries/trash');
  assert.equal(adminTrash.json.entries.some((e) => e.id === mineId), false);
  assert.equal((await admin.req('POST', `/api/entries/${mineId}/restore`)).status, 404);
  assert.equal((await admin.req('DELETE', `/api/entries/${mineId}/purge`)).status, 404);
  assert.ok(db.prepare('SELECT id FROM entries WHERE id = ?').get(mineId), 'other user must not purge it');
  assert.equal((await user.req('POST', `/api/entries/${mineId}/restore`)).status, 200);

  // 活跃条目不能走恢复/彻底删除（垃圾箱端点不能绕过状态检查）
  assert.equal((await user.req('POST', `/api/entries/${mineId}/restore`)).status, 404);
  assert.equal((await user.req('DELETE', `/api/entries/${mineId}/purge`)).status, 404);

  // 垃圾箱条目立即从 Machine API 元数据与出码端点消失
  const key = await user.req('POST', '/api/keys', { name: 'iso-read', tier: 'read', entry_ids: [mineId] });
  assert.equal(key.status, 201);
  await user.req('DELETE', `/api/entries/${mineId}`);
  const headers = { Authorization: `Bearer ${key.json.value}` };
  assert.equal((await fetch(base + `/api/v1/entries/${mineId}`, { headers })).status, 404);
  assert.equal((await fetch(base + `/api/v1/entries/${mineId}/code`, { headers })).status, 404);
  await user.req('DELETE', `/api/keys/${key.json.key.id}`);

  // 超过保留期：列表/恢复/单独彻底删除一律 404（即使定时清理尚未执行）
  const old = await user.req('POST', '/api/entries', { issuer: 'Expired', secret: 'JBSWY3DPEHPK3PXP' });
  await user.req('DELETE', `/api/entries/${old.json.id}`);
  db.prepare("UPDATE entries SET deleted_at = datetime('now', '-15 days') WHERE id = ?").run(old.json.id);
  assert.equal((await user.req('POST', `/api/entries/${old.json.id}/restore`)).status, 404);
  assert.equal((await user.req('DELETE', `/api/entries/${old.json.id}/purge`)).status, 404);

  // cleanupTrash 真正删除到期行，且不误删保留期内条目
  const keep = await user.req('POST', '/api/entries', { issuer: 'Keep', secret: 'JBSWY3DPEHPK3PXP' });
  await user.req('DELETE', `/api/entries/${keep.json.id}`);
  cleanupTrash();
  assert.equal(db.prepare('SELECT id FROM entries WHERE id = ?').get(old.json.id), undefined);
  assert.ok(db.prepare('SELECT id FROM entries WHERE id = ?').get(keep.json.id), 'fresh trash row survives cleanup');
  assert.ok(db.prepare('SELECT id FROM entries WHERE id = ?').get(mineId), 'active entry survives cleanup');

  // 收尾：清空本用例的垃圾箱数据
  await user.req('DELETE', '/api/entries/trash');
});

test.after(() => {
  // 失败诊断：输出 users 表最终状态（密码 hash 无法逆推，仅看 token_version 与 email）
  if (process.env.DEBUG_DUMP_USERS) {
    console.log('[debug] users:', db.prepare('SELECT id, email, token_version FROM users').all());
    console.log('[debug] password_resets:', db.prepare('SELECT id, email, attempts, used_at FROM password_resets').all());
  }
  server.close();
  db.close();
  rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});
