/**
 * 一次性补账：订单 KL20261213142344ACD379AD（局 flg_b8d0616384fb47c41b0c95be）
 * ===========================================================================
 * 背景：该局 12-14 断卡判负，但当时实收被回调丢失记为 0，结算未扣未退。
 *   12-16 钱已入账（pay_order success、缴入流水 in 100）。
 *   现在按【代码的结算口径】补记扣收与退款：
 *     · 用户信用分 51 → 受限档（creditTierOf(51)）→ failRate 0.40
 *     · settleDeposit(100, '受限', false) → 扣 40、退 60
 *
 * 本脚本做的事（都要有 audit 记录、用户可见）：
 *   ① 作废错误口径的全额退款单（rfo_6bc…，那是误按 100 退的）
 *   ② deposit_ledger 补一条 deduct 40（扣收 40%）
 *   ③ flag.lost_amount 0 → 40（前台/记录卡据此显示「扣收 40」）
 *   ④ refundDeposit 退 60（source=settle，走正常退款闭环）
 *      —— 若商户余额不足会落 refund_order=failed，充值后重试沿用原单号
 *
 * 【怎么跑】cd 02-后端 && node scripts/settle-deposit-KL20261213.js --confirm
 *   不加 --confirm 只打印将执行的计划，不动数据。
 * ===========================================================================
 */
const db = require('../src/db');
const R = require('../src/domain/rules');
const wechatPay = require('../src/services/wechatPay');
const logger = require('../src/logger');
const { newId } = require('../src/utils');

const FLAG_ID = 'flg_b8d0616384fb47c41b0c95be';
const ORDER_ID = 'ord_eb97629a166a0d7c29f6996a';
const WRONG_REFUND_ID = 'rfo_6bc88a0686a42366cab502c3';
const CONFIRM = process.argv.includes('--confirm');

async function main() {
  const flag = await db.queryOne('SELECT * FROM flag WHERE id = ?', [FLAG_ID]);
  const owner = await db.queryOne('SELECT id, credit_score FROM `user` WHERE id = ?', [flag.user_id]);
  if (!flag || !owner) throw new Error('局或用户不存在');

  const paid = Number(flag.deposit_paid) || 0;
  const tierName = R.creditTierOf(Number(owner.credit_score));
  const dep = R.settleDeposit(paid, tierName, false);

  console.log('═══ 补账计划 ═══');
  console.log(`局:        ${FLAG_ID}（${flag.status}/${flag.result}）`);
  console.log(`实收 paid: ${paid}`);
  console.log(`信用分:    ${owner.credit_score} → 档位 ${tierName}`);
  console.log(`扣收规则:  settleDeposit(${paid}, '${tierName}', 失败)`);
  console.log(`  → 扣收 deduct = ${dep.deduct} 元`);
  console.log(`  → 退还 refund = ${dep.refund} 元`);
  console.log('');
  console.log('将执行：');
  console.log(`  ① 作废错误全额退款单 ${WRONG_REFUND_ID}`);
  console.log(`  ② deposit_ledger 补 deduct ${dep.deduct}（扣收 40%）`);
  console.log(`  ③ flag.lost_amount → ${dep.deduct}`);
  console.log(`  ④ 退 ${dep.refund} 元给用户（refundDeposit，source=settle）`);

  if (!CONFIRM) {
    console.log('\n[演练] 未改动任何数据。加 --confirm 才会执行。');
    return;
  }

  /* ① 作废错误口径的全额退款单 */
  const upd = await db.execute(
    `UPDATE refund_order SET status = 'failed',
        last_error = CONCAT(COALESCE(last_error,''), ' 【作废】口径错误：应为受限档退60扣40，非全额退')
      WHERE id = ? AND status <> 'success'`,
    [WRONG_REFUND_ID]
  );
  console.log(`① 全额退款单作废: affectedRows=${upd.affectedRows}`);

  /* ② 扣收流水（防重复：已有同额 deduct 就跳过） */
  const existDeduct = await db.queryOne(
    `SELECT id FROM deposit_ledger WHERE flag_id = ? AND type = 'deduct' AND amount = ?`,
    [FLAG_ID, dep.deduct]
  );
  if (existDeduct) {
    console.log(`② 扣收流水已存在(${existDeduct.id})，跳过`);
  } else {
    await db.execute(
      `INSERT INTO deposit_ledger (id, flag_id, user_id, type, amount, reason, order_id)
       VALUES (?, ?, ?, 'deduct', ?, ?, ?)`,
      [newId('led'), FLAG_ID, flag.user_id, dep.deduct,
        `断卡判负，按受限档扣收 40%（${tierName}）`, ORDER_ID]
    );
    console.log(`② 扣收流水已补: deduct ${dep.deduct}`);
  }

  /* ③ lost_amount（前台显示「扣收 X 元」） */
  await db.execute(`UPDATE flag SET lost_amount = ? WHERE id = ?`, [dep.deduct, FLAG_ID]);
  console.log(`③ flag.lost_amount = ${dep.deduct}`);

  /* ④ 退 60（走正常退款闭环） */
  const r = await wechatPay.refundDeposit({
    flagId: FLAG_ID,
    refundAmount: dep.refund,
    reason: `断卡判负，扣收 ${dep.deduct} 元，退还 ${dep.refund} 元`,
    source: 'settle',
    sourceRef: ORDER_ID,
    operator: 'settle-script',
  });
  console.log('④ 退款结果:', r);
  console.log('\n完成。退款到账以微信回调 / 对账任务为准；余额不足则充值后重试。');
}

main()
  .then(() => db.close())
  .catch((e) => { logger.error('补账脚本失败', { err: e.message }); console.error(e); process.exit(1); });
