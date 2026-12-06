/**
 * 亏了 · 网页后台 · 密码鉴权中间件
 * ===========================================================================
 * 【这个文件是什么】
 *   给「网页版测试后台」用的独立鉴权。
 *   —— 它【不复用】src/middleware/auth.js 的 requireAuth，
 *      因为后台不需要「用户登录态」，只需要「操作者是我本人」。
 *
 * 【为什么和 devtool 分开一套，而不是共用】
 *   ① 密码独立 —— devtool 的密码和后台的密码不是同一个。
 *      就算 devtool 那套被误配成弱密码，后台不受影响。
 *   ② 端口独立 —— devtool 在 3010，后台在 3011，互不干扰。
 *   ③ 生命周期独立 —— devtool 是「上线前要删」的工具；
 *      后台是长期运营的工具。删 devtool 不影响后台。
 *   ④ 绑定地址不同 —— devtool 绑 127.0.0.1（局域网都访问不到）；
 *      后台要联网访问，绑 0.0.0.0 + 走 Nginx HTTPS。
 *
 * 【机制说明】（与 devtool/auth.js 同一套设计）
 *   · 密码来自环境变量 ADMIN_PASSWORD（配在 .env 里，不进版本库）
 *   · ⚠️ 没配 → 整个后台不可用（不是「默认密码」，是「进不去」）
 *   · 登录成功签一个 32 位随机 token，存【进程内存】的 Map
 *     —— 服务重启 → Map 清空 → 要重新输密码
 *     —— 2 小时过期
 *     —— 登录失败 5 次锁 10 分钟
 *   · 密码比对用 timingSafeEqual（恒定时间，防时序侧信道）
 *
 * 【⚠️ 不入库】
 *   后台会话跟业务 session 表毫无关系 —— 删后台 = 删干净。
 * 【⚠️ 目录名】
 *   本目录叫 webadmin 而不是 admin ——
 *   因为 src/routes/admin.js 已经存在（小程序内的管理页）。
 *   两个都叫 admin 会让人搞混。
 * ===========================================================================
 */
const crypto = require('crypto');
const logger = require('../src/logger');
const { BizError, ERR } = require('../src/utils');

/* ---------------------------------------------------------------------------
 * 一、配置
 * ------------------------------------------------------------------------ */

/** 后台会话有效期（毫秒）—— 2 小时 */
const SESSION_TTL = 2 * 60 * 60 * 1000;

/** 登录失败几次锁定 */
const MAX_FAIL = 5;

/** 锁定时长（毫秒）—— 10 分钟 */
const LOCK_TTL = 10 * 60 * 1000;

/* ---------------------------------------------------------------------------
 * 二、状态
 * ------------------------------------------------------------------------ */

/** 已签发的后台 token → { expiresAt } */
const sessions = new Map();

/** 登录失败记录 → { count, lockedUntil } */
const failRecords = new Map();

/**
 * 后台是否开启
 *
 * ⚠️ 为什么默认【关闭】
 *   env 里没配 ADMIN_ENABLED=true 时，后台整个不可用。
 *   —— 这样「代码合进 main 但忘了配环境变量」也不会意外开出一个公网入口。
 */
function adminEnabled() {
  const v = process.env.ADMIN_ENABLED;
  if (v === undefined || v === '') return false;
  return v === 'true' || v === '1' || v === 'yes';
}

/**
 * 读取配置好的密码
 *
 * ⚠️ 没配 → 返回空串 → 后台不可用（不是「空密码能登录」）
 */
function configuredPassword() {
  return String(process.env.ADMIN_PASSWORD || '');
}

/**
 * 定时清掉过期会话
 *
 * ⚠️ 这不是「定时任务 / 自动轮询」
 *   它只在【有人访问后台时】顺手清理过期数据，
 *   不产生任何业务动作、不写数据库、不调接口。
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
 *
 * ⚠️ 长度不同也要走一遍 —— 否则长度本身就是信息。
 *   这里用 sha256 抹平长度差异。
 */
function safeEqual(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/* ---------------------------------------------------------------------------
 * 四、登录 / 登出
 * ------------------------------------------------------------------------ */

/**
 * 校验密码并签发后台 token
 *
 * @param {string} password 用户输入的密码
 * @returns {{ok: boolean, token?: string, msg?: string}}
 */
function login(password) {
  sweepSessions();

  /* ① 后台没开 */
  if (!adminEnabled()) {
    return { ok: false, msg: '后台未开启（ADMIN_ENABLED 不为 true）' };
  }

  /* ② 没配密码 */
  const expected = configuredPassword();
  if (!expected) {
    return { ok: false, msg: '服务端没配置 ADMIN_PASSWORD，后台不可用' };
  }

  /* ③ 正在锁定期 */
  const rec = failRecords.get('__admin__');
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
      logger.warn('网页后台：登录被锁定');
    }
    failRecords.set('__admin__', next);
    return { ok: false, msg: '密码错误' };
  }

  /* ⑤ 登录成功 */
  failRecords.delete('__admin__');
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expiresAt: new Date(Date.now() + SESSION_TTL) });

  logger.info('网页后台：登录成功');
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
 * 后台鉴权中间件
 *
 * 【行为】
 *   ① 后台没开 → 404（看起来像这个接口不存在）
 *   ② 没带 token → 401
 *   ③ token 过期 / 无效 → 401
 *   ④ 通过 → req.adminToken = token
 */
function requireAdmin(req, res, next) {
  try {
    if (!adminEnabled()) {
      next(new BizError(ERR.NOT_FOUND, '后台未开启'));
      return;
    }

    const token = String(req.headers['x-admin-token'] || '').trim();
    if (!token) {
      next(new BizError(ERR.UNAUTHORIZED, '请先输入后台密码'));
      return;
    }

    const s = sessions.get(token);
    if (!s || s.expiresAt.getTime() <= Date.now()) {
      sessions.delete(token);
      next(new BizError(ERR.UNAUTHORIZED, '后台登录已过期，请重新输入密码'));
      return;
    }

    req.adminToken = token;
    next();
  } catch (e) {
    next(e);
  }
}

module.exports = {
  login,
  logout,
  requireAdmin,
  adminEnabled,
  configuredPassword,
  sweepSessions,
  sessions,
  SESSION_TTL,
};
