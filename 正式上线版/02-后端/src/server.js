/**
 * 亏了 · 正式上线版 · 后端主入口
 * ===========================================================================
 * 【小白须知】这个文件是后端的启动入口。
 *   服务器上执行： node src/server.js
 *   就把服务跑起来了。
 *
 * 【它做了什么】
 *   1. 启动 HTTP 服务
 *   2. 注册所有 API 路由
 *   3. 每分钟跑一次定时任务（推进 Flag 状态、判断卡、结算）
 *   4. 统一处理错误，返回固定格式
 * ===========================================================================
 */
const express = require('express');
const cors = require('cors');
const config = require('./config');
const logger = require('./logger');
const db = require('./db');
const { ok, fail, BizError, ERR } = require('./utils');

/* ---------------------------------------------------------------------------
 * 应用
 * ------------------------------------------------------------------------ */
const app = express();

/* 信任反向代理（Nginx 在前面），这样 req.ip 才是真实客户端 IP */
app.set('trust proxy', true);
app.disable('x-powered-by');

/* CORS：小程序开发工具和 Web 调试需要，正式版小程序不受影响 */
app.use(cors());

/* 解析 JSON 请求体，限制 2MB */
app.use(express.json({ limit: '2mb' }));

/* 微信支付回调需要原始报文，这里把原文挂到 req.body.__raw */
app.use((req, res, next) => {
  if (req.originalUrl === '/api/pay/notify' && req.body) {
    req.body.__raw = JSON.stringify(req.body);
  }
  next();
});

/* 访问日志 */
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - started;
    const line = `${req.method} ${req.originalUrl} → ${res.statusCode} (${ms}ms)`;
    if (res.statusCode >= 500) logger.error(line);
    else if (res.statusCode >= 400) logger.warn(line);
    else logger.info(line);
  });
  next();
});

/* ---------------------------------------------------------------------------
 * 路由
 * ------------------------------------------------------------------------ */

/** 健康检查 —— 部署时用它确认服务活着 */
app.get('/api/health', async (req, res) => {
  let dbOk = false;
  try {
    dbOk = await db.ping();
  } catch (e) {
    logger.error('健康检查：数据库连接失败', { err: e.message });
  }
  res.json(ok({
    service: 'kuile-api',
    version: require('../package.json').version,
    time: new Date().toISOString(),
    db: dbOk,
    env: config.env,
    /* 押金总开关：false = 内测阶段暂不收取押金 */
    depositEnabled: config.deposit.enabled,
  }, dbOk ? 'ok' : '数据库不可用'));
});

/* ---------------------------------------------------------------------------
 * 测试账号通道（内测用 —— 上线前删掉这一段即可）
 * ---------------------------------------------------------------------------
 * 【它做什么】
 *   ① testAuth：请求里带「测试账号编号」时，查出对应用户并签发真实 token，
 *      覆盖 Authorization 头 —— 于是下游全部既有业务逻辑原样跑起来，
 *      测试账号和真实用户的待遇【完全一样】（该付押金就付押金）。
 *   ② /api/test：登录页下拉面板用的两个接口（列账号 / 登录）。
 *
 * 【安全】
 *   两处都受 TEST_MODE 控制（默认 false）——
 *   开关关着时，testAuth 直接放行、/api/test 直接拒绝。
 *
 * 【⚠️ 顺序为什么必须在业务路由【之前】】
 *   Express 是按注册顺序执行的。
 *   如果 testAuth 注册在 app.use('/api/flags', ...) 后面，
 *   那么 /api/flags 的处理函数【已经跑完并返回响应】了，
 *   testAuth 才轮到执行 —— 那时 req.userId 早就定好了，参数根本不起作用。
 *   所以它必须【先】挂载。
 *
 * 【上线前清理】
 *   删掉这一段 + src/routes/test.js + src/middleware/testAuth.js
 *   + src/services/testUserService.js + 两个 scripts。
 * ------------------------------------------------------------------------- */
app.use('/api', require('./middleware/testAuth').testAuth);
app.use('/api/test', require('./routes/test'));

/* ---------------------------------------------------------------------------
 * 业务路由
 * ------------------------------------------------------------------------ */
app.use('/api/auth', require('./routes/auth'));
app.use('/api/flags', require('./routes/flags'));
app.use('/api/social', require('./routes/social'));
app.use('/api/witness', require('./routes/witness'));
app.use('/api/pay', require('./routes/pay'));
app.use('/api/users', require('./routes/users'));
app.use('/api/me', require('./routes/me'));
app.use('/api/upload', require('./routes/upload'));
app.use('/api', require('./routes/notifications'));

/* ---------------------------------------------------------------------------
 * 管理后台（内部工具）—— ⚠️ 上线前删掉这一行 + src/routes/admin.js
 * ---------------------------------------------------------------------------
 * 【为什么单独挂在这里】
 *   它是【纯附加物】：不被任何业务路由调用，业务路由也不调用它。
 *   删掉这个文件 + 这一行，所有业务功能照常运行。
 *
 *   【它为什么不复用 flagService 的函数】
 *   刻意自己写了一份「筹备期 → 进行中」的逻辑，
 *   这样就【不用修改 flagService.js 一行代码】——
 *   删掉 admin 后，flagService.js 的内容跟改动前完全一致。
 *
 *   【权限】
 *   内测期不限制（任何登录用户都能进）。
 *   上线前在 .env 里填 ADMIN_USER_IDS=usr_xxx,usr_yyy 即可变成白名单。
 * ------------------------------------------------------------------------- */
app.use('/api/admin', require('./routes/admin'));

/* ---------------------------------------------------------------------------
 * 404
 * ------------------------------------------------------------------------ */
app.use((req, res) => {
  res.status(404).json(fail(ERR.NOT_FOUND, `接口不存在：${req.method} ${req.path}`));
});

/* ---------------------------------------------------------------------------
 * 统一错误处理
 * ------------------------------------------------------------------------ */
app.use((err, req, res, next) => {
  if (err instanceof BizError) {
    res.status(400).json(fail(err.code, err.message));
    return;
  }
  logger.error('未捕获异常', {
    path: req.originalUrl,
    err: err.message,
    stack: err.stack,
  });
  res.status(500).json(fail(ERR.SERVER, '服务器开小差了，请稍后再试'));
});

/* ---------------------------------------------------------------------------
 * 定时任务
 * ------------------------------------------------------------------------ */

/**
 * 推进 Flag 生命周期：
 *   · 筹备期到期 → 进行中
 *   · 打卡日次日凌晨 → 判断卡
 *   · 结束日 → 结算
 */
async function tick() {
  try {
    const flagService = require('./services/flagService');
    const r = await flagService.syncLifecycles();
    if (r.prep || r.settled) {
      logger.info('生命周期推进', r);
    }
  } catch (e) {
    logger.error('定时任务执行失败', { err: e.message, stack: e.stack });
  }

  /* 真实用户 Flag 社交氛围增强：分时段点赞 + 测试号监督
   *   与生命周期共用 tick；SKIP_SCHEDULER=true 时整段都不跑。 */
  try {
    const socialBoost = require('./services/socialBoost');
    await socialBoost.tickBoost();
  } catch (e) {
    logger.error('社交增强任务失败', { err: e.message, stack: e.stack });
  }

  /* 见证信用：无争议判定窗关 → pass +2 / 漏判 −5，并写入到账卡队列 */
  try {
    const witnessCredit = require('./services/witnessCredit');
    await witnessCredit.settleClosedWindows();
  } catch (e) {
    logger.error('见证信用扫窗失败', { err: e.message, stack: e.stack });
  }
}

let timer = null;
function startScheduler() {
  if (timer) return;

  /* ⚠️ 本地调试模式：关掉定时任务
   *   原因：本地电脑和线上服务器连的是【同一个数据库】。
   *   两边同时跑这个任务会同时改同一批数据 ——
   *   比如同一局被结算两次、押金被扣两次、信用分扣两次。
   *
   *   开关在 .env 里：SKIP_SCHEDULER=true
   *   线上那份 .env 没这一行（默认 false）→ 线上行为完全不变。
   *
   *   本地只当「API 服务器」用 —— 状态的自动推进交给线上负责。 */
  if (config.skipScheduler) {
    logger.warn('定时任务已关闭（SKIP_SCHEDULER=true）—— 本地调试模式，状态推进由线上负责');
    return;
  }

  /* 每 60 秒跑一次 */
  timer = setInterval(tick, 60 * 1000);
  /* 服务刚启动时先跑一次 */
  setTimeout(tick, 3000);
  logger.info('定时任务已启动（每 60 秒）');
}

/* ---------------------------------------------------------------------------
 * 启动
 * ------------------------------------------------------------------------ */
async function start() {
  try {
    /* 先确认数据库通 */
    /* SKIP_DB_CHECK=1 时跳过（仅供无数据库环境下的路由冒烟测试用） */
    if (process.env.SKIP_DB_CHECK === '1') {
      logger.warn('已跳过数据库连接检查（SKIP_DB_CHECK=1）—— 仅用于接口路由冒烟测试');
    } else {
      const okDb = await db.ping();
      if (!okDb) {
        logger.error('数据库连接失败，服务无法启动。请检查 .env 里的 DB_* 配置。');
        process.exit(1);
      }
      logger.info('数据库连接正常');
    }

    app.listen(config.port, '0.0.0.0', () => {
      logger.info('亏了 · 后端服务已启动', {
        port: config.port,
        env: config.env,
        apiBaseUrl: config.apiBaseUrl,
      });
    });

    startScheduler();
  } catch (e) {
    logger.error('服务启动失败', { err: e.message, stack: e.stack });
    process.exit(1);
  }
}

/* 优雅退出：收到停止信号时先关数据库 */
async function shutdown(signal) {
  logger.info('收到退出信号，正在关闭服务', { signal });
  if (timer) clearInterval(timer);
  try { await db.close(); } catch (e) { /* 忽略 */ }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/* 未捕获的 Promise 异常也要记下来，不能让服务静默死掉 */
process.on('unhandledRejection', (reason) => {
  logger.error('未处理的 Promise 异常', { reason: String(reason) });
});

if (require.main === module) {
  start();
}

module.exports = { app, start, tick };
