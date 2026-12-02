/* ============================================================================
 * 004 · 开发工具面板（内部测试用）
 * ---------------------------------------------------------------------------
 * 【这个迁移做什么】
 *   给「亏了 · 开发工具面板」建 3 个东西：
 *     ① user 表加一列 user_type —— 区分「真实用户」和「测试账号」
 *     ② test_account 表 —— 测试账号的档案（编号 / 昵称 / 信用分 / 默认押金 …）
 *     ③ test_asset 表 —— 测试素材库（图片 + 配套留言文案）
 *
 * 【⚠️ 对既有数据零影响】
 *   user_type 的默认值是 'real' —— 所有存量用户（含所有真实用户）
 *   迁移完之后一律是 'real'，行为跟迁移前一模一样。
 *   新增的两张表是【独立的】，不挂任何外键到业务表（除了 test_account → user，
 *   而它带 ON DELETE CASCADE，删用户时自动清）。
 *
 * 【⚠️ 上线前清理】
 *   scripts/cleanup-devtool-users.sql 里有对应的 DROP TABLE / DROP COLUMN。
 *
 * 【幂等】
 *   迁移脚本按文件名记录已执行，重复跑不会重放这一份。
 * ========================================================================== */

-- ---------------------------------------------------------------------------
-- ① user 表加账号类型标记
-- ---------------------------------------------------------------------------
-- ⚠️ 为什么加在 openid 后面：
--   这样「测试账号」在表结构上一眼能看出来，方便排查。
--   默认值 'real' 保证存量数据零影响。
ALTER TABLE `user`
  ADD COLUMN `user_type` VARCHAR(16) NOT NULL DEFAULT 'real'
    COMMENT '账号类型：real 真实用户 / test 测试账号' AFTER `openid`;

-- ---------------------------------------------------------------------------
-- ② 测试账号档案
-- ---------------------------------------------------------------------------
-- 【为什么单独建一张表，而不是把配置都塞进 user 表】
--   user 表是【业务表】，里面只放业务需要的字段。
--   「测试账号的编号 / 建局默认押金 / 是否在候选池」这些是【工具侧的配置】，
--   放业务表里会污染业务模型，而且上线前删起来麻烦。
--
-- 【deposit_default 是什么】
--   ⚠️ 本项目【没有用户钱包 / 余额概念】——
--      押金是「局级别」的（flag.deposit_amount / deposit_paid），不是用户级余额。
--   所以这里的 deposit_default 含义是：
--      「用这个测试账号建局时，默认选哪个押金档位」。
--   —— 它不改变押金模型、不加钱包表、不碰任何扣退逻辑。
DROP TABLE IF EXISTS `test_account`;
CREATE TABLE `test_account` (
  `id`             VARCHAR(32)   NOT NULL,
  `user_id`        VARCHAR(32)   NOT NULL COMMENT '对应 user.id',
  `account_no`     VARCHAR(8)    NOT NULL COMMENT '编号 01~50',
  `nickname`       VARCHAR(64)   NOT NULL DEFAULT '' COMMENT '昵称',
  `credit_score`   SMALLINT      NOT NULL DEFAULT 60 COMMENT '初始信用分 45~100',
  `flags_created`  TINYINT       NOT NULL DEFAULT 0 COMMENT '初始累计发起数（0 = 触发新人保护）',
  `deposit_default` DECIMAL(10,2) NOT NULL DEFAULT 0.00 COMMENT '建局默认押金档位（不是用户余额）',
  `in_pool`        TINYINT(1)    NOT NULL DEFAULT 1 COMMENT '是否在见证席候选池',
  `pool_interactions` INT         NOT NULL DEFAULT 10 COMMENT '候选池互动次数快照（门槛 10）',
  `bio`            VARCHAR(200)  NOT NULL DEFAULT '' COMMENT '一句话简介',
  `created_at`     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_ta_user` (`user_id`),
  UNIQUE KEY `uk_ta_no` (`account_no`),
  CONSTRAINT `fk_ta_user` FOREIGN KEY (`user_id`) REFERENCES `user` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='测试账号档案（内部工具，上线前删除）';

-- ---------------------------------------------------------------------------
-- ③ 测试素材库
-- ---------------------------------------------------------------------------
-- 【photo_url 存的是什么】
--   腾讯云 COS 上的图片地址。面板上传时走【devtool/ 专用前缀】，
--   这样上线前在 COS 控制台按前缀批量删即可，不会误伤真实用户的打卡照片。
--
-- 【note 是「配套留言文案」】
--   打卡时写进 checkin.note（心情 / 体悟，限 100 字，见 R.CHECKIN_NOTE_MAX）。
DROP TABLE IF EXISTS `test_asset`;
CREATE TABLE `test_asset` (
  `id`          VARCHAR(32)   NOT NULL,
  `kind`        VARCHAR(16)   NOT NULL DEFAULT 'photo' COMMENT 'photo 打卡素材 / avatar 头像',
  `photo_url`   VARCHAR(512)  NOT NULL COMMENT 'COS 图片地址（devtool/ 前缀）',
  `note`        VARCHAR(300)  NOT NULL DEFAULT '' COMMENT '配套留言文案',
  `weight`      DECIMAL(6,2)      NULL COMMENT '可选：预设体重读数 kg',
  `handwrite`   VARCHAR(200)  NOT NULL DEFAULT '' COMMENT '可选：手写词',
  `used_count`  INT           NOT NULL DEFAULT 0 COMMENT '被用了几次',
  `created_at`  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_ta_kind` (`kind`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='测试素材库（内部工具，上线前删除）';
