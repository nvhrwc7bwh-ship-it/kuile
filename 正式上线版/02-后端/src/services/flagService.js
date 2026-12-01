/**
 * 亏了 · 正式上线版 · Flag 业务服务
 * ===========================================================================
 * 【小白须知】这个文件负责「一个减肥目标从立下到结束的全过程」。
 *
 *   流程：
 *     发起 → 筹备期（24 小时，冻结名单、拍定档位）
 *          → 进行中（每天打卡，到节点开判定）
 *          → 结算中（节点判定聚合 + 押金结算 + 信用分入账）
 *          → 成功 / 失败（生成记录卡）
 * ===========================================================================
 */
const db = require('../db');
const logger = require('../logger');
const R = require('../domain/rules');
const { newId, BizError, ERR, todayStr, addDays } = require('../utils');
const aiReview = require('./aiReview');

/**
 * 算出这一局「当前」的档位（读时计算，不写库）
 * ---------------------------------------------------------------------------
 * 【为什么改成读时计算】
 *   之前 flag.tier 是【存起来的字段】，只在「接受邀请/接受报名」那一刻写一次。
 *   这有两个漏：
 *     ① 漏触发 —— 接受这个动作有多个入口（/respond、/recruit/accept），
 *        漏一个就不同步；而且老数据（改动之前就接受的人）永远补不回来。
 *     ② 漏回退 —— 有人退出（removed）、邀请过期，人数少了，档位也不会降。
 *   —— 2026-12-01 实测就撞上了：一局已经有 6 个人接受了，
 *      flag.tier 却还是 T0（独自打卡）。
 *
 *   读时计算就没有这个问题：不管数据怎么变，
 *   「当前有多少已接受的见证席」→ 档位，永远一致。
 *
 * 【⚠️ 什么情况下用哪个档位】
 *   · 筹备期（prep）  → 按【当前已接受人数】实时算（会随人数升降）
 *   · 其它状态        → 用 flag.tier 存的那个
 *     （结束筹备期后名单冻结，档位由结算时的 effectiveTier 决定，
 *       只降不升，是「这一局最终的档位」，不能被实时人数覆盖）
 *
 * @param {string} flagId
 * @param {object} tx   事务对象（可选；传了就用事务里的 tx）
 * @returns {Promise<{tier:string, attended:number, dynamic:boolean}>}
 */
async function currentTierOf(flagId, tx) {
  const runner = tx || db;

  const f = await runner.queryOne('SELECT id, status, tier FROM flag WHERE id = ?', [flagId]);
  if (!f) return { tier: 'T0', attended: 0, dynamic: false };

  /* 非筹备期 —— 用存下来的档位（结算口径，只降不升） */
  if (f.status !== 'prep') {
    return { tier: f.tier || 'T0', attended: 0, dynamic: false };
  }

  /* 筹备期 —— 按当前已接受人数实时算 */
  const accepted = await runner.queryOne(
    `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
    [flagId]
  );
  const attended = Number(accepted.c) || 0;
  return { tier: R.tierByAttendance(attended), attended: attended, dynamic: true };
}

/**
 * 把这一局的档位同步回 flag 表（只写「筹备期」）
 * ---------------------------------------------------------------------------
 * 【为什么还需要写库】
 *   读时计算保证了「接口返回的档位」永远是对的。
 *   但 flag.tier 这列还会被别的地方直接读（广场列表 SQL、结算逻辑），
 *   所以筹备期里还是把它同步一下，让数据库里的值也是对的。
 *   —— 结算时（settleFlag）会用 tier_history 重新算，不依赖这列。
 *
 * 【幂等】档位没变就不写库。
 *
 * @param {string} flagId
 * @param {object} tx 事务对象（可选）
 * @returns {Promise<{tier:string, attended:number, changed:boolean}>}
 */
async function refreshTierByWitness(flagId, tx) {
  const runner = tx || db;

  const r = await currentTierOf(flagId, tx);
  if (!r.dynamic) return { tier: r.tier, attended: r.attended, changed: false };

  const f = await runner.queryOne('SELECT tier FROM flag WHERE id = ?', [flagId]);
  if (f.tier === r.tier) return { tier: r.tier, attended: r.attended, changed: false };

  await runner.execute('UPDATE flag SET tier = ? WHERE id = ?', [r.tier, flagId]);
  logger.info('见证席人数变化，档位已更新', { flagId: flagId, attended: r.attended, tier: r.tier });
  return { tier: r.tier, attended: r.attended, changed: true };
}

/* ===========================================================================
 * 一、创建
 * ========================================================================= */

/**
 * 创建一个 Flag（未支付状态）
 */
async function createFlag(p) {
  const { userId, title, reason, startWeight, targetWeight, periodDays, depositAmount } = p;

  /* ---- 参数校验 ---- */
  if (!title || !title.trim()) throw new BizError(ERR.PARAM, '写一个标题吧');
  if (title.length > 60) throw new BizError(ERR.PARAM, '标题最多 60 字');
  if (reason && reason.length > 120) throw new BizError(ERR.PARAM, '理由最多 120 字');
  if (!(Number(startWeight) > 0) || !(Number(targetWeight) > 0)) {
    throw new BizError(ERR.PARAM, '请填写起始体重和目标体重');
  }
  if (Number(targetWeight) >= Number(startWeight)) {
    throw new BizError(ERR.PARAM, '目标体重要小于起始体重');
  }
  if (!R.PERIODS[periodDays]) throw new BizError(ERR.PARAM, '周期只能是 7 / 14 / 30 / 90 天');

  /* ---- 查用户 ---- */
  const user = await db.queryOne('SELECT * FROM user WHERE id = ?', [userId]);
  if (!user) throw new BizError(ERR.NOT_FOUND, '用户不存在');

  /* ---- 新人保护与押金校验 ---- */
  const free = R.depositRequired(user.flags_created, periodDays);
  let amount = Number(depositAmount) || 0;
  if (free.free) {
    amount = 0;
  } else {
    const v = R.validateDeposit(user.credit_score, periodDays, amount);
    if (!v.ok) throw new BizError(ERR.PARAM, v.reason);
  }

  /* ---- 日期 ---- */
  const now = new Date();
  const prepEndAt = new Date(now.getTime() + 24 * 3600 * 1000);
  const { startDate, endDate } = R.calcDates(periodDays, prepEndAt);

  const creditTier = R.creditTierOf(user.credit_score);
  const failRate = R.CREDIT_TIER_RULES[creditTier].failRate;

  const flagId = newId('flg');
  await db.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, created_at, prep_end_at, start_date, end_date, status,
        tier, tier_history, deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prep', 'T0', JSON_ARRAY(), ?, 0, ?, 'none', 0, 0, 0, ?, 0, 0)`,
    [
      flagId, userId, title.trim(), (reason || '').trim(),
      startWeight, targetWeight, startWeight,
      periodDays, now, prepEndAt, startDate, endDate,
      amount, failRate, R.PERIODS[periodDays].breakLimit,
    ]
  );

  /* 第 1 天 = 生效日，起始称重当天必须打卡 */
  await db.execute(
    `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, random_word, note, status, is_node_day)
     VALUES (?, ?, ?, 1, ?, ?, '', ?, '', 'pending', 1)`,
    [newId('cki'), flagId, userId, startDate, startWeight, R.randomCheckinWord()]
  );

  /* 累计发起数 +1 —— 新人保护「第 1 个 Flag 免费」靠这个字段判断。
   * ⚠️ 必须自增，否则 flags_created 永远是 0，所有人的第一局都永远免费。 */
  await db.execute(
    'UPDATE user SET flags_created = flags_created + 1 WHERE id = ?',
    [userId]
  );

  logger.info('Flag 已创建', { flagId, userId, periodDays, amount });
  return getFlag(flagId, userId);
}

/* ===========================================================================
 * 二、读取
 * ========================================================================= */

/**
 * 读取 Flag 详情（带见证席、节点、打卡概览）
 */
async function getFlag(flagId, viewerId) {
  const f = await db.queryOne(
    `SELECT f.*, u.nickname, u.avatar_url, u.credit_score
       FROM flag f JOIN user u ON u.id = f.user_id
      WHERE f.id = ?`,
    [flagId]
  );
  if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');

  const witnessList = await db.query(
    `SELECT fw.status, u.id AS user_id, u.nickname, u.avatar_url
       FROM flag_witness fw JOIN user u ON u.id = fw.user_id
      WHERE fw.flag_id = ? AND fw.status IN ('accepted','invited')
      ORDER BY fw.status ASC, fw.invited_at ASC`,
    [flagId]
  );

  const checkins = await db.query(
    `SELECT day_index, check_date, weight, handwrite, random_word, note, photo_url,
            status, is_makeup, is_node_day
       FROM checkin WHERE flag_id = ? ORDER BY day_index ASC`,
    [flagId]
  );

  /* ---- 见证席判定记录（节点条点开半屏要看：应判 / 实判 / 通过 / 存疑 / 作弊）---- */
  const verdicts = await db.query(
    `SELECT node_index, decision, decided_at
       FROM verdict WHERE flag_id = ?`,
    [flagId]
  );

  /* 补充照片（生活照）：一次查完，按打卡日分组 */
  const photoRows = await db.query(
    `SELECT cp.checkin_id, cp.slot, cp.photo_url, cp.is_cover, c.day_index
       FROM checkin_photo cp JOIN checkin c ON c.id = cp.checkin_id
      WHERE c.flag_id = ?
      ORDER BY cp.slot ASC`,
    [flagId]
  );
  const photosByDay = new Map();
  photoRows.forEach(p => {
    const key = p.day_index;
    if (!photosByDay.has(key)) photosByDay.set(key, []);
    photosByDay.get(key).push({
      slot: p.slot,
      url: p.photo_url,
      isCover: !!p.is_cover,
    });
  });

  const msgs = await db.query(
    `SELECT m.id, m.content, m.is_anonymous, m.reply_content, m.reply_at, m.is_owner_reply,
            m.created_at, m.user_id, u.nickname, u.avatar_url
       FROM message m JOIN user u ON u.id = m.user_id
      WHERE m.flag_id = ? ORDER BY m.created_at DESC LIMIT 50`,
    [flagId]
  );

  /* ---- 点赞明细（做「刚刚发生了什么」的动态流，demo: activityOf）---- */
  const likes = await db.query(
    `SELECT l.id, l.created_at, l.user_id, u.nickname, u.avatar_url
       FROM \`like\` l JOIN user u ON u.id = l.user_id
      WHERE l.flag_id = ? ORDER BY l.created_at DESC LIMIT 20`,
    [flagId]
  );

  /* ---- 异议状态（demo: 「这一局有异议」横幅，围观者也可见）---- */
  const objection = await db.queryOne(
    `SELECT id, type, reason_code, status, created_at
       FROM objection WHERE flag_id = ? AND status IN ('pending','upheld')
      ORDER BY created_at DESC LIMIT 1`,
    [flagId]
  );

  /* ---- 监督席（围观）名单：用于「N 人监督」与监督这一局按钮状态 ---- */
  const supervisors = await db.query(
    `SELECT s.user_id, u.nickname, u.avatar_url
       FROM supervise s JOIN user u ON u.id = s.user_id
      WHERE s.flag_id = ?`,
    [flagId]
  );

  const names = R.nodeNames(f.period_days);
  const judgeCount = R.PERIODS[f.period_days].judgeCount;
  const settled = f.status === 'success' || f.status === 'failed';

  const nodes = R.PERIODS[f.period_days].nodeDays.map((day, i) => {
    const ck = checkins.find(c => c.day_index === day);
    let state = 'future';
    if (ck) {
      if (ck.status === 'ok') state = 'done';
      else if (ck.status === 'pending') state = 'now';
      else state = 'rejected';
    }

    /* ---- 节点判定汇总（点开半屏要看）---- */
    const nv = verdicts.filter(v => v.node_index === i + 1);
    const agg = R.aggregateVerdict(nv);

    /* ⚠️ 已结算的局：没走到的节点不再是「未来」，而是「没走到这里」。
     *   留着半透明的「未来」格是在说一件假话 —— 这一局早就结束了。 */
    let note = '';
    if (settled && (state === 'future' || state === 'now')) {
      state = 'skip';
      note = '这一局没走到这里';
    }

    return {
      index: i + 1,
      name: names[i],
      day,
      date: addDays(f.start_date, day - 1),
      state,
      note,
      weight: ck && ck.weight !== null ? Number(ck.weight) : null,
      /* 判定汇总：应判多少人 / 实判多少人 / 通过 / 存疑 / 作弊 */
      verdict: {
        shouldJudge: judgeCount,
        actualJudge: agg.total,
        pass: agg.pass,
        doubt: agg.doubt,
        cheat: agg.cheatVotes,
        none: agg.none,
        outcome: agg.outcome,
        lastAt: nv.length
          ? nv.map(v => v.decided_at).sort().slice(-1)[0]
          : '',
      },
    };
  });

  const dayNow = R.dayIndexOf(f.period_days, f.start_date);
  const accepted = witnessList.filter(w => w.status === 'accepted').length;
  const isMine = viewerId === f.user_id;

  /* ---- 已结算判定（demo: settled）----
   * 已结算的局要用「结局视图」：日历按实际发生的样子渲染、进度走到结算为止、
   * 底部条换成「分享记录卡」。 */

  /* ---- 档位（demo: TIER_META[tier].name）----
   * ⚠️【筹备期要按【当前已接受人数】实时算】
   *   上面 accepted 就是「已接受的见证席人数」（下面还要拿它算 quorum）。
   *   筹备期里名单还在变，flag.tier 这一列可能是旧的
   *   （人已经接受了、但那一列没被同步过 —— 2026-12-01 实测过这个 bug）。
   *   —— 所以筹备期直接按 accepted 实时算档位，读到什么就是什么。
   *   其它状态（名单已冻结）用 flag.tier 存的，那是结算口径（只降不升）。
   */
  const curTier = f.status === 'prep'
    ? R.tierByAttendance(accepted)
    : (f.tier || 'T0');
  const tierName = R.tierNameOf(curTier);

  /* ---- 结局文案 ---- */
  let outcomeText = '';
  if (f.status === 'success') outcomeText = '挣回了全部押金';
  else if (f.status === 'failed') {
    outcomeText = f.result === 'break' ? '断卡超出上限，这一局没做成'
      : f.result === 'cheat' ? '作弊成立，这一局没做成'
      : '未在周期内达到目标体重';
  }

  return {
    id: f.id,
    title: f.title,
    reason: f.reason,
    user: {
      id: f.user_id,
      name: f.nickname,
      avatar: f.avatar_url,
      creditScore: f.credit_score,
    },
    startWeight: Number(f.start_weight),
    curWeight: f.cur_weight === null ? null : Number(f.cur_weight),
    targetWeight: Number(f.target_weight),
    days: f.period_days,
    totalDays: f.period_days,
    /* ⚠️【只读字段，不改任何逻辑】
     *   筹备期截止时刻 —— 「我的立据」页要它来算倒计时。
     *   跟 GET /api/flags/my 里给的 prepEndAt 是同一个值、同一种格式
     *   （毫秒时间戳），只是详情接口以前没给。
     *   ⚠️ 不影响押金 / 状态机 / 数据库 / 鉴权 —— 纯展示用。 */
    prepEndAt: f.prep_end_at ? new Date(f.prep_end_at).getTime() : 0,
    /* 立据时间（发起的时刻）—— 立据凭证上要显示「立据时间」。 */
    createdAt: f.created_at,
    startDate: f.start_date,
    endDate: f.end_date,
    status: f.status,
    tier: curTier,
    tierName,
    deposit: Number(f.deposit_amount),
    /* ⚠️ 押金在结算后会被清零 —— 详情页要显示「这局当时押了多少钱」 */
    depositPaid: Number(f.deposit_paid) || Number(f.deposit_amount),
    depositStatus: f.deposit_status,
    checkedDays: f.checked_days,
    streak: f.streak,
    breaks: f.breaks,
    breakLimit: f.break_limit,
    watchCount: f.watch_count,
    likeCount: f.like_count,
    dayNow,
    settled,
    outcomeText,
    lostAmount: Number(f.lost_amount) || 0,
    creditDelta: Number(f.credit_delta) || 0,
    nodes,
    witnesses: witnessList.map(w => ({
      userId: w.user_id,
      name: w.nickname,
      avatar: w.avatar_url,
      status: w.status,
    })),
    acceptedWitnessCount: accepted,
    quorum: R.witnessQuorum(accepted, R.PERIODS[f.period_days].judgeCount),
    /* ---- 围观者 / 本人 相关 ---- */
    supervisorCount: supervisors.length,
    /* 我有没有在监督这一局（决定「监督这一局 / 已监督」按钮）*/
    isSupervising: !!viewerId && supervisors.some(s => s.user_id === viewerId),
    /* ---- 异议状态（围观者也可见）---- */
    objection: objection ? {
      id: objection.id,
      type: objection.type,
      reasonCode: objection.reason_code,
      status: objection.status,
      createdAt: objection.created_at,
    } : null,
    /* ---- 「刚刚发生了什么」动态流（点赞 + 留言混排）---- */
    activity: buildActivity(likes, msgs),
    checkins: checkins.map(c => ({
      day: c.day_index,
      date: c.check_date,
      weight: c.weight === null ? null : Number(c.weight),
      handwrite: c.handwrite,
      randomWord: c.random_word || '',
      note: c.note || '',
      /* 打卡照（物证）—— 目标详情页的「今天的照片」和照片条要用 */
      photoUrl: c.photo_url || '',
      status: c.status,
      isMakeup: !!c.is_makeup,
      isNodeDay: !!c.is_node_day,
      photos: photosByDay.get(c.day_index) || [],
    })),
    messages: msgs.map(m => ({
      id: m.id,
      content: m.content,
      anonymous: !!m.is_anonymous,
      nickname: m.is_anonymous ? '监督席' : m.nickname,
      avatar: m.is_anonymous ? '' : m.avatar_url,
      userId: m.user_id,
      reply: m.reply_content ? {
        content: m.reply_content,
        isOwner: !!m.is_owner_reply,
        at: m.reply_at,
      } : null,
      createdAt: m.created_at,
    })),
    isMine,
  };
}

/**
 * 「刚刚发生了什么」动态流（demo: activityOf）
 * ---------------------------------------------------------------------------
 * 【为什么后端拼】
 *   demo 里点赞 / 短语 / 留言 / 回声是四类事件混排的一条流，
 *   按时间倒序。前端只负责渲染，排序与文案都在这里定，
 *   免得小程序和 demo 排序不一致。
 *
 * @param {Array} likes 点赞记录
 * @param {Array} msgs  留言记录
 * @returns {Array<{type:string,who:string,text:string,time:string}>}
 */
function buildActivity(likes, msgs) {
  const items = [];

  likes.forEach(l => {
    items.push({
      type: 'like',
      who: l.nickname,
      text: '',
      time: l.created_at,
    });
  });

  msgs.forEach(m => {
    items.push({
      type: 'msg',
      who: m.is_anonymous ? '监督席' : m.nickname,
      text: m.content,
      time: m.created_at,
    });
    /* 发起人回复 = 一条「回声」 */
    if (m.reply_content && m.is_owner_reply) {
      items.push({
        type: 'echo',
        who: '你',
        text: m.reply_content,
        time: m.reply_at || m.created_at,
      });
    }
  });

  /* 时间倒序 —— 后端返回的是字符串，字典序对 ISO 时间戳有效 */
  items.sort((a, b) => String(b.time).localeCompare(String(a.time)));
  return items.slice(0, 20);
}

/* ===========================================================================
 * 三、生命周期推进（定时任务每分钟调一次）
 * ========================================================================= */

/**
 * 推进所有 Flag 的状态
 */
async function syncLifecycles() {
  const now = new Date();

  /* ---- 1. 筹备期 → 进行中 ---- */
  const prepFlags = await db.query(
    `SELECT * FROM flag WHERE status = 'prep' AND prep_end_at <= ?`,
    [now]
  );
  for (const f of prepFlags) {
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
      const cnt = Number(accepted.c) || 0;
      const tier = R.tierByAttendance(cnt);
      await tx.execute(
        `UPDATE flag SET status = 'running', tier = ?, tier_history = ? WHERE id = ?`,
        [tier, JSON.stringify([{ node: 0, attended: cnt, tier }]), f.id]
      );
      await tx.execute(
        `INSERT INTO notification (id, user_id, type, title, content, flag_id)
         VALUES (?, ?, 'flag_running', '筹备期结束，你的 Flag 开始了', '见证席名单已冻结，现在开始每天打卡', ?)`,
        [newId('ntf'), f.user_id, f.id]
      );
    });
    logger.info('筹备期结束，转入进行中', { flagId: f.id });
  }

  /* ---- 2. 断卡判定（每个打卡日的次日凌晨） ---- */
  const running = await db.query(`SELECT * FROM flag WHERE status = 'running'`);
  for (const f of running) {
    const dayNow = R.dayIndexOf(f.period_days, f.start_date, now);
    /* 断卡次数要在循环里累加 —— 不能在循环外只读一次。
     * 否则一天断多天时，每天的 breaks 都算成同一个值。 */
    let currentBreaks = Number(f.breaks);
    for (let d = 1; d < dayNow; d++) {
      /* ⚠️ 必须先把这一天的记录补出来再判。
       * checkin 改成懒生成后，没打过的日子本来就没有记录，
       * 而下面 `if (!ck) continue` 会直接跳过 —— 断卡就永远判不出来。 */
      const ck = await ensureCheckin(f, d);
      if (ck.status !== 'pending') continue;

      const breaks = currentBreaks + 1;
      const state = R.breakState(f.break_limit, breaks);
      await db.execute('UPDATE flag SET breaks = ? WHERE id = ?', [breaks, f.id]);
      currentBreaks = breaks;
      await db.execute(
        `UPDATE checkin SET status = 'rejected', ai_verdict = '断卡未打卡' WHERE id = ?`,
        [ck.id]
      );
      logger.info('断卡判定', { flagId: f.id, day: d, breaks, state });

      if (state === 'fail') {
        await settleFlag(f.id, { reason: 'break', cheatEstablished: false });
        break;   /* 已判负，不再继续数断卡 */
      }
    }
  }

  /* ---- 3. 结束日 → 结算 ---- */
  const due = await db.query(
    `SELECT * FROM flag WHERE status = 'running' AND end_date < ?`,
    [todayStr(now)]
  );
  for (const f of due) {
    await settleFlag(f.id, { reason: 'auto', cheatEstablished: false });
  }

  return { prep: prepFlags.length, running: running.length, settled: due.length };
}

/* ===========================================================================
 * 四、打卡
 * ========================================================================= */

/**
 * 确保某一天的打卡记录存在（懒生成）
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   建 Flag 时只预生成了「第 1 天」那一条记录（因为第 1 天是生效日，
 *   必须当天打卡）。后面的天数如果等「用到时再生成」，就会出现
 *   「第 2 天打卡提示『这一天不存在』」的死锁。
 *
 * 【怎么生成】
 *   打卡日期 = 生效日 + (第几天 - 1)。
 *   如果这一天已经过去了 → 属于「补卡」，打 is_makeup 标记。
 *
 * 【注意】
 *   补卡窗口是 12 小时（参数表 1.10），但**窗口的判定不放在这里**——
 *   窗口是由 syncLifecycles() 每天凌晨把过期的 pending 记录改成
 *   rejected 来实现的。这里只负责「把记录补出来」，让用户还有机会打卡。
 *   窗口真的过期时，submitCheckin 会在上面拦下（status === 'rejected'）。
 *
 * @param {object} f    flag 行
 * @param {number} day  第几天（1 ~ period_days）
 * @returns {Promise<object>} checkin 行
 */
async function ensureCheckin(f, day) {
  const existing = await db.queryOne(
    'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?',
    [f.id, day]
  );
  if (existing) {
    /* ⚠️ 老数据没有随机词（迁移前建的记录）→ 补一个并写回。
     *   必须写回而不是每次现算 ——
     *   否则同一天每次进来看到的词都不一样，用户会拍错。 */
    if (!existing.random_word) {
      const w = R.randomCheckinWord();
      await db.execute('UPDATE checkin SET random_word = ? WHERE id = ?', [w, existing.id]);
      existing.random_word = w;
    }
    return existing;
  }

  /* 第 1 天由 createFlag 预生成，走到这里说明数据异常 */
  if (day === 1) {
    throw new BizError(ERR.NOT_FOUND, '这一天不存在');
  }

  const checkDate = addDays(f.start_date, day - 1);
  const now = new Date();
  const todayStrNow = todayStr(now);

  /* 这天已经过去了 → 补卡 */
  const isMakeup = checkDate < todayStrNow ? 1 : 0;

  /* 是否称重节点日 */
  const nodeDay = R.isNodeDay(f.period_days, day) ? 1 : 0;

  const id = newId('cki');
  /* ⚠️ 随机词在【记录生成的那一刻】就定下来，并写进库里 ——
   *   目的：同一天的词必须【稳定】，
   *   用户中途退出再进来，看到的词不能变（否则会手忙脚乱）。
   *   同时不同的一天词不一样 → 旧照片不能复用。 */
  const randomWord = R.randomCheckinWord();
  await db.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, handwrite, random_word, note, status, is_makeup, is_node_day)
     VALUES (?, ?, ?, ?, ?, 0, '', ?, '', 'pending', ?, ?)`,
    [id, f.id, f.user_id, day, checkDate, randomWord, isMakeup, nodeDay]
  );

  logger.info('按需补生成打卡记录', { flagId: f.id, day, checkDate, isMakeup: !!isMakeup });

  return db.queryOne('SELECT * FROM checkin WHERE id = ?', [id]);
}

/**
 * 提交打卡
 * ---------------------------------------------------------------------------
 * 【参数】
 *   userId / flagId / dayIndex / weight —— 必填
 *   photoUrl   打卡照（物证，必填）
 *   handwrite  用户手写的词（可选）—— 不填就默认用服务端下发的随机词
 *   note       心情 / 体悟（可选，最多 15 字）
 *   photos     补充照片 URL 数组（可选，最多 3 张，第 1 张为封面）
 */
async function submitCheckin({ userId, flagId, dayIndex, weight, handwrite, photoUrl, note, photos }) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, '这个 Flag 不存在');
  if (f.user_id !== userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
  if (f.status !== 'running') throw new BizError(ERR.CONFLICT, '当前状态不能打卡');

  const day = Number(dayIndex);
  if (!Number.isInteger(day) || day < 1 || day > f.period_days) {
    throw new BizError(ERR.PARAM, '打卡天数不合法');
  }
  /* ⚠️ 不许提前打卡未来的日子。
   * checkin 记录改成懒生成之后，如果不拦这一条，用户可以直接打第 7 天，
   * 把进度条一次性刷满、顺便把节点日的体重写掉。
   * 允许打的范围：今天及之前（过去的是补卡）。 */
  const dayNow = R.dayIndexOf(f.period_days, f.start_date);
  if (day > dayNow) {
    throw new BizError(ERR.CONFLICT, '还没到这一天，不能提前打卡');
  }
  if (!(Number(weight) > 0)) throw new BizError(ERR.PARAM, '请填写体重秤读数');

  /* 心情 / 体悟：最多 15 字，超了直接拒收（需求规格 R2.11） */
  const noteText = String(note || '').trim();
  if (noteText.length > R.CHECKIN_NOTE_MAX) {
    throw new BizError(ERR.PARAM, `心情最多 ${R.CHECKIN_NOTE_MAX} 字`);
  }

  /* 补充照片：最多 3 张 */
  const photoList = Array.isArray(photos) ? photos.filter(Boolean).slice(0, R.MAX_EXTRA_PHOTOS) : [];

  const ck = await ensureCheckin(f, day);
  if (ck.status === 'ok') throw new BizError(ERR.CONFLICT, '这天已经打过卡了');
  if (ck.status === 'rejected') throw new BizError(ERR.CONFLICT, '这天已经错过补卡窗口');

  /* ⚠️ 手写词以【服务端下发的随机词】为准 ——
   *   用户在页面上看到的是哪个词，库里就得是哪个词。
   *   AI 判定时会拿照片里的手写词跟这个比对，
   *   所以这里不能信任前端传回来的值 —— 前端传错了就以服务端为准。 */
  const randomWord = ck.random_word || R.randomCheckinWord();
  const handwriteText = String(handwrite || '').trim() || randomWord;
  if (handwriteText.length > 200) throw new BizError(ERR.PARAM, '手写词最多 200 字');

  await db.execute(
    `UPDATE checkin
        SET weight = ?, handwrite = ?, photo_url = ?, note = ?, status = 'pending',
            is_node_day = ?, updated_at = NOW()
      WHERE id = ?`,
    [weight, handwriteText, photoUrl || '', noteText, R.isNodeDay(f.period_days, day) ? 1 : 0, ck.id]
  );

  /* 补充照片：整份替换（重拍后重新提交时不会留下旧图） */
  await db.execute('DELETE FROM checkin_photo WHERE checkin_id = ?', [ck.id]);
  for (let i = 0; i < photoList.length; i++) {
    await db.execute(
      `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url, is_cover)
       VALUES (?, ?, ?, ?, ?)`,
      [newId('pho'), ck.id, i, photoList[i], i === 0 ? 1 : 0]
    );
  }

  await db.execute('UPDATE flag SET cur_weight = ? WHERE id = ?', [weight, flagId]);

  logger.info('打卡已提交，等待 AI 判定', { flagId, day, weight, randomWord, extraPhotos: photoList.length });

  /* ---- 触发 AI 判定（异步，不阻塞接口返回）----
   * 前端提交后立刻返回「已提交」，然后轮询 GET /api/flags/:id/checkins 看结果。
   * 判定是「初筛」：AI 说通过 → 计入打卡天数；AI 说驳回 → 转人工复核。
   * ⚠️ 这里是 fire-and-forget：AI 挂了也不能让用户打卡失败。 */
  runAiReview({
    checkinId: ck.id,
    flagId,
    day,
    weight,
    handwrite: handwriteText,
    randomWord,
    photoUrl: photoUrl || '',
  }).catch((e) => {
    logger.error('AI 判定调度失败', { checkinId: ck.id, err: e.message });
  });

  return { checkinId: ck.id, status: 'pending', randomWord };
}

/**
 * 执行 AI 判定，并把结果写回 checkin + flag 统计字段
 *
 * 【为什么不阻塞 submitCheckin】
 *   AI 调用要几秒到几十秒。放在接口里同步等，用户会以为卡死了；
 *   抛错还会让「打卡」直接失败。所以拆成异步任务，由前端轮询结果。
 */
async function runAiReview({ checkinId, flagId, day, weight, handwrite, randomWord, photoUrl }) {
  /* 没有照片没法判 —— 直接置为通过，交给人工复核 */
  if (!photoUrl) {
    await applyVerdict({ checkinId, flagId, day, verdict: 'pass', score: null, reason: '未上传照片，转人工复核' });
    return;
  }

  let r;
  try {
    r = await aiReview.reviewCheckin({
      photoUrl,
      userWeight: weight,
      userHandwrite: handwrite,
      randomWord: randomWord || handwrite,
      checkinId,
    });
  } catch (e) {
    logger.error('AI 判定异常，转人工复核', { checkinId, err: e.message });
    /* 模型故障不能直接驳回用户 —— 一律「存疑」转人工 */
    await applyVerdict({ checkinId, flagId, day, verdict: 'doubt', score: null, reason: 'AI 判定异常，转人工复核' });
    return;
  }

  /* AI 说「通过」，但读到的秤面读数跟用户填的对不上 → 转人工复核，不直接驳回 */
  let verdict = r.verdict;
  if (verdict === 'pass' && r.readingMismatch) {
    verdict = 'doubt';
  }

  /* AI 的 verdict 取值：pass / rejected / doubt
   * 对应 checkin.status：ok / rejected / pending（存疑保持待审，转人工） */
  const status = verdict === 'pass' ? 'ok' : (verdict === 'rejected' ? 'rejected' : 'pending');

  await applyVerdict({
    checkinId, flagId, day,
    verdict: status,
    score: r.score,
    reason: r.reason,
  });
}

/**
 * 把判定结果写回 checkin，并同步 flag 的打卡统计
 */
async function applyVerdict({ checkinId, flagId, day, verdict, score, reason }) {
  await db.execute(
    `UPDATE checkin
        SET status = ?, ai_verdict = ?, ai_score = ?, ai_reason = ?, updated_at = NOW()
      WHERE id = ?`,
    [verdict, reason || '', score, reason || '', checkinId]
  );

  if (verdict !== 'ok') {
    logger.info('打卡判定未通过', { checkinId, flagId, day, verdict });
    return;
  }

  /* 只有「通过」才计入打卡天数 */
  const f = await db.queryOne('SELECT checked_days, streak FROM flag WHERE id = ?', [flagId]);
  if (!f) return;

  /* 连续天数：今天（或昨天）打过卡就 +1，否则归 1 */
  const prevDay = await db.queryOne(
    `SELECT day_index FROM checkin
      WHERE flag_id = ? AND status = 'ok' AND day_index < ?
      ORDER BY day_index DESC LIMIT 1`,
    [flagId, day]
  );
  const streak = prevDay && Number(prevDay.day_index) === day - 1 ? Number(f.streak) + 1 : 1;
  const checkedDays = Number(f.checked_days) + 1;

  await db.execute(
    'UPDATE flag SET checked_days = ?, streak = ? WHERE id = ?',
    [checkedDays, streak, flagId]
  );
  logger.info('打卡判定通过', { checkinId, flagId, day, checkedDays, streak });
}

/* ===========================================================================
 * 五、结算
 * ========================================================================= */

/**
 * 结算一个 Flag
 */
async function settleFlag(flagId, opt = {}) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (['success', 'failed', 'cancelled'].includes(f.status)) {
    return { skipped: true, reason: '已结算过' };
  }

  await db.execute(`UPDATE flag SET status = 'settling' WHERE id = ?`, [flagId]);

  try {
    const period = R.PERIODS[f.period_days];

    /* ---- 1. 聚合各节点判定 ---- */
    const verdicts = await db.query(
      'SELECT * FROM verdict WHERE flag_id = ? ORDER BY node_index ASC',
      [flagId]
    );
    let cheatEstablished = false;
    const nodeAggs = [];
    for (let n = 1; n <= period.judgeCount; n++) {
      const nodeVerdicts = verdicts.filter(v => v.node_index === n);
      const agg = R.aggregateVerdict(nodeVerdicts);
      nodeAggs.push({ node: n, agg });
      if (agg.cheat) cheatEstablished = true;
    }

    /* ---- 2. 有效档位（只降不升） ---- */
    const tierHistory = [];
    for (let n = 1; n <= period.judgeCount; n++) {
      const nodeVerdicts = verdicts.filter(v => v.node_index === n);
      const responded = nodeVerdicts.filter(v => v.decision !== null).length;
      tierHistory.push({ node: n, attended: responded, tier: R.tierByAttendance(responded) });
    }
    const tier = R.effectiveTier(tierHistory.map(t => t.tier));

    /* ---- 3. 结局 ---- */
    const finalCk = await db.queryOne(
      `SELECT weight FROM checkin
        WHERE flag_id = ? AND status = 'ok' AND is_node_day = 1
        ORDER BY day_index DESC LIMIT 1`,
      [flagId]
    );
    const finalWeight = finalCk
      ? Number(finalCk.weight)
      : (f.cur_weight === null ? null : Number(f.cur_weight));

    const outcome = R.judgeOutcome({
      periodDays: f.period_days,
      checkedDays: f.checked_days,
      finalWeight,
      targetWeight: Number(f.target_weight),
      breaks: f.breaks,
      cheatEstablished: cheatEstablished || !!opt.cheatEstablished,
    });

    /* ---- 4. 押金结算 ----
     * 【关键】实收金额只看 deposit_paid（真的收到过多少钱），
     *   不看 deposit_amount（名义押金）。
     *
     *   为什么不能看全局开关？
     *   因为「收没收钱」是【这一局自己的事实】：
     *     · 内测期建的局 → 实收 0 → 结算时不能扣、也不能退（那笔钱从没进来过）
     *     · 正式期建的局 → 实收 200 → 结算时照常扣 / 退
     *   如果拿全局开关来判断，会出两种错：
   *     ① 内测建的局，等你把开关打开后才结算 → 退一笔从没收到的钱（资损）
     *     ② 正式期建的局，你把开关关掉后结算 → 收了钱却不退（违规）
     *
     *   名义押金（deposit_amount）照常保留在库里，内测期统计要用。
     */
    const paid = Number(f.deposit_paid) || 0;
    const owner = await db.queryOne('SELECT credit_score FROM user WHERE id = ?', [f.user_id]);
    const creditTierName = R.creditTierOf(Number(owner.credit_score));
    const dep = R.settleDeposit(paid, creditTierName, outcome.success);

    let refundError = '';
    if (paid > 0 && dep.refund > 0) {
      try {
        const { refundDeposit } = require('../services/wechatPay');
        await refundDeposit({
          flagId,
          refundAmount: dep.refund,
          reason: outcome.success
            ? '达标全额退还'
            : `失败扣收 ${dep.deduct} 元，退还余额`,
        });
      } catch (e) {
        refundError = e.message;
        logger.error('押金退还失败', { flagId, err: e.message });
      }
    }

    /* ---- 5. 信用分入账 ---- */
    const evKey = `${outcome.success ? 'flag_success' : 'flag_fail'}_${f.period_days}`;
    let creditDelta = R.settleCreditDelta(f.period_days, tier, outcome.success);
    if (outcome.reason === 'cheat') {
      creditDelta = R.CREDIT_EVENTS.flag_cheat.raw;
    }
    const newCredit = R.applyCredit(Number(owner.credit_score), creditDelta);
    await db.execute('UPDATE user SET credit_score = ? WHERE id = ?', [newCredit, f.user_id]);
    await db.execute(
      `INSERT INTO credit_log (id, user_id, flag_id, event, delta, raw_delta, tier_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('cl'), f.user_id, flagId, evKey,
        creditDelta, R.CREDIT_EVENTS[evKey].raw, tier, outcome.reasonText,
      ]
    );

    /* ---- 6. 写回 Flag + 生成记录卡 ---- */
    const finalStatus = outcome.success ? 'success' : 'failed';
    await db.execute(
      `UPDATE flag
          SET status = ?, tier = ?, tier_history = ?, result = ?, lost_amount = ?,
              credit_delta = ?, settled_at = NOW(), settle_note = ?
        WHERE id = ?`,
      [
        finalStatus, tier, JSON.stringify(tierHistory),
        outcome.success ? 'success' : outcome.reason,
        outcome.success ? 0 : dep.deduct,
        creditDelta,
        outcome.reasonText + (refundError ? `（退款异常：${refundError}）` : ''),
        flagId,
      ]
    );

    const witnesses = await db.query(
      `SELECT u.id, u.nickname, u.avatar_url
         FROM flag_witness fw JOIN user u ON u.id = fw.user_id
        WHERE fw.flag_id = ? AND fw.status = 'accepted'`,
      [flagId]
    );
    await db.execute(
      `INSERT INTO record_card (id, flag_id, user_id, outcome, tier, witness_ids)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE outcome = VALUES(outcome), tier = VALUES(tier)`,
      [
        newId('rc'), flagId, f.user_id,
        outcome.success ? 'success' : 'failed', tier,
        JSON.stringify(witnesses.map(w => ({ id: w.id, name: w.nickname, avatar: w.avatar_url }))),
      ]
    );

    /* ---- 7. 通知发起人 ---- */
    /* 【口径】按【这一局实收了多少】来说话 —— 不按全局开关。
       内测局实收 0 → 不能说「押金已退」（那是虚假告知）；
       正式局实收 > 0 → 照常写「押金已退」。 */
    const betaMode = paid <= 0;
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        newId('ntf'), f.user_id,
        outcome.success ? 'flag_success' : 'flag_failed',
        outcome.success ? '你成功了' : '这次没成',
        betaMode
          ? (outcome.success
            ? `达标！内测阶段不收押金，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`
            : `${outcome.reasonText}。内测阶段不扣押金，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`)
          : (outcome.success
            ? `达标！押金 ${dep.refund} 元已原路退回，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`
            : `${outcome.reasonText}。扣收押金 ${dep.deduct} 元，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`),
        flagId,
      ]
    );

    logger.info('Flag 结算完成', {
      flagId, success: outcome.success, tier, creditDelta,
      refund: dep.refund, deduct: dep.deduct,
    });

    return {
      success: outcome.success,
      reason: outcome.reason,
      reasonText: outcome.reasonText,
      tier,
      creditDelta,
      refund: dep.refund,
      deduct: dep.deduct,
      refundError,
    };
  } catch (e) {
    logger.error('结算失败', { flagId, err: e.message });
    await db.execute(`UPDATE flag SET status = 'running' WHERE id = ?`, [flagId]);
    throw e;
  }
}

/* ===========================================================================
 * 六、取消
 * ========================================================================= */

/**
 * 取消自己的 Flag（仅筹备期可取消，已付款原路退回）
 */
async function cancelFlag(userId, flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '只有筹备期内的 Flag 可以取消');
  }
  /* 【按实收金额退】只看 deposit_paid —— 名义押金不等于真的收到过钱。
     内测期建的局实收 0 → 不发起退款（那笔钱从没进来过）。 */
  const paid = Number(f.deposit_paid) || 0;
  if (paid > 0) {
    const { refundDeposit } = require('../services/wechatPay');
    await refundDeposit({ flagId, refundAmount: paid, reason: '发起人取消，全额退还' });
  }
  await db.execute(`UPDATE flag SET status = 'cancelled', settled_at = NOW() WHERE id = ?`, [flagId]);
  logger.info('Flag 已取消', { flagId });
  return { ok: true, refunded: paid };
}

module.exports = {
  createFlag,
  getFlag,
  submitCheckin,
  settleFlag,
  cancelFlag,
  syncLifecycles,
  runAiReview,
  applyVerdict,
  ensureCheckin,
  refreshTierByWitness,
  currentTierOf,
};
