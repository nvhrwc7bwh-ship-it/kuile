/**
 * 亏了 · 管理后台（内部工具）
 * ===========================================================================
 * 【这个文件是什么】
 *   给产品自己用的运维入口。跟业务完全隔离：
 *     · 独立路由文件，挂在 /api/admin
 *     · 独立前端页面 pages/admin/index
 *     · 不被任何业务路由调用，业务路由也不调用它
 *
 * 【删掉它对业务的影响：零】
 *   删除清单（上线前执行即可）：
 *     ① src/routes/admin.js            —— 整个文件
 *     ② src/server.js 里那一行挂载（见「上线前清理」标记）
 *     ③ 03-小程序前端/pages/admin/     —— 整个目录
 *     ④ 03-小程序前端/app.json 里那一行 "pages/admin/index"
 *     ⑤ 03-小程序前端/pages/me/index.wxml 里那一个按钮
 *     ⑥ 03-小程序前端/pages/me/index.js 里 goAdmin 方法
 *     ⑦ 03-小程序前端/pages/me/index.wxss 里 .navbar-action-multi
 *
 *   ⚠️ 【关键设计原则 —— 为什么不复用 flagService 的函数】
 *     本文件【刻意不调用】flagService 里的任何东西，
 *     也不修改 flagService.js 一行代码。
 *     「筹备期 → 进行中」的逻辑在这里【自己写了一份】。
 *
 *     为什么要重复写？
 *       如果 admin 复用 flagService.endPrepFlag()，
 *       那就等于必须修改 flagService.js（加导出）——
 *       一旦 admin 被删，这个改动就变成了业务代码里的"死代码/残留"，
 *       违背"删掉一点影响都不允许有"的要求。
 *
 *       现在这样写：admin 是一个【纯附加物】，
 *       删掉之后 flagService.js 的字节内容跟改动前【完全一致】，
 *       syncLifecycles() 的行为也完全一致。
 *
 *     代价：这段逻辑有两份（admin 一份、定时任务一份）。
 *       ⚠️ 以后如果改了「筹备期转正」的规则，要【两处都改】。
 *          这是刻意的取舍 —— 用"改两处"换"删掉零残留"。
 *
 * 【权限】
 *   内测期：所有登录用户都能进（ADMIN_USER_IDS 留空 = 不限制）。
 *   上线前：在 .env 里填 ADMIN_USER_IDS=usr_xxx,usr_yyy，
 *          就自动变成白名单模式，非白名单用户会被挡在门外。
 * ===========================================================================
 */
const express = require('express');
const db = require('../db');
const logger = require('../logger');
const { requireAuth } = require('../middleware/auth');
const { ok, BizError, ERR, newId, todayStr, addDays } = require('../utils');
const R = require('../domain/rules');
const { closeRecruitOfFlag } = require('../services/recruitService');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 一、权限开关
 * ---------------------------------------------------------------------------
 * 【为什么放在这个文件里，而不是 config.js】
 *   为了让「删掉 admin = 业务代码零残留」——
 *   config.js 里如果加了 admin 配置块，删 admin 时还得顺手删配置块。
 *   现在配置只在这个文件里读，删掉整个文件就彻底干净。
 *
 *   ⚠️ 这里直接读 process.env —— .env 的解析由 config.js 的 loadEnv()
 *      在服务启动时完成（server.js 第一行就 require 了 config），
 *      所以到这里时 process.env 里已经有 .env 的内容了。
 * ------------------------------------------------------------------------ */

/** 是否开启管理后台（默认开 —— 内测期用） */
function adminEnabled() {
  const v = process.env.ADMIN_ENABLED;
  if (v === undefined || v === '') return true;
  return v === 'true' || v === '1' || v === 'yes';
}

/** 白名单（空 = 不限制，任何登录用户都能进） */
function adminUserIds() {
  return String(process.env.ADMIN_USER_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * 管理后台权限中间件
 *   ① 开关关 → 404（看起来像这个接口不存在）
 *   ② 白名单非空且当前用户不在里面 → 403
 */
function requireAdmin(req, res, next) {
  if (!adminEnabled()) {
    next(new BizError(ERR.NOT_FOUND, '管理后台未开启'));
    return;
  }
  const allow = adminUserIds();
  if (allow.length && !allow.includes(req.userId)) {
    next(new BizError(ERR.FORBIDDEN, '你不是管理员'));
    return;
  }
  next();
}

/* ---------------------------------------------------------------------------
 * 二、状态文案（前端直接用，不用自己翻译）
 * ------------------------------------------------------------------------ */
const STATUS_TEXT = {
  prep: '筹备中',
  running: '进行中',
  settling: '结算中',
  success: '挣了',
  failed: '亏了',
  cancelled: '已取消',
};

/* ---------------------------------------------------------------------------
 * 三、筹备期 → 进行中
 * ---------------------------------------------------------------------------
 * 【为什么要自己写一份，不调 flagService】
 *   见文件头「关键设计原则」。
 *
 * 【做了什么 —— 三件事，缺一不可】
 *   ① 改日期：生效日挪到今天，结束日按周期重算
 *      —— 建局时 start_date / end_date 是按 prep_end_at 算好存死的，
 *         不重算的话今天是"第 0 天"，打卡会被拒。
 *      —— 用 R.calcDates() 重算（它内部走 UTC，跟建局时同一个函数），
 *         不会因为服务器时区差一天。
 *   ② 挪第 1 天的打卡记录日期
 *      —— 那条记录是建局时就写死的，日期也要跟着挪。
 *   ③ 走一遍「转正」：冻结见证席名单 → 拍定档位 → 发通知
 *      —— 这一步跟定时任务（syncLifecycles）做的事【完全一致】，
 *         所以跳过之后这局的状态跟"等满 24 小时自然到期"没有任何区别。
 * ------------------------------------------------------------------------ */

/**
 * 让一个筹备中的 Flag 立刻结束筹备期
 * @param {object} f flag 表的一行
 * @returns {Promise<object>} { tier, attended, startDate, endDate }
 */
async function skipPrep(f) {
  const now = new Date();

  /* ---- ① 日期重算 ---- */
  const { startDate, endDate } = R.calcDates(f.period_days, now);

  await db.execute(
    `UPDATE flag
        SET prep_end_at = ?, start_date = ?, end_date = ?
      WHERE id = ?`,
    [now, startDate, endDate, f.id]
  );

  /* ---- ② 第 1 天的打卡记录日期跟着挪 ---- */
  await db.execute(
    'UPDATE checkin SET check_date = ? WHERE flag_id = ? AND day_index = 1',
    [startDate, f.id]
  );

  /* ---- ③ 转正（冻结名单 + 拍档位 + 发通知）---- */
  let tier = 'T0';
  let attended = 0;

  await db.transaction(async (tx) => {
    /* 冻结名单：仍在「已邀请」未响应的，视为未接受 */
    await tx.execute(
      `UPDATE flag_witness SET status = 'removed'
        WHERE flag_id = ? AND status = 'invited'`,
      [f.id]
    );

    const accepted = await tx.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [f.id]
    );
    attended = Number(accepted.c) || 0;
    tier = R.tierByAttendance(attended);

    await tx.execute(
      `UPDATE flag SET status = 'running', tier = ?, tier_history = ? WHERE id = ?`,
      [tier, JSON.stringify([{ node: 0, attended, tier }]), f.id]
    );

    await tx.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'flag_running', '筹备期结束，你的 Flag 开始了', '见证席名单已冻结，现在开始每天打卡', ?)`,
      [newId('ntf'), f.user_id, f.id]
    );
    /* 2026-12-07：筹备期一结束，招募立刻关闭 */
    await closeRecruitOfFlag(tx, f.id, f.title);
  });

  logger.info('管理后台：跳过筹备期', { flagId: f.id, tier, attended });

  return { tier, attended, startDate, endDate };
}

/* ===========================================================================
 * 四、接口
 * ========================================================================= */

/* ---------------------------------------------------------------------------
 * GET /api/admin/flags
 *   查看全部 Flag 的状态（运维排查用）
 * ------------------------------------------------------------------------ */
router.get('/flags', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT f.*, u.nickname
         FROM flag f JOIN user u ON u.id = f.user_id
        ORDER BY f.created_at DESC
        LIMIT 200`
    );

    res.json(ok({
      total: rows.length,
      list: rows.map(f => ({
        id: f.id,
        title: f.title,
        userName: f.nickname,
        status: f.status,
        statusText: STATUS_TEXT[f.status] || f.status,
        days: f.period_days,
        checkedDays: f.checked_days,
        totalDays: f.period_days,
        tier: f.tier,
        breaks: f.breaks,
        breakLimit: f.break_limit,
        deposit: Number(f.deposit_paid || f.deposit_amount),
        startDate: f.start_date,
        endDate: f.end_date,
        /* 筹备期截止时刻（毫秒时间戳）—— 前端要显示倒计时 */
        prepEndAt: f.prep_end_at ? new Date(f.prep_end_at).getTime() : 0,
        createdAt: f.created_at,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * GET /api/admin/prep-flags
 *   只列出筹备中的 Flag（后台首屏用）
 * ------------------------------------------------------------------------ */
router.get('/prep-flags', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT f.*, u.nickname
         FROM flag f JOIN user u ON u.id = f.user_id
        WHERE f.status = 'prep'
        ORDER BY f.created_at ASC`
    );

    res.json(ok({
      total: rows.length,
      list: rows.map(f => ({
        id: f.id,
        title: f.title,
        userName: f.nickname,
        days: f.period_days,
        tier: f.tier,
        deposit: Number(f.deposit_paid || f.deposit_amount),
        startDate: f.start_date,
        endDate: f.end_date,
        prepEndAt: f.prep_end_at ? new Date(f.prep_end_at).getTime() : 0,
        /* 筹备期还剩多少秒 —— 前端直接显示 */
        prepRemainSec: f.prep_end_at
          ? Math.max(0, Math.floor((new Date(f.prep_end_at).getTime() - Date.now()) / 1000))
          : 0,
        createdAt: f.created_at,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * POST /api/admin/flags/:id/skip-prep
 *   让指定 Flag 立刻结束筹备期，进入打卡阶段
 * ------------------------------------------------------------------------ */
router.post('/flags/:id/skip-prep', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [req.params.id]);
    if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');
    if (f.status !== 'prep') {
      throw new BizError(ERR.CONFLICT, '这个 Flag 不在筹备期（可能已经开始了）');
    }

    const r = await skipPrep(f);

    res.json(ok({
      id: f.id,
      status: 'running',
      tier: r.tier,
      attended: r.attended,
      startDate: r.startDate,
      endDate: r.endDate,
    }, '筹备期已结束，现在可以打卡了'));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
