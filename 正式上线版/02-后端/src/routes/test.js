/**
 * 亏了 · 正式上线版 · 测试账号接口
 * ===========================================================================
 * 【接口说明】
 *   GET  /api/test/accounts   列出 10 个测试账号（编号 / 昵称 / 信用分）
 *   POST /api/test/login      用「测试账号编号」登录，返回真实 token
 *
 * 【这两个接口返回的东西，和微信登录【完全同构】】
 *   都是 { token, expiresAt, user: {...} } ——
 *   前端拿到后走的写 store / 进首页的逻辑，跟微信登录一模一样。
 *   所以测试账号在业务上【就是普通用户】，没有任何特殊待遇。
 *
 * 【安全】
 *   两个接口都在 TEST_MODE=false 时直接返回"测试通道未开启"。
 *   上线前把 .env 的 TEST_MODE 改成 false（或删掉这个文件 + 那一行挂载），
 *   测试能力即刻消失。
 *
 * 【隔离性】
 *   独立文件、独立挂载点（/api/test），不与任何业务路由共用代码路径。
 * ===========================================================================
 */
const express = require('express');
const config = require('../config');
const logger = require('../logger');
const { ok, BizError, ERR } = require('../utils');
const R = require('../domain/rules');
const { issueToken } = require('../middleware/auth');
const testUserService = require('../services/testUserService');
const profileService = require('../services/profileService');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 一、统一的开关检查
 * ------------------------------------------------------------------------ */

/**
 * 测试通道没开 → 直接报错
 *   错误信息要写得明确，别让人以为是账号有问题。
 */
function assertTestEnabled() {
  if (!config.test.enabled) {
    throw new BizError(
      ERR.FORBIDDEN,
      '测试通道未开启（请在后端 .env 里设 TEST_MODE=true）'
    );
  }
}

/* ---------------------------------------------------------------------------
 * 二、列出测试账号
 * ------------------------------------------------------------------------ */

/**
 * GET /api/test/accounts
 *   返回 10 个测试账号，用于登录页的下拉面板。
 */
router.get('/accounts', async (req, res, next) => {
  try {
    assertTestEnabled();

    const users = await testUserService.listTestUsers();
    const accounts = users.map(function (u) {
      const a = testUserService.toAccount(u);
      /* 带上信用等级 —— 下拉面板里显示「普通」这种字样更直观 */
      a.creditTier = R.creditTierOf(a.creditScore);
      /* 新人保护状态 —— 面板里标一下，方便测的时候知道自己该期待什么 */
      a.isNewUser = a.flagsCreated === 0;
      return a;
    });

    res.json(ok(accounts));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 三、测试登录
 * ------------------------------------------------------------------------ */

/**
 * POST /api/test/login
 * body 或 query: { 测试账号编号: "usr_test_01" | "01" }
 *
 * 【返回格式刻意和 POST /api/auth/login 一模一样】
 *   前端因此可以用同一段代码处理两种登录结果。
 */
router.post('/login', async (req, res, next) => {
  try {
    assertTestEnabled();

    /* 参数：query 优先，其次 body（中文键两种都支持） */
    const raw =
      (req.query || {})['测试账号编号'] ||
      (req.body || {})['测试账号编号'] ||
      '';

    const userId = testUserService.normalizeTestId(raw);
    if (!userId) {
      throw new BizError(
        ERR.PARAM,
        `缺少或非法的【测试账号编号】：${raw || '(空)'}（应该像 usr_test_01 或 01）`
      );
    }

    const user = await testUserService.findUserById(userId);
    if (!user) {
      throw new BizError(
        ERR.NOT_FOUND,
        `【测试账号编号】${raw} 对应的用户不存在，请先跑 scripts/seed-test-users.js`
      );
    }

    if (!testUserService.isTestUser(user)) {
      throw new BizError(
        ERR.FORBIDDEN,
        `【测试账号编号】${raw} 不是测试账号，测试通道只接受 usr_test_* 系列的号`
      );
    }

    /* ID号（user_code）：和微信登录走同一个生成逻辑，保证一致 */
    await profileService.ensureUserCode(user.id);

    /* 签发【真实的】session token —— 下游所有鉴权逻辑都不用改 */
    const { token, expiresAt } = await issueToken(user.id);

    logger.info('测试账号：登录成功', { userId, nickname: user.nickname });

    const creditScore = testUserService.creditOf(user);
    res.json(ok({
      token,
      expiresAt,
      isNew: false,
      isTest: true,
      user: {
        id: user.id,
        nickname: user.nickname,
        avatarUrl: user.avatar_url,
        creditScore: creditScore,
        creditTier: R.creditTierOf(creditScore),
        flagsCreated: testUserService.flagsCreatedOf(user),
      },
    }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
