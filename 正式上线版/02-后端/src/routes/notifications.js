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
    /* 库内通知 + 现算通知（待判定/邀请等）统一走 service */
    await notificationService.dismissNotif(req.userId, id);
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
    if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
    /* 取消局不开放记录卡（未付作废 / 主动取消都不做传播物） */
    if (f.status === 'cancelled') {
      throw new BizError(ERR.CONFLICT, '已取消的局没有记录卡');
    }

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

    const total = Number(f.period_days) || 0;
    const checked = Number(f.checked_days) || 0;
    const breaks = Number(f.breaks) || 0;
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
    const witN = Number(witCount.c) || 0;
    const gapKg = Math.max(0, Math.round((end - Number(f.target_weight)) * 10) / 10);
    /* flag.result = settle 时的 reason：success / not_reached / break / cheat / … */
    const failReason = String(f.result || '');
    /* 结果标只二选一：体重没到 → 差 X kg；其余（断卡/打卡不够等）→ 打卡 M/N */
    const weightMiss = failReason === 'not_reached'
      || (failReason !== 'break' && failReason !== 'cheat' && failReason !== 'invalid' && gapKg > 0);

    /* ⚠️ 2026-12-08 分享卡文案（简版）：
     *   挣了 → 拽一点、好传播；不在卡上念退款时效（通知里说）
     *   亏了 → 不写「亏了 X 元」；结果标二选一（差 X kg / 打卡 M/N）；
     *          proud 主打「我做到了 XX」
     *   押金仍按【实收】口径：实收 0 不暗示退了钱。 */
    let outcome;
    if (success) {
      outcome = {
        title: '我说到做到',
        sub: depositPaid > 0
          ? `${f.nickname} · ${total} 天 · 说到做到 · 押金全额拿回`
          : `${f.nickname} · ${total} 天 · 说到做到`,
        result: '挣了',
        resultCls: 'mint',
        quote: '下一局，继续立。',
        proud: [
          { k: '目标', v: `${start} → ${end} kg`, d: '数字说话，我不解释' },
          {
            k: '打卡',
            v: `${checked}/${total} 天`,
            d: breaks > 0 ? '断过也算数，照样交卷' : '一天都没缺席',
          },
          witN > 0
            ? { k: '见证', v: `${witN} 位见证席`, d: '有人盯着，才算数' }
            : { k: '见证', v: '独自打卡', d: 'T0 也说到做到' },
        ],
        stats: [
          { v: String(checked), l: '坚持天数' },
          { v: String(total), l: '打卡天数' },
          { v: String(drop), l: '减重 kg' },
        ],
      };
    } else {
      const resultTag = weightMiss
        ? `差 ${gapKg} kg`
        : `打卡 ${checked}/${total} 天`;

      let didRow;
      if (drop > 0) {
        didRow = { k: '做到了', v: `减了 ${drop} kg`, d: '终点没到，体重动了' };
      } else if (checked > 0) {
        didRow = { k: '做到了', v: `打卡 ${checked}/${total} 天`, d: '我出现了' };
      } else {
        didRow = { k: '做到了', v: `${total} 天公开记录`, d: '留下了痕迹' };
      }

      outcome = {
        title: '我没走到终点，但我没停',
        sub: `${f.nickname} · ${total} 天 · 过程留下了`,
        result: resultTag,
        resultCls: 'outline',
        quote: weightMiss
          ? `差 ${gapKg} kg。下一局，我接着来。`
          : '缺过卡。下一局，少断一次。',
        proud: [
          didRow,
          { k: '留下了', v: `${checked} 天在场`, d: '没做成目标，不等于白过' },
          { k: '下一局', v: '还敢立', d: '认账，不消失' },
        ],
        stats: [
          { v: String(checked), l: '坚持天数' },
          { v: String(checked), l: '打卡天数' },
          { v: String(drop), l: '减重 kg' },
        ],
      };
    }

    res.json(ok({
      id: rc.id,
      flagId: rc.flag_id,
      outcome: rc.outcome,
      tier: rc.tier,
      tierName: R.tierNameOf(rc.tier),
      /* ⚠️ T1（轻见证）不显示档位标签 —— demo 的口径：信息量太低，不值得占一个标签位 */
      showTier: rc.tier !== 'T1',
      /* mysql2 对 JSON 列常直接返回对象；再 JSON.parse 会抛错 →「服务器开小差」 */
      witnesses: (function () {
        const raw = rc.witness_ids;
        if (Array.isArray(raw)) return raw;
        if (raw && typeof raw === 'object') return raw;
        if (typeof raw === 'string' && raw) {
          try { return JSON.parse(raw); } catch (e) { return []; }
        }
        return [];
      })(),
      quote: outcome.quote || rc.quote || '',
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
