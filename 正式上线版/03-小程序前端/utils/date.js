/**
 * 亏了 · 正式上线版 · 日期格式化
 * ===========================================================================
 * 【这个文件解决什么】
 *   小程序里到处要显示日期，但每处自己写一遍格式化很容易走形。
 *   这里统一一处口径：
 *     · fmtMd()   —— 「10 月 18 日」的中文写法（月、日都补零）
 *     · fmtFull() —— 「2026-10-18」这种原样保留
 *
 * 【⚠️ 2026-12-02：月和日都补零】
 *   原来写的是「11 月 30 日」「12 月 6 日」——
 *   个位数不补零的话，「12 月 6 日」比「11 月 30 日」窄一截，
 *   并排显示时字对不齐（尤其在见证席节点条那种一行几个数字的地方）。
 *   改成「12 月 06 日」「01 月 06 日」之后，
 *   每个字的宽度都一样，一眼就能对齐。
 * ===========================================================================
 */

/**
 * 补零 —— 6 → "06"，12 → "12"
 * @param {number|string} n
 * @returns {string}
 */
function pad2(n) {
  const s = String(n);
  return s.length >= 2 ? s : '0' + s;
}

/**
 * 月 日 → 「10 月 18 日」（月、日都补零）
 * ---------------------------------------------------------------------------
 * @param {number} m 月（1-12）
 * @param {number} d 日（1-31）
 * @returns {string}
 */
function fmtMd(m, d) {
  return pad2(m) + ' 月 ' + pad2(d) + ' 日';
}

/**
 * 把后端 various 形状的日期转成「10 月 18 日」
 * ---------------------------------------------------------------------------
 * 【兼容各种形状】
 *   · "2026-10-18 14:23:05"  （MySQL DATETIME）
 *   · "2026-10-18"           （DATE）
 *   · Date 对象
 *   · 时间戳数字
 *   解析不了就原样返回 —— 宁可显示原始值，也不要显示空白。
 *
 * @param {string|Date|number} raw
 * @param {string} fallback 解析不出来时返回什么（默认空串）
 * @returns {string}
 */
function fmtDate(raw, fallback) {
  const fb = fallback === undefined ? '' : fallback;
  if (!raw) return fb;

  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return fb;
    return fmtMd(raw.getMonth() + 1, raw.getDate());
  }

  const s = String(raw);

  /* 优先按 YYYY-MM-DD 前缀解析 —— 数据库里的 DATE / DATETIME 都是这个形状 */
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return fmtMd(Number(m[2]), Number(m[3]));

  /* 不是日期字符串就试一下能不能转成时间戳 */
  const t = new Date(s).getTime();
  if (isNaN(t)) return raw ? s : fb;

  const d = new Date(t);
  return fmtMd(d.getMonth() + 1, d.getDate());
}

/**
 * 「12-03」—— 只月日，不写年
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-06 用户口径】
 *   「点击『日历』现在是按第 1 天、第 2 天这样的，改成日期的，12-03，不用写年。」
 *   —— 日历是【按天滚动】看的，用户想知道的是「哪天」，
 *      不是「这是周期里的第几天」。而且「第 N 天」还得自己换算成日期，
 *      看的人反而更费劲。
 *
 * 【为什么月、日都补零】
 *   「12-03」而不是「12-3」——
 *   一列日期并排看的时候，位数不统一会歪。
 *   （跟 fmtMd 的补零逻辑是同一个理由。）
 *
 * 【为什么不写年】
 *   一个周期最长 90 天，跨年的概率很低，
 *   写上年份只会把每行撑长、挤掉旁边的体重数字。
 *   —— 真跨年了，日期对不上时用户自己能看出来。
 *
 * @param {string|Date|number} raw 后端给的时间
 * @returns {string} 形如「12-03」；解析不出来就原样返回
 */
function fmtMdShort(raw) {
  if (!raw) return '';

  let m = 0, d = 0;

  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return String(raw);
    m = raw.getMonth() + 1;
    d = raw.getDate();
  } else {
    const s = String(raw);
    /* MySQL DATE / DATETIME 都是 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:mm:ss" */
    const mm = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (mm) {
      m = Number(mm[2]);
      d = Number(mm[3]);
    } else {
      const t = new Date(s).getTime();
      if (isNaN(t)) return s;
      const dt = new Date(t);
      m = dt.getMonth() + 1;
      d = dt.getDate();
    }
  }

  return pad2(m) + '-' + pad2(d);
}

/**
 * 「智能时间」—— 留言、动态、流水这类地方用的时间
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   后端给的是 MySQL 原生的 `2026-12-05 09:30:00` —— 又长又难读。
 *   而留言区要显示的是「刚刚那条留言是几点的」，用户真正关心的是
 *   【离现在多久】，而不是完整的年月日时分秒。
 *
 * 【口径】
 *   今天  → "09:30"           刚刚的事，看时间就够
 *   昨天  → "昨天 09:30"      一天之隔，标出来有价值
 *   今年  → "12-05 09:30"     同一年内不需要年份
 *   往年  → "2025-12-05 09:30"  跨年才加年份
 *
 * 【⚠️ 为什么不改后端】
 *   created_at 这个字段被通知、异议、信用流水、见证席收益…到处用，
 *   每个地方的口径不一样（有的要「3分钟前」，有的要完整日期）——
 *   在后端改会波及一片。统一在前端格式化，各页面自己挑口径。
 *
 * @param {string|Date|number} raw 后端给的时间
 * @returns {string} 解析不出来就原样返回（宁可丑也不要空白）
 */
/**
 * 「后端给的时间」→ Date（2026-12-16 修正时区）
 * ---------------------------------------------------------------------------
 * 【bug】后端所有接口返回的时间都是【UTC ISO 字符串】，形如
 *   "2026-12-16T07:10:51.505Z"（MySQL DATETIME 经 JSON 序列化而来）。
 *   老逻辑用正则拆年月日时分后按【本地时间】拼 Date，把结尾的 "Z" 扔掉了 ——
 *   结果：北京时间 15:10 留的言显示成 07:10；每天 0:00~8:00，「今天/昨天」
 *   会整体早一天。
 *
 * 【口径】
 *   · 带时区标记（末尾 Z / +08:00 / -0500）→ 按真实时刻解析（时区转换正确）
 *   · 裸的 "YYYY-MM-DD HH:mm:ss"（没有任何时区信息）→ 按 UTC 解析 ——
 *     因为 MySQL DATETIME 列存的就是 UTC，库里有的字段会以这种形态透出
 *     （JSON.stringify 会把 Date 列序列化成 ISO；自己手拼的 SELECT 结果则是裸格式）
 *   · 纯日期 "YYYY-MM-DD" → 按本地日期处理（Date 类型的字段不涉及时刻）
 *   · 时间戳数字 → 直接当毫秒时刻
 *
 * @param {string|Date|number} raw
 * @returns {Date|null} 解析不出来返回 null
 */
function parseServerTime(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === 'number') {
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
  }

  const s = String(raw).trim();

  /* ① 带时区标记的 ISO（"...Z" / "...+08:00" / "...-0500"）→ 按真实时刻 */
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  /* ② 裸 "YYYY-MM-DD HH:mm:ss" → 按 UTC（后端 MySQL DATETIME 就是 UTC） */
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    return new Date(Date.UTC(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)
    ));
  }

  /* ③ 纯日期 "YYYY-MM-DD" → 本地日期（DATE 类型，不含时刻） */
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  /* ④ 兜底：让 JS 引擎自己试 */
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function fmtSmart(raw) {
  if (!raw) return '';

  const d = parseServerTime(raw);
  if (!d) return String(raw);

  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());

  /* 今天的零点 */
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const now = new Date();
  const nowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  /* 相差几天（用零点算，避免「昨天 23:50」被算成今天） */
  const dayDiff = Math.round((nowStart - today) / 86400000);

  /* 今天 */
  if (dayDiff === 0) return hh + ':' + mm;
  /* 昨天 */
  if (dayDiff === 1) return '昨天 ' + hh + ':' + mm;
  /* 今年 */
  if (d.getFullYear() === now.getFullYear()) {
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hh + ':' + mm;
  }
  /* 往年 */
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + hh + ':' + mm;
}

/**
 * 「年-月-日」—— 「2026-12-4」
 * ---------------------------------------------------------------------------
 * 【口径】
 *   年 4 位，月 2 位，【日不补零】。
 *   —— 用户要的就是「2026-12-4」这种写法：
 *      月补零（日历习惯），日不补零（口语习惯，12 月 4 号就说 4 号）。
 *
 * 【为什么单独一个函数，不复用 fmtMd】
 *   fmtMd 是「12 月 04 日」那种中文写法，给留言、动态用的；
 *   这里要的是紧凑的「2026-12-4」，语义不同，别混用。
 *
 * @param {string|Date|number} raw 后端给的时间
 * @returns {string} 解析不出来就原样返回（宁可丑也不要空白）
 */
function fmtYmD(raw) {
  if (!raw) return '';

  let y = 0, m = 0, d = 0;

  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return String(raw);
    y = raw.getFullYear();
    m = raw.getMonth() + 1;
    d = raw.getDate();
  } else {
    const s = String(raw);
    /* MySQL DATE / DATETIME 都是 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:mm:ss" */
    const mm = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (mm) {
      y = Number(mm[1]);
      m = Number(mm[2]);
      d = Number(mm[3]);
    } else {
      const t = new Date(s).getTime();
      if (isNaN(t)) return s;
      const dt = new Date(t);
      y = dt.getFullYear();
      m = dt.getMonth() + 1;
      d = dt.getDate();
    }
  }

  return y + '-' + pad2(m) + '-' + d;
}

/**
 * 判定窗口倒计时 —— 统一用【小时】
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-05 用户口径】
 *   「不要用天，用小时倒计时。」
 *
 * 【为什么】
 *   判定窗口是【48 小时】，最长也就两天。
 *   写成「还剩 2 天」会让人以为【还有一整天】，
 *   而「还剩 47 小时」能让人立刻意识到「只剩不到两天，得赶紧判」。
 *   —— 天这个单位在 48 小时的尺度上太粗，会骗人。
 *
 * 【口径】
 *   已过窗口     → 「窗口已关闭」
 *   ≥ 1 小时     → 「还剩 N 小时」
 *   不足 1 小时  → 「还剩 N 分钟」（最后冲刺阶段要更精确）
 *
 * 【跟后端的关系】
 *   后端 witness.js 的 judgeDeadlineText() 是同一套口径 ——
 *   但后端返回的是【服务器算的那一刻】的快照，页面放着不动不会变。
 *   所以前端要显示「实时倒计时」的地方，用这个函数自己算。
 *
 * @param {string|Date|number} deadlineAt 截止时间
 * @param {number} [now] 当前时间戳（默认 Date.now()，方便测试）
 * @returns {string}
 */
function fmtCountdownHours(deadlineAt, now) {
  if (!deadlineAt) return '';
  const end = deadlineAt instanceof Date ? deadlineAt.getTime() : new Date(deadlineAt).getTime();
  if (!isFinite(end)) return '';
  const base = now === undefined ? Date.now() : now;

  const left = end - base;
  if (left <= 0) return '窗口已关闭';

  const hours = Math.floor(left / 3600000);
  if (hours >= 1) return '还剩 ' + hours + ' 小时';
  return '还剩 ' + Math.max(1, Math.floor(left / 60000)) + ' 分钟';
}

/**
 * 时长（不带「还剩」前缀）—— 召集令那种「报名窗口还剩 __」用
 * ---------------------------------------------------------------------------
 * 【口径跟 fmtCountdownHours 一致】
 *   ≥ 1 小时 → 「47 小时」
 *   < 1 小时 → 「23 分钟」
 *
 * @param {string|Date|number} deadlineAt 截止时间
 * @param {number} [now] 当前时间戳（默认 Date.now()）
 * @returns {string}
 */
function fmtDurationHours(deadlineAt, now) {
  if (!deadlineAt) return '';
  const end = deadlineAt instanceof Date ? deadlineAt.getTime() : new Date(deadlineAt).getTime();
  if (!isFinite(end)) return '';
  const base = now === undefined ? Date.now() : now;

  const left = end - base;
  if (left <= 0) return '已结束';

  const hours = Math.floor(left / 3600000);
  if (hours >= 1) return hours + ' 小时';
  return Math.max(1, Math.floor(left / 60000)) + ' 分钟';
}

module.exports = {
  parseServerTime,
  pad2,
  fmtMd,
  /* ⚠️ 2026-12-06：日历用「12-03」（只月日，不写年） */
  fmtMdShort,
  fmtDate,
  fmtSmart,
  fmtYmD,
  /* ⚠️ 2026-12-05：判定窗口倒计时统一用小时（不用天） */
  fmtCountdownHours,
  fmtDurationHours,
};
