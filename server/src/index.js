import { config } from './config.js';
import { Router, createAppServer } from './http.js';
import { registerAuthRoutes, bootstrapInfo } from './routes/auth.js';
import { registerEntryRoutes } from './routes/entries.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerApiKeyRoutes } from './routes/api-keys.js';
import { registerApiV1Routes } from './routes/api-v1.js';
import { scheduleAuditCleanup, scheduleTrashCleanup, schedulePasswordResetsCleanup } from './db.js';

scheduleAuditCleanup();
scheduleTrashCleanup();
schedulePasswordResetsCleanup();

const router = new Router();
// 健康探针带运维面状态（无敏感字段）：ok/uptime 供存活探测，register_mode/mail_reset_enabled
// 供部署校验（免登后查 bootstrap 也能拿，但探针一把请求更省）
router.get('/api/health', async (ctx) => ctx.json(200, {
  ok: true,
  uptime_s: Math.floor(process.uptime()),
  ...bootstrapInfo(),
}));
registerAuthRoutes(router);
registerEntryRoutes(router);
registerAdminRoutes(router);
registerApiKeyRoutes(router);
registerApiV1Routes(router);

const server = createAppServer(router, { staticDir: config.staticDir, bodyLimit: config.bodyLimit });
// 默认仅绑回环（HOST 未设时）；确需对外监听必须显式 HOST=0.0.0.0
const host = process.env.HOST || '127.0.0.1';
server.listen(config.port, host, () => {
  console.log(`[2fa-hub] listening on http://${host}:${config.port}`);
});

// 优雅停机：docker stop 先发 SIGTERM，关掉监听等在途请求收尾（9s 强杀兜底，留 1s 余量给 SIGKILL 前）
process.on('SIGTERM', () => {
  console.log('[2fa-hub] SIGTERM received, shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 9000).unref();
});
