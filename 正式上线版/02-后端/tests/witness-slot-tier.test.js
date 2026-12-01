/**
 * 亏了 · 正式上线版 · 见证席坑位与档位一致性专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-01 修的两个真 bug：
 *
 *   ① 【坑位口径不一致】—— 发起人被自己的僵尸邀请锁死
 *      场景：一局已接受 6 人 + 发出 4 个未回应的邀请 = 10
 *            → 再邀第 7 个真实见证席时报「见证席最多 10 位」
 *      根因：/invite 和 /pool/invite 在【发出邀请】时就卡上限，
 *            而且 /pool/invite 算的是「已接受 + 已邀请」。
 *      修正：坑位 = 【已接受人数】，上限守在【接受】那一刻
 *            （/respond、/recruit/accept）。
 *
 *   ② 【档位不跟着人数变】—— 一局已有 6 人接受，flag.tier 还是 T0
 *      根因：flag.tier 是存起来的字段，只在「接受」那一刻写一次；
 *            漏触发（别的入口接受的人）+ 漏回退（有人退出）都会让它不一致。
 *      修正：改成【读时计算】—— 接口返回时按当前已接受人数实时算档位。
 *
 * 【硬边界】
 *   ❌ 押金逻辑 / 状态机 / 登录鉴权 / 数据库表结构 —— 一行没动
 *   ❌ 档位阈值与系数（T0/T1/T2/T3、0.6/0.8/1.0/1.0）—— 一行没动
 *
 * 【怎么跑】
 *   node tests/witness-slot-tier.test.js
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

const OWNER = 'usr_slot_owner';
const FLAG_ID = 'flg_slot_01';

/* 12 个见证人（比上限 10 多，用来测第 11 个要被挡住）*/
const WITNESSES = [];
for (let i = 1; i <= 12; i++) WITNESSES.push('usr_w' + String(i).padStart(2, '0'));

async function seed() {
  for (const u of [OWNER].concat(WITNESSES)) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }

  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [FLAG_ID, OWNER, '坑位测试局', '测试用', 70, 68, 70,
      30, '2026-01-01', '2026-01-30', 'prep', 'T0', '[]',
      500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );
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

/* 直接在 flag_witness 里插数据（造「已发出未回应」的僵尸邀请）*/
let fwSeq = 0;
async function insertWitness(userId, status) {
  fwSeq++;
  await memDb.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
     VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
    ['fw_seed_' + fwSeq, FLAG_ID, userId, status, OWNER]
  );
}

/* ---------------------------------------------------------------------------
 * 三、跑
 * ------------------------------------------------------------------------ */

/* 清掉 flag_witness 里的所有行，回到干净状态
 * ⚠️ 必须清 —— 因为下面的测试会真的调用 /invite、/pool/invite，
 *   它们会自己插 invited 行，不清的话数据会串。 */
async function clearWitness() {
  await memDb.execute('DELETE FROM flag_witness WHERE flag_id = ?', [FLAG_ID]);
}

async function main() {
  console.log('\n══════ 亏了 · 见证席坑位与档位一致性专项测试 ══════\n');

  await seed();

  const witness = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));
  const R = require(path.join(root, 'src', 'domain', 'rules'));

  console.log('【一、坑位口径：只算已接受的人数】');

  await test('已接受 6 人 + 已邀请未回应 4 人 → 还能继续发邀请', async function () {
    for (let i = 0; i < 6; i++) await insertWitness(WITNESSES[i], 'accepted');
    for (let i = 6; i < 10; i++) await insertWitness(WITNESSES[i], 'invited');

    const res = await call(witness, 'POST', '/api/witness/pool/invite',
      { flagId: FLAG_ID, userId: WITNESSES[10] }, OWNER);
    assert.strictEqual(res.code, 0,
      '6 人已接受 + 4 个未回应邀请不该挡住第 11 个邀请：' + res.message);
  });

  await test('批量 /invite 也不该被「未回应的邀请」挡住', async function () {
    const res = await call(witness, 'POST', '/api/witness/invite',
      { flagId: FLAG_ID, userIds: [WITNESSES[11]] }, OWNER);
    assert.strictEqual(res.code, 0,
      '批量邀请也不该被僵尸邀请挡住：' + res.message);
  });

  await test('第 11 个人【接受】时才被挡（坑位上限守在接受那一刻）', async function () {
    /* 把已接受的人数补到 10 —— 注意：这里用「直接接受」的方式，
     *   因为 /respond 要求先有 invited 行 */
    for (let i = 0; i < 4; i++) {
      await memDb.execute(
        `UPDATE flag_witness SET status = 'accepted' WHERE flag_id = ? AND user_id = ?`,
        [FLAG_ID, WITNESSES[6 + i]]
      );
    }
    const now = await memDb.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [FLAG_ID]
    );
    assert.strictEqual(Number(now.c), 10, '准备：应该有 10 人已接受');

    let threw = false;
    let msg = '';
    try {
      await call(witness, 'POST', '/api/witness/respond',
        { flagId: FLAG_ID, accept: true }, WITNESSES[10]);
    } catch (e) { threw = true; msg = e.message; }
    assert.ok(threw, '第 11 个人接受应该被挡住');
    assert.ok(/最多 10 位/.test(msg), '错误信息不对，拿到的是：' + msg);
  });

  console.log('\n【二、档位：读时计算，跟当前人数永远一致】');

  const flagService = require(path.join(root, 'src', 'services', 'flagService'));

  /* ⚠️ 每条测试都先清场 —— 上一段测试真的发过邀请，
   *   不清的话人数会串。 */
  async function resetTo(acceptedList, invitedList) {
    await clearWitness();
    for (const u of acceptedList || []) await insertWitness(u, 'accepted');
    for (const u of invitedList || []) await insertWitness(u, 'invited');
    const dbg = await memDb.query(
      `SELECT id, user_id, status FROM flag_witness WHERE flag_id = ?`, [FLAG_ID]
    );
    console.log('      [dbg] resetTo 插入后:', JSON.stringify(dbg));
    await memDb.execute(
      `UPDATE flag SET status = 'prep', tier = 'T0' WHERE id = ?`, [FLAG_ID]
    );
  }

  await test('currentTierOf：筹备期按已接受人数实时算', async function () {
    await resetTo(WITNESSES.slice(0, 10), []);
    const r = await flagService.currentTierOf(FLAG_ID);
    assert.strictEqual(r.dynamic, true, '筹备期应该是动态档位');
    assert.strictEqual(r.attended, 10, '已接受人数应该是 10，实际 ' + r.attended);
    assert.strictEqual(r.tier, 'T3', '10 人应该是 T3，实际 ' + r.tier);
  });

  await test('currentTierOf：人数变少，档位跟着降', async function () {
    await resetTo(WITNESSES.slice(0, 3), []);
    const r = await flagService.currentTierOf(FLAG_ID);
    assert.strictEqual(r.attended, 3, '已接受人数应该是 3，实际 ' + r.attended);
    assert.strictEqual(r.tier, 'T2', '3 人应该是 T2，实际 ' + r.tier);
  });

  await test('currentTierOf：0 人 → T0（独自打卡）', async function () {
    await resetTo([], WITNESSES.slice(0, 4));
    const r = await flagService.currentTierOf(FLAG_ID);
    assert.strictEqual(r.attended, 0, '已接受人数应该是 0，实际 ' + r.attended);
    assert.strictEqual(r.tier, 'T0', '0 人应该是 T0，实际 ' + r.tier);
  });

  await test('currentTierOf：非筹备期用存下来的档位（结算口径，只降不升）', async function () {
    await resetTo(WITNESSES.slice(0, 6), []);
    await memDb.execute(
      `UPDATE flag SET status = 'running', tier = 'T2' WHERE id = ?`, [FLAG_ID]
    );
    const r = await flagService.currentTierOf(FLAG_ID);
    assert.strictEqual(r.dynamic, false, '非筹备期不该是动态档位');
    assert.strictEqual(r.tier, 'T2', '非筹备期应该用存下来的 T2，实际 ' + r.tier);
  });

  await test('getFlag：筹备期返回的 tier 是实时算的（不是 flag 表里的旧值）', async function () {
    /* 造「表里 tier 还是 T0、但已经有人接受了」的脏状态 ——
     *   这正是 2026-12-01 用户遇到的那个 bug。 */
    await resetTo(WITNESSES.slice(0, 1), []);
    const stale = await memDb.queryOne('SELECT tier FROM flag WHERE id = ?', [FLAG_ID]);
    assert.strictEqual(stale.tier, 'T0', '准备：表里的 tier 应该还是 T0');

    const f = await flagService.getFlag(FLAG_ID, OWNER);
    assert.strictEqual(f.tier, 'T1',
      'getFlag 应该按当前人数返回 T1，实际是 ' + f.tier);
    assert.strictEqual(f.tierName, '轻见证', '档位名应该是「轻见证」，实际 ' + f.tierName);
  });

  await test('getFlag：6 人已接受但表里是 T0 → 应该返回 T3', async function () {
    await resetTo(WITNESSES.slice(0, 6), []);
    const f = await flagService.getFlag(FLAG_ID, OWNER);
    assert.strictEqual(f.tier, 'T3',
      '6 个人已接受，档位应该是 T3，实际是 ' + f.tier);
  });
  console.log('\n【三、硬边界自检（静态）】');

  const witnessSrc = require('fs').readFileSync(
    path.join(root, 'src', 'routes', 'witness.js'), 'utf8');

  await test('路由文件里没有新的建表 / 改表语句', async function () {
    assert.ok(!/CREATE\s+TABLE/i.test(witnessSrc), '不该出现 CREATE TABLE');
    assert.ok(!/ALTER\s+TABLE/i.test(witnessSrc), '不该出现 ALTER TABLE');
  });

  await test('档位阈值与系数没动', async function () {
    assert.strictEqual(R.tierByAttendance(0), 'T0');
    assert.strictEqual(R.tierByAttendance(1), 'T1');
    assert.strictEqual(R.tierByAttendance(2), 'T1');
    assert.strictEqual(R.tierByAttendance(3), 'T2');
    assert.strictEqual(R.tierByAttendance(4), 'T2');
    assert.strictEqual(R.tierByAttendance(5), 'T3');
    assert.strictEqual(R.TIER_FACTOR.T0, 0.6);
    assert.strictEqual(R.TIER_FACTOR.T1, 0.8);
    assert.strictEqual(R.TIER_FACTOR.T2, 1.0);
    assert.strictEqual(R.TIER_FACTOR.T3, 1.0);
  });

  await test('见证席上限仍然是 10', async function () {
    assert.strictEqual(R.WITNESS_MAX, 10);
  });

  await test('/recruit/accept 不再用 recruit.slots 判断坑位', async function () {
    const m = witnessSrc.match(/router\.post\('\/recruit\/accept'[\s\S]*?\n\}\);/);
    assert.ok(m, '没找到 /recruit/accept 路由');
    /* ⚠️ 必须先剥掉注释再查 ——
     *   注释里会写「为什么不用 r.slots」，
     *   直接全文搜 r.slots 会把这段说明也算进去，误判成「还在用」。 */
    const code = m[0]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.ok(!/r\.slots/.test(code),
      '/recruit/accept 的代码里不该再用 r.slots 判断坑位');
    assert.ok(/WITNESS_MAX/.test(code),
      '/recruit/accept 应该用 WITNESS_MAX');
  });

  await test('GET /recruit/:flagId 返回的 slots 是 WITNESS_MAX', async function () {
    const m = witnessSrc.match(/router\.get\('\/recruit\/:flagId'[\s\S]*?\n\}\);/);
    assert.ok(m, '没找到 GET /recruit/:flagId');
    assert.ok(/slots:\s*R\.WITNESS_MAX/.test(m[0]),
      '返回的 slots 应该是 WITNESS_MAX');
  });

  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');

  if (failures.length) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log('  · ' + f.name);
      console.log('      ' + f.message);
    });
    console.log('\n❌ 见证席坑位与档位一致性专项测试未通过');
    process.exit(1);
  }

  console.log('\n✅ 见证席坑位与档位一致性专项测试全部通过');
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
