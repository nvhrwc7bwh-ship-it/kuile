/**
 * 亏了 · 正式上线版 · 「我的」相关接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   GET /api/me/credit-logs       我的信用分明细
 *   GET /api/me/appeals           我的申诉（异议进度，兼容旧页）
 *   GET /api/me/tickets           我的客诉工单
 *   POST /api/me/tickets          提交客诉
 *   GET /api/me/witness-earnings  我的见证席收益（判定记录 + 成立率）
 *   GET /api/me/supervisor-card    我的监督席记录卡（围观数据）
 *   GET /api/me/credit-pop        待展示的见证信用到账卡（进 App 弹一次）
 *   POST /api/me/credit-pop/ack   点「知道了」标记已展示
 *
 * 【挂载】app.use('/api/me', require('./routes/me'))
 */
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { ok, BizError, ERR } = require('../utils');
const witnessCredit = require('../services/witnessCredit');
const supportTicket = require('../services/supportTicket');

const router = express.Router();

/** 信用分事件 → 短标题（得分明细页用；与规则表「其他加减」口径一致） */
const CREDIT_EVENT_LABEL = {
  flag_success_7: '完成 7 天 Flag',
  flag_success_14: '完成 14 天 Flag',
  flag_success_30: '完成 30 天 Flag',
  flag_success_90: '完成 90 天 Flag',
  flag_fail_7: '7 天 Flag 没成',
  flag_fail_14: '14 天 Flag 没成',
  flag_fail_30: '30 天 Flag 没成',
  flag_fail_90: '90 天 Flag 没成',
  flag_cheat: '局内作弊',
  flag_post_review: '事后补扣',
  milestone_7day: '满 7 天奖励',
  witness_pass: '见证通过',
  witness_cheat: '见证抓到作弊',
  witness_false: '见证误判',
  witness_missed: '见证漏判',
  witness_doubt: '见证存疑',
  witness_norespond: '见证未响应',
  supervisor_upheld: '监督成立',
  supervisor_reject: '监督不成立',
};

router.get('/credit-logs', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT cl.*, f.title AS flag_title
         FROM credit_log cl
         LEFT JOIN flag f ON f.id = cl.flag_id
        WHERE cl.user_id = ?
        ORDER BY cl.created_at DESC
        LIMIT 100`,
      [req.userId]
    );
    res.json(ok({
      list: rows.map(function (l) {
        const label = CREDIT_EVENT_LABEL[l.event] || '信用变动';
        return {
          id: l.id,
          event: l.event,
          title: label,
          /* 有局名就带上；没有就不写，避免空话 */
          sub: l.flag_title || '',
          delta: Number(l.delta) || 0,
          rawDelta: l.raw_delta,
          tier: l.tier_at,
          note: l.note || '',
          flagId: l.flag_id,
          createdAt: l.created_at,
        };
      }),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 我的申诉
 * ---------------------------------------------------------------------------
 * ⚠️ demo 的 PAGES.appeal 展示的是「押金被扣之后，我提了申诉，现在审核到哪一步」。
 *   —— 后端没有独立的 appeal 表，申诉的载体是：
 *      ① objection 表里 type='doubt' 的异议
 *      ② credit_log 里 event 含 'appeal' 的流水
 *   —— 这里把两者合成一条进度记录，前端按步骤条渲染。
 * ------------------------------------------------------------------------ */
/**
 * GET /api/me/tickets —— 我的客诉
 */
router.get('/tickets', requireAuth, async (req, res, next) => {
  try {
    res.json(ok(await supportTicket.listMine(req.userId)));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/me/tickets —— 提交客诉
 * body: { category, content, flagId?, photos? }
 */
router.post('/tickets', requireAuth, async (req, res, next) => {
  try {
    const r = await supportTicket.createTicket(req.userId, req.body || {});
    res.json(ok(r, '已提交，我们会尽快处理'));
  } catch (e) {
    next(e);
  }
});

router.get('/appeals', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT o.id, o.flag_id, o.type, o.reason_code, o.content, o.status,
              o.handle_note, o.created_at, f.title AS flag_title
         FROM objection o
         JOIN flag f ON f.id = o.flag_id
        WHERE o.user_id = ?
        ORDER BY o.created_at DESC
        LIMIT 50`,
      [req.userId]
    );

    /* 状态 → 文案（跟 demo 的 st-banner 口径一致）
     * ⚠️ objection.status 的枚举是 pending / upheld / rejected / withdrawn
     *    —— 没有「reviewing」（转人工复核）。所以这里映射到现有的四个值上：
     *      pending   → 还在等票
     *      upheld    → 成立
     *      rejected  → 不成立
     *      withdrawn → 我撤回了 */
    const STATUS_TEXT = {
      pending: { text: '等待更多监督席投票', cls: 'rose' },
      upheld: { text: '异议成立', cls: 'mint' },
      rejected: { text: '异议不成立', cls: 'rose' },
      withdrawn: { text: '已撤回', cls: '' },
    };

    res.json(ok({
      list: rows.map(function (o) {
        const st = STATUS_TEXT[o.status] || STATUS_TEXT.pending;
        return {
          id: o.id,
          flagId: o.flag_id,
          flagTitle: o.flag_title,
          type: o.type,
          reasonCode: o.reason_code,
          content: o.content,
          status: o.status,
          statusText: st.text,
          statusCls: st.cls,
          handleNote: o.handle_note || '',
          createdAt: o.created_at,
        };
      }),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 我的见证席收益
 * ---------------------------------------------------------------------------
 * ⚠️ demo 的 PAGES.witnessEarnings 是三块：
 *     ① 顶部三格（已见证 / 成立率 / 误报扣分）
 *     ② 三项收益说明（B1 信用分 / B2 特权 / B3 荣誉）
 *     ③ 判定记录（每一条判定的时间 + 结论 + 分值）
 *   —— 正式版从 verdict 表读真实判定记录，信用分流水从 credit_log 读。
 * ------------------------------------------------------------------------ */
router.get('/witness-earnings', requireAuth, async (req, res, next) => {
  try {
    /* 我作为见证席参与过的判定 */
    const verdicts = await db.query(
      `SELECT v.id, v.node_index, v.decision, v.decided_at,
              f.id AS flag_id, f.title, u.nickname AS owner_name
         FROM flag_witness fw
         JOIN flag f ON f.id = fw.flag_id
         JOIN user u ON u.id = f.user_id
         JOIN verdict v ON v.flag_id = f.id AND v.witness_id = fw.user_id
        WHERE fw.user_id = ? AND fw.status = 'accepted'
        ORDER BY v.decided_at DESC
        LIMIT 100`,
      [req.userId]
    );

    /* 我的统计 */
    const stat = await db.queryOne(
      'SELECT * FROM user_stat WHERE user_id = ?',
      [req.userId]
    );

    const total = verdicts.length;
    /* 「成立」= 判定为通过（PASS）—— 跟 demo 的成立率口径一致 */
    const pass = verdicts.filter(function (v) {
      return v.decision === 'pass';
    }).length;
    const rate = total ? Math.round((pass / total) * 100) : 100;

    /* 见证席的信用分流水（结算后到账的那几条） */
    const credits = await db.query(
      `SELECT * FROM credit_log
        WHERE user_id = ? AND (event LIKE '%witness%' OR event LIKE '%verdict%')
        ORDER BY created_at DESC LIMIT 50`,
      [req.userId]
    );

    res.json(ok({
      summary: {
        witnessCount: total,
        rate: rate,
        /* 误报扣分：漏报一次 -8（demo 里是固定值） */
        missPenalty: -8,
      },
      records: verdicts.map(function (v) {
        const delta = v.decision === 'pass' ? 2 : 0;
        return {
          id: v.id,
          flagId: v.flag_id,
          flagTitle: v.title,
          ownerName: v.owner_name,
          node: '第 ' + v.node_index + ' 个节点',
          decision: v.decision,
          decidedAt: v.decided_at,
          delta: delta,
        };
      }),
      credits: credits.map(function (c) {
        return {
          id: c.id,
          delta: c.delta,
          note: c.note,
          createdAt: c.created_at,
        };
      }),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 我的监督席记录卡
 * ---------------------------------------------------------------------------
 * ⚠️ demo 的 PAGES.supervisorCard 是「我围观了一个 N 天的 Flag」这张卡：
 *     围观天数 / 互动次数 / 留言数 + 三行特点说明。
 *   —— 正式版从 supervise 表读真实围观数据，从 message 表读我发过的留言。
 * ------------------------------------------------------------------------ */
router.get('/supervisor-card', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT s.flag_id, s.created_at, f.title, f.period_days, f.status
         FROM supervise s JOIN flag f ON f.id = s.flag_id
        WHERE s.user_id = ? ORDER BY s.created_at DESC`,
      [req.userId]
    );

    /* 我在这些局里发过的留言 */
    const msgRows = await db.query(
      `SELECT m.flag_id, COUNT(*) AS c
         FROM message m
         JOIN supervise s ON s.flag_id = m.flag_id AND s.user_id = m.user_id
        WHERE m.user_id = ?
        GROUP BY m.flag_id`,
      [req.userId]
    );
    const msgMap = {};
    msgRows.forEach(function (m) { msgMap[m.flag_id] = Number(m.c); });

    /* 我的互动次数（点赞 + 留言 + 围观 + 关注 + 举报 累计，只增不减）
     * ⚠️ 口径说明：回复留言【不单独计数】——
     *    回复是更新已有留言的 reply_content，不新增 message 行，数不出来。
     *    详见 routes/social.js 的 addInteraction。 */
    const stat = await db.queryOne(
      'SELECT interaction_count FROM user_stat WHERE user_id = ?',
      [req.userId]
    );

    /* 围观天数 = 我监督的那些局的周期总和 */
    const watchDays = rows.reduce(function (sum, r) {
      return sum + (r.period_days || 0);
    }, 0);
    const msgTotal = msgRows.reduce(function (sum, m) { return sum + Number(m.c); }, 0);

    res.json(ok({
      title: rows.length ? ('我围观了一个 ' + rows[0].period_days + ' 天的 Flag') : '我还没围观过任何一局',
      sub: '监督 ' + rows.length + ' 局',
      stats: [
        { v: String(watchDays), l: '围观天数' },
        { v: String(stat ? stat.interaction_count : 0), l: '互动次数' },
        { v: String(msgTotal), l: '留言数' },
      ],
      flags: rows.map(function (r) {
        return {
          id: r.flag_id,
          title: r.title,
          periodDays: r.period_days,
          status: r.status,
          msgCount: msgMap[r.flag_id] || 0,
        };
      }),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 见证信用到账卡（进 App 弹一次）
 * ------------------------------------------------------------------------ */
router.get('/credit-pop', requireAuth, async (req, res, next) => {
  try {
    const pop = await witnessCredit.getPendingPop(req.userId);
    res.json(ok({ pop: pop }));
  } catch (e) {
    next(e);
  }
});

router.post('/credit-pop/ack', requireAuth, async (req, res, next) => {
  try {
    const id = (req.body && req.body.id) || '';
    if (!id) throw new BizError(ERR.PARAM, '缺少到账卡 id');
    await witnessCredit.ackPop(req.userId, id);
    res.json(ok(null, '已确认'));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
