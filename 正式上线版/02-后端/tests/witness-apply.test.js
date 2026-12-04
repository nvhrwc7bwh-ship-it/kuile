/**
 * 亏了 · 正式上线版 · 见证席「申请成为见证席」按钮专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-03 用户反馈：「当用户已经成为见证席以后，
 *   『申请成为见证席』这个按钮就没了」。
 *
 *   【原来错在哪】
 *   见证席面板的空态卡是这么写的：
 *     <view wx:if="{{groups.length === 0 && !loading}}">
 *       ...
 *       <button>申请成为见证席</button>
 *     </view>
 *   —— 按钮跟着「有没有待判的节点」走。
 *   所以用户【已经申请成功】、但这个阶段暂时没有待判节点时，
 *   按钮又冒出来了（用户反复看到「申请」按钮）。
 *
 *   【正确口径】
 *   按钮该不该显示，只看【有没有见证席资格】：
 *     ① 进过候选池（witness_pool 有记录，status 是 open / invited）→ 隐藏
 *     ② 已经是见证席（flag_witness 有 accepted 记录）→ 隐藏
 *        （用户被朋友直接邀请进局当见证席，从没申请过 —— 但他也是见证席了）
 *     ③ status='closed' → 【显示】
 *        'closed' 只有 devtool/service.js 会写（测试账号把候选池开关关掉），
 *        语义是「已退出池子」—— 用户该能重新申请。
 *        而且 /pool/apply 本来就支持重新申请（把 closed 设回 open）。
 *        如果把 closed 算成已申请，那些号就永远申请不了了：
 *        按钮消失 + 池子里也没有他们 + 别人搜不到 → 死锁。
 *     ④ 什么都没申请过 → 显示（用户攒够 10 次互动就能申请）
 *
 * 【本次改动不碰的东西】
 *   ❌ 押金逻辑   ❌ 状态机   ❌ 登录鉴权
 *   ❌ 接口契约（已有接口只加字段，不删不改）
 *   ❌ 数据库表结构（一张没动）
 *
 * 【怎么跑】
 *   node tests/witness-apply.test.js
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

/* ---------------------------------------------------------------------------
 * 一、准备：内存库 + mock 鉴权
 * ------------------------------------------------------------------------ */

const memDb = makeMemDb();

const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* mock 鉴权 —— 真的 requireAuth 会去 session 表查人，
 *   内存库的 JOIN 会把它解析成【某个别的用户】，测试全乱。 */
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

/* ---------------------------------------------------------------------------
 * 二、造数据
 * ------------------------------------------------------------------------ */

/* 四种身份，用来覆盖规则的四种分支 */
const U_NEVER = 'usr_never';      /* 从没申请过 —— 按钮要显示 */
const U_OPEN = 'usr_open';        /* 在池子里 status='open' —— 按钮隐藏 */
const U_INVITED = 'usr_invited';  /* 在池子里 status='invited' —— 按钮隐藏 */
const U_CLOSED = 'usr_closed';    /* 在池子里 status='closed' —— 按钮要显示 */
const U_WITNESS = 'usr_witness';  /* 不在池子，但已经是见证席 —— 按钮隐藏 */

const FLAG_ID = 'flg_apply_01';

async function seed() {
  const users = [U_NEVER, U_OPEN, U_INVITED, U_CLOSED, U_WITNESS];
  for (const u of users) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
  await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
    /* ⚠️ 除了 U_NEVER（专门测「互动不够被拒」），其他号互动都给足 10 次 ——
     *   不然 /pool/apply 会被门槛拦住，测不到流程本身。 */
    if (u !== U_NEVER) {
      await memDb.execute(
        'UPDATE user_stat SET interaction_count = 10 WHERE user_id = ?', [u]
      );
    }
  }

  /* 一局 running 的 Flag —— 见证席面板要能拿到节点信息 */
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [FLAG_ID, U_NEVER, '测试局', '测试用', 70, 68, 70,
      30, '2026-01-01', '2026-01-30', 'running', 'T2', '[]',
      500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );

  /* 候选池里的四种状态 */
  await memDb.execute(
    `INSERT INTO witness_pool (id, user_id, status, interaction_count)
     VALUES (?, ?, 'open', 10)`,
    ['wp_open', U_OPEN]
  );
  await memDb.execute(
    `INSERT INTO witness_pool (id, user_id, status, interaction_count)
     VALUES (?, ?, 'invited', 10)`,
    ['wp_invited', U_INVITED]
  );
  await memDb.execute(
    `INSERT INTO witness_pool (id, user_id, status, interaction_count)
     VALUES (?, ?, 'closed', 10)`,
    ['wp_closed', U_CLOSED]
  );

  /* U_WITNESS：不在池子，但已经是某个局的见证席 */
  await memDb.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
     VALUES (?, ?, ?, 'accepted', ?)`,
    ['fw_witness', FLAG_ID, U_WITNESS, U_NEVER]
  );
}

/* ---------------------------------------------------------------------------
 * 三、跑路由
 * ------------------------------------------------------------------------ */

function makeReq(method, url, body, userId) {
  return {
    method: method,
    url: url,
    originalUrl: url,
    body: body || {},
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId,
    query: {},
    params: {},
    get: function () { return undefined; },
  };
}

function makeRes() {
  const r = {
    statusCode: 0,
    body: null,
    json: function (b) {
      r.body = b;
      r.statusCode = 200;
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
        } catch (e) {
          next(e);
        }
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
      settled = true;
      captured = err || null;
      resolve();
    }
    res._onDone = finish;
    router.handle(req, res, finish);
  });

  if (captured) throw captured;
  return res.body;
}

/* ---------------------------------------------------------------------------
 * 四、测试
 * ------------------------------------------------------------------------ */

async function main() {
  console.log('\n══════ 亏了 · 见证席「申请」按钮专项测试 ══════\n');

  await seed();

  const witness = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));

  /* ============================================================
   * 一、/api/witness/tasks 的 applied 字段
   * ============================================================ */
  console.log('【一、/api/witness/tasks 的 applied 字段】');

  await test('从没申请过 → applied=false（按钮要显示）', async function () {
    const r = await call(witness, 'GET', '/api/witness/tasks', null, U_NEVER);
    assert.ok(r && r.code === 0, '接口应该成功：' + JSON.stringify(r));
    assert.strictEqual(r.data.applied, false);
  });

  await test('在池子里 status=open → applied=true（按钮隐藏）', async function () {
    const r = await call(witness, 'GET', '/api/witness/tasks', null, U_OPEN);
    assert.strictEqual(r.data.applied, true);
  });

  await test('在池子里 status=invited → applied=true（按钮隐藏）', async function () {
    const r = await call(witness, 'GET', '/api/witness/tasks', null, U_INVITED);
    assert.strictEqual(r.data.applied, true);
  });

  await test('在池子里 status=closed → applied=false（按钮要显示，能重新申请）', async function () {
    const r = await call(witness, 'GET', '/api/witness/tasks', null, U_CLOSED);
    assert.strictEqual(r.data.applied, false,
      'closed 是「已退出池子」，用户该能重新申请 —— '
      + '算成已申请会死锁（按钮没了 + 池子里也没有 + 别人搜不到）');
  });

  await test('不在池子但已经是见证席 → applied=true（按钮隐藏）', async function () {
    const r = await call(witness, 'GET', '/api/witness/tasks', null, U_WITNESS);
    assert.strictEqual(r.data.applied, true,
      '被朋友直接邀请进局当见证席的用户，不需要再申请');
  });

  /* ============================================================
   * 二、/api/witness/panel/:flagId 的 applied 字段（口径要一致）
   * ============================================================ */
  console.log('\n【二、/api/witness/panel/:flagId 的 applied 字段】');

  await test('从没申请过 → applied=false', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_NEVER);
    assert.ok(r && r.code === 0, '接口应该成功：' + JSON.stringify(r));
    assert.strictEqual(r.data.applied, false);
  });

  await test('在池子里 status=open → applied=true', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_OPEN);
    assert.strictEqual(r.data.applied, true);
  });

  await test('status=closed → applied=false', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_CLOSED);
    assert.strictEqual(r.data.applied, false);
  });

  await test('已经是见证席 → applied=true', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_WITNESS);
    assert.strictEqual(r.data.applied, true);
  });

  await test('局内身份字段 isWitness 保持原样（是这个局的见证席）', async function () {
    /* ⚠️ isWitness 是【局内】身份，applied 是【全局】资格 ——
     *   两个字段不能混。isWitness 语义没变。 */
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_WITNESS);
    assert.strictEqual(r.data.isWitness, true, 'U_WITNESS 是这个局的见证席');
    const r2 = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_OPEN);
    assert.strictEqual(r2.data.isWitness, false, 'U_OPEN 不是这个局的见证席');
  });

  /* ============================================================
   * 三、申请流程：成功 → 进池 → applied 变 true
   * ============================================================ */
  console.log('\n【三、申请流程】');

  await test('互动不够 10 次 → 申请被拒，不进池', async function () {
    /* U_NEVER 的 interaction_count 默认是 0 */
    const before = await memDb.query(
      'SELECT id FROM witness_pool WHERE user_id = ?', [U_NEVER]
    );
    assert.strictEqual(before.length, 0, '一开始不该在池子里');

    let threw = null;
    try {
      await call(witness, 'POST', '/api/witness/pool/apply', {}, U_NEVER);
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, '互动不够应该报错');
    const after = await memDb.query(
      'SELECT id FROM witness_pool WHERE user_id = ?', [U_NEVER]
    );
    assert.strictEqual(after.length, 0, '被拒了就不该进池');
  });

  await test('互动够 10 次 → 申请成功进池，applied 变 true', async function () {
    await memDb.execute(
      'UPDATE user_stat SET interaction_count = 10 WHERE user_id = ?', [U_NEVER]
    );

    const r = await call(witness, 'POST', '/api/witness/pool/apply', {}, U_NEVER);
    assert.ok(r && r.code === 0, '申请应该成功：' + JSON.stringify(r));

    const rows = await memDb.query(
      'SELECT * FROM witness_pool WHERE user_id = ?', [U_NEVER]
    );
    assert.strictEqual(rows.length, 1, '应该在池子里了 —— 实际：' + JSON.stringify(rows));
    assert.strictEqual(rows[0].status, 'open',
      '申请成功就是进池，status 应该是 open —— 实际：' + JSON.stringify(rows[0]));

    /* 再拉一次面板 —— applied 应该是 true 了 */
    const t = await call(witness, 'GET', '/api/witness/tasks', null, U_NEVER);
    assert.strictEqual(t.data.applied, true,
      '申请成功后按钮就该消失（applied=true）');
  });

  await test('已进池的用户再申请一次 → 不报错，还是一条记录', async function () {
    const r = await call(witness, 'POST', '/api/witness/pool/apply', {}, U_NEVER);
    assert.ok(r && r.code === 0, '重复申请不该报错：' + JSON.stringify(r));
    const rows = await memDb.query(
      'SELECT id FROM witness_pool WHERE user_id = ?', [U_NEVER]
    );
    assert.strictEqual(rows.length, 1, '唯一键 uk_pool_user 保证只有一条');
  });

  await test('status=closed 的用户重新申请 → 变回 open，applied 变 true', async function () {
    const r = await call(witness, 'POST', '/api/witness/pool/apply', {}, U_CLOSED);
    assert.ok(r && r.code === 0, '重新申请应该成功：' + JSON.stringify(r));
    const rows = await memDb.query(
      'SELECT * FROM witness_pool WHERE user_id = ?', [U_CLOSED]
    );
    assert.strictEqual(rows[0].status, 'open', 'closed 应该被设回 open');
    const t = await call(witness, 'GET', '/api/witness/tasks', null, U_CLOSED);
    assert.strictEqual(t.data.applied, true);
  });

  /* ============================================================
   * 四、前端契约：按钮条件用的是 applied
   * ============================================================ */
  console.log('\n【四、前端契约（扫源码）】');

  await test('前端按钮条件用 applied，不用 isWitness', async function () {
    const fs = require('fs');
    const wxml = fs.readFileSync(
      path.join(root, '..', '03-小程序前端', 'pages', 'witness', 'index.wxml'), 'utf8'
    );
    assert.ok(/wx:if="\{\{!applied\}\}"/.test(wxml),
      '「申请成为见证席」按钮的条件应该是 wx:if="{{!applied}}"');
    assert.ok(!/wx:if="\{\{!isWitness\}\}"/.test(wxml),
      '按钮条件不该再用 isWitness（那是局内身份）');
  });

  await test('前端 data 里是 applied 字段', async function () {
    const fs = require('fs');
    const js = fs.readFileSync(
      path.join(root, '..', '03-小程序前端', 'pages', 'witness', 'index.js'), 'utf8'
    );
    assert.ok(/applied:\s*false/.test(js), 'data 里应该有 applied: false');
    assert.ok(/const applied = !!d\.applied;/.test(js),
      'loadTasks 里应该读 d.applied');
  });

  /* ============================================================
   * 五、接口契约：只加不改
   * ============================================================ */
  console.log('\n【五、接口契约】');

  await test('/tasks 原有字段一个没少', async function () {
    const r = await call(witness, 'GET', '/api/witness/tasks', null, U_OPEN);
    assert.ok(Array.isArray(r.data.list), 'list 还在');
    assert.ok(r.data.summary && typeof r.data.summary.flags === 'number', 'summary 还在');
    assert.ok('applied' in r.data, 'applied 是【新增】字段');
  });

  await test('/panel/:flagId 原有字段一个没少', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, U_OPEN);
    assert.ok('isWitness' in r.data, 'isWitness 还在');
    assert.ok('myStatus' in r.data, 'myStatus 还在');
    assert.ok('quorum' in r.data, 'quorum 还在');
    assert.ok('judgeCount' in r.data, 'judgeCount 还在');
    assert.ok('applied' in r.data, 'applied 是【新增】字段');
  });

  await test('数据库表结构没动（witness_pool 字段没变）', async function () {
    const fs = require('fs');
    const sql = fs.readFileSync(
      path.join(root, 'migrations', '001_init.sql'), 'utf8'
    );
    const m = sql.match(/CREATE TABLE `witness_pool` \(([\s\S]*?)\n\) ENGINE/);
    assert.ok(m, '应该能找到 witness_pool 的建表语句');
    assert.ok(!/applied/.test(m[1]), 'witness_pool 没加 applied 列 —— 不用改表结构');
  });

  /* ============================================================
   * 收尾
   * ============================================================ */
  console.log('\n════════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);

  if (failed > 0) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log(`  ✗ ${f.name}\n    ${f.message}`);
    });
    console.log('');
    process.exit(1);
  }

  console.log('✅ 见证席「申请成为见证席」按钮专项测试全部通过');
  console.log('');
  process.exit(0);
}

main().catch(function (e) {
  console.error('测试崩了：', e && e.stack ? e.stack : e);
  process.exit(1);
});
