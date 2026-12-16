-- ============================================================================
-- 亏了 · 正式上线版 · 迁移 021 —— 支付审计与退款单（2026-12-15）
-- ----------------------------------------------------------------------------
-- 【为什么】
--   1. 退款单号原来只在日志里，没有表 → 重试会换新单号（官方要求沿用原单号，否则可能重复退款），
--      退款失败没处跟踪，PROCESSING 被当成已退。
--   2. 调微信支付的请求/响应除失败摘要外不留痕，对账和客诉拿不出证据。
--   3. pay_order / deposit_ledger 对 flag 是 ON DELETE CASCADE ——
--      删一局，钱的记录跟着没了。财务记录必须只增不删。
--   4. deposit_ledger 只记「缴入 / 退还」，扣收要靠推算 → 加 deduct 类型。
-- ============================================================================

-- 1. 退款单：先落库再调微信；重试沿用 out_refund_no
CREATE TABLE IF NOT EXISTS `refund_order` (
  `id`             VARCHAR(32)  NOT NULL COMMENT 'rfo_ 前缀',
  `order_id`       VARCHAR(32)  NOT NULL COMMENT 'pay_order.id',
  `flag_id`        VARCHAR(32)  NOT NULL DEFAULT '',
  `user_id`        VARCHAR(32)  NOT NULL DEFAULT '',
  `out_trade_no`   VARCHAR(64)  NOT NULL,
  `out_refund_no`  VARCHAR(64)  NOT NULL COMMENT '商户退款单号（重试必须沿用）',
  `refund_id`      VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '微信退款单号',
  `amount`         DECIMAL(10,2) NOT NULL COMMENT '本次退款金额（元）',
  `reason`         VARCHAR(80)  NOT NULL DEFAULT '' COMMENT '退款原因（会显示给用户）',
  `source`         VARCHAR(32)  NOT NULL COMMENT 'settle / cancel / support / repair',
  `source_ref`     VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '来源单据（工单 ID 等）',
  `operator`       VARCHAR(64)  NOT NULL DEFAULT 'system' COMMENT '发起人',
  `status`         ENUM('pending','processing','success','closed','abnormal','failed')
                   NOT NULL DEFAULT 'pending'
                   COMMENT 'pending未受理/processing处理中/success成功/closed关闭/abnormal异常/failed申请被拒',
  `attempts`       INT          NOT NULL DEFAULT 0 COMMENT '已调用申请退款次数',
  `last_error`     VARCHAR(500) NOT NULL DEFAULT '',
  `notify_raw`     JSON             NULL COMMENT '退款回调解密报文',
  `created_at`     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `success_at`     DATETIME         NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_out_refund_no` (`out_refund_no`),
  KEY `idx_rfo_order` (`order_id`),
  KEY `idx_rfo_flag` (`flag_id`),
  KEY `idx_rfo_status` (`status`, `updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='退款单（只增不删）';

-- 2. 微信支付接口调用留痕（成功和失败都记；不含签名和密钥）
CREATE TABLE IF NOT EXISTS `pay_api_log` (
  `id`            VARCHAR(32)  NOT NULL COMMENT 'pal_ 前缀',
  `direction`     ENUM('out','in') NOT NULL COMMENT 'out=我们调微信 in=微信回调',
  `api`           VARCHAR(64)  NOT NULL COMMENT 'jsapi / query / close / refund / query_refund / notify',
  `method`        VARCHAR(8)   NOT NULL DEFAULT '',
  `url_path`      VARCHAR(255) NOT NULL DEFAULT '',
  `out_trade_no`  VARCHAR(64)  NOT NULL DEFAULT '',
  `out_refund_no` VARCHAR(64)  NOT NULL DEFAULT '',
  `http_status`   INT          NOT NULL DEFAULT 0 COMMENT '0 = 网络错误未拿到响应',
  `wx_code`       VARCHAR(64)  NOT NULL DEFAULT '' COMMENT '微信错误码',
  `wx_request_id` VARCHAR(128) NOT NULL DEFAULT '' COMMENT '微信 Request-ID（找微信客服排查用）',
  `req_body`      TEXT             NULL,
  `resp_body`     TEXT             NULL,
  `cost_ms`       INT          NOT NULL DEFAULT 0,
  `created_at`    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_pal_trade` (`out_trade_no`),
  KEY `idx_pal_refund` (`out_refund_no`),
  KEY `idx_pal_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='微信支付接口调用留痕';

-- 3. pay_order：加对账字段
ALTER TABLE `pay_order`
  ADD COLUMN `wx_trade_state` VARCHAR(32) NOT NULL DEFAULT '' COMMENT '最近一次查单得到的微信交易状态' AFTER `status`,
  ADD COLUMN `closed_reason`  VARCHAR(200) NOT NULL DEFAULT '' COMMENT '关单原因' AFTER `wx_trade_state`,
  ADD COLUMN `updated_at`     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER `refunded_at`;

-- 4. 财务记录取消级联删除：删局不再连带删钱的记录
ALTER TABLE `pay_order` DROP FOREIGN KEY `fk_pay_flag`;
ALTER TABLE `deposit_ledger` DROP FOREIGN KEY `fk_ledger_flag`;
ALTER TABLE `pay_order` MODIFY COLUMN `flag_id` VARCHAR(32) NULL COMMENT '关联 Flag（押金）；无外键，删局不删单';

-- 5. 流水补「扣收」类型
ALTER TABLE `deposit_ledger`
  MODIFY COLUMN `type` ENUM('in','out','deduct') NOT NULL COMMENT 'in=缴入 out=退还（以微信退款成功为准）deduct=扣收';
