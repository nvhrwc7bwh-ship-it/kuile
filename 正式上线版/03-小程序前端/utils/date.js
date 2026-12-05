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
function fmtSmart(raw) {
  if (!raw) return '';

  let d;
  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return String(raw);
    d = raw;
  } else {
    const s = String(raw);
    /* MySQL DATETIME 是 "2026-12-05 09:30:00" ——
       直接 new Date(s) 在 iOS/Safari 上会解析失败（要 ISO 格式），
       所以这里先把字符串拆开，数字自己拼成 Date。 */
    const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
    if (m) {
      d = new Date(
        Number(m[1]), Number(m[2]) - 1, Number(m[3]),
        Number(m[4] || 0), Number(m[5] || 0), 0, 0
      );
    } else {
      const t = new Date(s).getTime();
      if (isNaN(t)) return s;
      d = new Date(t);
    }
  }
  if (isNaN(d.getTime())) return String(raw);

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

module.exports = {
  pad2,
  fmtMd,
  fmtDate,
  fmtSmart,
  fmtYmD,
};
