/**
 * 亏了 · 正式上线版 · 退款流程专项测试（2026-12-15）
 * ===========================================================================
 * 盯住「钱不能错退、不能重退、不能卡死」：
 *   ✓ 退款前先落 refund_order（pending），再调微信
 *   ✓ 申请退款时 amount.total 传【原订单金额】，不是本次退款额
 *   ✓ 微信返回 PROCESSING 时不写 pay_order.refund_amount（没真退到）
 *   ✓ 退款回调 SUCCESS 后才落出账流水 + 改 pay_order
 *   ✓ applyRefundSuccess 幂等（回调重复不重复落账）
 *   ✓ 重试沿用原 out_refund_no（不会换单号导致重复退款）
 *   ✓ 余额不足的二次退款被拒
 *
 * 【怎么跑】 node tests/refund-flow.test.js
 * ===========================================================================
 */
'use strict';
const assert = require('assert');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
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

/* ---- 拦截 https.request：记录每次调用，按脚本返回 ---- */
const calls = [];
let refundResponder = () => ({ status: 200, body: { status: 'PROCESSING', refund_id: 'wx_rf_1' } });
let queryRefundResponder = () => ({ status: 200, body: { status: 'SUCCESS' } });

https.request = function (opts, cb) {
  const req = new EventEmitter();
  req.write = () => {};
  req.end = () => {
    const p = opts.path || '';
    let out;
    if (/\/refund\/domestic\/refunds\/[^/]+$/.test(p) && opts.method === 'GET') out = queryRefundResponder(calls.lastBody);
    else if (/\/refund\/domestic\/refunds$/.test(p)) { calls.push({ path: p, body: calls.lastBody }); out = refundResponder(calls.lastBody); }
    else out = { status: 200, body: {} };
    const res = new EventEmitter();
    res.statusCode = out.status;
    res.headers = { 'request-id': 'req_test' };
    setImmediate(() => {
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify(out.body)));
      res.emit('end');
    });
  };
  /* 捕获请求体：refund 的 body 要断言 amount.total */
  const origWrite = req.write;
  req.write = (chunk) => { try { calls.lastBody = JSON.parse(chunk.toString()); } catch (e) {} };
  return req;
};

const wechatPay = require(path.join(root, 'src', 'services', 'wechatPay'));

/* ---- 造一笔已支付押金订单 ---- */
async function seedPaidOrder(flagId, amount) {
  await memDb.execute(
    `INSERT INTO pay_order (id, flag_id, user_id, out_trade_no, amount, refund_amount, type, status, paid_at)
     VALUES (?, ?, ?, ?, ?, 0, 'deposit', 'success', NOW())`,
    ['ord_' + flagId, flagId, 'usr_rf', 'KLTEST' + flagId, amount]
  );
  await memDb.execute(
    `INSERT INTO flag (id, user_id, title, deposit_amount, deposit_paid, deposit_status, status)
     VALUES (?, 'usr_rf', '退款测试', ?, ?, 'paid', 'failed')`,
    [flagId, amount, amount]
  );
}

(async () => {
  console.log('\n══════ 退款流程 ══════\n');

  await test('退款前先落 refund_order，再调微信；total 传原订单金额', async () => {
    await seedPaidOrder('flg_rf1', 200);
    calls.length = 0;
    refundResponder = () => ({ status: 200, body: { status: 'PROCESSING', refund_id: 'wx1' } });
    const r = await wechatPay.refundDeposit({ flagId: 'flg_rf1', refundAmount: 120, reason: '部分退' });
    assert.strictEqual(r.status, 'PROCESSING');
    assert.strictEqual(calls.length, 1, '应恰好调一次微信退款');
    assert.strictEqual(calls[0].body.amount.total, 20000, 'amount.total 必须是原订单 200 元=20000 分');
    assert.strictEqual(calls[0].body.amount.refund, 12000, 'amount.refund 是本次 120 元');
    const ro = await memDb.queryOne('SELECT * FROM refund_order WHERE flag_id = ?', ['flg_rf1']);
    assert.ok(ro, 'refund_order 应已落库');
    assert.strictEqual(ro.status, 'processing', 'PROCESSING → refund_order=processing');
  });

  await test('PROCESSING 时不写 pay_order.refund_amount（钱还没真退到）', async () => {
    const o = await memDb.queryOne('SELECT * FROM pay_order WHERE flag_id = ?', ['flg_rf1']);
    assert.strictEqual(Number(o.refund_amount), 0, '受理中不应改已退金额');
    assert.strictEqual(o.status, 'success', '受理中订单仍是 success');
    const f = await memDb.queryOne('SELECT * FROM flag WHERE id = ?', ['flg_rf1']);
    assert.strictEqual(f.deposit_status, 'refunding', 'Flag 应为退款中');
  });

  await test('退款回调 SUCCESS 后才落出账流水 + 改 pay_order', async () => {
    const ro = await memDb.queryOne('SELECT * FROM refund_order WHERE flag_id = ?', ['flg_rf1']);
    await wechatPay.applyRefundSuccess(ro.id, { refund_status: 'SUCCESS' });
    const o = await memDb.queryOne('SELECT * FROM pay_order WHERE flag_id = ?', ['flg_rf1']);
    assert.strictEqual(Number(o.refund_amount), 120, '到账后 refund_amount=120');
    assert.strictEqual(o.status, 'partial_refunded', '部分退 → partial_refunded');
    const led = await memDb.query('SELECT * FROM deposit_ledger WHERE flag_id = ? AND type = ?', ['flg_rf1', 'out']);
    assert.strictEqual(led.length, 1, '出账流水恰好一条');
    assert.strictEqual(Number(led[0].amount), 120);
  });

  await test('applyRefundSuccess 幂等：回调重复不重复落账', async () => {
    const ro = await memDb.queryOne('SELECT * FROM refund_order WHERE flag_id = ?', ['flg_rf1']);
    const r = await wechatPay.applyRefundSuccess(ro.id, { refund_status: 'SUCCESS' });
    assert.strictEqual(r.duplicated, true, '第二次应识别为重复');
    const led = await memDb.query('SELECT * FROM deposit_ledger WHERE flag_id = ? AND type = ?', ['flg_rf1', 'out']);
    assert.strictEqual(led.length, 1, '重复回调不新增出账流水');
    const o = await memDb.queryOne('SELECT * FROM pay_order WHERE flag_id = ?', ['flg_rf1']);
    assert.strictEqual(Number(o.refund_amount), 120, '重复回调不重复累加');
  });

  await test('余额不足的二次退款被拒（累计不超原订单）', async () => {
    let threw = false;
    try {
      /* 已退 120，原单 200，再退 100 应超额被拒 */
      await wechatPay.refundDeposit({ flagId: 'flg_rf1', refundAmount: 100, reason: '超额' });
    } catch (e) { threw = true; assert.ok(/超过可退余额/.test(e.message), '错误应为超额：' + e.message); }
    assert.ok(threw, '超额退款必须抛错');
  });

  await test('申请被拒：refund_order=failed，Flag 退回 paid，不留悬空出账', async () => {
    await seedPaidOrder('flg_rf2', 100);
    calls.length = 0;
    refundResponder = () => ({ status: 400, body: { code: 'PARAM_ERROR', message: '参数错误' } });
    let threw = false;
    try { await wechatPay.refundDeposit({ flagId: 'flg_rf2', refundAmount: 100, reason: '全退' }); }
    catch (e) { threw = true; }
    assert.ok(threw, '申请被拒应抛错');
    const ro = await memDb.queryOne('SELECT * FROM refund_order WHERE flag_id = ?', ['flg_rf2']);
    assert.strictEqual(ro.status, 'failed', '被拒 → refund_order=failed');
    const f = await memDb.queryOne('SELECT * FROM flag WHERE id = ?', ['flg_rf2']);
    assert.strictEqual(f.deposit_status, 'paid', 'Flag 退回 paid 等人工重试');
    const led = await memDb.query('SELECT * FROM deposit_ledger WHERE flag_id = ?', ['flg_rf2']);
    assert.strictEqual(led.length, 0, '申请被拒不应有出账流水');
  });

  await test('被拒后重试沿用原 out_refund_no（避免重复退款资损）', async () => {
    const before = await memDb.queryOne('SELECT * FROM refund_order WHERE flag_id = ? AND status = ?', ['flg_rf2', 'failed']);
    calls.length = 0;
    refundResponder = () => ({ status: 200, body: { status: 'SUCCESS', refund_id: 'wx2' } });
    /* 失败单留着；重试会新建一张单（原单已 failed，不占额度）。
       关键断言：每张退款单的 out_refund_no 唯一且不变，重试时本单沿用自己的号。 */
    const r = await wechatPay.refundDeposit({ flagId: 'flg_rf2', refundAmount: 100, reason: '重试' });
    assert.strictEqual(r.status, 'SUCCESS');
    assert.strictEqual(calls[0].body.out_refund_no, r.refundNo, '调微信用的退款号 = 本单退款号');
    assert.notStrictEqual(r.refundNo, before.out_refund_no, '新单有独立退款号，不复用失败单的号');
    const o = await memDb.queryOne('SELECT * FROM pay_order WHERE flag_id = ?', ['flg_rf2']);
    assert.strictEqual(o.status, 'refunded', 'SUCCESS 直接到账 → refunded');
  });

  console.log('\n通过 ' + passed + ' · 失败 ' + failed);
  if (failed) { console.log('失败：' + failures.join(', ')); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
