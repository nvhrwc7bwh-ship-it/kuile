/* ============================================================================
 * 006 · 结算原因分类补全（result ENUM 扩两个值）
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   rules.js 的 judgeOutcome() 会返回 5 种结算原因：
 *     success      达标
 *     cheat        作弊成立
 *     break        断卡超出上限 / 打卡天数不足
 *     no_data      缺少最终体重数据
 *     not_reached  未达到目标体重
 *
 *   但 flag.result 这一列只声明了 4 个值：
 *     ENUM('success','failed','cheat','break')
 *
 *   ⚠️【这是个会真炸的 bug，不是理论问题】
 *     settleFlag() 里写的是：
 *       UPDATE flag SET result = ? ...   ← outcome.reason
 *     当 reason = 'no_data' 或 'not_reached' 时：
 *       · MySQL 非严格模式 → 静默存成 ''（原因丢了，事后查不出来）
 *       · MySQL 严格模式     → 直接抛异常，整个结算事务回滚，
 *                              用户看到的是「服务器开小差了」
 *     而「未达到目标体重」恰恰是【最常见】的失败原因 ——
 *     也就是说最常见的那种失败，结算可能根本写不进去。
 *
 * 【为什么现在才修】
 *   2026-12-04：要在这个页面显示「失败原因 + 失败时间」，
 *   而失败原因是从 result 这一列读的 —— 它不修准，原因就永远显示不出来。
 *
 * 【⚠️ 老数据怎么办】
 *   已经被截断成 '' 的老行（result 为空），加完 ENUM 也回不来了。
 *   —— 所以后端 getFlag 要兜底：result 为空时按 checkedDays / breaks 推断，
 *     不能显示成「未知原因」。
 *
 * 【执行方式】
 *   cd 02-后端 && npm run migrate
 *   （migrate.js 按文件名记录已执行过的迁移，不会重复跑。）
 * ========================================================================== */

ALTER TABLE `flag`
  MODIFY COLUMN `result` ENUM('success','failed','cheat','break','no_data','not_reached')
  NULL COMMENT '结算结果分类（success达标/cheat作弊/break断卡/no_data缺数据/not_reached未达标）';
