/**
 * 亏了 · 正式上线版 · 结算时机（什么时候该结算这一局）
 * ===========================================================================
 * 【产品口径 · 2026-12-07】
 *   原来：结束日一过（end_date < 今天）就结算，见证席怎么判都不管。
 *   现在：按「见证有没有判完 / 有没有人工审核在等」决定结算时机 ——
 *
 *   ① 没有见证席 / 最后一个节点（最后一天）没通过 AI → 结束日的【第二天】结算；
 *   ② 最后一天通过了、有见证席：
 *        · 所有见证席都投了票、且没有待审的人工审核 → 【最后一票投完立刻】结算；
 *        · 有人没投、但没人提质疑          → 最后一天通过后【48 小时】窗口一到就结算；
 *        · 有人工审核待处理                → 等审核出结果再结算；
 *   ③ 人工审核最多拦 24 小时：24 小时没人处理 → 当作没有作弊先结算，
 *      以后审核「不通过」再事后补扣（services/postReview.js）。
 *   所以最迟 = 最后一天通过 + 48 小时（窗口）+ 24 小时（审核）= 72 小时。
 *
 *   ⚠️ 见证席投「作弊 / 存疑」只会转人工审核，不再直接当作「作弊成立」；
 *      作弊成立只能由人工审核「不通过」认定。
 *
 * 【怎么用】
 *   const ctx = await loadContext(flags);          // 一次查完这批局的相关数据
 *   const p = plan(flag, ctx, Date.now());         // { ready, readyAt, reason, holdUntil }
 *   · 定时任务 / 投票后 / 审核后：p.ready 为真就结算；
 *   · 首页：用 p.readyAt 显示「预计 X 时结算」。
 *
 * 【只读】本文件只查询、不写库。
 * ===========================================================================
 */
const db = require('../db');
const R = require('../domain/rules');
const { addDays } = require('../utils');

/** 人工审核最多拦住结算多久（小时） */
const REVIEW_HOLD_HOURS = 24;
const HOUR = 3600000;

function inList(n) {
  return new Array(n).fill('?').join(',');
}

/**
 * 一次查完这批局的结算相关数据
 * @param {Array<object>} flags flag 行（id / user_id / period_days）
 * @param {object} [exec] db 或事务
 */
async function loadContext(flags, exec) {
  const runner = exec || db;
  const list = (flags || []).filter(function (f) { return f && f.id; });
  const ctx = {
    lastDay: new Map(),        /* flagId → { status, passedAt(ms|null) } */
    witnessIds: new Map(),     /* flagId → Set(已接受的见证席，不含发起人) */
    lastNodeVoters: new Map(), /* flagId → Set(最后一个节点已投票的见证席) */
    pendingAudits: new Map(),  /* flagId → [审核创建时间 ms] */
  };
  if (!list.length) return ctx;
  const ids = list.map(function (f) { return f.id; });
  const byId = {};
  list.forEach(function (f) { byId[f.id] = f; });

  /* ---- 最后一天的打卡（day_index 只可能是 7/14/30/90，查的时候先缩小范围）---- */
  const cks = await runner.query(
    `SELECT id, flag_id, day_index, status, passed_at FROM checkin
      WHERE flag_id IN (${inList(ids.length)}) AND day_index IN (7, 14, 30, 90)`,
    ids
  );
  (cks || []).forEach(function (c) {
    const f = byId[c.flag_id];
    if (!f || Number(c.day_index) !== Number(f.period_days)) return;
    ctx.lastDay.set(c.flag_id, {
      status: c.status,
      passedAt: c.passed_at ? new Date(c.passed_at).getTime() : null,
    });
  });

  /* ---- 见证席（已接受，不含发起人自己）---- */
  const ws = await runner.query(
    `SELECT flag_id, user_id FROM flag_witness
      WHERE status = 'accepted' AND flag_id IN (${inList(ids.length)})`,
    ids
  );
  (ws || []).forEach(function (w) {
    const f = byId[w.flag_id];
    if (!f || w.user_id === f.user_id) return;
    if (!ctx.witnessIds.has(w.flag_id)) ctx.witnessIds.set(w.flag_id, new Set());
    ctx.witnessIds.get(w.flag_id).add(w.user_id);
  });

  /* ---- 最后一个节点的投票 ---- */
  const vs = await runner.query(
    `SELECT flag_id, node_index, witness_id, decision FROM verdict
      WHERE flag_id IN (${inList(ids.length)})`,
    ids
  );
  (vs || []).forEach(function (v) {
    const f = byId[v.flag_id];
    if (!f || !v.decision) return;
    const period = R.PERIODS[f.period_days];
    if (!period || Number(v.node_index) !== period.judgeCount) return;
    if (!ctx.lastNodeVoters.has(v.flag_id)) ctx.lastNodeVoters.set(v.flag_id, new Set());
    ctx.lastNodeVoters.get(v.flag_id).add(v.witness_id);
  });

  /* ---- 待处理的人工审核（这批局的打卡下）---- */
  const pend = await runner.query(
    `SELECT biz_id, created_at FROM audit WHERE biz_type = 'checkin' AND status = 'pending'`
  );
  const ckFlag = {};
  if (pend && pend.length) {
    const pck = await runner.query(
      `SELECT id, flag_id FROM checkin WHERE id IN (${inList(pend.length)})`,
      pend.map(function (a) { return a.biz_id; })
    );
    (pck || []).forEach(function (c) { ckFlag[c.id] = c.flag_id; });
  }
  (pend || []).forEach(function (a) {
    const flagId = ckFlag[a.biz_id];
    if (!flagId || !byId[flagId]) return;
    if (!ctx.pendingAudits.has(flagId)) ctx.pendingAudits.set(flagId, []);
    ctx.pendingAudits.get(flagId).push(new Date(a.created_at).getTime());
  });

  return ctx;
}

/**
 * 算这一局的结算时机
 * @param {object} f flag 行（id / user_id / period_days / end_date）
 * @param {object} ctx loadContext 的结果
 * @param {number} [now]
 * @returns {{ready:boolean, readyAt:number, reason:string, holdUntil:number, reviewing:boolean}}
 *   readyAt 是「最早可以结算的时刻」（毫秒）；已经可以结算则 ≤ now
 *   reason: next_day（等结束日过完）/ all_voted（见证席都投完了）/ window（等 48 小时窗口）
 */
function plan(f, ctx, now) {
  const t = now === undefined ? Date.now() : now;
  const nextDayAt = Date.parse(addDays(String(f.end_date), 1) + 'T00:00:00Z');

  /* 人工审核拦住的时间：每条待审最多拦 24 小时 */
  const pend = ctx.pendingAudits.get(f.id) || [];
  let holdUntil = 0;
  pend.forEach(function (c) {
    holdUntil = Math.max(holdUntil, c + REVIEW_HOLD_HOURS * HOUR);
  });
  const reviewing = holdUntil > t;

  const last = ctx.lastDay.get(f.id);
  const lastOk = !!(last && last.status === 'ok');
  const witnesses = ctx.witnessIds.get(f.id) || new Set();

  let baseAt;
  let reason;
  if (!lastOk || witnesses.size === 0) {
    baseAt = nextDayAt;
    reason = 'next_day';
  } else {
    const voters = ctx.lastNodeVoters.get(f.id) || new Set();
    let voted = 0;
    witnesses.forEach(function (w) { if (voters.has(w)) voted++; });
    if (voted >= witnesses.size) {
      baseAt = 0;
      reason = 'all_voted';
    } else {
      /* 老数据 passed_at 为空 → 当作窗口早就关了 */
      baseAt = last.passedAt ? last.passedAt + R.JUDGE_WINDOW_HOURS * HOUR : 0;
      reason = 'window';
    }
  }

  const readyAt = Math.max(baseAt, reviewing ? holdUntil : 0);
  return {
    ready: t >= readyAt,
    readyAt: readyAt > 0 ? readyAt : t,
    reason: reason,
    holdUntil: holdUntil,
    reviewing: reviewing,
  };
}

module.exports = { REVIEW_HOLD_HOURS, loadContext, plan };
