/**
 * 亏了 · 正式上线版 · 招募「只有筹备期」专项测试
 * ===========================================================================
 * 【产品口径 · 2026-12-07】
 *   ① 只有筹备期可以招募 / 报名 / 接受报名；
 *   ② 取消固定 24 小时招募窗口 —— 跟 deadline_at 没关系了；
 *   ③ 筹备期结束（定时任务 / 手动）或取消 → 招募关闭，未处理的报名作废并通知报名人。
 *
 * 【怎么跑】 node tests/recruit-prep-only.test.js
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

const OWNER = 'usr_owner';
const A = 'usr_a';
const B = 'usr_b';
const F1 = 'flg_p1';   /* 会被「筹备期结束」的局 */
const F2 = 'flg_p2';   /* 会被取消的局 */
const F3 = 'flg_run';  /* 已经在进行中的局 */

async function seedFlag(id, owner, status) {
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, owner, '局' + id, '测试', 70, 68, 70,
      30, todayStr(), addDays(todayStr(), 29), status, 'T2', '[]',
      500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );
}

async function seed() {
  for (const u of [OWNER, A, B]) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }
  await seedFlag(F1, OWNER, 'prep');
  await seedFlag(F3, B, 'running');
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
  const rel = url.replace(/^\/api\/witness/, '') || '/';
  const req = {
    method: method, url: rel, originalUrl: rel, body: body || {},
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

async function main() {
  console.log('\n══════ 亏了 · 招募只有筹备期 专项测试 ══════\n');
  await seed();
  const witness = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));
  const flagService = require(path.join(root, 'src', 'services', 'flagService'));

  let recruitId = '';

  console.log('【发布 / 报名】');

  await test('已经开始（进行中）的局不能发布招募', async function () {
    await rejects(function () {
      return call(witness, 'POST', '/api/witness/recruit', { flagId: F3 }, B);
    }, /筹备期/, '进行中的局发布招募');
  });

  await test('筹备期的局可以发布招募；不传时长也行', async function () {
    const r = await call(witness, 'POST', '/api/witness/recruit', { flagId: F1 }, OWNER);
    assert.strictEqual(r.code, 0);
    recruitId = r.data.id;
  });

  await test('不看 24 小时：招募行的 deadline_at 即使早已过去，只要还在筹备期照样能报名', async function () {
    await memDb.execute(`UPDATE recruit SET deadline_at = ? WHERE id = ?`, [new Date('2020-01-01T00:00:00Z'), recruitId]);
    const r = await call(witness, 'POST', '/api/witness/recruit/apply', { recruitId: recruitId }, A);
    assert.strictEqual(r.code, 0, '筹备期内报名应当成功');
  });

  await test('再来一个报名人（用于后面验证「没处理的报名会作废」）', async function () {
    const r = await call(witness, 'POST', '/api/witness/recruit/apply', { recruitId: recruitId }, B);
    assert.strictEqual(r.code, 0);
  });

  await test('招募详情不再返回 deadlineAt', async function () {
    const r = await call(witness, 'GET', '/api/witness/recruit/' + F1, {}, OWNER);
    assert.strictEqual(r.data.open, true);
    assert.strictEqual(r.data.deadlineAt, undefined, '不该再有固定截止时间');
  });

  await test('发起人接受 A 的报名（筹备期内可以）', async function () {
    const r = await call(witness, 'POST', '/api/witness/recruit/accept', { recruitId: recruitId, userId: A }, OWNER);
    assert.strictEqual(r.code, 0);
  });

  console.log('\n【筹备期结束 → 招募关闭】');

  await test('筹备期到点，定时任务推进后：招募关闭', async function () {
    await memDb.execute(`UPDATE flag SET prep_end_at = ? WHERE id = ?`, [new Date(Date.now() - 1000), F1]);
    await flagService.syncLifecycles();
    const f = await memDb.queryOne('SELECT status FROM flag WHERE id = ?', [F1]);
    assert.strictEqual(f.status, 'running', '应该已进入进行中');
    const rc = await memDb.queryOne('SELECT status FROM recruit WHERE id = ?', [recruitId]);
    assert.strictEqual(rc.status, 'closed', '招募应该关闭');
  });

  await test('没处理的报名人（B）收到「招募已结束」；已接受的 A 不收', async function () {
    const nb = await memDb.query(`SELECT * FROM notification WHERE user_id = ? AND type = 'recruit_closed'`, [B]);
    assert.strictEqual(nb.length, 1, 'B 应该收到 1 条');
    assert.ok(/招募已结束/.test(nb[0].title));
    const na = await memDb.query(`SELECT * FROM notification WHERE user_id = ? AND type = 'recruit_closed'`, [A]);
    assert.strictEqual(na.length, 0, '已被接受的人不用通知');
  });

  await test('关闭后：再报名 / 再接受都被拒绝（只有筹备期）', async function () {
    await rejects(function () {
      return call(witness, 'POST', '/api/witness/recruit/apply', { recruitId: recruitId }, B);
    }, /结束/, '关闭后报名');
    await rejects(function () {
      return call(witness, 'POST', '/api/witness/recruit/accept', { recruitId: recruitId, userId: B }, OWNER);
    }, /结束|冻结/, '关闭后接受');
  });

  await test('关闭后：招募详情显示 open=false', async function () {
    const r = await call(witness, 'GET', '/api/witness/recruit/' + F1, {}, OWNER);
    assert.strictEqual(r.data.open, false);
  });

  console.log('\n【取消 → 招募关闭】');

  await test('筹备期取消：招募关闭，报名人收到通知', async function () {
    await seedFlag(F2, OWNER, 'prep');
    const r = await call(witness, 'POST', '/api/witness/recruit', { flagId: F2 }, OWNER);
    const rid = r.data.id;
    await call(witness, 'POST', '/api/witness/recruit/apply', { recruitId: rid }, A);
    await flagService.cancelFlag(OWNER, F2);
    const rc = await memDb.queryOne('SELECT status FROM recruit WHERE id = ?', [rid]);
    assert.strictEqual(rc.status, 'closed');
    const n = await memDb.query(
      `SELECT * FROM notification WHERE user_id = ? AND type = 'recruit_closed' AND flag_id = ?`, [A, F2]);
    assert.strictEqual(n.length, 1);
  });

  console.log('\n【兜底】');

  await test('兜底：局已不在筹备期、招募却还开着（历史数据）→ 下一轮定时任务关掉', async function () {
    await memDb.execute(
      `INSERT INTO recruit (id, flag_id, publisher_id, slots, deadline_at, status)
       VALUES ('rc_stale', ?, ?, 10, ?, 'open')`,
      [F3, B, new Date(Date.now() + 86400000)]
    );
    await flagService.syncLifecycles();
    const rc = await memDb.queryOne(`SELECT status FROM recruit WHERE id = 'rc_stale'`);
    assert.strictEqual(rc.status, 'closed');
  });

  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) {
    failures.forEach(function (f) { console.log('  ✗ ' + f.name + ' → ' + f.message); });
    process.exit(1);
  }
  console.log('✅ 招募只在筹备期，规则已锁住');
}

main().catch(function (e) { console.error(e); process.exit(1); });
