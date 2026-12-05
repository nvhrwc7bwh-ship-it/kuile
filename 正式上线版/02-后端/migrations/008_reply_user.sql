/* ============================================================================
 * 008 · 留言的回复要记住「是谁回的」
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   留言半屏改成小红书那种结构之后，每条回复要显示：
 *     · 回复人的头像
 *     · 回复人的名字
 *     · 回复内容
 *     · 回复时间
 *     · 发起人回复时还要标一个「发起人」徽标
 *
 *   但 message 表原来只记了：
 *     reply_content     回复内容
 *     reply_at          回复时间
 *     is_owner_reply    「是不是发起人回的」（一个布尔值）
 *
 *   ——【是谁回的】根本没存。
 *   只有「是/不是发起人」这一个布尔，别的信息全靠前端猜。
 *
 * 【这次加什么】
 *   reply_user_id   回复人 ID（NULL = 迁移前的老回复，查不到人）
 *   reply_nickname  回复人昵称（快照）
 *   reply_avatar    回复人头像 URL（快照）
 *
 * 【为什么存【快照】而不是去 JOIN user 表】
 *   · 跟 message 表里留言人昵称的思路一致 —— 存快照
 *   · 用户改了昵称头像，老留言里显示的还是当时的名字（跟小红书一致）
 *   · 不用二次查询，列表接口直接能返回
 *
 * 【⚠️ 老数据怎么办】
 *   老回复的这三列都是默认值（NULL / ''）——
 *   前端据此降级显示：通用灰头像 + 「某人回复」。
 *   不用回填（回填也回填不出，历史上就没记）。
 *
 * 【执行方式】
 *   cd 02-后端 && npm run migrate
 * ========================================================================== */

-- ---- message.reply_user_id：回复人 ID ----
SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'message'
         AND COLUMN_NAME = 'reply_user_id'
    ),
    'DO 0',
    'ALTER TABLE `message`
       ADD COLUMN `reply_user_id` VARCHAR(32) NULL
         COMMENT ''回复人 ID（NULL = 老回复，不知道是谁回的）''
         AFTER `is_owner_reply`'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---- message.reply_nickname：回复人昵称（快照）----
SET @sql2 = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'message'
         AND COLUMN_NAME = 'reply_nickname'
    ),
    'DO 0',
    'ALTER TABLE `message`
       ADD COLUMN `reply_nickname` VARCHAR(64) NOT NULL DEFAULT ''''
         COMMENT ''回复人昵称（快照）''
         AFTER `reply_user_id`'
  )
);
PREPARE stmt2 FROM @sql2;
EXECUTE stmt2;
DEALLOCATE PREPARE stmt2;

-- ---- message.reply_avatar：回复人头像（快照）----
SET @sql3 = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'message'
         AND COLUMN_NAME = 'reply_avatar'
    ),
    'DO 0',
    'ALTER TABLE `message`
       ADD COLUMN `reply_avatar` VARCHAR(512) NOT NULL DEFAULT ''''
         COMMENT ''回复人头像（快照）''
         AFTER `reply_nickname`'
  )
);
PREPARE stmt3 FROM @sql3;
EXECUTE stmt3;
DEALLOCATE PREPARE stmt3;
