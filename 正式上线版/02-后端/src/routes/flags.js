/**
 * 亏了 · 正式上线版 · Flag 业务接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   GET  /api/flags              广场列表（可筛选）
 *   GET  /api/flags/my           我的 Flag
 *   GET  /api/flags/:id          Flag 详情
 *   POST /api/flags              发起一个 Flag
 *   POST /api/flags/:id/cancel   取消（仅筹备期）
 *   POST /api/flags/:id/checkin  打卡
 *   GET  /api/flags/:id/checkins 打卡历史
 *   GET  /api/config             前端要用的参数（周期 / 押金档位 / 规则常量）
 */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { ok, BizError, ERR, newId, normalizeWeight, todayStr, addDays } = require('../utils');
const R = require('../domain/rules');
const flagService = require('../services/flagService');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 前端参数配置（下单前先拉一次，避免前端写死规则）
 * ------------------------------------------------------------------------ */

router.get('/config', requireAuth, async (req, res, next) => {
  try {
    const user = await db.queryOne('SELECT * FROM user WHERE id = ?', [req.userId]);
    const score = Number(user.credit_score);
    const tierName = R.creditTierOf(score);
    const rule = R.CREDIT_TIER_RULES[tierName];

  const periods = Object.keys(R.PERIODS).map(Number).map(d => {
    const p = R.PERIODS[d];
    const free = R.depositRequired(user.flags_created, d);
    return {
      days: d,
      totalDays: p.totalDays,
      judgeCount: p.judgeCount,
      breakLimit: p.breakLimit,
      nodeDays: p.nodeDays,
      nodeNames: R.nodeNames(d),
      depositMin: p.depositMin,
      depositMax: p.depositMax,
      depositOptions: p.depositOptions,
      /* ⚠️【档位列表由后端统一算】—— 前端不再自己拼 0 元。
       *   「0 元要不要出现」是规则（看 flags_created），
       *   前端拿不到可靠的实时值，所以由这里下发。 */
      amountOptions: R.depositOptionsFor(user.flags_created, d, score).map(function (o) {
        return {
          amount: o.amount,
          disabled: o.disabled,
          disabledReason: o.disabledReason,
        };
      }),
      allowed: rule.periods.includes(d),
      free: free.free,
      depositRequired: free.amount,
      disabledReason: rule.periods.includes(d)
        ? ''
        : `信用分 ${score}（${tierName}）不能立 ${d} 天的 Flag`,
    };
  });

    res.json(ok({
      periods,
      credit: {
        score,
        tier: tierName,
        depositMax: rule.depositMax,
        failRate: rule.failRate,
        allowedPeriods: rule.periods,
      },
      /* 【内测阶段】押金总开关 —— 前端据此决定「确认并支付」点下去弹什么 */
      depositEnabled: config.deposit.enabled,
      /* ⚠️ 2026-12-02：今日打卡词
       *   打卡页要显示「今天要写哪个词」。
       *   这里【按自然日】算出来给前端 —— 所有人当天拿到同一个词。
       *
       *   ⚠️ 为什么放在 /config 而不是新开一个接口：
       *   App 启动 + 每次 onShow 都会拉一次 /config 并缓存到本地 storage，
       *   所以「每天只拿一次」这个需求天然满足，不需要前端额外发请求。
       *
       *   ⚠️ 这个值只是【显示用】—— 真正用于 AI 比对的词由服务端自己算
       *   （checkin.random_word，懒生成时写入并落库），前端传什么都不影响判定。 */
      todayWord: R.checkinWordForDate(todayStr()),
      todayDate: todayStr(),
      constants: {
        prepHours: 24,
        makeupWindowHours: R.MAKEUP_WINDOW_HOURS,
        maxExtraPhotos: R.MAX_EXTRA_PHOTOS,
        checkinNoteMax: R.CHECKIN_NOTE_MAX,
        witnessMaxConcurrent: 3,
        witnessApplyMaxFlags: 3,
        recruitWindowHours: 24,
        inviteTtlHours: 48,
        /* ⚠️【见证席总人数上限】—— 前端各处显示的「坑位总数」都用它。
         *   之前前端是各写各的硬编码（首页 5 / 立据页 4 / 招募页 10），
         *   跟后端（5）也对不上 —— 现在统一从这里取，一处定义全局生效。
         *   —— 拿不到时前端兜底成 10（跟后端默认值一致）。 */
        witnessMax: R.WITNESS_MAX,
        tierFactor: R.TIER_FACTOR,
        creditRange: { min: R.CREDIT.min, max: R.CREDIT.max, initial: R.CREDIT.initial },
      },
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 广场列表
 * ------------------------------------------------------------------------ */

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const { status, sort = 'new', page = 1, size = 20, keyword, view } = req.query;
    const where = [];
    const params = [];

    if (status) {
      const list = String(status).split(',');
      where.push(`f.status IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    }
    if (keyword) {
      where.push('(f.title LIKE ? OR f.reason LIKE ?)');
      params.push(`%${keyword}%`, `%${keyword}%`);
    }

    /* ---- 周期筛选（demo 的 filterPanel: 7/14/30/90 天）---- */
    if (req.query.days && req.query.days !== 'all') {
      where.push('f.period_days = ?');
      params.push(Number(req.query.days));
    }

    /* ---- 档位筛选（demo 的 filterPanel: T0~T3）---- */
    if (req.query.tier && req.query.tier !== 'all') {
      where.push('f.tier = ?');
      params.push(String(req.query.tier));
    }

    /* ---- 视图筛选（demo: 推荐 / 关注的人 / 招募中）----
     * ⚠️「关注的人」按【发起人】过滤，不是按「我关注了这个局」——
     *   关注是人级关系（见需求规格 R2.14），关注了谁就能看到他的所有局。
     *   数据库里没有 follow 表（第一版没做），
     *   所以这里先按「登录用户关注的人」取；没登录就退化成不过滤。 */
    const v = String(view || 'rec');
    if (v === 'follow' && req.userId) {
      const followed = await db.query(
        'SELECT to_user FROM follow WHERE from_user = ?',
        [req.userId]
      );
      if (!followed.length) {
        /* 一个都没关注 → 直接返回空，别把所有局都拉出来 */
        res.json(ok({ total: 0, page: Number(page) || 1, list: [] }));
        return;
      }
      where.push(`f.user_id IN (${followed.map(() => '?').join(',')})`);
      followed.forEach(f => params.push(f.to_user));
    } else if (v === 'recruit') {
      /* 「招募中」= 正在公开招见证席的局 */
      where.push(`f.id IN (
        SELECT r.flag_id FROM recruit r
        WHERE r.status = 'open' AND r.deadline_at > NOW()
      )`);
      /* ⚠️【自己不能报名自己发布的召集令】
       *   demo 的规则（state.js 的 recruitingFlags）：
       *   「我自己发起的局不在这里（我是发起人，不是来当见证席的）。」
       *   —— 发起人的局不在广场「招募中」里出现。 */
      if (req.userId) {
        where.push('f.user_id <> ?');
        params.push(req.userId);
      }
    }

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const orderSql = sort === 'hot' ? 'ORDER BY f.watch_count DESC, f.like_count DESC'
      : sort === 'tier' ? "ORDER BY FIELD(f.tier,'T3','T2','T1','T0'), f.created_at DESC"
      : 'ORDER BY f.created_at DESC';

    const limit = Math.min(Number(size) || 20, 50);
    const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

    const rows = await db.query(
      `SELECT f.*, u.nickname, u.avatar_url,
              (SELECT COUNT(*) FROM flag_witness fw WHERE fw.flag_id = f.id AND fw.status = 'accepted') AS witness_count,
              (SELECT COUNT(*) FROM flag_witness fw WHERE fw.flag_id = f.id AND fw.status = 'accepted' AND fw.user_id = ?) AS my_witness,
              (SELECT COUNT(*) FROM supervise s WHERE s.flag_id = f.id AND s.user_id = ?) AS my_supervise,
              (SELECT COUNT(*) FROM \`like\` l WHERE l.flag_id = f.id AND l.user_id = ?) AS my_like,
              (SELECT COUNT(*) FROM follow fo WHERE fo.to_user = f.user_id AND fo.from_user = ?) AS my_follow,
              (SELECT cp.photo_url FROM checkin_photo cp
                 JOIN checkin c ON c.id = cp.checkin_id
                WHERE c.flag_id = f.id
                ORDER BY cp.is_cover DESC, c.day_index DESC, cp.slot ASC LIMIT 1) AS cover_photo,
              (SELECT c.photo_url FROM checkin c
                WHERE c.flag_id = f.id AND c.photo_url <> ''
                ORDER BY c.day_index DESC LIMIT 1) AS cover_main,
              (SELECT r.id FROM recruit r
                WHERE r.flag_id = f.id AND r.status = 'open' AND r.deadline_at > NOW()
                ORDER BY r.created_at DESC LIMIT 1) AS recruit_id,
              (SELECT r.slots FROM recruit r
                WHERE r.flag_id = f.id AND r.status = 'open' AND r.deadline_at > NOW()
                ORDER BY r.created_at DESC LIMIT 1) AS recruit_slots,
              (SELECT r.deadline_at FROM recruit r
                WHERE r.flag_id = f.id AND r.status = 'open' AND r.deadline_at > NOW()
                ORDER BY r.created_at DESC LIMIT 1) AS recruit_deadline,
              (SELECT COUNT(*) FROM recruit_applicant ra
                JOIN recruit r2 ON r2.id = ra.recruit_id
                WHERE r2.flag_id = f.id AND r2.status = 'open' AND ra.user_id = ? AND ra.status <> 'declined'
                LIMIT 1) AS my_applied
         FROM flag f JOIN user u ON u.id = f.user_id
         ${whereSql}
         ${orderSql}
         LIMIT ${limit} OFFSET ${offset}`,
      [
        req.userId || '', req.userId || '', req.userId || '', req.userId || '',
        req.userId || '',
        ...params,
      ]
    );

    const total = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag f ${whereSql}`,
      params
    );

    res.json(ok({
      total: Number(total.c) || 0,
      page: Number(page) || 1,
      view: v,
      list: rows.map(f => {
        /* ---- 封面图 ----
         * demo 的 feed-card 有一张 3:4 的竖版封面（视觉主体）。
         * 优先用补充照片（生活照），没有就退回打卡主图，都沒有就用「体重箭头」占位。 */
        const cover = f.cover_photo || f.cover_main || '';

        /* ---- 剩余天数 ---- */
        const totalDays = f.period_days;
        const left = Math.max(0, totalDays - (f.checked_days || 0));

        return {
          id: f.id,
          title: f.title,
          reason: f.reason,
          user: { id: f.user_id, name: f.nickname, avatar: f.avatar_url },
          startWeight: Number(f.start_weight),
          curWeight: normalizeWeight(f.cur_weight),
          targetWeight: Number(f.target_weight),
          days: f.period_days,
          startDate: f.start_date,
          endDate: f.end_date,
          status: f.status,
          /* ---- 状态文案（对齐 demo 的 statusPill）----
           * demo 的映射：
           *   running 进行中 / broken 已断卡 / ending 即将结算
           *   failed 亏了 / success 挣了 / prep 筹备中
           * 数据库的 status 枚举是 prep/running/settling/success/failed/cancelled，
           * 跟 demo 不是一套 —— 这里做一次翻译。 */
          statusText: ({
            prep: '筹备中',
            running: '进行中',
            settling: '即将结算',
            success: '挣了',
            failed: '亏了',
            cancelled: '已取消',
          })[f.status] || f.status,
          /* ⚠️【筹备期按当前已接受人数实时算档位】
           *   跟 /flags/my、/flags/:id 同一个口径 ——
           *   名单在变的时候，flag.tier 那列可能是旧的。
           *   （SQL 里已经查了 witness_count，这里直接用。） */
          tier: f.status === 'prep'
            ? R.tierByAttendance(Number(f.witness_count) || 0)
            : (f.tier || 'T0'),
          deposit: Number(f.deposit_paid || f.deposit_amount),
          depositPaid: Number(f.deposit_paid || f.deposit_amount),
          isZeroDeposit: !(Number(f.deposit_paid || f.deposit_amount) > 0),
          checkedDays: f.checked_days,
          totalDays: totalDays,
          leftDays: left,
          streak: f.streak,
          breaks: f.breaks,
          breakLimit: f.break_limit,
          watchCount: f.watch_count,
          supervisorCount: f.watch_count,
          likeCount: f.like_count,
          witnessCount: Number(f.witness_count) || 0,
          cover: cover,
          /* ---- 招募信息（「招募中」视图用）---- */
          recruiting: !!f.recruit_id,
          recruitId: f.recruit_id || '',
          recruitSlots: Number(f.recruit_slots) || 0,
          recruitDeadline: f.recruit_deadline,
          myApplied: Number(f.my_applied) > 0,
          /* ---- 「我」跟这局的关系 ---- */
          myLike: Number(f.my_like) > 0,
          mySupervise: Number(f.my_supervise) > 0,
          myFollow: Number(f.my_follow) > 0,
          myWitness: Number(f.my_witness) > 0,
          createdAt: f.created_at,
        };
      }),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 我的 Flag
 * ------------------------------------------------------------------------ */

router.get('/my', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT f.*, u.nickname, u.avatar_url,
              (SELECT COUNT(*) FROM flag_witness fw WHERE fw.flag_id = f.id AND fw.status = 'accepted') AS witness_count
         FROM flag f JOIN user u ON u.id = f.user_id
        WHERE f.user_id = ?
        ORDER BY f.created_at DESC`,
      [req.userId]
    );

    /* ---- 【只读补充】今天是否已打卡（首页「今天已打卡 / 今天还没打卡」两态用）----
     * ⚠️ 纯查询，不写库、不碰押金、不碰状态机。
     *   口径跟 flagService.getFlag 里的 dayNow 完全一致：
     *     dayNow    = R.dayIndexOf(period_days, start_date) —— 今天是第几天
     *     todayDone = 存在 day_index = dayNow 且 status = 'ok' 的打卡记录
     *   （只有 AI 判定「通过」的记录才算打卡成功，跟 checked_days 的口径一样。）
     * ⚠️ 一次查完所有局的 ok 打卡，内存里再按 day_index 匹配 —— 避免一局一次查询。 */
    const okCheckins = rows.length
      ? await db.query(
          `SELECT flag_id, day_index FROM checkin
            WHERE flag_id IN (${rows.map(() => '?').join(',')})
              AND status = 'ok'`,
          rows.map(f => f.id)
        )
      : [];
    const okSet = new Set(okCheckins.map(c => c.flag_id + '#' + Number(c.day_index)));

    /* ---- 【只读补充】今天这个节点的见证情况（首页「见证条」用）----
     * ⚠️ 2026-12-02 口径调整
     *   首页除了「今天已打卡 / 今天还没打卡」，还要单独显示一块【见证条】——
     *   打卡是用户自己的动作，见证是别人的动作，两件事不该揉进同一句文案。
     *
     * 【为什么需要它】
     *   打卡成立（checkin.status='ok'）是【AI 判物证】时写下的，
     *   跟见证席没关系 —— 所以「今天已打卡」不代表「有人见证了」。
     *   见证席的投票是另一条线、异步的（48 小时窗口）。
     *   首页不显示这个，用户就不知道「我这天的打卡还没被确认」。
     *
     * ⚠️ 纯查询，不写库、不碰押金、不碰信用分、不碰状态机、不碰结算。
     *
     * 【口径】
     *   · 只有【今天正好是节点日】才有见证条（普通打卡日没有见证环节）
     *   · judged    = 这一节点已经有几个见证席投过票
     *   · outcome   = 聚合结论（pass / cheat / doubt / none）
     *   · deadlineAt= 判定窗口截止（毫秒时间戳），前端算「还剩多久」
     *
     * ⚠️ 一次查完所有局的判定，内存里按 flag_id + node_index 匹配 —— 避免 N+1。 */
    const allVerdicts = rows.length
      ? await db.query(
          `SELECT flag_id, node_index, decision FROM verdict
            WHERE flag_id IN (${rows.map(() => '?').join(',')})`,
          rows.map(f => f.id)
        )
      : [];

    /* flag_id → (node_index → 该节点的票) */
    const verdictsByFlag = new Map();
    allVerdicts.forEach(function (v) {
      if (!verdictsByFlag.has(v.flag_id)) verdictsByFlag.set(v.flag_id, []);
      verdictsByFlag.get(v.flag_id).push(v);
    });

    res.json(ok({
      list: rows.map(f => {
        /* 今天是第几天（0 = 还没开始，周期+1 = 已结束）*/
        const dayNow = R.dayIndexOf(f.period_days, f.start_date);

        /* ---- 见证条：今天这个节点的见证情况 ---- */
        const period = R.PERIODS[f.period_days];
        const nodeIdx = period ? period.nodeDays.indexOf(dayNow) : -1;
        let todayWitness = null;
        if (nodeIdx >= 0) {
          const nodeIndex = nodeIdx + 1;
          const nv = (verdictsByFlag.get(f.id) || []).filter(v => Number(v.node_index) === nodeIndex);
          const agg = R.aggregateVerdict(nv);
          const nodeDate = addDays(f.start_date, dayNow - 1);
          todayWitness = {
            /* 节点名（首次打卡 / 中期称重 / …）*/
            nodeName: R.nodeNames(f.period_days)[nodeIdx],
            /* 已判定人数 / 应判人数 */
            judged: agg.total,
            shouldJudge: period.judgeCount,
            /* 聚合结论：pass / cheat / doubt / none */
            outcome: agg.outcome,
            /* 各状态的票数（前端按结论选文案）*/
            pass: agg.pass,
            doubt: agg.doubt,
            cheat: agg.cheatVotes,
            /* 判定窗口截止（毫秒时间戳）*/
            deadlineAt: R.judgeDeadlineMs(nodeDate),
            /* 节点日（YYYY-MM-DD）*/
            nodeDate,
          };
        }

        return {
          id: f.id,
          title: f.title,
          reason: f.reason,
          user: { id: f.user_id, name: f.nickname, avatar: f.avatar_url },
          startWeight: Number(f.start_weight),
          curWeight: normalizeWeight(f.cur_weight),
          targetWeight: Number(f.target_weight),
          days: f.period_days,
          startDate: f.start_date,
          endDate: f.end_date,
          status: f.status,
          /* ⚠️【档位：筹备期按当前已接受人数实时算】
           *   witness_count 就是「已接受的见证席人数」，
           *   筹备期里名单还在变，flag.tier 那列可能是旧的。
           *   —— 读时算，永远跟实际人数一致。
           *   其它状态（名单已冻结）用 flag.tier 存的，
           *   那是结算口径（只降不升）。 */
          tier: f.status === 'prep'
            ? R.tierByAttendance(Number(f.witness_count) || 0)
            : (f.tier || 'T0'),
          /* 档位展示名 —— 首页「当前档位」那一格显示的是它。
           * ⚠️ 纯展示字段，不影响任何计算（系数在后端 rules.js 里）。 */
          tierName: R.tierNameOf(
            f.status === 'prep'
              ? R.tierByAttendance(Number(f.witness_count) || 0)
              : (f.tier || 'T0')
          ),
          deposit: Number(f.deposit_amount),
          depositStatus: f.deposit_status,
          checkedDays: f.checked_days,
          totalDays: f.period_days,
          streak: f.streak,
          breaks: f.breaks,
          breakLimit: f.break_limit,
          /* 筹备期截止时刻 —— 首页的 24 小时倒计时要用它。
           * ⚠️ 必须给【毫秒时间戳】（小程序里要自己递减，不能只给秒数）。
           *    prep_end_at 是 DATETIME，转成 Date 再取毫秒。
           *    已经是数字（后端有些地方直接给时间戳）就原样用。 */
          prepEndAt: f.prep_end_at ? new Date(f.prep_end_at).getTime() : 0,
          /* 距离筹备期结束还剩多少秒 —— 兜底用（万一客户端时区/时间戳不对） */
          prepRemainSec: f.prep_end_at
            ? Math.max(0, Math.floor((new Date(f.prep_end_at).getTime() - Date.now()) / 1000))
            : 0,
          watchCount: f.watch_count,
          likeCount: f.like_count,
          witnessCount: Number(f.witness_count) || 0,
          createdAt: f.created_at,
          /* ---- 【只读】今天是第几天 / 今天是否已打卡 ----
           * ⚠️ 这两个字段只用于首页那张卡的文案，不参与任何计算。
           *   押金、状态机、结算口径一概不动。 */
          dayNow: dayNow,
          todayDone: dayNow > 0 && okSet.has(f.id + '#' + dayNow),
          /* ⚠️【只读】今天这个节点的见证情况（首页「见证条」用）
           * ⚠️ 普通打卡日 = null（没有见证环节，前端不显示见证条）。
           *   不参与任何计算 —— 押金、状态机、结算口径一概不动。 */
          todayWitness: todayWitness,
        };
      }),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 发起
 * ------------------------------------------------------------------------ */

router.post('/', requireAuth, async (req, res, next) => {
  try {
    const { title, reason, startWeight, targetWeight, periodDays, depositAmount } = req.body || {};
    const flag = await flagService.createFlag({
      userId: req.userId,
      title, reason,
      startWeight: Number(startWeight),
      targetWeight: Number(targetWeight),
      periodDays: Number(periodDays),
      depositAmount: Number(depositAmount) || 0,
    });
    res.json(ok(flag, '立好了'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 详情
 * ------------------------------------------------------------------------ */

router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const flag = await flagService.getFlag(req.params.id, req.userId || null);
    res.json(ok(flag));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 取消
 * ------------------------------------------------------------------------ */

router.post('/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const r = await flagService.cancelFlag(req.userId, req.params.id);
    res.json(ok(r, '已取消'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 打卡
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-02：这个接口改成 multipart 直传】
 *   原来：前端先 POST /api/upload/photo 拿到公网 URL，再 POST 这个接口带 URL。
 *   现在：wx.uploadFile 直接把打卡照【连同表单字段】一次性传上来。
 *
 * 【为什么这么改】
 *   ① 【先判后传】—— 照片先在服务器内存里判 AI，判定【通过】才上传 COS。
 *      这样不合格的照片永远不会留在 COS 里（原来失败的、糊的照片全都永久公开）。
 *   ② 不用给方舟喂公网可访问的地址 —— 判定前照片还不是公开的。
 *   ③ 少一次 HTTP 往返。
 *
 * 【⚠️ multipart 的坑】
 *   表单字段全是【字符串】—— dayIndex 是 "3" 不是 3，必须自己 Number()。
 *
 * 【两种调用方式都支持】
 *   · multipart + shot 文件 → 新路径（小程序）
 *   · JSON + photoUrl       → 兼容路径（开发工具面板）
 * ------------------------------------------------------------------------ */

const multer = require('multer');
const checkinUpload = multer({
  storage: multer.memoryStorage(),   /* 整张留在内存里，不落磁盘 */
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    const okTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (okTypes.indexOf(file.mimetype) >= 0) {
      cb(null, true);
    } else {
      cb(new BizError(ERR.PARAM, '只支持 jpg / png / webp 格式的图片'));
    }
  },
});

router.post('/:id/checkin', requireAuth, checkinUpload.single('shot'), async (req, res, next) => {
  try {
    const body = req.body || {};

    /* ⚠️ 补充照片是 JSON 数组，multipart 里只能传字符串 → 这里解一下 */
    let photos = body.photos;
    if (typeof photos === 'string') {
      try {
        photos = JSON.parse(photos);
      } catch (e) {
        photos = [];
      }
    }
    if (!Array.isArray(photos)) photos = [];

    const r = await flagService.submitCheckin({
      userId: req.userId,
      flagId: req.params.id,
      dayIndex: Number(body.dayIndex),
      weight: body.weight === undefined ? NaN : Number(body.weight),
      handwrite: body.handwrite,
      photoUrl: body.photoUrl || '',
      photoBuffer: req.file ? req.file.buffer : null,
      photoExt: req.file ? (req.file.originalname || 'x.jpg').split('.').pop() : '',
      note: body.note,
      photos,
    });

    /* ⚠️ 返回 code=0 + data.ok —— 不用新的 HTTP 状态码。
     *   原因：前端 api.js 的 handleBizError 会把「业务错误码」统一弹 toast，
     *   如果这里用 HTTP 400 携带 issues，前端会把它当「系统错误」处理，
     *   用户看到的就是一句干巴巴的「参数错误」而不是「照片哪里不对」。 */
    if (r.ok === false) {
      res.json(ok(r, r.message || '照片有点问题，请重拍'));
      return;
    }
    res.json(ok(r, '打卡成功'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 打卡历史
 * ------------------------------------------------------------------------ */

router.get('/:id/checkins', optionalAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT day_index, check_date, weight, handwrite, random_word, note, photo_url, status, is_makeup, is_node_day, ai_verdict
         FROM checkin WHERE flag_id = ? ORDER BY day_index ASC`,
      [req.params.id]
    );
    /* 补充照片（生活照）：按打卡日分组 */
    const photoRows = await db.query(
      `SELECT cp.slot, cp.photo_url, cp.is_cover, c.day_index
         FROM checkin_photo cp JOIN checkin c ON c.id = cp.checkin_id
        WHERE c.flag_id = ?
        ORDER BY cp.slot ASC`,
      [req.params.id]
    );
    const photosByDay = new Map();
    photoRows.forEach(p => {
      if (!photosByDay.has(p.day_index)) photosByDay.set(p.day_index, []);
      photosByDay.get(p.day_index).push({
        slot: p.slot,
        url: p.photo_url,
        isCover: !!p.is_cover,
      });
    });

    res.json(ok({
      list: rows.map(c => ({
        day: c.day_index,
        date: c.check_date,
        weight: normalizeWeight(c.weight),
        handwrite: c.handwrite,
        randomWord: c.random_word || '',
        note: c.note || '',
        photoUrl: c.photo_url,
        status: c.status,
        isMakeup: !!c.is_makeup,
        isNodeDay: !!c.is_node_day,
        aiVerdict: c.ai_verdict,
        photos: photosByDay.get(c.day_index) || [],
      })),
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 「立据」凭证
 * ---------------------------------------------------------------------------
 * ⚠️ demo 的 PAGES.credDetail 是一张橙色的凭证卡：
 *     编号 / 发起人 / 目标 / 见证席 / 监督席 / 押金 / 打卡词 / 时间戳 / 扫码见证
 *   —— 正式版这些字段全部从数据库拼出来，不写死。
 *
 *   ⚠️ 路由顺序要注意
 *     这条必须排在 router.get('/:id') **之前** ——
 *     否则「/:id」会先把 'xxx/voucher' 里的 'xxx' 当成 id 吃掉，
 *     匹配不到再往下走（Express 按注册顺序匹配）。
 * ------------------------------------------------------------------------ */
router.get('/:id/voucher', optionalAuth, async (req, res, next) => {
  try {
    const f = await db.queryOne(
      `SELECT f.*, u.nickname, u.avatar_url
         FROM flag f JOIN user u ON u.id = f.user_id
        WHERE f.id = ?`,
      [req.params.id]
    );
    if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');

    /* 见证席名单 */
    const witnesses = await db.query(
      `SELECT u.nickname, u.avatar_url, fw.status
         FROM flag_witness fw JOIN user u ON u.id = fw.user_id
        WHERE fw.flag_id = ? AND fw.status = 'accepted'
        ORDER BY fw.invited_at ASC`,
      [req.params.id]
    );

    /* 监督席人数 */
    const sup = await db.queryOne(
      'SELECT COUNT(*) AS c FROM supervise WHERE flag_id = ?',
      [req.params.id]
    );

    /* 押金档位说明：区间（demo: 500（30 天 · 区间 500–2000））
     * —— 区间来自周期配置（PERIODS[days].depositMin/Max），
     *    不是信用分档 —— 信用分决定的是「你最多能押多少」，
     *    周期决定的是「这一档位本身的区间」。 */
    const period = R.PERIODS[f.period_days] || {};
    const deposit = Number(f.deposit_paid) || Number(f.deposit_amount) || 0;
    const depMin = period.depositMin || 0;
    const depMax = period.depositMax || 0;

    /* 打卡词：取第一次打卡用的那个词（打卡时写在纸上的那一个） */
    const firstCheckin = await db.queryOne(
      `SELECT random_word FROM checkin
        WHERE flag_id = ? AND random_word IS NOT NULL AND random_word <> ''
        ORDER BY day_index ASC LIMIT 1`,
      [req.params.id]
    );

    res.json(ok({
      id: f.id,
      /* 编号：拿 flag id 的前 6 位大写 —— 稳定、可复刻、可念出来 */
      no: ('立据 · 编号 ' + String(f.id).replace(/-/g, '').slice(0, 6).toUpperCase()),
      owner: {
        id: f.user_id,
        name: f.nickname,
        avatar: f.avatar_url,
      },
      goal: {
        title: f.title,
        startWeight: Number(f.start_weight),
        targetWeight: Number(f.target_weight),
        days: f.period_days,
      },
      witnesses: witnesses.map(function (w) {
        return { name: w.nickname, avatar: w.avatar_url };
      }),
      supervisorCount: sup ? Number(sup.c) : 0,
      deposit: deposit,
      depositRange: depMax > depMin ? (depMin + '–' + depMax) : String(depMin),
      randomWord: firstCheckin ? firstCheckin.random_word : '',
      lockedAt: f.created_at,
      status: f.status,
      outcome: f.status === 'success' ? '挣了' : (f.status === 'failed' ? '亏了' : '进行中'),
    }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
