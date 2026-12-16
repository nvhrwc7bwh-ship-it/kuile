/**
 * 亏了 · 真实用户 Flag 社交氛围增强
 * ===========================================================================
 * 【口径（终稿）】
 *   · 只对【真实微信用户】名下、状态为 prep/running/settling 的 Flag
 *   · 点赞：只加 flag.like_count，不写 like 表、不加互动
 *   · 监督：从 usr_test_* 池抽人写入 supervise，同一局不重复、不加互动
 *   · 当日总额拆成多笔、随机时段发放（几乎总是 +1/+2），禁止一次灌完
 *   · 用户无感、无开关；本地 SKIP_SCHEDULER 时不跑
 *
 * 【两段逻辑】
 *   planToday()  —— 每天每 Flag 规划一次，写入 boost_plan + boost_queue
 *   drainDue()   —— 每分钟把到期任务执行掉
 * ===========================================================================
 */
const db = require('../db');
const logger = require('../logger');
const { newId } = require('../utils');

/* ⚠️ 2026-12-16：testUserService.js 已在 55cb5de 删除，这里原来 require 它 →
 *   每分钟 drainDue 都抛 MODULE_NOT_FOUND。只用到两个前缀，直接内联。 */
const TEST_ID_PREFIX = 'usr_test_';
const TEST_OPENID_PREFIX = 'test_openid_';

const ACTIVE_STATUSES = ['prep', 'running', 'settling'];

/* ---------------------------------------------------------------------------
 * 中国时区辅助（规划按北京日历日；fire_at 存 UTC）
 * ------------------------------------------------------------------------- */

function chinaOffsetMs() {
  return 8 * 3600 * 1000;
}

/** 北京日历日 YYYY-MM-DD */
function chinaDateStr(d) {
  const t = new Date((d || new Date()).getTime() + chinaOffsetMs());
  return t.toISOString().slice(0, 10);
}

/** 把「北京日期 + 时:分」转成 Date（UTC 瞬间） */
function chinaLocalToDate(dateStr, hour, minute) {
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return new Date(dateStr + 'T' + hh + ':' + mm + ':00+08:00');
}

/** MySQL DATETIME 字符串（UTC） */
function toMysqlUtc(d) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/* ---------------------------------------------------------------------------
 * 随机工具（导出给单测）
 * ------------------------------------------------------------------------- */

function randInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * 加权区间抽样
 * ranges: [{ lo, hi, weight }, ...]
 */
function sampleWeightedRange(ranges) {
  let total = 0;
  for (let i = 0; i < ranges.length; i++) total += ranges[i].weight;
  let r = Math.random() * total;
  for (let i = 0; i < ranges.length; i++) {
    r -= ranges[i].weight;
    if (r <= 0) return randInt(ranges[i].lo, ranges[i].hi);
  }
  const last = ranges[ranges.length - 1];
  return randInt(last.lo, last.hi);
}

/** 当日点赞总额：筹备偏小；进行中/结算中 10~50 且越大越稀有 */
function sampleLikeTotal(status) {
  if (status === 'prep') {
    return sampleWeightedRange([
      { lo: 3, hi: 5, weight: 40 },
      { lo: 6, hi: 8, weight: 30 },
      { lo: 9, hi: 10, weight: 20 },
      { lo: 11, hi: 12, weight: 10 },
    ]);
  }
  return sampleWeightedRange([
    { lo: 10, hi: 15, weight: 40 },
    { lo: 16, hi: 25, weight: 30 },
    { lo: 26, hi: 35, weight: 20 },
    { lo: 36, hi: 45, weight: 8 },
    { lo: 46, hi: 50, weight: 2 },
  ]);
}

/** 当日监督人数 */
function sampleWatchTotal(status) {
  if (status === 'prep') {
    /* 60% 不加，40% 加 1 */
    return Math.random() < 0.4 ? 1 : 0;
  }
  /* 70% → 1，30% → 2 */
  return Math.random() < 0.7 ? 1 : 2;
}

/**
 * 把总额拆成 1~2（偶发 3）的多笔，和为 total
 */
function splitLikeDeltas(total) {
  const t = Math.max(0, Math.floor(Number(total) || 0));
  const parts = [];
  let left = t;
  while (left > 0) {
    let d = 1;
    const r = Math.random();
    if (left >= 3 && r < 0.08) d = 3;
    else if (left >= 2 && r < 0.45) d = 2;
    d = Math.min(d, left);
    parts.push(d);
    left -= d;
  }
  return parts;
}

/**
 * 在 [fromMin, endMin]（当天分钟数，北京）内排 count 个时刻，尽量 ≥ minGap 分钟
 * 返回分钟数数组（已排序）
 */
function scheduleMinuteSlots(count, fromMin, endMin, minGap) {
  const n = Math.max(0, count | 0);
  if (n === 0) return [];
  let start = Math.max(0, fromMin | 0);
  let end = Math.max(start + 1, endMin | 0);
  let gap = Math.max(1, minGap | 0);

  /* 窗口装不下就压缩间隔 */
  const need = gap * (n - 1);
  if (need > end - start) {
    gap = Math.max(1, Math.floor((end - start) / Math.max(1, n)));
  }

  const slots = [];
  for (let i = 0; i < n; i++) {
    slots.push(start + Math.floor(Math.random() * (end - start + 1)));
  }
  slots.sort(function (a, b) { return a - b; });

  for (let i = 1; i < slots.length; i++) {
    if (slots[i] < slots[i - 1] + gap) slots[i] = slots[i - 1] + gap;
  }
  /* 溢出则从末尾往回压 */
  if (slots.length && slots[slots.length - 1] > end) {
    slots[slots.length - 1] = end;
    for (let i = slots.length - 2; i >= 0; i--) {
      if (slots[i] > slots[i + 1] - gap) slots[i] = Math.max(start, slots[i + 1] - gap);
    }
  }
  return slots;
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/* ---------------------------------------------------------------------------
 * 规划
 * ------------------------------------------------------------------------- */

async function listBoostableFlags() {
  return db.query(
    `SELECT f.id, f.status, f.user_id
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE f.status IN ('prep', 'running', 'settling')
        AND NOT (u.id LIKE ? AND u.openid LIKE ?)`,
    [
      TEST_ID_PREFIX + '%',
      TEST_OPENID_PREFIX + '%',
    ]
  );
}

/**
 * 为单个 Flag 规划「北京今日」的队列；已规划则跳过
 * @returns {Promise<{ planned: boolean, likeTotal?: number, watchTotal?: number }>}
 */
async function planFlagForDate(flag, planDate, now) {
  const existing = await db.queryOne(
    'SELECT flag_id FROM boost_plan WHERE flag_id = ? AND plan_date = ?',
    [flag.id, planDate]
  );
  if (existing) return { planned: false };

  const likeTotal = sampleLikeTotal(flag.status);
  const watchTotal = sampleWatchTotal(flag.status);

  /* 活跃窗 08:00–23:00（北京）；若已过早上，从「现在+5 分钟」起排 */
  const dayStart = chinaLocalToDate(planDate, 8, 0);
  const dayEnd = chinaLocalToDate(planDate, 23, 0);
  const earliest = new Date(Math.max(now.getTime() + 5 * 60 * 1000, dayStart.getTime()));
  if (earliest.getTime() >= dayEnd.getTime()) {
    /* 太晚了：今日不再发（明天再来）；仍写 plan 防重刷 */
    await db.execute(
      'INSERT INTO boost_plan (flag_id, plan_date, like_total, watch_total) VALUES (?, ?, 0, 0)',
      [flag.id, planDate]
    );
    return { planned: true, likeTotal: 0, watchTotal: 0, skippedLate: true };
  }

  /* 转成「北京当日分钟数」方便排槽 */
  const earliestChina = new Date(earliest.getTime() + chinaOffsetMs());
  let fromM = earliestChina.getUTCHours() * 60 + earliestChina.getUTCMinutes();
  let endM = 23 * 60;
  if (fromM > endM) fromM = Math.max(0, endM - 30);

  const likeParts = splitLikeDeltas(likeTotal);
  const likeSlots = scheduleMinuteSlots(likeParts.length, fromM, endM, 20);

  /* 监督时刻：与点赞错开，间隔更大 */
  const watchSlots = scheduleMinuteSlots(watchTotal, fromM, endM, 90);

  /* 抽测试号（规划时定死 actor，避免执行时撞车） */
  let actors = [];
  if (watchTotal > 0) {
    const pool = await db.query(
      `SELECT u.id
         FROM \`user\` u
        WHERE u.id LIKE ?
          AND u.openid LIKE ?
          AND u.id NOT IN (
            SELECT s.user_id FROM supervise s WHERE s.flag_id = ?
          )`,
      [
        TEST_ID_PREFIX + '%',
        TEST_OPENID_PREFIX + '%',
        flag.id,
      ]
    );
    const ids = shuffleInPlace((pool || []).map(function (r) { return r.id; }));
    actors = ids.slice(0, watchTotal);
  }

  await db.transaction(async function (tx) {
    await tx.execute(
      'INSERT INTO boost_plan (flag_id, plan_date, like_total, watch_total) VALUES (?, ?, ?, ?)',
      [flag.id, planDate, likeTotal, actors.length]
    );

    for (let i = 0; i < likeParts.length; i++) {
      const mins = likeSlots[i] != null ? likeSlots[i] : fromM;
      const fire = chinaLocalToDate(planDate, Math.floor(mins / 60), mins % 60);
      /* 若算出来已过去，推到 now+几分钟 */
      const fireAt = fire.getTime() < now.getTime()
        ? new Date(now.getTime() + (3 + i * 2) * 60 * 1000)
        : fire;
      await tx.execute(
        `INSERT INTO boost_queue
           (id, flag_id, kind, delta, actor_user_id, fire_at, done)
         VALUES (?, ?, 'like', ?, NULL, ?, 0)`,
        [newId('bq'), flag.id, likeParts[i], toMysqlUtc(fireAt)]
      );
    }

    for (let i = 0; i < actors.length; i++) {
      const mins = watchSlots[i] != null ? watchSlots[i] : fromM;
      let fire = chinaLocalToDate(planDate, Math.floor(mins / 60), mins % 60);
      if (fire.getTime() < now.getTime()) {
        fire = new Date(now.getTime() + (15 + i * 40) * 60 * 1000);
      }
      await tx.execute(
        `INSERT INTO boost_queue
           (id, flag_id, kind, delta, actor_user_id, fire_at, done)
         VALUES (?, ?, 'watch', 1, ?, ?, 0)`,
        [newId('bq'), flag.id, actors[i], toMysqlUtc(fire)]
      );
    }
  });

  return { planned: true, likeTotal: likeTotal, watchTotal: actors.length };
}

/**
 * 扫一遍可增强 Flag，给「北京今日」尚未规划的补上计划
 */
async function planToday(now) {
  const when = now || new Date();
  const planDate = chinaDateStr(when);
  const flags = await listBoostableFlags();
  let planned = 0;
  let likes = 0;
  let watches = 0;

  for (let i = 0; i < flags.length; i++) {
    try {
      const r = await planFlagForDate(flags[i], planDate, when);
      if (r.planned && !r.skippedLate) {
        planned += 1;
        likes += r.likeTotal || 0;
        watches += r.watchTotal || 0;
      } else if (r.planned && r.skippedLate) {
        planned += 1;
      }
    } catch (e) {
      /* 主键冲突 = 并发下已规划，忽略 */
      if (e && (e.code === 'ER_DUP_ENTRY' || String(e.message || '').indexOf('Duplicate') >= 0)) {
        continue;
      }
      logger.warn('社交增强规划失败', { flagId: flags[i].id, err: e.message });
    }
  }

  return { planDate: planDate, flags: flags.length, planned: planned, likes: likes, watches: watches };
}

/* ---------------------------------------------------------------------------
 * 执行到期任务
 * ------------------------------------------------------------------------- */

async function flagStillActive(flagId) {
  const f = await db.queryOne(
    `SELECT id, status FROM flag WHERE id = ? AND status IN ('prep','running','settling')`,
    [flagId]
  );
  return !!f;
}

async function executeLike(job) {
  const delta = Math.max(1, Math.min(5, Number(job.delta) || 1));
  await db.execute(
    'UPDATE flag SET like_count = like_count + ? WHERE id = ?',
    [delta, job.flag_id]
  );
}

async function executeWatch(job) {
  const actorId = job.actor_user_id;
  if (!actorId) return false;

  const existing = await db.queryOne(
    'SELECT id FROM supervise WHERE flag_id = ? AND user_id = ?',
    [job.flag_id, actorId]
  );
  if (existing) return false;

  await db.transaction(async function (tx) {
    await tx.execute(
      'INSERT INTO supervise (id, flag_id, user_id) VALUES (?, ?, ?)',
      [newId('sup'), job.flag_id, actorId]
    );
    await tx.execute(
      'UPDATE flag SET watch_count = watch_count + 1 WHERE id = ?',
      [job.flag_id]
    );
  });
  return true;
}

/**
 * 执行到期且未完成的队列（每分钟调用）
 */
async function drainDue(now, limit) {
  const when = now || new Date();
  const lim = Math.max(1, Math.min(200, limit || 80));
  const rows = await db.query(
    `SELECT id, flag_id, kind, delta, actor_user_id
       FROM boost_queue
      WHERE done = 0 AND fire_at <= ?
      ORDER BY fire_at ASC
      LIMIT ${lim}`,
    [toMysqlUtc(when)]
  );

  let liked = 0;
  let watched = 0;
  let skipped = 0;

  for (let i = 0; i < rows.length; i++) {
    const job = rows[i];
    try {
      const active = await flagStillActive(job.flag_id);
      if (!active) {
        await db.execute('UPDATE boost_queue SET done = 1 WHERE id = ?', [job.id]);
        skipped += 1;
        continue;
      }

      if (job.kind === 'like') {
        await executeLike(job);
        liked += 1;
      } else if (job.kind === 'watch') {
        const ok = await executeWatch(job);
        if (ok) watched += 1;
        else skipped += 1;
      }

      await db.execute('UPDATE boost_queue SET done = 1 WHERE id = ?', [job.id]);
    } catch (e) {
      logger.warn('社交增强执行失败', { id: job.id, err: e.message });
      /* 失败也标 done，避免毒丸任务堵队列；损失一次小增量可接受 */
      try {
        await db.execute('UPDATE boost_queue SET done = 1 WHERE id = ?', [job.id]);
      } catch (e2) { /* ignore */ }
      skipped += 1;
    }
  }

  return { due: rows.length, liked: liked, watched: watched, skipped: skipped };
}

/**
 * 定时入口：先规划今日，再执行到期
 */
async function tickBoost(now) {
  const when = now || new Date();
  const plan = await planToday(when);
  const drain = await drainDue(when);
  if (plan.planned || drain.liked || drain.watched) {
    logger.info('社交增强', { plan: plan, drain: drain });
  }
  return { plan: plan, drain: drain };
}

module.exports = {
  tickBoost,
  planToday,
  drainDue,
  planFlagForDate,
  /* 纯函数：单测用 */
  sampleLikeTotal,
  sampleWatchTotal,
  splitLikeDeltas,
  scheduleMinuteSlots,
  sampleWeightedRange,
  chinaDateStr,
  chinaLocalToDate,
  toMysqlUtc,
  ACTIVE_STATUSES,
};
