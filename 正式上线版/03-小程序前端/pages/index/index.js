/**
 * 亏了 · 正式上线版 · 首页
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我今天该干什么」——
 *     · 有正在跑的 Flag → 显示今日打卡卡片
 *     · 筹备期（24 小时）→ 显示倒计时 + 招人
 *     · 没有 → 显示「立一个 Flag」的引导
 *     · 有断卡预警 → 顶部红条提示
 *
 * 【三种状态（对应 demo 的 homeEmpty / homePrep / 进行中）】
 *   ① 没有任何 Flag        → empty-hero 空态引导
 *   ② status === 'prep'   → 24 小时筹备期倒计时（逐秒）+ 招人
 *   ③ 其他（running）      → 打卡主卡
 *   已结算（success/failed/broken）→ 走 ①，文案变成「立下我的 FLAG」
 *
 * 【重要】demo 里已结算的局【不在首页展示】，去「我的 → 我的记录」看。
 *
 * 【本轮新增 · 我见证的 Flag】
 *   demo 的首页三种状态（空态 / 筹备期 / 进行中）底部
 *   都挂着一个「我见证的 Flag」区块 —— 见证关系跟打卡无关，所以三种状态都显示。
 *   · 列表装的是【我正在见证】的局（flag_witness 里我已被接受的那种）
 *   · 哪怕下一个判定节点还没到，这一局照样在列表里
 *   · 点进去走的就是普通的目标详情页（不做特殊跳转）
 *   · 一个都没有 → 显示「还没在见证任何 Flag」+「去见证席面板」按钮
 *
 *   ⚠️【硬边界】后端一行没动。
 *      数据来源就是现成的 GET /api/witness/tasks ——
 *      它返回的 list 就是「我正在见证的局」（按局分组），
 *      每个分组里带 owner（谁的局）、checkedDays/totalDays（进度）、
 *      pending（待我判的那一步）、status/statusText（状态徽标）。
 *      前端只负责把它渲染成 demo 的样子。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');
const creditPopUtil = require('../../utils/creditPop');
const tabBadge = require('../../utils/tabBadge');
const dateUtil = require('../../utils/date');
const { tierNameOf } = require('../../utils/tier');

/* 见证席坑位上限（跟后端 R.WITNESS_MAX 一致，见 utils/store.js） */
const SLOT_MAX = store.WITNESS_MAX;

/* 筹备期倒计时的定时器句柄 */
let prepTimer = null;
/* 「我见证的 Flag」筹备中 · 按分钟刷新的倒计时 */
let witnessPrepTimer = null;

/* ---------------------------------------------------------------------------
 * 见证条轮询（2026-12-02）
 * ---------------------------------------------------------------------------
 * 【为什么需要轮询】
 *   见证席投票后，首页那块「见证条」要跟着变 ——
 *   而见证席是【另一个用户】，他投票不会推消息给发起人。
 *   所以发起人这边只能自己定期重查。
 *
 * 【为什么不一直轮询】
 *   · 没有活跃节点 → 轮询没意义，纯浪费流量
 *   · 窗口关了 / 已有结论 → 结论不会再变，不用轮询
 *   所以只有「待见证」这一档才轮询（witnessBar.poll === true）。
 *
 * 【⚠️ 2026-12-03】见证条现在会【跨天一直显示】（直到判定有结论），
 *   所以「没有活跃节点」= 后端回 todayWitness = null ——
 *   那种情况同样不轮询。
 *
 * 【30 秒】
 *   太短费流量（一次 /api/flags/my 不便宜），太长用户觉得卡。
 *   30 秒是个折中：见证席投完票，用户最多等半分钟就能看到。
 * ------------------------------------------------------------------------- */
const WITNESS_POLL_MS = 30000;
/* 轮询的定时器句柄 */
let witnessPollTimer = null;

/* ---------------------------------------------------------------------------
 * 状态徽标（对齐 demo 的 statusPill / 广场页的 STATUS_PILL）
 * ---------------------------------------------------------------------------
 *   witness/tasks 返回的 statusText 已经是后端算好的中文，
 *   这里只负责挑颜色（跟广场页用同一套口径）。
 * ------------------------------------------------------------------------- */
const PILL_CLS = {
  prep: 'status-pill-soon',
  running: 'status-pill-live',
  settling: 'status-pill-soon',
  success: 'status-pill-live',
  failed: 'status-pill-done',
  cancelled: 'status-pill-done',
  broken: 'status-pill-broke',
};

/**
 * 筹备剩余 · 精确到分钟（首页见证列表徽标下）
 *   有截止时刻 → 「18:24」；已结束 → 「即将开打」；没有截止 → 空
 */
function formatPrepRemainMin(prepEndAt) {
  const endAt = Number(prepEndAt) || 0;
  if (!endAt) return '';
  const ms = endAt - Date.now();
  if (ms <= 0) return '即将开打';
  const totalMin = Math.ceil(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
  return pad(h) + ':' + pad(m);
}

/* ---------------------------------------------------------------------------
 * 「最近一个待判节点还剩多久」
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-05：统一用【小时】，不用天】
 *   用户口径：「不要用天，用小时倒计时。」
 *   判定窗口最长 48 小时 —— 写成「还剩 2 天」会让人以为还有一整天，
 *   「还剩 47 小时」才能让人立刻意识到紧迫。
 *
 * 【为什么要前端再算一遍】
 *   后端 pending.deadlineText 是【服务器算的那一刻】的快照，
 *   页面放着不动不会变。而首页只需要「最近一个」那一个的口径，
 *   自己算一遍最省事、也最准。
 *
 * 【口径统一收在 utils/date.js】
 *   fmtCountdownHours / fmtDurationHours ——
 *   后端 witness.js 的 judgeDeadlineText() 是同一套口径。
 * ------------------------------------------------------------------------- */
const remainTextOf = dateUtil.fmtCountdownHours;

/* ---------------------------------------------------------------------------
 * 见证条
 * ---------------------------------------------------------------------------
 * 【它是什么】
 *   打卡卡下面独立的一块，显示「这个节点被见证了没有」。
 *
 * 【⚠️ 2026-12-03 口径调整】
 *   原来后端只回「今天正好是节点日」的见证情况 ——
 *   节点日第二天这块就消失了，但判定窗口有 48 小时，
 *   用户会看不到「我这天的打卡还没被确认」，
 *   更糟的是判了「作弊 / 存疑」也会被藏起来。
 *   现在后端回「最近一个活跃节点」：
 *     ① 窗口未关   → 待见证（跨天一直显示，直到有结论）
 *     ② 窗口刚关 + 坏结果 → 保留显示
 *     ③ 窗口刚关 + 通过   → 收起
 *
 * 【⚠️ 2026-12-03 补充：必须打卡了才显示】
 *   节点日 = 第 N 天 00:00，判定窗口也从那儿起算 48 小时，
 *   所以「第 1 天早上还没打卡」时窗口天然开着 ——
 *   如果不挡一下，用户还没打卡就看到「起始称重待见证」，
 *   会困惑「我还没打卡，怎么就要被见证了？」
 *   后端已经保证「没打卡不返回」，前端这里再加一道保险（w.checked === false）。
 *
 * 【⚠️ 2026-12-05】判定窗口的起算点改成「打卡通过的那一刻」
 *   原来是从「节点日 00:00」起算 —— 晚上打卡的人只剩 1 小时。
 *   现在后端给 deadlineAt 就是按新口径算好的，
 *   前端只负责显示倒计时、【不自己算】—— 避免两处口径走形。
 *
 * 【四档状态】
 *   wait  待见证（橙）—— 有人投了票但结论还没出来，窗口还开着
 *   none  无人判定（灰）—— 窗口关了，一票都没有
 *   cheat 判定作弊（红）—— 有人判作弊
 *   doubt 存疑（橙）—— 有人判存疑
 *   pass  → 返回 null（整条消失 —— 好结果不用一直挂着）
 *
 * 【⚠️ 为什么「通过」要消失、作弊/存疑要留着】
 *   见证条的价值是「告诉我还没被确认的事」。
 *   判通过了 = 确认完了 = 没必要再提醒；
 *   判作弊/存疑 = 这是【坏消息】，必须让用户看见，不能自动消失。
 *
 * 【⚠️ poll 字段】
 *   只有 wait 档需要轮询（结论还可能变）。
 *   窗口关了、或者已经有结论了 → 结论不会再变，不用轮询。
 *
 * @param {object|null} w  后端 GET /api/flags/my 的 todayWitness
 * @returns {object|null}
 */
function buildWitnessBar(w) {
  if (!w) return null;

  /* ---- ⚠️【第二道保险】没打卡 → 不显示 ----
   *   后端已经保证「节点打卡了才返回见证条」，
   *   这里再挡一道 —— 万一后端口径变了，
   *   前端不会莫名其妙冒出个「待见证」给还没打卡的用户。
   *
   *   【为什么必须有这个条件】
   *     节点日 = 第 N 天 00:00，判定窗口也从那儿起算 48 小时，
   *     所以「第 1 天早上还没打卡」时窗口天然是开着的。
   *     但没打卡就没有物证 —— 见证席无凭可判，
   *     用户也会困惑：「我还没打卡，怎么就要被见证了？」
   *     跟见证席面板也对不上 —— 那边这种节点是 state='future'，不能判。
   */
  if (w.checked === false) return null;

  const nodeName = w.nodeName || '本节点';
  const judged = Number(w.judged) || 0;
  const shouldJudge = Number(w.shouldJudge) || 0;
  const deadlineAt = Number(w.deadlineAt) || 0;
  const closed = deadlineAt > 0 && deadlineAt <= Date.now();

  /* ---- 判定通过 → 消失 ---- */
  if (w.outcome === 'pass') return null;
  /* ---- 2026-12-07：人工审核已判「通过」→ 质疑已被平台澄清，消失 ---- */
  if (w.review === 'approved') return null;

  /* ---- 判定作弊 ----
   * ⚠️ 2026-12-07：见证席判「作弊」不再直接成立，而是转人工审核（24 小时内出结果），
   *   所以文案是「见证席有人提出作弊质疑 · 已转人工审核」，不再说「被判定作弊」。 */
  if (w.outcome === 'cheat') {
    const reviewDeadline = Number(w.reviewDeadlineAt) || 0;
    const remain = reviewDeadline > Date.now() ? dateUtil.fmtDurationHours(reviewDeadline) : '';
    return {
      cls: 'wb-cheat',
      icon: 'alert',
      title: nodeName + '见证席有人提出作弊质疑',
      sub: '已转人工审核' + (remain ? ' · 审核剩余 ' + remain : ' · 审核仍在处理'),
      poll: false,
    };
  }

  /* ---- 存疑 ---- */
  if (w.outcome === 'doubt') {
    return {
      cls: 'wb-doubt',
      icon: 'helpCircle',
      title: nodeName + '有见证席存疑',
      sub: '已转人工审核',
      poll: false,
    };
  }

  /* ---- 窗口关了，一票都没有 ---- */
  if (closed) {
    return {
      cls: 'wb-none',
      icon: 'gavel',
      title: nodeName + '无人判定',
      sub: '判定窗口已关闭，没有见证席表态',
      poll: false,
    };
  }

  /* ---- 待见证（窗口还开着）---- */
  const remain = deadlineAt ? remainTextOf(deadlineAt) : '';
  const count = judged > 0
    ? judged + '/' + shouldJudge + ' 位见证席已判定'
    : '还没有见证席表态';
  return {
    cls: 'wb-wait',
    icon: 'gavel',
    title: nodeName + '待见证',
    sub: count + (remain ? ' · ' + remain : ''),
    poll: true,
  };
}

/* ---------------------------------------------------------------------------
 * 「我见证的 Flag」区块 —— 把 /api/witness/tasks 的返回整理成 demo 要的形状
 * ---------------------------------------------------------------------------
 * 【为什么提成模块级纯函数】
 *   tools/check-page-js.js 规定：data 声明块里不能出现 this.xxx
 *   （Page 的配置对象在 require 的那一刻就被求值，那时 this 还不是页面实例）。
 *   这里既要给 setData 用、又不能挂在 this 上，所以提成纯函数。
 *
 * 【demo 的原始口径（homeWitnessSection）】
 *   标题「我见证的 Flag」+ 右侧「N 个」
 *   每一行：
 *     · 标题  「谁的昵称 · 目标标题（超 14 字截断）」
 *     · 副标题 三选一：
 *         ① 有待我判的 → 「待你判定 · {节点名}」（品牌橙加粗）
 *         ② 我判过几步 → 「你已判定 X/Y 步 · 下一个节点还没到」
 *         ③ 都没判过   → 「你是见证席 · 下一个节点还没到」
 *     · 右侧状态徽标（statusPill）
 *   空态：「当前没有在见证的 Flag」+ 按钮「去见证席面板」
 *
 * ⚠️【2026-12-05】首页【只显示进行中】的见证局。
 *    已结束的局不再占首页位置 —— 去看「我的」页的「我见证过」半屏。
 * -------------------------------------------------------------------------
 * @param {object|null} res  /api/witness/tasks 的完整返回包
 * @returns {object}         直接塞给 setData 的字段
 */
function buildWitnessData(res) {
  const all = res && res.data && res.data.list ? res.data.list : [];

  /* -------------------------------------------------------------------------
   * ⚠️【2026-12-05】首页只显示【进行中】的见证局
   * -------------------------------------------------------------------------
   * 【为什么】
   *   flag_witness 里的见证记录是【永久】的 —— 局结束了也不会被清掉。
   *   所以这个接口返回的 list 里混着「早就结束的局」，
   *   全部堆在首页会：
   *     ① 越攒越多，把真正在见证的局挤到很下面
   *     ② 副标题说「下一个节点还没到」—— 对已结束的局是【假话】
   *
   * 【口径】
   *   flag.status 的 ENUM（migrations/001_init.sql）：
   *     prep / running / settling      → 进行中
   *     success / failed / cancelled   → 已结束
   *
   * 【已结束的局去哪看】
   *   「我的」页 → 资料卡第三格「我见证过」→ 半屏里分「进行中 / 已结束」两组。
   * ------------------------------------------------------------------------- */
  const groups = all.filter(function (g) {
    return g.status === 'prep' || g.status === 'running' || g.status === 'settling';
  });

  const list = groups.map(function (g) {
    const owner = g.owner || {};
    const name = owner.name || '某人';
    const title = g.title || '';

    /* 标题截断 —— demo 是 slice(0,14) + 省略号 */
    const shortTitle = title.length > 14 ? title.slice(0, 14) + '…' : title;

    /* 副标题三选一（口径见上面的注释）*/
    let sub = '';
    let subPending = false;
    if (g.pending) {
      sub = '待你判定 · ' + (g.pending.name || '判定节点');
      subPending = true;
    } else if (Number(g.done) > 0) {
      sub = '你已判定 ' + Number(g.done) + '/' + Number(g.total || 0) + ' 步 · 下一个节点还没到';
    } else {
      sub = '你是见证席 · 下一个节点还没到';
    }

    /* 进度「X/Y 天」*/
    const checked = Number(g.checkedDays) || 0;
    const total = Number(g.totalDays) || Number(g.days) || 0;

    const isPrep = g.status === 'prep';
    const prepEndAt = Number(g.prepEndAt) || 0;
    return {
      id: g.flagId,
      ownerName: name,
      ownerInitial: name ? name[0] : '?',
      ownerAvatar: owner.avatar || '',
      title: shortTitle,
      /* 「X/Y 天」*/
      progText: checked + '/' + total + ' 天',
      sub: sub,
      subPending: subPending,
      statusText: g.statusText || g.status || '',
      pillCls: PILL_CLS[g.status] || 'status-pill-done',
      /* 筹备中：徽标下显示「还剩 HH:MM」 */
      isPrep: isPrep,
      prepEndAt: prepEndAt,
      prepRemainText: isPrep ? formatPrepRemainMin(prepEndAt) : '',
    };
  });

  /* ---- 见证席待办（demo: 「N 个判定等你点」）----
   * 【口径】
   *   demo 用的是 STATE.verdictTasks.length —— 那是「我还没判的节点」总数。
   *   后端这边是【按局分组】的，一个局最多一个待判节点，
   *   所以对应的量就是「有 pending 的局数」（= summary.pending）。
   *   ⚠️ 不能用 list.length（那是【我在见证的局数】，含已判完的）。
   *
   * ⚠️【2026-12-05 修复】这里必须用【过滤后的 groups】，不是 all
   * ------------------------------------------------------------------
   * 【症状】
   *   首页弹出「1 个判定等你点」，但那一局早就结算完了。
   *
   * 【根因】
   *   原来这里用的是 all（没过滤的全部见证局），
   *   注释里的理由是「待判节点只可能出现在进行中的局里，
   *   所以两个集合算出来本来就一样」。
   *   —— 这个前提【是错的】。
   *
   *   打卡记录是【永久】的：局结算之后，那一天的 checkin.status
   *   还是 'ok'（那天确实打卡成功了）。
   *   所以「已结束的局 + 那一关我没判过」→ 后端算出来 pending 非 null。
   *   （后端已同步修：buildWitnessGroup 里加了「局结束了就不算 pending」。
   *     但前端这里【也要自己把关】—— 两道保险，不依赖对方不出错。）
   *
   * 【为什么两处都要改】
   *   后端改 → 所有调用方（见证席面板、「我见证过」半屏）都拿到干净数据
   *   前端改 → 首页这个数字【只数进行中的局】，
   *            即使后端哪天口径又变了，首页也不会冒出假提醒
   */
  const pendings = groups.filter(function (g) { return !!g.pending; });

  /* 最近的一个 —— 取 deadlineAt 最小的那个（谁最快到期谁最急）*/
  let nearest = null;
  pendings.forEach(function (g) {
    const t = new Date(g.pending.deadlineAt || 0).getTime();
    if (nearest === null || t < nearest.t) {
      nearest = { t: t, node: g.pending };
    }
  });

  const remainText = nearest ? remainTextOf(nearest.node.deadlineAt) : '';

  return {
    witnessList: list,
    witnessCount: list.length,
    witnessEmpty: list.length === 0,
    /* 「N 个判定等你点」
     * ⚠️ 2026-12-05：这个数【跟 mainFlag 无关】
     *   它说的是「我作为见证席，有几局轮到我判定」，
     *   跟我自己有没有进行中的局是两件事。
     *   （之前首页那张卡的条件写成 `mainFlag && taskCount > 0`，
     *     结果「我自己的局都结算完了、但我还在见证别人的局」时，
     *     通知里有待判定、首页却没有入口 —— 已修。）*/
    taskCount: pendings.length,
    /* 「最近一个还剩 6 小时」*/
    taskRemainText: remainText ? '最近一个' + remainText : '',
  };
}

/**
 * 把 /api/flags/my 的列表拆成「主卡」和「待结算小卡」（2026-12-07）
 * ---------------------------------------------------------------------------
 *   · main    = 筹备中 / 进行中 且【没到待结算】的第一个局
 *   · waiting = 最后一天已打卡通过、等见证结果的局（后端算好 waitingSettle）
 *   一个人可能同时有一个进行中 + 一个待结算：主卡放进行中的，待结算的退到小卡。
 */
function splitMyFlags(list) {
  const active = (list || []).filter(function (f) {
    return f.status === 'prep' || f.status === 'running';
  });
  const live = active.filter(function (f) { return !f.waitingSettle; });
  const waiting = active.filter(function (f) { return !!f.waitingSettle; }).map(function (f) {
    const estimate = settleEstimateText(f.settleEstimateAt);
    const solo = !(Number(f.witnessCount) > 0);
    /* 0 见证：末日通过即可结；有见证：等判定窗 / 审核 */
    const settleHint = solo
      ? (estimate ? ('无见证 · ' + estimate) : '无见证 · 可即时结算')
      : (estimate ? ('等待见证结果 · ' + estimate) : '等待见证结果，出结果后自动结算');
    return Object.assign({}, f, { estimateText: estimate, settleHint: settleHint });
  });
  return { main: live.length ? live[0] : null, waiting: waiting };
}

/**
 * 「预计 X 时结算」（后端按见证 / 审核进度算好 settleEstimateAt，前端只负责显示）
 *   · 已经到点 / 马上到点 → 「即将结算」
 *   · 否则 → 「预计 12-09 18:30 结算」
 *   · 没有预计时间 → ''（页面用通用文案兜底）
 */
function settleEstimateText(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  if (t <= Date.now() + 60000) return '即将结算';
  const d = new Date(t);
  const p = function (n) { return n < 10 ? '0' + n : '' + n; };
  return '预计 ' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ' 结算';
}

Page({
  data: {
    user: null,
    mainFlag: null,
    todayDone: false,
    todayMissText: '今日' + dateUtil.fmtMdShort(new Date()) + '未打卡',
    canCreate: true,
    /* 待结算的局（最后一天已打卡通过，等见证结果）—— 首页小卡 */
    waitingFlags: [],
    /* 第一次立 Flag 前的说明卡（立过任意一局后永久不再出现） */
    showFlagIntro: false,
    /* 「见证席有人提出作弊质疑 → 转人工审核」弹窗 */
    reviewPopup: { visible: false, key: '', content: '' },
    /* 见证信用到账卡（进 App 弹一次） */
    creditPop: creditPopUtil.emptyPop(),
    breakWarn: '',
    loading: true,
    notifUnread: 0,

    /* 筹备期倒计时文字，形如 "23:45:12" */
    prepCountdown: '',
    /* 正在提前结束筹备（防连点） */
    endingPrep: false,
    /* 主卡进度百分比 */
    progress: 0,
    /* 筹备期 · 招人状态 */
    appCount: 0,        // 收到的申请数
    pendingCount: 0,    // 待接受数
    slotUsed: 0,        // 已占坑位
    slotMax: SLOT_MAX,  // 坑位总数（统一常量，= 10）
    slotPercent: 0,     // 坑位占用百分比
    /* 产品说明弹层 */
    showAbout: false,
    aboutHtml: '',

    /* ---- 我见证的 Flag（demo: homeWitnessSection）----
     * 数据源：GET /api/witness/tasks（现成接口，后端零改动）*/
    witnessList: [],
    witnessCount: 0,
    witnessEmpty: true,

    /* ---- 见证席待办（demo: 「N 个判定等你点」）----
     * taskCount      有待判节点的局数（0 = 没有要处理的事，不显示这张卡）
     * taskRemainText 最近一个待判节点还剩多久（真算，不是写死的）*/
    taskCount: 0,
    taskRemainText: '',

    /* ---- 见证条（2026-12-02 建 / 2026-12-03 改口径）----
     * ⚠️ 打卡卡下面独立的一块。
     *   后端回的是「最近一个活跃节点」（不是只认今天）：
     *     · 窗口未关   → 待见证（跨天一直显示，直到有结论）
     *     · 窗口刚关 + 坏结果 → 保留显示
     *     · 窗口刚关 + 通过   → 收起
     *   witnessBar = null → 不显示
     *   witnessBar.poll = true → 结论还可能变，要轮询 */
    witnessBar: null,

    /* ---- 见证席召集令（demo: homePrep 的「发布见证席召集令」）----
     * ⚠️【硬边界】后端只加了 POST /api/witness/recruit/decline 一个接口。
     *    数据来源全部是现成接口：
     *      · POST /api/witness/recruit          发布召集令
     *      · GET  /api/witness/recruit/:flagId  查招募状态 + 报名名单
     *      · POST /api/witness/recruit/accept   接受报名（成为见证席）
     * recruitOn     召集令是否已发布（决定按钮文案）
     * recruitId     召集令 id（接受报名时要带上）
     * appCount      已报名人数（按钮上显示「· N 人报名」）
     * applicants    报名名单（每行带信用分等信息）
     * acceptedCount 已接受人数（半屏汇总行用）*/
    recruitOn: false,
    recruitId: '',
    appCount: 0,
    acceptedCount: 0,
    applicants: [],
    showRecruitSheet: false,
  },

  onLoad() {
    /* 围观可进首页；不再没 token 就踢登录页 */
  },

  onShow() {
    const authGate = require('../../utils/authGate');
    tabBadge.syncTabBar(0);

    if (!authGate.isLoggedIn()) {
      /* 游客：展示空态首页，不打需登录接口（避免「请先登录」连环弹） */
      this.clearPrepTimer();
      this.clearWitnessPrepTimer();
      this.stopWitnessPoll();
      this.setData({
        loading: false,
        mainFlag: null,
        waitingFlags: [],
        witnessFlags: [],
        witnessPendingCount: 0,
        showFlagIntro: true,
      });
      return;
    }

    this.loadData();
    /* ⚠️ 通知 tabBar 角标 —— 切到首页时刷新一次。 */
    tabBadge.refresh();
    /* ⚠️ 见证条轮询 —— 回到首页时重新判断要不要轮询。 */
    this.syncWitnessPoll();
    /* 见证信用到账卡：有未展示入账则弹；人工审核弹窗优先 */
    const that = this;
    setTimeout(function () {
      creditPopUtil.maybeShowCreditPop(that, {
        blocked: function () {
          return !!(that.data.reviewPopup && that.data.reviewPopup.visible);
        },
      });
    }, 400);
  },

  onCreditPopAck() {
    creditPopUtil.ackCreditPop(this);
  },

  onUnload() {
    this.clearPrepTimer();
    this.clearWitnessPrepTimer();
    this.stopWitnessPoll();
  },

  onHide() {
    this.clearPrepTimer();
    this.clearWitnessPrepTimer();
    /* ⚠️ 页面隐藏就停轮询 —— 用户不在这个页面了，没必要替他查。 */
    this.stopWitnessPoll();
  },

  onPullDownRefresh() {
    const authGate = require('../../utils/authGate');
    if (!authGate.isLoggedIn()) {
      wx.stopPullDownRefresh();
      return;
    }
    this.loadData().then(() => wx.stopPullDownRefresh());
  },

  /** 拉取首页数据 */
  loadData() {
    const that = this;
    return Promise.all([
      api.get('/api/flags/my'),
      api.get('/api/notifications/unread-count'),
      /* 「我见证的 Flag」区块 + 见证席待办的数据源。
       * ⚠️ 后端零改动 —— /api/witness/tasks 本来就是「我的见证任务（按局分组）」，
       *    它返回的 list 正好就是「我正在见证的局」。
       *    这里【单独包一个 catch】，理由见下面 buildWitnessData 的注释：
       *    见证数据挂掉不应该让整个首页白屏。 */
      api.get('/api/witness/tasks').catch(function () { return null; }),
    ]).then(function (res) {
      const list = res[0] && res[0].data ? res[0].data.list : [];
      /* 2026-12-07：主卡只放「没到待结算」的局；待结算的局退到下面一块小卡 */
      const picked = splitMyFlags(list);
      const main = picked.main;

      /* 断卡预警 —— 口径对齐后端 rules.breakWarning()
       * ⚠️ 原来写的是 breaks >= breakLimit，在 7 天档（breakLimit=0）恒为真，
       *    用户一进首页就看到「再断 1 次就结束了」，属于误报。
       * 正确口径：还剩 1 次容错时才预警，而且必须已经断过卡。 */
      let breakWarn = '';
      if (main) {
        const remain = Number(main.breakLimit) - Number(main.breaks);
        if (Number(main.breaks) > 0 && remain <= 1) {
          breakWarn = '再断 1 次，这个 Flag 就结束了。断卡后 12 小时内可补卡。';
        }
      }

      const user = store.get('user');
      const days = Number(main && main.days) || 0;
      const checked = Number(main && main.checkedDays) || 0;

      /* ---- 见证条（2026-12-02 新增 / 2026-12-03 改口径）----
       * 【为什么单独一块】
       *   打卡是用户自己的动作，见证是别人的动作 —— 两件事不该揉进同一句文案。
       *   打卡卡还是原来那两态（今天已打卡 / 今天还没打卡），完全不动。
       *   见证条是独立的第二块。
       *
       * 【⚠️ 2026-12-03 口径调整】
       *   原来后端只回「今天正好是节点日」的见证情况，
       *   节点日第二天见证条就消失 —— 但判定窗口有 48 小时，
       *   用户会看不到「我这天的打卡还没被确认」，
       *   更糟的是判了「作弊 / 存疑」也会被藏起来。
       *   现在后端回「最近一个活跃节点」：
       *     ① 窗口未关   → 待见证（带倒计时）
       *     ② 窗口刚关 + 坏结果 → 保留显示
       *     ③ 窗口刚关 + 通过   → 收起
       *
       * 【四档状态】
       *   待见证（橙）—— 有人投了票但还没出结论，窗口还开着 → 要轮询
       *   无人判定（灰）—— 窗口关了，一票都没有 → 不用轮询
       *   判定作弊（红）—— 有人判作弊 → 不用轮询（结论不会再变）
       *   存疑（橙）—— 有人判存疑 → 不用轮询
       *   判定通过 → 【整条消失】（好结果不用一直挂着）
       *
       * ⚠️ 只读展示，不碰押金 / 信用分 / 状态机 / 结算。 */
      const witnessBar = buildWitnessBar(main && main.todayWitness);

      /* 筹备期 · 招人状态（对应 demo 的 homePrep 里的四格 + 坑位进度条）
       * ⚠️ 2026-12-04：后端补了接口，这四格现在是真实数据。
       *   数据源：GET /api/flags/my 里的四个【只读】字段
       *     · witnessCount —— 已有见证席（已接受的人数）
       *     · applyCount   —— 收到申请（别人报名进来的数）
       *     · pendingCount —— 待接受（我发出邀请还没回应的数）
       *   坑位总数用统一的 SLOT_MAX（= utils/store.js 的 WITNESS_MAX = 10）。 */
      const accepted = Number(main && main.witnessCount) || 0;
      const slotUsed = Math.min(accepted, SLOT_MAX);
      const slotPercent = SLOT_MAX > 0 ? Math.round(slotUsed / SLOT_MAX * 100) : 0;

      that.setData({
        mainFlag: main,
        user: user || null,
        breakWarn: breakWarn,
        waitingFlags: picked.waiting,
        /* 从未立过任何 Flag（含已结束）→ 展示「立 Flag 会发生什么」
         * 立过一次后无论成败都不出现 */
        showFlagIntro: !list.length,
        /* 能不能立新局由后端说了算（不再前端自己判断） */
        canCreate: !(res[0] && res[0].data) || res[0].data.canCreate !== false,
        /* ⚠️【今日打卡两态】首页那张卡按这个字段切换「今天还没打卡 / 今天已打卡」。
         *   数据源：GET /api/flags/my 里新加的两个【只读】字段
         *     · dayNow    —— 今天是第几天
         *     · todayDone —— 今天有没有打卡成功（AI 判定通过）
         *   后端零写入：不碰押金、不碰状态机。 */
        todayDone: !!(main && main.todayDone),
        todayMissText: '今日' + dateUtil.fmtMdShort(new Date()) + '未打卡',
        /* ⚠️【见证条】今天这个节点的见证情况（普通打卡日 = null，不显示）*/
        witnessBar: witnessBar,
        notifUnread: res[1] && res[1].data ? res[1].data.count : 0,
        progress: days > 0 ? Math.round(checked / days * 100) : 0,
        appCount: Number(main && main.applyCount) || 0,
        pendingCount: Number(main && main.pendingCount) || 0,
        slotUsed: slotUsed,
        slotMax: SLOT_MAX,
        slotPercent: slotPercent,
        loading: false,
      });

      /* 「我见证的 Flag」区块（三种状态都显示）+ 见证席待办 */
      that.setData(buildWitnessData(res[2]));
      that.startWitnessPrepTimer();

      /* 见证席有人提出作弊质疑 → 转人工审核：弹一次提醒（所有局都查，含待结算的）*/
      that.maybeShowReviewPopup(list);

      /* 筹备期才启动倒计时 */
      if (main && main.status === 'prep') {
        that.startPrepTimer(main);
        /* 筹备期才可能有召集令 —— 拉一下，看按钮该显示「发布」还是「已发布」 */
        that.loadRecruit();
      } else {
        that.clearPrepTimer();
        that.setData({ recruitOn: false, applicants: [], appCount: 0, acceptedCount: 0 });
      }

      /* ⚠️ 见证条轮询：数据到了才知道要不要轮询。
       *   （普通打卡日 / 判定通过 → 自动停）*/
      that.syncWitnessPoll();
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 24 小时筹备期倒计时 ---------------- */

  /**
   * 启动倒计时
   *
   * ⚠️ 为什么不用后端返回的剩余时间？
   *   后端给的是「筹备期还剩多久」，但页面每帧都要显示，
   *   所以本地从「截止时刻」开始自己递减 —— 这样秒数是连续走的，
   *   不会因为接口刷新而跳变。
   *
   * 截止时刻的来源优先级：
   *   ① 后端给的 prepEndAt（毫秒时间戳）
   *   ② 后端给的剩余秒数 prepRemainSec
   *   ③ 按 24 小时估算（兜底）
   */
  startPrepTimer(flag) {
    const that = this;
    this.clearPrepTimer();

    let endAt = Number(flag.prepEndAt) || 0;
    if (!endAt) {
      const remain = Number(flag.prepRemainSec || flag.prepRemain) || 0;
      if (remain > 0) {
        endAt = Date.now() + remain * 1000;
      } else {
        endAt = Date.now() + 24 * 3600 * 1000;
      }
    }

    const tick = function () {
      const ms = Math.max(0, endAt - Date.now());
      if (ms <= 0) {
        that.setData({ prepCountdown: '筹备期已结束' });
        that.clearPrepTimer();
        /* 到点了自动刷新一次，把筹备期切成进行中 */
        that.loadData();
        return;
      }
      const total = Math.floor(ms / 1000);
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
      that.setData({ prepCountdown: pad(h) + ':' + pad(m) + ':' + pad(s) });
    };

    tick();
    prepTimer = setInterval(tick, 1000);
  },

  clearPrepTimer() {
    if (prepTimer) {
      clearInterval(prepTimer);
      prepTimer = null;
    }
  },

  /**
   * 「我见证的 Flag」里筹备中局的倒计时（精确到分钟）
   *   有筹备中条目才开表；到期自动刷新列表。
   */
  startWitnessPrepTimer() {
    const that = this;
    this.clearWitnessPrepTimer();
    const list = this.data.witnessList || [];
    const hasPrep = list.some(function (it) { return it && it.isPrep && it.prepEndAt; });
    if (!hasPrep) return;

    const tick = function () {
      const cur = that.data.witnessList || [];
      let anyEnded = false;
      let changed = false;
      const next = cur.map(function (it) {
        if (!it || !it.isPrep) return it;
        const text = formatPrepRemainMin(it.prepEndAt);
        if (text === '即将开打') anyEnded = true;
        if (text !== it.prepRemainText) {
          changed = true;
          return Object.assign({}, it, { prepRemainText: text });
        }
        return it;
      });
      if (changed) that.setData({ witnessList: next });
      if (anyEnded) {
        that.clearWitnessPrepTimer();
        that.loadData();
      }
    };

    tick();
    /* 精确到分钟：每 30 秒刷一次，避免卡在整分边界太久 */
    witnessPrepTimer = setInterval(tick, 30000);
  },

  clearWitnessPrepTimer() {
    if (witnessPrepTimer) {
      clearInterval(witnessPrepTimer);
      witnessPrepTimer = null;
    }
  },

  /* =======================================================================
   * 见证条轮询（2026-12-02）
   * ---------------------------------------------------------------------
   * 【什么时候轮询】
   *   只有 witnessBar.poll === true（「待见证」那一档）才轮询。
   *   · 普通打卡日（没有见证条）→ 不轮询
   *   · 窗口已关 / 已有结论 → 结论不会再变 → 不轮询
   *
   * 【为什么不用 loadData 全量刷】
   *   见证条只依赖 GET /api/flags/my 的 todayWitness 一个字段。
   *   全量 loadData 会连带重拉通知数、见证任务列表 —— 轮询 30 秒一次太浪费。
   *   所以单独发一个轻量请求，只更新见证条。
   * ==================================================================== */
  syncWitnessPoll() {
    const bar = this.data.witnessBar;
    if (bar && bar.poll) {
      this.startWitnessPoll();
    } else {
      this.stopWitnessPoll();
    }
  },

  startWitnessPoll() {
    const that = this;
    if (witnessPollTimer) return;   /* 已经在跑了 */
    witnessPollTimer = setInterval(function () {
      that.refreshWitnessBar();
    }, WITNESS_POLL_MS);
  },

  stopWitnessPoll() {
    if (witnessPollTimer) {
      clearInterval(witnessPollTimer);
      witnessPollTimer = null;
    }
  },

  /**
   * 轻量刷新：只重查 /api/flags/my，更新见证条
   * ---------------------------------------------------------------------
   * ⚠️ 失败就静默 —— 轮询失败不该弹 toast 打扰用户，
   *   下一次轮询或者用户下拉刷新时自然会重试。
   */
  refreshWitnessBar() {
    const that = this;
    return api.get('/api/flags/my').then(function (res) {
      const list = res && res.data && res.data.list ? res.data.list : [];
      const main = splitMyFlags(list).main;
      const bar = buildWitnessBar(main && main.todayWitness);

      that.setData({ witnessBar: bar });
      /* ⚠️ 关键：状态可能变了 ——
       *   · 判定通过 → 见证条消失 → 这里自动停轮询
       *   · 窗口关了 → 停轮询
       *   （syncWitnessPoll 内部会判断 poll 字段决定起停） */
      that.syncWitnessPoll();
    }).catch(function () {
      /* 静默失败，下一轮再试 */
    });
  },

  /* ---------------- 交互 ---------------- */

  goCreate() {
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      wx.navigateTo({ url: '/pages/create/index' });
    });
  },

  goCheckin() {
    if (!this.data.mainFlag) return;
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      wx.navigateTo({
        url: '/pages/checkin/index?flagId=' + that.data.mainFlag.id,
      });
    });
  },

  /** 点「待结算」小卡 → 进那一局的详情（围观可看） */
  goWaitingFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goFlag() {
    if (!this.data.mainFlag) return;
    wx.navigateTo({
      url: '/pages/flag/index?id=' + this.data.mainFlag.id,
    });
  },

  /**
   * 「查看我的立据」→ 跳【我的立据】页（demo: data-go="created"）
   * ⚠️ 不能跳目标详情页 —— 那一页是「打卡情况」，
   *    筹备期还没开始打卡，用户点进去看到的是一片空白，
   *    而这一屏的主角是「我立的那张据长什么样」（要分享也得先看得见）。
   *    立据凭证 / 倒计时 / 找见证人都在这一页（跟 DEMO 一致）。
   */
  goVoucher() {
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) return;
    wx.navigateTo({ url: '/pages/created/index?id=' + flagId });
  },

  /**
   * 「我见证的 Flag」区块 · 点某一局
   * —— 走普通的目标详情页（跟 demo 一样，不做特殊跳转）
   */
  goWitnessFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  /**
   * 去见证席面板（就是「我要见证的这一局，现在该我判什么」那个页面）
   * ---------------------------------------------------------------------------
   * ⚠️ 2026-12-05：调用方只剩一个了
   *   原来有两处：
   *     ① 「N 个判定等你点」卡片的「去处理」按钮
   *     ② 「我见证的 Flag」空态的「去见证席面板」按钮  ← 这个删了
   *
   *   删②的理由：空态的前提就是「一个在见证的局都没有」，
   *   而见证席面板展示的正是「我见证的那些局现在该我判什么」——
   *   没有局的时候打开那个页面，看到的也是空的，纯属多余的一次点击。
   */
  goWitnessPanel() {
    wx.navigateTo({ url: '/pages/witness/index' });
  },

  goWitnessPool() {
    /* ⚠️ 必须带上 flagId —— 候选池里的「邀请」按钮依赖它。
     *   缺了 flagId，witness 页 pool 模式的邀请按钮整块不渲染，
     *   而且 inviteFromPool 也会直接拦下（「请从筹备期的目标里邀请」）。
     *   筹备期分支下 mainFlag 一定 status === 'prep'，
     *   符合后端 POST /api/witness/pool/invite 的校验要求。 */
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) {
      wx.showToast({ title: '没有筹备中的目标', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/witness/index?tab=pool&flagId=' + flagId });
  },

  goNotifs() {
    wx.switchTab({ url: '/pages/notifs/index' });
  },

  /* =======================================================================
   * 见证席召集令（demo: homePrep 的「发布见证席召集令」）
   * -----------------------------------------------------------------------
   * 【交互】
   *   ① 点「发布见证席召集令」→ 系统弹窗确认（再想想 / 确认发布）
   *   ② 发布后按钮变成「见证席召集令已发布 · N 人报名」
   *   ③ 再点 → 弹【报名情况半屏】：每行「头像 + 名字 + 信用/成立率/见证次数
   *      + 拒绝 + 接受」两个等大按钮；处理完显示「已接受」「已拒绝」标签
   *
   * 【⚠️ 硬边界】后端只加了 POST /api/witness/recruit/decline 这一个接口，
   *    其余全部用现成接口，押金 / 状态机 / 判定逻辑一行没动。
   * ==================================================================== */

  /**
   * 提前结束筹备期 → 开始打卡
   * ---------------------------------------------------------------------------
   * ⚠️ 2026-12-07：倒计时下的按钮。
   *   先弹确认（未接受邀请会失效、档位按当前人数定），确认后调
   *   POST /api/flags/:id/end-prep，成功再刷新首页。
   */
  onEndPrep() {
    const that = this;
    const flag = this.data.mainFlag;
    if (!flag || flag.status !== 'prep' || this.data.endingPrep) return;

    const witnessCount = Number(flag.witnessCount) || 0;
    const pending = Number(this.data.pendingCount) || 0;
    let tip = '结束后见证席名单会冻结，未接受的邀请将失效，档位按当前已接受人数确定。';
    if (witnessCount <= 0) {
      tip += '\n\n当前还没有见证人，将以「独自打卡」开打（0 位见证也能跑）。';
    } else if (pending > 0) {
      tip += '\n\n还有 ' + pending + ' 个邀请未接受，结束筹备后他们将无法再加入。';
    }

    wx.showModal({
      title: '结束筹备，开始打卡？',
      content: tip,
      confirmText: '开始打卡',
      cancelText: '再等等',
      success: function (res) {
        if (!res.confirm) return;
        that.setData({ endingPrep: true });
        api.post('/api/flags/' + flag.id + '/end-prep', {})
          .then(function (body) {
            if (body && body.code === 0) {
              wx.showToast({ title: '已开始打卡', icon: 'success' });
              that.clearPrepTimer();
              that.loadData();
            }
          })
          .catch(function () { /* api 已 toast */ })
          .then(function () {
            that.setData({ endingPrep: false });
          });
      },
    });
  },

  /** 点「发布见证席召集令」→ 弹窗确认 */
  openRecruitConfirm() {
    const that = this;
    if (!this.data.mainFlag) return;
    wx.showModal({
      title: '发布见证席召集令？',
      content: '',
      confirmText: '确认发布',
      cancelText: '再想想',
      success: function (res) {
        if (res.confirm) that.confirmRecruit();
      },
    });
  },

  /** 确认发布 */
  confirmRecruit() {
    const that = this;
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) return;
    api.post('/api/witness/recruit', { flagId: flagId }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '见证席召集令已发布', icon: 'success' });
        that.setData({ recruitOn: true });
        /* 2026-12-07：给广场打个「要刷新」的标记 —— 广场「招募中」页立刻能看到这一局 */
        const app = getApp();
        if (app && app.globalData) app.globalData.squareDirty = true;
        /* 发布完直接把报名情况拉出来 —— 用户大概率想看有没有人报名 */
        that.loadRecruit();
      }
    }).catch(function () {});
  },

  /** 点「见证席召集令已发布」→ 打开报名情况半屏 */
  openRecruitSheet() {
    this.setData({ showRecruitSheet: true });
    this.loadRecruit();
  },

  closeRecruitSheet() {
    this.setData({ showRecruitSheet: false });
  },

  /**
   * 拉招募状态 + 报名名单
   * GET /api/witness/recruit/:flagId
   */
  loadRecruit() {
    const that = this;
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) return Promise.resolve();
    return api.get('/api/witness/recruit/' + flagId).then(function (res) {
      if (!res || res.code !== 0) return;
      const r = res.data || {};
      if (!r.open) {
        /* 招募已经关闭 / 没在招 → 按钮回到「发布」态 */
        that.setData({
          recruitOn: false,
          recruitId: '',
          applicants: [],
          appCount: 0,
          acceptedCount: 0,
        });
        return;
      }
      const applicants = (r.applicants || []).map(function (a) {
        return {
          userId: a.userId,
          name: a.name || '某人',
          avatar: a.avatar || '',
          initial: (a.name || '?').slice(0, 1),
          creditScore: Number(a.creditScore) || 0,
          /* 后端加的 status 字段：applied / accepted / declined */
          status: a.status || 'applied',
        };
      });
      /* 已报名人数 = 不含已拒绝的（跟 demo 的 appCount 口径一致）*/
      const appCount = applicants.filter(function (a) {
        return a.status !== 'declined';
      }).length;
      const acceptedCount = applicants.filter(function (a) {
        return a.status === 'accepted';
      }).length;

      that.setData({
        recruitOn: true,
        recruitId: r.id || '',
        applicants: applicants,
        appCount: appCount,
        acceptedCount: acceptedCount,
      });
    }).catch(function () {});
  },

  /**
   * 接受报名 —— 这人成为我的见证席
   * POST /api/witness/recruit/accept
   */
  acceptApplicant(e) {
    const that = this;
    const userId = e.currentTarget.dataset.id;
    if (!userId || !this.data.recruitId) return;
    api.post('/api/witness/recruit/accept', {
      recruitId: this.data.recruitId,
      userId: userId,
    }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已加入见证席', icon: 'success' });
        that.loadRecruit();
        /* 接受一个人 → 档位可能升级；主路径显示人话名 */
        const tier = res.data && res.data.tier;
        if (tier && that.data.mainFlag) {
          that.setData({
            'mainFlag.tier': tier,
            'mainFlag.tierName': tierNameOf(tier),
          });
        }
        that.loadData();
      }
    }).catch(function () {});
  },

  /**
   * 拒绝报名
   * POST /api/witness/recruit/decline（本次唯一新增的后端接口）
   */
  declineApplicant(e) {
    const that = this;
    const userId = e.currentTarget.dataset.id;
    if (!userId || !this.data.recruitId) return;
    api.post('/api/witness/recruit/decline', {
      recruitId: this.data.recruitId,
      userId: userId,
    }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已拒绝', icon: 'none' });
        that.loadRecruit();
      }
    }).catch(function () {});
  },

  /** 报名情况里的头像/名字 → 进他的用户主页 */
  goApplicantProfile(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/profile/index?id=' + id });
  },

  goMe() {
    wx.switchTab({ url: '/pages/me/index' });
  },

  /* ---------------- 产品说明弹层 ---------------- */

  showAbout() {
    this.setData({
      showAbout: true,
      aboutHtml:
        '<p>公开立减肥目标：每天秤面物证打卡，关键节点由见证席判定。<br/>' +
        '达标押金全退；失败按信用等级扣收（开局写清大约扣多少）。</p>' +
        '<p><b>见证席</b> —— 判定真假，认真判会加信用分，乱判会扣。<br/>' +
        '<b>监督席</b> —— 只能看和提醒。<br/>' +
        '<b>信用分</b> —— 决定你能押多少、能立多长、失败扣多少——不是用来「赚钱」的。</p>',
    });
  },

  closeAbout() {
    this.setData({ showAbout: false });
  },

  /* ---------------- 「转人工审核」弹窗（2026-12-07）---------------- */

  /**
   * 见证席有人判了「作弊」→ 这一条打卡转人工审核，首页弹一次提醒
   * ---------------------------------------------------------------------------
   * 数据源：GET /api/flags/my 每个局的 reviewHint（后端算好，审核出结果后就没了）。
   * · 搜所有局（包括「待结算」的）——只要有一个有质疑就弹；
   * · 每一次质疑（key = 打卡 + 审核创建时间）只弹一次，点「知道了」后写进本地；
   * · 只在自己的首页弹，广场 / 别人看不到。
   */
  maybeShowReviewPopup(list) {
    const hints = (list || []).map(function (f) { return f.reviewHint; }).filter(Boolean);
    if (!hints.length) {
      if (this.data.reviewPopup && this.data.reviewPopup.visible) {
        this.setData({ 'reviewPopup.visible': false });
      }
      return;
    }
    let seen = [];
    try { seen = wx.getStorageSync('reviewPopupSeen') || []; } catch (e) { seen = []; }
    const h = hints.filter(function (x) { return seen.indexOf(x.key) < 0; })[0];
    if (!h || (this.data.reviewPopup && this.data.reviewPopup.visible)) return;

    const left = Number(h.deadlineAt) - Date.now();
    const remain = left > 0 ? dateUtil.fmtDurationHours(h.deadlineAt) : '';
    this.setData({
      reviewPopup: {
        visible: true,
        key: h.key,
        content: h.nodeName + '，见证席有人提出作弊质疑，转为人工审核。\n'
          + (remain ? '人工审核剩余 ' + remain + '。' : '人工审核仍在处理中。')
          + '\n审核期间你可以照常打卡，不受影响；审核结果出来后会通知你。',
      },
    });
  },

  closeReviewPopup() {
    const key = this.data.reviewPopup && this.data.reviewPopup.key;
    if (key) {
      let seen = [];
      try { seen = wx.getStorageSync('reviewPopupSeen') || []; } catch (e) { seen = []; }
      if (seen.indexOf(key) < 0) seen.push(key);
      try { wx.setStorageSync('reviewPopupSeen', seen.slice(-50)); } catch (e) {}
    }
    this.setData({ 'reviewPopup.visible': false });
  },
});
