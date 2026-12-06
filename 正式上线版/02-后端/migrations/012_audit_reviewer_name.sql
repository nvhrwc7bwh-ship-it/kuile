/* ============================================================================
 * 012 · 审核记录补「审核人姓名」
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   audit 表原来只有 reviewer 一列，存的是 'admin' —— 那是【ID】。
 *   后台「审核历史」列表要同时显示【审核人 ID】和【审核人姓名】，
 *   只有一个 ID 是不够的（ID 是给排查用的，姓名是给人看的）。
 *
 * 【为什么不复用 reviewer 存姓名】
 *   reviewer 这一列已经有历史数据（'admin'），
 *   把它改成「姓名」会让老记录的语义变得不一致
 *   （有的存 ID、有的存姓名），而且没法区分「ID=admin、姓名=管理员」。
 *   —— 所以新加一列 reviewer_name，语义清晰、不动老数据。
 *
 * 【幂等】
 *   用 information_schema 先判断列在不在，不在才 ALTER。
 *   —— 这样这个文件在【已经跑过一次的库】上再跑也不会报错。
 *     （migrate.js 自己也会按文件名去重，但线上手动执行时更稳。）
 *
 * 【执行方式】
 *   cd 02-后端 && npm run migrate
 *   （migrate.js 按文件名记录已执行过的迁移，不会重复跑。）
 * ========================================================================== */

-- ---- audit.reviewer_name：审核人姓名（展示用）----
-- 列已存在 → DO 0（什么都不做）；不存在 → 加列
SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'audit'
         AND COLUMN_NAME = 'reviewer_name'
    ),
    'DO 0',
    'ALTER TABLE `audit`
       ADD COLUMN `reviewer_name` VARCHAR(64) NOT NULL DEFAULT ''''
         COMMENT ''审核人姓名（展示用；reviewer 列存审核人 ID）''
         AFTER `reviewer`'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
