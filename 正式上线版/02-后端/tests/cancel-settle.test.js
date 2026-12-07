/**
 * 亏了 · 取消 Flag 按失败结算
 * ===========================================================================
 * 【产品口径 · 2026-12-08】
 *   筹备中 / 进行中可取消；取消 = 失败结算（按 failRate 扣押金 + 扣信用分）；
 *   待结算 / 结算中不可取消；进程收尾。
 *
 * 【怎么跑】 node tests/cancel-settle.test.js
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

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    failures.push({ name: name, message: e.message });
    console.log('  ✗ ' + name + '\n      ' + e.message);
  }
}

const memDb = makeMemDb();
const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

const payCalls = [];
const payPath = require.resolve(path.join(root, 'src', 'services', 'wechatPay'));
require.cache[payPath] = {
  id: payPath, filename: payPath, loaded: true,
  exports: {
    refundDeposit: async function (p) {
      payCalls.push(p);
      return { refundNo: 'rf_test', status: 'SUCCESS', amount: p.refundAmount };
    },
    createPayment: async function () { return {}; },
    queryOrder: async function () { return { tradeState: 'SUCCESS' }; },
  },
};

const flagService = require(path.join(root, 'src', 'services', 'flagService'));
const R = require(path.join(root, 'src', 'domain', 'rules'));

const OWNER = 'usr_cancel_owner';
let seq = 0;

function nextFlagId() {
  seq += 1;
  return 'flg_cancel_' + seq;
}

async function seedUser(credit) {
  await memDb.execute(
    `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
     VALUES (?, ?, ?, '', ?, 1)`,
    [OWNER, 'ox_' + OWNER, '取消测试', credit]
  );
  await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [OWNER]);
}

async function seedFlag(id, status, opt) {
  opt = opt || {};
  const paid = opt.paid != null ? opt.paid : 500;
  const period = opt.periodDays || 30;
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, OWNER, '取消局', '测', 70, 68, 70,
      period, todayStr(), addDays(todayStr(), period - 1), status, opt.tier || 'T2', '[]',
      paid, paid, 0.35, 'paid',
      opt.checkedDays || 0, 0, 0, 2, 0, 0]
  );
}

async function seedLastDayOk(flagId, periodDays) {
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, status, weight, random_word)
     VALUES (?, ?, ?, ?, ?, 'ok', 69, '花开')`,
    ['cki_' + flagId, flagId, OWNER, periodDays, todayStr()]
  );
}

async function main() {
  console.log('\n【取消 Flag · 按失败结算】\n');
  await seedUser(60); /* 普通档 failRate 0.35 */

  await test('筹备期取消：按比例扣押金，不是全额退', async function () {
    payCalls.length = 0;
    const id = nextFlagId();
    await seedFlag(id, 'prep', { paid: 500 });
    const before = await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [OWNER]);
    const r = await flagService.cancelFlag(OWNER, id);
    const expected = R.settleDeposit(500, '普通', false);
    assert.strictEqual(r.deducted, expected.deduct);
    assert.strictEqual(r.refunded, expected.refund);
    assert.strictEqual(payCalls.length, 1);
    assert.strictEqual(payCalls[0].refundAmount, expected.refund);
    assert.ok(String(payCalls[0].reason).indexOf('全额') < 0, '退款原因不该写全额');

    const f = await memDb.queryOne('SELECT * FROM flag WHERE id = ?', [id]);
    assert.strictEqual(f.status, 'cancelled');
    assert.strictEqual(Number(f.lost_amount), expected.deduct);

    const after = await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [OWNER]);
    const delta = R.settleCreditDelta(30, 'T2', false);
    assert.strictEqual(Number(after.credit_score), Number(before.credit_score) + delta);
    assert.ok(delta < 0, '应扣信用分');
  });

  await test('进行中取消：允许，并落 cancelled', async function () {
    payCalls.length = 0;
    const id = nextFlagId();
    await seedFlag(id, 'running', { paid: 200 });
    const r = await flagService.cancelFlag(OWNER, id);
    assert.strictEqual(r.ok, true);
    const f = await memDb.queryOne('SELECT status FROM flag WHERE id = ?', [id]);
    assert.strictEqual(f.status, 'cancelled');
    assert.strictEqual(Number(r.deducted) + Number(r.refunded), 200);
    assert.ok(Number(r.deducted) > 0, '有实收时应扣一部分');
  });

  await test('实收 0：不发起退款，仍记失败信用流水', async function () {
    payCalls.length = 0;
    await memDb.execute('UPDATE user SET credit_score = 70 WHERE id = ?', [OWNER]);
    const id = nextFlagId();
    await seedFlag(id, 'prep', { paid: 0 });
    const before = Number((await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [OWNER])).credit_score);
    const r = await flagService.cancelFlag(OWNER, id);
    assert.strictEqual(r.deducted, 0);
    assert.strictEqual(r.refunded, 0);
    assert.strictEqual(payCalls.length, 0);
    assert.ok(Number(r.creditDelta) < 0);
    const after = Number((await memDb.queryOne('SELECT credit_score FROM user WHERE id = ?', [OWNER])).credit_score);
    assert.strictEqual(after, before + Number(r.creditDelta));
    const logs = await memDb.query(
      'SELECT * FROM credit_log WHERE flag_id = ? AND event LIKE ?',
      [id, 'flag_fail_%']
    );
    assert.strictEqual(logs.length, 1);
  });

  await test('结算中不可取消', async function () {
    const id = nextFlagId();
    await seedFlag(id, 'settling', { paid: 100 });
    let err = null;
    try {
      await flagService.cancelFlag(OWNER, id);
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.ok(/筹备中或进行中|不能取消/.test(err.message), err.message);
  });

  await test('待结算（最后一天已通过）不可取消', async function () {
    const id = nextFlagId();
    await seedFlag(id, 'running', { paid: 100, periodDays: 7 });
    await seedLastDayOk(id, 7);
    let err = null;
    try {
      await flagService.cancelFlag(OWNER, id);
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.ok(/待结算/.test(err.message), err.message);
  });

  await test('助推队列未执行任务标记完成', async function () {
    const id = nextFlagId();
    await seedFlag(id, 'running', { paid: 0 });
    await memDb.execute(
      `INSERT INTO boost_queue (id, flag_id, kind, due_at, done) VALUES (?, ?, 'like', ?, 0)`,
      ['bq_' + id, id, new Date()]
    );
    await flagService.cancelFlag(OWNER, id);
    const q = await memDb.queryOne('SELECT done FROM boost_queue WHERE id = ?', ['bq_' + id]);
    assert.strictEqual(Number(q.done), 1);
  });

  console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败');
  if (failures.length) {
    failures.forEach(function (f) {
      console.log(' - ' + f.name + ': ' + f.message);
    });
    process.exit(1);
  }
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
