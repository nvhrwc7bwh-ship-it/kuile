/**
 * 亏了 · 正式上线版 · 事后补扣（人工审核「不通过」，但这一局已经结算完了）
 * ===========================================================================
 * 【什么时候走到这里】
 *   人工审核最多拦住结算 24 小时（services/settleSchedule.js）。
 *   超过 24 小时没处理，这一局会「当作没有作弊」先结算；
 *   之后审核员审完，如果结论是「不通过」，就要补扣 —— 就是这里。
 *
 * 【口径（用户确认 · 2026-12-07）】
 *   ① 先把结算时【实际入账】的信用分撤销（按 credit_log 里这一局的结算流水）；
 *   ② 再按审核结论重新计分：
 *        造假（cheat）    → 作弊 -30
 *        不合规（invalid） → 按普通失败扣（flag_fail_N × 档位系数）
 *   ③ 这一局状态改为「失败」，原因写「事后审核认定作弊 / 不合规」；
 *   ④ 只执行一次（credit_log 里已有 flag_post_review 就不再执行）；
 *   ⑤ 押金不参与（押金开关是关的；已收押金的局以后单独处理）。
 *
 *   审核「通过」的不用管 —— 本来就是按「没作弊」结算的。
 * ===========================================================================
 */
const db = require('../db');
const R = require('../domain/rules');
const logger = require('../logger');
const { newId } = require('../utils');

const EVENT = 'flag_post_review';

/**
 * @param {string} flagId
 * @param {object} p
 * @param {'cheat'|'invalid'} p.nature  审核认定的性质
 * @param {string} [p.checkinId]        被审的那条打卡
 * @returns {Promise<{applied:boolean, skipped?:string, delta?:number, creditDelta?:number}>}
 */
async function applyPostSettleReject(flagId, p) {
  const nature = p && p.nature === 'cheat' ? 'cheat' : 'invalid';
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) return { applied: false, skipped: '局不存在' };
  if (f.status !== 'success' && f.status !== 'failed') {
    return { applied: false, skipped: '这一局不是已结算状态' };
  }

  /* 幂等：只补扣一次 */
  const done = await db.queryOne(
    'SELECT id FROM credit_log WHERE user_id = ? AND flag_id = ? AND event = ?',
    [f.user_id, flagId, EVENT]
  );
  if (done) return { applied: false, skipped: '已经补扣过了' };

  /* 已经是「作弊判负」的局，不用再扣 */
  if (f.status === 'failed' && f.result === 'cheat') {
    return { applied: false, skipped: '已经按作弊判负' };
  }
  /* 已经是失败、审核认定「不合规」：结果等于按普通失败扣，没有变化 */
  if (f.status === 'failed' && nature === 'invalid') {
    await db.execute(
      `UPDATE flag SET result = 'invalid', settle_note = ? WHERE id = ?`,
      ['事后审核认定打卡不合规（这一局本来就已判负）', flagId]
    );
    return { applied: false, skipped: '本来就已判负，只更新原因' };
  }

  /* ① 结算时实际入账的分（成功 +N / 失败 -N）*/
  const logs = await db.query(
    'SELECT id, event, delta FROM credit_log WHERE user_id = ? AND flag_id = ?',
    [f.user_id, flagId]
  );
  const settleEvents = ['flag_success_' + f.period_days, 'flag_fail_' + f.period_days];
  let credited = 0;
  (logs || []).forEach(function (l) {
    if (settleEvents.indexOf(l.event) >= 0) credited += Number(l.delta) || 0;
  });

  /* ② 按审核结论重新计分 */
  const newDelta = nature === 'cheat'
    ? R.CREDIT_EVENTS.flag_cheat.raw
    : R.settleCreditDelta(f.period_days, f.tier || 'T0', false);

  const owner = await db.queryOne('SELECT credit_score FROM user WHERE id = ?', [f.user_id]);
  const cur = Number(owner.credit_score) || 0;
  const next = R.applyCredit(cur, newDelta - credited);
  const actual = next - cur;

  const natureText = nature === 'cheat' ? '作弊' : '不合规';
  const note = '事后审核认定' + natureText + '：撤销结算时的 '
    + (credited > 0 ? '+' : '') + credited + '，改按 ' + newDelta + ' 计';

  await db.execute('UPDATE user SET credit_score = ? WHERE id = ?', [next, f.user_id]);
  await db.execute(
    `INSERT INTO credit_log (id, user_id, flag_id, event, delta, raw_delta, tier_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [newId('cl'), f.user_id, flagId, EVENT, actual, newDelta - credited, f.tier || '', note.slice(0, 200)]
  );

  /* ③ 这一局改成失败 */
  const settleNote = '事后审核认定' + (nature === 'cheat' ? '作弊' : '不合规');
  await db.execute(
    `UPDATE flag SET status = 'failed', result = ?, credit_delta = ?, settle_note = ? WHERE id = ?`,
    [nature === 'cheat' ? 'cheat' : 'invalid', newDelta, settleNote, flagId]
  );
  await db.execute(
    `UPDATE record_card SET outcome = 'failed' WHERE flag_id = ?`,
    [flagId]
  );

  logger.info('事后补扣完成', { flagId, nature, credited, newDelta, actual });
  return { applied: true, delta: actual, creditDelta: newDelta, credited: credited };
}

module.exports = { applyPostSettleReject, EVENT };
