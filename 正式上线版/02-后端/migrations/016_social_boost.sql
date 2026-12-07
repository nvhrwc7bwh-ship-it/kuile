/* ============================================================================
 * 016 · 真实用户 Flag 社交氛围增强（分时段点赞 / 测试号监督）
 * ---------------------------------------------------------------------------
 * 【做什么】
 *   给微信真实用户名下仍有效的 Flag（筹备 / 进行中 / 结算中），
 *   在后台静默、分时段地加一点赞数、挂几个测试号来监督。
 *   用户无感；不写文案、不加开关。
 *
 * 【两张表】
 *   boost_plan  —— 每个 Flag 每天只规划一次（防重）
 *   boost_queue —— 拆成多笔到期任务（到点执行，每次 +1~2）
 *
 * 【幂等】
 *   CREATE TABLE IF NOT EXISTS —— 迁移脚本按文件名只跑一次，
 *   即便手工重跑也不会 DROP 掉已有队列。
 * ========================================================================== */

CREATE TABLE IF NOT EXISTS `boost_plan` (
  `flag_id`     VARCHAR(32) NOT NULL COMMENT 'Flag ID',
  `plan_date`   DATE        NOT NULL COMMENT '规划日（中国日历日）',
  `like_total`  INT         NOT NULL DEFAULT 0 COMMENT '当日点赞总额',
  `watch_total` INT         NOT NULL DEFAULT 0 COMMENT '当日监督人数',
  `created_at`  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`flag_id`, `plan_date`),
  KEY `idx_boost_plan_date` (`plan_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='社交增强 · 每日规划（防重）';

CREATE TABLE IF NOT EXISTS `boost_queue` (
  `id`             VARCHAR(32)  NOT NULL COMMENT 'bq_ 前缀',
  `flag_id`        VARCHAR(32)  NOT NULL,
  `kind`           ENUM('like','watch') NOT NULL COMMENT 'like=加赞计数 / watch=挂测试号监督',
  `delta`          INT          NOT NULL DEFAULT 1 COMMENT 'like 增量；watch 固定 1',
  `actor_user_id`  VARCHAR(32)      NULL COMMENT 'watch 时的测试号 user_id；like 为空',
  `fire_at`        DATETIME     NOT NULL COMMENT '计划执行时间（存 UTC）',
  `done`           TINYINT(1)   NOT NULL DEFAULT 0 COMMENT '0 待执行 / 1 已执行或跳过',
  `created_at`     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_boost_due` (`done`, `fire_at`),
  KEY `idx_boost_flag` (`flag_id`, `fire_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='社交增强 · 分时段执行队列';
