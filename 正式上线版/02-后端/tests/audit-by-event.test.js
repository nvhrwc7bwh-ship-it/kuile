/**
 * 亏了 · 正式上线版 · 人工审核「以事件（单条打卡）为单元」专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-07 用户需求：
 *     后台人工审核以【事件（单条打卡）】为审核单元，而非按异议人审核。
 *     · 多条异议指向同一条打卡 → 列表聚合展示各类异议人数、理由、留言
 *     · 审核通过：打卡无异常，流程继续，结果同步给所有异议人、见证人，
 *                 按原规则计分，并通知打卡用户
 *     · 审核不通过：终止该 FLAG（造假 = 作弊判负 -30 / 不合规 = 普通失败），
 *                 结果同步给所有异议人、见证人，按原规则计分，并通知打卡用户
 *
 * 【怎么跑】
 *   node tests/audit-by-event.test.js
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

/* ---- 内存库 + mock 鉴权 ---- */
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

const PERIOD = 30;
const OWNER = 'usr_owner';
const S1 = 'usr_s1';   /* 围观者 */
const S2 = 'usr_s2';   /* 围观者 */
const W1 = 'usr_w1';   /* 见证人（提异议）*/
const W2 = 'usr_w2';   /* 见证人（判通过）*/
const W3 = 'usr_w3';   /* 见证人（判作弊）*/
const W4 = 'usr_w4';   /* 见证人（没表态）*/
const ALL_USERS = [OWNER, S1, S2, W1, W2, W3, W4];

function dayDate(day) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (PERIOD - day));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

async function seedUsers() {
  for (const u of ALL_USERS) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '昵称' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }
}

/** startDay=1 → 今天是第 30 天（节点日）；startDay=16 → 今天是第 15 天（非节点日）*/
async function seedFlag(flagId, startDay) {
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, 70, 68, 70, ?, ?, ?, 'running', 'T2', '[]',
             500, 0, 0.35, 'paid', 5, 5, 0, 2, 0, 0)`,
    [flagId, OWNER, '测试局 ' + flagId, '测试用', PERIOD, dayDate(startDay), dayDate(startDay + PERIOD - 1)]
  );
}

async function seedCheckin(flagId, dayIndex, isNode) {
  const id = 'cki_' + flagId;
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        random_word, note, status, is_node_day, passed_at)
     VALUES (?, ?, ?, ?, ?, 70, 'http://x/p.jpg', '词', '', 'ok', ?, ?)`,
    /* passed_at = 刚刚通过：见证窗口（48 小时）还开着，局不会因为「窗口已关」被立刻结算
     *  （2026-12-07 新结算口径：最后一天通过后，窗口没关 / 还有人没投就要等） */
    [id, flagId, OWNER, dayIndex, dayDate(dayIndex), isNode ? 1 : 0, new Date()]
  );
  return id;
}

async function seedWitness(flagId, userId) {
  await memDb.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status) VALUES (?, ?, ?, 'accepted')`,
    ['fw_' + flagId + '_' + userId, flagId, userId]
  );
}

async function seedVerdict(flagId, node, witnessId, decision) {
  await memDb.execute(
    `INSERT INTO verdict (id, flag_id, node_index, witness_id, decision) VALUES (?, ?, ?, ?, ?)`,
    ['vd_' + flagId + '_' + witnessId, flagId, node, witnessId, decision]
  );
}

/* ---- 路由调用 ---- */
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

async function postObjection(router, flagId, userId, reasonCode, content, type) {
  const req = {
    method: 'POST', url: '/objections', originalUrl: '/objections',
    body: { flagId: flagId, type: type || 'doubt', reasonCode: reasonCode, content: content || '' },
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId, query: {}, params: {}, get: function () { return undefined; },
  };
  const res = { body: null };
  await new Promise(function (resolve, reject) {
    res.json = function (b) { res.body = b; resolve(); return res; };
    router.handle(req, res, function (err) { if (err) reject(err); else resolve(); });
  });
  return res.body;
}

async function tryObjection() {
  try { return { ok: true, res: await postObjection.apply(null, arguments) }; }
  catch (e) { return { ok: false, err: e }; }
}

async function creditOf(uid) {
  const u = await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [uid]);
  return Number(u.credit_score);
}

async function notifsOf(uid, type) {
  const rows = await memDb.query('SELECT * FROM notification WHERE user_id = ?', [uid]);
  return rows.filter(function (n) { return !type || n.type === type; });
}

async function main() {
  console.log('\n══════ 亏了 · 人工审核「以事件（单条打卡）为单元」专项测试 ══════\n');

  await seedUsers();
  const social = makeAsyncAware(require(path.join(root, 'src', 'routes', 'social')));
  const service = require(path.join(root, 'webadmin', 'service'));

  /* ============================================================
   * 场景 A：节点日打卡，多人异议 → 通过
   * ============================================================ */
  console.log('【一、多条异议聚合成一个事件】');
  const FA = 'flg_ev_a';
  await seedFlag(FA, 1);
  const CKA = await seedCheckin(FA, 30, true);
  for (const w of [W1, W2, W3, W4]) await seedWitness(FA, w);
  await seedVerdict(FA, 4, W2, 'pass');
  await seedVerdict(FA, 4, W3, 'cheat');

  await test('异议入库时带上 checkin_id，并以这条打卡入队（一条打卡一行）', async function () {
    assert.ok((await tryObjection(social, FA, S1, 'photo_fake', '像翻拍')).ok);
    assert.ok((await tryObjection(social, FA, S1, 'weight_fake', '同一个人再提一条')).ok);
    assert.ok((await tryObjection(social, FA, S2, 'other', '秤读数被挡住了')).ok);
    assert.ok((await tryObjection(social, FA, W1, 'weight_fake', '体重对不上')).ok);

    const objs = await memDb.query('SELECT checkin_id FROM objection WHERE flag_id = ?', [FA]);
    assert.strictEqual(objs.length, 4);
    objs.forEach(function (o) { assert.strictEqual(o.checkin_id, CKA); });

    const audits = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ?`, [CKA]);
    assert.strictEqual(audits.length, 1, '4 条异议只应有 1 行待审');
    const objAudits = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'objection'`);
    assert.strictEqual(objAudits.length, 0, '不再一条异议一行');
  });

  await test('待审列表：聚合异议人数 / 理由 / 留言 / 见证席判定', async function () {
    const r = await service.listPending({});
    const item = r.list.find(function (x) { return x.bizId === CKA; });
    assert.ok(item, '应该能在待审列表里找到这条打卡');
    assert.strictEqual(item.reason, 'objection');
    const ev = item.content.event;
    assert.ok(ev, '应该带事件聚合');
    assert.strictEqual(ev.total, 3, '3 个人（S1 提了两条只算一人）');
    assert.strictEqual(ev.byRole.supervisor, 2);
    assert.strictEqual(ev.byRole.witness, 1);
    const wf = ev.byReason.find(function (x) { return x.code === 'weight_fake'; });
    const pf = ev.byReason.find(function (x) { return x.code === 'photo_fake'; });
    const ot = ev.byReason.find(function (x) { return x.code === 'other'; });
    assert.strictEqual(wf.count, 2, '体重造假：S1 + W1');
    assert.strictEqual(pf.count, 1);
    assert.strictEqual(ot.count, 1);
    assert.strictEqual(ev.items.length, 4, '4 条留言都要带上');
    assert.ok(ev.items.some(function (x) { return x.content === '秤读数被挡住了'; }));
    assert.strictEqual(ev.suggestedNature, 'cheat');
    assert.strictEqual(ev.witnessVerdicts.length, 2);
    assert.strictEqual(item.content.photoUrl, 'http://x/p.jpg', '要带打卡照片');
  });

  await test('按「异议」类型筛选能筛到；筛「打卡材料」筛不到', async function () {
    const a = await service.listPending({ bizType: 'objection' });
    assert.ok(a.list.some(function (x) { return x.bizId === CKA; }));
    const b = await service.listPending({ bizType: 'checkin' });
    assert.ok(!b.list.some(function (x) { return x.bizId === CKA; }));
  });

  console.log('\n【二、审核通过：打卡无异常，流程继续】');
  const creditBeforeA = {};
  for (const u of ALL_USERS) creditBeforeA[u] = await creditOf(u);

  await test('通过 → 异议全部「不成立」，FLAG 继续，打卡仍是通过', async function () {
    const audit = await memDb.queryOne(`SELECT id FROM audit WHERE biz_id = ? AND status = 'pending'`, [CKA]);
    const r = await service.review({ auditId: audit.id, action: 'approve', note: '照片没问题' });
    assert.strictEqual(r.status, 'approved');
    const objs = await memDb.query('SELECT status FROM objection WHERE flag_id = ?', [FA]);
    objs.forEach(function (o) { assert.strictEqual(o.status, 'rejected'); });
    const f = await memDb.queryOne('SELECT status FROM flag WHERE id = ?', [FA]);
    assert.strictEqual(f.status, 'running', 'FLAG 要继续');
    const ck = await memDb.queryOne('SELECT status FROM checkin WHERE id = ?', [CKA]);
    assert.strictEqual(ck.status, 'ok');
  });

  await test('通过 → 按原规则计分（异议人 -8 / 判通过 +2 / 判作弊但不成立 -8）', async function () {
    assert.strictEqual(await creditOf(S1) - creditBeforeA[S1], -8, '围观者异议不成立 -8（同一人只扣一次）');
    assert.strictEqual(await creditOf(S2) - creditBeforeA[S2], -8);
    assert.strictEqual(await creditOf(W1) - creditBeforeA[W1], -8, '见证人异议不成立 -8');
    assert.strictEqual(await creditOf(W2) - creditBeforeA[W2], 2, '判通过 +2');
    assert.strictEqual(await creditOf(W3) - creditBeforeA[W3], -8, '判作弊不成立 -8');
    assert.strictEqual(await creditOf(W4) - creditBeforeA[W4], 0, '没表态不动');
    assert.strictEqual(await creditOf(OWNER) - creditBeforeA[OWNER], 0, '打卡用户不扣分');
  });

  await test('通过 → 通知打卡用户 + 所有异议人 + 见证人（各一条）', async function () {
    const owner = await notifsOf(OWNER, 'checkin_review');
    assert.strictEqual(owner.length, 1);
    assert.ok(/无异常/.test(owner[0].content), owner[0].content);
    for (const u of [S1, S2, W1, W2, W3, W4]) {
      const n = await notifsOf(u, 'objection_result');
      assert.strictEqual(n.length, 1, u + ' 应收到 1 条审核结果通知');
    }
    const s1 = (await notifsOf(S1, 'objection_result'))[0];
    assert.ok(/-8/.test(s1.content), '通知里要写分值变化：' + s1.content);
  });

  await test('审核记录已定论；再审同一条 → 拒绝（幂等，不重复计分）', async function () {
    const audit = await memDb.queryOne(`SELECT id, status FROM audit WHERE biz_id = ?`, [CKA]);
    assert.strictEqual(audit.status, 'approved');
    let err = null;
    try { await service.review({ auditId: audit.id, action: 'approve' }); } catch (e) { err = e; }
    assert.ok(err, '重复审核应该被拒');
    assert.strictEqual(await creditOf(S1) - creditBeforeA[S1], -8, '没有重复扣分');
  });

  await test('平台已审核过 → 不再接受新异议，并提示', async function () {
    const r = await tryObjection(social, FA, S2, 'photo_fake', '再来一条');
    assert.ok(!r.ok, '审核过的打卡不该再收异议');
    assert.ok(/平台已经审核/.test(r.err.message), r.err.message);
  });

  /* ============================================================
   * 场景 B：节点日 → 不通过（造假）
   * ============================================================ */
  console.log('\n【三、审核不通过（造假）：终止 FLAG，作弊判负】');
  const FB = 'flg_ev_b';
  await seedFlag(FB, 1);
  const CKB = await seedCheckin(FB, 30, true);
  for (const w of [W1, W2, W3, W4]) await seedWitness(FB, w);
  await seedVerdict(FB, 4, W2, 'pass');
  await seedVerdict(FB, 4, W3, 'cheat');
  assert.ok((await tryObjection(social, FB, S1, 'photo_fake', '翻拍')).ok);
  assert.ok((await tryObjection(social, FB, W1, 'weight_fake', '体重造假')).ok);
  /* 信用分下限是 45 —— 把打卡用户先抬到 90，免得被下限截断看不出 -30 */
  await memDb.execute('UPDATE user SET credit_score = ? WHERE id = ?', [90, OWNER]);
  const creditBeforeB = {};
  for (const u of ALL_USERS) creditBeforeB[u] = await creditOf(u);

  await test('不通过(造假) → FLAG 终止：failed + result=cheat，打卡记为不通过', async function () {
    const audit = await memDb.queryOne(`SELECT id FROM audit WHERE biz_id = ? AND status = 'pending'`, [CKB]);
    const r = await service.review({ auditId: audit.id, action: 'reject', nature: 'cheat', note: '确认造假' });
    assert.strictEqual(r.status, 'rejected');
    assert.strictEqual(r.terminated, true);
    const f = await memDb.queryOne('SELECT status, result FROM flag WHERE id = ?', [FB]);
    assert.strictEqual(f.status, 'failed');
    assert.strictEqual(f.result, 'cheat');
    const ck = await memDb.queryOne('SELECT status FROM checkin WHERE id = ?', [CKB]);
    assert.strictEqual(ck.status, 'rejected');
    const objs = await memDb.query('SELECT status FROM objection WHERE flag_id = ?', [FB]);
    objs.forEach(function (o) { assert.strictEqual(o.status, 'upheld', '异议全部成立'); });
  });

  await test('不通过(造假) → 计分：围观者 +1 / 举报见证人 +3 / 判通过 -5 / 判作弊 +3；打卡用户 -30', async function () {
    assert.strictEqual(await creditOf(S1) - creditBeforeB[S1], 1);
    assert.strictEqual(await creditOf(W1) - creditBeforeB[W1], 3);
    assert.strictEqual(await creditOf(W2) - creditBeforeB[W2], -5);
    assert.strictEqual(await creditOf(W3) - creditBeforeB[W3], 3);
    assert.strictEqual(await creditOf(W4) - creditBeforeB[W4], 0);
    assert.strictEqual(await creditOf(OWNER) - creditBeforeB[OWNER], -30, '作弊判负 -30');
  });

  await test('不通过(造假) → 通知打卡用户 + 异议人 + 见证人', async function () {
    const owner = await notifsOf(OWNER, 'checkin_review');
    const mine = owner.filter(function (n) { return n.flag_id === FB; });
    assert.strictEqual(mine.length, 1);
    assert.ok(/造假/.test(mine[0].content) && /终止/.test(mine[0].content), mine[0].content);
    for (const u of [S1, W1, W2, W3, W4]) {
      const n = (await notifsOf(u, 'objection_result')).filter(function (x) { return x.flag_id === FB; });
      assert.strictEqual(n.length, 1, u + ' 应收到通知');
      assert.ok(/终止/.test(n[0].content), n[0].content);
    }
  });

  /* ============================================================
   * 场景 C：非节点日 → 不通过（不合规，非作弊）
   * ============================================================ */
  console.log('\n【四、审核不通过（不合规）：终止判负，但不算作弊】');
  const FC = 'flg_ev_c';
  await seedFlag(FC, 16);   /* 今天是第 15 天，非节点日 */
  const CKC = await seedCheckin(FC, 15, false);
  assert.ok((await tryObjection(social, FC, S1, 'other', '照片不清楚')).ok);
  await memDb.execute('UPDATE user SET credit_score = ? WHERE id = ?', [90, OWNER]);
  const creditBeforeC = { owner: await creditOf(OWNER), s1: await creditOf(S1) };

  await test('系统建议性质：只有「其他」理由 → 不合规', async function () {
    const r = await service.listPending({});
    const item = r.list.find(function (x) { return x.bizId === CKC; });
    assert.strictEqual(item.content.event.suggestedNature, 'invalid');
  });

  await test('不通过(不合规) → result=invalid，信用分按普通失败扣（不是 -30）', async function () {
    const audit = await memDb.queryOne(`SELECT id FROM audit WHERE biz_id = ? AND status = 'pending'`, [CKC]);
    const r = await service.review({ auditId: audit.id, action: 'reject', nature: 'invalid' });
    assert.strictEqual(r.terminated, true);
    const f = await memDb.queryOne('SELECT status, result FROM flag WHERE id = ?', [FC]);
    assert.strictEqual(f.status, 'failed');
    assert.strictEqual(f.result, 'invalid');
    const d = await creditOf(OWNER) - creditBeforeC.owner;
    assert.ok(d < 0 && d > -30, '应是普通失败扣分而不是 -30：' + d);
    assert.strictEqual(await creditOf(S1) - creditBeforeC.s1, 1, '围观者 +1');
  });

  /* ============================================================
   * 场景 D：老数据 & 举报
   * ============================================================ */
  console.log('\n【五、老数据兼容】');

  await test('老异议（没有 checkin_id）→ 自动归并到对应打卡并入队；老的单条异议待审行被并入', async function () {
    const fid = 'flg_ev_d';
    await seedFlag(fid, 1);
    const ck = await seedCheckin(fid, 30, true);
    await memDb.execute(
      `INSERT INTO objection (id, flag_id, user_id, type, reason_code, content, evidence_url, status, created_at)
       VALUES ('obj_legacy1', ?, ?, 'doubt', 'photo_fake', '老数据', '', 'pending', ?)`,
      [fid, S1, new Date()]
    );
    await memDb.execute(
      `INSERT INTO audit (id, biz_type, biz_id, status, review_note, pending_key, reviewer, reviewer_name)
       VALUES ('aud_legacy1', 'objection', 'obj_legacy1', 'pending', '', 'obj_legacy1', 'admin', '管理员')`
    );
    await service.listPending({});
    const o = await memDb.queryOne(`SELECT checkin_id FROM objection WHERE id = 'obj_legacy1'`);
    assert.strictEqual(o.checkin_id, ck, '应回填 checkin_id');
    const ev = await memDb.queryOne(`SELECT id FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending'`, [ck]);
    assert.ok(ev, '应入队到这条打卡');
    const old = await memDb.queryOne(`SELECT id FROM audit WHERE id = 'aud_legacy1'`);
    assert.ok(!old, '老的单条异议待审行应被并入');
  });

  await test('举报（type=report，没有对应打卡）→ 仍走老口径，一条一行，不受影响', async function () {
    const fid = 'flg_ev_e';
    await seedFlag(fid, 1);
    assert.ok((await tryObjection(social, fid, S2, 'other', '举报', 'report')).ok);
    await service.resyncPending({});
    const rows = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'objection' AND status = 'pending'`);
    assert.strictEqual(rows.length, 1);
  });

  console.log('\n════════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed > 0) {
    failures.forEach(function (f) { console.log(`  ✗ ${f.name}\n    ${f.message}`); });
    process.exit(1);
  }
  console.log('✅ 人工审核「以事件为单元」专项测试全部通过\n');
  process.exit(0);
}

main().catch(function (e) {
  console.error('测试崩了：', e && e.stack ? e.stack : e);
  process.exit(1);
});
