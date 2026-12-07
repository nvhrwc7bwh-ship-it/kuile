/* ============================================================================
 * 013 · 人工审核改成「以事件（单条打卡）为单元」
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   原来 audit 是「一条异议一行」—— 同一条打卡被 5 个人提异议，
 *   审核员要审 5 次，而且看的是同一张照片。
 *   现在改成「一条打卡一行」：多条异议聚合在这条打卡下，
 *   审核员看一次照片、判一次，结果同步给所有提异议的人。
 *
 *   做到这一点，必须知道【每条异议指向哪条打卡】——
 *   但 objection 表以前只存 flag_id，没存打卡 ID。
 *   所以这里给 objection 加一列 checkin_id。
 *
 * 【flag.result 再加一个值 invalid】
 *   审核员判「不通过」时要选性质：
 *     · 造假（cheat）   —— 作弊判负，信用分 -30
 *     · 不合规（invalid）—— 终止这一局、判负，但不算作弊，
 *                          信用分按普通失败扣
 *   不加这个值的话，result 写不进去（严格模式直接抛错，非严格模式存成空串）。
 *
 * 【老数据】
 *   checkin_id 为 NULL 的老异议，由后台在「待审列表加载 / 补扫」时
 *   按 flag_id + 提交日期自动回填（见 webadmin/service.js linkObjectionsToCheckins）。
 *
 * 【幂等】用 information_schema 判断列在不在，再决定要不要 ALTER。
 * ========================================================================== */

-- ---- objection.checkin_id ----
SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'objection'
         AND COLUMN_NAME = 'checkin_id'
    ),
    'DO 0',
    'ALTER TABLE `objection`
       ADD COLUMN `checkin_id` VARCHAR(32) NULL DEFAULT NULL
         COMMENT ''这条异议指向的打卡（checkin.id）；举报类为 NULL''
         AFTER `flag_id`,
       ADD KEY `idx_obj_checkin` (`checkin_id`, `status`)'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---- flag.result 增加 invalid ----
ALTER TABLE `flag`
  MODIFY COLUMN `result` ENUM('success','failed','cheat','break','no_data','not_reached','invalid')
  NULL COMMENT '结算结果分类（success达标/cheat作弊/break断卡/no_data缺数据/not_reached未达标/invalid打卡审核不通过）';
