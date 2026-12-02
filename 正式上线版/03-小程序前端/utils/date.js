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

module.exports = {
  pad2,
  fmtMd,
  fmtDate,
};
