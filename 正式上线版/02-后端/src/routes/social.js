/**
 * 亏了 · 正式上线版 · 社交互动接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   POST   /api/social/flags/:id/like       点赞（只增不减，点过不可取消）
 *   POST   /api/social/flags/:id/watch      围观（监督席）
 *   GET    /api/social/flags/:id/messages   留言列表
 *   POST   /api/social/flags/:id/messages   留言
 *   POST   /api/social/messages/:id/reply   回复留言
 *   POST   /api/social/follow               关注用户
 *   DELETE /api/social/follow               取消关注
 *   GET    /api/social/following            我关注的人
 *   POST   /api/social/objections           提出异议 / 举报
 *   GET    /api/social/objections           我提的异议
 */
const express = require('express');
const db = require('../db');
const logger = require('../logger');
const { requireAuth } = require('../middleware/auth');
const { ok, BizError, ERR, newId, todayStr, diffDays } = require('../utils');
/* ⚠️ 2026-12-07：异议的「今天」口径要用 R.dayIndexOf（见下面 POST /objections 的注释） */
const R = require('../domain/rules');
/* ⚠️ 2026-12-07：人工审核以「单条打卡」为单元（见 services/auditQueue.js） */
const auditQueue = require('../services/auditQueue');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 互动次数计数
 * ---------------------------------------------------------------------------
 * 【为什么需要这个函数】
 *   见证席候选池的门槛是「累计互动 ≥ 10 次」（见 routes/witness.js 的 /pool/apply），
 *   计数存在 user_stat.interaction_count。
 *
 *   但这个计数器之前【只认两种操作】：关注、举报/异议。
 *   点赞 / 留言 / 留言回复 都【没有】计数 ——
 *   而 routes/me.js 的注释写的是「我的互动次数（点赞 + 留言 + 关注累计）」，
 *   代码跟注释对不上。
 *
 *   结果是个死循环：
 *     用户点赞留言了一大堆 → 互动次数还是 0 → 永远进不了候选池
 *     → 想进候选池就得互动 → 可互动又不计数 → 卡死。
 *
 * 【口径：累计、只增不减】
 *   「累计互动次数」= 一共做过多少次互动，不是「当前还剩多少个赞」。
 *   所以：
 *     · 点赞 → 从「没赞」变成「赞了」时 +1；【取消赞不减】
 *     · 留言 → 每条 +1
 *     · 回复留言 → 每次 +1
 *   （关注 / 举报的既有口径一个字没动 —— 关注本来就不支持取消计数，举报是一次性的。）
 *
 * 【为什么取消赞不减】
 *   如果取消赞要减1，那「赞了又取消」等于没互动，
 *   用户会觉得自己明明操作过了却没被记上 —— 这正是本次要修的那个困惑。
 *   只增不减 = 「你在这个平台上留下过多少痕迹」，跟门槛的用意一致
 *   （门槛是筛出【活跃用户】，不是筛出【当前赞数多的人】）。
 *
 * 【不影响任何业务逻辑】
 *   本函数只更新 user_stat 的一个统计字段，
 *   不碰 flag / checkin / verdict / 押金 / 信用分 / 状态机 / 任何接口契约。
 * =========================================================================== */
async function addInteraction(userId) {
  const r = await db.execute(
    'UPDATE user_stat SET interaction_count = interaction_count + 1 WHERE user_id = ?',
    [userId]
  );

  /* 【兜底】老用户可能没有 user_stat 行（user_stat 是 001 之后才有的统计表）。
   * UPDATE 命中不到行时会【静默不生效】—— 那样互动又白点了。
   * 这里补插一行，让计数不会丢。
   * ⚠️ 只在 UPDATE 没命中任何行时才走，正常路径（行存在）完全不受影响。 */
  if (!r || r.affectedRows === 0) {
    try {
      await db.execute(
        'INSERT INTO user_stat (user_id, interaction_count) VALUES (?, 1)',
        [userId]
      );
    } catch (e) {
      /* 并发下可能已经被别处插上了 —— 无所谓，计数已经 +1 */
      logger.warn('互动计数：补插统计行失败', { userId, err: e.message });
    }
  }
}

/* ---------------------------------------------------------------------------
 * 点赞
 * ------------------------------------------------------------------------ */

router.post('/flags/:id/like', requireAuth, async (req, res, next) => {
  try {
    const flagId = req.params.id;
    const f = await db.queryOne('SELECT id, user_id FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');
    if (f.user_id === req.userId) throw new BizError(ERR.FORBIDDEN, '不能给自己点赞');

    const existing = await db.queryOne(
      'SELECT id FROM `like` WHERE flag_id = ? AND user_id = ?',
      [flagId, req.userId]
    );
    if (existing) {
      /* ⚠️ 2026-12-07 用户口径：「点赞规则：只能增加，点赞后不可取消、不能撤销。」
       *   以前这里是「再点一次 = 取消赞」（DELETE + like_count - 1）。
       *   现在已经点过赞就【什么都不改】，原样告诉前端「已经赞过了」：
       *     · 不删 like 记录、不减 like_count
       *     · 不重复计互动次数（互动是累计口径，本来也不减）
       *   幂等：重复请求（连点、重试）结果一致。 */
      res.json(ok({ liked: true, already: true }, '已经点过赞了'));
    } else {
      await db.execute(
        'INSERT INTO `like` (id, flag_id, user_id, phrase) VALUES (?, ?, ?, ?)',
        [newId('lik'), flagId, req.userId, (req.body && req.body.phrase) || '']
      );
      await db.execute('UPDATE flag SET like_count = like_count + 1 WHERE id = ?', [flagId]);
      /* 点赞算一次互动 —— 影响见证席申请门槛（累计口径，取消赞不减） */
      await addInteraction(req.userId);
      res.json(ok({ liked: true, already: false }, '已点赞'));
    }
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 围观
 * ------------------------------------------------------------------------ */

router.post('/flags/:id/watch', requireAuth, async (req, res, next) => {
  try {
    const flagId = req.params.id;
    const f = await db.queryOne('SELECT id FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');

    const existing = await db.queryOne(
      'SELECT id FROM supervise WHERE flag_id = ? AND user_id = ?',
      [flagId, req.userId]
    );

    /* ⚠️ off 参数：明确要求「取消」时不要切换
     * —— 「我监督的局」列表页的「取消监督」按钮走的就是这条路。
     *    没有这个参数时它是「切换」语义（广场的眼睛图标、详情页的眼睛图标）。
     * —— 判断用 === true / === 'true'，因为 JSON 里 false 和 0 都可能是「不传」。 */
    const wantOff = req.body && (req.body.off === true || req.body.off === 'true');

    if (existing && wantOff) {
      /* 明确要求取消 */
      await db.execute('DELETE FROM supervise WHERE id = ?', [existing.id]);
      await db.execute('UPDATE flag SET watch_count = GREATEST(0, watch_count - 1) WHERE id = ?', [flagId]);
      res.json(ok({ watching: false }, '已取消监督'));
    } else if (existing) {
      /* 切换语义：已经监督着 → 取消 */
      await db.execute('DELETE FROM supervise WHERE id = ?', [existing.id]);
      await db.execute('UPDATE flag SET watch_count = GREATEST(0, watch_count - 1) WHERE id = ?', [flagId]);
      res.json(ok({ watching: false }, '已取消监督'));
    } else {
      /* 切换语义：还没监督 → 加上 */
      await db.execute(
        'INSERT INTO supervise (id, flag_id, user_id) VALUES (?, ?, ?)',
        [newId('sup'), flagId, req.userId]
      );
      await db.execute('UPDATE flag SET watch_count = watch_count + 1 WHERE id = ?', [flagId]);
      /* 监督算一次互动 —— 影响见证席申请门槛（累计口径，取消监督不减） */
      await addInteraction(req.userId);
      res.json(ok({ watching: true }, '已监督'));
    }
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 留言
 * ------------------------------------------------------------------------ */

router.get('/flags/:id/messages', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT m.id, m.content, m.is_anonymous, m.reply_content, m.reply_at, m.is_owner_reply,
              m.reply_user_id, m.reply_nickname, m.reply_avatar,
              m.created_at, m.user_id, u.nickname, u.avatar_url
         FROM message m JOIN user u ON u.id = m.user_id
        WHERE m.flag_id = ? ORDER BY m.created_at DESC LIMIT 100`,
      [req.params.id]
    );
    res.json(ok({
      list: rows.map(m => ({
        id: m.id,
        content: m.content,
        /* ⚠️ 2026-12-05：取消匿名 —— 昵称头像全部公开。
         *   原来这里会把匿名留言的昵称换成「监督席」、头像换成空串。
         *   产品口径改成「都公开」，所以直接返回真实的昵称头像。
         *   （历史匿名留言的 is_anonymous 仍是 1，但不再影响展示 —— 一样公开。） */
        anonymous: false,
        nickname: m.nickname,
        avatar: m.avatar_url,
        userId: m.user_id,
        reply: m.reply_content ? {
          content: m.reply_content,
          isOwner: !!m.is_owner_reply,
          at: m.reply_at,
          /* ⚠️ 2026-12-05 新增：回复人是谁 */
          userId: m.reply_user_id || '',
          nickname: m.reply_nickname || '',
          avatar: m.reply_avatar || '',
        } : null,
        createdAt: m.created_at,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

router.post('/flags/:id/messages', requireAuth, async (req, res, next) => {
  try {
    const { content, anonymous } = req.body || {};
    if (!content || !String(content).trim()) throw new BizError(ERR.PARAM, '写点什么吧');
    if (String(content).length > 300) throw new BizError(ERR.PARAM, '留言最多 300 字');

    const f = await db.queryOne('SELECT id FROM flag WHERE id = ?', [req.params.id]);
    if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');

    const id = newId('msg');
    await db.execute(
      `INSERT INTO message (id, flag_id, user_id, is_anonymous, content)
       VALUES (?, ?, ?, ?, ?)`,
      [id, req.params.id, req.userId, anonymous === false ? 0 : 1, String(content).trim()]
    );
    /* 留言算一次互动 —— 影响见证席申请门槛（累计口径） */
    await addInteraction(req.userId);
    res.json(ok({ id }, '已留言'));
  } catch (e) {
    next(e);
  }
});

router.post('/messages/:id/reply', requireAuth, async (req, res, next) => {
  try {
    const { content } = req.body || {};
    if (!content || !String(content).trim()) throw new BizError(ERR.PARAM, '回复不能为空');

    const msg = await db.queryOne('SELECT * FROM message WHERE id = ?', [req.params.id]);
    if (!msg) throw new BizError(ERR.NOT_FOUND, '这条留言不存在');

    const f = await db.queryOne('SELECT user_id FROM flag WHERE id = ?', [msg.flag_id]);
    const isOwner = f && f.user_id === req.userId;

    /* ⚠️ 2026-12-05：把【回复人是谁】一起存下来。
     *   原来只存了 is_owner_reply（是不是发起人回的），
     *   但「是谁回的」没存 —— 留言半屏要显示回复人的头像和名字，
     *   前端根本无从知道是谁。
     *   昵称和头像存【快照】而不是去 JOIN user 表 ——
     *   跟 message 表里留言人昵称一个思路：
     *   用户改了昵称头像，老回复里显示的还是当时的名字。
     */
    const replyUser = await db.queryOne(
      'SELECT id, nickname, avatar_url FROM user WHERE id = ?',
      [req.userId]
    );

    await db.execute(
      `UPDATE message
          SET reply_content = ?, reply_at = NOW(), is_owner_reply = ?,
              reply_user_id = ?, reply_nickname = ?, reply_avatar = ?
        WHERE id = ?`,
      [
        String(content).trim().slice(0, 300),
        isOwner ? 1 : 0,
        req.userId,
        (replyUser && replyUser.nickname ? replyUser.nickname : '').slice(0, 7),
        (replyUser && replyUser.avatar_url ? replyUser.avatar_url : '').slice(0, 512),
        msg.id,
      ]
    );
    /* 回复也算一次互动 —— 影响见证席申请门槛（累计口径） */
    await addInteraction(req.userId);
    res.json(ok(null, '已回复'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 关注
 * ------------------------------------------------------------------------ */

router.post('/follow', requireAuth, async (req, res, next) => {
  try {
    const toUser = req.body && req.body.userId;
    if (!toUser) throw new BizError(ERR.PARAM, '缺少用户 ID');
    if (toUser === req.userId) throw new BizError(ERR.PARAM, '不能关注自己');

    const exists = await db.queryOne(
      'SELECT id FROM follow WHERE from_user = ? AND to_user = ?',
      [req.userId, toUser]
    );
    if (!exists) {
      await db.execute(
        'INSERT INTO follow (id, from_user, to_user) VALUES (?, ?, ?)',
        [newId('fol'), req.userId, toUser]
      );
      /* 关注也算一次互动 —— 影响见证席申请门槛 */
      await addInteraction(req.userId);
    }
    res.json(ok(null, '已关注'));
  } catch (e) {
    next(e);
  }
});

router.delete('/follow', requireAuth, async (req, res, next) => {
  try {
    const toUser = req.body && req.body.userId;
    await db.execute('DELETE FROM follow WHERE from_user = ? AND to_user = ?', [req.userId, toUser]);
    res.json(ok(null, '已取消关注'));
  } catch (e) {
    next(e);
  }
});

router.get('/following', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT u.id, u.nickname, u.avatar_url, u.credit_score
         FROM follow f JOIN user u ON u.id = f.to_user
        WHERE f.from_user = ? ORDER BY f.created_at DESC`,
      [req.userId]
    );
    res.json(ok({
      list: rows.map(u => ({
        id: u.id, name: u.nickname, avatar: u.avatar_url, creditScore: u.credit_score,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 异议 / 举报
 * ------------------------------------------------------------------------ */

/** 允许的异议理由 */
const REASON_CODES = [
  'weight_fake',
  'photo_fake',
  'identity_fake',
  'other',
];

router.post('/objections', requireAuth, async (req, res, next) => {
  try {
    const { flagId, type = 'report', reasonCode, content, evidenceUrl } = req.body || {};
    if (!flagId) throw new BizError(ERR.PARAM, '缺少 Flag ID');
    if (!REASON_CODES.includes(reasonCode)) throw new BizError(ERR.PARAM, '请选择理由');

    const f = await db.queryOne(
      'SELECT id, user_id, period_days, start_date FROM flag WHERE id = ?',
      [flagId]
    );
    if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');
    if (f.user_id === req.userId) throw new BizError(ERR.FORBIDDEN, '不能对自己的 Flag 提出异议');

    /* ======================================================================
     * 【异议必须有物证 —— 今天没打卡就不能提异议】
     * ---------------------------------------------------------------------
     * ⚠️ 2026-12-07 新增（用户口径：「当天还没打卡就不能提异议」）
     *
     * 【⚠️ 只对 type='doubt'（质疑/异议）生效 —— 不动 type='report'（举报）】
     *   objection 表有两种类型（见 migrations/001_init.sql）：
     *     · 'doubt'  = 质疑 —— 「我怀疑 Ta 今天的打卡物证是假的」
     *     · 'report' = 举报 —— 「我举报这个局有问题」（泛泛的举报，
     *                  不针对打卡物证）
     *   用户说的「提出异议」对应的是前者（异议页 pages/objection 固定传 doubt）。
     *   举报是另一类行为、不需要物证，而且前端目前没有举报入口 ——
     *   —— 不该顺手把它也拦住（那会改变举报的既有语义）。
     *
     * 【为什么要这道闸】
     *   异议是对【今天的打卡物证】的怀疑 —— 没有今天的打卡照，
     *   围观者就【无凭可疑】，投出来的异议是空投。
     *   （跟见证席判定那道闸是同一个道理，见 routes/witness.js 的
     *     「这个节点还没打卡，不用判定」。）
     *
     * 【为什么用 dayNow 而不是 CURDATE()】
     *   checkin.check_date 是【从 start_date 推出来的】（见 flagService.ensureCheckin），
     *   不是提交时刻 —— 所以只有 day_index 跟 dayNow 严格对齐。
     *   用 CURDATE() 会在 UTC 时区下错位 8 小时
     *   （db.js 里 timezone: 'Z'，而 check_date 是 DATE 类型）。
     *   —— dayNow 也是全站统一口径（getFlag / /api/flags/my / 见证席都用它）。
     *
     * 【四种情况】
     *   status='ok'       → 打卡通过（照片一定在 COS 上）→ ✅ 放行
     *   status='pending'  → 还没打卡 / 照片被 AI 拒了（还没落库）→ ❌
     *   status='rejected' → 断卡 → ❌
     *   没有记录          → 还没打卡（checkin 是懒生成的）→ ❌
     *
     * 【⚠️ 这道闸放在 INSERT 之前】
     *   不合格的异议【不会进库】，也不会 +1 互动次数
     *   （互动次数是进见证席候选池的门槛，见上面的 addInteraction）——
     *   空投不该消耗用户的互动次数。
     * ====================================================================== */
    const isDoubt = type === 'doubt';
    let targetCheckinId = null;   /* 这条异议指向的打卡（只有 doubt 才有） */
    if (isDoubt) {
      const periodDays = Number(f.period_days) || 0;
      const dayNow = R.dayIndexOf(periodDays, f.start_date);

      if (dayNow < 1) {
        throw new BizError(ERR.CONFLICT, '这一局还没开始，开始打卡后才能提出异议');
      }
      if (dayNow > periodDays) {
        throw new BizError(ERR.CONFLICT, '这一局已经结束了');
      }

      const todayCk = await db.queryOne(
        'SELECT id, status, photo_url FROM checkin WHERE flag_id = ? AND day_index = ?',
        [flagId, dayNow]
      );
      if (!todayCk) {
        throw new BizError(ERR.CONFLICT, 'Ta 今天还没打卡，打卡成功后才能提出异议');
      }
      if (todayCk.status === 'rejected') {
        throw new BizError(ERR.CONFLICT, 'Ta 今天打卡断卡了，不能提出异议');
      }
      if (todayCk.status !== 'ok' || !todayCk.photo_url) {
        throw new BizError(ERR.CONFLICT, 'Ta 今天还没打卡成功，打卡成功后才能提出异议');
      }

      /* ---- 平台已经审核过这条打卡 → 不再收异议 ----
       * 审核单元是「这条打卡」：审核员已经看过照片、给了结论，
       * 再收异议只会让同一件事反复被审。 */
      if (await auditQueue.isCheckinReviewed(todayCk.id)) {
        throw new BizError(ERR.CONFLICT, 'Ta 今天的打卡平台已经审核过了，不能再提出异议');
      }
      targetCheckinId = todayCk.id;
    }

    const id = newId('obj');
    await db.execute(
      `INSERT INTO objection (id, flag_id, checkin_id, user_id, type, reason_code, content, evidence_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, flagId, targetCheckinId, req.userId,
        type === 'doubt' ? 'doubt' : 'report',
        reasonCode,
        (content || '').slice(0, 500),
        (evidenceUrl || '').slice(0, 512),
      ]
    );

    await addInteraction(req.userId);

    /* 放进待审队列（以这条打卡为单元，多条异议聚合在同一行）。
     * ⚠️ 入队失败不能让异议提交失败 —— 后台打开待审列表时会自动补扫。 */
    if (targetCheckinId) {
      try {
        await auditQueue.enqueueCheckin(targetCheckinId);
      } catch (e) {
        logger.warn('异议入审核队列失败（后台会自动补扫）', { objectionId: id, err: e.message });
      }
    }

    res.json(ok({ id }, '已提交，我们会尽快核实'));
  } catch (e) {
    next(e);
  }
});

router.get('/objections', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT o.*, f.title FROM objection o JOIN flag f ON f.id = o.flag_id
        WHERE o.user_id = ? ORDER BY o.created_at DESC`,
      [req.userId]
    );
    res.json(ok({
      list: rows.map(o => ({
        id: o.id,
        flagId: o.flag_id,
        flagTitle: o.title,
        type: o.type,
        reasonCode: o.reason_code,
        content: o.content,
        status: o.status,
        handleNote: o.handle_note,
        createdAt: o.created_at,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 我监督的局（demo: PAGES.subs）
 * ---------------------------------------------------------------------------
 * ⚠️ 为什么放在 social.js 而不是 flags.js
 *   「监督」这个动作本身在 social.js（POST /flags/:id/watch），
 *   「我监督了哪些局」是它的读侧 —— 放一起改一处两边都对。
 *
 *   返回的字段跟 demo 的 STATE.subscribed 完全对齐：
 *     id / 发起人 / 标题 / 进度 / 剩余天数 / 状态
 * ------------------------------------------------------------------------ */
router.get('/subscribed', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT f.id, f.title, f.status, f.period_days, f.checked_days,
              f.start_date, f.end_date, f.settled_at, f.result,
              s.created_at AS watched_at,
              u.nickname, u.avatar_url
         FROM supervise s
         JOIN flag f ON f.id = s.flag_id
         JOIN user u ON u.id = f.user_id
        WHERE s.user_id = ?
        ORDER BY s.created_at DESC`,
      [req.userId]
    );

    /* ⚠️ 2026-12-16：按北京日历日算（原来 new Date(end+'T00:00:00') 是服务器本地 = UTC） */
    const todayCn = todayStr();
    const list = rows.map(function (f) {
      const total = f.period_days || 0;
      const checked = f.checked_days || 0;
      /* 终态：挣了 / 亏了 / 已取消 —— 前端会沉底展示 */
      const done = f.status === 'success' || f.status === 'failed' || f.status === 'cancelled';
      /* 还剩几天 —— 结束日当天算 1 天 */
      const left = f.end_date
        ? Math.max(0, diffDays(todayCn, String(f.end_date).slice(0, 10)) + 1)
        : 0;
      return {
        id: f.id,
        title: f.title,
        status: f.status,
        name: f.nickname,
        avatar: f.avatar_url,
        totalDays: total,
        checkedDays: checked,
        progress: total ? Math.round((checked / total) * 100) : 0,
        leftDays: done ? 0 : left,
        settled: done,
        endDate: f.end_date || null,
        settledAt: f.settled_at || null,
        watchedAt: f.watched_at || null,
      };
    });

    res.json(ok({ list: list }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.REASON_CODES = REASON_CODES;