/**
 * 亏了 · 正式上线版 · 认证相关接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   POST /api/auth/login      小程序登录（wx.login 的 code 换 token）
 *   POST /api/auth/logout     退出登录
 *   GET  /api/auth/profile    获取当前用户资料 + 信用分
 *   PUT  /api/auth/profile    修改资料（昵称 / 头像 / 简介）
 */
const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { requireAuth, code2Openid, issueToken } = require('../middleware/auth');
const { ok, BizError, ERR, newId } = require('../utils');
const R = require('../domain/rules');
const profileService = require('../services/profileService');

/* ---------------------------------------------------------------------------
 * 新用户默认头像 / 默认昵称
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-07：新用户没传头像昵称时，统一用「柴犬头像」+「亏了XXXXX」（XXXXX 为随机 5 位数字）。
 *   头像图存在 COS：avatar/default/dog-v1.jpg（换图就另起一个 v2 文件名，别覆盖旧的，
 *   否则已经注册的用户头像会变）。
 *   ⚠️ 这里写死完整地址（不走 cos.buildUrl），因为地址不随环境变化，写死最稳。
 *   ⚠️ 小程序端 utils/wechatUser.js 里的 DEFAULT_AVATAR_URL 要和这里一致。 */
const DEFAULT_AVATAR_URL =
  'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/avatar/default/dog-v1.jpg';
const DEFAULT_NICK_PREFIX = '亏了';

/** 亏了 + 随机 5 位数字（正好 7 个字，等于昵称上限） */
function randomDefaultNickname() {
  return DEFAULT_NICK_PREFIX + String(crypto.randomInt(0, 100000)).padStart(5, '0');
}

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 昵称字数上限
 * ---------------------------------------------------------------------------
 * 【产品口径】用户名最长 7 个字。
 *   前端 <input maxlength="7"> 让用户「第 8 个字输不进去」，
 *   这里是后端兜底 —— 前端能被绕过（老版本包、直接调接口、
 *   「使用微信昵称」气泡一次性填入长昵称），所以服务端必须再卡一道。
 *
 * ⚠️ 改这个数字时，【前端也要一起改】：
 *    03-小程序前端/utils/wechatUser.js 的 NICKNAME_MAX
 *    03-小程序前端/pages/editProfile/index.wxml 的 maxlength
 *    03-小程序前端/components/k-wechatProfile/index.wxml 的 maxlength
 * ------------------------------------------------------------------------- */
const NICKNAME_MAX = 7;

/** 把昵称规整成「最多 NICKNAME_MAX 个字」 */
function normalizeNickname(raw, fallback) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (s) return s.slice(0, NICKNAME_MAX);
  return fallback === undefined ? '' : String(fallback).slice(0, NICKNAME_MAX);
}

/* ---------------------------------------------------------------------------
 * 登录
 * ------------------------------------------------------------------------ */

/**
 * POST /api/auth/login
 * body: { code: "wx.login 的 code", nickname?: "昵称", avatarUrl?: "头像" }
 */
router.post('/login', async (req, res, next) => {
  try {
    const { code, nickname, avatarUrl } = req.body || {};
    if (!code) throw new BizError(ERR.PARAM, '缺少登录凭证');

    const { openid, unionid } = await code2Openid(code);

    let user = await db.queryOne('SELECT * FROM user WHERE openid = ?', [openid]);
    let isNew = false;

    if (!user) {
      /* 新用户：初始信用分 60 */
      isNew = true;
      const userId = newId('usr');
      await db.execute(
        `INSERT INTO user (id, openid, unionid, nickname, avatar_url, credit_score)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          userId, openid, unionid || null,
          normalizeNickname(nickname, randomDefaultNickname()),
          (avatarUrl || DEFAULT_AVATAR_URL).slice(0, 512),
          R.CREDIT.initial,
        ]
      );
      await db.execute('INSERT INTO user_stat (user_id) VALUES (?)', [userId]);
      user = await db.queryOne('SELECT * FROM user WHERE id = ?', [userId]);
    } else {
      /* 老用户：只在传了昵称/头像时更新 */
      if (nickname || avatarUrl) {
        await db.execute(
          `UPDATE user SET nickname = ?, avatar_url = ? WHERE id = ?`,
          [
            normalizeNickname(nickname, user.nickname),
            (avatarUrl || user.avatar_url).slice(0, 512),
            user.id,
          ]
        );
      }
    }

    /* ⚠️ ID号（user_code）：注册即固定，但老用户（001 建出来的）这一列是空串 ——
     *    这里补一次生成，生成逻辑在 profileService.ensureUserCode（会检查唯一性）。 */
    await profileService.ensureUserCode(user.id);

    const { token, expiresAt } = await issueToken(user.id);

    res.json(ok({
      token,
      expiresAt,
      isNew,
      user: {
        id: user.id,
        nickname: user.nickname,
        avatarUrl: user.avatar_url,
        creditScore: user.credit_score,
        creditTier: R.creditTierOf(user.credit_score),
        flagsCreated: user.flags_created,
      },
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 退出
 * ------------------------------------------------------------------------ */

router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    await db.execute('DELETE FROM session WHERE token = ?', [token]);
    res.json(ok(null, '已退出'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 资料
 * ------------------------------------------------------------------------ */

router.get('/profile', requireAuth, async (req, res, next) => {
  try {
    const u = await db.queryOne('SELECT * FROM user WHERE id = ?', [req.userId]);
    const stat = await db.queryOne('SELECT * FROM user_stat WHERE user_id = ?', [req.userId]);
    /* 资料卡（demo: .me-card）—— 与「Ta 的主页」共用同一套字段 */
    const card = await profileService.buildProfileCard(u, { isMe: true });
    const mpAdmin = require('../services/mpAdmin');
    const token = mpAdmin.tokenFromReq(req);
    const sw = await mpAdmin.getSwitchMeta(token);
    const canSwitch = await mpAdmin.canSwitchTest(req.userId, token);
    res.json(ok(Object.assign({}, card, {
      nickname: u.nickname,
      avatarUrl: u.avatar_url,
      creditScore: u.credit_score,
      creditTier: R.creditTierOf(u.credit_score),
      creditPanel: profileService.creditPanel(u.credit_score),
      depositMax: R.CREDIT_TIER_RULES[R.creditTierOf(u.credit_score)].depositMax,
      failRate: R.CREDIT_TIER_RULES[R.creditTierOf(u.credit_score)].failRate,
      flagsCreated: u.flags_created,
      interactionCount: stat ? stat.interaction_count : 0,
      witnessRate: stat ? Number(stat.witness_rate) : 1,
      /* 加入时间（编辑资料页要显示，只读不可改） */
      joinedAt: u.created_at ? String(u.created_at).slice(0, 10) : '',
      /* 小程序管理员 · 切测试号 */
      canSwitchTest: canSwitch,
      isTestUser: u.user_type === 'test',
      switchedAccountNo: (sw && sw.account_no) || '',
      isSwitchedTest: !!(sw && sw.admin_user_id),
    })));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/auth/test-accounts —— 可切换的测试号列表（仅小程序管理员）
 */
router.get('/test-accounts', requireAuth, async (req, res, next) => {
  try {
    const mpAdmin = require('../services/mpAdmin');
    const token = mpAdmin.tokenFromReq(req);
    if (!(await mpAdmin.canSwitchTest(req.userId, token))) {
      throw new BizError(ERR.FORBIDDEN, '你不是小程序管理员');
    }
    res.json(ok({ list: await mpAdmin.listSwitchableAccounts() }));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/auth/switch-test —— 切到测试号
 * body: { accountNo }
 */
router.post('/switch-test', requireAuth, async (req, res, next) => {
  try {
    const mpAdmin = require('../services/mpAdmin');
    const data = await mpAdmin.switchToTest(req, (req.body || {}).accountNo);
    res.json(ok(data, '已切换到测试号 ' + data.accountNo));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/auth/switch-back —— 从测试号切回管理员微信
 */
router.post('/switch-back', requireAuth, async (req, res, next) => {
  try {
    const mpAdmin = require('../services/mpAdmin');
    const data = await mpAdmin.switchBack(req);
    res.json(ok(data, '已切回我的微信'));
  } catch (e) {
    next(e);
  }
});

router.put('/profile', requireAuth, async (req, res, next) => {
  try {
    const { nickname, avatarUrl, bio, gender, age, province } = req.body || {};
    const u = await db.queryOne('SELECT * FROM user WHERE id = ?', [req.userId]);
    /* ⚠️ user_code（ID号）不在这里改 —— 它是注册即固定的编号。
     *    demo 的编辑资料页也明确写了「ID号 / 加入时间 不给改」。 */
    await db.execute(
      `UPDATE user
          SET nickname = ?, avatar_url = ?, bio = ?,
              gender = ?, age = ?, province = ?
        WHERE id = ?`,
      [
        normalizeNickname(nickname, u.nickname),
        (avatarUrl !== undefined ? String(avatarUrl) : u.avatar_url).slice(0, 512),
        (bio !== undefined ? String(bio) : u.bio).slice(0, 200),
        (gender !== undefined ? String(gender) : u.gender).slice(0, 8),
        /* 年龄是数字；传 null / '' 表示「不显示年龄」→ 存 NULL */
        age === undefined || age === null || age === ''
          ? (u.age === null ? null : Number(u.age))
          : Math.max(0, Math.min(120, Number(age))),
        (province !== undefined ? String(province) : u.province).slice(0, 32),
        req.userId,
      ]
    );
    res.json(ok(null, '已保存'));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
