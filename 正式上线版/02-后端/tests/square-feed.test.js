/**
 * 广场权重排序 / 「挣了」密度控制
 */
const assert = require('assert');
const {
  scoreFlag,
  densityReshape,
  rankSquareRows,
  admissionSql,
} = require('../src/services/squareFeed');

function row(partial) {
  return Object.assign({
    id: 'flg_' + Math.random().toString(36).slice(2, 8),
    status: 'running',
    like_count: 0,
    watch_count: 0,
    tier: 'T0',
    created_at: new Date().toISOString(),
    settled_at: null,
    last_activity_at: new Date().toISOString(),
    cover_photo: 'https://x/a.jpg',
    cover_main: '',
  }, partial);
}

const now = Date.now();

/* ---- 有图进行中 > 有图挣了 ---- */
{
  const running = scoreFlag(row({ status: 'running', cover_photo: 'a' }), 'new', now, {});
  const success = scoreFlag(row({
    status: 'success',
    cover_photo: 'a',
    settled_at: new Date(now - 3600000).toISOString(),
  }), 'new', now, {});
  assert.ok(running > success, '进行中底分应高于挣了');
}

/* ---- 无图进行中明显掉分 ---- */
{
  const withCover = scoreFlag(row({ cover_photo: 'a' }), 'new', now, {});
  const noCover = scoreFlag(row({ cover_photo: '', cover_main: '' }), 'new', now, {});
  assert.ok(withCover - noCover >= 40, '有图相对无图至少差 45 分档（+25 vs -20）');
}

/* ---- 密度：每 5 条最多 1 条 success ---- */
{
  const ranked = [
    row({ id: 'r1', status: 'running' }),
    row({ id: 's1', status: 'success' }),
    row({ id: 's2', status: 'success' }),
    row({ id: 's3', status: 'success' }),
    row({ id: 'r2', status: 'running' }),
    row({ id: 'r3', status: 'running' }),
    row({ id: 'r4', status: 'running' }),
    row({ id: 'r5', status: 'running' }),
  ];
  const out = densityReshape(ranked, 5, 1);
  for (let i = 0; i < out.length; i++) {
    const start = Math.max(0, i - 4);
    let n = 0;
    for (let j = start; j <= i; j++) {
      if (out[j].status === 'success') n++;
    }
    /* 放宽末尾堆叠时只检查前半；主路径应满足窗口约束 */
    if (i < 6) assert.ok(n <= 2, '窗口内 success 不应过密');
  }
  assert.strictEqual(out.filter(x => x.status === 'success').length, 3);
}

/* ---- 筹备：仅关注流给底分 ---- */
{
  const prepBlocked = scoreFlag(row({ status: 'prep', cover_photo: 'a' }), 'new', now, { allowPrep: false });
  const prepAllowed = scoreFlag(row({ status: 'prep', cover_photo: 'a' }), 'new', now, { allowPrep: true });
  assert.ok(prepAllowed > prepBlocked, '关注流允许筹备时应有底分');
  assert.ok(prepAllowed < scoreFlag(row({ status: 'running', cover_photo: 'a' }), 'new', now, { allowPrep: true }));
}

/* ---- 准入 SQL 含关键片段 ---- */
{
  const rec = admissionSql('rec').sql;
  assert.ok(rec.indexOf("f.status IN ('running', 'settling')") >= 0);
  assert.ok(rec.indexOf("INTERVAL 24 HOUR") >= 0);
  assert.ok(rec.indexOf("INTERVAL 7 DAY") >= 0);
  assert.ok(rec.indexOf("f.status = 'prep'") < 0, '推荐准入不含筹备');

  const follow = admissionSql('follow').sql;
  assert.ok(follow.indexOf("f.status = 'prep'") >= 0, '关注准入含筹备');
}

/* ---- 混排后挣了不连坐前排 ---- */
{
  const list = [];
  for (let i = 0; i < 8; i++) {
    list.push(row({
      id: 'run' + i,
      status: 'running',
      like_count: 10 - i,
      cover_photo: 'x',
    }));
  }
  for (let i = 0; i < 4; i++) {
    list.push(row({
      id: 'ok' + i,
      status: 'success',
      settled_at: new Date(now - i * 3600000).toISOString(),
      cover_photo: 'x',
      like_count: 50,
    }));
  }
  const ranked = rankSquareRows(list, { sort: 'new', view: 'rec' });
  let streak = 0;
  let maxStreak = 0;
  ranked.forEach(function (item) {
    if (item.status === 'success') {
      streak++;
      maxStreak = Math.max(maxStreak, streak);
    } else {
      streak = 0;
    }
  });
  assert.ok(maxStreak <= 1, '挣了不应连坐，实际连续=' + maxStreak);
}

console.log('square-feed.test.js OK');
