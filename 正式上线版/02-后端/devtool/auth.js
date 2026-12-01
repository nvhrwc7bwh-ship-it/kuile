/**
 * 亏了 · 开发工具面板 · 密码鉴权中间件
 * ===========================================================================
 * 【这个文件是什么】
 *   给「内部开发工具面板」用的独立鉴权。
 *   —— 它【不复用】src/middleware/auth.js 的 requireAuth，
 *      因为面板不需要「用户登录态」，只需要「操作者是我本人」。
 *
 * 【为什么必须独立】
 *   硬性约束：不动原有 token 鉴权。
 *   如果面板挂到 requireAuth 后面，就得给面板发 token —— 那等于新增一条
 *   「谁都能拿 token 调面板」的路径，风险面变大。
 *   独立一套密码鉴权，面板和业务登录态【完全隔离】：
 *     · 面板的密码 → 面板的内存 token → 只能访问 /devtool/*
 *     · 小程序的 token → 只能访问 /api/*
 *   两条路互不相通。
 *
 * 【密码从哪来】
 *   环境变量 DEVTOOL_PASSWORD（配在 .env 里，不进版本库）。
 *   ⚠️ 没配就【整个面板不可用】—— 不是「默认密码」，是「进不去」。
 *   这是刻意的：宁可配错进不去，也不能有一个所有人都知道的默认密码。
 *
 * 【会话怎么管】
 *   密码登录成功后签一个 32 位随机 token，存在【进程内存】的 Map 里。
 *   · 服务重启 → Map 清空 → 所有人要重新输密码（安全）
 *   · 2 小时过期
 *   · 登录失败 5 次锁 10 分钟
 *   ⚠️ 不入库 —— 面板会话跟业务 session 表毫无关系，删面板 = 删干净。
 *
 * 【上线前清理】
 *   删掉整个 devtool/ 文件夹即可，本文件随之消失。
 * ===========================================================================
 */
const crypto = require('crypto');
const logger = require('../src/logger');
const { BizError, ERR } = require('../src/utils');

/* ---------------------------------------------------------------------------
 * 一、配置
 * ------------------------------------------------------------------------ */

/** 面板会话有效期（毫秒）—— 2 小时 */
const SESSION_TTL = 2 * 60 * 60 * 1000;

/** 登录失败几次锁定 */
const MAX_FAIL = 5;

/** 锁定时长（毫秒）—— 10 分钟 */
const LOCK_TTL = 10 * 60 * 1000;

/* ---------------------------------------------------------------------------
 * 二、状态
 * ------------------------------------------------------------------------ */

/** 已签发的面板 token → { expiresAt } */
const sessions = new Map();

/** 登录失败记录 → { count, lockedUntil } */
const failRecords = new Map();

/**
 * 面板是否开启
 *
 * ⚠️ 为什么默认【关闭】
 *   env 里没配 DEVTOOL_ENABLED=true 时，面板整个不可用。
 *   —— 这样「代码合进 main 但忘了配环境变量」也不会意外开出一个入口。
 */
function devtoolEnabled() {
  const v = process.env.DEVTOOL_ENABLED;
  if (v === undefined || v === '') return false;
  return v === 'true' || v === '1' || v === 'yes';
}

/**
 * 读取配置好的密码
 *
 * ⚠️ 没配 → 返回空串 → 面板不可用（不是「空密码能登录」）
 */
function configuredPassword() {
  return String(process.env.DEVTOOL_PASSWORD || '');
}

/**
 * 定时清掉过期会话
 *
 * ⚠️ 注意：这不是「定时任务 / 自动轮询 / 挂机」
 *   它只是在【有人访问面板时】顺手清理一下过期数据，
 *   不产生任何业务动作、不写数据库、不调接口。
 *   面板是纯手动工具 —— 没有任何自动行为。
 */
function sweepSessions() {
  const now = Date.now();
  let n = 0;
  for (const [k, v] of sessions) {
    if (v.expiresAt.getTime() <= now) {
      sessions.delete(k);
      n++;
    }
  }
  return n;
}

/* ---------------------------------------------------------------------------
 * 三、密码比对
 * ------------------------------------------------------------------------ */

/**
 * 恒定时间比较（防时序侧信道）
 *
 * ⚠️ 为什么不能直接用 ===
 *   'a' === 'b' 会在第一个不同的字符处立刻返回。
 *   攻击者通过测响应时间，可以一个字符一个字符地猜密码。
 *   timingSafeEqual 会比较【全部】字节，耗时与内容无关。
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  /* 长度不同也要走一遍 —— 否则长度本身就是信息。
   * 这里用 sha256 抹平长度差异。 */
  const hashA = crypto.createHash('sha256').update(bufA).digest();
  const hashB = crypto.createHash('sha256').update(bufB).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/* ---------------------------------------------------------------------------
 * 四、登录 / 登出
 * ------------------------------------------------------------------------ */

/**
 * 校验密码并签发面板 token
 *
 * @param {string} password 用户输入的密码
 * @returns {{ok: boolean, token?: string, msg?: string}}
 */
function login(password) {
  sweepSessions();

  /* ① 面板没开 */
  if (!devtoolEnabled()) {
    return { ok: false, msg: '开发工具面板未开启（DEVTOOL_ENABLED 不为 true）' };
  }

  /* ② 没配密码 */
  const expected = configuredPassword();
  if (!expected) {
    return { ok: false, msg: '服务端没配置 DEVTOOL_PASSWORD，面板不可用' };
  }

  /* ③ 正在锁定期 */
  const rec = failRecords.get('__panel__');
  if (rec && rec.lockedUntil && rec.lockedUntil.getTime() > Date.now()) {
    const left = Math.ceil((rec.lockedUntil.getTime() - Date.now()) / 60000);
    return { ok: false, msg: '密码错误次数过多，请 ' + left + ' 分钟后再试' };
  }

  /* ④ 比对密码 */
  if (!safeEqual(String(password || ''), expected)) {
    const count = (rec ? rec.count : 0) + 1;
    const next = { count, lockedUntil: null };
    if (count >= MAX_FAIL) {
      next.lockedUntil = new Date(Date.now() + LOCK_TTL);
      next.count = 0;
      logger.warn('开发工具面板：登录被锁定', { ip: 'unknown' });
    }
    failRecords.set('__panel__', next);
    return { ok: false, msg: '密码错误' };
  }

  /* ⑤ 登录成功 */
  failRecords.delete('__panel__');
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expiresAt: new Date(Date.now() + SESSION_TTL) });

  logger.info('开发工具面板：登录成功');
  return { ok: true, token: token };
}

/**
 * 注销某个 token
 * @param {string} token
 */
function logout(token) {
  if (token) sessions.delete(token);
}

/* ---------------------------------------------------------------------------
 * 五、中间件
 * ------------------------------------------------------------------------ */

/**
 * 面板鉴权中间件
 *
 * 【行为】
 *   ① 面板没开 → 404（看起来像这个接口不存在）
 *   ② 没带 token → 401
 *   ③ token 过期 / 无效 → 401
 *   ④ 通过 → req.devtoolToken = token
 */
function requireDevtool(req, res, next) {
  try {
    if (!devtoolEnabled()) {
      next(new BizError(ERR.NOT_FOUND, '开发工具面板未开启'));
      return;
    }

    const token = String(req.headers['x-devtool-token'] || '').trim();
    if (!token) {
      next(new BizError(ERR.UNAUTHORIZED, '请先输入面板密码'));
      return;
    }

    const s = sessions.get(token);
    if (!s || s.expiresAt.getTime() <= Date.now()) {
      sessions.delete(token);
      next(new BizError(ERR.UNAUTHORIZED, '面板登录已过期，请重新输入密码'));
      return;
    }

    req.devtoolToken = token;
    next();
  } catch (e) {
    next(e);
  }
}

module.exports = {
  login,
  logout,
  requireDevtool,
  devtoolEnabled,
  configuredPassword,
  sweepSessions,
  sessions,
  SESSION_TTL,
};
