/* ============================================================================
 * 002 · 第二阶段字段补齐
 * ---------------------------------------------------------------------------
 * 【为什么要有这一份】
 *   001 是「能跑起来」的最小结构。第二阶段把「我的」「Ta 的主页」「通知」
 *   对齐 demo，这两页需要 001 里没有的字段：
 *
 *   user 表：
 *     · user_code  —— ID号（demo 的「ID：A7K3M9」，注册即固定）
 *     · gender / age / province —— 资料卡的第三行「性别 · 年龄 · 省份」
 *
 *   notification 表：
 *     · icon        —— 通知左侧图标
 *     · cat         —— 分类（plain 普通 / action 要我行动）
 *     · act / act_label —— 右侧动作按钮（如「去判定」「接受」）
 *     · go_page / go_id —— 点击整行的跳转目标
 *     · expired     —— 动作是否已过期（灰态「已过期」）
 *     · dismissed   —— 用户左滑删除（不物理删，留痕）
 *
 * 【为什么 user_code 不加 UNIQUE 索引】
 *   老用户（001 建出来的）这一列全是空串 ''，
 *   加 UNIQUE 会在 ALTER 的瞬间报「Duplicate entry」—— 迁移直接失败。
 *   —— 正确做法：先加普通索引，登录时由后端【按用户唯一】地生成 ID号，
 *      生成时检查唯一性。这样老用户登录一次就有自己的号了。
 *
 * 【幂等】
 *   迁移脚本按文件名记录已执行，重复跑不会重放这一份。
 * ========================================================================== */

ALTER TABLE `user`
  ADD COLUMN `user_code` VARCHAR(16)  NOT NULL DEFAULT '' COMMENT 'ID号（用户可见，注册即固定；登录时按唯一性生成）' AFTER `nickname`,
  ADD COLUMN `gender`     VARCHAR(8)   NOT NULL DEFAULT '保密' COMMENT '性别（保密 / 男 / 女）' AFTER `bio`,
  ADD COLUMN `age`        TINYINT          NULL COMMENT '年龄（可空）' AFTER `gender`,
  ADD COLUMN `province`   VARCHAR(32)  NOT NULL DEFAULT '' COMMENT '省份（空则展示中国）' AFTER `age`,
  ADD KEY `idx_user_code` (`user_code`);

ALTER TABLE `notification`
  ADD COLUMN `icon`      VARCHAR(32) NOT NULL DEFAULT '' COMMENT '图标名（小程序 utils/icons.js 里的 key）' AFTER `type`,
  ADD COLUMN `cat`       VARCHAR(16) NOT NULL DEFAULT 'plain' COMMENT '分类：plain 普通 / action 要我行动' AFTER `icon`,
  ADD COLUMN `act`       VARCHAR(32) NOT NULL DEFAULT '' COMMENT '动作键（goVerdict / replyInvite / goObjection / goGeneric）' AFTER `content`,
  ADD COLUMN `act_label` VARCHAR(32) NOT NULL DEFAULT '' COMMENT '动作按钮文案' AFTER `act`,
  ADD COLUMN `go_page`   VARCHAR(32) NOT NULL DEFAULT '' COMMENT '跳转页面（flag / witness / objection …）' AFTER `act_label`,
  ADD COLUMN `go_id`     VARCHAR(32) NOT NULL DEFAULT '' COMMENT '跳转参数 ID' AFTER `go_page`,
  ADD COLUMN `expired`   TINYINT(1)  NOT NULL DEFAULT 0 COMMENT '动作是否已过期（灰态）' AFTER `go_id`,
  ADD COLUMN `dismissed` TINYINT(1)  NOT NULL DEFAULT 0 COMMENT '用户已左滑删除（不物理删）' AFTER `expired`,
  ADD KEY `idx_notif_cat` (`user_id`, `cat`, `is_read`);

/* ---------------------------------------------------------------------------
 * 已存在的老通知补上默认分类
 *   001 建出来的通知没有 cat 字段 —— 迁移后统一当成普通通知。
 * ------------------------------------------------------------------------- */
UPDATE `notification` SET `cat` = 'plain' WHERE `cat` = '' OR `cat` IS NULL;
