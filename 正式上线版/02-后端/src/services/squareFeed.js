/**
 * 亏了 · 广场推荐流 · 权重排序 + 「挣了」密度控制
 * ---------------------------------------------------------------------------
 * 【产品口径 2026-12-08】
 *   · 推荐流：无筹备；进行中为主粮；亏了/取消 ≤24h；挣了 ≤7 天且必须有图
 *   · 排序：同一套权重分混排（不是「进行中整块 → 挣了整块」）
 *   · 「挣了」间隔插入：推荐每 5 条最多 1 条 success；关注每 3 条最多 1 条
 *   · 不展示 ≠ 删数据（详情 / 主页 / 通知照旧）
 *
 * 【为什么在 Node 里算分】
 *   封面有无、新鲜度衰减、日抖动、密度重排，用纯 SQL ORDER BY 很难一次做干净。
 *   先按准入条件多取候选，再打分 → 密度重排 → 内存分页。
 */

/** 简单字符串哈希 → 非负整数（日抖动用，同日同 id 稳定） */
function hashStr(s) {
  let h = 0;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function hoursSince(ts, now) {
  if (!ts) return 9999;
  const t = new Date(ts).getTime();
  if (isNaN(t)) return 9999;
  return Math.max(0, (now - t) / 3600000);
}

function hasCoverRow(f) {
  return !!(f.cover_photo || f.cover_main);
}

/**
 * 单条权重分
 * @param {object} f SQL 行（含 status / like_count / watch_count / settled_at / last_activity_at / cover_*）
 * @param {string} sort new|hot|tier
 * @param {number} now Date.now()
 * @param {{ allowPrep?: boolean }} opts
 */
function scoreFlag(f, sort, now, opts) {
  const allowPrep = !!(opts && opts.allowPrep);
  const status = f.status;

  let S_status = 0;
  if (status === 'running' || status === 'settling') S_status = 100;
  else if (status === 'prep' && allowPrep) S_status = 70;
  else if (status === 'failed' || status === 'cancelled') S_status = 55;
  else if (status === 'success') S_status = 40;
  else S_status = 0;

  const S_cover = hasCoverRow(f) ? 25 : -20;

  /* 新鲜度：进行中看最近动态；终态看结算时间 */
  let h;
  if (status === 'running' || status === 'settling' || status === 'prep') {
    h = hoursSince(f.last_activity_at || f.created_at, now);
    /* max(0, 20 - h/12) → 约 10 天内仍有分 */
  } else if (status === 'failed' || status === 'cancelled') {
    h = hoursSince(f.settled_at || f.created_at, now);
  } else {
    h = hoursSince(f.settled_at || f.created_at, now);
  }

  let S_fresh = 0;
  if (status === 'running' || status === 'settling' || status === 'prep') {
    S_fresh = Math.max(0, 20 - h / 12);
  } else if (status === 'failed' || status === 'cancelled') {
    S_fresh = Math.max(0, 15 - h);
  } else if (status === 'success') {
    S_fresh = Math.max(0, 18 - h / 8);
  }

  const likes = Number(f.like_count) || 0;
  const watch = Number(f.watch_count) || 0;
  const k = sort === 'hot' ? 1.6 : 1;
  const S_social = Math.min(15, Math.log2(1 + likes * 2 + watch) * k);

  let S_tier = 0;
  if (sort === 'tier') {
    S_tier = ({ T3: 4, T2: 3, T1: 1, T0: 0 })[f.tier] || 0;
  }

  const dayBucket = Math.floor(now / 86400000);
  const S_jitter = (hashStr(String(f.id) + ':' + dayBucket) % 7) - 3;

  return S_status + S_cover + S_fresh + S_social + S_tier + S_jitter;
}

/** 整表是否满足：任意连续 win 条里 success ≤ maxS */
function densityOk(arr, win, maxS) {
  if (!arr.length) return true;
  for (let end = 0; end < arr.length; end++) {
    const start = Math.max(0, end - win + 1);
    let n = 0;
    for (let i = start; i <= end; i++) {
      if (arr[i].status === 'success') n++;
    }
    if (n > maxS) return false;
  }
  return true;
}

/**
 * 「挣了」密度重排：滑动窗口内 success 不得超过 maxSuccess
 * @param {object[]} ranked 已按 score 降序
 * @param {number} windowSize 窗口长度（推荐 5 / 关注 3）
 * @param {number} maxSuccess 窗口内最多几条 success
 */
function densityReshape(ranked, windowSize, maxSuccess) {
  const win = Math.max(2, windowSize || 5);
  const maxS = Math.max(1, maxSuccess || 1);
  const out = [];
  const deferred = [];

  function canAppendSuccess(arr) {
    const start = Math.max(0, arr.length - (win - 1));
    let n = 0;
    for (let i = start; i < arr.length; i++) {
      if (arr[i].status === 'success') n++;
    }
    return n < maxS;
  }

  function flushDeferred() {
    while (deferred.length && canAppendSuccess(out)) {
      out.push(deferred.shift());
    }
  }

  for (let i = 0; i < ranked.length; i++) {
    const item = ranked[i];
    if (item.status !== 'success') {
      out.push(item);
      flushDeferred();
      continue;
    }
    if (canAppendSuccess(out)) out.push(item);
    else deferred.push(item);
  }

  /* 剩余挣了：插入到第一个不破坏密度的位置（间隔插入，避免末尾扎堆） */
  while (deferred.length) {
    const item = deferred.shift();
    let placed = false;
    for (let i = 0; i <= out.length; i++) {
      const trial = out.slice(0, i).concat([item], out.slice(i));
      if (densityOk(trial, win, maxS)) {
        out.splice(i, 0, item);
        placed = true;
        break;
      }
    }
    /* 主粮极少、插不进合法空隙时：放宽窗口再试一次 */
    if (!placed) {
      const loose = Math.max(2, win - 2);
      for (let i = 0; i <= out.length; i++) {
        const trial = out.slice(0, i).concat([item], out.slice(i));
        if (densityOk(trial, loose, maxS)) {
          out.splice(i, 0, item);
          placed = true;
          break;
        }
      }
    }
    if (!placed) out.push(item);
  }

  return out;
}

/**
 * 打分 + 密度重排
 * @param {object[]} rows
 * @param {{ sort?: string, view?: string }} opts
 */
function rankSquareRows(rows, opts) {
  const sort = (opts && opts.sort) || 'new';
  const view = (opts && opts.view) || 'rec';
  const allowPrep = view === 'follow';
  const now = Date.now();

  const scored = (rows || []).map(function (f) {
    return Object.assign({}, f, {
      _score: scoreFlag(f, sort, now, { allowPrep: allowPrep }),
    });
  });

  scored.sort(function (a, b) {
    if (b._score !== a._score) return b._score - a._score;
    return String(b.id).localeCompare(String(a.id));
  });

  const windowSize = view === 'follow' ? 3 : 5;
  return densityReshape(scored, windowSize, 1);
}

/**
 * 推荐 / 关注流的 SQL 准入片段（AND 进 WHERE）
 * @param {'rec'|'follow'} view
 * @returns {{ sql: string, params: any[] }}
 */
function admissionSql(view) {
  const allowPrep = view === 'follow';
  const prepPart = allowPrep ? `f.status = 'prep' OR ` : '';

  /* success：7 天内 + 有封面（生活照或打卡主图） */
  const successPart = `(
    f.status = 'success'
    AND f.settled_at IS NOT NULL
    AND f.settled_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
    AND (
      EXISTS (
        SELECT 1 FROM checkin_photo cp
          JOIN checkin c ON c.id = cp.checkin_id
         WHERE c.flag_id = f.id
         LIMIT 1
      )
      OR EXISTS (
        SELECT 1 FROM checkin c
         WHERE c.flag_id = f.id AND IFNULL(c.photo_url, '') <> ''
         LIMIT 1
      )
    )
  )`;

  const sql = `(
    ${prepPart}
    f.status IN ('running', 'settling')
    OR (
      f.status IN ('failed', 'cancelled')
      AND f.settled_at IS NOT NULL
      AND f.settled_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
    )
    OR ${successPart}
  )`;

  return { sql: sql, params: [] };
}

module.exports = {
  scoreFlag,
  densityReshape,
  rankSquareRows,
  admissionSql,
  hasCoverRow,
  hashStr,
};
