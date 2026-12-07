/**
 * 亏了 · 正式上线版 · Flag 业务接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   GET  /api/flags              广场列表（可筛选）
 *   GET  /api/flags/my           我的 Flag
 *   GET  /api/flags/:id          Flag 详情
 *   POST /api/flags              发起一个 Flag
 *   POST /api/flags/:id/cancel   取消（筹备中 / 进行中；按失败比例扣押金）
 *   POST /api/flags/:id/end-prep 提前结束筹备期（仅发起人 · 仅筹备期）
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
const flagPhase = require('../services/flagPhase');
const settleSchedule = require('../services/settleSchedule');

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
      /* 「招募中」= 正在公开招见证席的局
       *   ⚠️ 2026-12-07：只有筹备期的局才算招募中；不再看 24 小时截止时间。 */
      where.push(`f.status = 'prep'`);
      where.push(`f.id IN (
        SELECT r.flag_id FROM recruit r
        WHERE r.status = 'open'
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

    /* ---- 已结束的局：结算3 天后不再出现在广场（2026-12-04）----
     * 【为什么】
     *   广场是「当下正在发生的事」，不是历史档案馆。
     *   之前已结束的局永远不会消失 —— 每天都有新局结束，
     *   广场会越来越拥挤，真正在进行的局被挤到后面。
     *
     * 【数据不删】
     *   这里只是【不展示】，数据全在：
     *     · 详情页链接照常能打开
     *     · 能从【个人页 → Ta 的 Flag】里找到（那个接口没加这个过滤）
     *
     * 【为什么用 settled_at 而不是 created_at】
     *   「结束 3 天后」= 结算后 3 天，不是发起后 3 天。
     *   ⚠️ settled_at 可能为 NULL（极老的数据）——
     *     那就不过滤（宁多不少）。
     *
     * 【为什么 cancelled 也要算】
     *   它也是终态，cancelFlag 里写了 settled_at = NOW()。
     */
    where.push(`NOT (
      f.status IN ('success','failed','cancelled')
      AND f.settled_at IS NOT NULL
      AND f.settled_at < DATE_SUB(NOW(), INTERVAL 3 DAY)
    )`);

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    /* ⚠️ 2026-12-04：三种排序【统一】把进行中的局排在前面。
     *   为什么要加：
     *     · 默认「推荐」按创建时间排 —— 刚结束的局会顶到前排，
     *       但它已经没什么可看的了；
     *     · 「热门」按围观数排 —— 老局的围观数天然更高，
     *       不加这层的话热门榜会被一堆死局占满；
     *     · 「档位」同理。
     *   —— 进行中的局排在前面，正在发生的事优先。
     *   （广场已经看不到超过 3 天的老局，但 3 天内的仍会跟进行中的混排。） */
    const runningFirst = "(f.status IN ('prep','running','settling')) DESC, ";
    /* ⚠️ 2026-12-07：「招募中」页按【最新动态】倒序
     *   动态 = 最近一次发布招募 / 最近一个新报名 / 最近一次打卡 —— 取最新的那个时间。
     *   COALESCE 兜底成局创建时间，避免某一项为 NULL 时 GREATEST 整个变 NULL。
     *   只对 view=recruit 生效，推荐 / 关注的人排序不变。 */
    const activitySql = `GREATEST(
        COALESCE((SELECT MAX(r.created_at) FROM recruit r WHERE r.flag_id = f.id), f.created_at),
        COALESCE((SELECT MAX(ra.created_at) FROM recruit_applicant ra
                    JOIN recruit r3 ON r3.id = ra.recruit_id WHERE r3.flag_id = f.id), f.created_at),
        COALESCE((SELECT MAX(c.updated_at) FROM checkin c WHERE c.flag_id = f.id), f.created_at),
        f.created_at
      )`;
    const orderSql = v === 'recruit'
      ? 'ORDER BY ' + activitySql + ' DESC, f.created_at DESC'
      : sort === 'hot'
      ? 'ORDER BY ' + runningFirst + 'f.watch_count DESC, f.like_count DESC'
      : sort === 'tier'
        ? 'ORDER BY ' + runningFirst + "FIELD(f.tier,'T3','T2','T1','T0'), f.created_at DESC"
        : 'ORDER BY ' + runningFirst + 'f.created_at DESC';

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
                WHERE r.flag_id = f.id AND r.status = 'open' AND f.status = 'prep'
                ORDER BY r.created_at DESC LIMIT 1) AS recruit_id,
              (SELECT r.slots FROM recruit r
                WHERE r.flag_id = f.id AND r.status = 'open' AND f.status = 'prep'
                ORDER BY r.created_at DESC LIMIT 1) AS recruit_slots,
              (SELECT COUNT(*) FROM checkin ck9
                WHERE ck9.flag_id = f.id AND ck9.day_index = f.period_days AND ck9.status = 'ok') AS last_ok,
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
          /* 2026-12-07：最后一天已打卡通过 → 「待结算」（数据库仍是 running；
           *   settling 是结算过程中的瞬时态，也统一叫待结算） */
          waitingSettle: f.status === 'settling' || (f.status === 'running' && Number(f.last_ok) > 0),
          statusText: (f.status === 'settling' || (f.status === 'running' && Number(f.last_ok) > 0))
            ? '待结算'
            : ({
              prep: '筹备中',
              running: '进行中',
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

    /* ---- 【只读补充】各节点「打没打卡」（见证条用）----
     * ⚠️ 2026-12-03 新增
     *   见证条 = 「这个节点已经被见证了吗」。
     *   【前提是这个节点打卡了】—— 没打卡就没有物证，
     *   见证席无凭可判，用户看到「待见证」也是空的。
     *
     *   ⚠️ 为什么不能只靠 okCheckins：
     *     okCheckins 只查了 status='ok'，
     *     但 status='pending'（AI 还在判）也是【打过卡】的 ——
     *     那种情况也该显示见证条（打卡照已经传上去了）。
     *
     *   口径跟 routes/witness.js 的节点状态完全对齐。
     *   ⚠️ checkin.status 的 ENUM 只有三个值（见 migrations/001_init.sql）：
     *     'pending'（待审） / 'ok'（通过） / 'rejected'（驳回）
     *   所以：
     *     · status='ok' 或 'pending' → 打卡成立，等人见证 → 【显示】
     *     · status='rejected'          → 打卡本身没过     → 【不显示】
     *     · 没有记录                    → 还没打卡         → 【不显示】
     *
     * ⚠️ 一次查完所有局的打卡，内存里再按 flag_id + day_index 匹配 —— 避免 N+1。 */
    const allCheckins = rows.length
      ? await db.query(
          `SELECT id, flag_id, day_index, status, passed_at FROM checkin
            WHERE flag_id IN (${rows.map(() => '?').join(',')})`,
          rows.map(f => f.id)
        )
      : [];

    /* ---- 【2026-12-07】「待结算」+「能不能立新局」----
     *   最后一天（第 period_days 天）打卡通过 AI → 待结算（定义见 services/flagPhase.js）。
     *   allCheckins 已经把这批局的打卡全查出来了，这里直接在内存里算，不多发 SQL。 */
    const lastOkSet = new Set();
    rows.forEach(function (f) {
      const hit = allCheckins.some(function (c) {
        return c.flag_id === f.id && Number(c.day_index) === Number(f.period_days) && c.status === 'ok';
      });
      if (hit) lastOkSet.add(f.id);
    });
    const blockingRow = rows.filter(function (f) {
      return flagPhase.blocksNewFlag(f, lastOkSet);
    })[0] || null;

    /* flag_id → Set(day_index) —— 只放「打卡成立」的（ok / pending）
     * ⚠️ 用白名单而不是黑名单 —— 将来 checkin.status 加了新枚举值，
     *    新的状态会自动被当成「没打卡」（不显示），这是安全的方向。 */
    /* ⚠️ 2026-12-07：只认 'ok'（AI 审核已通过）。
     *   见证倒计时「打卡审核通过才开始算」—— pending（还没打卡 / AI 还没判完）
     *   不能进入见证环节，否则会按节点日倒推出一个根本没开始的倒计时
     *   （比如筹备期一结束，起始称重的倒计时就出现了）。 */
    const CHECKIN_OK_STATUS = ['ok'];
    const checkedDaysByFlag = new Map();
    allCheckins.forEach(function (c) {
      if (CHECKIN_OK_STATUS.indexOf(c.status) < 0) return;
      if (!checkedDaysByFlag.has(c.flag_id)) checkedDaysByFlag.set(c.flag_id, new Set());
      checkedDaysByFlag.get(c.flag_id).add(Number(c.day_index));
    });

    /* flag_id + day_index → 打卡通过时刻
     * ⚠️ 2026-12-05：判定窗口的起算点改成「打卡通过的那一刻」。
     *   这里把 passed_at 一起查出来，见证条算截止时间时要用。
     *   老数据这一列是 NULL → 后面算截止时间会自动退回按节点日算。 */
    const passedAtByFlagDay = new Map();
    allCheckins.forEach(function (c) {
      if (!c.passed_at) return;
      passedAtByFlagDay.set(c.flag_id + '#' + Number(c.day_index), c.passed_at);
    });

    /* ---- 【2026-12-07】人工审核情况（首页弹窗 / 见证条要用）----
     *   flag_id#day_index → 打卡 id；打卡 id → 最近一次审核 {status, createdAt}。
     *   审核单元是「单条打卡」（services/auditQueue.js），24 小时内没处理就不再拦结算。 */
    const ckIdByFlagDay = new Map();
    allCheckins.forEach(function (c) {
      ckIdByFlagDay.set(c.flag_id + '#' + Number(c.day_index), c.id);
    });
    const auditByCheckin = new Map();
    if (allCheckins.length) {
      const auditRows = await db.query(
        `SELECT biz_id, status, created_at FROM audit
          WHERE biz_type = 'checkin' AND biz_id IN (${allCheckins.map(() => '?').join(',')})
          ORDER BY created_at ASC`,
        allCheckins.map(c => c.id)
      );
      (auditRows || []).forEach(function (a) {
        auditByCheckin.set(a.biz_id, {
          status: a.status,
          createdAt: new Date(a.created_at).getTime(),
        });
      });
    }

    /* ---- 【只读补充】首页四格的「收到申请 / 待接受」----
     * ⚠️ 2026-12-04 新增。纯查询，不写库、不碰押金、不碰状态机。
     *
     * 【两格的口径（发起人视角的两件不同事）】
     *   收到申请 = 别人报名进来的数
     *             → recruit_applicant.status = 'applied'
     *   待接受   = 我发出邀请还没回应的数
     *             → flag_witness.status = 'invited'
     *
     * 【为什么不重叠、为什么不去重】
     *   这两条是【不同表】上的【不同事】：
     *     · 报名是【对方主动】来投（recruit_applicant）
     *     · 邀请是【我主动】挑人（flag_witness）
     *   同一个人理论上可能两边都有（先报名、后被邀请），
     *   用户口径确认过：【两格独立计数，不去重】——
     *   数字就是数字，不做人工合并。
     *
     * ⚠️【只算「我的局」】
     *   pendingCount 用 flag_id IN (我的局) 过滤，
     *   所以【别人发给我、我还没回应的邀请】不会混进来 ——
     *   那一栏的语义是「我发出去的」，不是「我收到的」。
     *
     * ⚠️ 一次查完所有局的，内存里再按 flag_id 分组 —— 避免 N+1
     *    （跟上面 okCheckins / allCheckins 一个路子）。
     *
     * ⚠️【为什么这里单独查一遍 flag id，不直接用上面的 rows】
     *   上面那条主查询带了子查询
     *   `(SELECT COUNT(*) FROM flag_witness fw WHERE fw.flag_id = f.id ...)`，
     *   在真 MySQL 上没问题；
     *   但在【内存库测试替身】里，只要 SELECT 里出现 `COUNT(`，
     *   它就会走「聚合」分支、把整行替换成 { c: 数字 }，
     *   于是 `f.*` 的所有字段（包括 id）全部丢失 ——
     *   rows[0].id 会是 undefined。
     *   （这是替身既有的局限，不是这段代码写错了。）
     *   —— 而下面两个统计都要用 flag_id 做过滤，
     *      拿不到 id 就全都查不出来，计数永远是 0。
     *   所以这里【独立查一次】我的局 id：
     *     ① 真库上多一次很轻的查询（flag 表有 user_id 索引）
     *     ② 内存库上也能拿到正确的 id，测试才真的测得到东西 */
    const myFlagRows = await db.query(
      `SELECT id FROM flag WHERE user_id = ?`,
      [req.userId]
    );
    const myFlagIds = myFlagRows.map(function (f) { return f.id; });
    const myFlagIdIn = myFlagIds.map(() => '?').join(',');

    /* 收到申请：我的局下、还在「已报名」状态的人数
     *
     * ⚠️【为什么拆成两步，不用 JOIN】
     *   写成 `FROM recruit_applicant ra JOIN recruit r ON r.id = ra.recruit_id`
     *   在真 MySQL 上是对的，但在本项目的【内存库测试替身】里
     *   这个 JOIN 会返回空（它的 ON 条件匹配对
     *   「JOIN 表在左、主表在右」这种写法解析不了）。
     *   —— 结果就是测试跑出来的 applyCount 永远是 0，
     *      真库上却是对的，等于没有测试保护。
     *   所以拆成两步：
     *     ① 先按 flag_id 查这些局的召集令 id
     *     ② 再按 recruit_id 查报名的人
     *   两步都是简单单表查询，内存库和真库行为一致。 */
    const appliedRows = [];
    if (myFlagIds.length) {
      const recruitRows = await db.query(
        `SELECT id, flag_id FROM recruit WHERE flag_id IN (${myFlagIdIn})`,
        myFlagIds
      );
      const recruitIds = recruitRows.map(function (r) { return r.id; });
      if (recruitIds.length) {
        const raRows = await db.query(
          `SELECT user_id, recruit_id FROM recruit_applicant
            WHERE recruit_id IN (${recruitIds.map(() => '?').join(',')})
              AND status = 'applied'`,
          recruitIds
        );
        /* recruit_id → flag_id，用来归到对应的局 */
        const flagIdByRecruit = new Map();
        recruitRows.forEach(function (r) { flagIdByRecruit.set(r.id, r.flag_id); });
        raRows.forEach(function (ra) {
          appliedRows.push({
            flag_id: flagIdByRecruit.get(ra.recruit_id),
            user_id: ra.user_id,
          });
        });
      }
    }

    /* 待接受：我的局下、我发出去还没回应的邀请 */
    const invitedRows = myFlagIds.length
      ? await db.query(
          `SELECT fw.flag_id, fw.user_id
             FROM flag_witness fw
            WHERE fw.flag_id IN (${myFlagIdIn})
              AND fw.status = 'invited'`,
          myFlagIds
        )
      : [];

    /* flag_id → 计数 */
    const applyCountByFlag = new Map();
    appliedRows.forEach(function (a) {
      applyCountByFlag.set(a.flag_id, (applyCountByFlag.get(a.flag_id) || 0) + 1);
    });
    const pendingCountByFlag = new Map();
    invitedRows.forEach(function (a) {
      pendingCountByFlag.set(a.flag_id, (pendingCountByFlag.get(a.flag_id) || 0) + 1);
    });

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

    /* ---------------------------------------------------------------------------
     * 【只读补充】每个局「应判人数」= 已接受邀请的见证席人数
     * ---------------------------------------------------------------------------
     * ⚠️ 2026-12-05 修复：见证条里的 shouldJudge 原来填的是 period.judgeCount
     *   —— 那是【这个周期有几个判定节点】（7 天档恒等于 2），
     *   不是人数。所以「只有 1 个见证人」也显示「共 2 位」。
     *   跟 flagService.getFlag 的口径统一：应判人数 = 已接受邀请的见证席人数。
     *
     * 【排除发起人自己】
     *   发起人不能给自己盖章（POST /api/witness/verdict 明确拦了
     *   「不能判定自己的局」）。历史脏数据里发起人可能也在 flag_witness 名单里，
     *   算进去的话「应判 2」但实际最多只有 1 个人能投票 —— 又对不上。
     *
     * ⚠️ 一次查完所有局的，内存里再按 flag_id 分组 —— 避免 N+1
     *    （跟上面 allCheckins / allVerdicts 一个路子）。 */
    const allWitnesses = rows.length
      ? await db.query(
          `SELECT flag_id, user_id FROM flag_witness
            WHERE flag_id IN (${rows.map(() => '?').join(',')})
              AND status = 'accepted'`,
          rows.map(f => f.id)
        )
      : [];

    /* flag_id → 应判人数（已接受、且不是发起人自己） */
    const shouldJudgeByFlag = new Map();
    allWitnesses.forEach(function (w) {
      const owner = (rows.find(function (f) { return f.id === w.flag_id; }) || {}).user_id;
      if (owner && w.user_id === owner) return;
      shouldJudgeByFlag.set(w.flag_id, (shouldJudgeByFlag.get(w.flag_id) || 0) + 1);
    });

    /* ---- 【2026-12-07】待结算的「预计结算时间」+ 首页「转人工审核」弹窗数据 ---- */
    const settleCtx = await settleSchedule.loadContext(
      rows.filter(function (f) { return f.status === 'running' && lastOkSet.has(f.id); })
    );
    function reviewHintOf(f) {
      const period = R.PERIODS[f.period_days];
      if (!period) return null;
      const names = R.nodeNames(Number(f.period_days));
      for (let i = 0; i < period.nodeDays.length; i++) {
        const ckId = ckIdByFlagDay.get(f.id + '#' + period.nodeDays[i]);
        const au = ckId ? auditByCheckin.get(ckId) : null;
        if (!au || au.status !== 'pending') continue;
        /* 只有见证席有人判了「作弊」才弹（存疑 / 用户异议不弹）*/
        const cheatVotes = (verdictsByFlag.get(f.id) || []).filter(function (v) {
          return Number(v.node_index) === i + 1 && v.decision === 'cheat';
        });
        if (!cheatVotes.length) continue;
        return {
          key: ckId + ':' + au.createdAt,
          nodeName: names[i],
          nodeDay: period.nodeDays[i],
          createdAt: au.createdAt,
          deadlineAt: au.createdAt + settleSchedule.REVIEW_HOLD_HOURS * 3600000,
        };
      }
      return null;
    }

    res.json(ok({
      /* ⚠️ 2026-12-07：能不能立新局由后端说了算（小程序不再自己判断）
       *   挡住 = 筹备中，或进行中且最后一天还没打卡通过；
       *   最后一天通过后进入「待结算」，不再挡。 */
      canCreate: !blockingRow,
      createBlock: blockingRow
        ? {
          flagId: blockingRow.id,
          title: blockingRow.title,
          status: blockingRow.status,
          reason: flagPhase.blockReasonOf(blockingRow.status),
        }
        : null,
      list: rows.map(f => {
        /* 今天是第几天（0 = 还没开始，周期+1 = 已结束）*/
        const dayNow = R.dayIndexOf(f.period_days, f.start_date);

        /* ---- 见证条：这个局「当前最该让用户看见」的那个节点 ----
         * ⚠️ 2026-12-03 口径调整（重要）
         *   【原来】只认「今天正好是节点日」（nodeIdx = nodeDays.indexOf(dayNow)）。
         *   【问题 1】节点日之后还有 48 小时判定窗口，但见证条在节点日第二天就消失了：
         *     · 第 1 天节点 → 第 2 天开始，用户看不到「我这一天的打卡还没被确认」
         *     · 更糟的是，如果判了「作弊 / 存疑」这种坏结果，
         *       用户在节点日之后【永远看不到】 —— 这跟「坏消息必须让人看见」的口径冲突。
         *
         *   【问题 2】节点日一开始就显示见证条 —— 但用户还没打卡！
         *     节点日 = 第 N 天 00:00，判定窗口也是从那儿起算 48 小时，
         *     所以「第 1 天早上还没打卡」时见证条就冒出来了。
         *     这是错的：
         *       · 没打卡就没有物证，见证席无凭可判
         *       · 用户会困惑：「我还没打卡，怎么就要被见证了？」
         *       · 跟见证席面板不一致 —— 那边这种节点是 state='future'（还没到），不能判
         *
         *   【现在】找「最近一个活跃节点」，前提是【这个节点打卡了】：
         *     ⓿ 节点打卡了（status = ok / pending）—— 没打卡一律不显示
         *     ① 判定窗口还没关的节点   → 待见证（带倒计时），最重要
         *     ② 窗口刚关且有坏结果     → 保留显示（作弊 / 存疑必须让人看见）
         *     ③ 窗口刚关且结果是 pass   → 收起（好结果不用一直挂着）
         *     ④ 都不满足               → null（不显示）
         *   —— 判定窗口是【节点日 + 48 小时】，而节点日之间至少隔 1 天，
         *      所以同一时刻最多只有 1 个窗口未关，不会选错。
         *
         * ⚠️【还有一个边界：局已经结束了就不显示】
         *   7 天局的最后一个节点日是第 7 天，
         *   但它的判定窗口要到第 9 天才关 —— 跨过了局的结束时间。
         *   第 8 天局已经结算完了，这时候还显示「待见证」是错的。
         *   所以加一条：只有「局还在进行中」（dayNow <= 周期天数）才显示。
         *
         * ⚠️ 纯查询，不写库、不碰押金、不碰信用分、不碰状态机、不碰结算。 */
        const period = R.PERIODS[f.period_days];
        let todayWitness = null;
        /* dayNow > 周期天数 = 局已经结束（dayIndexOf 满了会返回 周期+1）*/
        /* 2026-12-07：待结算的局（最后一天已通过）虽然已经过了结束日，
         *   见证 / 人工审核可能还在进行（最迟 72 小时），所以也要显示。 */
        if (period && dayNow > 0 && (dayNow <= period.totalDays || lastOkSet.has(f.id))) {
          const nodeNames = R.nodeNames(f.period_days);
          /* 这个局哪些天「打卡成立」（ok / pending）*/
          const checkedDays = checkedDaysByFlag.get(f.id) || new Set();

          /* 候选节点 = 已经过去的节点日（节点日 <= 今天），从最近的往回列 */
          const passedIdx = [];
          period.nodeDays.forEach(function (day, i) {
            if (day <= dayNow) passedIdx.push(i);
          });

          /* ---- 选节点 ----
           * ⚠️【只看最近的那个节点，不往回找】
           *   往回找会出问题：14 天局第 8 天，节点 2（第 7 天）没打卡，
           *   节点 1（第 1 天）打卡了 —— 如果往回找，就会弹出
           *   「起始称重待见证」，但那个节点的窗口 5 天前就关了，
           *   用户看到的是一个早就该有结论的旧消息 —— 荒谬。
           *
           *   所以规则收紧成：只看【最近一个节点日】，
           *   再按它的状态决定显不显示。
           *   （未关的窗口同时只会有一个 —— 节点日之间至少隔 1 天，
           *     窗口只有 48 小时，不会重叠。） */
          let pickedIdx = -1;
          if (passedIdx.length > 0) {
            const idx = passedIdx[passedIdx.length - 1];
            const nodeDay = period.nodeDays[idx];
            const nodeDate = addDays(f.start_date, nodeDay - 1);
            const nv = (verdictsByFlag.get(f.id) || [])
              .filter(v => Number(v.node_index) === idx + 1);
            const agg = R.aggregateVerdict(nv);
            /* ⚠️ 2026-12-05：窗口起算点改成「打卡通过的那一刻」
             *   原来是从「节点日 00:00」起算 —— 晚上打卡的人只剩 1 小时。
             *   passed_at 为 NULL（老数据）→ 自动退回按节点日算，历史不变。 */
            const nodePassedAt = passedAtByFlagDay.get(f.id + '#' + nodeDay) || null;
            const windowOpen = !R.isJudgeWindowClosedByCheckin(nodePassedAt, nodeDate);

            /* ⚠️ 必须【打卡了】才进入见证环节 ——
             *   没打卡就没有物证，见证席无凭可判，
             *   用户也会困惑「我还没打卡，怎么就要被见证了？」
             *   跟见证席面板也对不上 —— 那边这种节点是 state='future'，不能判。 */
            const nodeChecked = checkedDays.has(nodeDay);
            /* 2026-12-07：这个节点的人工审核已经判「通过」→ 见证席的质疑已被平台澄清，按通过处理 */
            const pickCkId = ckIdByFlagDay.get(f.id + '#' + nodeDay);
            const pickAudit = pickCkId ? auditByCheckin.get(pickCkId) : null;
            const reviewCleared = !!(pickAudit && pickAudit.status === 'approved');

            if (nodeChecked) {
              if (windowOpen && !reviewCleared) {
                /* 窗口还开着 → 待见证（最重要）*/
                pickedIdx = idx;
              } else if (!reviewCleared && (agg.outcome === 'cheat' || agg.outcome === 'doubt')) {
                /* 窗口关了 + 坏结果 → 保留显示（坏消息必须让人看见）*/
                pickedIdx = idx;
              }
              /* 窗口关了 + pass / 一票没有 → 收起（好结果不用一直挂着）*/
            }
          }

          if (pickedIdx >= 0) {
            const nodeIndex = pickedIdx + 1;
            const nv = (verdictsByFlag.get(f.id) || [])
              .filter(v => Number(v.node_index) === nodeIndex);
            const agg = R.aggregateVerdict(nv);
            const nodeDate = addDays(f.start_date, period.nodeDays[pickedIdx] - 1);
            /* ⚠️ 2026-12-05：起算点 = 打卡通过的那一刻（老数据退回节点日）*/
            const witnessPassedAt = passedAtByFlagDay.get(f.id + '#' + period.nodeDays[pickedIdx]) || null;
            const wCkId = ckIdByFlagDay.get(f.id + '#' + period.nodeDays[pickedIdx]);
            const wAudit = wCkId ? auditByCheckin.get(wCkId) : null;
            todayWitness = {
              /* 2026-12-07：人工审核情况 —— null（没转审）/ pending（审核中）/ approved / rejected
               *   见证席判「作弊 / 存疑」只会转人工审核，不再直接「成立」。 */
              review: wAudit ? wAudit.status : null,
              reviewDeadlineAt: wAudit && wAudit.status === 'pending'
                ? wAudit.createdAt + settleSchedule.REVIEW_HOLD_HOURS * 3600000
                : 0,
              /* 节点名（首次打卡 / 中期称重 / …）*/
              nodeName: nodeNames[pickedIdx],
              /* 已判定人数 / 应判人数
               * ⚠️ 2026-12-05：应判人数 = 已接受邀请的见证席人数（排除发起人自己）
               *   —— 原来填的是 period.judgeCount（= 周期有几个判定节点，
               *      7 天档恒等于 2），所以 1 个见证人也显示「共 2 位」。 */
              judged: agg.total,
              shouldJudge: shouldJudgeByFlag.get(f.id) || 0,
              /* 聚合结论：pass / cheat / doubt / none */
              outcome: agg.outcome,
              /* 各状态的票数（前端按结论选文案）*/
              pass: agg.pass,
              doubt: agg.doubt,
              cheat: agg.cheatVotes,
              /* 判定窗口截止（毫秒时间戳）*/
              deadlineAt: R.judgeDeadlineMsByCheckin(witnessPassedAt, nodeDate),
              /* 节点日（YYYY-MM-DD）*/
              nodeDate,
              /* 节点是第几天（前端文案用：「第 1 天的打卡」）*/
              nodeDay: period.nodeDays[pickedIdx],
              /* 窗口关了吗（前端据此决定显示「待见证」还是「判定结果」）*/
              closed: R.isJudgeWindowClosedByCheckin(witnessPassedAt, nodeDate),
              /* 这个节点打卡了没有（前端第二道保险，见下）
               * ⚠️ 后端已经保证「没打卡不返回见证条」，
               *   这里再给前端一个字段，是为了让前端也能独立判断 ——
               *   万一后端口径变了，前端不会莫名其妙冒出个「待见证」。*/
              checked: true,
            };
          }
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
          /* 2026-12-07：待结算（最后一天已打卡通过，等见证 / 审核出结果）
           *   status 仍是 running（派生展示状态，不新增数据库状态） */
          waitingSettle: flagPhase.isWaitingSettle(f, lastOkSet),
          statusText: flagPhase.isWaitingSettle(f, lastOkSet) ? '待结算' : undefined,
          /* 预计结算时间（毫秒）：待结算的局才有，规则见 services/settleSchedule.js
           *   · 0 表示没有预计（不是待结算）；已经可以结算则等于「现在」，前端显示「即将结算」 */
          settleEstimateAt: (f.status === 'running' && lastOkSet.has(f.id))
            ? settleSchedule.plan(f, settleCtx, Date.now()).readyAt
            : 0,
          /* 见证席有人判了「作弊」、转人工审核中 → 首页弹窗用（审核出结果后消失）；没有 = null */
          reviewHint: (f.status === 'running' || f.status === 'settling') ? reviewHintOf(f) : null,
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
          /* ---- 【只读】首页四格的「收到申请 / 待接受」----
           * ⚠️ 纯展示字段，不参与任何计算。
           *   押金、状态机、结算口径一概不动。 */
          applyCount: applyCountByFlag.get(f.id) || 0,
          pendingCount: pendingCountByFlag.get(f.id) || 0,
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
 * 取消（筹备中 / 进行中；按失败比例扣押金 + 信用分；待结算不可）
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
 * 提前结束筹备期（发起人）
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-07：不要见证人 / 人已齐时，不必空等满 24 小时。
 *   仅本人 + 仅 prep。副作用见 flagService.endPrepFlag。
 * ------------------------------------------------------------------------ */
router.post('/:id/end-prep', requireAuth, async (req, res, next) => {
  try {
    const r = await flagService.endPrepFlag(req.userId, req.params.id);
    res.json(ok(r, '筹备期已结束，现在可以打卡了'));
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

/* ---------------------------------------------------------------------------
 * 这一局的微信小程序码（立据「带码版」用）
 * ---------------------------------------------------------------------------
 *   GET /api/flags/:id/wxacode
 *   · 登录后可取（发起人生成海报；别人进来也可以拿，反正码是公开的）
 *   · 首次生成会调微信 + 上传 COS，之后复用 flag.wxacode_url
 *   · 筹备期顺手确保招募已开，别人扫进来才能报名见证
 * ------------------------------------------------------------------------ */
router.get('/:id/wxacode', requireAuth, async (req, res, next) => {
  try {
    const flagWxacode = require('../services/flagWxacode');
    const r = await flagWxacode.getOrCreateWxacode(req.params.id);
    res.json(ok({ url: r.url, created: r.created }));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
