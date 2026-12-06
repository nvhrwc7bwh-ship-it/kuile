/**
 * 亏了 · 网页后台 · 服务入口
 * ===========================================================================
 * 【怎么跑】
 *   node webadmin/server.js
 *   然后浏览器打开 http://127.0.0.1:3011
 *
 * 【线上访问】
 *   走 Nginx 反代：https://admin.kuile.banshengcomp.com → 127.0.0.1:3011
 *   —— 所以这里【绑 0.0.0.0】（Nginx 在同一台机器上，能连到就行）。
 *
 * 【和 devtool 的关系】
 *   两个独立进程：
 *     · devtool → 3010 → 绑 127.0.0.1（内部工具，上线前要删）
 *     · admin   → 3011 → 绑 0.0.0.0（长期运营的网页后台）
 *   互不干扰，删一个不影响另一个。
 *
 * 【环境变量】
 *   ADMIN_ENABLED=true       必须，否则整个后台不可用
 *   ADMIN_PASSWORD=xxxx      必须，否则进不去
 *   ADMIN_PORT=3011          端口（默认 3011）
 *   ADMIN_HOST=0.0.0.0       监听地址（默认 0.0.0.0，配合 Nginx）
 * ===========================================================================
 */
const express = require('express');
const path = require('path');
const logger = require('../src/logger');
const auth = require('./auth');
const routes = require('./routes');
const { fail, BizError, ERR } = require('../src/utils');

const PORT = Number(process.env.ADMIN_PORT) || 3011;
const HOST = process.env.ADMIN_HOST || '0.0.0.0';

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

/* 访问日志 */
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - started;
    const line = `${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms)`;
    if (res.statusCode >= 500) logger.error(line);
    else logger.info(line);
  });
  next();
});

/* ---------------------------------------------------------------------------
 * 后台路由挂载
 * ---------------------------------------------------------------------------
 * 【为什么挂两次】
 *   后台有两种访问方式，两种都要能用：
 *     ① 路径方案   https://kuile.banshengcomp.com/admin/
 *     ② 子域名方案 https://admin.kuile.banshengcomp.com/
 *   第 ② 种方式里，用户访问的是【根路径】，不带 /admin 前缀。
 *   如果只挂 '/admin'，子域名直接打开会 404。
 *
 *   所以这里挂两遍：
 *     · '/admin' —— 路径方案用
 *     · '/'      —— 子域名方案用（根路径直接是后台首页）
 *   两边指向同一个 router，代码只有一份。
 *
 * 【为什么子域名方案不会误伤】
 *   webadmin 是【独立进程】，只监听 3011 —— 它跟业务后端（3000）
 *   和静态资源没有任何关系，挂在 '/' 上不会碰到别的东西。
 *   Nginx 那边也只把 admin. 这个 server_name 指向 3011。
 * ------------------------------------------------------------------------ */
app.use('/admin', routes);
app.use('/', routes);

/* 404 */
app.use((req, res) => {
  res.status(404).json(fail(ERR.NOT_FOUND, `后台接口不存在：${req.method} ${req.path}`));
});

/* 统一错误处理 */
app.use((err, req, res, next) => {
  /* ⚠️ BizError = 业务错误（参数不对 / 没权限 / 状态冲突）
   *   这【不是】服务器故障，不该记成 error 日志，也不该返回 500。
   *   —— 跟 src/server.js 的处理方式一致。
   *
   *   ⚠️ 但「状态冲突」（409）要单独返回 409 而不是 400 ——
   *   前端要靠它区分「你重复审核了」和「你参数填错了」。 */
  if (err instanceof BizError) {
    const http = err.code === ERR.CONFLICT ? 409
      : (err.code === ERR.UNAUTHORIZED ? 401
        : (err.code === ERR.NOT_FOUND ? 404 : 400));
    if (http >= 500) {
      logger.error('后台未捕获异常', { err: err.message, stack: err.stack });
    } else {
      logger.warn('后台业务错误', { path: req.originalUrl, err: err.message });
    }
    res.status(http).json(fail(err.code, err.message));
    return;
  }

  logger.error('后台未捕获异常', { err: err.message, stack: err.stack });
  res.status(500).json(fail(ERR.SERVER, err.message || '后台内部错误'));
});

/* ---------------------------------------------------------------------------
 * 启动
 * ------------------------------------------------------------------------ */
function start() {
  if (!auth.adminEnabled()) {
    logger.error('网页后台未开启 —— 请在 .env 里设 ADMIN_ENABLED=true');
    process.exit(1);
  }
  if (!auth.configuredPassword()) {
    logger.error('网页后台没配密码 —— 请在 .env 里设 ADMIN_PASSWORD=你的密码');
    process.exit(1);
  }

  app.listen(PORT, HOST, () => {
    logger.info('亏了 · 网页后台已启动', {
      port: PORT,
      host: HOST,
      env: process.env.NODE_ENV || 'development',
    });
  });
}

/* 退出时关掉 */
process.on('SIGINT', function () {
  logger.info('网页后台收到退出信号，正在关闭');
  process.exit(0);
});
process.on('SIGTERM', function () {
  logger.info('网页后台收到退出信号，正在关闭');
  process.exit(0);
});

start();
