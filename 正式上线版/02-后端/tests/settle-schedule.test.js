/**
 * 亏了 · 正式上线版 · 结算时机 / 转人工审核 / 事后补扣 / 见证倒计时起点 专项测试
 * ===========================================================================
 * 【产品口径 · 2026-12-08】
 *   ① 见证倒计时：这天的打卡审核通过之后才开始算（没打卡 / AI 没判完 → 没有倒计时）；
 *   ② 见证席判「作弊 / 存疑」只转人工审核，不再直接当作「作弊成立」；
 *   ③ 结算时机：
 *        0 见证 + 末日 AI 通过 / 补卡窗口已关 → 立刻；
 *        0 见证 + 末日还能补（pending）       → 不结算；
 *        有见证 + 末日没通过                  → 结束日第二天；
 *        见证席都投完且没有待审                → 最后一票投完立刻；
 *        有人没投但没质疑                      → 最后一天通过 + 48 小时；
 *        有人工审核待处理                      → 等审核（最多拦 24 小时）；
 *   ④ 审核 24 小时没处理 → 先按没作弊结算；之后审核「不通过」→ 事后补扣
 *      （撤销结算时入账的分，作弊 -30 / 不合规按普通失败扣，局改成失败，只执行一次）；
 *   ⑤ 首页：见证席有人判「作弊」→ reviewHint（弹窗数据）；待结算的局给预计结算时间。
 *
 * 【怎么跑】 node tests/settle-schedule.test.js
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
const HOUR = 3600000;
let seq = 0;

async function seedUser(id) {
  await memDb.execute(
    `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
     VALUES (?, ?, ?, '', 60, 1)`,
    [id, 'ox_' + id, '用户' + id]
  );
  await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [id]);
}

/**
 * 塞一个 7 天局：今天是第 7 天（最后一天），默认目标体重 68、已打满 7 天、体重 67（会成功）
 * o.witnesses：已接受的见证席 id 列表
 */
async function seedFlag(owner, o) {
  o = o || {};
  const id = 'flg_ss_' + (++seq);
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, '测试', 70, 68, 67, 7, ?, ?, ?, 'T2', '[]',
             0, 0, 0.35, 'none', ?, 7, 0, 0, 0, 0)`,
    [id, owner, '局' + id,
      o.start || addDays(T, -6), o.end || T, o.status || 'running',
      o.checkedDays === undefined ? 7 : o.checkedDays]
  );
  for (const w of o.witnesses || []) {
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status) VALUES (?, ?, ?, 'accepted')`,
      ['fw_' + id + '_' + w, id, w]
    );
  }
  /* 前 6 天都打过卡（不然定时任务的断卡判定会先把这一局判负，测不到结算时机）*/
  if (o.fill !== false) {
    for (let d = 1; d <= 6; d++) {
      await memDb.execute(
        `INSERT INTO checkin
           (id, flag_id, user_id, day_index, check_date, weight, photo_url,
            random_word, note, status, is_node_day, passed_at)
         VALUES (?, ?, ?, ?, ?, 67, 'http://x/p.jpg', '词', '', 'ok', ?, ?)`,
        ['ck_fill_' + id + '_' + d, id, owner, d, T, d === 1 ? 1 : 0, new Date(Date.now() - 200 * HOUR)]
      );
    }
  }
  return id;
}

/** 塞一条打卡；passedAt：Date | null */
async function seedCheckin(flagId, owner, day, status, passedAt, isNode) {
  const id = 'ck_ss_' + (++seq);
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        random_word, note, status, is_node_day, passed_at)
     VALUES (?, ?, ?, ?, ?, 67, 'http://x/p.jpg', '词', '', ?, ?, ?)`,
    [id, flagId, owner, day, T, status, isNode ? 1 : 0, passedAt || null]
  );
  return id;
}

async function seedVerdict(flagId, node, witness, decision) {
  await memDb.execute(
    `INSERT INTO verdict (id, flag_id, node_index, witness_id, decision) VALUES (?, ?, ?, ?, ?)`,
    ['vd_ss_' + (++seq), flagId, node, witness, decision]
  );
}

async function seedAudit(checkinId, createdAt, status) {
  await memDb.execute(
    `INSERT INTO audit (id, biz_type, biz_id, status, review_note, pending_key, reviewer, reviewer_name, created_at)
     VALUES (?, 'checkin', ?, ?, '', ?, 'admin', '管理员', ?)`,
    ['aud_ss_' + (++seq), checkinId, status || 'pending', (status || 'pending') === 'pending' ? checkinId : null, createdAt]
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

async function flagRow(id) { return memDb.queryOne('SELECT * FROM flag WHERE id = ?', [id]); }
async function creditOf(uid) {
  const u = await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [uid]);
  return Number(u.credit_score);
}

async function main() {
  console.log('\n══════ 亏了 · 结算时机 / 转人工审核 / 事后补扣 专项测试 ══════\n');

  for (const u of ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8', 'w1', 'w2', 'w3']) await seedUser(u);

  const flagService = require(path.join(root, 'src', 'services', 'flagService'));
  const schedule = require(path.join(root, 'src', 'services', 'settleSchedule'));
  const postReview = require(path.join(root, 'src', 'services', 'postReview'));
  const adminService = require(path.join(root, 'webadmin', 'service'));
  const auditQueue = require(path.join(root, 'src', 'services', 'auditQueue'));

  async function planOf(flagId, now) {
    const f = await flagRow(flagId);
    const ctx = await schedule.loadContext([f]);
    return schedule.plan(f, ctx, now);
  }

  /* ======================================================================
   * 一、结算时机 plan()
   * ==================================================================== */
  console.log('【一、结算时机】');

  await test('没有见证席 + 末日 AI 通过：立刻可结算', async function () {
    const f = await seedFlag('o1', { end: T });
    await seedCheckin(f, 'o1', 7, 'ok', new Date(), true);
    const p = await planOf(f);
    assert.strictEqual(p.ready, true, '独自打卡末日通过应立刻结算');
    assert.strictEqual(p.reason, 'solo_ok');
  });

  await test('没有见证席 + 末日还能补（pending）：不结算', async function () {
    const f = await seedFlag('o1', { end: T });
    await seedCheckin(f, 'o1', 7, 'pending', null, true);
    const p = await planOf(f);
    assert.strictEqual(p.ready, false, '还能补卡时不能结算');
    assert.strictEqual(p.reason, 'solo_open');
  });

  await test('没有见证席 + 补卡窗口已关（rejected）：立刻可结算', async function () {
    const f = await seedFlag('o1', { end: addDays(T, -1) });
    await seedCheckin(f, 'o1', 7, 'rejected', null, true);
    const p = await planOf(f);
    assert.strictEqual(p.ready, true);
    assert.strictEqual(p.reason, 'solo_closed');
  });

  await test('最后一天没通过（即使有见证席）：结束日第二天结算', async function () {
    const f = await seedFlag('o1', { end: addDays(T, -1), witnesses: ['w1'] });
    await seedCheckin(f, 'o1', 7, 'rejected', null, true);
    const p = await planOf(f);
    assert.strictEqual(p.ready, true);
    assert.strictEqual(p.reason, 'next_day');
  });

  await test('见证席全部投完（没有待审）：立刻可结算，不用等 48 小时', async function () {
    const f = await seedFlag('o1', { witnesses: ['w1', 'w2'] });
    await seedCheckin(f, 'o1', 7, 'ok', new Date(), true);
    await seedVerdict(f, 2, 'w1', 'pass');
    let p = await planOf(f);
    assert.strictEqual(p.ready, false, '还有一个人没投');
    await seedVerdict(f, 2, 'w2', 'pass');
    p = await planOf(f);
    assert.strictEqual(p.ready, true);
    assert.strictEqual(p.reason, 'all_voted');
  });

  await test('有人没投、没人质疑：最后一天通过 + 48 小时才结算', async function () {
    const passed = new Date(Date.now() - 10 * HOUR);
    const f = await seedFlag('o1', { witnesses: ['w1', 'w2'] });
    await seedCheckin(f, 'o1', 7, 'ok', passed, true);
    await seedVerdict(f, 2, 'w1', 'pass');
    const p = await planOf(f);
    assert.strictEqual(p.ready, false);
    assert.strictEqual(p.reason, 'window');
    assert.strictEqual(p.readyAt, passed.getTime() + 48 * HOUR);
    assert.strictEqual((await planOf(f, passed.getTime() + 48 * HOUR + 1000)).ready, true);
  });

  await test('有待审的人工审核：全部投完也要等；24 小时没处理就不再拦', async function () {
    const f = await seedFlag('o1', { witnesses: ['w1'] });
    const ck = await seedCheckin(f, 'o1', 7, 'ok', new Date(), true);
    await seedVerdict(f, 2, 'w1', 'cheat');
    const created = Date.now() - 1 * HOUR;
    await seedAudit(ck, new Date(created), 'pending');
    let p = await planOf(f);
    assert.strictEqual(p.ready, false, '审核中，不能结算');
    assert.strictEqual(p.reviewing, true);
    assert.strictEqual(p.readyAt, created + 24 * HOUR, '最多拦到审核创建 + 24 小时');
    p = await planOf(f, created + 24 * HOUR + 1000);
    assert.strictEqual(p.ready, true, '24 小时没处理 → 不再拦');
  });

  /* ======================================================================
   * 二、定时任务按时机结算
   * ==================================================================== */
  console.log('\n【二、定时任务（syncLifecycles）按时机结算】');

  await test('该结算的结算，没到点的继续等', async function () {
    const fReady = await seedFlag('o2', { witnesses: ['w1'] });
    await seedCheckin(fReady, 'o2', 7, 'ok', new Date(), true);
    await seedVerdict(fReady, 2, 'w1', 'pass');

    const fWait = await seedFlag('o3', { witnesses: ['w1', 'w2'] });
    await seedCheckin(fWait, 'o3', 7, 'ok', new Date(), true);
    await seedVerdict(fWait, 2, 'w1', 'pass');

    await flagService.syncLifecycles();
    assert.strictEqual((await flagRow(fReady)).status, 'success', '投完了 → 结算');
    assert.strictEqual((await flagRow(fWait)).status, 'running', '还有人没投 → 继续等');
  });

  await test('没有见证席 + 末日已通过：定时任务立刻结算', async function () {
    const f = await seedFlag('o4', { start: addDays(T, -6), end: T });
    await seedCheckin(f, 'o4', 7, 'ok', new Date(), true);
    await flagService.syncLifecycles();
    assert.notStrictEqual((await flagRow(f)).status, 'running');
  });

  await test('没有见证席 + 末日 pending：定时任务先不断卡就不结算', async function () {
    const f = await seedFlag('o4b', { start: addDays(T, -6), end: T });
    await seedCheckin(f, 'o4b', 7, 'pending', null, true);
    await flagService.syncLifecycles();
    assert.strictEqual((await flagRow(f)).status, 'running', '末日还是今天，pending 应继续等补卡');
  });

  /* ======================================================================
   * 三、见证席判「作弊」不再直接成立
   * ==================================================================== */
  console.log('\n【三、判作弊只转人工审核】');

  const witness = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));

  await test('见证席投「作弊」：转人工审核入队，局不结算、不判作弊', async function () {
    const f = await seedFlag('o5', { witnesses: ['w1'] });
    const ck = await seedCheckin(f, 'o5', 7, 'ok', new Date(), true);
    const r = await call(witness, 'POST', '/verdict', { flagId: f, nodeIndex: 2, decision: 'cheat', reason: '像翻拍' }, 'w1');
    assert.strictEqual(r.code, 0);
    const au = await memDb.queryOne(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ?`, [ck]);
    assert.ok(au && au.status === 'pending', '应转人工审核');
    const row = await flagRow(f);
    assert.strictEqual(row.status, 'running', '审核期间不结算');
    /* 即使强行走一遍定时任务，也不会结算（有待审）*/
    await flagService.syncLifecycles();
    assert.strictEqual((await flagRow(f)).status, 'running');
  });

  await test('结算本身不再因「见证席投了作弊」判作弊（审核 24 小时没处理 → 按没作弊结算）', async function () {
    const f = await seedFlag('o6', { witnesses: ['w1'] });
    const ck = await seedCheckin(f, 'o6', 7, 'ok', new Date(Date.now() - 30 * HOUR), true);
    await seedVerdict(f, 2, 'w1', 'cheat');
    await seedAudit(ck, new Date(Date.now() - 25 * HOUR), 'pending');   /* 超过 24 小时没人处理 */
    await flagService.syncLifecycles();
    const row = await flagRow(f);
    assert.strictEqual(row.status, 'success', '按没作弊结算：' + row.status + '/' + row.result);
  });

  await test('最后一位见证席投「通过」→ 立刻结算（不用等定时任务）', async function () {
    const f = await seedFlag('o7', { witnesses: ['w1'] });
    await seedCheckin(f, 'o7', 7, 'ok', new Date(), true);
    const r = await call(witness, 'POST', '/verdict', { flagId: f, nodeIndex: 2, decision: 'pass' }, 'w1');
    assert.strictEqual(r.code, 0);
    assert.strictEqual((await flagRow(f)).status, 'success');
  });

  /* ======================================================================
   * 四、事后补扣
   * ==================================================================== */
  console.log('\n【四、事后补扣】');

  /* 上面 o6 那局：已按「没作弊」结算成功（+分），现在审核员判「不通过 / 造假」*/
  const o6Flag = (await memDb.queryOne(`SELECT id FROM flag WHERE user_id = 'o6'`)).id;
  const o6Ck = (await memDb.queryOne(`SELECT id FROM checkin WHERE flag_id = ? AND day_index = 7`, [o6Flag])).id;

  await test('审核「不通过 + 造假」：撤销结算时入账的分，改按作弊 -30，局改成失败', async function () {
    /* 信用分下限是 45：先把分抬高，不然 -30 会被下限吃掉，看不出净变化 */
    await memDb.execute(`UPDATE user SET credit_score = 90 WHERE id = 'o6'`);
    const before = await creditOf('o6');
    const log = await memDb.query(`SELECT * FROM credit_log WHERE flag_id = ? AND event = 'flag_success_7'`, [o6Flag]);
    assert.strictEqual(log.length, 1, '结算时应有一条成功入账');
    const credited = Number(log[0].delta);
    assert.ok(credited > 0);

    const au = await memDb.queryOne(`SELECT id FROM audit WHERE biz_id = ? AND status = 'pending'`, [o6Ck]);
    const r = await adminService.review({ auditId: au.id, action: 'reject', nature: 'cheat', note: '确认造假' });
    assert.strictEqual(r.status, 'rejected');

    const row = await flagRow(o6Flag);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.result, 'cheat');
    assert.ok(/事后审核认定作弊/.test(row.settle_note), row.settle_note);
    assert.strictEqual(await creditOf('o6'), before - credited - 30, '净变化 = 撤销 +' + credited + '，再扣 30');
    const n = await memDb.query(`SELECT * FROM notification WHERE user_id = 'o6' AND type = 'checkin_review'`);
    assert.ok(n.length >= 1 && /已改判失败/.test(n[0].content), '应通知打卡用户');
  });

  await test('只补扣一次（重复调用不再扣）', async function () {
    const before = await creditOf('o6');
    const r = await postReview.applyPostSettleReject(o6Flag, { nature: 'cheat', checkinId: o6Ck });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(await creditOf('o6'), before);
  });

  await test('审核「不通过 + 不合规」：撤销入账，按普通失败扣（不是 -30）', async function () {
    const f = await seedFlag('o8', { witnesses: ['w1'] });
    await seedCheckin(f, 'o8', 7, 'ok', new Date(Date.now() - 30 * HOUR), true);
    await flagService.settleFlag(f, { reason: 'auto' });
    assert.strictEqual((await flagRow(f)).status, 'success');
    const before = await creditOf('o8');
    const credited = Number((await memDb.queryOne(`SELECT delta FROM credit_log WHERE flag_id = ? AND event = 'flag_success_7'`, [f])).delta);
    const r = await postReview.applyPostSettleReject(f, { nature: 'invalid' });
    assert.strictEqual(r.applied, true);
    const row = await flagRow(f);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.result, 'invalid');
    const failDelta = require(path.join(root, 'src', 'domain', 'rules')).settleCreditDelta(7, row.tier, false);
    assert.strictEqual(await creditOf('o8'), before - credited + failDelta);
  });

  await test('审核「通过」不会补扣（本来就按没作弊结算）', async function () {
    const f = await seedFlag('o1', { witnesses: ['w1'] });
    const ck = await seedCheckin(f, 'o1', 7, 'ok', new Date(Date.now() - 30 * HOUR), true);
    await flagService.settleFlag(f, { reason: 'auto' });
    const before = await creditOf('o1');
    const a = await auditQueue.enqueueCheckin(ck);
    await adminService.review({ auditId: a.id, action: 'approve', note: '无异常' });
    assert.strictEqual((await flagRow(f)).status, 'success');
    assert.strictEqual(await creditOf('o1'), before);
  });

  /* ======================================================================
   * 五、首页接口：弹窗数据 / 预计结算时间 / 见证条
   * ==================================================================== */
  console.log('\n【五、/api/flags/my 返回】');

  const flagsRouter = makeAsyncAware(require(path.join(root, 'src', 'routes', 'flags')));

  await seedUser('o9');
  const fHint = await seedFlag('o9', { witnesses: ['w1', 'w2'] });
  const ckHint = await seedCheckin(fHint, 'o9', 7, 'ok', new Date(), true);
  await seedVerdict(fHint, 2, 'w1', 'cheat');

  await test('见证席有人判「作弊」+ 审核中 → reviewHint 有值（带节点名 / 审核截止）', async function () {
    const created = Date.now() - 2 * HOUR;
    await seedAudit(ckHint, new Date(created), 'pending');
    const r = await call(flagsRouter, 'GET', '/my', null, 'o9');
    const f = r.data.list[0];
    assert.ok(f.reviewHint, '应有 reviewHint');
    assert.strictEqual(f.reviewHint.nodeName, require(path.join(root, 'src', 'domain', 'rules')).nodeNames(7)[1]);
    assert.strictEqual(f.reviewHint.deadlineAt, created + 24 * HOUR);
    assert.strictEqual(f.todayWitness.review, 'pending');
    assert.ok(f.todayWitness.reviewDeadlineAt > Date.now());
    assert.strictEqual(f.waitingSettle, true);
    assert.ok(f.settleEstimateAt >= created + 24 * HOUR, '预计结算时间不早于审核截止');
  });

  await test('只是「存疑」→ 不弹窗（reviewHint 为空），但见证条仍显示已转人工审核', async function () {
    await seedUser('o10');
    const f = await seedFlag('o10', { witnesses: ['w1', 'w2'] });
    const ck = await seedCheckin(f, 'o10', 7, 'ok', new Date(), true);
    await seedVerdict(f, 2, 'w1', 'doubt');
    await seedAudit(ck, new Date(), 'pending');
    const r = await call(flagsRouter, 'GET', '/my', null, 'o10');
    assert.strictEqual(r.data.list[0].reviewHint, null);
    assert.strictEqual(r.data.list[0].todayWitness.outcome, 'doubt');
  });

  await test('审核判「通过」后 → reviewHint 消失，见证条不再显示坏结果', async function () {
    const au = await memDb.queryOne(`SELECT id FROM audit WHERE biz_id = ? AND status = 'pending'`, [ckHint]);
    await memDb.execute(`UPDATE audit SET status = 'approved', pending_key = NULL WHERE id = ?`, [au.id]);
    const r = await call(flagsRouter, 'GET', '/my', null, 'o9');
    assert.strictEqual(r.data.list[0].reviewHint, null);
    assert.strictEqual(r.data.list[0].todayWitness, null);
  });

  await test('已经过了结束日的待结算局，见证条也还能看到（不会因为过了结束日就消失）', async function () {
    await seedUser('o11');
    const f = await seedFlag('o11', { start: addDays(T, -7), end: addDays(T, -1), witnesses: ['w1', 'w2'] });
    await seedCheckin(f, 'o11', 7, 'ok', new Date(Date.now() - 5 * HOUR), true);
    await seedVerdict(f, 2, 'w1', 'pass');
    const r = await call(flagsRouter, 'GET', '/my', null, 'o11');
    const row = r.data.list[0];
    assert.ok(row.todayWitness, '窗口还没关，应该显示待见证');
    assert.strictEqual(row.todayWitness.closed, false);
  });

  /* ======================================================================
   * 六、见证倒计时：打卡审核通过之后才开始
   * ==================================================================== */
  console.log('\n【六、见证倒计时起点】');

  await seedUser('o12');
  /* 刚开始的局：今天是第 1 天（起始称重节点日），打卡还没通过 */
  const fStart = await seedFlag('o12', { start: T, end: addDays(T, 6), checkedDays: 0, witnesses: ['w3'], fill: false });
  await seedCheckin(fStart, 'o12', 1, 'pending', null, true);

  await test('起始称重打卡还没通过：首页没有见证条（不会一开始就倒计时）', async function () {
    const r = await call(flagsRouter, 'GET', '/my', null, 'o12');
    assert.strictEqual(r.data.list[0].todayWitness, null);
  });

  await test('见证席面板：没通过的节点没有截止时间，也不是「窗口已关」', async function () {
    const r = await call(witness, 'GET', '/tasks', null, 'w3');
    const g = (r.data.list || []).filter(function (x) { return x.flagId === fStart; })[0];
    assert.ok(g, '应能看到这一局');
    const n1 = g.nodes[0];
    assert.strictEqual(n1.deadlineAt, null);
    assert.strictEqual(n1.closed, false);
    assert.ok(/打卡审核通过后/.test(n1.deadlineText), n1.deadlineText);
    assert.strictEqual(g.pending, null, '没通过的节点不算待判');
  });

  await test('打卡通过后才开始 48 小时：通过的那一刻 + 48 小时', async function () {
    const passed = new Date(Date.now() - 1 * HOUR);
    await memDb.execute(`UPDATE checkin SET status = 'ok', passed_at = ? WHERE flag_id = ? AND day_index = 1`, [passed, fStart]);
    const r = await call(flagsRouter, 'GET', '/my', null, 'o12');
    const w = r.data.list[0].todayWitness;
    assert.ok(w, '通过后应出现见证条');
    assert.strictEqual(w.deadlineAt, passed.getTime() + 48 * HOUR);
    const t = await call(witness, 'GET', '/tasks', null, 'w3');
    const g = (t.data.list || []).filter(function (x) { return x.flagId === fStart; })[0];
    assert.strictEqual(new Date(g.nodes[0].deadlineAt).getTime(), passed.getTime() + 48 * HOUR);
    assert.ok(g.pending && g.pending.index === 1, '通过后才轮到见证席判');
  });

  console.log('\n══════ 结果 ══════');
  console.log('\n> 通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) {
    failures.forEach(function (f) { console.log('  ✗ ' + f.name + ' → ' + f.message); });
    process.exit(1);
  }
  console.log('  ✅ 结算时机 / 转人工审核 / 事后补扣全部符合预期\n');
  process.exit(0);
}

main().catch(function (e) {
  console.error('测试脚本异常：', e);
  process.exit(1);
});

