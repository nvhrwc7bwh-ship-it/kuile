/* ============================================================================
 * 017 · 见证信用「到账卡」待展示队列
 * ---------------------------------------------------------------------------
 * 【做什么】
 *   见证席信用真入账后，进 App 要弹一次支付宝式到账卡。
 *   本表记「还有哪笔没给用户看过」；点「知道了」写 shown_at。
 *
 * 【谁写入】
 *   src/services/witnessCredit.js 在 grantEventCredit 成功后插入。
 *   含：48h 无争议窗关入账、后台审核入账（走同一 grant）。
 * ========================================================================== */

CREATE TABLE IF NOT EXISTS `credit_pop` (
  `id`             VARCHAR(32)  NOT NULL COMMENT 'cp_ 前缀',
  `user_id`        VARCHAR(32)  NOT NULL,
  `credit_log_id`  VARCHAR(32)  NOT NULL COMMENT '对应 credit_log.id',
  `delta`          SMALLINT     NOT NULL COMMENT '入账分值（可正可负）',
  `event`          VARCHAR(48)  NOT NULL COMMENT 'witness_pass 等',
  `title`          VARCHAR(100) NOT NULL DEFAULT '',
  `subtitle`       VARCHAR(200) NOT NULL DEFAULT '',
  `shown_at`       DATETIME         NULL COMMENT '用户点「知道了」的时间；NULL=未展示',
  `created_at`     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_cp_log` (`credit_log_id`),
  KEY `idx_cp_user_pending` (`user_id`, `shown_at`, `created_at`),
  CONSTRAINT `fk_cp_user` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='见证信用到账卡 · 待展示队列';
