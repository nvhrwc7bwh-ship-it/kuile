/**
 * 亏了 · 开发工具面板 · 独立启动入口
 * ===========================================================================
 * 【为什么面板是【独立进程】】
 *   这是本方案「对既有代码零影响」的核心。
 *
 *   如果把面板挂到 src/server.js 上，就要改那个文件 ——
 *   即使只加一行，删面板时那行也得删，
 *   而且主服务多了一个 /devtool 入口（万一环境变量配错就意外暴露）。
 *
 *   独立进程则：
 *     · src/server.js —— 【一个字都不改】
 *     · 面板跑在 3010 端口，业务后端跑在 3000 端口
 *     · 面板关掉，业务后端照常跑，小程序照常用
 *     · 删面板 = 删掉 devtool/ 文件夹 + 一个启动脚本，零残留
 *
 * 【⚠️ 需要先开着业务后端】
 *   面板会通过 HTTP 调业务后端的 /api/* 接口（走真实业务链路，
 *   保证押金 / 状态机 / 鉴权规则 100% 原样生效），
 *   所以业务后端必须在 3000 端口跑着。
 *   —— 本地开发时双击「05-上线执行清单/2-开后端.bat」即可。
 *
 * 【怎么跑】
 *   node devtool/server.js
 *   然后浏览器打开 http://127.0.0.1:3010
 *
 * 【环境变量】
 *   DEVTOOL_ENABLED=true      必须，否则面板整个不可用
 *   DEVTOOL_PASSWORD=xxxx     必须，否则面板进不去
 *   DEVTOOL_PORT=3010         面板端口（默认 3010）
 *   DEVTOOL_TARGET_PORT=3000  业务后端端口（默认 3000）
 * ===========================================================================
 */
const express = require('express');
const path = require('path');
const cors = require('cors');
const logger = require('../src/logger');
const auth = require('./auth');
const routes = require('./routes');
const { fail, ERR } = require('../src/utils');

const PORT = Number(process.env.DEVTOOL_PORT) || 3010;

const app = express();

app.disable('x-powered-by');
app.use(cors());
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

/* 面板路由 */
app.use('/devtool', routes);

/* 根路径重定向到面板 */
app.get('/', (req, res) => {
  res.redirect('/devtool/');
});

/* 404 */
app.use((req, res) => {
  res.status(404).json(fail(ERR.NOT_FOUND, `面板接口不存在：${req.method} ${req.path}`));
});

/* 统一错误处理 */
app.use((err, req, res, next) => {
  logger.error('面板未捕获异常', { err: err.message, stack: err.stack });
  res.status(500).json(fail(ERR.SERVER, err.message || '面板内部错误'));
});

/* ---------------------------------------------------------------------------
 * 启动
 * ------------------------------------------------------------------------ */
function start() {
  if (!auth.devtoolEnabled()) {
    logger.error('开发工具面板未开启 —— 请在 .env 里设 DEVTOOL_ENABLED=true');
    process.exit(1);
  }
  if (!auth.configuredPassword()) {
    logger.error('开发工具面板没配密码 —— 请在 .env 里设 DEVTOOL_PASSWORD=你的密码');
    process.exit(1);
  }

  app.listen(PORT, '127.0.0.1', () => {
    logger.info('亏了 · 开发工具面板已启动', {
      url: 'http://127.0.0.1:' + PORT + '/devtool/',
      targetPort: process.env.DEVTOOL_TARGET_PORT || process.env.PORT || 3000,
    });
  });
}

process.on('unhandledRejection', (reason) => {
  logger.error('面板未处理的 Promise 异常', { reason: String(reason) });
});

if (require.main === module) {
  start();
}

module.exports = { app, start };
