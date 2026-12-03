import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
mkdirSync(DATA_DIR, { recursive: true });

// MASTER_KEY：数据加密与签名会话的根密钥（32 字节 hex）。
// 未提供时自动生成并落盘 DATA_DIR/.master_key —— 备份数据库必须同时备份它，否则已加密 secret 无法解密。
function loadMasterKey() {
  const fromEnv = process.env.MASTER_KEY && process.env.MASTER_KEY.trim();
  // 非法 hex 会被 Buffer.from 静默截断成短密钥，必须启动期硬失败
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) {
      throw new Error('[2fa-hub] MASTER_KEY 必须是 64 位 hex（32 字节），当前值不合法，拒绝启动');
    }
    return fromEnv;
  }
  const keyFile = path.join(DATA_DIR, '.master_key');
  if (existsSync(keyFile)) return readFileSync(keyFile, 'utf8').trim();
  const key = Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  writeFileSync(keyFile, key + '\n', { mode: 0o600 });
  console.warn('[2fa-hub] MASTER_KEY 未设置，已自动生成并写入 ' + keyFile);
  console.warn('[2fa-hub] !! 请立即备份该文件：丢失后将无法解密已保存的 2FA secret !!');
  return key;
}

export const config = {
  port: Number(process.env.PORT || 8000),
  dataDir: DATA_DIR,
  dbFile: path.join(DATA_DIR, '2fa-hub.db'),
  masterKey: loadMasterKey(),
  tokenTtlDays: Number(process.env.TOKEN_TTL_DAYS || 14),
  // open: 允许自由注册（首个用户固定为管理员）；closed: 仅管理员可建号；invite: 需邀请码
  registerMode: process.env.REGISTER_MODE || 'open',
  inviteCode: process.env.INVITE_CODE || '',
  // Cloudflare Turnstile 人机验证配置（可随时在管理后台设置或经环境变量配置）
  turnstileSiteKey: process.env.CF_TURNSTILE_SITEKEY || process.env.TURNSTILE_SITEKEY || '',
  turnstileSecretKey: process.env.CF_TURNSTILE_SECRET_KEY || process.env.TURNSTILE_SECRET_KEY || '',
  turnstileEnabled: process.env.CF_TURNSTILE_ENABLED === '1' || process.env.CF_TURNSTILE_ENABLED === 'true',
  cookieSecure: process.env.COOKIE_SECURE !== '0',
  // 前后端分离部署时：cookie 跨站需 SameSite=None（且 Secure=1）
  cookieSameSite: process.env.COOKIE_SAMESITE || 'Strict',
  // 前后端分离部署时：允许的前端来源（逗号分隔的精确 origin，如 https://2fa.example.com）
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // 可信反代：仅当本服务位于同机/可信反代（Caddy/nginx）之后才设 1，
  // 开启后客户端 IP 取 X-Forwarded-For 最右一个非可信跳；默认不信任（防伪造头绕过限流）
  trustProxy: process.env.TRUST_PROXY === '1',
  staticDir: process.env.STATIC_DIR || path.resolve(process.cwd(), 'web/dist'),
  bodyLimit: 1024 * 1024,
  // 忘记密码：经 One-Mail 外部发信 API 发送重置验证码（三项齐备才启用；缺失时 fail-closed 走管理员重置）
  // ONEMAIL_SEND_URL 形如 https://mail-api.example.com/external/api/send_mail
  // ONEMAIL_SEND_TOKEN 为目标地址的 Address JWT（发信身份，非收信凭据）
  // ONEMAIL_FROM 为发件地址（须与该 JWT 的地址一致）
  onemailSendUrl: process.env.ONEMAIL_SEND_URL || '',
  onemailSendToken: process.env.ONEMAIL_SEND_TOKEN || '',
  onemailFrom: process.env.ONEMAIL_FROM || '',
};
