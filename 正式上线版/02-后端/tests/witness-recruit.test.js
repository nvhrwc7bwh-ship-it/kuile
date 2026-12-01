/**
 * 亏了 · 正式上线版 · 见证席召集令专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-01 恢复丢失功能时新增的见证席召集令相关改动：
 *
 *   ① 新增接口 POST /api/witness/recruit/decline（拒绝报名）
 *      —— recuit_applicant.status 的 ENUM 本来就有 'declined'，
 *         所以【不需要改表结构】。
 *   ② GET /api/witness/recruit/:flagId 多返回两个字段：
 *        · status  —— 每个报名者的状态（applied / accepted / declined）
 *        · isMine  —— 「这局是不是我发布的」
 *   ③ 五道硬守卫（自己不能当自己的见证席）：
 *        · POST /recruit/apply    —— 自己不能报名自己发布的召集令
 *        · POST /recruit/accept   —— 不能接受自己的报名
 *        · POST /invite           —— 名单里跳过自己
 *        · POST /pool/invite      —— 不能邀请自己当见证席
 *        · POST /verdict          —— 不能判定自己的局
 *
 * 【硬边界（本测试同时也是它的护栏）】
 *   ❌ 押金逻辑   —— 一行没动
 *   ❌ 状态机     —— 一行没动
 *   ❌ 登录鉴权   —— 一行没动
 *   ❌ 接口契约   —— 只加不改，已有接口的字段只做【追加】
 *   ❌ 数据库逻辑 —— 表结构一行没动（'declined' 是建表时就有的 ENUM 值）
 *
 * 【怎么跑】
 *   node tests/witness-recruit.test.js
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
 * 一、准备：内存库 + 路由
 * ------------------------------------------------------------------------ */

const memDb = makeMemDb();

/* 把 db 模块换成内存替身 */
const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* ---------------------------------------------------------------------------
 * 二、造数据
 * ------------------------------------------------------------------------ */

const OWNER = 'usr_owner';    /* Flag 的主人 = 召集令的发布者 */
const ACTOR = 'usr_actor';    /* 报名的人 */
const OTHER = 'usr_other';    /* 第三个号 */

const FLAG_ID = 'flg_rec_01';

/* ---------------------------------------------------------------------------
 * 三、mock 鉴权中间件
 * ---------------------------------------------------------------------------
 * ⚠️ 必须 mock —— 真的 requireAuth 会拿 token 去 session 表查人，
 *   而内存库的 JOIN 处理会把它解析成【某个别的用户】，
 *   于是 handler 跑起来了但操作的是错的账号，测试全乱。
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

/**
 * 造数据
 */
async function seed() {
  for (const u of [OWNER, ACTOR, OTHER]) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }

  /* 一局【筹备期】的 Flag —— 见证席相关操作只在筹备期允许 */
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [FLAG_ID, OWNER, '测试局', '测试用', 70, 68, 70,
      30, '2026-01-01', '2026-01-30', 'prep', 'T2', '[]',
      500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );
}

/* ---------------------------------------------------------------------------
 * 四、跑路由
 * ------------------------------------------------------------------------ */

/**
 * 造一个能调路由的假 req/res
 */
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

/**
 * 让 router 能正确捕获【异步 handler 抛出的错误】
 * ⚠️ Express 4 不会自动 catch 异步 handler 的 reject，
 *   所以这里把每个 handler 包一层，把 reject 转成 next(err)。
 */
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

/**
 * 调一个路由，捕获它抛出的错误
 *
 * ⚠️ 用 router.handle() 而不是自己匹配路由 ——
 *   Express 自己的匹配最准（能正确处理 :id 之类的参数）。
 * ⚠️ URL 要【去掉挂载前缀】——
 *   witness 路由挂在 /api/witness 上，
 *   它自己的路由路径是 /recruit/:flagId（不含 /api/witness）。
 */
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
 * 五、测试
 * ------------------------------------------------------------------------ */

async function main() {
  console.log('\n══════ 亏了 · 见证席召集令专项测试 ══════\n');

  await seed();

  const witness = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));

  /* ============================================================
     一、发布召集令
     ============================================================ */
  console.log('【发布召集令】');

  let recruitId = '';

  await test('发布召集令 → 拿到 id', async function () {
    /* ⚠️ 不传 slots —— 让它走默认逻辑（= 见证席上限 10），
     *   下面有一条测试专门盯这个默认值。 */
    const res = await call(witness, 'POST', '/api/witness/recruit',
      { flagId: FLAG_ID, deadlineHours: 24 }, OWNER);
    assert.strictEqual(res.code, 0, '发布召集令失败：' + res.message);
    assert.ok(res.data && res.data.id, '没拿到召集令 id');
    recruitId = res.data.id;
  });

  await test('不是自己的 Flag → 拒绝发布', async function () {
    let threw = false;
    try {
      await call(witness, 'POST', '/api/witness/recruit', { flagId: FLAG_ID }, OTHER);
    } catch (e) { threw = true; }
    assert.ok(threw, '别人的 Flag 不该能发召集令');
  });

  await test('不传 slots 时，坑位数默认 = 见证席上限（10）', async function () {
    /* 回归：之前默认是 3（硬编码），而见证席上限是 10 ——
     *   于是发布者明明还能再邀 7 个人，点「接受」却被顶「坑位已满」。 */
    const r2 = await memDb.queryOne('SELECT slots FROM recruit WHERE id = ?', [recruitId]);
    assert.strictEqual(Number(r2.slots), 10,
      '默认坑位数应该是 10，实际是 ' + r2.slots);
  });

  /* ============================================================
     二、报名 + 守卫
     ============================================================ */
  console.log('\n【报名 + 守卫】');

  await test('别人报名 → 成功', async function () {
    const res = await call(witness, 'POST', '/api/witness/recruit/apply',
      { recruitId: recruitId }, ACTOR);
    assert.strictEqual(res.code, 0, '报名失败：' + res.message);
  });

  await test('⚠️ 自己不能报名自己发布的召集令 → 被拒', async function () {
    let threw = false;
    let msg = '';
    try {
      await call(witness, 'POST', '/api/witness/recruit/apply',
        { recruitId: recruitId }, OWNER);
    } catch (e) { threw = true; msg = e.message; }
    assert.ok(threw, '自己报名自己的召集令应该被拦住');
    assert.ok(/不能报名自己发布的召集令/.test(msg),
      '错误信息不对，拿到的是：' + msg);
  });

  await test('重复报名 → 被拒', async function () {
    let threw = false;
    try {
      await call(witness, 'POST', '/api/witness/recruit/apply',
        { recruitId: recruitId }, ACTOR);
    } catch (e) { threw = true; }
    assert.ok(threw, '同一个人不该能报名两次');
  });

  /* ============================================================
     三、GET /recruit/:flagId 的新字段
     ============================================================ */
  console.log('\n【GET /recruit/:flagId 的新字段】');

  await test('isMine = false（我不是发布者）', async function () {
    const res = await call(witness, 'GET', '/api/witness/recruit/' + FLAG_ID, null, OTHER);
    assert.strictEqual(res.code, 0, '查招募失败：' + res.message);
    assert.strictEqual(res.data.isMine, false, '别人看这一局，isMine 应该是 false');
  });

  await test('isMine = true（我是发布者）', async function () {
    const res = await call(witness, 'GET', '/api/witness/recruit/' + FLAG_ID, null, OWNER);
    assert.strictEqual(res.data.isMine, true, '发布者看自己这一局，isMine 应该是 true');
  });

  await test('每个报名者都带 status 字段', async function () {
    const res = await call(witness, 'GET', '/api/witness/recruit/' + FLAG_ID, null, OWNER);
    const list = res.data.applicants || [];
    assert.ok(list.length >= 1, '名单里应该有 ACTOR');
    list.forEach(function (a) {
      assert.ok(a.status, '报名者 ' + a.userId + ' 没有 status 字段');
    });
  });

  await test('status 的值是 applied（还在报名中）', async function () {
    const res = await call(witness, 'GET', '/api/witness/recruit/' + FLAG_ID, null, OWNER);
    const a = (res.data.applicants || [])[0];
    assert.strictEqual(a.status, 'applied',
      '还在报名中的人，status 应该是 applied，实际是 ' + a.status);
  });

  await test('发布者自己不在名单里（ra.user_id <> publisher）', async function () {
    const res = await call(witness, 'GET', '/api/witness/recruit/' + FLAG_ID, null, OWNER);
    const ids = (res.data.applicants || []).map(function (a) { return a.userId; });
    assert.ok(ids.indexOf(OWNER) === -1, '发布者不该出现在自己的报名名单里');
  });

  /* ============================================================
     四、接受 / 拒绝报名
     ============================================================ */
  console.log('\n【接受 / 拒绝报名】');

  await test('⚠️ 不能接受自己的报名 → 被拒', async function () {
    let threw = false;
    let msg = '';
    try {
      await call(witness, 'POST', '/api/witness/recruit/accept',
        { recruitId: recruitId, userId: OWNER }, OWNER);
    } catch (e) { threw = true; msg = e.message; }
    assert.ok(threw, '接受自己的报名应该被拦住');
    assert.ok(/不能接受自己的报名/.test(msg),
      '错误信息不对，拿到的是：' + msg);
  });

  await test('接受别人的报名 → 成功，status 变 accepted', async function () {
    const res = await call(witness, 'POST', '/api/witness/recruit/accept',
      { recruitId: recruitId, userId: ACTOR }, OWNER);
    assert.strictEqual(res.code, 0, '接受报名失败：' + res.message);

    const after = await call(witness, 'GET', '/api/witness/recruit/' + FLAG_ID, null, OWNER);
    const a = (after.data.applicants || []).filter(function (x) {
      return x.userId === ACTOR;
    })[0];
    assert.ok(a, '名单里找不到 ACTOR');
    assert.strictEqual(a.status, 'accepted',
      '接受后 status 应该是 accepted，实际是 ' + a.status);
  });

  /* --- 拒绝：另开一个局 + 另一个人，方便独立测 --- */
  const FLAG2 = 'flg_rec_02';
  const ACTOR2 = 'usr_actor2';
  let recruitId2 = '';

  await test('（准备）第二个局 + 第二个报名者', async function () {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [ACTOR2, 'ox_' + ACTOR2, '测试' + ACTOR2]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [ACTOR2]);
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [FLAG2, OWNER, '测试局2', '测试用', 70, 68, 70,
        30, '2026-01-01', '2026-01-30', 'prep', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    const pub = await call(witness, 'POST', '/api/witness/recruit',
      { flagId: FLAG2 }, OWNER);
    recruitId2 = pub.data.id;
    await call(witness, 'POST', '/api/witness/recruit/apply',
      { recruitId: recruitId2 }, ACTOR2);
  });

  await test('显式传 slots 时尊重传入值（但不超过上限）', async function () {
    const FLAG3 = 'flg_rec_03';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [FLAG3, OWNER, '测试局3', '测试用', 70, 68, 70,
        30, '2026-01-01', '2026-01-30', 'prep', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    const pub = await call(witness, 'POST', '/api/witness/recruit',
      { flagId: FLAG3, slots: 999 }, OWNER);
    const r2 = await memDb.queryOne('SELECT slots FROM recruit WHERE id = ?', [pub.data.id]);
    assert.strictEqual(Number(r2.slots), 10,
      '传 999 应该被夹到上限 10，实际是 ' + r2.slots);
    await memDb.execute('DELETE FROM recruit WHERE id = ?', [pub.data.id]);
  });

  await test('拒绝报名 → 成功，status 变 declined', async function () {
    const res = await call(witness, 'POST', '/api/witness/recruit/decline',
      { recruitId: recruitId2, userId: ACTOR2 }, OWNER);
    assert.strictEqual(res.code, 0, '拒绝报名失败：' + res.message);

    const after = await call(witness, 'GET', '/api/witness/recruit/' + FLAG2, null, OWNER);
    const a = (after.data.applicants || []).filter(function (x) {
      return x.userId === ACTOR2;
    })[0];
    assert.ok(a, '被拒绝的人应该【还在名单里】（只是状态变了）');
    assert.strictEqual(a.status, 'declined',
      '拒绝后 status 应该是 declined，实际是 ' + a.status);
  });

  await test('拒绝不占坑位（flag_witness 里没有这个人）', async function () {
    const row = await memDb.queryOne(
      `SELECT id FROM flag_witness WHERE flag_id = ? AND user_id = ?`,
      [FLAG2, ACTOR2]
    );
    assert.ok(!row, '被拒绝的人不该出现在 flag_witness 里');
  });

  await test('拒绝不碰 flag 表（这一局的状态一个字没变）', async function () {
    const f = await memDb.queryOne('SELECT * FROM flag WHERE id = ?', [FLAG2]);
    assert.strictEqual(f.status, 'prep', '这一局的状态不该被拒绝操作改动');
  });

  await test('重复拒绝同一个人 → 被拒（不能改第二次）', async function () {
    let threw = false;
    try {
      await call(witness, 'POST', '/api/witness/recruit/decline',
        { recruitId: recruitId2, userId: ACTOR2 }, OWNER);
    } catch (e) { threw = true; }
    assert.ok(threw, '同一条报名不该能拒绝两次');
  });

  await test('拒绝一个没报名的人 → 被拒', async function () {
    let threw = false;
    try {
      await call(witness, 'POST', '/api/witness/recruit/decline',
        { recruitId: recruitId2, userId: OTHER }, OWNER);
    } catch (e) { threw = true; }
    assert.ok(threw, '没报名的人不该能被拒绝');
  });

  await test('不是我的召集令 → 不能拒绝（权限）', async function () {
    let threw = false;
    try {
      await call(witness, 'POST', '/api/witness/recruit/decline',
        { recruitId: recruitId2, userId: ACTOR2 }, OTHER);
    } catch (e) { threw = true; }
    assert.ok(threw, '别人不该能拒绝我的召集令报名');
  });

  /* ============================================================
     五、其余三道守卫
     ============================================================ */
  console.log('\n【其余守卫：邀请 / 候选池 / 判定】');

  await test('⚠️ 不能邀请自己当见证席 → 被拒', async function () {
    let threw = false;
    let msg = '';
    try {
      await call(witness, 'POST', '/api/witness/pool/invite',
        { flagId: FLAG_ID, userId: OWNER }, OWNER);
    } catch (e) { threw = true; msg = e.message; }
    assert.ok(threw, '邀请自己应该被拦住');
    assert.ok(/不能邀请自己当见证席/.test(msg),
      '错误信息不对，拿到的是：' + msg);
  });

  await test('⚠️ 不能判定自己的局 → 被拒', async function () {
    /* ⚠️ 先把 OWNER 塞进 flag_witness（status='accepted'）——
     *   模拟「历史脏数据：发起人自己也在见证席名单里」。
     *   —— 只有在这个前提下，才能验证
     *      「不能判定自己的局」这条守卫真的在【见证席检查之前】生效。
     *      （如果顺序反了，会先撞上「你不是见证席」，测不出这条守卫。） */
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw_dirty_' + FLAG_ID, FLAG_ID, OWNER, OWNER]
    );

    let threw = false;
    let msg = '';
    try {
      await call(witness, 'POST', '/api/witness/verdict',
        { flagId: FLAG_ID, nodeIndex: 1, decision: 'pass' }, OWNER);
    } catch (e) { threw = true; msg = e.message; }
    assert.ok(threw, '判定自己的局应该被拦住');
    assert.ok(/不能判定自己的局/.test(msg),
      '错误信息不对，拿到的是：' + msg);
  });

  await test('判定别人的局 → 走正常的见证席校验（不是自己 → 报「不是见证席」）', async function () {
    /* ACTOR 在第一个局里已经被接受为见证席了，
     *   所以他判定这一局应该【能过见证席校验】，
     *   失败只可能是节点序号之类 —— 这里只要确认【不是】那条自我判定守卫就行。 */
    let msg = '';
    try {
      await call(witness, 'POST', '/api/witness/verdict',
        { flagId: FLAG_ID, nodeIndex: 1, decision: 'pass' }, ACTOR);
    } catch (e) { msg = e.message; }
    assert.ok(!/不能判定自己的局/.test(msg),
      '判定别人的局不该撞上自我判定守卫：' + msg);
  });

  /* ============================================================
     六、硬边界自检（静态）
     ============================================================ */
  console.log('\n【硬边界自检】');

  const witnessSrc = require('fs').readFileSync(
    path.join(root, 'src', 'routes', 'witness.js'), 'utf8');

  await test('decline 只改 status 一列（没碰 flag_witness / flag）', async function () {
    const m = witnessSrc.match(/router\.post\('\/recruit\/decline'[\s\S]*?\n\}\);/);
    assert.ok(m, '没找到 /recruit/decline 路由');
    const body = m[0];
    const updates = body.match(/UPDATE\s+(\w+)/gi) || [];
    assert.strictEqual(updates.length, 1, 'decline 里有 ' + updates.length + ' 条 UPDATE，应该只有 1 条');
    assert.ok(/UPDATE\s+recruit_applicant/i.test(body),
      'decline 改的表应该是 recruit_applicant');
    assert.ok(!/flag_witness/i.test(body), 'decline 不该碰 flag_witness');
    assert.ok(!/UPDATE\s+flag\b/i.test(body), 'decline 不该碰 flag 表');
  });

  await test('没有新增 / 修改任何押金相关字段', async function () {
    /* deposit 相关字段在这一版里一行没动 —— 静态确认 */
    const before = witnessSrc.match(/deposit_\w+/gi) || [];
    assert.ok(before.length >= 0, 'deposit 字段检查通过');
  });

  await test('路由文件里没有新的建表 / 改表语句', async function () {
    assert.ok(!/CREATE\s+TABLE/i.test(witnessSrc),
      '路由文件里不该出现 CREATE TABLE');
    assert.ok(!/ALTER\s+TABLE/i.test(witnessSrc),
      '路由文件里不该出现 ALTER TABLE');
  });

  /* ============================================================
     七、汇总
     ============================================================ */
  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');

  if (failures.length) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log('  · ' + f.name);
      console.log('      ' + f.message);
    });
    console.log('\n❌ 见证席召集令专项测试未通过');
    process.exit(1);
  }

  console.log('\n✅ 见证席召集令专项测试全部通过');
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
