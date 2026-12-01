/**
 * 亏了 · 正式上线版 · 测试账号中间件
 * ===========================================================================
 * 【这个文件做什么】
 *   读取请求里的「测试账号编号」参数，
 *   查出对应用户后，签发一个【真实的 session token】，
 *   并把它写回 Authorization 头 —— 于是下游所有既有中间件
 *   （requireAuth / optionalAuth）和全部业务逻辑，
 *   都以为这是一个普通的、已登录的真实用户。
 *
 * 【为什么这样做】
 *   需求：「这 10 个用户和真实用户规则完全一模一样，没有特殊免支付、
 *   没有特殊拦截，该付费就正常付费」。
 *
 *   唯一的办法就是【不给它们任何特权】——
 *   不改押金逻辑、不改信用分计算、不改结算状态机，
 *   只是让它们能正常拿到登录态。
 *   一旦拿到正常的登录态，走的就是 100% 的原有代码路径。
 *
 * 【对既有代码的影响：零】
 *   · 开关关闭（TEST_MODE=false，��认值）→ 直接 next()，什么都不做
 *   · 请求没带「测试账号编号」参数 → 直接 next()，什么都不做
 *   · 既有路由、中间件、数据库结构、计算逻辑 —— 一行都没改
 *
 * 【参数从哪读】
 *   Express 的 query 解析会自动 URL 解码，
 *   所以前端用 encodeURIComponent('测试账号编号') 拼出来的
 *   ?%E6%B5%8B%E8%AF%95%E8%B4%A6%E5%8F%B7%E7%BC%96%E5%8F%B7=xxx
 *   在这里能直接用 req.query['测试账号编号'] 取到。
 *
 *   同时也读 body —— 兼容前端把参数放 POST body 的情况。
 *
 * 【上线前清理】
 *   删除本文件 + src/routes/test.js + src/services/testUserService.js
 *   + scripts/seed-test-users.js + scripts/cleanup-test-users.js
 *   + server.js 的两行挂载 + config.js 的 test 配置块
 *   + 前端 pages/login 的面板段 + utils/api.js 的拦截段 + utils/store.js 的常量
 * ===========================================================================
 */
const config = require('../config');
const db = require('../db');
const logger = require('../logger');
const { issueToken } = require('./auth');
const { BizError, ERR } = require('../utils');
const testUserService = require('../services/testUserService');

/* ---------------------------------------------------------------------------
 * 一、参数名
 * ------------------------------------------------------------------------ */

/** 测试账号编号 —— 统一参数名（全项目只有这一个名字） */
const TEST_PARAM = '测试账号编号';

/* ---------------------------------------------------------------------------
 * 二、token 缓存
 * ------------------------------------------------------------------------ */

/**
 * 已签发的测试 token 缓存
 *
 * 【为什么需要缓存】
 *   每签一个 token 就要往 session 表插一行。
 *   如果每个请求都签一次，测一天就能插几千行垃圾 session。
 *   缓存起来，同一个测试账号复用同一个 token —— session 表里最多 10 行。
 *
 * 【缓存的失效判断】
 *   按 config.token.expireDays 计算的到期时间为准；
 *   到期后重新签发。服务重启缓存自然清空，也会重新签 —— 无副作用。
 */
const tokenCache = new Map();

/**
 * 拿到（或签发）某测试用户的 token
 *
 * ⚠️【为什么这里要查一次数据库 —— 这是一个踩过的坑】
 *   缓存里的 token 可能【已经不在 session 表里了】，但缓存不知道：
 *     · scripts/cleanup-test-users.js 会 DELETE session 行（清理测试数据）
 *     · 用户在小程序里点「退出账号」也会 DELETE session 行
 *     · session 行被外键级联删掉（user 被删）
 *   这时如果直接返回缓存里的旧 token，
 *   下游 requireAuth 查 session 表查不到 → 抛「登录已失效」→ HTTP 400，
 *   而且【永远不会自愈】（缓存里的 expiresAt 还没到，重启才清）。
 *   —— 表现就是「某个测试账号突然登录不了，其他号都正常」。
 *
 *   所以这里【必须】确认 session 行还在，不在就重新签发。
 *   代价：每次请求多一次极轻量的 SELECT（token 是主键，走索引）。
 *   收益：任何原因导致 session 行消失，都能在下一个请求自动恢复。
 *
 * @param {string} userId 用户主键
 * @returns {Promise<string>} token
 */
async function tokenFor(userId) {
  const hit = tokenCache.get(userId);
  if (hit && hit.expiresAt.getTime() > Date.now()) {
    /* ⚠️ 缓存命中 ≠ token 还有效 —— 必须确认 session 行还在 */
    const alive = await db.queryOne(
      'SELECT token FROM session WHERE token = ?',
      [hit.token]
    );
    if (alive) return hit.token;

    /* session 行没了（被清理 / 被登出 / 被级联删）→ 丢掉缓存，重新签 */
    tokenCache.delete(userId);
    logger.info('测试账号：缓存的登录态已失效，重新签发', { userId });
  }

  const { token, expiresAt } = await issueToken(userId);
  tokenCache.set(userId, { token, expiresAt });
  logger.info('测试账号：已签发测试登录态', { userId });
  return token;
}

/* ---------------------------------------------------------------------------
 * 三、读参数
 * ------------------------------------------------------------------------ */

/**
 * 从 req 里把「测试账号编号」取出来
 *   顺序：query → body → headers（三个都兼容，前端爱放哪放哪）
 * @param {object} req
 * @returns {string} 没有则空串
 */
function readTestParam(req) {
  const q = req.query || {};
  const b = req.body || {};
  const h = req.headers || {};

  const candidates = [
    q[TEST_PARAM],
    b[TEST_PARAM],
    h['x-test-account-id'],
  ];

  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    const s = String(c).trim();
    if (s) return s;
  }
  return '';
}

/* ---------------------------------------------------------------------------
 * 四、中间件
 * ------------------------------------------------------------------------ */

/**
 * 测试账号中间件
 *
 * 【行为】
 *   ① 开关关（TEST_MODE=false）→ next()，什么都不做
 *   ② 请求没带参数 → next()，什么都不做
 *   ③ 带了参数 → 查用户 → 签 token → 覆盖 Authorization 头 → next()
 *   ④ 参数非法 / 用户不存在 / 不是测试账号 → 抛错（【不降级】）
 *
 * 【为什么第④步不降级】
 *   如果参数写错了还悄悄放行，请求就会变成"游客态"——
 *   测试的人看到的是"广场能看，但我的页面空了"，
 *   根本分不清是"逻辑有问题"还是"参数没生效"。
 *   所以这里必须【明确报错】，让问题一眼可见。
 */
async function testAuth(req, res, next) {
  try {
    /* ① 开关关 → 完全不介入 */
    if (!config.test.enabled) {
      next();
      return;
    }

    /* ② 没带参数 → 完全不介入 */
    const raw = readTestParam(req);
    if (!raw) {
      next();
      return;
    }

    /* 测试路由自己会签 token，这里不要重复签 */
    if (req.originalUrl && req.originalUrl.indexOf('/api/test') === 0) {
      next();
      return;
    }

    /* ③ 归一化编号 */
    const userId = testUserService.normalizeTestId(raw);
    if (!userId) {
      next(new BizError(
        ERR.PARAM,
        `【测试账号编号】格式不对：${raw}（应该像 usr_test_01 或 01）`
      ));
      return;
    }

    /* 查用户 */
    const user = await testUserService.findUserById(userId);
    if (!user) {
      next(new BizError(
        ERR.NOT_FOUND,
        `【测试账号编号】${raw} 对应的用户不存在，请先跑 seed-test-users.js`
      ));
      return;
    }

    /* 必须是测试账号 —— 不允许用这个参数登录真实用户 */
    if (!testUserService.isTestUser(user)) {
      next(new BizError(
        ERR.FORBIDDEN,
        `【测试账号编号】${raw} 不是测试账号，测试通道只接受 usr_test_* 系列的号`
      ));
      return;
    }

    /* ④ 签 token 并覆盖 Authorization 头
     *    —— 下游 requireAuth 读到它，就认为这是个正常登录用户 */
    const token = await tokenFor(userId);
    req.headers.authorization = 'Bearer ' + token;
    req.testAccount = {
      id: userId,
      creditScore: testUserService.creditOf(user),
    };

    next();
  } catch (e) {
    next(e);
  }
}

module.exports = { testAuth, TEST_PARAM, tokenFor };
