-- ============================================================================
-- 亏了 · 正式上线版 · 迁移 019 —— 支付异常日志
-- ----------------------------------------------------------------------------
-- 记录下单 / 调起支付失败，供后台排查。
-- 支付失败时会软作废未付局（不扣信用分），避免空进筹备期。
-- ============================================================================

CREATE TABLE IF NOT EXISTS `pay_error_log` (
  `id`           VARCHAR(32)  NOT NULL COMMENT 'pel_ 前缀',
  `user_id`      VARCHAR(32)  NOT NULL DEFAULT '' COMMENT '用户',
  `flag_id`      VARCHAR(32)  NOT NULL DEFAULT '' COMMENT '关联 Flag',
  `order_id`     VARCHAR(32)  NOT NULL DEFAULT '' COMMENT '支付订单',
  `out_trade_no` VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '商户单号',
  `stage`        VARCHAR(32)  NOT NULL COMMENT 'create / requestPayment / notify / abort',
  `err_msg`      VARCHAR(500) NOT NULL DEFAULT '' COMMENT '错误摘要',
  `err_detail`   VARCHAR(2000) NOT NULL DEFAULT '' COMMENT '原始详情',
  `created_at`   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pel_created` (`created_at`),
  KEY `idx_pel_user` (`user_id`, `created_at`),
  KEY `idx_pel_flag` (`flag_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='支付异常日志';
