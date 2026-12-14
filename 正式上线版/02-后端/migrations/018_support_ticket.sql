-- ============================================================================
-- 亏了 · 正式上线版 · 迁移 018 —— 客诉工单
-- ----------------------------------------------------------------------------
-- 【做什么】
--   用户在小程序提交客诉；网页后台列表处理、回复、可选补退押金。
--   默认不改局节点 / 成败结果 —— 钱扣错了走补退。
-- ============================================================================

CREATE TABLE IF NOT EXISTS `support_ticket` (
  `id`             VARCHAR(32)  NOT NULL COMMENT '工单 ID，stk_ 前缀',
  `user_id`        VARCHAR(32)  NOT NULL COMMENT '提交用户',
  `flag_id`        VARCHAR(32)  NULL COMMENT '关联 Flag（可选）',
  `category`       VARCHAR(32)  NOT NULL COMMENT '类型：verdict/deposit/checkin/credit/other',
  `content`        VARCHAR(1000) NOT NULL COMMENT '用户说明',
  `photos_json`    TEXT         NULL COMMENT '截图 URL 数组 JSON',
  `status`         ENUM('pending','processing','closed') NOT NULL DEFAULT 'pending'
                   COMMENT '待处理 / 处理中 / 已结案',
  `reply`          VARCHAR(1000) NOT NULL DEFAULT '' COMMENT '客服回复',
  `refund_amount`  DECIMAL(10,2) NOT NULL DEFAULT 0.00 COMMENT '本单已补退金额（元）',
  `refunded_at`    DATETIME     NULL COMMENT '最近一次补退时间',
  `handled_by`     VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '处理人',
  `handled_at`     DATETIME     NULL COMMENT '结案时间',
  `created_at`     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_stk_user` (`user_id`, `created_at`),
  KEY `idx_stk_status` (`status`, `created_at`),
  KEY `idx_stk_flag` (`flag_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='客诉工单';
