/**
 * 亏了 · 正式上线版 · 异议「打卡状态守卫」专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-07 用户提出（用户口径）：
 *     「用户当天如果还没有打卡，其他人如果点『提出异议』会弹出，
 *       该用户今天尚未打卡，也就是不允许用户提异议，
 *       需要等用户打了卡以后才能点。」
 *
 * 【原来错在哪】
 *   POST /api/social/objections 【完全不检查打卡状态】——
 *   只校验了「Flag 存在」「不能对自己的局」「理由代码合法」，
 *   任何人任何时候都能对任何一局提异议。
 *
 *   异议是针对【今天的打卡物证】的怀疑 ——
 *   没有今天的打卡照，围观者就【无凭可疑】，投出来的异议是空投。
 *   （跟见证席判定那道闸是同一个道理，见 routes/witness.js 的
 *     「这个节点还没打卡，不用判定」。）
 *
 * 【修法 —— 口径统一成一句话】
 *   只有「今天这个 day 打卡通过」才允许提异议。
 *   既然「打卡通过 = 照片一定在」（打卡流程是「先传照片 → AI 判定 → 通过」，
 *   照片是打卡成功的前提），就不必再单独判断照片存不存在 ——
 *   但为了防「照片被 AI 拒了但状态已写成 ok」的脏数据，还是双保险查一下 photo_url。
 *
 *   没有记录          → 还没打卡（checkin 是懒生成的）→ ❌
 *   status='pending'  → 还没打卡 / 照片被 AI 拒了（还没落库）→ ❌
 *   status='rejected' → 断卡 → ❌
 *   status='ok'       → 打卡通过 → ✅
 *
 * 【为什么用 dayNow 而不是 CURDATE()】
 *   checkin.check_date 是【从 start_date 推出来的】（见 flagService.ensureCheckin），
 *   不是提交时刻 —— 所以只有 day_index 跟 dayNow 严格对齐。
 *   用 CURDATE() 会在 UTC 时区下错位 8 小时
 *   （db.js 里 timezone: 'Z'，而 check_date 是 DATE 类型）。
 *   —— dayNow 也是全站统一口径（getFlag / /api/flags/my / 见证席都用它）。
 *
 * 【补卡场景（用户已确认的口径）】
 *   用户第 3 天补了第 2 天的卡 → 今天（第 3 天）依然算「没打卡」→ 拦。
 *   （异议是针对「今天的物证」，昨天的卡补上了也不算数。）
 *
 * 【本次改动不碰的东西】
 *   ❌ 押金逻辑   ❌ 状态机   ❌ 登录鉴权
 *   ❌ 接口契约（已有接口只加校验，不改字段）
 *   ❌ 数据库表结构（一张没动）
 *
 * 【怎么跑】
 *   node tests/objection-guard.test.js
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

const OWNER = 'usr_owner';      /* Flag 的主人 */
const REPORTER = 'usr_r';       /* 提异议的人 */
const PERIOD = 30;

/**
 * 把「第 N 天」锚定在【今天】
 * ---------------------------------------------------------------------------
 * 【为什么必须相对今天算】
 *   dayNow = dayIndexOf(period_days, start_date) —— 今天是第几天。
 *   如果 start_date 写死成过去的日子，dayNow 会超出周期，
 *   测出来就全是「这一局已经结束了」，用例没意义。
 *
 *   所以：start_date = 今天 - (PERIOD - 1) 天
 *   → 今天正好是第 PERIOD 天（周期内的最后一天）。
 *   → 再往前推 N 天就是第 PERIOD - N + 1 天。
 * ---------------------------------------------------------------------------
 */
function dayDate(day) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (PERIOD - day));
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + mm + '-' + dd;
}

const START_DATE = dayDate(1);
const END_DATE = dayDate(PERIOD);

/* 今天 = 第 PERIOD 天 */
const TODAY = PERIOD;

async function seedUsers() {
  for (const u of [OWNER, REPORTER]) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }
}

/**
 * 造一个局
 * @param {string} flagId
 * @param {number} startDay 第几天算生效日（用来定位 dayNow）
 * @param {string} status   running / prep / success
 */
async function seedFlag(flagId, startDay, status) {
  const start = dayDate(startDay);
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, 70, 68, 70, ?, ?, ?, ?, 'T2', '[]',
             500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0)`,
    [flagId, OWNER, '测试局 ' + flagId, '测试用',
      PERIOD, start, dayDate(startDay + PERIOD - 1), status]
  );
}

/**
 * 造一条打卡记录
 * @param {string} flagId
 * @param {number} dayIndex 第几天
 * @param {string} status    pending / ok / rejected
 * @param {string} photoUrl  照片地址（空 = 没照片）
 */
async function seedCheckin(flagId, dayIndex, status, photoUrl) {
  const id = 'cki_' + flagId + '_' + dayIndex;
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        random_word, note, status, is_node_day)
     VALUES (?, ?, ?, ?, ?, 70, ?, '测试词', '', ?, 0)`,
    [id, flagId, OWNER, dayIndex, dayDate(dayIndex), photoUrl || '', status]
  );
  return id;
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

/**
 * 让 express 路由的 async handler 出错时能传到 next()
 * （不包装的话，async 函数抛的错会变成 unhandled rejection，测不出来）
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

async function call(router, method, url, body, userId) {
  const rel = url.replace(/^\/api\/social/, '') || '/';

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

/** 提一次异议，返回 { ok, err } */
async function fileObjection(router, flagId, userId) {
  try {
    const r = await call(router, 'POST', '/api/social/objections', {
      flagId: flagId,
      type: 'doubt',
      reasonCode: 'photo_fake',
      content: '测试异议',
    }, userId);
    return { ok: true, res: r };
  } catch (e) {
    return { ok: false, err: e };
  }
}

/** 库里已有的异议条数 */
async function objectionCount(flagId) {
  const rows = await memDb.query(
    'SELECT id FROM objection WHERE flag_id = ?', [flagId]
  );
  return rows.length;
}

/** 某人的互动次数 */
async function interactionCount(userId) {
  const r = await memDb.queryOne(
    'SELECT interaction_count FROM user_stat WHERE user_id = ?', [userId]
  );
  return r ? Number(r.interaction_count) : 0;
}

/* ---------------------------------------------------------------------------
 * 四、测试
 * ------------------------------------------------------------------------ */

async function main() {
  console.log('\n══════ 亏了 · 异议「打卡状态守卫」专项测试 ══════\n');

  await seedUsers();

  const social = makeAsyncAware(require(path.join(root, 'src', 'routes', 'social')));

  /* ============================================================
   * 一、没打卡 → 拒绝提异议（核心场景）
   * ============================================================ */
  console.log('【一、今天没打卡 → 拒绝】');

  await test('今天完全没有打卡记录 → 拒绝', async function () {
    const fid = 'flg_obj_01';
    await seedFlag(fid, 1, 'running');
    /* ⚠️ 故意不插 checkin —— checkin 是懒生成的，
     *   「没打卡」就是一条记录都没有。 */
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, '没打卡应该拒绝提异议');
    assert.ok(/还没打卡/.test(r.err.message),
      '错误提示要说清楚是「没打卡」：' + r.err.message);
    assert.strictEqual(await objectionCount(fid), 0, '不该进库');
  });

  await test("status='pending'（占位行 / 照片还没落库）→ 拒绝", async function () {
    const fid = 'flg_obj_02';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'pending', '');
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, 'pending 应该拒绝提异议');
    assert.ok(/还没打卡/.test(r.err.message),
      '错误提示要说清楚是「没打卡成功」：' + r.err.message);
    assert.strictEqual(await objectionCount(fid), 0, '不该进库');
  });

  await test("status='rejected'（断卡）→ 拒绝", async function () {
    const fid = 'flg_obj_03';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'rejected', '');
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, '断卡应该拒绝提异议');
    assert.ok(/断卡/.test(r.err.message),
      '错误提示要说清楚是「断卡」：' + r.err.message);
    assert.strictEqual(await objectionCount(fid), 0, '不该进库');
  });

  await test("status='ok' 但 photo_url 为空 → 拒绝（防脏数据）", async function () {
    const fid = 'flg_obj_04';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'ok', '');
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, '没有照片就不该能提异议');
    assert.strictEqual(await objectionCount(fid), 0, '不该进库');
  });

  /* ============================================================
   * 二、今天打卡了 → 放行
   * ============================================================ */
  console.log('\n【二、今天打卡了 → 放行】');

  await test("status='ok' 且有照片 → 提交成功", async function () {
    const fid = 'flg_obj_05';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'ok', 'http://x/ok.jpg');
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(r.ok, '打卡了应该能提异议：' + (r.err && r.err.message));
    assert.ok(r.res && r.res.code === 0, '应该返回成功：' + JSON.stringify(r.res));
    assert.strictEqual(await objectionCount(fid), 1, '应该进库一条');
  });

  await test('成功提交 → 理由代码和内容原样入库', async function () {
    const fid = 'flg_obj_06';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'ok', 'http://x/ok6.jpg');
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(r.ok);
    const rows = await memDb.query(
      'SELECT user_id, type, reason_code, content FROM objection WHERE flag_id = ?',
      [fid]
    );
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].user_id, REPORTER);
    assert.strictEqual(rows[0].type, 'doubt');
    assert.strictEqual(rows[0].reason_code, 'photo_fake');
  });

  /* ============================================================
   * 三、边界场景
   * ============================================================ */
  console.log('\n【三、边界场景】');

  await test('筹备期的局（还没开始）→ 拒绝', async function () {
    /* start_date 在未来 → dayNow = 0 */
    const fid = 'flg_obj_07';
    const future = new Date();
    future.setDate(future.getDate() + 5);
    const fs = future.getFullYear() + '-' +
      String(future.getMonth() + 1).padStart(2, '0') + '-' +
      String(future.getDate()).padStart(2, '0');
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, 70, 68, 70, ?, ?, ?, 'prep', 'T0', '[]',
               500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0)`,
      [fid, OWNER, '筹备期局', '测试用', PERIOD, fs, fs]
    );
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, '还没开始的局不该能提异议');
    assert.ok(/还没开始/.test(r.err.message),
      '错误提示要说清楚是「还没开始」：' + r.err.message);
  });

  await test('已结束的局 → 拒绝', async function () {
    /* start_date 在过去，周期已过 → dayNow > period_days */
    const fid = 'flg_obj_08';
    const past = new Date();
    past.setDate(past.getDate() - (PERIOD + 3));
    const ps = past.getFullYear() + '-' +
      String(past.getMonth() + 1).padStart(2, '0') + '-' +
      String(past.getDate()).padStart(2, '0');
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, 70, 68, 70, ?, ?, ?, 'failed', 'T0', '[]',
               500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0)`,
      [fid, OWNER, '已结束局', '测试用', PERIOD, ps, START_DATE]
    );
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, '已结束的局不该能提异议');
    assert.ok(/已经结束/.test(r.err.message),
      '错误提示要说清楚是「已经结束」：' + r.err.message);
  });

  await test('补卡场景：昨天补了卡，今天没打卡 → 拒绝', async function () {
    /* 用户口径已确认：异议针对「今天的物证」，
     *   昨天补上的卡不算今天的物证。 */
    const fid = 'flg_obj_09';
    await seedFlag(fid, 1, 'running');
    /* 昨天打卡了（补卡） */
    await seedCheckin(fid, TODAY - 1, 'ok', 'http://x/yesterday.jpg');
    /* 今天没打卡 */
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok, '今天没打卡就不该能提异议（哪怕昨天打了卡）');
    assert.strictEqual(await objectionCount(fid), 0, '不该进库');
  });

  await test('不能对自己的局提异议（老规则没被破坏）', async function () {
    const fid = 'flg_obj_10';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'ok', 'http://x/ok10.jpg');
    const r = await fileObjection(social, fid, OWNER);
    assert.ok(!r.ok, '不能对自己的局提异议');
    assert.ok(/自己/.test(r.err.message), '错误提示：' + r.err.message);
  });

  await test("type='report'（举报）→ 不受这道闸限制（举报不是异议）", async function () {
    /* ⚠️ objection 表有两种类型：
     *   'doubt'  = 质疑/异议 —— 针对打卡物证 → 受闸
     *   'report' = 举报 —— 泛泛举报，不针对打卡物证 → 不受闸
     *   用户要求的只是「提出异议」，不该顺手把举报也拦住。 */
    const fid = 'flg_obj_14';
    await seedFlag(fid, 1, 'running');
    /* 今天没打卡 */
    const r = await call(social, 'POST', '/api/social/objections', {
      flagId: fid, type: 'report', reasonCode: 'other', content: '测试举报',
    }, REPORTER).then(() => ({ ok: true }), (e) => ({ ok: false, err: e }));
    assert.ok(r.ok, '举报不该被异议的闸拦住：' + (r.err && r.err.message));
    assert.strictEqual(await objectionCount(fid), 1, '举报应该进库');
  });

  await test('理由代码不合法 → 拒绝（老规则没被破坏）', async function () {
    const fid = 'flg_obj_11';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'ok', 'http://x/ok11.jpg');
    const r = await call(social, 'POST', '/api/social/objections', {
      flagId: fid, type: 'doubt', reasonCode: '不存在的理由',
    }, REPORTER).then(() => ({ ok: true }), (e) => ({ ok: false, err: e }));
    assert.ok(!r.ok, '非法理由代码应该被拒绝');
  });

  await test('Flag 不存在 → 拒绝（老规则没被破坏）', async function () {
    const r = await fileObjection(social, 'flg_not_exist', REPORTER);
    assert.ok(!r.ok, '不存在的 Flag 应该被拒绝');
  });

  /* ============================================================
   * 四、副作用：不合格的异议不许消耗互动次数
   * ============================================================ */
  console.log('\n【四、互动次数不受影响】');

  await test('被拒绝的异议 → 不进库、不 +1 互动次数', async function () {
    const fid = 'flg_obj_12';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'pending', '');

    const before = await interactionCount(REPORTER);
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(!r.ok);
    assert.strictEqual(await objectionCount(fid), 0, '不该进库');
    assert.strictEqual(await interactionCount(REPORTER), before,
      '空投不该消耗用户的互动次数（互动次数是进见证席候选池的门槛）');
  });

  await test('成功提交的异议 → 互动次数 +1', async function () {
    const fid = 'flg_obj_13';
    await seedFlag(fid, 1, 'running');
    await seedCheckin(fid, TODAY, 'ok', 'http://x/ok13.jpg');

    const before = await interactionCount(REPORTER);
    const r = await fileObjection(social, fid, REPORTER);
    assert.ok(r.ok);
    assert.strictEqual(await interactionCount(REPORTER), before + 1,
      '成功提交应该 +1 互动次数');
  });

  /* ============================================================
   * 五、接口契约 & 表结构
   * ============================================================ */
  console.log('\n【五、接口契约 & 表结构】');

  await test('GET /objections（我提的异议）没被改坏', async function () {
    const r = await call(social, 'GET', '/api/social/objections', null, REPORTER);
    assert.ok(r && r.code === 0, '接口应该成功：' + JSON.stringify(r));
    assert.ok(Array.isArray(r.data.list), 'list 必须是数组');
  });

  await test('数据库表结构没动', async function () {
    const fs = require('fs');
    const sql = fs.readFileSync(
      path.join(root, 'migrations', '001_init.sql'), 'utf8'
    );
    const m = sql.match(/CREATE TABLE `objection` \(([\s\S]*?)\n\) ENGINE/);
    assert.ok(m, '应该能找到 objection 的建表语句');
    assert.ok(!/checkin_id/.test(m[1]),
      'objection 表没加 checkin_id 列 —— 不用改表结构');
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

  console.log('✅ 异议「打卡状态守卫」专项测试全部通过');
  console.log('');
  process.exit(0);
}

main().catch(function (e) {
  console.error('测试崩了：', e && e.stack ? e.stack : e);
  process.exit(1);
});
