/**
 * 亏了 · 正式上线版 · 「待结算」+「能不能立新局」专项测试
 * ===========================================================================
 * 【产品口径 · 2026-12-07】
 *   ① 最后一天打卡通过 AI → 这一局展示为「待结算」（数据库状态仍是 running）；
 *   ② 挡住新局的只有：筹备中，或「进行中且最后一天还没通过且结束日没过」；
 *   ③ 最后一天通过后，即使还在等见证 / 审核，也能立新局 → 一个人最多两个局；
 *   ④ 后端 createFlag 自己校验（事务 + 用户行锁），并发也只能成一个；
 *   ⑤ /api/flags/my 返回 canCreate / createBlock / waitingSettle，前端不再自己判断。
 *
 * 【怎么跑】 node tests/flag-phase.test.js
 * ===========================================================================
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { makeMemDb } = require('./_memdb');

const root = path.resolve(__dirname, '..');
const { todayStr, addDays } = require(path.join(root, 'src', 'utils'));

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

const T = todayStr();
let seq = 0;

async function seedUser(id, credit) {
  await memDb.execute(
    `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
     VALUES (?, ?, ?, '', ?, 3)`,
    [id, 'ox_' + id, '用户' + id, credit || 80]
  );
  await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [id]);
}

/** 直接塞一个局（可指定状态 / 周期 / 结束日） */
async function seedFlag(userId, o) {
  const id = 'flg_ph_' + (++seq);
  const period = o.period || 7;
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, userId, '局' + id, '测试', 70, 68, 70,
      period, o.start || T, o.end || addDays(T, period - 1), o.status, 'T2', '[]',
      100, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );
  return id;
}

async function seedCheckin(flagId, userId, dayIndex, status) {
  await memDb.execute(
    `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, photo_url, status, is_makeup, passed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ['ck_ph_' + (++seq), flagId, userId, dayIndex, T, 69, 'x.jpg', status, status === 'ok' ? new Date() : null]
  );
}

function makeAsyncAware(router) {
  router.stack.forEach(function (layer) {
    if (!layer.route) return;
    layer.route.stack.forEach(function (s) {
      const orig = s.handle;
      s.handle = function (req, res, next) {
        try {
          const r = orig(req, res, next);
          if (r && typeof r.catch === 'function') r.catch(function (e) { next(e); });
        } catch (e) { next(e); }
      };
    });
  });
  return router;
}

async function call(router, method, url, body, userId) {
  const req = {
    method: method, url: url, originalUrl: url, body: body || {},
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId, query: {}, params: {}, get: function () { return undefined; },
  };
  const res = { statusCode: 0, body: null };
  res.json = function (b) { res.body = b; res.statusCode = 200; if (res._onDone) res._onDone(null); return res; };
  let captured = null;
  await new Promise(function (resolve) {
    let settled = false;
    function finish(err) { if (settled) return; settled = true; captured = err || null; resolve(); }
    res._onDone = finish;
    router.handle(req, res, finish);
  });
  if (captured) throw captured;
  return res.body;
}

async function rejects(fn, re, msg) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err, msg + '：应该被拒绝');
  if (re) assert.ok(re.test(err.message), msg + '：报错文案不对 → ' + err.message);
}

function newFlagParams(userId, title) {
  return {
    userId: userId, title: title || '新局', reason: '', startWeight: 70, targetWeight: 68,
    periodDays: 7, depositAmount: 100,
  };
}

async function main() {
  console.log('\n══════ 亏了 · 待结算 / 能不能立新局 专项测试 ══════\n');

  const flagService = require(path.join(root, 'src', 'services', 'flagService'));
  const flagPhase = require(path.join(root, 'src', 'services', 'flagPhase'));

  console.log('【纯函数：待结算 / 挡不挡新局】');

  await test('running + 最后一天已通过 → 待结算，且不挡新局', async function () {
    const f = { id: 'a', status: 'running', end_date: addDays(T, 3) };
    const ok = new Set(['a']);
    assert.strictEqual(flagPhase.isWaitingSettle(f, ok), true);
    assert.strictEqual(flagPhase.blocksNewFlag(f, ok, T), false);
  });
  await test('running + 最后一天没通过 → 进行中，挡新局', async function () {
    const f = { id: 'a', status: 'running', end_date: addDays(T, 3) };
    assert.strictEqual(flagPhase.isWaitingSettle(f, new Set()), false);
    assert.strictEqual(flagPhase.blocksNewFlag(f, new Set(), T), true);
  });
  await test('running + 结束日已过 + 最后一天没通过 → 不挡', async function () {
    const f = { id: 'a', status: 'running', end_date: addDays(T, -1) };
    assert.strictEqual(flagPhase.blocksNewFlag(f, new Set(), T), false);
  });
  await test('结束日就是今天 + 最后一天没通过 → 还挡（今天还能打）', async function () {
    const f = { id: 'a', status: 'running', end_date: T };
    assert.strictEqual(flagPhase.blocksNewFlag(f, new Set(), T), true);
  });
  await test('prep → 挡；settling → 待结算但不挡', async function () {
    assert.strictEqual(flagPhase.blocksNewFlag({ id: 'a', status: 'prep' }, new Set(), T), true);
    assert.strictEqual(flagPhase.isWaitingSettle({ id: 'a', status: 'settling' }, new Set()), true);
    assert.strictEqual(flagPhase.blocksNewFlag({ id: 'a', status: 'settling' }, new Set(), T), false);
  });
  await test('success / failed / cancelled 都不挡', async function () {
    ['success', 'failed', 'cancelled'].forEach(function (s) {
      assert.strictEqual(flagPhase.blocksNewFlag({ id: 'a', status: s }, new Set(), T), false);
    });
  });

  console.log('\n【createFlag 后端校验】');

  await test('已有筹备中的局 → 不能再立', async function () {
    await seedUser('u_prep');
    await seedFlag('u_prep', { status: 'prep' });
    await rejects(function () { return flagService.createFlag(newFlagParams('u_prep')); }, /筹备/, '筹备中再立');
  });

  await test('进行中、最后一天没通过 → 不能再立', async function () {
    await seedUser('u_run');
    const f = await seedFlag('u_run', { status: 'running' });
    await seedCheckin(f, 'u_run', 3, 'ok');       /* 第 3 天通过，不是最后一天 */
    await rejects(function () { return flagService.createFlag(newFlagParams('u_run')); }, /进行中/, '进行中再立');
  });

  await test('最后一天只是「待审核」还没通过 → 仍然不能立', async function () {
    await seedUser('u_pend');
    const f = await seedFlag('u_pend', { status: 'running' });
    await seedCheckin(f, 'u_pend', 7, 'pending');
    await rejects(function () { return flagService.createFlag(newFlagParams('u_pend')); }, /进行中/, '最后一天未通过再立');
  });

  await test('最后一天通过 AI → 待结算，可以立新局；新局是筹备中', async function () {
    await seedUser('u_wait');
    const f = await seedFlag('u_wait', { status: 'running' });
    await seedCheckin(f, 'u_wait', 7, 'ok');
    const nf = await flagService.createFlag(newFlagParams('u_wait', '第二局'));
    assert.ok(nf && nf.id, '应建成功');
    const rows = await memDb.query(`SELECT id, status FROM flag WHERE user_id = 'u_wait'`);
    assert.strictEqual(rows.length, 2, '同一个人此时有两个局');
    /* 旧局状态没被动过（仍是 running，只是展示为待结算） */
    assert.strictEqual(rows.filter(function (r) { return r.id === f; })[0].status, 'running');
    /* 新局在筹备期 → 再立第三个要被挡 */
    await rejects(function () { return flagService.createFlag(newFlagParams('u_wait', '第三局')); }, /筹备/, '新局筹备中再立');
  });

  await test('结束日已过、最后一天没通过 → 不挡（等定时任务判失败）', async function () {
    await seedUser('u_late');
    await seedFlag('u_late', { status: 'running', start: addDays(T, -10), end: addDays(T, -3) });
    const nf = await flagService.createFlag(newFlagParams('u_late'));
    assert.ok(nf && nf.id);
  });

  /* 并发（同时点两次「立」）靠的是事务里 `SELECT ... FOR UPDATE` 锁用户行，
   * 内存库没有行锁，这里测不了 —— 并发用例在本地真实 MySQL 上单独验证
   * （见交付说明里的脚本）。 */

  console.log('\n【/api/flags/my 返回】');

  const flagsRouter = makeAsyncAware(require(path.join(root, 'src', 'routes', 'flags')));

  await test('待结算 + 筹备中新局：waitingSettle 只标旧局，canCreate=false', async function () {
    const r = await call(flagsRouter, 'GET', '/my', null, 'u_wait');
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.data.canCreate, false);
    assert.ok(r.data.createBlock && /筹备/.test(r.data.createBlock.reason));
    const waiting = r.data.list.filter(function (f) { return f.waitingSettle; });
    assert.strictEqual(waiting.length, 1, '只有旧局是待结算');
    assert.strictEqual(waiting[0].statusText, '待结算');
    assert.strictEqual(waiting[0].status, 'running', '数据库状态仍是 running');
  });

  await test('只有一个待结算的局：canCreate=true', async function () {
    await seedUser('u_only');
    const f = await seedFlag('u_only', { status: 'running' });
    await seedCheckin(f, 'u_only', 7, 'ok');
    const r = await call(flagsRouter, 'GET', '/my', null, 'u_only');
    assert.strictEqual(r.data.canCreate, true);
    assert.strictEqual(r.data.createBlock, null);
    assert.strictEqual(r.data.list[0].waitingSettle, true);
  });

  await test('进行中：canCreate=false，不是待结算', async function () {
    const r = await call(flagsRouter, 'GET', '/my', null, 'u_run');
    assert.strictEqual(r.data.canCreate, false);
    assert.strictEqual(r.data.list[0].waitingSettle, false);
  });

  console.log('\n══════ 结果 ══════');
  console.log('\n> 通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) {
    failures.forEach(function (f) { console.log('  ✗ ' + f.name + ' → ' + f.message); });
    process.exit(1);
  }
  console.log('  ✅ 待结算 / 新局校验全部符合预期\n');
  process.exit(0);
}

main().catch(function (e) {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
