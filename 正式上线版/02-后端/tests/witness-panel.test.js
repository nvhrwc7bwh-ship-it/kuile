/**
 * 亏了 · 正式上线版 · 网页后台「见证」弹窗专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-07 用户需求（内测账号页面 · 见证列）：
 *     · 弹窗只用于【测试账号】，后台不能对正式用户执行这类操作
 *     · 测试账号建局后：可发起招募、发起见证邀请；邀请清单 = 全部用户
 *     · 可接受 / 拒绝所有见证申请（测试账号的、正式用户的）
 *     · 到达见证节点：判定（通过 / 存疑 / 作弊），存疑和作弊转人工审核
 *     · 展示「本节点应证总人数 / 已完成见证人数」
 *     · 多名见证人依次见证：一人判完后，窗口没结束，其余测试账号仍可判
 *
 * 【怎么跑】
 *   node tests/witness-panel.test.js
 * ===========================================================================
 */
'use strict';

const assert = require('assert');
const path = require('path');
const http = require('http');
const express = require('express');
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

async function rejects(fn, re, label) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err, (label || '') + ' 应该报错但没报');
  if (re) assert.ok(re.test(err.message), (label || '') + ' 报错内容不对：' + err.message);
  return err;
}

/* ---- 内存库 + mock 鉴权（token 就是 userId）---- */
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
      req.userId = String(req.headers.authorization || '').replace('Bearer ', '');
      req.user = { user_id: req.userId };
      next();
    },
    optionalAuth: function (req, res, next) { next(); },
    issueToken: async function (uid) { return { token: uid, expiresAt: new Date() }; },
    resolveUser: async function () { return {}; },
    code2Openid: async function () { return { openid: 'ox' }; },
  },
};

const PERIOD = 30;
const OWNER = 'usr_test_01';
const T2 = 'usr_test_02';
const T3 = 'usr_test_03';
const T4 = 'usr_test_04';
const REAL1 = 'usr_real_1';   /* 被邀请的正式用户 */
const REAL2 = 'usr_real_2';   /* 来报名的正式用户 */
const REAL3 = 'usr_real_3';   /* 来报名、会被拒绝的正式用户 */
const TESTERS = [OWNER, T2, T3, T4];
const REALS = [REAL1, REAL2, REAL3];

/* 跟业务一致：日期按 UTC 字符串算（utils.todayStr / addDays）*/
function dayDate(day) {
  const u = require(path.join(root, 'src', 'utils'));
  return u.addDays(u.todayStr(), -(PERIOD - day));
}

async function seedUsers() {
  for (const u of TESTERS) {
    const no = u.replace('usr_test_', '');
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created, user_type)
       VALUES (?, ?, ?, '', 90, 0, 'test')`,
      [u, 'test_openid_' + no, '测试' + no + '号']
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
    await memDb.execute(
      `INSERT INTO test_account (id, user_id, account_no, nickname) VALUES (?, ?, ?, ?)`,
      ['ta_' + no, u, no, '测试' + no + '号']
    );
  }
  for (const u of REALS) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created, user_type)
       VALUES (?, ?, ?, '', 90, 0, 'real')`,
      [u, 'ox_' + u, '正式' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }
}

async function seedFlag(flagId, status, startDay) {
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, 70, 68, 70, ?, ?, ?, ?, 'T2', '[]',
             500, 0, 0.35, 'paid', 5, 5, 0, 2, 0, 0)`,
    [flagId, OWNER, '见证弹窗测试局', '测试用', PERIOD, dayDate(startDay), dayDate(startDay + PERIOD - 1), status]
  );
}

async function creditOf(uid) {
  const u = await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [uid]);
  return Number(u.credit_score);
}

/* ---- 起一个真 HTTP 服务，让 devtool.callApi 能打到 /api/witness/* ---- */
function startServer() {
  const { fail } = require(path.join(root, 'src', 'utils'));
  const app = express();
  app.use(express.json());
  app.use('/api/witness', require(path.join(root, 'src', 'routes', 'witness')));
  app.use(function (err, req, res, next) {
    res.status(400).json(fail(err.code || 500, err.message));
  });
  return new Promise(function (resolve) {
    const srv = http.createServer(app).listen(0, '127.0.0.1', function () {
      process.env.DEVTOOL_TARGET_PORT = String(srv.address().port);
      resolve(srv);
    });
  });
}

async function main() {
  console.log('\n══════ 亏了 · 网页后台「见证」弹窗专项测试 ══════\n');

  await seedUsers();
  const srv = await startServer();
  const panel = require(path.join(root, 'webadmin', 'witnessPanel'));
  const service = require(path.join(root, 'webadmin', 'service'));
  const FL = 'flg_panel_1';

  await seedFlag(FL, 'prep', 1);

  /* ============================================================
   * 一、只能操作测试账号
   * ============================================================ */
  console.log('【一、硬边界：只能操作测试账号】');

  await test('正式用户的 id / 不存在的编号 → 打不开弹窗', async function () {
    await rejects(function () { return panel.getPanel(REAL1); }, /只能操作测试账号/, '正式用户 id');
    await rejects(function () { return panel.getPanel('99'); }, /只能操作测试账号/, '不存在的编号');
  });

  await test('正式用户不能被后台代为回应邀请 / 判定', async function () {
    await rejects(function () { return panel.respondInvite({ accountNo: REAL1, flagId: FL, accept: true }); }, /只能操作测试账号/);
    await rejects(function () {
      return panel.verdict({ accountNo: REAL1, flagId: FL, nodeIndex: 1, decision: 'pass' });
    }, /只能操作测试账号/);
  });

  await test('不是自己的局 → 不能替别人招募 / 邀请', async function () {
    await rejects(function () { return panel.recruitOpen({ accountNo: '02', flagId: FL }); }, /不是测试账号/);
    await rejects(function () {
      return panel.invite({ accountNo: '02', flagId: FL, userIds: [REAL1] });
    }, /不是测试账号/);
  });

  /* ============================================================
   * 二、招募 / 邀请 / 申请
   * ============================================================ */
  console.log('\n【二、发起招募、发起邀请、处理申请】');

  await test('弹窗数据：发起人能看到自己的局，筹备期可招募 / 邀请', async function () {
    const d = await panel.getPanel('01');
    assert.ok(d.myFlag, '应该有我的局');
    assert.strictEqual(d.myFlag.flagId, FL);
    assert.strictEqual(d.myFlag.canRecruit, true);
    assert.strictEqual(d.myFlag.canInvite, true);
    assert.strictEqual(d.myFlag.nodes.length, 4);
    assert.strictEqual(d.myFlag.nodes[0].shouldTotal, 0);
  });

  await test('发起招募；重复发起被拒', async function () {
    await panel.recruitOpen({ accountNo: '01', flagId: FL });
    const rec = await memDb.queryOne(`SELECT * FROM recruit WHERE flag_id = ? AND status = 'open'`, [FL]);
    assert.ok(rec);
    assert.strictEqual(rec.publisher_id, OWNER);
    await rejects(function () { return panel.recruitOpen({ accountNo: '01', flagId: FL }); }, /已经在招募/);
  });

  await test('邀请候选 = 全部用户（测试 + 正式），不含自己，带标签', async function () {
    const r = await panel.candidates({ accountNo: '01', flagId: FL });
    const ids = r.list.map(function (u) { return u.userId; });
    assert.ok(ids.indexOf(OWNER) < 0, '不含自己');
    [T2, T3, T4, REAL1, REAL2, REAL3].forEach(function (u) { assert.ok(ids.indexOf(u) >= 0, '缺 ' + u); });
    assert.strictEqual(r.list.find(function (u) { return u.userId === T2; }).isTest, true);
    assert.strictEqual(r.list.find(function (u) { return u.userId === REAL1; }).isTest, false);
    assert.strictEqual(r.list[0].isTest, true, '测试账号排在前面');
  });

  await test('发起邀请：测试 + 正式一起邀；重复邀请不重复入库', async function () {
    const r = await panel.invite({ accountNo: '01', flagId: FL, userIds: [T2, T3, REAL1] });
    assert.strictEqual(r.invited, 3);
    const again = await panel.invite({ accountNo: '01', flagId: FL, userIds: [T2, REAL1] });
    assert.strictEqual(again.invited, 0);
    const rows = await memDb.query('SELECT * FROM flag_witness WHERE flag_id = ?', [FL]);
    assert.strictEqual(rows.length, 3);
    const ntf = await memDb.query(`SELECT * FROM notification WHERE user_id = ? AND type = 'witness_invite'`, [REAL1]);
    assert.strictEqual(ntf.length, 1, '正式用户会收到邀请通知');
    await rejects(function () { return panel.invite({ accountNo: '01', flagId: FL, userIds: [] }); }, /选择/);
  });

  await test('测试账号回应邀请：02 接受、03 接受；正式用户 REAL1 只能自己回应（保持待回应）', async function () {
    await panel.respondInvite({ accountNo: '02', flagId: FL, accept: true });
    const d3 = await panel.getPanel('03');
    assert.strictEqual(d3.invites.length, 1, '03 号应能看到收到的邀请');
    assert.strictEqual(d3.invites[0].canRespond, true);
    await panel.respondInvite({ accountNo: '03', flagId: FL, accept: true });
    const fw = await memDb.queryOne('SELECT status FROM flag_witness WHERE flag_id = ? AND user_id = ?', [FL, REAL1]);
    assert.strictEqual(fw.status, 'invited');
    const d = await panel.getPanel('01');
    assert.strictEqual(d.myFlag.acceptedCount, 2);
    const row = d.myFlag.roster.find(function (w) { return w.userId === REAL1; });
    assert.strictEqual(row.isTest, false);
    assert.strictEqual(row.status, 'invited');
  });

  await test('拒绝邀请：04 先被邀请再拒绝', async function () {
    await panel.invite({ accountNo: '01', flagId: FL, userIds: [T4] });
    await panel.respondInvite({ accountNo: '04', flagId: FL, accept: false });
    const fw = await memDb.queryOne('SELECT status FROM flag_witness WHERE flag_id = ? AND user_id = ?', [FL, T4]);
    assert.strictEqual(fw.status, 'declined');
  });

  await test('正式用户报名 → 发起人在弹窗里接受 / 拒绝', async function () {
    const rec = await memDb.queryOne(`SELECT id FROM recruit WHERE flag_id = ?`, [FL]);
    for (const u of [REAL2, REAL3]) {
      await memDb.execute(
        `INSERT INTO recruit_applicant (id, recruit_id, user_id, status) VALUES (?, ?, ?, 'applied')`,
        ['ra_' + u, rec.id, u]
      );
    }
    const d = await panel.getPanel('01');
    assert.strictEqual(d.myFlag.applicants.length, 2);
    assert.strictEqual(d.myFlag.applicants[0].isTest, false);

    await panel.handleApplicant({ accountNo: '01', flagId: FL, userId: REAL2, action: 'accept' });
    await panel.handleApplicant({ accountNo: '01', flagId: FL, userId: REAL3, action: 'decline' });
    const a2 = await memDb.queryOne('SELECT status FROM recruit_applicant WHERE user_id = ?', [REAL2]);
    const a3 = await memDb.queryOne('SELECT status FROM recruit_applicant WHERE user_id = ?', [REAL3]);
    assert.strictEqual(a2.status, 'accepted');
    assert.strictEqual(a3.status, 'declined');
    const fw = await memDb.queryOne('SELECT status FROM flag_witness WHERE flag_id = ? AND user_id = ?', [FL, REAL2]);
    assert.strictEqual(fw.status, 'accepted');
    await rejects(function () {
      return panel.handleApplicant({ accountNo: '01', flagId: FL, userId: REAL2, action: 'bogus' });
    }, /accept 或 decline/);
  });

  await test('「招募中的 FLAG」：别人能看到这一局并可申请；发起人自己看不到自己的局；已是见证席的不再可申请', async function () {
    const mine = await panel.listRecruiting('01');
    assert.strictEqual(mine.list.filter(function (x) { return x.flagId === FL; }).length, 0, '不含自己的局');

    const l4 = await panel.listRecruiting('04');
    const row4 = l4.list.find(function (x) { return x.flagId === FL; });
    assert.ok(row4, '04 号应该能看到正在招募的这一局');
    assert.strictEqual(row4.canApply, true);
    assert.strictEqual(row4.witnessMax, 10);

    const l2 = await panel.listRecruiting('02');
    const row2 = l2.list.find(function (x) { return x.flagId === FL; });
    assert.strictEqual(row2.canApply, false, '02 已经是这一局的见证席');
    assert.strictEqual(row2.myStatus, 'accepted');
  });

  /* ============================================================
   * 三、节点判定 + 人数统计 + 多人依次见证
   * ============================================================ */
  console.log('\n【三、节点判定、人数统计、多人依次见证】');

  /* 再拉 04 进来（先重新邀请不行——declined 的不能再邀；直接塞一个已接受的见证席）*/
  await memDb.execute(`UPDATE flag_witness SET status = 'accepted' WHERE flag_id = ? AND user_id = ?`, [FL, T4]);

  /* 局进入进行中，今天是第 30 天（最后一个节点日），打卡刚通过 */
  await memDb.execute(
    `UPDATE flag SET status = 'running', start_date = ?, end_date = ? WHERE id = ?`,
    [dayDate(1), dayDate(PERIOD), FL]
  );
  const CK = 'cki_panel';
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        random_word, note, status, is_node_day, passed_at)
     VALUES (?, ?, ?, 30, ?, 70, 'http://x/p.jpg', '词', '', 'ok', 1, ?)`,
    [CK, FL, OWNER, dayDate(30), new Date()]
  );

  await test('还没到的节点不展示；打卡照片随节点带出（主图 + 多图）', async function () {
    const flagRow = await memDb.queryOne('SELECT * FROM flag WHERE id = ?', [FL]);
    /* 假装这个局明天才开始 → 没有任何节点到了 */
    const future = Object.assign({}, flagRow, {
      start_date: require(path.join(root, 'src', 'utils')).addDays(require(path.join(root, 'src', 'utils')).todayStr(), 1),
    });
    const v = await panel.buildFlagView(future);
    /* 只剩已经有打卡的第 4 个节点；没到、也没打卡的 3 个不展示 */
    assert.deepStrictEqual(v.nodes.map(function (n) { return n.index; }), [4], '没到的节点不展示');

    await memDb.execute(
      `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url) VALUES ('cp1', ?, 2, 'http://x/p2.jpg')`,
      [CK]
    );
    const node = (await panel.getPanel('01')).myFlag.nodes.find(function (n) { return n.index === 4; });
    assert.deepStrictEqual(node.photos, ['http://x/p.jpg', 'http://x/p2.jpg']);
    assert.strictEqual(node.weight, 70);
  });

  await test('统计：本节点应证 4 人（02/03/04 + 正式 REAL2），已完成 0 人；只有测试账号有判定按钮', async function () {
    const d = await panel.getPanel('01');
    const node = d.myFlag.nodes[3];
    assert.strictEqual(node.stateText, '见证中');
    assert.strictEqual(node.shouldTotal, 4);
    assert.strictEqual(node.doneCount, 0);
    const byId = {};
    node.votes.forEach(function (v) { byId[v.userId] = v; });
    assert.strictEqual(byId[T2].canVerdict, true);
    assert.strictEqual(byId[T3].canVerdict, true);
    assert.strictEqual(byId[T4].canVerdict, true);
    assert.strictEqual(byId[REAL2].canVerdict, false, '正式用户不给操作按钮');
    assert.strictEqual(byId[REAL2].isTest, false);
  });

  await test('02 号判通过 → 已完成 1 人；03、04 仍可继续判（多人依次见证）', async function () {
    await panel.verdict({ accountNo: '02', flagId: FL, nodeIndex: 4, decision: 'pass' });
    const node = (await panel.getPanel('01')).myFlag.nodes[3];
    assert.strictEqual(node.shouldTotal, 4);
    assert.strictEqual(node.doneCount, 1);
    const byId = {};
    node.votes.forEach(function (v) { byId[v.userId] = v; });
    assert.strictEqual(byId[T2].decision, 'pass');
    assert.strictEqual(byId[T2].canVerdict, false, '判过的不能再判');
    assert.strictEqual(byId[T3].canVerdict, true, '03 仍可判');
    assert.strictEqual(byId[T4].canVerdict, true, '04 仍可判');
  });

  await test('账号列表「待见证」提示：02 判完后不再提示，03 / 04 仍然提示（别人判过不影响我）', async function () {
    const dt = require(path.join(root, 'devtool', 'service'));
    const list = await dt.listAccounts();
    const by = {};
    list.forEach(function (a) { by[a.accountNo] = a; });
    assert.strictEqual(by['02'].witnessPending, false);
    assert.strictEqual(by['03'].witnessPending, true);
    assert.strictEqual(by['03'].witnessPendingCount, 1);
    assert.strictEqual(by['03'].witnessNodeIndex, 4);
    assert.strictEqual(by['04'].witnessPending, true);
    assert.strictEqual(by['01'].witnessPending, false, '发起人自己的局不用自己见证');
    /* 2026-12-07：「见证」按钮角标 = 待判定节点 + 待回应邀请 + 待审批申请 */
    list.forEach(function (a) {
      assert.strictEqual(
        a.witnessBadge,
        a.witnessPendingCount + a.witnessInviteCount + a.witnessApplicantCount,
        a.accountNo + ' 的角标应是三项之和'
      );
    });
    assert.strictEqual(by['03'].witnessBadge >= 1, true, '03 有待判定节点，角标至少 1');
    assert.strictEqual(by['02'].witnessBadge, by['02'].witnessInviteCount + by['02'].witnessApplicantCount,
      '02 没有待判定节点，角标只剩邀请 / 申请');
  });

  await test('同一个人不能重复判同一节点', async function () {
    await rejects(function () {
      return panel.verdict({ accountNo: '02', flagId: FL, nodeIndex: 4, decision: 'cheat' });
    }, null, '重复判定');
  });

  await test('通过的判定不转人工审核', async function () {
    const a = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ?`, [CK]);
    assert.strictEqual(a.length, 0);
  });

  await test('03 号判作弊 → 已完成 2 人，自动转人工审核（待审 1 行）', async function () {
    const r = await panel.verdict({ accountNo: '03', flagId: FL, nodeIndex: 4, decision: 'cheat', reason: '秤读数对不上' });
    assert.strictEqual(r.toAudit, true);
    const node = (await panel.getPanel('01')).myFlag.nodes[3];
    assert.strictEqual(node.doneCount, 2);
    assert.ok(/待审/.test(node.auditText), node.auditText);
    const a = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending'`, [CK]);
    assert.strictEqual(a.length, 1);
  });

  await test('04 号判存疑 → 已完成 3 人，不会重复入队', async function () {
    await panel.verdict({ accountNo: '04', flagId: FL, nodeIndex: 4, decision: 'doubt' });
    const node = (await panel.getPanel('01')).myFlag.nodes[3];
    assert.strictEqual(node.doneCount, 3);
    const a = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ?`, [CK]);
    assert.strictEqual(a.length, 1, '同一条打卡只有一行待审');
  });

  await test('账号列表「待见证」提示：判完节点 4 后 03/04 已判、没有别的节点 → 都不再提示；别人判过不影响我', async function () {
    const dt = require(path.join(root, 'devtool', 'service'));
    const list = await dt.listAccounts();
    ['02', '03', '04'].forEach(function (no) {
      const a = list.find(function (x) { return x.accountNo === no; });
      assert.strictEqual(a.witnessPending, false, no + ' 号该判的都判完了');
    });
  });

  await test('见证席视角：02 号的「我见证的局」里能看到这个局的统计', async function () {
    const d = await panel.getPanel('02');
    assert.strictEqual(d.asWitness.length, 1);
    const f = d.asWitness[0];
    const n4 = f.nodes.find(function (n) { return n.index === 4; });
    /* 只看自己：看不到其他见证人 / 名册 / 人数统计 */
    assert.strictEqual(n4.mine.decision, 'pass');
    assert.strictEqual(n4.mine.canVerdict, false);
    assert.strictEqual(n4.votes, undefined, '不返回别人的判定');
    assert.strictEqual(n4.shouldTotal, undefined, '不返回人数统计');
    assert.strictEqual(f.roster, undefined, '不返回名册');
    assert.ok(n4.photos.length >= 1, '照片要有');
    assert.strictEqual(n4.auditText, '', '自己判通过，不展示别人触发的人工审核');
    assert.strictEqual(d.myFlag, null, '02 号自己没有局');
  });

  /* ============================================================
   * 四、转人工审核后的处理
   * ============================================================ */
  console.log('\n【四、见证席判作弊 / 存疑 → 人工审核】');

  await test('待审列表里有这条打卡：没有异议人，带见证席判定，建议性质 = 造假', async function () {
    const r = await service.listPending({});
    const item = r.list.find(function (x) { return x.bizId === CK; });
    assert.ok(item, '应在待审列表里');
    assert.ok(item.content.event, '应带事件视图');
    assert.strictEqual(item.content.event.total, 0);
    assert.strictEqual(item.content.event.witnessVerdicts.length, 3);
    assert.strictEqual(item.content.event.suggestedNature, 'cheat');
  });

  await test('补扫：入队丢了也能自动补回来', async function () {
    await memDb.execute(`DELETE FROM audit WHERE biz_id = ?`, [CK]);
    await service.syncObjectionAudits();
    const a = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending'`, [CK]);
    assert.strictEqual(a.length, 1);
  });

  await test('审核通过：打卡无异常，局继续；判通过 +2，判作弊不成立 -8，存疑不计分', async function () {
    const before = {};
    for (const u of [OWNER, T2, T3, T4, REAL2]) before[u] = await creditOf(u);
    const audit = await memDb.queryOne(`SELECT id FROM audit WHERE biz_id = ? AND status = 'pending'`, [CK]);
    const r = await service.review({ auditId: audit.id, action: 'approve', note: '照片没问题' });
    assert.strictEqual(r.status, 'approved');
    const f = await memDb.queryOne('SELECT status FROM flag WHERE id = ?', [FL]);
    assert.strictEqual(f.status, 'running');
    assert.strictEqual(await creditOf(T2) - before[T2], 2);
    assert.strictEqual(await creditOf(T3) - before[T3], -8);
    assert.strictEqual(await creditOf(T4) - before[T4], 0, '存疑不计分');
    assert.strictEqual(await creditOf(REAL2) - before[REAL2], 0, '没表态不动');
    const owner = await memDb.query(`SELECT * FROM notification WHERE user_id = ? AND type = 'checkin_review'`, [OWNER]);
    assert.strictEqual(owner.length, 1);
    assert.ok(/见证人判为存疑\/作弊/.test(owner[0].content), owner[0].content);
  });

  await test('通知里告知结果：判通过 +2、判作弊不成立 -8、判存疑信用分无变化；异议通知写明分数', async function () {
    const ns = require(path.join(root, 'src', 'services', 'notificationService'));
    async function doneBody(uid) {
      const r = await ns.buildNotifs(uid);
      const n = r.all.find(function (x) { return x.type === 'verdict_done' && x.done; });
      assert.ok(n, uid + ' 应有「已判定」通知');
      return n.body;
    }
    assert.ok(/信用分 \+2/.test(await doneBody(T2)), await doneBody(T2));
    assert.ok(/信用分 -8/.test(await doneBody(T3)), await doneBody(T3));
    assert.ok(/信用分无变化/.test(await doneBody(T4)), await doneBody(T4));
    assert.ok(!/待结算/.test(await doneBody(T2)), '审核后不再写「待结算」');
    /* 库里推送的审核结果：每个收件人都写了分数 */
    const t3 = await memDb.query(`SELECT * FROM notification WHERE user_id = ? AND type = 'objection_result'`, [T3]);
    assert.ok(t3.length >= 1 && /信用分 -8/.test(t3[0].content), t3.length ? t3[0].content : '无通知');
    const r2 = await memDb.query(`SELECT * FROM notification WHERE user_id = ? AND type = 'objection_result'`, [REAL2]);
    assert.ok(/信用分无变化/.test(r2[0].content), r2[0].content);
  });

  await test('审核过的打卡，补扫不再重复入队', async function () {
    await service.syncObjectionAudits();
    const a = await memDb.query(`SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending'`, [CK]);
    assert.strictEqual(a.length, 0);
  });

  /* ============================================================
   * 五、窗口 / 名单冻结
   * ============================================================ */
  console.log('\n【五、判定窗口、名单冻结】');

  await test('局已开始 → 不能再招募 / 邀请 / 接受申请，弹窗里这些入口都关了', async function () {
    await rejects(function () { return panel.recruitOpen({ accountNo: '01', flagId: FL }); }, /冻结/);
    await rejects(function () { return panel.invite({ accountNo: '01', flagId: FL, userIds: [REAL3] }); }, /筹备期结束/);
    const d = await panel.getPanel('01');
    assert.strictEqual(d.myFlag.canRecruit, false);
    assert.strictEqual(d.myFlag.canInvite, false);
    assert.strictEqual(d.myFlag.canAccept, false);
  });

  await test('判定窗口（打卡通过后 48 小时）结束 → 不能再判；弹窗里按钮消失', async function () {
    /* 换一个新节点（第 1 个节点），打卡通过时间是 3 天前 */
    const R = require(path.join(root, 'src', 'domain', 'rules'));
    const day1 = R.PERIODS[PERIOD].nodeDays[0];
    await memDb.execute(
      `INSERT INTO checkin
         (id, flag_id, user_id, day_index, check_date, weight, photo_url,
          random_word, note, status, is_node_day, passed_at)
       VALUES (?, ?, ?, ?, ?, 70, 'http://x/p.jpg', '词', '', 'ok', 1, ?)`,
      ['cki_old', FL, OWNER, day1, dayDate(day1), new Date(Date.now() - 3 * 24 * 3600 * 1000)]
    );
    await rejects(function () {
      return panel.verdict({ accountNo: '02', flagId: FL, nodeIndex: 1, decision: 'pass' });
    }, /窗口已经结束/);
    const node = (await panel.getPanel('01')).myFlag.nodes[0];
    assert.strictEqual(node.closed, true);
    assert.strictEqual(node.stateText, '判定窗口已结束');
    node.votes.forEach(function (v) { assert.strictEqual(v.canVerdict, false); });
  });

  await test('节点还没打卡 → 不能判，也不显示按钮', async function () {
    await rejects(function () {
      return panel.verdict({ accountNo: '02', flagId: FL, nodeIndex: 2, decision: 'pass' });
    }, null, '没打卡');
    const node = (await panel.getPanel('01')).myFlag.nodes[1];
    node.votes.forEach(function (v) { assert.strictEqual(v.canVerdict, false); });
  });

  await new Promise(function (r) { srv.close(r); });

  console.log('\n──────────────────────────────────────');
  console.log('  通过 ' + passed + ' · 失败 ' + failed);
  if (failed) {
    failures.forEach(function (f) { console.log('  ✗ ' + f.name + '：' + f.message); });
    process.exit(1);
  }
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
