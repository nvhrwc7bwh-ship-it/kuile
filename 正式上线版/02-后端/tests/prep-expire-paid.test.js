/**
 * 亏了 · 正式上线版 · 筹备到期「先查微信再作废」专项测试（2026-12-16）
 * ===========================================================================
 * 起因：KL20261213 —— 用户已付款，回调验签失败导致本地 deposit_paid=0，
 *   筹备期到期时 syncLifecycles 直接作废了这局，钱却在商户号里。
 *
 * 盯住：
 *   ✓ 微信侧 SUCCESS → 先入账，再转进行中，不作废
 *   ✓ 微信侧 NOTPAY  → 关单 + 作废
 *   ✓ 查微信失败     → 本轮跳过，不作废、不转正（下一轮再来）
 *   ✓ 没有进行中订单 → 按原逻辑作废
 *
 * 【怎么跑】 node tests/prep-expire-paid.test.js
 * ===========================================================================
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { makeMemDb } = require('./_memdb');

const root = path.resolve(__dirname, '..');
let passed = 0; let failed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; failures.push(name); console.log('  ✗ ' + name + '\n      ' + e.message); }
}

/* ---- 注入内存库 ---- */
const memDb = makeMemDb();
const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* ---- mock 微信支付：按订单号返回脚本化的结果 ---- */
const wxState = {};          /* outTradeNo → 'SUCCESS' | 'NOTPAY' | 'THROW' */
const calls = { query: [], close: [], paid: [] };
const wpPath = require.resolve(path.join(root, 'src', 'services', 'wechatPay'));
require.cache[wpPath] = {
  id: wpPath, filename: wpPath, loaded: true,
  exports: {
    queryOrder: async function (no) {
      calls.query.push(no);
      if (wxState[no] === 'THROW') throw new Error('微信支付接口超时');
      return { tradeState: wxState[no] || 'NOTPAY', transactionId: 'wx_' + no };
    },
    closeOrder: async function (no) { calls.close.push(no); },
    onPaySuccess: async function ({ outTradeNo }) {
      calls.paid.push(outTradeNo);
      const o = await memDb.queryOne('SELECT * FROM pay_order WHERE out_trade_no = ?', [outTradeNo]);
      await memDb.execute(`UPDATE pay_order SET status = 'success' WHERE id = ?`, [o.id]);
      await memDb.execute(
        `UPDATE flag SET deposit_paid = ?, deposit_status = 'paid' WHERE id = ?`,
        [o.amount, o.flag_id]
      );
      return { ok: true };
    },
  },
};

const flagService = require(path.join(root, 'src', 'services', 'flagService'));

/* ---- 造数据：一局筹备已到期、押金 100 未入账，可选一张进行中的订单 ---- */
let seq = 0;
async function seedFlag({ withOrder, wx }) {
  seq += 1;
  const uid = 'usr_p' + seq;
  const fid = 'flg_p' + seq;
  const no = 'KLTEST' + seq;
  await memDb.execute(
    'INSERT INTO `user` (id, openid, nickname, credit_score, flags_created) VALUES (?, ?, ?, ?, ?)',
    [uid, 'oid_' + seq, '用户' + seq, 70, 1]
  );
  await memDb.execute(
    `INSERT INTO flag (id, user_id, title, status, period_days, deposit_amount, deposit_paid, deposit_status, prep_end_at)
     VALUES (?, ?, ?, 'prep', 7, 100, 0, 'pending', ?)`,
    [fid, uid, '测试局' + seq, new Date(Date.now() - 60 * 1000)]
  );
  if (withOrder) {
    await memDb.execute(
      `INSERT INTO pay_order (id, flag_id, user_id, out_trade_no, amount, status, created_at)
       VALUES (?, ?, ?, ?, 100, 'created', ?)`,
      ['ord_p' + seq, fid, uid, no, new Date()]
    );
    wxState[no] = wx;
  }
  return { fid, no };
}
async function flagRow(fid) {
  return memDb.queryOne('SELECT status, deposit_paid, deposit_status FROM flag WHERE id = ?', [fid]);
}

(async function main() {
  console.log('\n【筹备到期 · 押金未入账】');

  const paid = await seedFlag({ withOrder: true, wx: 'SUCCESS' });
  const notpay = await seedFlag({ withOrder: true, wx: 'NOTPAY' });
  const err = await seedFlag({ withOrder: true, wx: 'THROW' });
  const noOrder = await seedFlag({ withOrder: false });

  await flagService.syncLifecycles();

  await test('微信侧已支付 → 先入账，转进行中，不作废', async () => {
    const f = await flagRow(paid.fid);
    assert.ok(calls.paid.indexOf(paid.no) >= 0, '应调用 onPaySuccess 入账');
    assert.strictEqual(f.status, 'running');
    assert.strictEqual(Number(f.deposit_paid), 100);
    assert.ok(calls.close.indexOf(paid.no) < 0, '已付订单不应被关单');
  });

  await test('微信侧未支付 → 关单 + 作废', async () => {
    const f = await flagRow(notpay.fid);
    assert.ok(calls.close.indexOf(notpay.no) >= 0, '应先关单');
    assert.strictEqual(f.status, 'cancelled');
  });

  await test('查微信失败 → 本轮跳过：既不作废也不转正', async () => {
    const f = await flagRow(err.fid);
    assert.strictEqual(f.status, 'prep');
    assert.ok(calls.close.indexOf(err.no) < 0, '查不到不能关单');
  });

  await test('没有进行中订单 → 按原逻辑作废', async () => {
    const f = await flagRow(noOrder.fid);
    assert.strictEqual(f.status, 'cancelled');
  });

  await test('查微信失败的那局，下一轮微信恢复且已付 → 正常入账转正', async () => {
    wxState[err.no] = 'SUCCESS';
    await flagService.syncLifecycles();
    const f = await flagRow(err.fid);
    assert.strictEqual(f.status, 'running');
    assert.strictEqual(Number(f.deposit_paid), 100);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { console.log('失败：' + failures.join(' / ')); process.exit(1); }
  process.exit(0);
})().catch(function (e) { console.error(e); process.exit(1); });
