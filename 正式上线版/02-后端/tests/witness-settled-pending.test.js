/**
 * 亏了 · 正式上线版 · 已结束的局不该再冒「判定等你点」
 * ===========================================================================
 * 【这个测试在防什么】
 *   用户反馈：首页弹出「1 个判定等你点」，但那一局早就结算完了。
 *
 * 【根因回顾】
 *   buildWitnessGroup() 算「待判那一步」时只看两件事：
 *     ① 这一关走到了没有（state !== 'future'）
 *     ② 我判过这一关没有（!n.mine）
 *   —— 漏了「这个局还在进行中没有」。
 *
 *   而打卡记录是【永久】的：局结算之后，那一天的 checkin.status
 *   还是 'ok'（那天确实打卡成功了，照片也确实在 COS 上）。
 *   所以「打卡成功 + 我没判过」在【已结束的局】里同样成立 →
 *   pending 非 null → 首页待办 +1。
 *
 *   更糟的是 POST /api/witness/verdict 也不查局状态，
 *   等于开了「事后盖章」的口子。
 *
 * 【这个文件测什么】
 *   ① GET  /api/witness/tasks  → 已结束的局 pending 必须是 null
 *   ② GET  /api/witness/tasks  → 进行中的局 pending 仍然要算（不能改过头）
 *   ③ POST /api/witness/verdict → 已结束的局必须【拒绝】提交判定
 *   ④ POST /api/witness/verdict → 进行中的局仍然能提交（不能改过头）
 *
 * 【怎么跑】
 *   node tests/witness-settled-pending.test.js
 * ===========================================================================
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { makeMemDb } = require('./_memdb');

const root = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(function () { passed++; console.log('  ✓ ' + name); })
    .catch(function (e) {
      failed++;
      failures.push({ name: name, message: e.message });
      console.log('  ✗ ' + name + '\n      ' + e.message);
    });
}

const memDb = makeMemDb();

const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* ---------------------------------------------------------------------------
 * 一、造数据
 * ------------------------------------------------------------------------ */

const OWNER = 'usr_settled_owner';
const WITNESS = 'usr_settled_witness';

/* 7 天周期 → 节点日 = [1, 7] */
const RUNNING_FLAG = 'flg_settled_running';
const ENDED_FLAG = 'flg_settled_ended';

/* 打卡日期：用一个【已经过去】的日期，
   这样「节点日 + 48h」这个窗口早就关了 —— 模拟真实的已结束场景。 */
const START_DATE = '2026-01-01';

async function seed() {
  for (const u of [OWNER, WITNESS]) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }

  /* 进行中的局 */
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [RUNNING_FLAG, OWNER, '进行中的局', '测试用', 70, 68, 70,
      7, START_DATE, '2026-01-08', 'running', 'T0', '[]',
      500, 0, 0.35, 'paid', 1, 1, 0, 0, 0, 0]
  );

  /* 已结束的局（success）—— 这次的 bug 就是出在它身上 */
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [ENDED_FLAG, OWNER, '已结束的局', '测试用', 70, 68, 70,
      7, START_DATE, '2026-01-08', 'success', 'T0', '[]',
      500, 0, 0.35, 'paid', 1, 1, 0, 0, 0, 0]
  );

  /* 两个局的第 1 天打卡都是【成功】状态 ——
     这正是 bug 的关键：局结束了，打卡记录仍然是 'ok'。 */
  for (const fid of [RUNNING_FLAG, ENDED_FLAG]) {
    await memDb.execute(
      `INSERT INTO checkin
         (id, flag_id, user_id, day_index, check_date, weight, photo_url,
          status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', 1)`,
      ['cki_' + fid, fid, OWNER, 1, START_DATE, 70, 'https://cos.example/' + fid + '.jpg']
    );
  }

  /* 见证席：我，在两个局里都是 accepted，但【都没判过】 */
  for (const fid of [RUNNING_FLAG, ENDED_FLAG]) {
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
       VALUES (?, ?, ?, 'accepted', ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
      ['fw_' + fid, fid, WITNESS, OWNER]
    );
  }
}

/* ---------------------------------------------------------------------------
 * 二、mock 鉴权
 * ------------------------------------------------------------------------ */

const authPath = require.resolve(path.join(root, 'src', 'middleware', 'auth'));
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth: function (req, res, next) {
      req.userId = req.headers['x-test-user-id'];
      req.user = { user_id: req.userId };
      next();
    },
    optionalAuth: function (req, res, next) { next(); },
    issueToken: async function () { return { token: 't', expiresAt: new Date() }; },
    resolveUser: async function () { return {}; },
    code2Openid: async function () { return { openid: 'ox' }; },
  },
};

function makeReq(method, url, body, userId) {
  return {
    method: method, url: url, originalUrl: url, body: body || {},
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId, query: {}, params: {}, get: function () { return undefined; },
  };
}

function makeRes() {
  const r = {
    statusCode: 0, body: null,
    json: function (b) {
      r.body = b; r.statusCode = 200;
      if (r._onDone) r._onDone(null);
      return r;
    },
  };
  return r;
}

function makeAsyncAware(router) {
  router.stack.forEach(function (layer) {
    if (!layer.route) return;
    layer.route.stack.forEach(function (s) {
      const orig = s.handle;
      s.handle = function (req, res, next) {
        try {
          const r = orig(req, res, next);
          if (r && typeof r.catch === 'function') {
            r.catch(function (e) { next(e); });
          }
        } catch (e) { next(e); }
      };
    });
  });
  return router;
}

async function call(router, method, url, body, userId) {
  const rel = url.replace(/^\/api\/witness/, '') || '/';
  const req = makeReq(method, rel, body, userId);
  const res = makeRes();
  let captured = null;
  await new Promise(function (resolve) {
    let settled = false;
    function finish(err) {
      if (settled) return;
      settled = true; captured = err || null; resolve();
    }
    res._onDone = finish;
    router.handle(req, res, finish);
  });
  if (captured) throw captured;
  return res.body;
}

/* ---------------------------------------------------------------------------
 * 三、跑
 * ------------------------------------------------------------------------ */

(async function () {
  await seed();

  const router = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));

  console.log('\n【已结束的局不该再冒待办】');

  /* ---- ① 已结束的局 pending 必须是 null ---- */
  await test('已结束的局：pending 是 null（首页不再弹「N 个判定等你点」）', async function () {
    const res = await call(router, 'GET', '/api/witness/tasks', null, WITNESS);
    assert.ok(res && res.code === 0, 'GET /api/witness/tasks 返回异常：' + JSON.stringify(res));

    const list = (res.data && res.data.list) || [];
    const ended = list.filter(function (g) { return g.flagId === ENDED_FLAG; })[0];

    assert.ok(ended, '返回的 list 里找不到已结束的局 —— 这一局应该【照样返回】（'
      + '「我见证过」半屏要显示它），只是不该算待判');
    assert.strictEqual(ended.pending, null,
      '已结束的局 pending 不是 null —— 首页会弹出假的「判定等你点」');
  });

  /* ---- ② 进行中的局 pending 仍然要算（别改过头） ---- */
  await test('进行中的局：pending 仍然是有的（不能改过头）', async function () {
    const res = await call(router, 'GET', '/api/witness/tasks', null, WITNESS);
    const list = (res.data && res.data.list) || [];
    const running = list.filter(function (g) { return g.flagId === RUNNING_FLAG; })[0];

    assert.ok(running, '返回的 list 里找不到进行中的局');
    assert.ok(running.pending,
      '进行中的局 pending 是 null —— 「待你判定」不该被误伤');
    assert.ok(running.pending && running.pending.state !== 'future',
      '进行中的局 pending.state 是 future —— 这一关明明打卡通过了');
  });

  /* ---- ③ 已结束的局不能提交判定 ---- */
  await test('已结束的局：提交判定被拒绝（「事后盖章」的口子堵上了）', async function () {
    let err = null;
    try {
      await call(router, 'POST', '/api/witness/verdict', {
        flagId: ENDED_FLAG, nodeIndex: 1, decision: 'pass', reason: '事后补的',
      }, WITNESS);
    } catch (e) { err = e; }

    assert.ok(err, '已结束的局提交判定居然成功了 —— 后端没拦');
    assert.ok(/已经结束/.test(err.message),
      '拒绝的理由不对（应该是「这一局已经结束了」）：' + err.message);
  });

  /* ---- ④ 进行中的局仍然能提交（别改过头） ---- */
  await test('进行中的局：提交判定仍然成功（不能改过头）', async function () {
    const res = await call(router, 'POST', '/api/witness/verdict', {
      flagId: RUNNING_FLAG, nodeIndex: 1, decision: 'pass', reason: '照片没问题',
    }, WITNESS);

    assert.ok(res && res.code === 0,
      '进行中的局提交判定失败了：' + JSON.stringify(res));
  });

  /* ---- ⑤ 判定真的落库了 ---- */
  await test('进行中的局：判定记录真的写进 verdict 表', async function () {
    const row = await memDb.queryOne(
      'SELECT decision FROM verdict WHERE flag_id = ? AND witness_id = ?',
      [RUNNING_FLAG, WITNESS]
    );
    assert.ok(row, 'verdict 表里没有记录');
    assert.strictEqual(row.decision, 'pass', '判定结论不对');
  });

  /* ---- ⑥ 已结束的局里【一条判定都不该有】 ---- */
  await test('已结束的局：verdict 表里一条判定都没有', async function () {
    const row = await memDb.queryOne(
      'SELECT id FROM verdict WHERE flag_id = ?',
      [ENDED_FLAG]
    );
    /* ⚠️ 空结果时内存库返回 null（真库也返回 null，不是 undefined）*/
    assert.ok(!row, '已结束的局居然有判定记录');
  });

  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log('  · ' + f.name + '\n      ' + f.message);
    });
    process.exit(1);
  }
  process.exit(0);
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
