/**
 * 亏了 · 正式上线版 · 通知 / 记录卡 接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   GET  /api/notifications               我的通知（全部 + 判定·邀请 两栏）
 *   GET  /api/notifications/unread-count  未读数
 *   POST /api/notifications/read          标记已读（全部或按 ids）
 *   POST /api/notifications/dismiss       左滑删除（逻辑删除，留痕）
 *   GET  /api/record-cards/:flagId        记录卡
 *
 * 【Phase 2 备注】
 *   通知的两栏（全部 / 判定·邀请）和「要我行动」的判定逻辑
 *   全在 services/notificationService.js 里 —— 路由只负责组装返回值。
 */
const express = require('express');
const db = require('../db');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { ok, BizError, ERR, normalizeWeight } = require('../utils');
const R = require('../domain/rules');
const notificationService = require('../services/notificationService');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 通知
 * ------------------------------------------------------------------------- */

router.get('/notifications', requireAuth, async (req, res, next) => {
  try {
    const data = await notificationService.buildNotifs(req.userId);
    res.json(ok({
      list: data.all,
      actionList: data.action,
      /* 各栏未读（互斥）；total 给前端 tabBar 角标 */
      unreadCount: data.unreadAll,
      actionUnreadCount: data.unreadAction,
      unreadTotal: data.unreadTotal,
      /* 「我提的异议」—— demo 里只在「全部」栏底部单列一块 */
      objections: await notificationService.myObjections(req.userId),
    }));
  } catch (e) {
    next(e);
  }
});

/**
 * 标记已读
 * body: { ids?: string[] }  不传 = 全部标记已读
 *
 * ⚠️【为什么要走 notificationService.markRead，而不是直接 UPDATE】
 *   通知分两类：
 *     · 库里存的（有真实 id）→ UPDATE is_read = 1 就行
 *     · 现算的（id 是 'vt_xxx' / 'iv_xxx' 这种拼出来的）
 *       —— 库里【根本没有对应的行】，UPDATE 影响不到它。
 *   而现算通知的 unread 之前是写死的 true，
 *   结果就是【怎么点都标不了已读】，未读数只增不减
 *   —— 用户看到的现象是「通知角标永远是 2」。
 *   现在 service 里统一处理：现算的记进 notification.read_key。
 */
router.post('/notifications/read', requireAuth, async (req, res, next) => {
  try {
    const { ids } = req.body || {};
    const n = await notificationService.markRead(req.userId, ids);
    res.json(ok({ count: n }, '已标记为已读'));
  } catch (e) {
    next(e);
  }
});

/**
 * 左滑删除一条通知
 * body: { id: string }
 *
 * ⚠️ 为什么是「逻辑删除」而不是真删：
 *   通知里可能有「见证席邀请 · 12 小时过期」这种，
 *   删错了要出事的 —— 逻辑删除留痕，后台还能查。
 *   demo 的 isNotifDismissed 也是这个思路（本地记住 key，不真删）。
 */
router.post('/notifications/dismiss', requireAuth, async (req, res, next) => {
  try {
    const { id } = req.body || {};
    if (!id) throw new BizError(ERR.PARAM, '缺少通知 ID');
    await db.execute(
      'UPDATE notification SET dismissed = 1 WHERE user_id = ? AND id = ?',
      [req.userId, id]
    );
    res.json(ok(null, '已删除'));
  } catch (e) {
    next(e);
  }
});

router.get('/notifications/unread-count', requireAuth, async (req, res, next) => {
  try {
    const data = await notificationService.buildNotifs(req.userId);
    /* tabBar 角标 = 两栏未读之和（全部 + 判定·邀请） */
    res.json(ok({ count: data.unreadTotal }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 记录卡
 * ------------------------------------------------------------------------- */

router.get('/record-cards/:flagId', optionalAuth, async (req, res, next) => {
  try {
    const rc = await db.queryOne('SELECT * FROM record_card WHERE flag_id = ?', [req.params.flagId]);
    if (!rc) throw new BizError(ERR.NOT_FOUND, '这个记录卡还不存在');

    const f = await db.queryOne(
      `SELECT f.*, u.nickname, u.avatar_url FROM flag f JOIN user u ON u.id = f.user_id WHERE f.id = ?`,
      [req.params.flagId]
    );

    /* 互动计数（demo: rc-counts —— 点赞 / 留言 / 监督 / 见证席） */
    const likeCount = await db.queryOne(
      'SELECT COUNT(*) AS c FROM `like` WHERE flag_id = ?',
      [req.params.flagId]
    );
    const msgCount = await db.queryOne(
      'SELECT COUNT(*) AS c FROM message WHERE flag_id = ?',
      [req.params.flagId]
    );
    const supCount = await db.queryOne(
      'SELECT COUNT(*) AS c FROM supervise WHERE flag_id = ?',
      [req.params.flagId]
    );
    const witCount = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [req.params.flagId]
    );

    const total = f.period_days;
    const checked = f.checked_days;
    const start = Number(f.start_weight);
    /* ⚠️ 2026-12-02：体重改由 AI 从照片读，AI 没读出来前 cur_weight 可能是 0。
     *   0 不是「真的 0 公斤」，不能拿它算减重、也不能拿它判「达到目标」
     *   （0 <= 目标体重 → 会被误判成「说到做到」）。
     *   → 读不到体重时一律回退到起始体重。 */
    const end = normalizeWeight(f.cur_weight) ?? start;
    const drop = Math.max(0, Math.round((start - end) * 10) / 10);
    const success = f.status === 'success';
    /* 名义押金 = 这一局「本来要押多少」；实收 = 真的收了多少钱 */
    const depositAmount = Number(f.deposit_amount);
    const depositPaid = Number(f.deposit_paid);
    const lost = Number(f.lost_amount);
    const reached = end <= Number(f.target_weight);

    /* ⚠️ demo 的口径（recordCardOutcome）：
     *   挣了 → 「挣了 N 元（押金全额拿回）」+ 三行「拿到了什么」
     *   亏了 → 「亏了 N 元」+ 三行「坚持了什么」（不写红色失败大字）
     *   —— 押金是【实收】口径：内测局实收 0，不能写「挣了 0 元」还暗示退了钱。 */
    const outcome = success
      ? {
          title: '我说到做到',
          sub: `${f.nickname} 的 ${total} 天 · ${depositPaid > 0 ? `挣了 ${depositPaid} 元（押金全额拿回）` : '目标达成'}`,
          result: depositPaid > 0 ? '挣回了全部押金' : '说到做到，达成目标',
          resultCls: 'mint',
          proud: [
            { k: '押金', v: depositPaid > 0 ? `${depositPaid} 元` : '未收押金', d: depositPaid > 0 ? '预计 1 个工作日内原路退回' : '内测阶段不收押金' },
            { k: '目标', v: `${start} → ${end} kg`, d: reached ? '说到做到，达成目标' : '这一局我做到了' },
            { k: '见证', v: `${Number(witCount.c) || 0} 位见证席`, d: `有人盯着的 ${total} 天` },
          ],
          stats: [
            { v: String(checked), l: '坚持天数' },
            { v: String(total), l: '打卡天数' },
            { v: String(drop), l: '减重 kg' },
          ],
        }
      : {
          title: '我按自己的方式记录了这些天',
          sub: `${f.nickname} 的 ${total} 天 · ${lost > 0 ? `亏了 ${lost} 元` : '没做成'}`,
          result: `差 ${Math.max(0, Math.round((end - Number(f.target_weight)) * 10) / 10)} kg 没到目标`,
          resultCls: 'outline',
          proud: [
            { k: '押金', v: lost > 0 ? `亏了 ${lost} 元` : '未收押金', d: lost > 0 ? '认账，下一局再来' : '内测阶段不扣押金' },
            { k: '体重', v: `${start} → ${end} kg`, d: `减了 ${drop} kg` },
            { k: '坚持', v: `${checked} / ${total} 天`, d: '没到终点，但没停' },
          ],
          stats: [
            { v: String(checked), l: '坚持天数' },
            { v: String(checked), l: '打卡天数' },
            { v: String(drop), l: '减重 kg' },
          ],
        };

    res.json(ok({
      id: rc.id,
      flagId: rc.flag_id,
      outcome: rc.outcome,
      tier: rc.tier,
      tierName: R.tierNameOf(rc.tier),
      /* ⚠️ T1（轻见证）不显示档位标签 —— demo 的口径：信息量太低，不值得占一个标签位 */
      showTier: rc.tier !== 'T1',
      witnesses: JSON.parse(rc.witness_ids || '[]'),
      quote: rc.quote,
      shareCount: rc.share_count,
      user: { id: f.user_id, name: f.nickname, avatar: f.avatar_url },
      title: f.title,
      /* 海报主体 */
      badge: '记录卡',
      cardTitle: outcome.title,
      cardSub: outcome.sub,
      result: outcome.result,
      resultCls: outcome.resultCls,
      proud: outcome.proud,
      cardStats: outcome.stats,
      startWeight: start,
      finalWeight: end,
      targetWeight: Number(f.target_weight),
      days: total,
      checkedDays: checked,
      totalDays: total,
      breaks: f.breaks,
      /* 名义押金（这一局「本来要押多少」）—— 内测阶段不真收钱，但它仍然是这一局的分量 */
      depositAmount,
      depositPaid,
      lostAmount: lost,
      /* 这一局到底收没收过押金 —— 按【实收金额】判断，不按全局开关。
         内测局实收 0 → 页面写「内测阶段未收取」，不能写「已全退」（虚假告知）。 */
      depositEnabled: depositPaid > 0,
      creditDelta: f.credit_delta,
      settledAt: f.settled_at,
      startDate: f.start_date,
      /* 互动计数 */
      likeCount: Number(likeCount.c) || 0,
      msgCount: Number(msgCount.c) || 0,
      superviseCount: Number(supCount.c) || 0,
      witnessCount: Number(witCount.c) || 0,
    }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
