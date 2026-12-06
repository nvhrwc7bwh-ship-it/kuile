-- ============================================================================
-- 亏了 · 正式上线版 · 迁移 011 —— 人工审核表
-- ----------------------------------------------------------------------------
-- 【这个表是什么】
--   网页后台「人工审核模块」的落库表。
--   记录【谁审了什么、审成什么、什么时候、留了什么备注】。
--
-- 【为什么不直接用业务表上的状态字段】
--   打卡表 checkin.status 已经有 'pending'/'ok'/'rejected'，
--   异议表 objection.status 已经有 'pending'/'upheld'/'rejected'/'withdrawn'。
--   那为什么还要单独一张表？三个原因：
--
--   ① 【审核历史要留痕】
--      业务表的 status 只能存【当前】结论。
--      审一次改一次就覆盖掉了 —— 看不到「一开始谁驳回过、备注写了什么」。
--      这张表每次审核【插一行】，历史永久可追溯。
--
--   ② 【审核逻辑要跟业务解耦】
--      将来加新审核对象（留言、举报…）只要加一个 biz_type，
--      不用改表结构，也不用改业务表的字段。
--
--   ③ 【业务表零改动】
--      审核功能挂在一个独立表上 —— 删掉整张表 = 审核功能彻底消失，
--      业务代码一行都不用动（跟 devtool 一样的思路）。
--
-- 【审核时机：先发后审（方案 B）】
--   打卡材料：先入库（pending），后台审完才定 ok/rejected。
--   异议：    先入库（pending），后台审完才定 upheld/rejected。
--
-- 【⚠️ 关于 pending_key —— 为什么绕这一圈】
--   业务要求：同一条业务对象【待审】的只有一条（幂等），
--             但【审完之后可以再审一次】（比如用户补了材料重提）。
--   MySQL 不支持「条件唯一索引」（partial unique index），
--   所以直接对 (biz_type, biz_id, status) 建唯一键是不行的 ——
--   那会导致「同一条对象审通过两次」直接撞键报错。
--
--   解法：加一个「只在待审时有值」的列：
--     · status = 'pending' 时 → pending_key = biz_id
--     · status 其它值时     → pending_key = NULL
--   MySQL 的唯一索引【允许多行 NULL】（NULL 之间不算重复），
--   于是：
--     · 待审 → pending_key 相同 → 撞键 → 拦住重复入队 ✔
--     · 已审 → pending_key 是 NULL → 随便插几行都不冲突 ✔
--   这是 MySQL 8.0 下做「条件唯一」的标准手法。
-- ============================================================================

DROP TABLE IF EXISTS `audit`;

CREATE TABLE `audit` (
  `id`          VARCHAR(32) NOT NULL COMMENT '审核记录 ID，aud_ 前缀',

  -- 审核对象
  `biz_type`    VARCHAR(32) NOT NULL COMMENT '审核对象类型：checkin=打卡材料 / objection=异议',
  `biz_id`      VARCHAR(32) NOT NULL COMMENT '业务对象 ID（checkin.id / objection.id）',

  -- 审核结论
  `status`      ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending'
                COMMENT '审核结论：待审/通过/驳回',
  `review_note` VARCHAR(300) NOT NULL DEFAULT '' COMMENT '审核备注（驳回时回写小程序）',

  -- 「只在待审时有值」的幂等键（详见文件头说明）
  `pending_key` VARCHAR(32) NULL DEFAULT NULL
                COMMENT '待审时=biz_id，已审=NULL；配合唯一键保证待审不重复',

  -- 留痕
  `reviewer`    VARCHAR(32) NOT NULL DEFAULT 'admin' COMMENT '审核人（单管理员）',
  `reviewed_at` DATETIME     NULL COMMENT '审核完成时间',
  `created_at`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (`id`),
  -- 同一个业务对象【待审】的只有一条 —— 幂等保证
  UNIQUE KEY `uk_audit_pending` (`biz_type`, `pending_key`),
  -- 待审列表按状态筛，按时间排
  KEY `idx_audit_status` (`status`, `created_at`),
  KEY `idx_audit_biz` (`biz_type`, `biz_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='人工审核记录（打卡材料 / 异议）';
