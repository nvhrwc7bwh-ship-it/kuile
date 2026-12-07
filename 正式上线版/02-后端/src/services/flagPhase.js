/**
 * 亏了 · Flag「阶段」判断（待结算 / 能不能立新局）
 * ===========================================================================
 * 【产品口径 · 2026-12-07】
 *
 * 一、「待结算」
 *   最后一天（第 period_days 天）的打卡通过 AI 审核之后，这一局用户这边已经
 *   没有事可做了，只剩等见证席 / 人工审核出结果再结算。这段时间对用户和别人
 *   展示为【待结算】，不再叫「进行中」。
 *
 *   ⚠️ 它是【派生展示状态】，数据库 flag.status 仍然是 running：
 *     · 见证待判推送（notificationService）只认 status='running'
 *     · 定时任务结算、断卡判定、用户统计都依赖 running
 *     · 新增枚举值还要写迁移
 *   所以不新增状态，只在读的时候算。数据库里的 settling（结算过程中的瞬时态）
 *   也统一显示为「待结算」。
 *
 * 二、「能不能立新局」（一个人同一时间只有一个「进行中」的局）
 *   挡住新局的情况：
 *     ① 有筹备中（prep）的局
 *     ② 有进行中（running）的局，且【最后一天还没打卡通过】，且结束日还没过
 *   不挡的情况：
 *     · 最后一天打卡已通过 AI → 即使还在等见证 / 审核 / 结算，也可以立新局
 *     · 结束日已过、最后一天却没通过 → 不挡（马上会被定时任务结算为失败）
 *   所以同一个人最多同时出现两个局：一个「进行中」+ 一个「待结算」。
 *
 *   小程序（myFlags 页）、后端 createFlag 校验、网页后台「已立 FLAG」按钮
 *   都用这里同一个定义，避免三处各写各的。
 * ===========================================================================
 */
const db = require('../db');
const { todayStr } = require('../utils');

/** 周期天数（= 最后一天的 day_index）只可能是这几个 */
const PERIOD_DAYS = [7, 14, 30, 90];

/**
 * 这批局里「最后一天已打卡通过」的局 id 集合
 * @param {Array<{id:string, period_days:number}>} flags  flag 行
 * @param {object} [exec] db 或事务对象
 * @returns {Promise<Set<string>>}
 */
async function lastDayOkSet(flags, exec) {
  const runner = exec || db;
  const set = new Set();
  const list = (flags || []).filter(function (f) { return f && f.id; });
  if (!list.length) return set;
  const rows = await runner.query(
    `SELECT flag_id, day_index FROM checkin
      WHERE flag_id IN (${list.map(function () { return '?'; }).join(',')})
        AND status = 'ok' AND day_index IN (${PERIOD_DAYS.join(',')})`,
    list.map(function (f) { return f.id; })
  );
  const periodOf = {};
  list.forEach(function (f) { periodOf[f.id] = Number(f.period_days); });
  (rows || []).forEach(function (c) {
    if (Number(c.day_index) === periodOf[c.flag_id]) set.add(c.flag_id);
  });
  return set;
}

/**
 * 是不是「待结算」
 * @param {object} f flag 行（至少 id / status）
 * @param {Set<string>} okSet lastDayOkSet 的结果
 */
function isWaitingSettle(f, okSet) {
  if (!f) return false;
  if (f.status === 'settling') return true;
  return f.status === 'running' && !!(okSet && okSet.has(f.id));
}

/**
 * 展示给用户看的状态文案（跟 flag.status 并存，不替代它）
 * 待结算以外的状态返回 ''，让调用方走原来的映射。
 */
function waitingText(f, okSet) {
  return isWaitingSettle(f, okSet) ? '待结算' : '';
}

/**
 * 这一局会不会挡住新建局
 * @param {object} f flag 行（id / status / end_date）
 * @param {Set<string>} okSet
 * @param {string} [today] YYYY-MM-DD，默认今天
 */
function blocksNewFlag(f, okSet, today) {
  if (!f) return false;
  if (f.status === 'prep') return true;
  if (f.status !== 'running') return false;
  if (okSet && okSet.has(f.id)) return false;          /* 最后一天已通过 → 不挡 */
  const t = today || todayStr();
  return String(f.end_date) >= t;                      /* 结束日已过 → 不挡 */
}

/** 被挡住时给用户看的话 */
function blockReasonOf(status) {
  return status === 'prep'
    ? '你有一个筹备中的 Flag，先等它开始或取消它，再立新的'
    : '你还有一个进行中的 Flag，最后一天打卡通过后才能立新的';
}

/**
 * 找出挡住这个用户立新局的那一局（没有就返回 null）
 * @param {object} exec db 或事务对象
 * @param {string} userId
 * @returns {Promise<{flag:object, reason:string}|null>}
 */
async function findCreateBlock(exec, userId) {
  const runner = exec || db;
  const rows = await runner.query(
    `SELECT * FROM flag WHERE user_id = ? AND status IN ('prep','running')
      ORDER BY created_at DESC`,
    [userId]
  );
  if (!rows || !rows.length) return null;
  const okSet = await lastDayOkSet(rows, runner);
  const today = todayStr();
  for (const f of rows) {
    if (blocksNewFlag(f, okSet, today)) {
      return { flag: f, reason: blockReasonOf(f.status) };
    }
  }
  return null;
}

module.exports = {
  lastDayOkSet,
  isWaitingSettle,
  waitingText,
  blocksNewFlag,
  blockReasonOf,
  findCreateBlock,
};
