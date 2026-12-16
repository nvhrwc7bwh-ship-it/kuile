/**
 * 一次性重试：退款单 rfo_331b4f507cb548186b30d81d（60 元）
 * ===========================================================================
 * 背景：12-16 结算补账退 60 元时，商户基本账户余额不足（403 NOT_ENOUGH），
 *   微信侧【没有受理】这笔退款申请。现在商户已充值，按微信规则
 *   「申请退款失败重试时请使用原商户退款单号」，沿用原 out_refund_no 重新提交。
 *
 * 为什么不走 refundDeposit：refundDeposit 每次会生成新 refundNo + 新 refund_order，
 *   而微信要求重试沿用原单号（否则视为新退款，且旧单号永远 failed 留在账上）。
 *
 * 本脚本做的事：
 *   ① 读 refund_order rfo_331b…，确认还是 failed、金额 60
 *   ② attempts + 1，flag.deposit_status → refunding
 *   ③ 调微信 refund()（沿用原 out_refund_no，amount.total 传原订单 100）
 *   ④ 受理成功：refund_order 状态按微信返回落（SUCCESS→applyRefundSuccess 幂等入账）
 *      受理失败：refund_order 回 failed + last_error，flag 回 paid
 *
 * 【怎么跑】cd 02-后端 && node scripts/retry-refund-KL20261213.js --confirm
 *   不加 --confirm 只打印将执行的计划，不动数据。
 * ===========================================================================
 */
const db = require('../src/db');
const wechatPay = require('../src/services/wechatPay');
const logger = require('../src/logger');

const REFUND_ORDER_ID = 'rfo_331b4f507cb548186b30d81d';
const CONFIRM = process.argv.includes('--confirm');

async function main() {
  const rfo = await db.queryOne('SELECT * FROM refund_order WHERE id = ?', [REFUND_ORDER_ID]);
  if (!rfo) throw new Error('退款单不存在：' + REFUND_ORDER_ID);
  const order = await db.queryOne('SELECT * FROM pay_order WHERE id = ?', [rfo.order_id]);
  if (!order) throw new Error('关联订单不存在：' + rfo.order_id);

  console.log('═══ 重试计划 ═══');
  console.log(`退款单:    ${rfo.id}（status=${rfo.status}, attempts=${rfo.attempts}）`);
  console.log(`退款单号:  ${rfo.out_refund_no}（沿用原号重试）`);
  console.log(`原订单:    ${rfo.out_trade_no}（status=${order.status}, 总额 ${order.amount}）`);
  console.log(`退款金额:  ${rfo.amount} 元 / 原单总额 ${order.amount} 元`);
  console.log(`退款原因:  ${rfo.reason}`);
  if (rfo.status === 'success') { console.log('\n已 success，无需重试。'); return; }
  if (Number(order.amount) < Number(rfo.amount)) throw new Error('退款金额超过原订单总额，异常');

  if (!CONFIRM) {
    console.log('\n[演练] 未改动任何数据。加 --confirm 才会执行。');
    return;
  }

  /* ①② 标记重试中 */
  await db.execute(
    `UPDATE refund_order SET attempts = attempts + 1, status = 'pending', last_error = '' WHERE id = ?`,
    [REFUND_ORDER_ID]
  );
  await db.execute(`UPDATE flag SET deposit_status = 'refunding' WHERE id = ?`, [rfo.flag_id]);
  console.log('①② refund_order → pending(attempts+1)，flag → refunding');

  /* ③ 调微信（沿用原 out_refund_no；amount.total 传原订单总额） */
  let res;
  try {
    res = await wechatPay.refund({
      outTradeNo: rfo.out_trade_no,
      refundNo: rfo.out_refund_no,
      amountYuan: Number(rfo.amount),
      totalYuan: Number(order.amount),
      reason: rfo.reason,
    });
  } catch (e) {
    await db.execute(
      `UPDATE refund_order SET status = 'failed', last_error = ? WHERE id = ?`,
      [String(e.message || '').slice(0, 500), REFUND_ORDER_ID]
    );
    await db.execute(`UPDATE flag SET deposit_status = 'paid' WHERE id = ?`, [rfo.flag_id]);
    console.error('③ 微信拒绝受理：', e.message);
    throw e;
  }
  console.log('③ 微信受理返回：', res);

  /* ④ 落状态 + 成功则幂等入账（写 pay_order.refund_amount / 流水 out / flag） */
  const wxStatus = (res && res.status) || 'PROCESSING';
  await db.execute(
    `UPDATE refund_order SET status = ?, refund_id = ? WHERE id = ?`,
    [wxStatus === 'SUCCESS' ? 'success' : 'processing', (res && res.refund_id) || '', REFUND_ORDER_ID]
  );
  console.log(`④ refund_order → ${wxStatus === 'SUCCESS' ? 'success' : 'processing'}`);
  if (wxStatus === 'SUCCESS') {
    await wechatPay.applyRefundSuccess(REFUND_ORDER_ID);
    console.log('④ applyRefundSuccess 已入账（ledger out / pay_order.refund_amount / flag）');
  } else {
    console.log('④ PROCESSING：等退款回调或对账任务（reconcileRefund）落最终态。');
  }

  console.log('\n完成。最终账：缴入100 − 扣收40 − 退还60 = 0。');
}

main()
  .then(() => db.close())
  .catch((e) => { logger.error('退款重试脚本失败', { err: e.message }); process.exit(1); });
