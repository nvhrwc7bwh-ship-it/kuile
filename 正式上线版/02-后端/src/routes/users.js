/**
 * 亏了 · 正式上线版 · 用户主页接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   GET /api/users/:id          用户主页
 *   GET /api/users/:id/flags    该用户的公开 Flag
 *
 * 【挂载】app.use('/api/users', require('./routes/users'))
 *
 * 【Phase 2 备注】
 *   「Ta 的主页」和「我的」页用【同一张资料卡】（demo: .me-card）——
 *   所以两边的数据形状必须一模一样，否则两个页面会长得不一样。
 *   数据由 services/profileService.js 组装，本文件只负责查。
 */
const express = require('express');
const db = require('../db');
const { optionalAuth } = require('../middleware/auth');
const { ok, BizError, ERR, normalizeWeight } = require('../utils');
const R = require('../domain/rules');
const profileService = require('../services/profileService');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 搜索用户
 * ---------------------------------------------------------------------------
 * 【为什么要有这个接口】
 *   「保存立据图」（pages/created）生成的无码版海报上会印着用户的 ID 号 ——
 *   用户把这张图发到小红书之后，陌生人看到 ID 就能搜到这个人。
 *   —— 所以平台内必须有一个「按 ID / 昵称找人」的能力，否则海报上的 ID 是死的。
 *
 * 【匹配规则（先精确后模糊）】
 *   ① 先按 ID 号（user_code）精确匹配 —— 命中就【只返回这一个】。
 *      ID 是 6 位唯一码，精确命中就是唯一答案，不该再模糊匹配把别人也带出来。
 *   ② 没命中再按昵称模糊匹配（LIKE %q%），最多 20 条。
 *
 * ⚠️【路由顺序】
 *   这条必须排在 router.get('/:id') 【之前】——
 *   否则「/:id」会先把 'search' 当成 id 吃掉，匹配不到再往下走
 *   （Express 按注册顺序匹配）。
 * ------------------------------------------------------------------------- */
router.get('/search', optionalAuth, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.json(ok({ list: [], exact: false }));
      return;
    }

    /* ---- ① ID 号精确匹配 ---- */
    const exact = await db.query(
      `SELECT id, nickname, avatar_url, user_code, bio
         FROM user
        WHERE user_code = ?
        LIMIT 1`,
      [q.toUpperCase()]
    );

    if (exact.length > 0) {
      const u = exact[0];
      res.json(ok({
        list: [{
          id: u.id,
          name: u.nickname,
          avatar: u.avatar_url,
          userCode: u.user_code || '',
          bio: u.bio || '',
        }],
        /* exact=true —— 前端可以据此显示「精确找到 1 位」 */
        exact: true,
      }));
      return;
    }

    /* ---- ② 昵称模糊匹配 ---- */
    const like = '%' + q + '%';
    const rows = await db.query(
      `SELECT id, nickname, avatar_url, user_code, bio
         FROM user
        WHERE nickname LIKE ?
        ORDER BY user_code ASC
        LIMIT 20`,
      [like]
    );

    res.json(ok({
      list: rows.map(u => ({
        id: u.id,
        name: u.nickname,
        avatar: u.avatar_url,
        userCode: u.user_code || '',
        bio: u.bio || '',
      })),
      exact: false,
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 用户主页
 * ------------------------------------------------------------------------- */

router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const u = await db.queryOne('SELECT * FROM user WHERE id = ?', [req.params.id]);
    if (!u) throw new BizError(ERR.NOT_FOUND, '这个用户不存在');

    const stat = await db.queryOne('SELECT * FROM user_stat WHERE user_id = ?', [req.params.id]);
    const flagCount = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag WHERE user_id = ? AND status IN ('running','success','failed')`,
      [req.params.id]
    );
    const successCount = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag WHERE user_id = ? AND status = 'success'`,
      [req.params.id]
    );

    const isFollowing = req.userId
      ? !!(await db.queryOne(
          'SELECT id FROM follow WHERE from_user = ? AND to_user = ?',
          [req.userId, req.params.id]
        ))
      : false;

    /* 资料卡 —— 与「我的」页完全同款（demo: PAGES.profile 复用 .me-card） */
    const card = await profileService.buildProfileCard(u, {
      isMe: req.userId === u.id,
      isFollowing,
    });

    res.json(ok(Object.assign({}, card, {
      creditScore: u.credit_score,
      creditTier: R.creditTierOf(u.credit_score),
      creditPanel: profileService.creditPanel(u.credit_score),
      flagCount: Number(flagCount.c) || 0,
      successCount: Number(successCount.c) || 0,
      witnessRate: stat ? Number(stat.witness_rate) : null,
      interactionCount: stat ? stat.interaction_count : 0,
    })));
  } catch (e) {
    next(e);
  }
});

router.get('/:id/flags', optionalAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT f.*, u.nickname, u.avatar_url
         FROM flag f JOIN user u ON u.id = f.user_id
        WHERE f.user_id = ? AND f.status IN ('running','success','failed')
        ORDER BY f.created_at DESC LIMIT 50`,
      [req.params.id]
    );
    /* 2026-12-07：最后一天已打卡通过 → 待结算 */
    const okSet = await require('../services/flagPhase').lastDayOkSet(rows);
    res.json(ok({
      list: rows.map(f => ({
        id: f.id,
        title: f.title,
        waitingSettle: f.status === 'running' && okSet.has(f.id),
        /* 发起人 —— 前端要用它渲染每行的小头像（demo: ava(f.user.name, 'sm')） */
        user: { id: f.user_id, name: f.nickname, avatar: f.avatar_url },
        startWeight: Number(f.start_weight),
        curWeight: normalizeWeight(f.cur_weight),
        targetWeight: Number(f.target_weight),
        days: f.period_days,
        status: f.status,
        tier: f.tier,
        tierName: R.tierNameOf(f.tier),
        checkedDays: f.checked_days,
        totalDays: f.period_days,
        endDate: f.end_date,
        createdAt: f.created_at,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
