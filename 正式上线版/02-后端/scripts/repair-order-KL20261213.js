/**
 * 一次性修复：订单 KL20261213142344ACD379AD
 * ===========================================================================
 * 背景：微信侧 12-13 22:23 实收 100 元（trade_state=SUCCESS），但回调验签当时失败，
 *   本地订单停在 created，对应局已按失败结算（未扣未退）。
 *   用户是真实用户，决定【全额退回】。
 *
 * 做法（都走已修好的服务，留全痕）：
 *   1. 查微信确认仍是 SUCCESS（不盲改）
 *   2. onPaySuccess 入账（幂等）→ 订单 success、写缴入流水、Flag.deposit_paid=100
 *   3. refundDeposit 全额退 100（source=repair）→ 落退款单、调微信、按回调/查单到账
 *
 * 【怎么跑】在服务器 02-后端 目录：
 *   node scripts/repair-order-KL20261213.js --confirm
 *   不加 --confirm 只做第 1 步（查微信），不动任何数据。
 * ===========================================================================
 */
const db = require('../src/db');
const wechatPay = require('../src/services/wechatPay');
const logger = require('../src/logger');

const OUT_TRADE_NO = 'KL20261213142344ACD379AD';
const CONFIRM = process.argv.includes('--confirm');

async function main() {
  const order = await db.queryOne('SELECT * FROM pay_order WHERE out_trade_no = ?', [OUT_TRADE_NO]);
  if (!order) throw new Error('订单不存在：' + OUT_TRADE_NO);
  console.log('本地订单：', { id: order.id, status: order.status, amount: order.amount, flag_id: order.flag_id });

  const q = await wechatPay.queryOrder(OUT_TRADE_NO);
  console.log('微信查单：', q);
  if (q.tradeState !== 'SUCCESS') {
    console.log('微信侧不是 SUCCESS，终止（不处理）。');
    return;
  }
  if (!CONFIRM) {
    console.log('\n[演练] 已确认微信侧 SUCCESS。加 --confirm 才会入账并全额退款。');
    return;
  }

  const paid = await wechatPay.onPaySuccess({
    outTradeNo: OUT_TRADE_NO,
    transactionId: q.transactionId,
    attach: '',
  });
  console.log('入账结果：', paid);

  const fresh = await db.queryOne('SELECT * FROM pay_order WHERE out_trade_no = ?', [OUT_TRADE_NO]);
  const refundable = Math.round((Number(fresh.amount) - Number(fresh.refund_amount || 0)) * 100) / 100;
  console.log('可退金额：', refundable);
  if (refundable <= 0) { console.log('无可退金额，结束。'); return; }

  const r = await wechatPay.refundDeposit({
    flagId: order.flag_id,
    refundAmount: refundable,
    reason: '系统回调丢失致误判，全额退回',
    source: 'repair',
    sourceRef: OUT_TRADE_NO,
    operator: 'repair-script',
  });
  console.log('退款结果：', r);
  console.log('\n完成。退款到账以微信回调 / 对账任务为准，稍后查 refund_order.status。');
}

main()
  .then(() => db.close())
  .catch((e) => { logger.error('修复脚本失败', { err: e.message }); console.error(e); process.exit(1); });
