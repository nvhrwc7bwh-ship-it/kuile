/**
 * 亏了 · 正式上线版 · 见证席接口
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   GET  /api/witness/tasks              我的见证任务（待判定）
 *   GET  /api/witness/panel/:flagId      见证席面板（某局的判定入口）
 *   POST /api/witness/invite             邀请好友当见证席
 *   POST /api/witness/respond            响应邀请（接受/拒绝）
 *   POST /api/witness/verdict            提交判定
 *   GET  /api/witness/pool               见证席候选池
 *   POST /api/witness/pool/apply         申请进入候选池
 *   POST /api/witness/pool/invite        从候选池邀请
 *   POST /api/witness/recruit            发布招募
 *   POST /api/witness/recruit/apply      报名招募
 *   POST /api/witness/recruit/accept     接受报名
 */
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware/auth');
const { ok, BizError, ERR, newId, addDays, normalizeWeight } = require('../utils');
const R = require('../domain/rules');
const flagService = require('../services/flagService');
const logger = require('../logger');
/* ⚠️ 2026-12-07：判作弊/存疑 → 转人工复核（入队） */
const auditQueue = require('../services/auditQueue');
const witnessCredit = require('../services/witnessCredit');

const router = express.Router();

/* ===========================================================================
 * 见证席分组（demo: witnessFlagCard / witnessNodeTrack / witnessShotRow）
 * ===========================================================================
 * 【一个 Flag 一张卡】
 *   卡头：谁的局 + 目标 + 押金 + 周期
 *   进度：走到哪了
 *   节点条：我判到第几步 / 现在该判哪一步
 *   聚焦点：待判那一步 + 物证照片行 + 「去判定」按钮
 *
 * 【为什么全部在后端算】
 *   demo 里这些是从 STATE 派生的，小程序这边没有全局 STATE，
 *   如果让前端自己拼，就得把「节点 / 判定 / 打卡照」三张表都拉到前端 ——
 *   既费流量又容易和 demo 算得不一样。
 *   后端算一次，前端只显示，结构跟 demo 一一对应。
 * =========================================================================== */

/* ---------------------------------------------------------------------------
 * 判定窗口（参数表 4.1 / 4.3 / 第 13 章）
 * ---------------------------------------------------------------------------
 * 【为什么节点有「截止时间」】
 *   见证席的判定窗口是【节点日之后的 48 小时】——
 *   过了这 48 小时还没表态，就算「未响应」（不算已判定，也不加分）。
 *   见证席面板上要显示「还剩 6 小时」这种倒计时 ——
 *   因为「还剩多久」是【行动压力】，必须一眼看到、不能藏进副标题。
 *
 * ⚠️ 2026-12-03：这段规则【搬到 rules.js 去了】——
 *   原来这里和 routes/flags.js 各写了一份，
 *   而 flags.js 那份调用了一个【从来没定义过的函数】，
 *   导致「今天是节点日」时 GET /api/flags/my 直接 500，首页整个加载不出来。
 *   —— 同一规则写两遍，迟早会出这种错。
 *   现在规则只在 domain/rules.js 一处，这里从那儿取。
 * ------------------------------------------------------------------------- */
/* ⚠️ 2026-12-05：这里原来解构了 JUDGE_WINDOW_HOURS / judgeDeadline，
 *   现在本文件【不再直接用】它们了 ——
 *   判定截止时间改由 R.judgeDeadlineByCheckin() 算（起算点 = 打卡通过时刻），
 *   规则本身收在 rules.js 一处，这里只调用、不再重复解构。
 *   （留着没用的解构会让人以为这里还有第二份口径。）*/

/**
 * 把截止时间算成人话
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-05：统一用【小时】，不用天】
 *   用户口径：「不要用天，用小时倒计时。」
 *
 * 【为什么】
 *   判定窗口是 48 小时 —— 最长也就两天。
 *   写成「还剩 2 天」会让人以为【还有一整天】，
 *   「还剩 47 小时」才让人立刻意识到「只剩不到两天，得赶紧判」。
 *   天这个单位在 48 小时的尺度上太粗，会骗人。
 *
 * 【口径】
 *   已判定      → 「已判定」
 *   已过窗口    → 「窗口已关闭」
 *   ≥ 1 小时    → 「还剩 N 小时」
 *   不足 1 小时 → 「还剩 N 分钟」（最后冲刺要更精确）
 *
 * @param {string} deadlineAt ISO 时间
 * @param {boolean} done       我是不是已经判过了
 * @returns {string}
 */
function judgeDeadlineText(deadlineAt, done) {
  if (done) return '已判定';
  const left = new Date(deadlineAt).getTime() - Date.now();
  if (left <= 0) return '窗口已关闭';
  const hours = Math.floor(left / 3600000);
  if (hours >= 1) return '还剩 ' + hours + ' 小时';
  return '还剩 ' + Math.max(1, Math.floor(left / 60000)) + ' 分钟';
}

/**
 * 组装一个局的见证席视图
 * @param {string} flagId
 * @param {string} viewerId  当前用户（要算「我判到哪一步」）
 * @returns {Promise<object|null>}
 */
async function buildWitnessGroup(flagId, viewerId) {
  const f = await db.queryOne(
    `SELECT f.*, u.nickname AS owner_name, u.avatar_url AS owner_avatar
       FROM flag f JOIN user u ON u.id = f.user_id
      WHERE f.id = ?`,
    [flagId]
  );
  if (!f) return null;

  const period = R.PERIODS[f.period_days];
  const names = R.nodeNames(f.period_days);

  /* ---- 我在这个局的全部判定 ---- */
  const myVerdicts = await db.query(
    'SELECT node_index, decision, reason, decided_at FROM verdict WHERE flag_id = ? AND witness_id = ?',
    [flagId, viewerId]
  );
  const myMap = {};
  myVerdicts.forEach(v => { myMap[v.node_index] = v; });

  /* ---- 这个局的全部判定（做节点条状态）---- */
  const allVerdicts = await db.query(
    `SELECT v.*, u.nickname, u.avatar_url
       FROM verdict v JOIN user u ON u.id = v.witness_id
      WHERE v.flag_id = ? ORDER BY v.node_index ASC`,
    [flagId]
  );

  /* ---- 打卡照（物证）：待判那一步要看的照片 ---- */
  const checkins = await db.query(
    `SELECT id, day_index, weight, photo_url, status, is_makeup, random_word,
            ai_verdict, ai_score, ai_reason, passed_at
       FROM checkin WHERE flag_id = ? ORDER BY day_index ASC`,
    [flagId]
  );
  const photoRows = await db.query(
    `SELECT cp.checkin_id, cp.slot, cp.photo_url, cp.is_cover, c.day_index
       FROM checkin_photo cp JOIN checkin c ON c.id = cp.checkin_id
      WHERE c.flag_id = ? ORDER BY cp.slot ASC`,
    [flagId]
  );
  const photosByDay = new Map();
  photoRows.forEach(p => {
    if (!photosByDay.has(p.day_index)) photosByDay.set(p.day_index, []);
    photosByDay.get(p.day_index).push({ url: p.photo_url, isCover: !!p.is_cover });
  });

  const nodes = period.nodeDays.map((day, i) => {
    const idx = i + 1;
    const nv = allVerdicts.filter(v => v.node_index === idx);
    const agg = R.aggregateVerdict(nv);
    const ck = checkins.find(c => c.day_index === day);
    const mine = myMap[idx];

    /* 节点状态：done=已判定 / now=打卡通过但还没判 / future=还没到 / fail=断卡
     * ⚠️ 2026-12-03：口径收紧了
     *   原来把 status='pending' 也算成 'now'（轮到你判）——
     *   但 'pending' 有两种含义：
     *     ① 还没打卡（checkin 是懒生成的空记录）
     *     ② 打卡了但照片被 AI 拒了，照片还没落库
     *   这两种情况见证席点进去【没照片可判】。
     *
     *   现在口径：
     *     status='ok'       → 打卡通过（照片一定在 COS 上）→ 'now' / 'done'
     *     status='rejected' → 断卡 → 'fail'（发起人自己的失败，见证席不用管）
     *     status='pending'  → 还没打卡 → 'future' */
    let state = 'future';
    if (ck) {
      if (ck.status === 'ok') state = agg.total > 0 ? 'done' : 'now';
      else if (ck.status === 'rejected') state = 'fail';
    }

    /* 节点日 + 判定窗口（48h）
     * ⚠️ 2026-12-05：起算点改成【打卡通过的那一刻】
     *   原来是从「节点日 00:00」起算 —— 晚上 11 点打卡只剩 1 小时，
     *   第二天补卡只剩 24 小时，对见证席不公平。
     *   现在有 passed_at 就用它算，没有（老数据）自动退回节点日。
     *   详见 rules.js 的 judgeDeadlineByCheckin() 与 migrations/009。 */
    const nodeDate = addDays(f.start_date, day - 1);
    /* ⚠️ 2026-12-07：倒计时只有【这天的打卡审核通过之后】才开始算。
     *   没打卡 / AI 还没判完 / 断卡 → 没有截止时间（不能再按节点日倒推，
     *   否则筹备期刚结束，起始称重的倒计时就出现了）。
     *   老数据（status=ok 但 passed_at 为 NULL）仍退回按节点日算。 */
    const windowStarted = !!(ck && ck.status === 'ok');
    const deadlineAt = windowStarted ? R.judgeDeadlineByCheckin(ck.passed_at, nodeDate) : null;

    /* ⚠️【延迟公示】（参数表 4.3）
     *   判定窗口内（48h）只看见【自己的】判定 + 见证门槛进度，
     *   看不见别人判了什么 —— 否则大家会互相抄。
     *   窗口关闭之后，才一次性公示全员判定。
     *   所以这里先算「窗口是否已关闭」，前端据此决定要不要展示 votes。 */
    const closed = windowStarted ? new Date(deadlineAt).getTime() <= Date.now() : false;

    return {
      index: idx,
      day,
      name: names[i],
      date: nodeDate,
      state,
      deadlineAt,
      deadlineText: windowStarted
        ? judgeDeadlineText(deadlineAt, !!mine)
        : (mine ? '已判定' : (state === 'fail' ? '发起人断卡' : '打卡审核通过后开始倒计时')),
      closed,
      /* 我在这一步的判定（pass / cheat / doubt / null）*/
      mine: mine ? mine.decision : null,
      myReason: mine ? mine.reason : '',
      myAt: mine ? mine.decided_at : '',
      /* 全员的判定汇总 */
      agg: {
        pass: agg.pass,
        cheat: agg.cheatVotes,
        doubt: agg.doubt,
        none: agg.none,
        total: agg.total,
        outcome: agg.outcome,
      },
      /* ⚠️ 窗口没关闭时只回传【我自己的】那一票（延迟公示）*/
      votes: closed
        ? nv.map(v => ({
          witnessId: v.witness_id,
          name: v.nickname,
          avatar: v.avatar_url,
          decision: v.decision,
          reason: v.reason,
          at: v.decided_at,
        }))
        : (mine ? [{
          witnessId: mine.witness_id,
          name: '',
          avatar: '',
          decision: mine.decision,
          reason: mine.reason,
          at: mine.decided_at,
          mine: true,
        }] : []),
      /* 该节点的物证 */
      weight: ck ? normalizeWeight(ck.weight) : null,
      randomWord: ck ? ck.random_word || '' : '',
      photoUrl: ck ? ck.photo_url || '' : '',
      /* AI 筛查结果（demo: AI 筛查结果那三条）*/
      aiVerdict: ck ? ck.ai_verdict || '' : '',
      aiScore: ck && ck.ai_score !== null ? Number(ck.ai_score) : null,
      aiReason: ck ? ck.ai_reason || '' : '',
    };
  });

  /* ---- 待判的那一步：唯一需要聚焦的地方 ----
   * 规则：还没走到（future）的不算；走到但我没判的，才是「轮到你判」。
   *
   * ⚠️【2026-12-05 修复】局已经结束了，就【不算】待判
   * ------------------------------------------------------------------
   * 【症状】
   *   首页弹出「1 个判定等你点」，但那一局早就结算完了。
   *
   * 【根因】
   *   下面这个循环只看了两件事：
   *     ① 这一关走到了没有（state !== 'future'）
   *     ② 我判过这一关没有（!n.mine）
   *   —— 【漏了「这个局还在进行中没有」】。
   *
   *   而打卡记录是【永久】的：结算之后，那一天的 checkin.status
   *   还是 'ok'（那天确实打卡成功了，照片也确实在 COS 上）。
   *   所以「打卡成功 + 我没判过」这个组合在【已结束的局】里同样成立。
   *
   *   更糟的是：这一关的判定窗口（48h）早过了，
   *   点进去提交判定，后端居然【也放行】——
   *   因为 POST /api/witness/verdict 也不查局状态。
   *   等于给了「事后盖章」的口子。
   *
   * 【解法】
   *   局结算了（success / failed / cancelled）→ pending = null。
   *
   * 【⚠️ 为什么不是把整局从返回值里剔除】
   *   「我的」页的「我见证过」半屏【要】显示已结束的局
   *   （分「进行中 / 已结束」两组，见 components/k-witnessList）。
   *   剔掉整局 → 那些局在「我见证过」里会凭空消失。
   *   —— 所以这里只让 pending 变 null，局本身照常返回。
   *     首页待办卡片 → 不再显示 ✅
   *     首页见证局列表 → 已结束的本来就不显示 ✅
   *     「我见证过」半屏 → 已结束的局照常出现在「已结束」组里 ✅ */
  const flagEnded = ['success', 'failed', 'cancelled'].indexOf(f.status) >= 0;
  let pending = null;
  if (!flagEnded) {
    for (const n of nodes) {
      if (n.state === 'future' || n.state === 'fail') continue;
      if (!n.mine) { pending = n; break; }
    }
  }

  /* ---- 待判那一步的物证照片行（固定 4 格，不足补空位）----
   * 【照片从哪来】
   *   打卡主图（checkin.photo_url）+ 补充照片（checkin_photo）都算物证。
   *   demo 的口径是「本次节点对应的打卡照，从新到旧取 4 张」。
   *   见证席判的是「称重有没有被糊弄」，
   *   所以要看的正是那几天的称重打卡照。 */
  let shots = [];
  if (pending) {
    const day = pending.day;
    /* 按天倒序收集照片（新的在前） */
    const byDay = [];
    for (let d = day; d >= 1; d--) {
      const ck = checkins.find(c => c.day_index === d);
      if (!ck) continue;
      const list = [];
      if (ck.photo_url) list.push(ck.photo_url);
      (photosByDay.get(d) || []).forEach(p => {
        if (p.url && list.indexOf(p.url) < 0) list.push(p.url);
      });
      if (list.length) byDay.push({ day: d, urls: list });
    }
    /* 摊平后取前 4 张 */
    byDay.forEach(g => {
      g.urls.forEach(u => {
        if (shots.length >= 4) return;
        shots.push({ day: g.day, src: u });
      });
    });
  }
  const shotSlots = [];
  for (let i = shots.length; i < 4; i++) shotSlots.push({ index: i });

  const doneCount = nodes.filter(n => n.mine).length;

  /* 状态徽章文案（demo: statusPill）*/
  /* 2026-12-07：最后一天已打卡通过 → 「待结算」（数据库状态仍是 running） */
  const waitingSettle = f.status === 'settling' || (f.status === 'running' && checkins.some(function (c) {
    return Number(c.day_index) === Number(f.period_days) && c.status === 'ok';
  }));
  const statusText = waitingSettle ? '待结算' : ({
    running: '进行中',
    broken: '已断卡',
    ending: '即将结算',
    failed: '亏了',
    success: '挣了',
    prep: '筹备中',
  }[f.status] || f.status);

  return {
    flagId,
    owner: { id: f.user_id, name: f.owner_name, avatar: f.owner_avatar },
    title: f.title,
    days: f.period_days,
    totalDays: f.period_days,
    startDate: f.start_date,
    endDate: f.end_date,
    status: f.status,
    statusText,
    /* 筹备截止（毫秒）—— 首页「我见证的」筹备中徽标下倒计时用 */
    prepEndAt: f.prep_end_at ? new Date(f.prep_end_at).getTime() : 0,
    waitingSettle,
    tier: f.tier,
    tierName: R.tierNameOf(f.tier),
    deposit: Number(f.deposit_amount),
    startWeight: Number(f.start_weight),
    targetWeight: Number(f.target_weight),
    curWeight: normalizeWeight(f.cur_weight),
    checkedDays: f.checked_days,
    progress: f.period_days > 0
      ? Math.round((f.checked_days || 0) / f.period_days * 100)
      : 0,
    nodes,
    /* 我判到第几步 */
    done: doneCount,
    total: nodes.length,
    /* 待判那一步（null = 这一局我判完了）*/
    pending,
    pendingId: pending ? pending.index : 0,
    /* 待判那一步的物证照片行 */
    shots,
    shotSlots,
    /* 生活照（如果有）*/
    lifePhotos: Array.from(photosByDay.values())
      .flat()
      .slice(0, 12)
      .map(p => ({ url: p.url })),
  };
}

/* ---------------------------------------------------------------------------
 * 我的见证任务
 * ---------------------------------------------------------------------------
 * 【为什么改成「按局分组」的结构】
 *   demo 的见证席面板是「一个 Flag 一张卡」：
 *     卡头（谁的局 + 目标 + 押金 + 周期）
 *     进度条（走到哪了）
 *     节点条（我判到第几步 / 现在要判哪一步）
 *     聚焦点（待判那一步 + 物证照片行 + 「去判定」按钮）
 *   原来小程序这边给的是「扁平的节点数组」，前端自己拼 ——
 *   结果拼出来的结构和 demo 对不上，而且「待判那一步」没有物证照片。
 *   所以后端直接把面板需要的数据一次算好，前端只负责显示。
 * ------------------------------------------------------------------------ */

router.get('/tasks', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT fw.flag_id, f.title AS flag_title, f.target_weight, f.start_weight,
              f.start_date, f.period_days, f.deposit_amount, f.tier, f.status AS flag_status,
              f.checked_days, f.user_id,
              u.nickname AS owner_name, u.avatar_url AS owner_avatar
         FROM flag_witness fw
         JOIN flag f ON f.id = fw.flag_id
         JOIN user u ON u.id = f.user_id
        WHERE fw.user_id = ? AND fw.status = 'accepted'
        ORDER BY f.end_date ASC`,
      [req.userId]
    );

    const groups = [];
    for (const r of rows) {
      const g = await buildWitnessGroup(r.flag_id, req.userId);
      if (g) groups.push(g);
    }

    /* 待判的排前面 —— 聚焦点在「现在要判的那一步」 */
    groups.sort((a, b) => (b.pending ? 1 : 0) - (a.pending ? 1 : 0));

    /* ---- ⚠️ 2026-12-03：【我有没有申请过见证席】----
     * 【为什么需要】
     *   「申请成为见证席」这个按钮原来跟着「有没有待判的节点」走 ——
     *   所以用户【已经申请成功】、但这个阶段暂时没有待判节点时，
     *   按钮又冒出来了（用户反馈：申请通过了按钮还在）。
     *
     *   正确口径是【申请成功了】（进了候选池）：
     *     · 申请成功（witness_pool 有记录）→ 按钮消失，终身有效
     *     · 没申请 / 申请失败（互动不够 10 次）→ 按钮留着，用户还能再申请
     *
     * ⚠️【为什么还要看 flag_witness】
     *   flag_witness.status='accepted' 是「已经被某个局接受」（已经是见证席），
     *   那是【另一条路径】——
     *   用户可能被朋友直接邀请进局当见证席，从来没申请过。
     *   这时候他也是见证席了，也不该再申请一次。
     *
     *   所以【两条路径都算「已经有资格」】：
     *     ① 进过候选池（witness_pool 有记录）→ 申请过
     *     ② 已经是见证席（flag_witness 有 accepted）→ 被邀请过
     *   两条都满足「终身有效」，按钮都不该再出现。
     *
     * ⚠️【status='closed' 算不算已申请？—— 不算】
     *   witness_pool.status 有三个值：
     *     'open'    在池子里，等人邀请
     *     'invited' 已被邀请
     *     'closed'  【已退出池子】—— 只有 devtool/service.js 在写
     *                （测试账号配置里把候选池开关关掉时）
     *   'closed' 的语义是「退出」，那用户就该能重新申请 ——
     *   而且 /pool/apply 本来就支持重新申请（把 closed 设回 open）。
     *   如果把 'closed' 算成已申请，那些号就永远申请不了了
     *   （按钮消失，但池子里也没有他们，别人也搜不到）—— 死锁。
     *   所以只认 'open' 和 'invited'。 */
    const poolRow = await db.queryOne(
      `SELECT id FROM witness_pool
        WHERE user_id = ? AND status IN ('open', 'invited')
        LIMIT 1`,
      [req.userId]
    );
    const witnessRow = await db.queryOne(
      `SELECT id FROM flag_witness
        WHERE user_id = ? AND status = 'accepted'
        LIMIT 1`,
      [req.userId]
    );
    const applied = !!(poolRow || witnessRow);

    res.json(ok({
      list: groups,
      /* 我有没有申请成功（进了候选池）—— 前端据此决定「申请」按钮要不要显示 */
      applied,
      summary: {
        flags: groups.length,
        pending: groups.filter(g => g.pending).length,
        done: groups.reduce((n, g) => n + g.done, 0),
      },
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 见证席面板（某个局）
 * ------------------------------------------------------------------------ */

router.get('/panel/:flagId', requireAuth, async (req, res, next) => {
  try {
    const flagId = req.params.flagId;
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

    const mine = await db.queryOne(
      `SELECT * FROM flag_witness WHERE flag_id = ? AND user_id = ?`,
      [flagId, req.userId]
    );
    const isWitness = !!(mine && mine.status === 'accepted');

    /* ⚠️ 2026-12-03：【有没有申请成功】（全局）
     *   applied = 我已经有见证席资格了，前端据此决定「申请成为见证席」按钮要不要显示。
     *   ⚠️ 这是【全局】的资格，不是「这个局」的身份 ——
     *     isWitness 是「我是这个局的见证席」，两码事。
     *   ⚠️ 两条路径都算「有资格」：进过候选池 / 已经是见证席（被邀请过）。
     *   口径跟 /api/witness/tasks 的 applied 完全一致。 */
    const poolRow = await db.queryOne(
      `SELECT id FROM witness_pool
        WHERE user_id = ? AND status IN ('open', 'invited')
        LIMIT 1`,
      [req.userId]
    );
    const witnessRow = await db.queryOne(
      `SELECT id FROM flag_witness
        WHERE user_id = ? AND status = 'accepted'
        LIMIT 1`,
      [req.userId]
    );
    const applied = !!(poolRow || witnessRow);

    const g = await buildWitnessGroup(flagId, req.userId);
    if (!g) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

    const accepted = Number(
      (await db.queryOne(
        `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
        [flagId]
      )).c
    );

    res.json(ok(Object.assign({}, g, {
      /* 我是这个局的见证席 */
      isWitness,
      /* 我有没有申请成功（进了候选池）—— 前端据此决定「申请」按钮要不要显示 */
      applied,
      myStatus: mine ? mine.status : 'none',
      judgeCount: R.PERIODS[f.period_days].judgeCount,
      quorum: R.witnessQuorum(accepted, R.PERIODS[f.period_days].judgeCount),
    })));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 邀请见证席
 * ------------------------------------------------------------------------ */

router.post('/invite', requireAuth, async (req, res, next) => {
  try {
    const { flagId, userIds } = req.body || {};
    if (!flagId) throw new BizError(ERR.PARAM, '缺少 Flag ID');
    if (!Array.isArray(userIds) || !userIds.length) throw new BizError(ERR.PARAM, '请选择见证席');

    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
    if (f.user_id !== req.userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
    if (f.status !== 'prep') throw new BizError(ERR.CONFLICT, '筹备期结束后不能再邀请见证席');

    /* ⚠️【为什么这里【不】检查见证席上限】
     *   坑位是「这一局有几个真的在盯的人」，所以上限按【已接受人数】算。
     *   发出邀请只是【意向】—— 对方 48 小时没回应就作废。
     *
     *   如果在这里就卡上限（原来卡的是「已接受 + 本次邀请数」），
     *   就会出现这种死锁：
     *     我已接受 6 人 + 发了 4 个邀请 = 10 → 满了
     *     → 我不能再发邀请 → 那 4 个人里就算有人想接受也进不来
     *     → 而他们不回应就作废、坑位又不会自动释放给我
     *   —— 发起人被自己发出的僵尸邀请锁死。
     *     （2026-12-01 实测：一局 6 accepted + 4 invited，第 7 个真实见证席进不来。）
     *
     *   ✅ 上限守在【接受】那一刻（/respond 和 /recruit/accept）——
     *      谁接受谁算数，超了就不让接受。
     *
     *   —— 这里唯一要拦的是「给自己发邀请」和「重复邀请」，下面已经处理了。 */

    const ttl = new Date(Date.now() + 48 * 3600 * 1000);
    const ids = [];
    for (const uid of userIds) {
      /* ⚠️【自己不能当自己的见证席】
       *   跟 /recruit/apply 同一条规则（demo: recruitingFlags 排除自己的局）。
       *   这里直接跳过 —— 发起人本来就在名单里，再插一条是脏数据。 */
      if (uid === f.user_id) continue;
      const exist = await db.queryOne(
        'SELECT id FROM flag_witness WHERE flag_id = ? AND user_id = ?',
        [flagId, uid]
      );
      if (exist) continue;
      await db.execute(
        `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
         VALUES (?, ?, ?, 'invited', ?, ?)`,
        [newId('fw'), flagId, uid, req.userId, ttl]
      );
      await db.execute(
        `INSERT INTO notification (id, user_id, type, title, content, flag_id)
         VALUES (?, ?, 'witness_invite', '你被邀请当见证席', ?, ?)`,
        [newId('ntf'), uid, f.title, flagId]
      );
      ids.push(uid);
    }
    res.json(ok({ invited: ids.length }, '邀请已发出'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 响应邀请
 * ------------------------------------------------------------------------ */

router.post('/respond', requireAuth, async (req, res, next) => {
  try {
    const { flagId, accept } = req.body || {};
    const row = await db.queryOne(
      'SELECT * FROM flag_witness WHERE flag_id = ? AND user_id = ?',
      [flagId, req.userId]
    );
    if (!row) throw new BizError(ERR.NOT_FOUND, '没有这条邀请');
    if (row.status !== 'invited') throw new BizError(ERR.CONFLICT, '这条邀请已经处理过了');
    if (row.expire_at && new Date(row.expire_at).getTime() < Date.now()) {
      throw new BizError(ERR.CONFLICT, '这条邀请已经过期了');
    }

    /* ⚠️【坑位上限 —— 在【接受】这一刻守，不是在【发出邀请】那一刻】
     *   坑位的意义是「这一局有几个真的在盯的人」，
     *   所以上限要按【已接受的人数】算。
     *
     *   为什么不在发出邀请时守：
     *     发出邀请只是【意向】。对方 48 小时内没回应就自动作废。
     *     如果「已发出未回应」也占坑，
     *     那「我一口气邀了 10 个人，其中 8 个没理我」
     *     就等于「坑位满了，谁也进不来」—— 发起人被僵尸邀请锁死。
     *     —— 2026-12-01 实测就撞上了：一局 6 人已接受 + 4 个未回应邀请，
     *        结果第 7 个真实见证席进不来。
     *
     *   ⚠️ 反过来：真正的守门人必须是这里。
     *     因为「发出邀请」不受人数限制（想邀多少邀多少，
     *     谁接受谁算数），只有【接受】才消耗坑位。
     *     —— 之前这里完全没有检查，是规则的一个洞。 */
    if (accept) {
      const acceptedNow = Number(
        (await db.queryOne(
          `SELECT COUNT(*) AS c FROM flag_witness
            WHERE flag_id = ? AND status = 'accepted'`,
          [flagId]
        )).c
      );
      if (acceptedNow >= R.WITNESS_MAX) {
        throw new BizError(ERR.CONFLICT, `见证席最多 ${R.WITNESS_MAX} 位`);
      }
    }

    await db.execute(
      `UPDATE flag_witness SET status = ?, respond_at = NOW() WHERE id = ?`,
      [accept ? 'accepted' : 'declined', row.id]
    );

    /* ⚠️【档位要随见证人数实时更新】
     *   一个人接受邀请 → 这一局的已接受见证人数 +1 → 档位可能升级
     *   （0人=T0、1-2人=T1、3-4人=T2、5人以上=T3）。
     *   不刷新的话，用户要等到结束筹备期才看得到档位变化。
     *   —— refreshTierByWitness 只在筹备期生效，名单冻结后自动不做事。 */
    let tier = null;
    if (accept) {
      const t = await flagService.refreshTierByWitness(flagId);
      tier = t.tier;
    }

    res.json(ok(
      accept ? { tier: tier } : null,
      accept ? '已接受' : '已拒绝'
    ));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 提交判定
 * ------------------------------------------------------------------------ */

router.post('/verdict', requireAuth, async (req, res, next) => {
  try {
    const { flagId, nodeIndex, decision, reason } = req.body || {};
    if (!['pass', 'cheat', 'doubt'].includes(decision)) {
      throw new BizError(ERR.PARAM, '判定只能是「通过」「判作弊」「存疑」');
    }

    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    /* ⚠️【不能判定自己的局】
     *   跟「自己不能报名自己的召集令」同一条规则（demo: recruitingFlags 排除自己的局）。
     *   —— 这一句要放在【「你是不是见证席」之前】：
     *      发起人本来就在自己的见证席名单里（历史脏数据），
     *      如果先查见证席，会先撞上「你不是见证席」，这条守卫就永远走不到。
     *   —— 绝不能给自己盖章。 */
    if (f.user_id === req.userId) {
      throw new BizError(ERR.FORBIDDEN, '不能判定自己的局');
    }

    /* ⚠️⚠️【2026-12-05 新增】局已经结束了，不能再判定
     * ------------------------------------------------------------------
     * 【为什么这道闸必须有】
     *   判定是【不可反悔】的公开操作，还会影响信用分（+2 / +3 / 0）。
     *   这么重要的操作，【不能靠前端不让你点来保护】——
     *   前端只是界面，随时可能被绕过、也可能出 bug。
     *   真正的边界必须在【服务端】。
     *
     * 【之前漏了会怎样】
     *   一个已经结算的局，如果某个节点的 checkin.status 还是 'ok'
     *   （那天确实打卡成功了），而见证席当时没在这一关投过票 ——
     *   那么：
     *     · 首页会弹出「1 个判定等你点」（已修，见 buildWitnessGroup）
     *     · 点进去提交判定，【后端居然放行】← 这里
     *   等于开了「事后盖章」的口子：局都判完了还能补票，
     *   而结算结果早就定了，补的这票毫无意义、却污染了信用分记录。
     *
     * 【判定放在哪一步】
     *   跟上面「不能判定自己的局」一样，放在【「你是不是见证席」之前】——
     *   一是顺序一致，二是「局结束了」比「你是不是见证席」更根本。
     *
     * 【口径】flag.status 的 ENUM（migrations/001_init.sql）：
     *   prep / running / settling      → 进行中，能判
     *   success / failed / cancelled   → 已结束，不能判 */
    if (['success', 'failed', 'cancelled'].indexOf(f.status) >= 0) {
      throw new BizError(ERR.CONFLICT, '这一局已经结束了，不能再判定');
    }

    const fw = await db.queryOne(
      `SELECT * FROM flag_witness WHERE flag_id = ? AND user_id = ?`,
      [flagId, req.userId]
    );
    if (!fw || fw.status !== 'accepted') {
      throw new BizError(ERR.FORBIDDEN, '你不是这个 Flag 的见证席');
    }

    const period = R.PERIODS[f.period_days];
    const n = Number(nodeIndex);
    if (!Number.isInteger(n) || n < 1 || n > period.judgeCount) {
      throw new BizError(ERR.PARAM, '节点序号不合法');
    }

    const exist = await db.queryOne(
      'SELECT id FROM verdict WHERE flag_id = ? AND node_index = ? AND witness_id = ?',
      [flagId, n, req.userId]
    );
    if (exist) throw new BizError(ERR.CONFLICT, '这个节点你已经判过了');

    /* ⚠️⚠️ 2026-12-03：【打卡状态守卫】没打卡通过就不能判定
     *   见证席判的是「称重有没有被糊弄」——
     *   判据是打卡照片。而【打卡通过 = 照片一定已经在 COS 上了】
     *   （打卡流程是「先传照片 → AI 判定 → 通过」，照片是打卡成功的前提）。
     *   所以只要 status='ok'，物证就一定在，不用单独查照片。
     *
     *   为什么以前没这道闸：
     *     面板和通知都只按「有没有待判节点」显示，
     *     而 checkin 记录是懒生成的（没打卡也有空记录），
     *     所以见证席可能在【还没打卡 / 断卡】的时候点进来提交判定。
     *
     *   三种情况分别对应：
     *     没记录 / status='pending'  → 还没打卡（或者照片还没落库）
     *     status='rejected'           → 断卡（发起人自己的失败，见证席不用管）
     *     status='ok'                 → ✅ 打卡通过，可以判
     *
     *   ⚠️ 这是服务端硬边界 —— 即使前端有 bug，
     *     也不该让见证席在没物证的情况下凭空盖章。 */
    const nodeDay = period.nodeDays[n - 1];
    const ck = await db.queryOne(
      'SELECT id, status FROM checkin WHERE flag_id = ? AND day_index = ?',
      [flagId, nodeDay]
    );
    if (!ck) {
      throw new BizError(ERR.CONFLICT, '这个节点还没打卡，不用判定');
    }
    if (ck.status === 'rejected') {
      throw new BizError(ERR.CONFLICT, '这个节点发起人断卡了，不用判定');
    }
    if (ck.status !== 'ok') {
      throw new BizError(ERR.CONFLICT, '这个节点还没打卡成功，等打卡通过后再判定');
    }

    await db.execute(
      `INSERT INTO verdict (id, flag_id, node_index, witness_id, decision, reason)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [newId('vd'), flagId, n, req.userId, decision, (reason || '').slice(0, 300)]
    );

    /* 通知发起人 */
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'verdict_done', '你的见证席完成了判定', ?, ?)`,
      [newId('ntf'), f.user_id, `${f.title} · 第 ${n} 个节点`, flagId]
    );

    /* ⚠️ 2026-12-07：判「作弊 / 存疑」→ 直接转人工复核（参数表 4.7 / 8.3）
     *   审核单元是「这个节点的打卡」（见 services/auditQueue.js）：
     *   这条打卡平台已经审核过了就不再重复入队；入队失败不能让判定失败
     *   （后台打开待审列表时会自动补扫）。 */
    if (decision === 'cheat' || decision === 'doubt') {
      try {
        if (!(await auditQueue.isCheckinReviewed(ck.id))) {
          await auditQueue.enqueueCheckin(ck.id);
        }
      } catch (e) {
        logger.warn('见证判定转人工复核入队失败（后台会自动补扫）', { flagId, err: e.message });
      }
    }

    /* ⚠️ 2026-12-07：最后一个节点的最后一票投完、又没有待审的人工审核 → 立刻结算
     *   （时机规则见 services/settleSchedule.js；没到时机这里什么都不做，
     *    定时任务会按点兜底）。要放在「转人工审核入队」之后：
     *   这一票是作弊 / 存疑时，审核单已经入队，结算会等审核结果。 */
    await flagService.trySettleIfReady(flagId);

    /* 方案 C：此刻不改信用分，只回待入账文案给前端 Toast */
    const creditHint = witnessCredit.creditHintFor(decision);
    res.json(ok({ creditHint: creditHint }, creditHint.text || '判定已提交'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 候选池
 * ------------------------------------------------------------------------ */

router.get('/pool', requireAuth, async (req, res, next) => {
  try {
    /* ⚠️ 排序维度（demo: POOL_SORTS）
     *   用户口径：「按关联度 · 信用分 · 成立率排序，点击以后，能对候选人进行排序，
     *     之前只是文字，点不了。」
     *   —— 所以这里接受一个 sort 参数，前端用分段控件切换。
     *   小程序这边没有「共同好友」数据（数据库里没有好友表），
     *   所以默认维度退化成【信用分 → 成立率】，其余两个维度照常。 */
    const sort = ['credit', 'rate', 'relation'].indexOf(req.query.sort) >= 0
      ? req.query.sort
      : 'relation';

    const rows = await db.query(
      `SELECT p.*, u.nickname, u.avatar_url, u.credit_score,
              s.interaction_count, s.witness_rate, s.witness_done
         FROM witness_pool p
         JOIN user u ON u.id = p.user_id
         LEFT JOIN user_stat s ON s.user_id = p.user_id
        WHERE p.status = 'open'
        ORDER BY u.credit_score DESC, p.created_at ASC
        LIMIT 100`
    );

    /* ---- 【只读】每个人在这个局的「已邀请 / 已接受 / 已报名」状态 ----
     * ⚠️ 2026-12-04 新增。纯查询，不写库、不碰押金、不碰状态机。
     *
     * 【为什么需要它】
     *   候选池页的「邀请」按钮以前只能靠【前端本地标记】
     *   （点完 invite() 就把 invited 设成 true）——
     *   刷新一下页面，标记就没了，用户能对同一个人反复点「邀请」，
     *   第二次就撞后端那句「这个人已经在名单里了」。
     *   现在后端返回真实状态，按钮态就准了。
     *
     * 【口径：只是「这个人 × 这个局」，不影响别的局】
     *   所有查询都带 flag_id = ? ——
     *   也就是只算【这个人在这一个局】的见证席记录。
     *   · 他在 A 局被我邀请过 → 不影响 A 局以外的任何局
     *   · 他在别人的局当见证席 → 不影响我的局
     *   · 我在别的局邀请过他 → 不影响这个局
     *   （flag_witness 的唯一键是 uk_flag_user (flag_id, user_id)，
     *     本来就是按局记的，所以口径天然就是「这个人 × 这个局」。）
     *
     * 【按钮的四态】
     *   · accepted —— 他已接受，是我的见证席了 → 置灰，文案「已是见证席」
     *   · invited  —— 我发了邀请，他还没回应   → 置灰，文案「待接受」
     *   · applied  —— 他报名了我的召集令       → 置灰，文案「已报名」
     *   · 都没有                            → 可点，文案「邀请」
     *
     * ⚠️【为什么 inList 要包含 accepted】
     *   后端 /pool/invite 的守卫是
     *     `SELECT id FROM flag_witness WHERE flag_id = ? AND user_id = ?`
     *   —— 【不分状态】查到就报「这个人已经在名单里了」。
     *   所以前端也必须把 accepted 当成「不能点」，
     *   否则用户点了就是撞报错。
     *
     * ⚠️【flagId 缺省时的行为】
     *   没有 flagId 就不知道「这个局」是谁的，状态无从谈起。
     *   这时返回全 false —— 按钮保持可点，不报错
     *   （候选池页正常路径一定带 flagId；但别让别的入口进来就 500）。 */
    const poolFlagId = req.query.flagId || '';
    const inListSet = new Set();     /* 这个人在这个局有见证席记录（任何状态） */
    const invitedSet = new Set();    /* status='invited'  —— 我邀了，他没回应 */
    const acceptedSet = new Set();   /* status='accepted' —— 他已是见证席 */
    const appliedSet = new Set();    /* 他报名了我的召集令 */
    if (poolFlagId) {
      /* 这个人在这个局的见证席记录（任何状态）
       * ⚠️ 不加 status 过滤 —— 前面 inList 的注释解释了原因：
       *   后端守卫不分状态，前端也得跟着不分。 */
      const listRows = await db.query(
        `SELECT user_id, status FROM flag_witness WHERE flag_id = ?`,
        [poolFlagId]
      );
      listRows.forEach(function (r) {
        inListSet.add(r.user_id);
        if (r.status === 'invited') invitedSet.add(r.user_id);
        else if (r.status === 'accepted') acceptedSet.add(r.user_id);
      });

      /* 他报名进我这局的召集令（还没被接受/拒绝）
       *
       * ⚠️【为什么拆成两步，不用 JOIN】
       *   写成 `FROM recruit_applicant ra JOIN recruit r ON r.id = ra.recruit_id`
       *   在真 MySQL 上是对的，但在本项目的【内存库测试替身】里
       *   这个 JOIN 会返回空（它的 ON 条件匹配对
       *   「JOIN 表在左、主表在右」这种写法解析不了）。
       *   —— 结果就是测试跑出来的 applied 永远是 false，
       *      真库上却是对的，等于没有测试保护。
       *   所以拆成两步：
       *     ① 先按 flag_id 查这个局的召集令 id
       *     ② 再按 recruit_id 查报名的人
       *   两步都是简单单表查询，内存库和真库行为一致。 */
      const recruitRows = await db.query(
        `SELECT id FROM recruit WHERE flag_id = ?`,
        [poolFlagId]
      );
      const recruitIds = recruitRows.map(function (r) { return r.id; });
      if (recruitIds.length) {
        const appliedRows = await db.query(
          `SELECT user_id FROM recruit_applicant
            WHERE recruit_id IN (${recruitIds.map(() => '?').join(',')})
              AND status = 'applied'`,
          recruitIds
        );
        appliedRows.forEach(function (r) { appliedSet.add(r.user_id); });
      }
    }

    const list = rows.map(p => ({
      userId: p.user_id,
      name: p.nickname,
      avatar: p.avatar_url,
      creditScore: Number(p.credit_score),
      creditTier: R.creditTierOf(p.credit_score),
      interactionCount: Number(p.interaction_count) || 0,
      witnessRate: Number(p.witness_rate),
      witnessDone: Number(p.witness_done) || 0,
      /* ⚠️ 这些状态字段以前是写死的 false（前端只能本地标记）——
       *   现在改成【这个人在这个局】的真实状态，刷新页面也不会丢。
       *
       *   inList   —— 他在这个局已有见证席记录（任何状态）→ 按钮置灰
       *   invited  —— 我邀了，他还没回应                 → 文案「待接受」
       *   accepted —— 他已接受，是我的见证席了           → 文案「已是见证席」
       *   applied  —— 他报名了我的召集令                 → 文案「已报名」 */
      inList: inListSet.has(p.user_id),
      invited: invitedSet.has(p.user_id),
      accepted: acceptedSet.has(p.user_id),
      applied: appliedSet.has(p.user_id),
    }));

    /* 排序（三个维度）—— relation 维度在数据库没有好友关系，
     * 用「互动次数」当作关联度的近似（互动多 = 跟平台关系更近）。 */
    if (sort === 'rate') {
      list.sort((a, b) => (b.witnessRate - a.witnessRate) || (b.creditScore - a.creditScore));
    } else if (sort === 'credit') {
      list.sort((a, b) => (b.creditScore - a.creditScore) || (b.witnessRate - a.witnessRate));
    } else {
      list.sort((a, b) =>
        (b.interactionCount - a.interactionCount) ||
        (b.creditScore - a.creditScore) ||
        (b.witnessRate - a.witnessRate));
    }

    res.json(ok({
      list,
      sort,
      sorts: [
        { key: 'relation', label: '关联度', desc: '互动次数多的优先' },
        { key: 'credit', label: '信用分', desc: '信用分从高到低' },
        { key: 'rate', label: '成立率', desc: '见证席成立率从高到低' },
      ],
    }));
  } catch (e) {
    next(e);
  }
});

router.post('/pool/apply', requireAuth, async (req, res, next) => {
  try {
    const stat = await db.queryOne('SELECT * FROM user_stat WHERE user_id = ?', [req.userId]);
    const interactions = Number(stat && stat.interaction_count) || 0;
    if (interactions < 10) {
      throw new BizError(ERR.PARAM, `需要累计互动 10 次才能进入候选池（当前 ${interactions} 次）`);
    }
    const exist = await db.queryOne('SELECT id, status FROM witness_pool WHERE user_id = ?', [req.userId]);
    if (exist) {
      /* ⚠️ 重新申请时【只】把 'closed' 改回 'open' —— 别动 'invited'
       *   'invited' = 已经被某个局邀请了，
       *   无脑改成 'open' 会把邀请状态洗掉。 */
      if (exist.status === 'closed') {
        await db.execute(`UPDATE witness_pool SET status = 'open' WHERE id = ?`, [exist.id]);
      }
    } else {
      /* ⚠️【status 要显式写 'open'，别依赖数据库默认值】
       *   建表时是 DEFAULT 'open'，真 MySQL 不写也行 ——
       *   但内存库替身（tests/_memdb.js）只写列清单里有的列，
       *   不写就会缺这一列（status 变成 undefined）。
       *   显式写一份，两边行为一致，也不怕将来有人改默认值。 */
      await db.execute(
        `INSERT INTO witness_pool (id, user_id, status, interaction_count)
         VALUES (?, ?, 'open', ?)`,
        [newId('wp'), req.userId, interactions]
      );
    }
    res.json(ok(null, '已进入候选池'));
  } catch (e) {
    next(e);
  }
});

router.post('/pool/invite', requireAuth, async (req, res, next) => {
  try {
    const { flagId, userId } = req.body || {};
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
    if (f.user_id !== req.userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
    if (f.status !== 'prep') throw new BizError(ERR.CONFLICT, '筹备期结束后不能再邀请见证席');
    /* ⚠️【自己不能当自己的见证席】
     *   跟 /recruit/apply 同一条规则（demo: recruitingFlags 排除自己的局）。 */
    if (userId === f.user_id) {
      throw new BizError(ERR.FORBIDDEN, '不能邀请自己当见证席');
    }

    const ttl = new Date(Date.now() + 48 * 3600 * 1000);
    const exist = await db.queryOne(
      'SELECT id FROM flag_witness WHERE flag_id = ? AND user_id = ?',
      [flagId, userId]
    );
    if (exist) throw new BizError(ERR.CONFLICT, '这个人已经在名单里了');

    /* ⚠️【为什么这里【不】检查见证席上限】
     *   跟 /invite 同一条理由：
     *   坑位按【已接受人数】算，发出邀请只是【意向】，不占坑。
     *   —— 上限守在【接受】那一刻（/respond、/recruit/accept）。
     *
     *   ⚠️ 2026-12-01 中间版本这里算的是「已接受 + 已邀请」，
     *      跟 /invite 口径不一致，且会把发起人锁死 —— 已移除。 */

    await db.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
       VALUES (?, ?, ?, 'invited', ?, ?)`,
      [newId('fw'), flagId, userId, req.userId, ttl]
    );
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'witness_invite', '你被邀请当见证席', ?, ?)`,
      [newId('ntf'), userId, f.title, flagId]
    );
    res.json(ok(null, '邀请已发出'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 招募
 * ------------------------------------------------------------------------ */

router.post('/recruit', requireAuth, async (req, res, next) => {
  try {
    /* ⚠️【坑位数默认值 = 见证席上限】
     *   之前默认是 3（硬编码），而见证席上限是 10 ——
     *   于是发布者明明还能再邀 7 个人，点「接受」却被顶「坑位已满」。
     *   现在默认跟 WITNESS_MAX 走，不传就是满额。
     *   显式传了更小的值仍然尊重（前端可以选择要少几个坑）。 */
    const { flagId, slots = R.WITNESS_MAX } = req.body || {};
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
    if (f.user_id !== req.userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
    /* ⚠️ 2026-12-07：只有筹备期可以招募（Flag 开始后见证席名单已冻结） */
    if (f.status !== 'prep') throw new BizError(ERR.CONFLICT, '筹备期已结束，不能再招募见证席');

    const exist = await db.queryOne(
      `SELECT id FROM recruit WHERE flag_id = ? AND status = 'open'`,
      [flagId]
    );
    if (exist) throw new BizError(ERR.CONFLICT, '这一局已经在招募中了');

    const id = newId('rc');
    /* deadline_at 列是 NOT NULL（旧表结构），这里写成「筹备期结束时刻」仅作记录 ——
     *   2026-12-07 起招募是否有效只看这一局还在不在筹备期，不再读这一列。 */
    const deadline = f.prep_end_at ? new Date(f.prep_end_at) : new Date(Date.now() + 24 * 3600 * 1000);
    await db.execute(
      `INSERT INTO recruit (id, flag_id, publisher_id, slots, deadline_at, status)
       VALUES (?, ?, ?, ?, ?, 'open')`,
      [id, flagId, req.userId, Math.min(Number(slots) || R.WITNESS_MAX, R.WITNESS_MAX), deadline]
    );
    res.json(ok({ id }, '招募已发布'));
  } catch (e) {
    next(e);
  }
});

router.get('/recruit/:flagId', requireAuth, async (req, res, next) => {
  try {
    const flagId = req.params.flagId;
    const acceptedRow = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [flagId]
    );
    const acceptedCount = Number(acceptedRow && acceptedRow.c) || 0;

    /* 无招募时仍返回 myStatus / 坑位 —— 分享落地页要靠这个判断「已是见证席 / 已满」 */
    const r = await db.queryOne(
      `SELECT * FROM recruit WHERE flag_id = ? AND status = 'open'`,
      [flagId]
    );
    if (!r) {
      let myStatus = '';
      const myWitness = await db.queryOne(
        `SELECT status FROM flag_witness WHERE flag_id = ? AND user_id = ?`,
        [flagId, req.userId]
      );
      if (myWitness && myWitness.status === 'accepted') myStatus = 'accepted';
      else if (myWitness && myWitness.status === 'invited') myStatus = 'invited';
      res.json(ok({
        open: false,
        slots: R.WITNESS_MAX,
        acceptedCount,
        slotsFull: acceptedCount >= R.WITNESS_MAX,
        myStatus,
      }));
      return;
    }
    const applicants = await db.query(
      `SELECT ra.*, u.nickname, u.avatar_url, u.credit_score
         FROM recruit_applicant ra JOIN user u ON u.id = ra.user_id
        WHERE ra.recruit_id = ? AND ra.status IN ('applied','accepted','declined')
          AND ra.user_id <> ?
        ORDER BY ra.created_at ASC`,
      [r.id, r.publisher_id]
    );

    /* ---- 【只读】我（当前登录的人）在这个局的状态 ----
     * ⚠️ 2026-12-04 新增。纯查询，不写库、不碰押金、不碰状态机。
     *
     * 【取值】
     *   'applied'  我报名了，等对方接受
     *   'invited'  我被邀请了，等我回应
     *   'accepted' 我已经是见证席
     *   ''         都没参与
     *
     * ⚠️ 优先级：accepted > invited > applied
     * ⚠️ 注意：上面的 applicants 查询把发起人排除了，所以这里必须独立查。 */
    let myStatus = '';
    const myApplicant = await db.queryOne(
      `SELECT status FROM recruit_applicant
        WHERE recruit_id = ? AND user_id = ?`,
      [r.id, req.userId]
    );
    if (myApplicant && myApplicant.status === 'accepted') {
      myStatus = 'accepted';
    } else if (myApplicant && myApplicant.status === 'applied') {
      myStatus = 'applied';
    }
    const myWitness = await db.queryOne(
      `SELECT status FROM flag_witness
        WHERE flag_id = ? AND user_id = ?`,
      [flagId, req.userId]
    );
    if (myWitness && myWitness.status === 'accepted' && myStatus !== 'accepted') {
      myStatus = 'accepted';
    } else if (myWitness && myWitness.status === 'invited' && myStatus !== 'accepted') {
      myStatus = 'invited';
    }

    res.json(ok({
      open: true,
      id: r.id,
      slots: R.WITNESS_MAX,
      acceptedCount,
      slotsFull: acceptedCount >= R.WITNESS_MAX,
      /* 2026-12-07：不再返回 deadlineAt —— 没有固定招募窗口了，筹备期结束招募就结束 */
      isMine: r.publisher_id === req.userId,
      myStatus: myStatus,
      applicants: applicants.map(a => ({
        userId: a.user_id,
        name: a.nickname,
        avatar: a.avatar_url,
        creditScore: a.credit_score,
        status: a.status,
        at: a.created_at,
      })),
    }));
  } catch (e) {
    next(e);
  }
});

router.post('/recruit/apply', requireAuth, async (req, res, next) => {
  try {
    const { recruitId } = req.body || {};
    const r = await db.queryOne('SELECT * FROM recruit WHERE id = ?', [recruitId]);
    if (!r) throw new BizError(ERR.NOT_FOUND, '这个招募不存在');
    /* ⚠️【自己不能报名自己发布的召集令】
     *   demo 的规则（state.js 的 recruitingFlags）：
     *   「我自己发起的局不在这里（我是发起人，不是来当见证席的）。」
     *   —— 发起人就是这局的负责人，自己给自己当见证席没有意义，
     *      也会让「已有见证席 N 人」这个数字失真。
     *   所以在这里直接拦住。 */
    if (r.publisher_id === req.userId) {
      throw new BizError(ERR.FORBIDDEN, '不能报名自己发布的召集令');
    }
    if (r.status !== 'open') throw new BizError(ERR.CONFLICT, '招募已经结束了');
    /* ⚠️ 2026-12-07：取消固定 24 小时判断，只看这一局还在不在筹备期 */
    const rf = await db.queryOne('SELECT status FROM flag WHERE id = ?', [r.flag_id]);
    if (!rf || rf.status !== 'prep') {
      throw new BizError(ERR.CONFLICT, '招募已经结束了');
    }
    const exist = await db.queryOne(
      'SELECT id FROM recruit_applicant WHERE recruit_id = ? AND user_id = ?',
      [recruitId, req.userId]
    );
    if (exist) throw new BizError(ERR.CONFLICT, '你已经报名过了');

    /* ⚠️【已经是这个局的见证席的人，不该再报名】
     *   flag_witness 上有唯一键 uk_flag_user (flag_id, user_id) ——
     *   同一个局里同一个人只能有一行。
     *   如果这人已经被邀请过（invited）或已经接受（accepted），
     *   他再报名，发布者一点「接受」就会撞唯一键 →
     *   抛数据库异常 → HTTP 500「服务器开小差了」，用户完全看不懂。
     *
     *   所以在【报名这一层】就挡住：
     *     · 已经是见证席 → 告诉他「你已经是见证席了」，不给报
     *     · 被邀请但还没回应（invited）→ 告诉他去回应邀请
     *   —— 跟 /witness/invite、/witness/pool/invite 的守卫是同一个道理：
     *      先 SELECT 确认，再决定能不能往下走。
     */
    const already = await db.queryOne(
      'SELECT id, status FROM flag_witness WHERE flag_id = ? AND user_id = ?',
      [r.flag_id, req.userId]
    );
    if (already) {
      if (already.status === 'accepted') {
        throw new BizError(ERR.CONFLICT, '你已经是这个局的见证席了');
      }
      throw new BizError(ERR.CONFLICT, '你已经收到这个局的见证席邀请，请先回应');
    }

    await db.execute(
      /* ⚠️ status 显式写 'applied'，不依赖数据库的 DEFAULT ——
       *   建表语句里这列是 ENUM('applied','accepted','declined') DEFAULT 'applied'，
       *   写出来是为了【不依赖默认值】——
       *   换库、导数据、测试替身，行为都一模一样。
       *   值本身跟默认值一致，语义没变。 */
      'INSERT INTO recruit_applicant (id, recruit_id, user_id, status) VALUES (?, ?, ?, \'applied\')',
      [newId('ra'), recruitId, req.userId]
    );
    res.json(ok(null, '报名成功'));
  } catch (e) {
    next(e);
  }
});

router.post('/recruit/accept', requireAuth, async (req, res, next) => {
  try {
    const { recruitId, userId } = req.body || {};
    const r = await db.queryOne('SELECT * FROM recruit WHERE id = ?', [recruitId]);
    if (!r) throw new BizError(ERR.NOT_FOUND, '这个招募不存在');
    if (r.publisher_id !== req.userId) throw new BizError(ERR.FORBIDDEN, '不是你的招募');
    /* ⚠️【自己不能当自己的见证席】
     *   跟 /recruit/apply 同一条规则（demo: recruitingFlags 排除自己的局）。
     *   这里是最后一道保险 —— 正常流程下报名时就已经拦住了，
     *   但如果数据库里有历史脏数据，这里再挡一次。 */
    if (userId === r.publisher_id) {
      throw new BizError(ERR.FORBIDDEN, '不能接受自己的报名');
    }
    /* ⚠️ 2026-12-07：只有筹备期能接受报名（名单只在筹备期可改） */
    if (r.status !== 'open') throw new BizError(ERR.CONFLICT, '招募已经结束了，不能再接受报名');
    const rf = await db.queryOne('SELECT status FROM flag WHERE id = ?', [r.flag_id]);
    if (!rf || rf.status !== 'prep') {
      throw new BizError(ERR.CONFLICT, '筹备期已结束，见证席名单已冻结，不能再接受报名');
    }

    /* ⚠️【坑位上限】
     *   按【已接受人数】跟【见证席上限】比 ——
     *   不再用 recruit.slots 了。
     *
     *   为什么不用 r.slots：
     *     slots 是「这个召集令发出来时想要几个坑」，是发布时的快照。
     *     它有三个问题：
     *       ① 旧召集令的 slots 是历史值（改上限之前是 3），
     *          用户在一个老召集令上继续接受报名就还是被顶「坑位已满」
     *          —— 2026-12-01 实测就撞上了这个。
     *       ② 发布者可以自己传一个很小的 slots（比如 1），
     *          把自己的召集令变成「只能进 1 个人」。
     *       ③ 它跟 /respond、/invite 的口径不统一，规则散在好几处。
     *   —— 现在统一：坑位上限 = R.WITNESS_MAX（10），只有一处定义。
     *
     *   ⚠️ recruit.slots 这一列还留着（表结构不动），
     *     但它现在只是「发布时的意向值」，不再参与判断。 */
    const accepted = Number(
      (await db.queryOne(
        `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
        [r.flag_id]
      )).c
    );
    if (accepted >= R.WITNESS_MAX) {
      throw new BizError(ERR.CONFLICT, `见证席最多 ${R.WITNESS_MAX} 位`);
    }

    /* ⚠️【这个人可能已经是见证席了 —— 必须先查，再插】
     *   flag_witness 上有唯一键 uk_flag_user (flag_id, user_id)，
     *   同一个局里同一个人【只能有一行】。
     *
     *   什么时候会撞上：
     *     ① 这个人之前已经被【邀请】过（status='invited'），又在广场上报名了召集令
     *     ② 这个人之前已经【接受过】邀请，又报名了召集令
     *   两条路都通向同一行 —— 直接 INSERT 会撞唯一键，
     *   抛的是数据库异常（HTTP 500「服务器开小差了」），
     *   用户完全看不懂，而且没有任何补救动作。
     *
     *   ⚠️ 这里的正确处理不是「再插一行」（插不进去），
     *   而是【把已有的那一行改成 accepted】——
     *   报名人本来就是冲着「成为见证席」来的，他已经在名单里，
     *   只需��状态从 invited 推进到 accepted。
     *
     *   跟 /witness/invite、/witness/pool/invite 一样：
     *   先 SELECT 确认，再决定 INSERT 还是 UPDATE。
     */
    const exist = await db.queryOne(
      'SELECT id, status FROM flag_witness WHERE flag_id = ? AND user_id = ?',
      [r.flag_id, userId]
    );
    if (exist) {
      if (exist.status === 'accepted') {
        throw new BizError(ERR.CONFLICT, '这个人已经是见证席了');
      }
      await db.execute(
        `UPDATE flag_witness
            SET status = 'accepted', invited_by = ?, respond_at = NOW()
          WHERE id = ?`,
        [req.userId, exist.id]
      );
    } else {
      await db.execute(
        `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
         VALUES (?, ?, ?, 'accepted', ?)`,
        [newId('fw'), r.flag_id, userId, req.userId]
      );
    }
    await db.execute(
      `UPDATE recruit_applicant SET status = 'accepted' WHERE recruit_id = ? AND user_id = ?`,
      [recruitId, userId]
    );

    /* ⚠️【档位要随见证人数实时更新】—— 同 /respond */
    const t = await flagService.refreshTierByWitness(r.flag_id);

    res.json(ok({ tier: t.tier }, '已加入见证席'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 拒绝报名（见证席召集令）
 * ---------------------------------------------------------------------------
 * ⚠️【本次唯一新增的后端接口】
 *   跟旁边的 /recruit/accept 完全同构，只做一件事：
 *   把这一条报名的状态改成 declined。
 *
 * 【为什么不碰 flag_witness】
 *   拒绝 = 不要这个人当见证席，所以【不占坑位】——
 *   往 flag_witness 插一条记录是错的（那是「已邀请」或「已接受」）。
 *
 * 【为什么不碰 flag 表】
 *   拒绝报名不影响这一局的任何状态 ——
 *   押金、档位、状态机、坑位统计全都不受影响。
 *
 * 【表结构】
 *   recruit_applicant.status 的 ENUM 建表时就是
 *   ENUM('applied','accepted','declined') —— 所以【不需要改表结构】。
 * ------------------------------------------------------------------------- */
router.post('/recruit/decline', requireAuth, async (req, res, next) => {
  try {
    const { recruitId, userId } = req.body || {};
    const r = await db.queryOne('SELECT * FROM recruit WHERE id = ?', [recruitId]);
    if (!r) throw new BizError(ERR.NOT_FOUND, '这个招募不存在');
    if (r.publisher_id !== req.userId) throw new BizError(ERR.FORBIDDEN, '不是你的招募');
    if (r.status !== 'open') throw new BizError(ERR.CONFLICT, '招募已经结束了');

    /* 只能拒绝「还在报名中」的人 —— 已接受/已拒绝的不能重复处理 */
    const row = await db.queryOne(
      `SELECT id, status FROM recruit_applicant WHERE recruit_id = ? AND user_id = ?`,
      [recruitId, userId]
    );
    if (!row) throw new BizError(ERR.NOT_FOUND, '这个人没有报名');
    if (row.status !== 'applied') {
      throw new BizError(ERR.CONFLICT, '这条报名已经处理过了');
    }

    /* ⚠️【最小改动】只改这一行状态 */
    await db.execute(
      `UPDATE recruit_applicant SET status = 'declined' WHERE recruit_id = ? AND user_id = ?`,
      [recruitId, userId]
    );
    res.json(ok(null, '已拒绝'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 加入这一局的见证席（分享/扫码落地页「接受，当见证」）
 * ---------------------------------------------------------------------------
 *   POST /api/witness/join-flag  { flagId }
 *   · 2026-12-08 方案 A：筹备期外人点同意 → 立刻 accepted，发起人不必再审
 *   · 筹备期若还没发布召集令，会自动开招募
 * ------------------------------------------------------------------------ */
router.post('/join-flag', requireAuth, async (req, res, next) => {
  try {
    const flagId = (req.body || {}).flagId;
    if (!flagId) throw new BizError(ERR.PARAM, '缺少 flagId');
    const flagWxacode = require('../services/flagWxacode');
    const r = await flagWxacode.joinFlagAsWitness(req.userId, flagId);
    res.json(ok(r, '已加入见证席'));
  } catch (e) {
    next(e);
  }
});

module.exports = router;
