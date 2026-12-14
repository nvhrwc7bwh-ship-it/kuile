-- ============================================================================
-- 亏了 · 正式上线版 · 迁移 020 —— 小程序管理员（可切测试号）
-- ----------------------------------------------------------------------------
-- 【做什么】
--   网页后台可把某个【正式】微信号标成小程序管理员。
--   该微信在小程序「我的」里可切换到内测测试号（只签发测试号 token）。
--   session_switch 记录「这次会话是从哪个管理员切过来的」，用于切回。
-- ============================================================================

CREATE TABLE IF NOT EXISTS `mp_admin` (
  `user_id`    VARCHAR(32)  NOT NULL COMMENT '正式用户 ID',
  `note`       VARCHAR(128) NOT NULL DEFAULT '' COMMENT '备注（可选）',
  `created_at` DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `fk_mp_admin_user` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='小程序管理员白名单';

CREATE TABLE IF NOT EXISTS `session_switch` (
  `token`          VARCHAR(64) NOT NULL COMMENT '当前（测试号）会话 token',
  `admin_user_id`  VARCHAR(32) NOT NULL COMMENT '切过来之前的管理员 user_id',
  `account_no`     VARCHAR(16) NOT NULL DEFAULT '' COMMENT '当前测试号编号（展示用）',
  `created_at`     DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`token`),
  KEY `idx_ss_admin` (`admin_user_id`),
  CONSTRAINT `fk_ss_token` FOREIGN KEY (`token`) REFERENCES `session` (`token`) ON DELETE CASCADE,
  CONSTRAINT `fk_ss_admin` FOREIGN KEY (`admin_user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员切测试号会话';
