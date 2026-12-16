/**
 * 亏了 · 正式上线版 · 通用工具
 * ---------------------------------------------------------------------------
 * 【小白须知】这个文件放一些到处都要用的小工具函数。
 */
const crypto = require('crypto');

/** 生成带前缀的业务 ID */
function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(12).toString('hex');
}

/** 生成随机 token（登录态用） */
function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

/** 生成订单号：年月日时分秒 + 随机数（微信要求唯一且 ≤32 位） */
function newTradeNo(prefix = 'KL') {
  const d = new Date();
  const p = (n, len = 2) => String(n).padStart(len, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${prefix}${ts}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

/** 计算字符串 SHA256 签名（回调防重放、参数校验用） */
function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

/* ⚠️ 2026-12-16：业务上的「一天」统一按【北京时间】切换。
 *   服务器跑在 UTC，原来 toISOString().slice(0,10) 拿到的是 UTC 日期 ——
 *   北京时间 00:00 ~ 08:00 这段，后端还认为是「昨天」，
 *   打卡词、第几天、补卡判定全都差一天。 */
const CN_OFFSET_MS = 8 * 3600 * 1000;

/** 某一时刻在北京时间是哪一天（YYYY-MM-DD） */
function chinaDateStr(d = new Date()) {
  return new Date(new Date(d).getTime() + CN_OFFSET_MS).toISOString().slice(0, 10);
}

/** 今天的日期字符串（北京时间） */
function todayStr(d = new Date()) {
  return chinaDateStr(d);
}

/** 某一天北京时间 00:00 的毫秒时间戳 */
function chinaDayStartMs(dateStr) {
  return Date.parse(String(dateStr).slice(0, 10) + 'T00:00:00+08:00');
}

/** 给日期加天数 */
function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 两个日期相差几天（b - a） */
function diffDays(a, b) {
  const da = new Date(a + 'T00:00:00Z').getTime();
  const db = new Date(b + 'T00:00:00Z').getTime();
  return Math.floor((db - da) / 86400000);
}

/**
 * 把「体重」这一列归一化成：正数 = 真实体重，null = 没有体重
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   checkin.weight 这列是 NOT NULL 的，没法存 null。
 *   以前体重由用户手填，没填会报错，所以这列永远是正数。
 *
 *   ⚠️ 2026-12-02 起体重改由 AI 从打卡照片里读：
 *   AI 还没判定完 / 没读到秤面读数时，这列只能先放 0。
 *   —— 而 0 是个【危险的假数据】：
 *     · 结算时拿它跟目标体重比 → 0 < 68 → 会被误判成「达标」
 *     · 展示时显示成「0 kg」
 *   所以凡是「读体重」的地方，都必须过一遍这个函数，
 *   把 0 当成「没有体重」（null），绝不能当成真的 0 公斤。
 *
 * @param {*} v 原始值（可能是 null / undefined / 0 / 字符串 / 数字）
 * @returns {number|null} 正数体重，或 null（表示没有体重）
 */
function normalizeWeight(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return null;
  return n;
}

/** 标准 API 返回格式 */
function ok(data = null, msg = 'ok') {
  return { code: 0, msg, data };
}

/** 失败返回格式 */
function fail(code, msg, data = null) {
  return { code, msg, data };
}

/** 业务错误（会被统一转成 HTTP 400 + code） */
class BizError extends Error {
  constructor(code, msg) {
    super(msg);
    this.code = code;
    this.biz = true;
  }
}

/** 常用错误码 */
const ERR = {
  PARAM: 40001,        // 参数不对
  UNAUTHORIZED: 40100, // 没登录
  TOKEN_EXPIRED: 40101,
  FORBIDDEN: 40300,    // 没权限
  NOT_FOUND: 40400,    // 找不到
  CONFLICT: 40900,     // 状态冲突
  SERVER: 50000,       // 服务器内部错误
  WECHAT: 50200,       // 微信接口错误
  AI: 50300,           // AI 服务错误
};

module.exports = {
  newId,
  newToken,
  newTradeNo,
  sha256,
  todayStr,
  chinaDateStr,
  chinaDayStartMs,
  CN_OFFSET_MS,
  addDays,
  diffDays,
  normalizeWeight,
  ok,
  fail,
  BizError,
  ERR,
};
