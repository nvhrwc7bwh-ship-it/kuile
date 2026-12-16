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
const checkinIssues = require('../domain/checkinIssues');
const aigcLabel = require('../domain/aigcLabel');
const crypto = require('crypto');
const cos = require('./cos');
const { newId, BizError, ERR, todayStr, addDays, normalizeWeight } = require('../utils');
const aiReview = require('./aiReview');
const { closeRecruitOfFlag } = require('./recruitService');
const flagPhase = require('./flagPhase');
const settleSchedule = require('./settleSchedule');

/* ---------------------------------------------------------------------------
 * 体重上限（2026-12-06 新增）
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   flag.start_weight / target_weight / cur_weight 都是 DECIMAL(6,2)，
 *   理论上限 9999.99。用户填一个超大数字（比如 100000）时，
 *   MySQL 抛的是「Data truncated / Out of range」——
 *   这是【数据错误】不是【业务错误】，会被当成「未捕获异常」→ 接口 500。
 *   —— 非法输入应该回 400 + 中文提示，不该让接口挂掉。
 *
 * 【为什么定 999.99 而不是 9999.99】
 *   体重（kg）999 早就不是人的体重了，留一档余量，
 *   以后就算要放宽数据库列宽，这里也不用再动。
 * ------------------------------------------------------------------------- */
const MAX_WEIGHT_KG = 999.99;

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
  const allowMicroDeposit = !!p.allowMicroDeposit;

  /* ---- 参数校验 ---- */
  if (!title || !title.trim()) throw new BizError(ERR.PARAM, '写一个标题吧');
  if (title.length > 30) throw new BizError(ERR.PARAM, '一句话目标最多 30 字');
  if (reason && reason.length > 120) throw new BizError(ERR.PARAM, '理由最多 120 字');
  if (!(Number(startWeight) > 0) || !(Number(targetWeight) > 0)) {
    throw new BizError(ERR.PARAM, '请填写起始体重和目标体重');
  }
  /* ⚠️ 2026-12-06【体重上限校验】
   *   症状：POST /api/flags 500
   *     「Out of range value for column 'start_weight' at row 1」
   *
   * 【根因】
   *   flag.start_weight / target_weight / cur_weight 都是 DECIMAL(6,2)，
   *   也就是【最大 9999.99】。而 createFlag 只校验了「> 0」，
   *   没校验上限 —— 用户填 1111 也就算了，填 100000 直接把 MySQL 撑爆，
   *   MySQL 抛的是【数据越界】错误，不是业务错误，
   *   于是走到了「未捕获异常」→ 接口 500。
   *   —— 非法输入不该让整个接口挂掉，应该回一个 400 + 中文提示。
   *
   * 【为什么是 999.99 而不是 9999.99】
   *   DECIMAL(6,2) 的理论上限是 9999.99，但体重这个业务场景
   *   （人的体重 kg）999 早就超了 —— 留一档余量，
   *   这样以后就算要改列宽也不用再动这里的校验。
   *
   * 【为什么放在 createFlag 里】
   *   这里是最靠近「写库」的地方 —— 打卡那条路（submitCheckin）
   *   的体重由 AI 从照片读，读数离谱时走的是另一套兜底，
   *   不经过这里。 */
  if (Number(startWeight) > MAX_WEIGHT_KG || Number(targetWeight) > MAX_WEIGHT_KG) {
    throw new BizError(ERR.PARAM, `体重最多 ${MAX_WEIGHT_KG} kg`);
  }
  if (Number(targetWeight) >= Number(startWeight)) {
    throw new BizError(ERR.PARAM, '目标体重要小于起始体重');
  }
  if (!R.PERIODS[periodDays]) throw new BizError(ERR.PARAM, '周期只能是 7 / 14 / 30 / 90 天');

  /* ---- 查用户 ---- */
  const user = await db.queryOne('SELECT * FROM user WHERE id = ?', [userId]);
  if (!user) throw new BizError(ERR.NOT_FOUND, '用户不存在');

  /* ---- 押金校验（2026-12-08 口径 A）----
   *   第 1 个 Flag（7 / 14 天）：可选 0 元或付费档
   *     · 选 0 元 → deposit_status='free'，不收钱
   *     · 选付费 → 跟老手一样走微信支付（真收）
   *   第 2 个 Flag 起：无 0 元选项，必须付费。
   *   对外只说「0 元」，不说「首次免费 / 名义免收」。
   */
  let amount = Number(depositAmount) || 0;
  if (amount < 0) {
    throw new BizError(ERR.PARAM, '押金不能是负数');
  }
  const v = R.validateDeposit(
    user.credit_score,
    periodDays,
    amount,
    user.flags_created,
    allowMicroDeposit
  );
  if (!v.ok) throw new BizError(ERR.PARAM, v.reason);

  /* ---- 日期 ---- */
  const now = new Date();
  const prepEndAt = new Date(now.getTime() + 24 * 3600 * 1000);
  const { startDate, endDate } = R.calcDates(periodDays, prepEndAt);

  const creditTier = R.creditTierOf(user.credit_score);
  const failRate = R.CREDIT_TIER_RULES[creditTier].failRate;

  /* 只有【用户选了 0 元】才记 free；选付费档 status=none，等支付 */
  const zeroPick = amount === 0;
  const realPaid = 0;
  const depositStatus = zeroPick ? 'free' : 'none';

  const flagId = newId('flg');

  /* ⚠️ 2026-12-07【新建局规则】同一个人同一时间只能有一个「进行中」的局
   *   挡住的定义见 services/flagPhase.js：
   *     筹备中的局 → 挡；进行中且最后一天还没打卡通过 → 挡；
   *     最后一天已通过（待结算）→ 不挡，可以立新局。
   *   为什么放进事务、先锁用户行：
   *     用户连点两下「立 Flag」、或者小程序和网页后台同时建，
   *     两个请求会同时通过检查，结果建出两个并行局。
   *     锁住这个用户的行，后到的请求会等前一个提交后再检查，就会被拦下。 */
  await db.transaction(async (tx) => {
    await tx.queryOne('SELECT id FROM user WHERE id = ? FOR UPDATE', [userId]);
    const block = await flagPhase.findCreateBlock(tx, userId);
    if (block) throw new BizError(ERR.CONFLICT, block.reason);

    await tx.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, created_at, prep_end_at, start_date, end_date, status,
          tier, tier_history, deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prep', 'T0', JSON_ARRAY(), ?, ?, ?, ?, 0, 0, 0, ?, 0, 0)`,
      [
        flagId, userId, title.trim(), (reason || '').trim(),
        startWeight, targetWeight, startWeight,
        periodDays, now, prepEndAt, startDate, endDate,
        amount, realPaid, failRate, depositStatus,
        R.PERIODS[periodDays].breakLimit,
      ]
    );

    /* 第 1 天 = 生效日，起始称重当天必须打卡
     * ⚠️ 2026-12-02：打卡词改成「按日期取词」（366 个词顺序循环）——
     *   第 1 天要用【生效日那天】的词，不是「今天的词」。
     *   （生效日 = 发起当天 + 24 小时，通常就是明天） */
    await tx.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, random_word, note, status, is_node_day)
       VALUES (?, ?, ?, 1, ?, ?, '', ?, '', 'pending', 1)`,
      [newId('cki'), flagId, userId, startDate, startWeight, R.checkinWordForDate(startDate)]
    );

    /* 累计发起数 +1 —— 新人保护「第 1 个 Flag 免费」靠这个字段判断。
     * ⚠️ 必须自增，否则 flags_created 永远是 0，所有人的第一局都永远免费。 */
    await tx.execute(
      'UPDATE user SET flags_created = flags_created + 1 WHERE id = ?',
      [userId]
    );
  });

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
    `SELECT f.*, u.nickname, u.avatar_url, u.credit_score, u.user_code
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
            m.reply_user_id, m.reply_nickname, m.reply_avatar,
            m.created_at, m.user_id, u.nickname, u.avatar_url
       FROM message m JOIN user u ON u.id = m.user_id
      WHERE m.flag_id = ? ORDER BY m.created_at DESC LIMIT 50`,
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

  /* ---- 我有没有点过赞（点赞只增不减，点过后按钮要置为「已赞」）---- */
  let isLiked = false;
  if (viewerId) {
    const likedRow = await db.queryOne(
      'SELECT id FROM `like` WHERE flag_id = ? AND user_id = ?',
      [flagId, viewerId]
    );
    isLiked = !!likedRow;
  }

  const names = R.nodeNames(f.period_days);
  /* ⚠️ 2026-12-04：cancelled（发起人主动取消）也算【已结束】——
   *   详情页要显示「这一局的结果」而不是「今天还没打卡」。
   *   （cancelFlag 里也写了 settled_at = NOW()，广场的时间过滤对它同样生效。） */
  const settled = f.status === 'success' || f.status === 'failed' || f.status === 'cancelled';

  /* ---------------------------------------------------------------------------
   * ⚠️ 2026-12-05【应判人数 = 已接受（且不是发起人自己）的见证席人数】
   * ---------------------------------------------------------------------------
   * 【症状】
   *   用户反馈：「明明只有一个见证人，但详情页的节点判定汇总里
   *             『应判人数』显示的是 2。」
   *
   * 【根因】
   *   原来 shouldJudge 直接取 period.judgeCount ——
   *   而 judgeCount 的真实含义是【这个周期一共有几个判定节点】：
   *     7 天档  → judgeCount: 2（节点是第 1 天、第 7 天）
   *     14 天档 → judgeCount: 3（第 1 / 7 / 14 天）
   *     30/90 天档 → judgeCount: 4
   *   —— 【节点个数】被当成【人数】显示了。
   *   所以 7 天档的局不管有几个人当见证席，都显示「应判人数 2」。
   *
   * 【正确口径】
   *   「应判人数」= 这一节点【应该由几个见证席投票】= 已接受邀请的见证席人数。
   *   一个人见证就显示 1，两个就显示 2 —— 跟实际投票的人数对得上。
   *
   * 【为什么排除发起人自己】
   *   发起人不能给自己盖章（POST /api/witness/verdict 里明确拦了
   *   「不能判定自己的局」）。历史脏数据里发起人可能也在 flag_witness 名单里，
   *   那种行算进去的话，「应判 2」但实际最多只有 1 个人能投票 —— 又对不上了。
   *   （这些脏数据后续会清理，但计算口径必须先自己兜住。）
   *
   * 【⚠️ 不要动 judgeCount 的其它用法】
   *   judgeCount 作为【节点序号上界】和【开局见证门槛】的用法是对的，
   *   不能一起改 —— 见 POST /api/witness/verdict 的 n > period.judgeCount 校验，
   *   以及 rules.js 的 witnessQuorum()。
   * --------------------------------------------------------------------- */
  const judgeWitnesses = witnessList.filter(function (w) {
    return w.status === 'accepted' && w.user_id !== f.user_id;
  });
  const shouldJudgeCount = judgeWitnesses.length;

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
      weight: ck ? normalizeWeight(ck.weight) : null,
      /* 判定汇总：应判多少人 / 实判多少人 / 通过 / 存疑 / 作弊 */
      verdict: {
        /* ⚠️ 2026-12-05：应判人数 = 已接受邀请的见证席人数（排除发起人自己）
         *   —— 原来这里填的是 period.judgeCount（= 周期有几个判定节点），
         *      7 天档恒等于 2，所以「只有 1 个见证人」也显示「应判 2」。 */
        shouldJudge: shouldJudgeCount,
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
  /* ⚠️ 2026-12-05【已接受人数也排除发起人自己】
   *   发起人不能给自己盖章（POST /api/witness/verdict 明确拦了
   *   「不能判定自己的局」）。历史脏数据里发起人可能也在 flag_witness 名单里，
   *   那种行算进「位见证席」人数里会虚高 —— 详情页会显示「2 位见证席」，
   *   但实际能投票的只有 1 个人。
   *   （这些脏数据后续会清理，但计算口径必须先自己兜住。）
   *
   *   这里跟上面算 shouldJudgeCount 用的是【同一份名单】，
   *   保证「位见证席 N 个」和「应判人数 N」永远对得上。 */
  const accepted = judgeWitnesses.length;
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

  /* ---- 结局文案 ----
   * ⚠️ 2026-12-04：从「3 种粗分类」改成「按 result 精确判断」。
   *
   * 【为什么要精确】
   *   页面要显示「原因：xxx」，所以文案必须跟真实判定一致。
   *
   * 【⚠️ 为什么 break 要再分一层】
   *   rules.js 的 judgeOutcome() 里，break 有两个子情况，
   *   但它们都存成 result='break' —— 光看 result 分不出来：
   *     ① breaks > limit                    → 断卡超出上限
   *     ② checkedDays < totalDays - limit   → 打卡天数不足
   *   —— 所以要拿实际数据再判一次。
   *
   * 【⚠️ result 为空时的兜底】
   *   老数据里 result 可能被截断成 ''（ENUM 缺 no_data / not_reached 造成的），
   *   这时按 checkedDays / breaks 推断，不能显示成「未知原因」。
   */
  let outcomeText = '';
  const result = f.result || '';
  const breaks = Number(f.breaks) || 0;
  const checkedDays = Number(f.checked_days) || 0;
  const periodDays = Number(f.period_days) || 0;
  const breakLimit = Number(f.break_limit) || 0;
  /* 需要打够多少天才算「打卡天数够」—— 只有断卡超上限才算断卡 */
  const needDays = periodDays && R.PERIODS[periodDays]
    ? R.PERIODS[periodDays].totalDays - breakLimit
    : 0;

  if (f.status === 'success') {
    outcomeText = '达成目标';
  } else if (f.status === 'cancelled') {
    outcomeText = '发起人主动取消';
  } else if (f.status === 'failed') {
    if (result === 'cheat') {
      outcomeText = '作弊成立';
    } else if (result === 'break') {
      outcomeText = (needDays && checkedDays < needDays) ? '打卡天数不足' : '断卡超出上限';
    } else if (result === 'not_reached') {
      outcomeText = '未达到目标体重';
    } else if (result === 'no_data') {
      outcomeText = '缺少最终体重数据';
    } else if (result === 'invalid') {
      outcomeText = '打卡审核不通过';
    } else if (result === 'failed') {
      outcomeText = '这一局没做成';
    } else {
      /* ⚠️ 兜底：result 为空（老数据被 ENUM 截断过）→ 按实际数据推断 */
      if (needDays && checkedDays < needDays) outcomeText = '打卡天数不足';
      else if (breakLimit && breaks > breakLimit) outcomeText = '断卡超出上限';
      else outcomeText = '未达到目标体重';
    }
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
      /* ⚠️【ID号（user_code）—— 2026-12-04 新增】
       *   「保存立据图」生成的无码版海报上要印用户的 ID，
       *   别人看到这张图能搜到这个人（GET /api/users/search）。
       *   —— user_code 是注册即固定的唯一码，不可修改。 */
      userCode: f.user_code || '',
    },
    startWeight: Number(f.start_weight),
    curWeight: normalizeWeight(f.cur_weight),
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
    /* 2026-12-07：待结算 = 最后一天已打卡通过，等见证 / 审核出结果（数据库状态仍是 running） */
    waitingSettle: flagPhase.isWaitingSettle(f, new Set(
      (checkins || [])
        .filter(function (c) { return Number(c.day_index) === Number(f.period_days) && c.status === 'ok'; })
        .map(function () { return f.id; })
    )),
    tier: curTier,
    tierName,
    deposit: Number(f.deposit_amount),
    /* ⚠️ 押金在结算后会被清零 —— 详情页要显示「这局当时押了多少钱」 */
    depositPaid: Number(f.deposit_paid) || Number(f.deposit_amount),
    /* 立局锁定的失败扣收比例（0~1）—— 取消弹窗算「将扣约 ¥X」用 */
    failRate: Number(f.deposit_rate) || 0,
    depositStatus: f.deposit_status,
    checkedDays: f.checked_days,
    streak: f.streak,
    breaks: f.breaks,
    breakLimit: f.break_limit,
    watchCount: f.watch_count,
    likeCount: f.like_count,
    dayNow,
    /* ⚠️ 2026-12-02：今日打卡词
     *   打卡页要在页面上显示「今天要写哪个词」。
     *   ⚠️ 但打卡记录是【懒生成】的 —— 第 1 天之外的记录，
     *   要等到用户真的去打卡那天才会被创建。
     *   所以「今天这一天」在用户第一次进打卡页时，
     *   库里往往【还没有对应的记录】，前端就拿不到词（显示空白）。
     *   —— 这里直接按「今天这一天」把词算出来给前端，
     *      保证打卡页一进来就能看到词，不用先提交一次才知道。
     *   （前端仍然优先用 pending 记录里的词 —— 补卡时那个才是对的。） */
    todayWord: R.checkinWordForDate(todayStr()),
    settled,
    outcomeText,
    /* ⚠️ 2026-12-04：失败/结束详情页要显示「结束时间 + 结束原因」
     *   —— settled_at 是结算完成时间（cancelFlag 也会写）。 */
    settledAt: f.settled_at || null,
    result: f.result || '',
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
    /* 我有没有点过赞（点赞不可取消 → 点过就置灰成「已赞」）*/
    isLiked: isLiked,
    /* ---- 异议状态（围观者也可见）---- */
    objection: objection ? {
      id: objection.id,
      type: objection.type,
      reasonCode: objection.reason_code,
      status: objection.status,
      createdAt: objection.created_at,
    } : null,
    /* ⚠️ 2026-12-04：「刚刚发生了什么」动态流已删除。
     *   原因：
     *     ① 点赞刷屏 —— like 表有 UNIQUE KEY uk_like (flag_id, user_id)，
     *        同一个人只能点一次，但以前每个人点赞都冒一条
     *        「N 位监督席为你加油」，20 个人 = 20 条一模一样的，
     *        把真正有价值的留言全挤下去了。
     *     ② 动态流太长 —— 一屏拉不完。
     *   替代：留言在【留言卡片】（轮播流动文字）和【留言半屏】里看，
     *        点赞数在目标卡的指标卡和底部按钮上能看到。 */
    checkins: checkins.map(c => ({
      day: c.day_index,
      date: c.check_date,
      weight: normalizeWeight(c.weight),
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
      /* ⚠️ 2026-12-05：取消匿名 —— 昵称头像全部公开。
       *   原来这里会把匿名留言的昵称换成「监督席」、头像换成空串。
       *   产品口径改成「都公开」，所以直接返回真实的昵称头像。
       *   （历史匿名留言 is_anonymous 仍是 1，但不再影响展示。） */
      anonymous: false,
      nickname: m.nickname,
      avatar: m.avatar_url,
      userId: m.user_id,
      reply: m.reply_content ? {
        content: m.reply_content,
        isOwner: !!m.is_owner_reply,
        at: m.reply_at,
        /* ⚠️ 2026-12-05 新增：回复人是谁（迁移前的老回复这三项是空的，
         *   前端据此降级显示「某人回复」+ 通用灰头像）*/
        userId: m.reply_user_id || '',
        nickname: m.reply_nickname || '',
        avatar: m.reply_avatar || '',
      } : null,
      createdAt: m.created_at,
    })),
    isMine,
  };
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
    /* 付费档未付齐 → 不能转入进行中（避免支付失败却空跑筹备）
     *   free = 0 元档；paid + 实收 0 = 内测免收，都算已处理。 */
    const unpaid = Number(f.deposit_amount) > 0
      && f.deposit_status !== 'free'
      && Number(f.deposit_paid) <= 0
      && f.deposit_status !== 'paid';
    if (unpaid) {
      /* ⚠️ 2026-12-16：作废前先问微信 —— 本地 deposit_paid=0 只代表
       *   「我们的回调还没到 / 丢了」，不代表用户没付钱。
       *   用户已付但回调没到时，直接作废 = 押金进了商户号却把这局关掉，
       *   KL20261213 那单就是这么出的事。
       *   查微信失败（超时/凭证异常）→ 本轮跳过，下分钟再来，
       *   绝不拿「查不到」当「没付」。 */
      try {
        const wechatPay = require('./wechatPay');
        const order = await db.queryOne(
          `SELECT * FROM pay_order
            WHERE flag_id = ? AND status IN ('created','paying')
            ORDER BY created_at DESC LIMIT 1`,
          [f.id]
        );
        if (order) {
          const q = await wechatPay.queryOrder(order.out_trade_no);
          if (q.tradeState === 'SUCCESS') {
            logger.warn('筹备到期查微信发现已支付，先入账转正', { flagId: f.id, outTradeNo: order.out_trade_no });
            await wechatPay.onPaySuccess({
              outTradeNo: order.out_trade_no,
              transactionId: q.transactionId,
              attach: '',
            });
            /* 入账后重新读这局 —— 已付就按正常流程转正，不作废 */
            const fresh = await db.queryOne('SELECT deposit_paid, deposit_status FROM flag WHERE id = ?', [f.id]);
            if (Number(fresh.deposit_paid) > 0 || fresh.deposit_status === 'paid') {
              /* 入账完成，继续走下面「→ 进行中」的逻辑 */
            } else {
              continue;
            }
          } else {
            await wechatPay.closeOrder(order.out_trade_no);
            logger.warn('筹备到期但押金未付，跳过转正并作废', { flagId: f.id, depositStatus: f.deposit_status });
            try {
              await abortUnpaidFlag(f.user_id, f.id, '筹备到期仍未支付，自动作废');
            } catch (e) {
              logger.warn('自动作废未付局失败', { flagId: f.id, err: e.message });
            }
            continue;
          }
        } else {
          /* 没有进行中的订单（比如从没用微信下单）→ 按原逻辑作废 */
          logger.warn('筹备到期但押金未付，跳过转正并作废', { flagId: f.id, depositStatus: f.deposit_status });
          try {
            await abortUnpaidFlag(f.user_id, f.id, '筹备到期仍未支付，自动作废');
          } catch (e) {
            logger.warn('自动作废未付局失败', { flagId: f.id, err: e.message });
          }
          continue;
        }
      } catch (e) {
        logger.warn('筹备到期查微信失败，本轮跳过这局（不下废）', { flagId: f.id, err: e.message });
        continue;
      }
    }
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
      /* 2026-12-07：筹备期一结束，招募立刻关闭（没处理的报名作废并通知报名人） */
      await closeRecruitOfFlag(tx, f.id, f.title);
    });
    logger.info('筹备期结束，转入进行中', { flagId: f.id });
  }

  /* ---- 1b. 兜底：局已经不在筹备期、招募却还开着 → 关掉 ----
   *   正常不会出现（四个结束筹备的入口都会关招募），
   *   这里防的是历史数据和以后新增入口时漏掉的情况。 */
  const openRecruits = await db.query(`SELECT flag_id FROM recruit WHERE status = 'open'`);
  const seenRecruitFlags = new Set();
  for (const rc of openRecruits || []) {
    if (seenRecruitFlags.has(rc.flag_id)) continue;
    seenRecruitFlags.add(rc.flag_id);
    const ff = await db.queryOne('SELECT id, title, status FROM flag WHERE id = ?', [rc.flag_id]);
    if (!ff || ff.status !== 'prep') {
      await closeRecruitOfFlag(db, rc.flag_id, ff ? ff.title : '');
      logger.info('兜底关闭失效招募', { flagId: rc.flag_id });
    }
  }

  /* ---- 2. 断卡判定（每个打卡日的次日凌晨） ---- */
  const running = await db.query(`SELECT * FROM flag WHERE status = 'running'`);
  for (const f of running) {
    /* ⚠️ 2026-12-06【单局出错不能拖垮整轮定时任务】
     * 【症状】
     *   日志里每分钟一次：
     *     [ERROR] 定时任务执行失败 {"err":"这一天不存在", ...}
     *   —— 一次报错，整轮 syncLifecycles 直接中断，
     *      后面所有局的断卡判定、结束日结算这一轮全都没做。
     *
     * 【为什么现在还会发生】
     *   ensureCheckin 的第 1 天抛错已经删了（改成照样懒生成），
     *   但【任何一局的数据问题】都可能让这一局抛错 ——
     *   比如 weight 越界、结算时押金逻辑异常等等。
     *   只要有一局坏掉，全站的定时任务就跟着停摆。
     *
     * 【修法】
     *   每一局单独 try/catch：这一局出错 → 记一条 warn → 跳过这一局，
     *   后面那些局照常处理。
     *   —— 一个坏掉的数据不该影响全站。
     *
     * 【为什么不是「整个定时任务吞掉异常」】
     *   server.js 那层已经在兜底了（catch 后打 error 日志），
     *   但那样会静默地跳过整轮 —— 断卡判定一天都不做，
     *   用户的局永远不会结算。
     *   逐局兜底才是对的粒度。 */
    try {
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
    } catch (e) {
      /* ⚠️ 这一局的数据有问题 —— 记一条，跳过这一局，继续下一局 */
      logger.warn('断卡判定跳过（该局数据异常，其它局不受影响）', {
        flagId: f.id, err: e.message,
      });
    }
  }

  /* ---- 3. 结算（2026-12-08 口径：见 settleSchedule.js）----
   *   0 见证：末日 ok / rejected → 立刻；还能补 → 等；
   *   有见证：全票立刻 / 48h 窗口 / 审核最多拦 24h；
   *   断卡把末日打成 rejected 后，下面这一轮就能结（不必再等一天）。 */
  const live = await db.query(`SELECT * FROM flag WHERE status = 'running'`);
  const ctx = await settleSchedule.loadContext(live);
  let settledCount = 0;
  for (const f of live) {
    try {
      if (!settleSchedule.plan(f, ctx, now.getTime()).ready) continue;
      await settleFlag(f.id, { reason: 'auto', cheatEstablished: false });
      settledCount++;
    } catch (e) {
      logger.warn('结算跳过（该局出错，其它局不受影响）', { flagId: f.id, err: e.message });
    }
  }

  return { prep: prepFlags.length, running: running.length, settled: settledCount };
}

/**
 * 这一局现在能结算就结算（末日打卡通过 / 投票投完 / 审核出结果后调用，不用等定时任务）
 * ---------------------------------------------------------------------------
 *   · 没到时机 → 什么都不做
 *   · 出错只记日志，不影响调用方（打卡 / 投票 / 审核本身已经成功了）
 * @returns {Promise<boolean>} 是否真的结算了
 */
async function trySettleIfReady(flagId) {
  try {
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    if (!f || f.status !== 'running') return false;
    const ctx = await settleSchedule.loadContext([f]);
    if (!settleSchedule.plan(f, ctx, Date.now()).ready) return false;
    const r = await settleFlag(flagId, { reason: 'auto', cheatEstablished: false });
    return !(r && r.skipped);
  } catch (e) {
    logger.warn('即时结算检查失败（定时任务会兜底）', { flagId, err: e.message });
    return false;
  }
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
    /* ⚠️ 老数据没有打卡词（迁移前建的记录）→ 补一个并写回。
     *   必须写回而不是每次现算 ——
     *   否则同一天每次进来看到的词都不一样，用户会拍错。
     * ⚠️ 2026-12-02：补的词按【这一天自己的日期】取，
     *   不是「今天的词」—— 否则补昨天的卡却写着今天的词。 */
    if (!existing.random_word) {
      const w = R.checkinWordForDate(existing.check_date);
      await db.execute('UPDATE checkin SET random_word = ? WHERE id = ?', [w, existing.id]);
      existing.random_word = w;
    }
    return existing;
  }

  /* ⚠️ 2026-12-06【第 1 天不再抛错，改成照样懒生成】
   * 【症状】
   *   定时任务每分钟崩一次：
   *     [ERROR] 定时任务执行失败 {"err":"这一天不存在",
   *       "stack":"... at ensureCheckin (flagService.js:744)
   *                at async syncLifecycles (flagService.js:665)"}
   *
   * 【根因】
   *   原来这里认为「第 1 天的记录一定由 createFlag 预生成，
   *   走到这里说明数据异常」→ 直接抛错。
   *   但【数据异常是真实存在的】：
   *     · seed 脚本建的局（test_flag_* 开头的那些）
   *     · 更早的版本建、后来迁移改过表的局
   *     它们的 checkin 表里【一条记录都没有】。
   *
   *   而这个抛错发生在【定时任务】里 ——
   *   syncLifecycles 遍历所有 running 的局，第一个碰到这种局就整个抛出去，
   *   后面所有局这一轮全都不处理了。
   *   —— 也就是说【一局脏数据，把全站的断卡判定/结算都卡死了】，
   *      而且每分钟复发一次，日志刷屏。
   *
   * 【为什么改成「照样懒生成」而不是「跳过这一局」】
   *   第 1 天的记录本来就是「打卡日期 = 生效日」的普通一条，
   *   下面那段通用逻辑（懒生成）完全能处理它：
   *     · checkDate = addDays(start_date, 0) = 生效日   ✅
   *     · nodeDay   = isNodeDay(period, 1) = true        ✅
   *     · weight    = 0（打卡时再写）                    ✅
   *   所以没有理由把它当特例拒之门外。
   *   —— 生成之后，这个局当天就是「pending 没打卡」，
   *      断卡判定照常工作，跟新建的局没有任何区别。
   *
   * 【为什么 submitCheckin 那边不用改】
   *   打卡路径本来就会走到这里，生成出来就正常打卡，
   *   用户感知不到任何区别（原来会收到「这一天不存在」）。 */
  /* ⚠️（原来这里是 if (day === 1) throw new BizError(ERR.NOT_FOUND, '这一天不存在')）
   *   2026-12-06 已删 —— 第 1 天跟其它天一样，走下面的懒生成。
   *   注释保留在 git 历史里，需要时去翻。 */

  const checkDate = addDays(f.start_date, day - 1);
  const now = new Date();
  const todayStrNow = todayStr(now);

  /* 这天已经过去了 → 补卡 */
  const isMakeup = checkDate < todayStrNow ? 1 : 0;

  /* 是否称重节点日 */
  const nodeDay = R.isNodeDay(f.period_days, day) ? 1 : 0;

  const id = newId('cki');
  /* ⚠️ 打卡词在【记录生成的那一刻】就定下来，并写进库里 ——
   *   目的：同一天的词必须【稳定】，
   *   用户中途退出再进来，看到的词不能变（否则会手忙脚乱）。
   *   同时不同的一天词不一样 → 旧照片不能复用。
   * ⚠️ 2026-12-02：词按【这一天自己的日期】取（不是今天的词）——
   *   补卡也要写「那一天本来该写的词」，
   *   这样「词的序号」跟「打卡日期」始终对得上。 */
  const randomWord = R.checkinWordForDate(checkDate);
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
 *   photoUrl   打卡照（物证，必填）—— 兼容路径：已经有公网地址了
 *   photoBuffer 打卡照二进制（Buffer）—— 新路径：判定通过后才上传 COS
 *   handwrite  用户手写的词（可选）—— 不填就默认用服务端下发的打卡词
 *   note       心情 / 体悟（可选，最多 100 字）
 *   photos     补充照片 URL 数组（可选，最多 3 张，第 1 张为封面）
 */
async function submitCheckin({ userId, flagId, dayIndex, weight, handwrite, photoUrl, photoBuffer, photoExt, note, photos }) {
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

  /* ⚠️ 2026-12-02：打卡页【删掉「体重秤读数」输入框】——
   *   体重不再由用户手填，改由 AI 从打卡照片里读秤面读数。
   *   所以这里【不再强制要求 weight】：
   *     · 客户端带了 weight（旧版本客户端）→ 照旧写入，属于兼容路径
   *     · 客户端没带 weight（现在的小程序）→ 由 AI 从照片读，读不到时兜底
   *
   * ⚠️ 这样做的理由：原来「weight 必填 + 手填」这套做法有个隐含前提 ——
   *   用户会照着秤填数。删掉输入框后这个前提没了，
   *   如果这里还拦着，打卡功能直接不可用。 */
  const hasWeight = Number.isFinite(Number(weight)) && Number(weight) > 0;
  const weightVal = hasWeight ? Number(weight) : 0;

  /* 心情 / 体悟：最多 100 字，超了直接拒收（2026-12-02 从 15 字放宽） */
  const noteText = String(note || '').trim();
  if (noteText.length > R.CHECKIN_NOTE_MAX) {
    throw new BizError(ERR.PARAM, `心情最多 ${R.CHECKIN_NOTE_MAX} 字`);
  }

  /* 补充照片：最多 3 张 */
  const photoList = Array.isArray(photos) ? photos.filter(Boolean).slice(0, R.MAX_EXTRA_PHOTOS) : [];

  /* ⚠️ 2026-12-02：打卡照是【必填】的物证 ——
   *   没有照片就没有「物证」，打卡没有意义。
   *   （以前这里是允许空照片的，因为照片只是「补充材料」；
   *    现在打卡照本身就是判定依据，必须有。） */
  const hasBuffer = Buffer.isBuffer(photoBuffer) && photoBuffer.length > 0;
  if (!hasBuffer && !photoUrl) {
    throw new BizError(ERR.PARAM, '请先拍一张打卡照');
  }

  const ck = await ensureCheckin(f, day);
  if (ck.status === 'ok') throw new BizError(ERR.CONFLICT, '这天已经打过卡了');
  if (ck.status === 'rejected') throw new BizError(ERR.CONFLICT, '这天已经错过补卡窗口');

  /* ⚠️ 手写词以【服务端下发的打卡词】为准 ——
   *   用户在页面上看到的是哪个词，库里就得是哪个词。
   *   AI 判定时会拿照片里的手写词跟这个比对，
   *   所以这里不能信任前端传回来的值 —— 前端传错了就以服务端为准。
   * ⚠️ 2026-12-02：词改成按日期取，
   *   兜底时也用【这一天自己的日期】算，不能用今天的词。 */
  const randomWord = ck.random_word || R.checkinWordForDate(ck.check_date);
  const handwriteText = String(handwrite || '').trim() || randomWord;
  if (handwriteText.length > 200) throw new BizError(ERR.PARAM, '手写词最多 200 字');

  /* ======================================================================
   * 【核心】同步 AI 判定 —— 先判后传
   * ---------------------------------------------------------------------
   * 【为什么是「先判后传」】
   *   照片先在服务器内存里转成 base64 交给 AI 判定，
   *   【判定通过了才上传 COS】——
   *   这样不合格的照片【永远不会留在 COS 里】，
   *   也不用给方舟喂一个公网可访问的地址。
   *
   * 【为什么判定不通过时【什么都不写】】
   *   不写 photo_url、不写体重、不写留言、不改 status。
   *   → checkin 保持 status='pending'，跟「这天完全没打卡」是同一个状态
   *   → 用户可以【无限次】重新提交（不会撞「已经错过补卡窗口」那道闸）
   *   → 凌晨断卡判定照常工作，重拍多少次都不会多扣一次断卡
   * ====================================================================== */
  /* ⚠️【这个计数必须在【判定之前】取】
   *   因为「这次失败」本身也会往 ai_review 里写一条记录 ——
   *   判定完再数，会把「这一次」也算进去，次数就永远差一拍。
   *   判定前数出来的才是【之前失败过几次】。
   *
   * ⚠️ 计数用数据库，不靠前端传参 ——
   *   用户刷新页面、换设备重试都照样生效。 */
  const priorFailures = await countAiFailures(ck.id);

  const judged = await judgeCheckinPhoto({
    photoBuffer: hasBuffer ? photoBuffer : null,
    photoUrl: hasBuffer ? '' : photoUrl,
    photoExt,
    targetWord: randomWord,
    checkinId: ck.id,
    userWeight: hasWeight ? weightVal : null,
    handwrite: handwriteText,
  });

  /* ---- AI 判定失败 ----
   * ⚠️⚠️ 这里【按失败种类分两种完全不同的口径】（用户口径 2026-12-02）：
   *
   *   ① timeout（模型太慢/超时）
   *      第 1 次 → 提示「识别有点慢，请再点一次提交」（照片不用重拍）
   *      第 2 次 → 【放行本次打卡】
   *                （不能因为模型慢就一直拦着用户）
   *
   *   ② auth / server / network（服务根本不可用）
   *      → 【永远不通过】，不管重试多少次
   *      → 提示「网络异常，识别服务暂时不可用，晚点再试」
   *      → 这相当于「断网了」，用户要联系客服，
   *        不是在打卡页重试能解决的
   *
   *   ⚠️ ① 的计数器【只数 timeout】（见 countAiFailures）。
   *      如果把 401 也数进去，它第 2 次就会被放行 ——
   *      等于 AI 从头到尾没工作过，用户照样能打卡成功。
   *      这正是 2026-12-02 实际发生的 bug。 */
  if (!judged.ok) {
    const kind = judged.errorKind || aiReview.AI_ERROR_KIND.NETWORK;
    logger.warn('AI 判定失败', { checkinId: ck.id, err: judged.aiError, kind, priorFailures });

    if (kind === aiReview.AI_ERROR_KIND.TIMEOUT) {
      /* ---- 超时：两次提交口径 ---- */
      if (priorFailures < 1) {
        /* 第 1 次 → 让用户重试，什么都不写 */
        return {
          ok: false,
          code: 'AI_TIMEOUT',
          checkinId: ck.id,
          randomWord,
          issues: [],
          message: '识别有点慢，请再点一次提交',
        };
      }

      /* 第 2 次及以后 → 放行（体重用兜底值） */
      logger.info('AI 连续超时，放行本次打卡', { checkinId: ck.id, priorFailures });
    } else {
      /* ---- 服务不可用（401 / 5xx / 网络）：永不通过 ----
       * ⚠️ 这里【绝不能放行】——
       *   服务没接通的时候放行，等于「AI 判定形同虚设」，
       *   用户拍张风景照都能打卡成功。 */
      logger.error('AI 服务不可用，本次打卡不放行', { checkinId: ck.id, kind });
      return {
        ok: false,
        code: 'AI_UNAVAILABLE',
        checkinId: ck.id,
        randomWord,
        issues: [],
        message: '网络异常，识别服务暂时不可用，晚点再试',
      };
    }
  }

  /* ---- 照片不合格 → 什么都不写，让用户重拍重提 ----
   * ⚠️ 这里必须【在上传 COS 之前】返回 ——
   *   不合格的照片永远不该进 COS（也不该进数据库）。
   *   数据库里 checkin 保持 status='pending'、photo_url 为空，
   *   跟「这天完全没打卡」是同一个状态：
   *     · 用户可以无限次重提（不会撞「已经错过补卡窗口」那道闸）
   *     · 凌晨断卡判定照常工作，重拍多少次都不多扣一次断卡 */
  if (judged.issues && judged.issues.length > 0) {
    logger.info('打卡照片不合格，未落库', {
      flagId, day,
      /* ⚠️ 用户只看到一条（最该先改的），这里记完整清单便于排查 */
      issues: judged.issues.map(function (x) { return x.code; }).join(','),
      allIssues: (judged.allIssues || []).join(','),
    });
    return {
      ok: false,
      code: 'PHOTO_REJECTED',
      checkinId: ck.id,
      randomWord,
      /* ⚠️ 这里只放【一条】—— 用户一次只改一件事 */
      issues: judged.issues,
      /* ⚠️ 完整清单只给日志/面板排查用，不发给小程序用户 */
      allIssues: judged.allIssues || [],
      message: '照片有点问题，请按提示重拍',
    };
  }

  /* ---- 判定通过 → 这时才上传 COS ---- */
  let finalPhotoUrl = photoUrl || '';
  if (hasBuffer) {
    try {
      const up = await cos.uploadCheckinPhoto(photoBuffer, photoExt || 'jpg');
      finalPhotoUrl = up.url;
    } catch (e) {
      /* COS 上传失败 → 打卡不能算成功（照片是物证，必须存下来）*/
      logger.error('打卡照上传 COS 失败', { checkinId: ck.id, err: e.message });
      throw new BizError(ERR.SERVER, '照片保存失败，请重试');
    }
  }

  /* ---- 体重：AI 读到就用 AI 的，读不到就用兜底值 ----
   * ⚠️ 0 是危险的假数据（结算时会当成「达标」）——
   *   所以任何时候都不能把 0 当体重写进去。 */
  let finalWeight = weightVal;
  if (judged.scaleReading !== null && judged.scaleReading !== undefined
      && isFinite(judged.scaleReading) && judged.scaleReading > 0) {
    finalWeight = Number(judged.scaleReading.toFixed(2));
  } else if (!hasWeight) {
    /* AI 没读到体重（降级放行 / AI 没开）→ 沿用上一次已知体重 */
    const prev = await db.queryOne(
      'SELECT cur_weight, start_weight FROM flag WHERE id = ?',
      [flagId]
    );
    finalWeight = normalizeWeight(prev && prev.cur_weight)
      ?? normalizeWeight(prev && prev.start_weight)
      ?? 0;
  }

  /* ---- 落库 ----
   * ⚠️⚠️ 这里【绝对不能写 status】！
   *   「写 status='ok'」的权限归 applyVerdict 独占（它有幂等保护）——
   *   如果这里先写了 status='ok'，applyVerdict 里的
   *   `AND status <> 'ok'` 条件就永远不成立，
   *   结果是【打卡天数永远不 +1】（正常流程直接坏掉）。
   *
   *   这里只写「照片、体重、留言、是否节点日」这些内容字段。 */
  await db.execute(
    `UPDATE checkin
        SET weight = ?, handwrite = ?, photo_url = ?, note = ?,
            is_node_day = ?, updated_at = NOW()
      WHERE id = ?`,
    [
      finalWeight, handwriteText, finalPhotoUrl, noteText,
      R.isNodeDay(f.period_days, day) ? 1 : 0,
      ck.id,
    ]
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

  /* 当前体重跟着更新（首页主卡显示它） */
  if (finalWeight > 0) {
    await db.execute('UPDATE flag SET cur_weight = ? WHERE id = ?', [finalWeight, flagId]);
  }

  /* ---- 计入打卡天数 / 重算连续天数 ----
   * ⚠️ 复用官方的 applyVerdict —— checked_days / streak 的算法完全一致，
   *    不在这里重写一遍。
   * ⚠️ reason 里要说清楚「这次是不是真的判定过」——
   *    超时放行的那次，ai_verdict 存的是「AI 超时后放行」，
   *    以后人工查这条记录时能看出来它跟「正常判定通过」不是一回事。 */
  await applyVerdict({
    checkinId: ck.id,
    flagId,
    day,
    verdict: 'ok',
    score: null,
    /* ⚠️ ai_verdict 是给用户看的短文案（打卡记录列表会显示它），
     *   ai_reason 是给排查看的详细依据 —— 两个字段分开存。 */
    verdictText: judged.ok ? '判定通过' : 'AI 超时后放行',
    reason: judged.ok ? 'AI 判定通过' : 'AI 连续超时，第 2 次提交后放行',
  });

  /* ---- 节点日打卡通过 → 通知见证席去判定 ----
   * ⚠️ 2026-12-03：新增推送
   *   以前没有这一下 —— 见证席只能自己刷面板才知道要判。
   *   现在打卡一通过就推给该局所有已接受的见证席。
   *
   * ⚠️【只在节点日推】
   *   非节点日的打卡不需要见证席判定（节点日才是「称重」节点）。
   *
   * ⚠️【这里能推，是因为走到这一步照片一定在 COS 上了】
   *   submitCheckin 的顺序是：
   *     AI 判定通过 → 上传 COS → 写 photo_url → applyVerdict 写 status='ok'
   *   所以「status='ok'」就等价于「照片已经在了」。
   *
   * ⚠️【通知类型用 verdict_todo】
   *   它跟 notificationService 的 ACTION_TYPES 对得上，
   *   会出现在「判定·邀请」栏里。 */
  if (R.isNodeDay(f.period_days, day)) {
    await notifyWitnessesToJudge({
      flagId,
      flagTitle: f.title,
      day,
      ownerId: f.user_id,
    });
  }

  logger.info('打卡成功', {
    flagId, day, weight: finalWeight, randomWord,
    extraPhotos: photoList.length, aiOk: judged.ok,
  });

  return {
    ok: true,
    code: '',
    checkinId: ck.id,
    randomWord,
    weight: finalWeight > 0 ? finalWeight : null,
    issues: [],
  };
}

/**
 * 通知这个局的所有见证席「该判定了」
 * ---------------------------------------------------------------------------
 * 【为什么要有这个】
 *   以前见证席只能自己刷面板才知道要判 —— 打卡完了没人告诉他。
 *   现在打卡一通过就推。
 *
 * 【口径】
 *   · 只推给 flag_witness.status='accepted' 的（已接受的才算见证席）
 *   · 通知里带上「这是第几个节点」和节点名
 *   · 已经判过这个节点的人不用再推（verdict 里有记录就跳过）
 *
 * 【为什么推了也不会导致重复判定】
 *   POST /api/witness/verdict 里有幂等保护：
 *     「这个节点你已经判过了」
 *   —— 同一个见证席重复推、重复点，都会被挡住。
 * ---------------------------------------------------------------------------
 */
async function notifyWitnessesToJudge({ flagId, flagTitle, day, ownerId }) {
  try {
    const f = await db.queryOne('SELECT period_days FROM flag WHERE id = ?', [flagId]);
    if (!f) return 0;

    /* 这是第几个节点（day → 节点序号）—— 不是节点日返回 0 */
    const nodeIndex = R.nodeIndexOf(f.period_days, day);
    if (nodeIndex <= 0) return 0;
    const nodeName = R.nodeNames(f.period_days)[nodeIndex - 1] || '节点';

    /* 这个局的所有见证席 */
    const witnesses = await db.query(
      `SELECT fw.user_id FROM flag_witness fw
        WHERE fw.flag_id = ? AND fw.status = 'accepted'`,
      [flagId]
    );
    if (!witnesses.length) return 0;

    /* 已经判过这个节点的人 —— 不重复推 */
    const done = await db.query(
      'SELECT witness_id FROM verdict WHERE flag_id = ? AND node_index = ?',
      [flagId, nodeIndex]
    );
    const doneSet = new Set(done.map(v => v.witness_id));

    let n = 0;
    for (const w of witnesses) {
      if (w.user_id === ownerId) continue;          /* 发起人不是自己的见证席 */
      if (doneSet.has(w.user_id)) continue;         /* 已经判过了 */
      await db.execute(
        `INSERT INTO notification (id, user_id, type, title, content, flag_id)
         VALUES (?, ?, 'verdict_todo', ?, ?, ?)`,
        [
          newId('ntf'), w.user_id,
          `${flagTitle} · ${nodeName}待你判定`,
          '打卡照片已上传，需要你点一下确认',
          flagId,
        ]
      );
      n++;
    }
    if (n > 0) {
      logger.info('已通知见证席去判定', { flagId, nodeIndex, witnesses: n });
    }
    return n;
  } catch (e) {
    /* ⚠️ 通知失败【不能影响打卡结果】——
     *   打卡已经成功了（照片在 COS、status='ok'），
     *   通知只是提醒，推送失败不该把打卡搞失败。
     *   见证席还是能在面板里看到待判节点。 */
    logger.error('通知见证席失败（不影响打卡结果）', {
      flagId, day, err: e.message,
    });
    return 0;
  }
}

/* ===========================================================================
 * 四之二、AI 判定（同步）
 * ========================================================================= */

/**
 * 判定一次打卡照片
 * ---------------------------------------------------------------------------
 * 【两种图片来源】
 *   photoBuffer —— 新路径：服务器内存里的二进制 → 转 base64 data URI
 *   photoUrl    —— 兼容路径：已经有公网地址（开发工具面板 / 历史数据）
 *
 * 【返回】
 *   {
 *     ok:              判定是否成功（false = AI 挂了，不是「照片不合格」）
 *     aiError:         失败原因
 *     scaleReading:    AI 读到的体重（读不到是 null）
 *     handwriteText:   AI 读到的手写内容
 *     issues:          给用户看的问题清单（照片不合格时才非空）
 *   }
 * ---------------------------------------------------------------------------
 */
async function judgeCheckinPhoto({ photoBuffer, photoUrl, photoExt, targetWord, checkinId, userWeight, handwrite }) {
  let photoDataUri = '';
  let photoHash = '';
  const hasBuffer = Buffer.isBuffer(photoBuffer) && photoBuffer.length > 0;
  if (hasBuffer) {
    const mime = guessMime(photoExt);
    photoDataUri = `data:${mime};base64,${photoBuffer.toString('base64')}`;
    photoHash = crypto.createHash('sha256').update(photoBuffer).digest('hex');
  }

  /* ======================================================================
   * 【2026-12-16】AI 生成图拦截 —— 在调模型【之前】做
   * ---------------------------------------------------------------------
   *   起因：带「豆包 AI 生成」水印、文件里还带 TC260 AIGC 标识的图，
   *   同一天提交 5 次，模型前 4 次判存疑、第 5 次判不存疑 → 放行了。
   *
   *   ① 文件元数据里有 AI 生成隐式标识 → 直接拒（确定性，不调模型）
   *   ② 这次打卡【之前】已经被认定过 AI 生成 → 直接拒（堵「换张图 / 裁掉水印再试」）
   *      ⚠️ 只对 AI_GENERATED 做「整天粘滞」—— 它来自确定性标识，实拍照片不会命中；
   *         SUSPICIOUS 是模型的主观判断、会误判实拍，只按【同一张图】粘滞（见下方），
   *         否则一次误判就让用户整天打不了卡、白白断卡扣押金。
   * ====================================================================== */
  if (hasBuffer) {
    const label = aigcLabel.detectAigcLabel(photoBuffer);
    if (label.found) {
      logger.warn('打卡照片带 AI 生成隐式标识，直接拒绝', {
        checkinId, source: label.source, producer: label.producer, photoHash,
      });
      /* ⚠️ 必须留痕 —— 既是合规证据，也是 ② 的粘滞依据 */
      await aiReview.writeAudit({
        checkinId, requestId: '', raw: null, verdict: 'reject_aigc', score: null,
        reason: JSON.stringify({ aigcLabel: true, source: label.source, producer: label.producer, photoHash }),
        costMs: 0,
      });
      return aiGeneratedRejection(targetWord);
    }
  }

  const history = await loadJudgeHistory(checkinId);
  if (history.some(function (h) { return h.aiGenerated; })) {
    logger.warn('本次打卡此前已命中 AI 生成标识，继续拒绝', { checkinId, photoHash });
    return aiGeneratedRejection(targetWord);
  }

  let r;
  try {
    r = await aiReview.reviewCheckin({
      photoDataUri,
      photoUrl,
      userWeight,
      userHandwrite: handwrite,
      randomWord: targetWord,
      checkinId,
      photoHash,
    });
  } catch (e) {
    logger.error('AI 判定异常', { checkinId, err: e.message });
    return {
      ok: false,
      aiError: e.message,
      errorKind: e.kind || aiReview.AI_ERROR_KIND.NETWORK,
      scaleReading: null,
      issues: [],
    };
  }

  /* AI 没开 → 直接放行（不判定，让打卡正常走通），不算失败 */
  if (r.aiEnabled === false) {
    return { ok: true, aiError: '', errorKind: '', scaleReading: null, issues: [] };
  }

  /* AI 挂了 → 交给上层决定「重试」还是「永不通过」
   * ⚠️ errorKind 必须透传 —— 上层靠它区分：
   *   timeout → 两次提交后放行
   *   auth/server/network → 永远不通过 */
  if (!r.ok) {
    return {
      ok: false,
      aiError: r.aiError || 'AI 判定失败',
      errorKind: r.errorKind || aiReview.AI_ERROR_KIND.NETWORK,
      scaleReading: null,
      issues: [],
    };
  }

  /* ---- 同一张图【按哈希】粘滞「存疑」（2026-12-16）----
   *   模型对同一张图的 photo_suspicious 会反复横跳（实测前 3 次 true 第 4 次 false），
   *   不粘滞的话，同一张图多点几次提交总能「抽中」不存疑。
   *   ⚠️ 只看【完全相同的文件】—— 用户重拍一张新照片就是新的判定，不受之前影响，
   *      所以实拍照片被误判一次，重拍就能过，不会整天卡死。 */
  if (photoHash && !r.photoSuspicious && history.some(function (h) {
    return h.photoHash === photoHash && h.photoSuspicious;
  })) {
    logger.info('同一张照片此前判过存疑，沿用存疑结论', { checkinId, photoHash });
    r.photoSuspicious = true;
  }

  /* ---- 照片不合格 → 翻译成给用户看的固定文案 ---- */
  const issues = checkinIssues.describeIssues(r, targetWord);
  const blocking = checkinIssues.blockingIssues(issues);

  if (blocking.length > 0) {
    /* ⚠️【只给用户看最该说的那一条】——
     *   AI 判定不合格时经常同时命中好几个（照片一糊，
     *   字看不清 + 秤读不到 会一起冒出来）。
     *   全倒给用户的话：一屏放不下、用户不知道先改哪个、
     *   改了第一个还是失败（根因是「糊」）→ 挫败感很强。
     *
     *   所以这里【只取优先级最高的那一条】给用户，
     *   其余的留在日志里（排查看得见，用户不用看）。
     *   用户改好重新提交，如果那条还不行，下一次就会轮到它。 */
    const primary = checkinIssues.pickPrimaryIssue(blocking);
    logger.info('打卡照片不合格', {
      checkinId,
      issues: blocking.map(x => x.code).join(','),
      shown: primary ? primary.code : '',
    });
    return {
      ok: true,               /* 判定本身成功了，只是照片不合格 */
      aiError: '',
      scaleReading: r.scaleReading,
      /* ⚠️ 这里只放【一条】—— 前端直接把它渲染成标题 + 正文 */
      issues: primary ? [primary] : [],
      /* ⚠️ 完整问题清单只给日志/排查用，不发给用户 */
      allIssues: blocking.map(x => x.code),
    };
  }

  /* 通过（可能带非阻塞提示，比如 SUSPICIOUS 开关关着时的提示）*/
  return {
    ok: true,
    aiError: '',
    scaleReading: r.scaleReading,
    issues: [],
    warnings: issues,
  };
}

/**
 * 「图片带 AI 生成标识」的统一拒绝结果
 * ---------------------------------------------------------------------------
 *   形状跟 judgeCheckinPhoto「照片不合格」分支一致：ok=true（判定本身成功）+ 一条 issue，
 *   submitCheckin 会按 PHOTO_REJECTED 处理 —— 不落库、不进 COS、用户可以重拍。
 */
function aiGeneratedRejection(targetWord) {
  return {
    ok: true,
    aiError: '',
    scaleReading: null,
    issues: [checkinIssues.makeIssue('AI_GENERATED', String(targetWord || ''))],
    allIssues: ['AI_GENERATED'],
  };
}

/**
 * 读出这次打卡【之前】的每一次 AI 判定（2026-12-16）
 * ---------------------------------------------------------------------------
 *   数据来源：ai_review.reason（aiReview.writeAudit 写进去的 JSON）
 *   返回每条记录的三个事实：
 *     aiGenerated     —— 文件标识命中（verdict='reject_aigc'）或水印文字命中
 *     photoSuspicious —— 模型判了存疑
 *     photoHash       —— 当时那张图的 sha256（v3 之前的老记录没有，是空串）
 *
 *   ⚠️ 读失败【不拦截】—— 返回空数组，等于「没有历史」，照常走模型判定。
 *      这里只是加固，不能因为它出错把正常打卡卡死。
 */
async function loadJudgeHistory(checkinId) {
  if (!checkinId) return [];
  try {
    const rows = await db.query(
      `SELECT verdict, reason FROM ai_review
        WHERE biz_type = 'checkin' AND biz_id = ?`,
      [checkinId]
    );
    return (rows || []).map(function (row) {
      let p = {};
      try { p = JSON.parse(row.reason || '{}') || {}; } catch (e) { p = {}; }
      return {
        aiGenerated: row.verdict === 'reject_aigc' || checkinIssues.isAiWatermark(p.watermarkText),
        photoSuspicious: p.photoSuspicious === true,
        photoHash: String(p.photoHash || ''),
      };
    });
  } catch (e) {
    logger.warn('读取打卡历史判定失败（不影响本次判定）', { checkinId, err: e.message });
    return [];
  }
}

/**
 * 数一数这个打卡记录已经【超时】过几次
 * ---------------------------------------------------------------------------
 *   口径：ai_review 表里 biz_id = checkinId 且 verdict = 'error_timeout' 的条数。
 *
 *   ⚠️⚠️ 【只数超时，不数服务不可用】
 *     'error_timeout'  = 模型太慢 → 可以「两次提交后放行」
 *     'error_service'  = 401 / 5xx / 网络不通 → 【永远不通过】
 *
 *   如果把 401 也数进来，它第 2 次就会被当成「超时放行」——
 *   等于 AI 从头到尾没工作过，用户照样能打卡成功。
 *   （2026-12-02 实际发生的 bug 就是这个。）
 *
 *   ⚠️ 用数据库计数而不是前端传参 ——
 *     用户刷新页面、换设备重试都照样生效。
 */
async function countAiFailures(checkinId) {
  try {
    const row = await db.queryOne(
      `SELECT COUNT(*) AS c FROM ai_review
        WHERE biz_type = 'checkin' AND biz_id = ? AND verdict = 'error_timeout'`,
      [checkinId]
    );
    return row ? Number(row.c) || 0 : 0;
  } catch (e) {
    logger.error('AI 失败次数统计出错', { checkinId, err: e.message });
    return 0;
  }
}

/**
 * 按扩展名猜图片 MIME（决定 base64 data URI 的前缀）
 * ⚠️ 方舟要求 mime_type 必须跟实际格式一致，猜错会直接报错。
 */
function guessMime(ext) {
  const e = String(ext || '').toLowerCase().replace(/[^a-z]/g, '');
  if (e === 'png') return 'image/png';
  if (e === 'webp') return 'image/webp';
  return 'image/jpeg';
}


/**
 * 把判定结果写回 checkin，并同步 flag 的打卡统计
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-02：【幂等化】—— 同一天被并发判定通过时，checked_days 只 +1
 *
 * 【为什么需要】
 *   原来这里是无条件 `checked_days + 1`。
 *   如果同一天的两个请求都判定通过（比如用户开了两个小程序、
 *   或者慢网时狂点提交），打卡天数会被【+2】——
 *   进度条会超过实际天数，结算时的「打卡够天数」判定也跟着错。
 *
 *   ⚠️ 这是 v1 就有的老问题（v1 写的是 status='pending'，
 *      两个并发请求都能通过 `ck.status === 'ok'` 那道检查）。
 *
 * 【怎么修】
 *   把「写 status='ok'」的权限收归本函数独占：
 *   UPDATE 加上 `AND status <> 'ok'` 条件，
 *   affectedRows === 0 说明「别人已经写过这一条了」→ 直接跳过计数。
 *
 * 【不影响正常流程】
 *   单次提交时 status 一定不是 'ok'（submitCheckin 已经拦过了），
 *   UPDATE 一定命中，行为跟原来完全一样。
 *
 * 【⚠️ 2026-12-05：这里同时写 passed_at —— 判定窗口的起算点】
 *   判定窗口（48 小时）改成从【打卡通过的那一刻】起算
 *   （原来是从「节点日 00:00」起算，晚上打卡的人只剩 1 小时）。
 *
 *   为什么写在这里：
 *     · 这是【唯一】写 status='ok' 的地方（有幂等保护）
 *     · 所以「通过的那一刻」在这里最准 —— 就是 AI 判定完成的瞬间
 *   为什么不能写别处：
 *     · submitCheckin 里写 → 那是「提交」，AI 还没判完
 *     · 用 updated_at 凑 → 它会被「补随机词」等操作刷新，语义不对
 *
 *   老数据 passed_at 是 NULL → 后端算截止时间时自动退回按节点日算，
 *   历史显示不变（详见 migrations/009_checkin_passed_at.sql）。
 */
async function applyVerdict({ checkinId, flagId, day, verdict, score, reason, verdictText }) {
  /* ⚠️ 只有「判定为通过」才需要做幂等保护 ——
     其它状态（pending / rejected）的重复写入没有副作用。 */
  if (verdict === 'ok') {
    const res = await db.execute(
      `UPDATE checkin
          SET status = 'ok', ai_verdict = ?, ai_score = ?, ai_reason = ?,
              passed_at = NOW(), updated_at = NOW()
        WHERE id = ? AND status <> 'ok'`,
      [verdictText || reason || '', score, reason || '', checkinId]
    );

    /* affectedRows === 0 → 这一条已经被别的请求判定通过了 → 不能再计数 */
    if (res && Number(res.affectedRows) === 0) {
      logger.info('打卡已由其它请求判定通过，跳过重复计数', { checkinId, flagId, day });
      return;
    }
  } else {
    await db.execute(
      `UPDATE checkin
          SET status = ?, ai_verdict = ?, ai_score = ?, ai_reason = ?, updated_at = NOW()
        WHERE id = ?`,
      [verdict, reason || '', score, reason || '', checkinId]
    );
  }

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

  /* ⚠️ 2026-12-08：最后一天通过后立刻检查结算
   *   0 见证席 → solo_ok 立刻结；有见证席 → 仍看投票 / 48h / 审核。
   *   非末日打卡不影响（trySettleIfReady 里 plan 会判定还没到时机）。 */
  const flagRow = await db.queryOne('SELECT period_days FROM flag WHERE id = ?', [flagId]);
  if (flagRow && Number(day) === Number(flagRow.period_days)) {
    await trySettleIfReady(flagId);
  }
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
      /* ⚠️ 2026-12-07：见证席投「作弊 / 存疑」不再直接算作弊成立 ——
       *   那只会把这条打卡转人工审核（routes/witness.js /verdict）。
       *   作弊成立只能由人工审核「不通过 + 造假」认定，走 opt.cheatEstablished。
       *   （人工审核 24 小时内没处理 → 先按没作弊结算，之后审核不通过再事后补扣，
       *     见 services/postReview.js） */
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
    /* ⚠️ 2026-12-02：体重改由 AI 从打卡照片里读，
     *   AI 没读到秤面读数时这一列是 0 —— 0 不是「真的 0 公斤」，
     *   所以每一处读体重都必须过 normalizeWeight（0 → null）。
     *
     *   取最终体重的顺序（跟原逻辑一致，只是加了归一化 + 多一级回退）：
     *     ① 最近一次【打卡通过】的节点日体重
     *     ② ①读不到（0 / null）→ 回退到 flag.cur_weight（最近一次 AI 读到的体重）
     *     ③ 还是没有 → null → rules.judgeOutcome 判「缺少最终体重数据，判负」
     */
    const finalWeight = (finalCk ? normalizeWeight(finalCk.weight) : null)
      ?? normalizeWeight(f.cur_weight);

    let outcome = R.judgeOutcome({
      periodDays: f.period_days,
      checkedDays: f.checked_days,
      finalWeight,
      targetWeight: Number(f.target_weight),
      breaks: f.breaks,
      cheatEstablished: cheatEstablished || !!opt.cheatEstablished,
    });

    /* ⚠️ 2026-12-07：人工审核「不合规」（非作弊）→ 终止这一局并判负
     *   · 不走 flag_cheat 的 -30，信用分按普通失败扣（下面 flag_fail_N）
     *   · 作弊优先：已经判作弊的不降级成 invalid */
    if (opt.forceInvalid && outcome.reason !== 'cheat') {
      outcome = { success: false, reason: 'invalid', reasonText: '打卡审核不通过，终止判负' };
    }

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
          source: 'settle',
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
       实收 0（0 元局 / 总开关免收）→ 不能说「押金已退」（虚假告知）；
       实收 > 0 → 写「预计 1 个工作日内原路退回」（微信退款到账有延迟）。 */
    const unpaidRound = paid <= 0;
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        newId('ntf'), f.user_id,
        outcome.success ? 'flag_success' : 'flag_failed',
        outcome.success ? '你成功了' : '这次没成',
        unpaidRound
          ? (outcome.success
            ? `达标！本局未收押金，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`
            : `${outcome.reasonText}。本局未收押金，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`)
          : (outcome.success
            ? `达标！押金 ${dep.refund} 元预计 1 个工作日内原路退回，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`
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
 * 取消自己的 Flag
 * ---------------------------------------------------------------------------
 * 【产品口径 · 2026-12-08】
 *   筹备期 / 进行中 都可以取消；取消 = 视为失败结算：
 *     · 押金按信用档 failRate 扣收，余额原路退
 *     · 信用分按普通失败扣（flag_fail_N）
 *     · 状态 → cancelled（展示「发起人主动取消」），进程全部结束
 *
 * 【不能取消】
 *   · settling / 终态
 *   · 待结算（最后一天已打卡通过，只等见证/审核）—— 跟前端 waitingSettle 对齐
 */
/**
 * 支付失败软作废（未付押金）
 * ---------------------------------------------------------------------------
 * 【跟 cancelFlag 的区别】
 *   · 不扣信用分、不退款（本来就没收钱）
 *   · 回滚 flags_created（避免一次失败吃掉「新人 0 元」资格）
 *   · 关闭未完成订单
 * 【什么时候用】
 *   下单失败 / 调起支付失败 / 用户取消支付 → 局不应留在筹备期。
 */
async function abortUnpaidFlag(userId, flagId, reason) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
  /* 已作废 → 幂等成功（前端可能重复调 abort） */
  if (f.status === 'cancelled' && Number(f.deposit_paid) <= 0) {
    return { id: flagId, status: 'cancelled', aborted: true, already: true };
  }
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '只有筹备中且未付的局可以作废');
  }
  const paid = Number(f.deposit_paid) || 0;
  if (paid > 0) {
    throw new BizError(ERR.CONFLICT, '已收到押金，不能作废，请走取消流程');
  }
  /* 0 元档 / 内测免收（deposit_status=free 或 paid 但实收 0）——
   *   free 本来就不该走支付失败；paid+0 是内测免收，已算立成。 */
  if (f.deposit_status === 'free') {
    throw new BizError(ERR.CONFLICT, '0 元档无需作废');
  }
  if (f.deposit_status === 'paid' && paid === 0) {
    throw new BizError(ERR.CONFLICT, '这局已免收押金，无需作废');
  }

  const note = String(reason || '支付未完成作废').slice(0, 200);
  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE flag
          SET status = 'cancelled', result = 'failed', lost_amount = 0, credit_delta = 0,
              settled_at = NOW(), settle_note = ?, deposit_status = 'none'
        WHERE id = ? AND status = 'prep' AND COALESCE(deposit_paid, 0) = 0`,
      [note, flagId]
    );
    await tx.execute(
      `UPDATE pay_order SET status = 'closed'
        WHERE flag_id = ? AND status IN ('created','paying')`,
      [flagId]
    );
    await tx.execute(
      'UPDATE user SET flags_created = GREATEST(0, flags_created - 1) WHERE id = ?',
      [userId]
    );
    try {
      await closeRecruitOfFlag(tx, flagId, f.title);
    } catch (e) {
      logger.warn('作废局关闭招募失败', { flagId, err: e.message });
    }
  });
  logger.info('未付押金局已作废', { flagId, userId, note });
  return { id: flagId, status: 'cancelled', aborted: true };
}

async function cancelFlag(userId, flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
  if (f.status !== 'prep' && f.status !== 'running') {
    throw new BizError(ERR.CONFLICT, '只有筹备中或进行中的 Flag 可以取消');
  }
  const okSet = await flagPhase.lastDayOkSet([f]);
  if (flagPhase.isWaitingSettle(f, okSet)) {
    throw new BizError(ERR.CONFLICT, '待结算的 Flag 不能取消');
  }

  const paid = Number(f.deposit_paid) || 0;
  const owner = await db.queryOne('SELECT credit_score FROM user WHERE id = ?', [f.user_id]);
  const creditTierName = R.creditTierOf(Number(owner.credit_score));
  const dep = R.settleDeposit(paid, creditTierName, false);

  const tier = f.tier || 'T0';
  const creditDelta = R.settleCreditDelta(f.period_days, tier, false);
  const evKey = `flag_fail_${f.period_days}`;
  const newCredit = R.applyCredit(Number(owner.credit_score), creditDelta);

  let refundError = '';
  if (paid > 0 && dep.refund > 0) {
    try {
      const { refundDeposit } = require('../services/wechatPay');
      await refundDeposit({
        flagId,
        refundAmount: dep.refund,
        source: 'cancel',
        reason: `发起人取消，扣收 ${dep.deduct} 元，退还余额`,
      });
    } catch (e) {
      refundError = e.message;
      logger.error('取消退款失败', { flagId, err: e.message });
    }
  }

  const reasonText = '发起人主动取消';
  await db.execute(
    `UPDATE flag
        SET status = 'cancelled', result = 'failed', lost_amount = ?, credit_delta = ?,
            settled_at = NOW(), settle_note = ?
      WHERE id = ?`,
    [
      dep.deduct,
      creditDelta,
      reasonText + (refundError ? `（退款异常：${refundError}）` : ''),
      flagId,
    ]
  );
  await db.execute('UPDATE user SET credit_score = ? WHERE id = ?', [newCredit, f.user_id]);
  await db.execute(
    `INSERT INTO credit_log (id, user_id, flag_id, event, delta, raw_delta, tier_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId('cl'), f.user_id, flagId, evKey,
      creditDelta, R.CREDIT_EVENTS[evKey] ? R.CREDIT_EVENTS[evKey].raw : creditDelta,
      tier, reasonText,
    ]
  );

  /* 收尾：招募 / 未回应邀请 / 待审 / 助推队列 / 记录卡 / 通知 */
  await closeRecruitOfFlag(db, flagId, f.title);
  await db.execute(
    `UPDATE flag_witness SET status = 'removed'
      WHERE flag_id = ? AND status = 'invited'`,
    [flagId]
  );
  const checkins = await db.query('SELECT id FROM checkin WHERE flag_id = ?', [flagId]);
  for (const c of checkins || []) {
    await db.execute(
      `UPDATE audit
          SET status = 'rejected', pending_key = NULL, review_note = ?,
              reviewer = 'system', reviewed_at = NOW()
        WHERE status = 'pending' AND biz_type = 'checkin' AND biz_id = ?`,
      ['发起人已取消 Flag', c.id]
    );
  }
  try {
    await db.execute(
      `UPDATE boost_queue SET done = 1 WHERE flag_id = ? AND done = 0`,
      [flagId]
    );
  } catch (e) { /* 表未建时忽略 */ }

  /* 取消不进「分享记录卡」：无 failed 终态展示，也不写 record_card */
  try {
    await db.execute('DELETE FROM record_card WHERE flag_id = ?', [flagId]);
  } catch (e) { /* 表未建时忽略 */ }

  const unpaidRound = paid <= 0;
  await db.execute(
    `INSERT INTO notification (id, user_id, type, title, content, flag_id)
     VALUES (?, ?, 'flag_failed', ?, ?, ?)`,
    [
      newId('ntf'), f.user_id,
      '你取消了这个 Flag',
      unpaidRound
        ? `${reasonText}。本局未收押金，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`
        : `${reasonText}。扣收押金 ${dep.deduct} 元，信用分 ${creditDelta >= 0 ? '+' : ''}${creditDelta}`,
      flagId,
    ]
  );

  logger.info('Flag 已取消（按失败结算）', {
    flagId, deduct: dep.deduct, refund: dep.refund, creditDelta,
  });
  return {
    ok: true,
    refunded: dep.refund,
    deducted: dep.deduct,
    creditDelta,
    refundError: refundError || undefined,
  };
}

/**
 * 发起人提前结束筹备期 → 进入进行中
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-07 新增
 *   用户口径：24 小时太久；不要见证人 / 人已齐时，应能立刻开始打卡。
 *
 * 【和定时任务到期转正的差别】
 *   syncLifecycles 到期时【不改】start_date / end_date（建局时已按 prep_end_at 算好）。
 *   提前结束必须【重算】日期：否则生效日还在「明天」，今天没法打卡。
 *
 * 【副作用（跟到期转正一致）】
 *   · 未回应的邀请 → removed
 *   · 按已接受人数拍档位
 *   · 关招募、发「筹备期结束」通知
 *
 * @param {string} userId 发起人
 * @param {string} flagId
 * @returns {Promise<{id,status,tier,attended,startDate,endDate}>}
 */
async function endPrepFlag(userId, flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '只有筹备期内才能结束筹备');
  }

  const now = new Date();
  const { startDate, endDate } = R.calcDates(f.period_days, now);

  await db.execute(
    `UPDATE flag SET prep_end_at = ?, start_date = ?, end_date = ? WHERE id = ?`,
    [now, startDate, endDate, f.id]
  );
  await db.execute(
    'UPDATE checkin SET check_date = ? WHERE flag_id = ? AND day_index = 1',
    [startDate, f.id]
  );

  let tier = 'T0';
  let attended = 0;

  await db.transaction(async (tx) => {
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
    await closeRecruitOfFlag(tx, f.id, f.title);
  });

  logger.info('发起人提前结束筹备期', { flagId: f.id, userId, tier, attended });
  return {
    id: f.id,
    status: 'running',
    tier,
    attended,
    startDate,
    endDate,
  };
}

module.exports = {
  createFlag,
  getFlag,
  submitCheckin,
  settleFlag,
  trySettleIfReady,
  cancelFlag,
  abortUnpaidFlag,
  endPrepFlag,
  syncLifecycles,
  applyVerdict,
  ensureCheckin,
  refreshTierByWitness,
  currentTierOf,
  /* ⚠️ 2026-12-03：通知见证席去判定（打卡通过后推送） */
  notifyWitnessesToJudge,
  /* ⚠️ 2026-12-16：导出给 tests/aigc-guard.test.js 直接测判定分支，业务代码不要直接调 */
  judgeCheckinPhoto,
};
