/* ============================================================================
 * 007 · 通知的「已读状态」要能记住现算类通知
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   通知分两类：
 *
 *   ① 库里存的（有 id，比如 'ntf_xxx'）
 *      已读状态就是 notification.is_read —— 一直都有，没问题。
 *
 *   ② 现算的（没有库里的行，id 是拼出来的）
 *      · 待我判定     id = 'vt_<flagId>_<节点号>'
 *      · 见证席邀请   id = 'iv_<flagWitnessId>'
 *      · 异议待投票   id = ...
 *      这些通知【每次都是现算出来的】，库里根本没有对应的行。
 *
 * 【原来的 bug】
 *   标记已读的接口只 UPDATE notification 表 —— 现算通知不在表里，
 *   所以【怎么点都标不了已读】。
 *   加上现算通知的 unread 是【写死的 true】，
 *   结果就是：只要用户还有一条待判定或没回应的邀请，
 *   未读数就【永远】减不下去。
 *   —— 用户看到的现象是「通知角标一直是 2，不管有没有通知」。
 *
 * 【怎么修】
 *   加一列 read_key，专门记「哪些【业务键】被标成已读了」。
 *   业务键就是 notificationService 里那个 key：
 *     · 'task:<flagId>:<节点号>'   待判定
 *     · 'invite:<flagId>'           见证邀请
 *   标已读时把 key 写进这张表（复用 notification 表，不另建表）。
 *
 * 【为什么复用 notification 表，不新建一张】
 *   · 少一张表 = 少一份迁移风险
 *   · 现有代码已经有 notification.user_id 索引，查起来一样快
 *   · 反正这些"记录行"本来就不出现在通知列表里
 *     （list 只取 cat='plain'，而这批行 cat 留空）
 *
 * 【⚠️ 老数据怎么办】
 *   不用动 —— 这一列是新增的，默认空串。
 *   空串 = 没有任何现算通知被标过已读（跟升级前的行为一致）。
 *
 * 【执行方式】
 *   cd 02-后端 && npm run migrate
 * ========================================================================== */

-- ---- notification.read_key：记录「已读的现算通知业务键」----
-- ⚠️ 用条件执行 —— 万一这列已经存在（重复跑迁移），不要报错中断。
SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'notification'
         AND COLUMN_NAME = 'read_key'
    ),
    'DO 0',
    'ALTER TABLE `notification`
       ADD COLUMN `read_key` VARCHAR(64) NOT NULL DEFAULT ''''
         COMMENT ''已读的现算通知业务键（如 task:flg_x:1）''
         AFTER `is_read`'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---- 索引：按用户查已读过的业务键 ----
SET @sql2 = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'notification'
         AND INDEX_NAME = 'idx_notif_read_key'
    ),
    'DO 0',
    'ALTER TABLE `notification`
       ADD KEY `idx_notif_read_key` (`user_id`, `read_key`)'
  )
);
PREPARE stmt2 FROM @sql2;
EXECUTE stmt2;
DEALLOCATE PREPARE stmt2;
