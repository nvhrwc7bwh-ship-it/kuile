/* ============================================================================
 * 014 · 内测账号补「备注」列
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   网页后台「内测账号」页最右边新增一列「备注」，
 *   给内测同学自己记「这个号拿来干嘛」（比如：专门当见证人 / 专门造异议）。
 *   这是后台自己用的字段，【不同步到 user 表，小程序端看不到】。
 *
 * 【幂等】
 *   用 information_schema 先判断列在不在，不在才 ALTER。
 *
 * 【执行方式】
 *   cd 02-后端 && npm run migrate
 * ========================================================================== */

SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'test_account'
         AND COLUMN_NAME = 'remark'
    ),
    'DO 0',
    'ALTER TABLE `test_account`
       ADD COLUMN `remark` VARCHAR(200) NOT NULL DEFAULT ''''
         COMMENT ''后台备注（仅后台可见，不同步到 user 表）''
         AFTER `bio`'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
