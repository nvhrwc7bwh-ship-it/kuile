/**
 * 亏了 · 正式上线版 · 领域规则引擎
 * ===========================================================================
 * 【小白须知】这个文件是整个后端的「业务大脑」。
 *   它把《参数速查表》里的所有规则写成了代码。
 *
 *   ⚠️ 改这个文件 = 改产品规则。改之前先想清楚，
 *      并且改完一定要跑 `npm test`（自带的对账测试）。
 *
 * 【对应文档】原始项目的「参数速查表.md」
 * ===========================================================================
 */

/* ===========================================================================
 * 一、周期与节点（参数表 1.1 ~ 1.10）
 * ========================================================================= */

/* ⚠️ 两个分值别搞混（参数表 3.3）：
 *   successPayout     = 结束到账那一笔的分值
 *   successCreditTotal = 整个周期成功一共加多少分（= 中期到账合计 + successPayout）
 *   结算入账用的是 successCreditTotal（见 CREDIT_EVENTS） */
const PERIODS = {
  7:  {
    totalDays: 7,  judgeCount: 2, breakLimit: 0,
    nodeDays: [1, 7],            midPayoutDays: [],
    depositMin: 100,  depositMax: 500,   depositOptions: [100, 200, 300, 500],
    successPayout: 5,  successCreditTotal: 5,  failCredit: -5,
    creditCap: 45, witnessFullCredit: 4,
  },
  14: {
    totalDays: 14, judgeCount: 3, breakLimit: 1,
    nodeDays: [1, 7, 14],        midPayoutDays: [7],
    depositMin: 200,  depositMax: 1000,  depositOptions: [200, 300, 500, 1000],
    successPayout: 5,  successCreditTotal: 10, failCredit: -5,
    creditCap: 60, witnessFullCredit: 6,
  },
  30: {
    totalDays: 30, judgeCount: 4, breakLimit: 2,
    nodeDays: [1, 10, 20, 30],   midPayoutDays: [7],
    depositMin: 500,  depositMax: 2000,  depositOptions: [500, 1000, 1500, 2000],
    successPayout: 10, successCreditTotal: 15, failCredit: -10,
    creditCap: 70, witnessFullCredit: 8,
  },
  90: {
    totalDays: 90, judgeCount: 4, breakLimit: 4,
    nodeDays: [1, 30, 60, 90],   midPayoutDays: [7, 30],
    depositMin: 1000, depositMax: 5000, depositOptions: [1000, 1500, 2000, 5000],
    successPayout: 20, successCreditTotal: 35, failCredit: -20,
    creditCap: 80, witnessFullCredit: 8,
  },
};

/* ===========================================================================
 * 二、每日打卡词（需求规格 R2.9 / R2.11）
 * ---------------------------------------------------------------------------
 * 【这个机制解决什么问题】
 *   打卡照（体重秤读数 + 手写词）是【物证】。
 *   如果词是固定的，用户可以把同一张照片天天复用 —— 打卡就失去意义。
 *   所以每天由【服务端】下发一个词，用户必须把它手写在纸上拍进去，
 *   AI 判定时会核对照片里的手写词跟服务端下发的词是不是同一个。
 *
 * 【⚠️ 2026-12-02：从「随机抽」改成「按顺序循环」】
 *   原来是从 40 个词里随机抽一个。
 *   现在改成：366 个词（见 dailyWords.js）按序号顺序播放，
 *     · 第 N 天 → 第 N 个词
 *     · 第 367 天 → 回到第 1 个词，开始第二轮
 *   【所有人当天拿到同一个词】—— 这是这次改动的核心诉求。
 *
 * 【词表怎么算出来的】
 *   基准日（WORD_EPOCH = 2026-12-02）= 第 1 个词，
 *   之后每过一天往后推一格，推满一圈（366 天）后回到头。
 *
 * 【⚠️ 为什么日期用「自然日」而不是「打卡第几天」】
 *   必须是【自然日】而不是 Flag 的第 N 天 ——
 *   因为要求是「所有人当天一样」。
 *   如果按 Flag 的第 N 天算，不同人建 Flag 的时间不同，
 *   同一天里 A 看到的是第 3 个词、B 看到的是第 7 个词，就不满足要求了。
 *
 * 【⚠️ 补卡用哪个词】
 *   补卡用【那一天本来应该写的词】（按自然日算），
 *   不是今天这个词 —— 否则补昨天的卡却要写今天的词，
 *   跟「当天所有人同一个词」的口径对不上，
 *   也会让「词的序号」和「打卡日期」错位。
 * ========================================================================= */
const { DAILY_WORDS, WORD_EPOCH } = require('./dailyWords');

/**
 * 某一天该用哪个打卡词
 * ---------------------------------------------------------------------------
 * @param {string} dateStr  日期字符串（YYYY-MM-DD）
 * @returns {string} 该日的打卡词
 *
 * 【举例】
 *   wordOfDay('2026-12-02') → '日出'（第 1 个）
 *   wordOfDay('2026-12-03') → '喜风'（第 2 个）
 *   wordOfDay('2027-12-03') → '日出'（第 367 天 → 第二轮的第 1 个）
 */
function wordOfDay(dateStr) {
  const s = new Date(WORD_EPOCH + 'T00:00:00Z').getTime();
  const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00Z').getTime();
  /* 距离基准日的天数（可以是负数 = 基准日之前） */
  const diff = Math.floor((d - s) / 86400000);
  /* 负数取模：JS 的 % 会给负余数，这里补正，
   * 保证基准日之前的日子也能落到词表里（而不是 -1 越界）。 */
  const total = DAILY_WORDS.length;
  const idx = ((diff % total) + total) % total;
  return DAILY_WORDS[idx];
}

/**
 * 某一天是第几个词（1 ~ 366，第二轮重新从 1 开始）
 * @param {string} dateStr 日期字符串（YYYY-MM-DD）
 * @returns {number}
 */
function wordIndexOfDay(dateStr) {
  const s = new Date(WORD_EPOCH + 'T00:00:00Z').getTime();
  const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00Z').getTime();
  const diff = Math.floor((d - s) / 86400000);
  const total = DAILY_WORDS.length;
  return ((diff % total) + total) % total + 1;
}

/**
 * 取今天的打卡词
 * @param {Date} [now]
 * @returns {string}
 */
function dailyCheckinWord(now = new Date()) {
  return wordOfDay(now.toISOString().slice(0, 10));
}

/**
 * 取指定日期的打卡词（补卡用）
 * @param {string} dateStr 日期字符串（YYYY-MM-DD）
 * @returns {string}
 */
function checkinWordForDate(dateStr) {
  return wordOfDay(dateStr);
}

/**
 * 打卡词池（需求规格 R2.9 / R2.11）
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-02：这个词池已经改成【366 个词按顺序循环】了（见上面的 dailyWords.js）。
 *   这里保留 CHECKIN_WORDS / randomCheckinWord 这两个名字，
 *   是为了不改太多调用点 —— 但语义已经从「随机抽」变成「按日期取词」。
 * ---------------------------------------------------------------------------
 * 【为什么需要这个机制】
 *   打卡照（体重秤读数 + 手写词）是【物证】。
 *   如果词是固定的，用户可以把同一张照片天天复用 —— 打卡就失去意义。
 *   所以每天由【服务端】下发一个词，用户必须把它手写在纸上拍进去，
 *   AI 判定时会核对照片里的手写词跟服务端下发的词是不是同一个。
 *
 * 【词表怎么选】
 *   · 以两字词为主（好写、字数少、拍照时一眼能认）
 *   · 不用生僻字 —— 写错字会被 AI 判「读不出来」
 *   · 中性词，不带褒贬 —— 避免「今天的词写着『失败』」这种尴尬
 */
const CHECKIN_WORDS = require('./dailyWords').DAILY_WORDS;

/**
 * 取某一天的打卡词（兼容旧调用点）
 * @param {string} [dateStr] 日期字符串（YYYY-MM-DD）；不传取今天
 * @returns {string}
 */
function randomCheckinWord(dateStr) {
  return dateStr ? wordOfDay(dateStr) : dailyCheckinWord();
}

/**
 * 心情 / 体悟字数上限
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-02：从 15 字改成 100 字（产品要求）。
 *   数据库 checkin.note 也要跟着放宽（VARCHAR(60) → VARCHAR(300)），
 *   见 migrations/005_note_length.sql。
 *   ⚠️ 100 个中文字符在 utf8mb4 下最多占 400 字节，
 *      所以数据库给到 VARCHAR(300) 留足余量（不会截断）。
 */
const CHECKIN_NOTE_MAX = 100;

/** 补充照片（生活照）张数上限（需求规格 R2.6） */
const MAX_EXTRA_PHOTOS = 3;

/**
 * 档位 → 显示名（demo: TIER_META[tier].name）
 * ---------------------------------------------------------------------------
 * 【为什么放在 rules.js】
 *   档位不只是 T0~T3 四个字，而是「这一局有多强」的口语说法。
 *   目标详情页导航栏要显示「押金 ¥500 · T3」，
 *   本人视角要显示「90 天 · 强见证」——
 *   这些文案只在一处定义，改起来不会漏。
 */
const TIER_NAMES = {
  T0: '独自打卡',
  T1: '轻见证',
  T2: '标准见证',
  T3: '强见证',
};

/** 取档位显示名；未知档位一律按 T0（独自打卡）处理 */
function tierNameOf(tier) {
  return TIER_NAMES[tier] || TIER_NAMES.T0;
}

/** 节点命名（参数表 1.5） */
function nodeNames(periodDays) {
  if (periodDays === 7)  return ['起始称重', '结束称重'];
  if (periodDays === 14) return ['起始称重', '中期称重', '结束称重'];
  if (periodDays === 30) return ['起始称重', '中期称重', '中期复核', '结束称重'];
  return ['起始称重', '中期称重', '中期复核', '结束称重'];
}

/**
 * 计算日期（参数表 1.2）
 *   生效日 = 发起当天 + 24 小时
 *   第 N 天 = 生效日 + (N - 1) 天
 *   结束日 = 生效日 + (周期 - 1) 天
 */
function calcDates(periodDays, prepEndAt) {
  const start = new Date(prepEndAt);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + (periodDays - 1));
  const toDateStr = (d) => d.toISOString().slice(0, 10);
  return { startDate: toDateStr(start), endDate: toDateStr(end) };
}

/** 今天是第几天（1 ~ 周期） */
function dayIndexOf(periodDays, startDate, now = new Date()) {
  const s = new Date(startDate + 'T00:00:00Z').getTime();
  const n = new Date(now.toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
  const diff = Math.floor((n - s) / 86400000) + 1;
  if (diff < 1) return 0;
  if (diff > periodDays) return periodDays + 1;
  return diff;
}

/** 某天是不是称重节点日 */
function isNodeDay(periodDays, dayIndex) {
  return PERIODS[periodDays].nodeDays.includes(dayIndex);
}

/** 第几个节点（1 起）；不是节点日返回 0 */
function nodeIndexOf(periodDays, dayIndex) {
  const idx = PERIODS[periodDays].nodeDays.indexOf(dayIndex);
  return idx >= 0 ? idx + 1 : 0;
}

/* ===========================================================================
 * 一之二、判定窗口（参数表 4.1 / 4.3）
 * ---------------------------------------------------------------------------
 * 【为什么节点有「截止时间」】
 *   见证席的判定窗口是【节点日之后的 48 小时】——
 *   过了这 48 小时还没表态，就算「未响应」（不算已判定，也不加分）。
 *   见证席面板上要显示「还剩 6 小时」这种倒计时 ——
 *   因为「还剩多久」是【行动压力】，必须一眼看到、不能藏进副标题。
 *
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-03：为什么把这个规则收到 rules.js】
 *   原来这个规则在【两个地方各写了一份】：
 *     · routes/witness.js  —— judgeDeadline()，返回 ISO 字符串
 *     · routes/flags.js    —— 调用 R.judgeDeadlineMs()，但【根本没定义】
 *   结果 routes/flags.js 那份是【调用了一个不存在的函数】，
 *   导致「今天是节点日」时 GET /api/flags/my 直接 500，首页整个加载不出来。
 *   —— 这类「同一规则写两遍」的事，最容易出这种错。
 *
 *   所以现在：规则只留在 rules.js 一处，两边都从这里取。
 *   · judgeDeadline()     —— ISO 字符串（witness.js 用）
 *   · judgeDeadlineMs()   —— 毫秒时间戳（flags.js 用）
 *   · JUDGE_WINDOW_HOURS  —— 窗口小时数，两边共用
 *
 * ⚠️ 2026-12-05：起算点改成「打卡通过的那一刻」
 *   上面这三个函数【按节点日】算，是老口径。
 *   新口径见下面【一之三】的 judgeDeadlineByCheckin() ——
 *   有打卡通过时间就用它算，没有（老数据）就退回节点日。
 * ========================================================================== */

/** 判定窗口时长（小时）—— 从「打卡通过的那一刻」起算 */
const JUDGE_WINDOW_HOURS = 48;

/**
 * 节点的判定截止时间（ISO 字符串）
 * @param {string} nodeDate 节点日（YYYY-MM-DD）
 * @returns {string} ISO 时间
 */
function judgeDeadline(nodeDate) {
  const d = new Date(nodeDate + 'T00:00:00Z');
  d.setUTCHours(d.getUTCHours() + JUDGE_WINDOW_HOURS);
  return d.toISOString();
}

/**
 * 节点的判定截止时间（毫秒时间戳）
 * ⚠️ 这个函数以前【被调用但没定义】—— 见上面那段注释。
 * @param {string} nodeDate 节点日（YYYY-MM-DD）
 * @returns {number} 毫秒时间戳
 */
function judgeDeadlineMs(nodeDate) {
  const d = new Date(nodeDate + 'T00:00:00Z');
  d.setUTCHours(d.getUTCHours() + JUDGE_WINDOW_HOURS);
  return d.getTime();
}

/**
 * 判定窗口关了吗
 * @param {string} nodeDate 节点日（YYYY-MM-DD）
 * @param {number} [now] 当前时间戳（默认 Date.now()）—— 写测试时可注入
 * @returns {boolean} true = 窗口已关
 */
function isJudgeWindowClosed(nodeDate, now = Date.now()) {
  return judgeDeadlineMs(nodeDate) <= now;
}

/* ===========================================================================
 * 一之三、判定窗口的【起算点】（2026-12-05 口径变更）
 * ---------------------------------------------------------------------------
 * 【口径变更】
 *   原来：窗口从【节点日 00:00】起算 48 小时。
 *   现在：窗口从【打卡通过的那一刻】起算 48 小时。
 *
 * 【为什么要改】
 *   用户口径 2026-12-05：「48 小时应该以用户提交打卡成功开始算」。
 *
 *   老口径的实际后果：
 *     · 第 1 天【晚上 11 点】打卡 → 窗口第 3 天 00:00 就关了 → 只剩 1 小时！
 *     · 第 2 天才【补卡】          → 窗口还是第 3 天 00:00 关 → 只剩 24 小时
 *   对见证席非常不公平 —— 晚上打卡的人几乎没时间判。
 *
 * 【⚠️ 为什么【不改动】judgeDeadline()】
 *   judgeDeadline(nodeDate) 有 4 个调用点（witness.js 两处、
 *   flags.js 两处），而且它是「按节点日」这个概念算的。
 *   直接改它的语义 → 所有调用点都要跟着重新确认，风险大、容易漏。
 *
 *   所以这里【新增】一个函数，把「起算点」这件事收在一处：
 *     judgeDeadlineByCheckin(打卡通过时间, 节点日)
 *   —— 有打卡通过时间就用它算，没有就退回节点日（老数据兜底）。
 *
 * 【老数据兜底 —— 为什么必须退回而不是报错】
 *   checkin.passed_at 是 2026-12-05 才加的列（migrations/009），
 *   历史上通过的记录这一列是 NULL —— 那个时刻【根本没记】，
 *   回填也回填不出。
 *   —— 所以 NULL 时【必须退回按节点日算】，跟以前的行为完全一样。
 *     这样历史数据显示一字不变，也不会突然冒出一堆待判定。
 *
 * 【时间戳怎么来】
 *   checkin.passed_at 是 DATETIME（数据库时区），
 *   MySQL 驱动默认返回 Date 对象 —— new Date(passed_at) 能直接用。
 *   但为了稳（有的驱动会返回字符串），这里统一走 new Date(x).getTime()，
 *   拿不到有效时间就退回节点日。
 * ========================================================================== */

/**
 * 按「打卡通过时刻」算判定截止时间
 * ---------------------------------------------------------------------------
 * @param {Date|string|number|null} passedAt 打卡通过时刻（checkin.passed_at）
 * @param {string} nodeDate 节点日（YYYY-MM-DD）—— 老数据兜底用
 * @returns {string} ISO 时间
 */
function judgeDeadlineByCheckin(passedAt, nodeDate) {
  const t = passedAt ? new Date(passedAt).getTime() : NaN;
  if (!Number.isFinite(t)) {
    /* 没有打卡通过时间（老数据 / 还没通过）→ 退回节点日 */
    return judgeDeadline(nodeDate);
  }
  const d = new Date(t);
  d.setUTCHours(d.getUTCHours() + JUDGE_WINDOW_HOURS);
  return d.toISOString();
}

/**
 * 按「打卡通过时刻」算判定截止时间（毫秒时间戳）
 * @param {Date|string|number|null} passedAt 打卡通过时刻
 * @param {string} nodeDate 节点日（YYYY-MM-DD）
 * @returns {number} 毫秒时间戳
 */
function judgeDeadlineMsByCheckin(passedAt, nodeDate) {
  const t = passedAt ? new Date(passedAt).getTime() : NaN;
  if (!Number.isFinite(t)) {
    return judgeDeadlineMs(nodeDate);
  }
  return t + JUDGE_WINDOW_HOURS * 3600000;
}

/**
 * 判定窗口关了吗（按打卡通过时刻算）
 * @param {Date|string|number|null} passedAt 打卡通过时刻
 * @param {string} nodeDate 节点日（YYYY-MM-DD）
 * @param {number} [now] 当前时间戳（默认 Date.now()）
 * @returns {boolean} true = 窗口已关
 */
function isJudgeWindowClosedByCheckin(passedAt, nodeDate, now = Date.now()) {
  return judgeDeadlineMsByCheckin(passedAt, nodeDate) <= now;
}

/* ===========================================================================
 * 二、强度档位 T0–T3（参数表第 2 章）
 * ========================================================================= */

/**
 * 见证席人数上限
 * ---------------------------------------------------------------------------
 * 【口径】
 *   统一 10 人，不区分周期（用户口径 2026-11-24 Part 五①）。
 *   —— 之前后端是 5 位（硬编码在 witness.js 的 /invite 里），
 *      而前端招募详情页已经是 10 —— 两边本来就不一致。
 *   —— 现在统一到 10，后端和前端用同一个值。
 *
 * 【⚠️ 这个值同时影响信用分】
 *   档位 → 系数 → 结算时的信用分加成/扣减，
 *   所以它不只是「能不能多邀几个人」，还影响激励强度。
 */
const WITNESS_MAX = 10;

/** 见证席人数 → 档位 */
function tierByAttendance(attendedCount) {
  if (attendedCount <= 0) return 'T0';
  if (attendedCount <= 2) return 'T1';
  if (attendedCount <= 4) return 'T2';
  return 'T3';
}

/** 档位 → 系数（成功加分 / 失败扣分都用它） */
const TIER_FACTOR = { T0: 0.6, T1: 0.8, T2: 1.0, T3: 1.0 };

/**
 * 有效档位只降不升（参数表 2.5）
 *   取所有节点里最低的那个档位作为最终有效档位。
 * @param {Array<string>} tierHistory 各节点结算时的档位
 */
function effectiveTier(tierHistory) {
  if (!tierHistory || !tierHistory.length) return 'T0';
  const order = { T0: 0, T1: 1, T2: 2, T3: 3 };
  let min = 'T3';
  for (const t of tierHistory) {
    if (t in order && order[t] < order[min]) min = t;
  }
  return min;
}

/* ===========================================================================
 * 三、信用分（参数表第 3 章）
 * ========================================================================= */

const CREDIT = {
  initial: 60,
  max: 100,
  min: 45,
};

/** 信用分 → 等级 */
function creditTierOf(score) {
  if (score >= 90) return '卓越';
  if (score >= 80) return '优秀';
  if (score >= 70) return '良好';
  if (score >= 60) return '普通';
  if (score >= 45) return '受限';
  return '受限';
}

/** 信用等级 → 押金上限 / 失败扣收比例 / 可立周期（参数表 5.2） */
const CREDIT_TIER_RULES = {
  '受限': { depositMax: 200,  failRate: 0.40, periods: [7] },
  '普通': { depositMax: 500,  failRate: 0.35, periods: [7, 14] },
  '良好': { depositMax: 1000, failRate: 0.30, periods: [7, 14, 30] },
  '优秀': { depositMax: 2000, failRate: 0.25, periods: [7, 14, 30, 90] },
  '卓越': { depositMax: 5000, failRate: 0.20, periods: [7, 14, 30, 90] },
};

/** 事件码 → 名义分值（参数表 3.1） */
const CREDIT_EVENTS = {
  flag_success_7:   { raw: 5,   scale: true },
  flag_success_14:  { raw: 10,  scale: true },
  flag_success_30:  { raw: 15,  scale: true },
  flag_success_90:  { raw: 35,  scale: true },
  flag_fail_7:      { raw: -5,  scale: true },
  flag_fail_14:     { raw: -5,  scale: true },
  flag_fail_30:     { raw: -10, scale: true },
  flag_fail_90:     { raw: -20, scale: true },
  flag_cheat:       { raw: -30, scale: false },
  milestone_7day:   { raw: 1,   scale: false },
  witness_pass:     { raw: 2,   scale: false },
  witness_cheat:    { raw: 3,   scale: false },
  witness_false:    { raw: -8,  scale: false },
  witness_missed:   { raw: -5,  scale: false },
  supervisor_upheld:{ raw: 1,   scale: false },
  supervisor_reject:{ raw: -8,  scale: false },
  witness_doubt:    { raw: 0,   scale: false },
  witness_norespond:{ raw: 0,   scale: false },
};

/**
 * 算一次信用分入账后的新分值（带上下限）
 */
function applyCredit(current, delta) {
  return Math.max(CREDIT.min, Math.min(CREDIT.max, current + delta));
}

/**
 * 算「这个 Flag 结算时，信用分该加/扣多少」
 */
function settleCreditDelta(periodDays, tier, success) {
  const key = `${success ? 'flag_success' : 'flag_fail'}_${periodDays}`;
  const ev = CREDIT_EVENTS[key];
  if (!ev) return 0;
  const factor = ev.scale ? TIER_FACTOR[tier] : 1;
  return Math.round(ev.raw * factor);
}

/* ===========================================================================
 * 四、押金（参数表第 5 章）
 * ========================================================================= */

/**
 * 新人保护：第 1 个 Flag 免费（参数表 5.7）
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-02 口径调整（用户口径）
 *   第 1 个 Flag（7 / 14 天）不再是「只能 0 元」，
 *   而是【0 元是默认选项，但同时保留其它档位供用户自选】——
 *   想免费的人选 0 元，想认真押钱的人可以押 100 / 200 / 300 / 500。
 *   第 2 个 Flag 起【0 元选项取消】，只保留付费档位。
 *
 *   这个函数只回答「这一局【能不能】选 0 元」，
 *   「实际选了多少」是前端的事，后端在 createFlag 里校验。
 */
function depositRequired(flagsCreated, periodDays) {
  if (flagsCreated === 0 && (periodDays === 7 || periodDays === 14)) {
    return { amount: 0, free: true, reason: '新人保护：第 1 个 Flag 可选 0 元' };
  }
  const p = PERIODS[periodDays];
  return { amount: p.depositMin, free: false, reason: '' };
}

/** 小程序管理员测支付回调用的微额档（真收 1 元）；普通人不可见 */
const MICRO_DEPOSIT_YUAN = 1;

/**
 * 这一局可选的押金档位（含 0 元与否）
 * ---------------------------------------------------------------------------
 * 【为什么要有这个函数】
 *   「0 元要不要出现在档位列表里」是【规则】，
 *   不该由前端自己判断 flags_created —— 前端拿不到可靠的实时值。
 *   所以由后端统一算好，前端只负责渲染。
 *
 * @param {number} flagsCreated  已发起的 Flag 数
 * @param {number} periodDays    周期（7/14/30/90）
 * @param {number} creditScore   信用分（决定押金上限）
 * @param {boolean} [allowMicroDeposit] 小程序管理员：额外下发 1 元测试档
 * @returns {Array<{amount:number, free:boolean, disabled:boolean, disabledReason:string, microTest?:boolean}>}
 */
function depositOptionsFor(flagsCreated, periodDays, creditScore, allowMicroDeposit) {
  const p = PERIODS[periodDays];
  const tierName = creditTierOf(creditScore);
  const rule = CREDIT_TIER_RULES[tierName] || CREDIT_TIER_RULES['普通'];

  /* 押金上限取「周期上限」与「信用上限」中较小的 */
  const cap = Math.min(p.depositMax, rule.depositMax);

  const list = [];

  /* 新人保护：第 1 个 Flag（7 / 14 天）可以选 0 元 */
  if (depositRequired(flagsCreated, periodDays).free) {
    list.push({ amount: 0, free: true, disabled: false, disabledReason: '' });
  }

  /* 管理员测微信支付回调：真收 1 元（不改普通用户档位） */
  if (allowMicroDeposit) {
    list.push({
      amount: MICRO_DEPOSIT_YUAN,
      free: false,
      disabled: false,
      disabledReason: '',
      microTest: true,
    });
  }

  (p.depositOptions || []).forEach(function (a) {
    list.push({
      amount: a,
      free: false,
      disabled: a > cap,
      disabledReason: a > cap ? '信用分不够' : '',
    });
  });

  return list;
}

/**
 * 押金校验：能不能选这个周期 + 这个金额
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-02：新增「0 元」的合法判定
 *   押金下限（depositMin）只对【付费档位】生效；
 *   0 元是【新人保护】的特供选项，仅限第 1 个 Flag 且 7 / 14 天周期。
 *   所以这里要传 flagsCreated 进来 —— 没有它就分不清
 *   「这是新人保护送的 0 元」还是「有人想白嫖」。
 *
 * @param {number} creditScore
 * @param {number} periodDays
 * @param {number} amount        用户选的金额
 * @param {number} [flagsCreated] 已发起的 Flag 数（不传 = 按老手处理，最严）
 * @param {boolean} [allowMicroDeposit] 小程序管理员：允许 1 元测试档
 */
function validateDeposit(creditScore, periodDays, amount, flagsCreated, allowMicroDeposit) {
  const tierName = creditTierOf(creditScore);
  const rule = CREDIT_TIER_RULES[tierName];
  const p = PERIODS[periodDays];

  if (!rule.periods.includes(periodDays)) {
    return { ok: false, reason: `信用分 ${creditScore}（${tierName}）不能立 ${periodDays} 天的 Flag` };
  }

  /* ---- 0 元：只有新人保护（第 1 个 Flag + 7/14 天）才允许 ---- */
  if (Number(amount) === 0) {
    const free = depositRequired(Number(flagsCreated) || 0, periodDays);
    if (free.free) {
      return { ok: true, tierName, failRate: rule.failRate, depositMax: rule.depositMax };
    }
    return { ok: false, reason: `${periodDays} 天的押金不能低于 ${p.depositMin} 元` };
  }

  /* ---- 1 元：仅小程序管理员测支付回调 ---- */
  if (Number(amount) === MICRO_DEPOSIT_YUAN) {
    if (allowMicroDeposit) {
      return { ok: true, tierName, failRate: rule.failRate, depositMax: rule.depositMax, microTest: true };
    }
    return { ok: false, reason: `${periodDays} 天的押金不能低于 ${p.depositMin} 元` };
  }

  if (amount < p.depositMin) {
    return { ok: false, reason: `${periodDays} 天的押金不能低于 ${p.depositMin} 元` };
  }
  if (amount > rule.depositMax) {
    return { ok: false, reason: `信用分 ${creditScore}（${tierName}）押金上限 ${rule.depositMax} 元` };
  }
  if (amount > p.depositMax) {
    return { ok: false, reason: `${periodDays} 天的押金不能超过 ${p.depositMax} 元` };
  }
  return { ok: true, tierName, failRate: rule.failRate, depositMax: rule.depositMax };
}

/**
 * 押金结算（参数表 5.4）
 * @returns {{refund:number, deduct:number}}
 */
function settleDeposit(paid, tierName, success) {
  if (success) return { refund: paid, deduct: 0 };
  const rate = (CREDIT_TIER_RULES[tierName] || CREDIT_TIER_RULES['普通']).failRate;
  const paidCents = Math.round(paid * 100);
  const deductCents = Math.round(paidCents * rate);
  return {
    refund: (paidCents - deductCents) / 100,
    deduct: deductCents / 100,
  };
}

/* ===========================================================================
 * 五、断卡（参数表 1.7 ~ 1.10）
 * ========================================================================= */

/**
 * 断卡后处于什么状态（参数表 1.8）
 * @returns {'fail'|'danger'|'reset'}
 */
function breakState(breakLimit, breaks) {
  if (breaks > breakLimit) return 'fail';
  if (breaks === breakLimit) return 'danger';
  return 'reset';
}

/** 断卡预警文案（参数表 1.9） */
function breakWarning(breakLimit, breaks) {
  const remain = breakLimit - breaks;
  if (remain >= 2) return { level: 'soft', text: `你还可以断 ${remain} 次` };
  if (remain >= 0) return { level: 'strong', text: '再断 1 次，这个 Flag 就结束了' };
  return { level: 'strong', text: '立即判负，生成失败记录卡' };
}

/** 补卡窗口：12 小时（参数表 1.10） */
const MAKEUP_WINDOW_HOURS = 12;

/* ===========================================================================
 * 六、见证席判定与结算（参数表第 4 章）
 * ========================================================================= */

const DECISION = {
  PASS: 'pass',
  CHEAT: 'cheat',
  DOUBT: 'doubt',
  NONE: null,
};

/**
 * 见证门槛检查（参数表 4.5）
 */
function witnessQuorum(acceptedCount, judgeCount) {
  const need = Math.max(1, Math.ceil(judgeCount / 2));
  return { need, met: acceptedCount >= need, acceptedCount };
}

/**
 * 聚合判定结果（参数表 4.4 / 4.7）
 */
function aggregateVerdict(verdicts) {
  let pass = 0, cheatVotes = 0, doubt = 0, none = 0;
  for (const v of verdicts) {
    if (v.decision === DECISION.PASS) pass++;
    else if (v.decision === DECISION.CHEAT) cheatVotes++;
    else if (v.decision === DECISION.DOUBT) doubt++;
    else none++;
  }
  const total = verdicts.length;
  const cheatThreshold = total > 0 ? Math.ceil(total / 3) : 0;
  const cheat = cheatVotes > 0 && cheatVotes >= cheatThreshold;
  let outcome;
  if (cheat) outcome = 'cheat';
  else if (pass > 0) outcome = 'pass';
  else if (doubt > 0) outcome = 'doubt';
  else outcome = 'none';

  return { outcome, cheat, pass, cheatVotes, doubt, none, total };
}

/**
 * 结算分值对照（参数表 4.9）——「分值唯一真相来源」
 */
function settleVerdictCredit(role, agg, ctx) {
  if (role === 'supervisor') {
    return ctx.respondent ? (ctx.cheatEstablished ? 1 : -8) : 0;
  }
  if (!ctx.respondent) return 0;
  if (agg.outcome === 'doubt') return 0;
  if (ctx.cheatEstablished) {
    return ctx.missedCheat ? -5 : 3;
  }
  if (agg.outcome === 'pass') {
    return ctx.factCheatButPassed ? -5 : 2;
  }
  return 0;
}

/* ===========================================================================
 * 七、成功/失败判定与结局（参数表第 10 章）
 * ========================================================================= */

/**
 * 成功判定条件（参数表 10.2）
 */
function judgeOutcome({ periodDays, checkedDays, finalWeight, targetWeight, breaks, cheatEstablished }) {
  if (cheatEstablished) {
    return { success: false, reason: 'cheat', reasonText: '作弊成立，判负' };
  }
  const limit = PERIODS[periodDays].breakLimit;
  if (breaks > limit) {
    return { success: false, reason: 'break', reasonText: '断卡超出上限，判负' };
  }
  if (checkedDays < PERIODS[periodDays].totalDays - limit) {
    return { success: false, reason: 'break', reasonText: '打卡天数不足，判负' };
  }
  if (finalWeight === null || finalWeight === undefined) {
    return { success: false, reason: 'no_data', reasonText: '缺少最终体重数据，判负' };
  }
  if (finalWeight > targetWeight) {
    return { success: false, reason: 'not_reached', reasonText: '未达到目标体重，判负' };
  }
  return { success: true, reason: 'success', reasonText: '达标，押金全额退还' };
}

/* ===========================================================================
 * 八、中期到账（参数表 1.6 / 3.3）
 * ========================================================================= */

function midPayoutCredit(periodDays, payoutDay) {
  if (periodDays === 7) return 0;
  if (payoutDay === 7) return 5;
  if (payoutDay === 30) return 10;
  return 0;
}

module.exports = {
  PERIODS,
  nodeNames,
  calcDates,
  dayIndexOf,
  isNodeDay,
  nodeIndexOf,
  /* ⚠️ 2026-12-03：判定窗口规则（原来 witness.js 和 flags.js 各写一份，
   *   flags.js 那份还调用了一个不存在的函数 → 节点日首页 500）。 */
  JUDGE_WINDOW_HOURS,
  judgeDeadline,
  judgeDeadlineMs,
  isJudgeWindowClosed,
  /* ⚠️ 2026-12-05：判定窗口起算点改成「打卡通过的那一刻」
   *   （老数据 passed_at 为 NULL → 自动退回按节点日算，历史显示不变） */
  judgeDeadlineByCheckin,
  judgeDeadlineMsByCheckin,
  isJudgeWindowClosedByCheckin,

  CHECKIN_WORDS,
  randomCheckinWord,
  /* ⚠️ 2026-12-02：每日打卡词（366 个词按顺序循环） */
  wordOfDay,
  wordIndexOfDay,
  dailyCheckinWord,
  checkinWordForDate,
  WORD_EPOCH,
  CHECKIN_NOTE_MAX,
  MAX_EXTRA_PHOTOS,

  tierByAttendance,
  TIER_FACTOR,
  TIER_NAMES,
  tierNameOf,
  effectiveTier,
  WITNESS_MAX,

  CREDIT,
  CREDIT_EVENTS,
  creditTierOf,
  CREDIT_TIER_RULES,
  applyCredit,
  settleCreditDelta,

  depositRequired,
  depositOptionsFor,
  validateDeposit,
  settleDeposit,
  MICRO_DEPOSIT_YUAN,

  breakState,
  breakWarning,
  MAKEUP_WINDOW_HOURS,

  DECISION,
  witnessQuorum,
  aggregateVerdict,
  settleVerdictCredit,

  judgeOutcome,

  midPayoutCredit,
};
