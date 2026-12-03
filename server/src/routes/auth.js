// 认证路由：注册（首位用户自动管理员）/ 登录 / 登出 / 当前用户 / 改密
import { randomInt, timingSafeEqual } from 'node:crypto';
import { db, getSetting, audit, transaction } from '../db.js';
import { hashPassword, verifyPassword, signToken, verifyToken, sessionExpiry, hashApiKey, verifyApiKey } from '../crypto.js';
import { HttpError } from '../http.js';
import { allow, reset } from '../limiter.js';
import { config } from '../config.js';
import { getTurnstileConfig, verifyTurnstile } from '../turnstile.js';
import { mailSendingEnabled, sendMail } from '../onemail.js';

export const COOKIE_NAME = 'otk_session';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 长度恒定的字符串比较（防时序侧信道），不等长直接判否 */
function timingSafeEq(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function cookieHeader(token, maxAgeSeconds) {
  const parts = [
    `${COOKIE_NAME}=${token}`, 'Path=/', 'HttpOnly',
    `SameSite=${config.cookieSameSite}`,
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, is_admin: !!u.is_admin, is_active: !!u.is_active };
}

function issueSession(ctx, user) {
  const payload = { uid: user.id, ver: user.token_version, exp: sessionExpiry() };
  ctx.setCookie(cookieHeader(signToken(payload), config.tokenTtlDays * 86400));
}

/** 首次启动时系统里是否存在任何用户 */
export function userCount() {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
}

function effectiveRegisterMode() {
  return getSetting('register_mode', config.registerMode);
}

/** 启动探测公共字段（无敏感信息）：bootstrap 与 /api/health 共用 */
export function bootstrapInfo() {
  const turnstileCfg = getTurnstileConfig();
  return {
    initialized: userCount() > 0,
    register_mode: effectiveRegisterMode(),
    turnstile_enabled: turnstileCfg.enabled,
    turnstile_sitekey: turnstileCfg.enabled ? turnstileCfg.siteKey : null,
    mail_reset_enabled: mailSendingEnabled(),
  };
}

export function registerAuthRoutes(router) {
  router.post('/api/auth/register', async (ctx) => {
    // 邮箱统一小写入库：登录/重置链路均按小写查找，注册不归一会造成 Mixed-Case 无法找回密码
    const email = String(ctx.body?.email || '').trim().toLowerCase();
    const { name, password } = ctx.body || {};
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid email');
    if (!password || String(password).length < 8) throw new HttpError(400, 'password must be at least 8 characters');
    const mode = effectiveRegisterMode();
    // 首个用户豁免注册模式限制（否则 REGISTER_MODE=closed/invite 的全新实例无法初始化）
    if (userCount() > 0) {
      if (mode === 'closed') throw new HttpError(403, 'registration is disabled');
      if (mode === 'invite') {
        // 邀请码只经环境变量配置（INVITE_CODE）；未配置时视为关闭注册，避免"锁死"假象
        const expected = getSetting('invite_code', config.inviteCode);
        if (!expected || !timingSafeEq(String(ctx.body?.invite_code || ''), String(expected))) {
          throw new HttpError(403, 'invalid invite code');
        }
      }
    }
    // Cloudflare Turnstile 人机验证校验（启用时防刷号与自动化攻击）
    const turnstileCfg = getTurnstileConfig();
    if (turnstileCfg.enabled) {
      const turnstileToken = ctx.body?.turnstile_token || ctx.body?.['cf-turnstile-response'];
      if (!turnstileToken) {
        throw new HttpError(400, '请先完成人机安全验证 (Cloudflare Turnstile)');
      }
      const verifyResult = await verifyTurnstile(turnstileToken, ctx.ip);
      if (!verifyResult.success) {
        throw new HttpError(400, '人机安全验证未通过，请刷新后重试');
      }
    }
    if (!allow(`register:${ctx.ip}`, 5, 3600_000)) throw new HttpError(429, 'too many attempts');
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'email already registered');
    // 首位用户授予管理员必须在 INSERT 内原子判定，否则并发注册可产生多个管理员
    let info;
    try {
      info = db.prepare(
        `INSERT INTO users (email, name, password_hash, is_admin)
         VALUES (?, ?, ?, (SELECT CASE WHEN COUNT(*) = 0 THEN 1 ELSE 0 END FROM users))`,
      ).run(email, String(name || email.split('@')[0]).slice(0, 50), hashPassword(password));
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'email already registered');
      throw err;
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    audit(user.id, 'register', `email=${user.email} admin=${user.is_admin}`, ctx.ip, ctx.ua);
    issueSession(ctx, user);
    ctx.json(201, { user: publicUser(user) });
  });

  router.post('/api/auth/login', async (ctx) => {
    const { email, password } = ctx.body || {};
    const em = String(email || '').toLowerCase();
    // 双闸：per-(ip,email) 针对单账号撞库；per-IP 总闸针对跨账号密码喷洒（IP 由 TRUST_PROXY 决定，见 http.js）
    if (!allow(`login:${ctx.ip}:${em}`, 10, 5 * 60_000)) throw new HttpError(429, 'too many attempts, try later');
    if (!allow(`login-ip:${ctx.ip}`, 30, 5 * 60_000)) throw new HttpError(429, 'too many attempts, try later');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || ''));
    // 统一失败响应，防账号枚举
    const fail = () => {
      audit(user?.id ?? null, 'login_fail', String(email || ''), ctx.ip, ctx.ua);
      throw new HttpError(401, 'invalid email or password');
    };
    if (!user || !verifyPassword(String(password || ''), user.password_hash)) fail();
    if (!user.is_active) throw new HttpError(403, 'account disabled, contact admin');
    // 只重置 per-(ip,email) 撞库闸；per-IP 喷洒闸必须保留——持任一有效凭证的攻击者
    // 若能借成功登录清零总闸，即可每 30 次穿插一次登录无限喷洒
    reset(`login:${ctx.ip}:${em}`);
    issueSession(ctx, user);
    audit(user.id, 'login', '', ctx.ip, ctx.ua);
    ctx.json(200, { user: publicUser(user) });
  });

  router.post('/api/auth/logout', async (ctx) => {
    ctx.setCookie(cookieHeader('', 0));
    ctx.json(200, { ok: true });
  });

  router.get('/api/me', authRequired, async (ctx) => {
    ctx.json(200, { user: publicUser(ctx.user) });
  });

  router.post('/api/auth/change-password', authRequired, async (ctx) => {
    const { current, next } = ctx.body || {};
    // 敏感变更限流：防持会话者无限撞 current 密码
    if (!allow(`authchange:${ctx.user.id}`, 10, 10 * 60_000)) throw new HttpError(429, 'too many attempts, try later');
    if (!verifyPassword(String(current || ''), ctx.user.password_hash)) throw new HttpError(401, 'wrong current password');
    if (!next || String(next).length < 8) throw new HttpError(400, 'password must be at least 8 characters');
    // 改密提升 token_version：旧会话全部失效
    db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = datetime(\'now\') WHERE id = ?')
      .run(hashPassword(next), ctx.user.id);
    audit(ctx.user.id, 'change_password', '', ctx.ip, ctx.ua);
    issueSession(ctx, { ...ctx.user, token_version: ctx.user.token_version + 1 });
    ctx.json(200, { ok: true });
  });

  router.post('/api/auth/update-profile', authRequired, async (ctx) => {
    // 允许显式清空昵称（落空串）；仅注册时才回退邮箱前缀
    const name = String(ctx.body?.name || '').trim().slice(0, 50);
    db.prepare('UPDATE users SET name = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(name, ctx.user.id);
    audit(ctx.user.id, 'update_profile', `name=${name}`, ctx.ip, ctx.ua);
    ctx.json(200, { user: publicUser({ ...ctx.user, name }) });
  });

  router.post('/api/auth/change-email', authRequired, async (ctx) => {
    const { current, next } = ctx.body || {};
    if (!allow(`authchange:${ctx.user.id}`, 10, 10 * 60_000)) throw new HttpError(429, 'too many attempts, try later');
    // 改邮箱属高敏操作：必须先验证当前密码，防会话被劫持后直接改绑
    if (!verifyPassword(String(current || ''), ctx.user.password_hash)) throw new HttpError(401, 'wrong current password');
    const email = String(next || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid email');
    if (email === String(ctx.user.email).toLowerCase()) throw new HttpError(400, 'email unchanged');
    // email 列 UNIQUE COLLATE NOCASE（ASCII 大小写不敏感），预检必须同样 NOCASE，
    // 否则 Alice@X.com / alice@x.com 绕过预检后在 INSERT 撞 UNIQUE 变裸 500
    if (db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email)) throw new HttpError(409, 'email already registered');
    // 邮箱是登录标识，同样提升 token_version：其它设备旧会话全部失效，需重新登录
    db.prepare('UPDATE users SET email = ?, token_version = token_version + 1, updated_at = datetime(\'now\') WHERE id = ?')
      .run(email, ctx.user.id);
    audit(ctx.user.id, 'change_email', `${ctx.user.email} -> ${email}`, ctx.ip, ctx.ua);
    issueSession(ctx, { ...ctx.user, token_version: ctx.user.token_version + 1 });
    ctx.json(200, { user: publicUser({ ...ctx.user, email }) });
  });

  router.get('/api/bootstrap', async (ctx) => {
    // 前端启动探测：注册是否开放 / 系统是否已初始化 / Cloudflare Turnstile 配置 / 忘记密码是否可用
    ctx.json(200, bootstrapInfo());
  });

  // ── 忘记密码两段式：请求验证码 → 验码重置 ─────────────────────────────
  // 发信能力未配置时 fail-closed：不产生假成功，前端引导走管理员重置
  const RESET_CODE_TTL_MS = 10 * 60_000;

  router.post('/api/auth/forgot-password', async (ctx) => {
    if (!allow(`forgot:${ctx.ip}`, 5, 3600_000)) throw new HttpError(429, 'too many attempts, try later');
    if (!mailSendingEnabled()) throw new HttpError(503, 'mail sending not configured, contact admin to reset');
    const email = String(ctx.body?.email || '').trim();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'invalid email');
    const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
    const auditTarget = user?.id ?? null;
    // 未注册邮箱与已注册返回完全一致的响应（防账号枚举）；但只给已注册地址真实发码
    if (user) {
      // CSPRNG 生成验证码：Math.random 非密码学安全，禁止用于凭据
      const code = String(randomInt(100000, 1000000));
      // 单码覆盖：同邮箱旧码立即作废
      db.prepare('UPDATE password_resets SET used_at = datetime(\'now\') WHERE email = ? AND used_at IS NULL')
        .run(user.email.toLowerCase());
      db.prepare('INSERT INTO password_resets (email, code_hash, expires_at) VALUES (?, ?, ?)')
        .run(user.email.toLowerCase(), hashApiKey(code), new Date(Date.now() + RESET_CODE_TTL_MS).toISOString());
      try {
        await sendMail({
          to: user.email,
          subject: '2fa-hub 密码重置验证码',
          text: `你的 2fa-hub 密码重置验证码是：${code}\n\n10 分钟内有效，单次使用。如非本人操作请忽略本邮件。`,
        });
      } catch (err) {
        // 发信失败：不假成功（fail-closed），但把底层技术错误转成可读文案；下同邮箱重发时旧码会被单码覆盖
        console.error('[2fa-hub] forgot-password mail send failed:', err.message);
        throw new HttpError(502, '邮件发送暂时不可用，请稍后重试');
      }
    }
    audit(auditTarget, 'forgot_password_request', `email=${email.toLowerCase()}`, ctx.ip, ctx.ua);
    ctx.json(200, { ok: true, message: '如果该邮箱已注册，重置验证码已发送，请查收（10 分钟内有效）' });
  });

  router.post('/api/auth/reset-password', async (ctx) => {
    if (!allow(`reset:${ctx.ip}`, 10, 3600_000)) throw new HttpError(429, 'too many attempts, try later');
    const { email, code, next } = ctx.body || {};
    const em = String(email || '').trim().toLowerCase();
    const codeStr = String(code || '').trim();
    if (!EMAIL_RE.test(em) || !/^\d{6}$/.test(codeStr)) throw new HttpError(400, 'invalid email or code');
    if (!next || String(next).length < 8) throw new HttpError(400, 'password must be at least 8 characters');
    // 单条最新请求行：与 forgot 的「单码覆盖」语义一致
    const row = db.prepare(
      'SELECT * FROM password_resets WHERE email = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1',
    ).get(em);
    const fail = (msg) => { audit(null, 'reset_password_fail', `email=${em}`, ctx.ip, ctx.ua); throw new HttpError(400, msg); };
    if (!row) fail('invalid or expired code');
    if (new Date(row.expires_at).getTime() < Date.now()) fail('invalid or expired code');
    if (row.attempts >= 5) fail('too many attempts, request a new code');
    if (!verifyApiKey(codeStr, row.code_hash)) {
      db.prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?').run(row.id);
      fail('invalid or expired code');
    }
    const user = db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(em);
    if (!user || !user.is_active) fail('invalid or expired code');
    // 原子消费验证码并改密 + 提升版本号踢掉全部旧会话（含可能的会话劫持者）
    transaction(() => {
      const consumed = db.prepare('UPDATE password_resets SET used_at = datetime(\'now\') WHERE id = ? AND used_at IS NULL').run(row.id);
      if (consumed.changes !== 1) fail('invalid or expired code');
      db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = datetime(\'now\') WHERE id = ?')
        .run(hashPassword(next), user.id);
    });
    audit(user.id, 'reset_password', `email=${em}`, ctx.ip, ctx.ua);
    ctx.json(200, { ok: true });
  });
}

/** 认证中间件：校验 cookie / Bearer，注入 ctx.user */
export function authRequired(ctx) {
  const cookieToken = (ctx.req.headers.cookie || '')
    .split(';').map((s) => s.trim()).find((s) => s.startsWith(COOKIE_NAME + '='));
  const token = cookieToken ? cookieToken.slice(COOKIE_NAME.length + 1)
    : String(ctx.req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const payload = verifyToken(token);
  if (!payload) throw new HttpError(401, 'unauthenticated');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
  if (!user || !user.is_active) throw new HttpError(403, 'account disabled or missing');
  if (user.token_version !== payload.ver) throw new HttpError(401, 'session expired, please login again');
  ctx.user = user;
}

/** 管理员中间件 */
export function adminRequired(ctx) {
  authRequired(ctx);
  if (!ctx.user.is_admin) throw new HttpError(403, 'admin only');
}
