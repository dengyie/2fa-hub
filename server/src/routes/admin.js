// 管理员路由：用户全量管控（禁用/启用/删号/重置密码/提权）+ 系统设置 + 审计日志
import { db, audit, setSetting, getSetting } from '../db.js';
import { hashPassword } from '../crypto.js';
import { HttpError } from '../http.js';
import { config } from '../config.js';
import { adminRequired } from './auth.js';
import { getTurnstileConfig } from '../turnstile.js';

function adminUserView(u) {
  return {
    id: u.id, email: u.email, name: u.name, is_admin: !!u.is_admin, is_active: !!u.is_active,
    created_at: u.created_at,
    entries: db.prepare('SELECT COUNT(*) AS n FROM entries WHERE user_id = ? AND deleted_at IS NULL').get(u.id).n,
  };
}

export function registerAdminRoutes(router) {
  router.get('/api/admin/users', adminRequired, async (ctx) => {
    const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
    ctx.json(200, { users: rows.map(adminUserView) });
  });

  router.patch('/api/admin/users/:id', adminRequired, async (ctx) => {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(ctx.params.id));
    if (!target) throw new HttpError(404, 'user not found');
    const b = ctx.body || {};
    if (target.id === ctx.user.id && ((b.is_active !== undefined && !b.is_active) || (b.is_admin !== undefined && !b.is_admin))) {
      throw new HttpError(400, 'cannot disable or demote yourself');
    }
    // 严格布尔归一：字符串 "false" / 0 / undefined 语义各不相同，不得真值短路
    if (b.is_active !== undefined) {
      const active = b.is_active === true || b.is_active === 1;
      db.prepare('UPDATE users SET is_active = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(active ? 1 : 0, target.id);
      audit(ctx.user.id, 'admin_set_active', `user=${target.id} active=${active}`, ctx.ip, ctx.ua);
    }
    if (b.is_admin !== undefined) {
      const admin = b.is_admin === true || b.is_admin === 1;
      db.prepare('UPDATE users SET is_admin = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(admin ? 1 : 0, target.id);
      audit(ctx.user.id, 'admin_set_admin', `user=${target.id} admin=${admin}`, ctx.ip, ctx.ua);
    }
    if (b.name !== undefined) {
      db.prepare('UPDATE users SET name = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(String(b.name).slice(0, 50), target.id);
      audit(ctx.user.id, 'admin_rename', `user=${target.id} name=${String(b.name).slice(0, 50)}`, ctx.ip, ctx.ua);
    }
    if (b.password !== undefined) {
      if (String(b.password).length < 8) throw new HttpError(400, 'password must be at least 8 characters');
      // 重置密码同时作废旧会话
      db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = datetime(\'now\') WHERE id = ?')
        .run(hashPassword(String(b.password)), target.id);
      audit(ctx.user.id, 'admin_reset_password', `user=${target.id}`, ctx.ip, ctx.ua);
    }
    ctx.json(200, { user: adminUserView(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id)) });
  });

  router.delete('/api/admin/users/:id', adminRequired, async (ctx) => {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(ctx.params.id));
    if (!target) throw new HttpError(404, 'user not found');
    if (target.id === ctx.user.id) throw new HttpError(400, 'cannot delete yourself');
    if (target.is_admin && db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get().n <= 1) {
      throw new HttpError(400, 'cannot delete the last admin');
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(target.id); // entries 级联删除
    audit(ctx.user.id, 'admin_delete_user', `user=${target.id} email=${target.email}`, ctx.ip, ctx.ua);
    ctx.json(200, { ok: true });
  });

  router.get('/api/admin/settings', adminRequired, async (ctx) => {
    const turnstileCfg = getTurnstileConfig();
    ctx.json(200, {
      register_mode: getSetting('register_mode', config.registerMode),
      turnstile_enabled: turnstileCfg.enabled,
      turnstile_sitekey: turnstileCfg.siteKey,
      has_turnstile_secretkey: Boolean(turnstileCfg.secretKey),
      turnstile_warning: turnstileCfg.warning || '',
    });
  });

  router.put('/api/admin/settings', adminRequired, async (ctx) => {
    const b = ctx.body || {};
    if (b.register_mode !== undefined) {
      if (!['open', 'closed', 'invite'].includes(b.register_mode)) throw new HttpError(400, 'invalid register_mode');
      setSetting('register_mode', b.register_mode);
      audit(ctx.user.id, 'admin_setting', `register_mode=${b.register_mode}`, ctx.ip, ctx.ua);
    }
    if (b.turnstile_enabled !== undefined) {
      setSetting('turnstile_enabled', b.turnstile_enabled ? '1' : '0');
      audit(ctx.user.id, 'admin_setting', `turnstile_enabled=${b.turnstile_enabled}`, ctx.ip, ctx.ua);
    }
    if (b.turnstile_sitekey !== undefined) {
      setSetting('turnstile_sitekey', String(b.turnstile_sitekey).trim());
      audit(ctx.user.id, 'admin_setting', `turnstile_sitekey=${b.turnstile_sitekey ? 'set' : 'cleared'}`, ctx.ip, ctx.ua);
    }
    if (b.turnstile_secretkey !== undefined) {
      if (b.turnstile_secretkey) {
        setSetting('turnstile_secretkey', String(b.turnstile_secretkey).trim());
        audit(ctx.user.id, 'admin_setting', `turnstile_secretkey=updated`, ctx.ip, ctx.ua);
      } else if (b.turnstile_secretkey === '') {
        setSetting('turnstile_secretkey', '');
        audit(ctx.user.id, 'admin_setting', `turnstile_secretkey=cleared`, ctx.ip, ctx.ua);
      }
    }
    const turnstileCfg = getTurnstileConfig();
    ctx.json(200, {
      register_mode: getSetting('register_mode', config.registerMode),
      turnstile_enabled: turnstileCfg.enabled,
      turnstile_sitekey: turnstileCfg.siteKey,
      has_turnstile_secretkey: Boolean(turnstileCfg.secretKey),
      turnstile_warning: turnstileCfg.warning || '',
    });
  });

  router.get('/api/admin/audit', adminRequired, async (ctx) => {
    const limit = Math.min(500, Math.max(1, Number(ctx.query.get('limit')) || 100));
    // 游标分页（before_id=上一页最小 id）+ action 前缀过滤：审计表 90 天滚动保留，
    // 高频出码类事件会淹没早期记录，无过滤时只能翻到最新一页
    const beforeId = Number(ctx.query.get('before_id')) || 0;
    const action = String(ctx.query.get('action') || '').trim();
    const conds = [];
    const params = [];
    if (beforeId > 0) { conds.push('a.id < ?'); params.push(beforeId); }
    if (action) { conds.push('a.action LIKE ?'); params.push(`${action}%`); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = db.prepare(
      `SELECT a.*, u.email AS user_email FROM audit a LEFT JOIN users u ON u.id = a.user_id
       ${where} ORDER BY a.id DESC LIMIT ?`,
    ).all(...params, limit);
    ctx.json(200, { audit: rows, next_before_id: rows.length === limit ? rows[rows.length - 1].id : null });
  });
}
