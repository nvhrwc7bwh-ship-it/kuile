-- ============================================================================
-- 亏了 · 开发工具面板 · 上线前清理脚本
-- ---------------------------------------------------------------------------
-- 【什么时候跑】
--   正式上线前，把内部测试面板彻底从数据库里抹掉时。
--
-- 【它做什么】
--   ① 删除所有测试账号（及其名下所有数据，靠外键级联）
--   ② 删除工具自己的两张表（test_account / test_asset）
--   ③ 删除 user 表上新增的 user_type 列
--   ④ 清掉迁移记录（schema_migrations 里 004_devtool.sql 那一条）
--
-- 【⚠️ 为什么第 ④ 步必须做】
--   migrate.js 按【文件名】记录已执行的迁移。
--   如果只删列、不删记录，那 004 永远不会被重跑 —— 没问题。
--   但如果以后有人重新启用面板，又跑一次 migrate，
--   004 会被【跳过】（因为记录还在）→ user_type 列不会回来 → 面板直接报错。
--   所以「删列」和「删记录」必须配套。
--
-- 【⚠️ 真实用户安全】
--   测试账号的判定是【三重条件同时成立】：
--     user_type = 'test'
--     AND id LIKE 'usr_test_%'
--     AND openid LIKE 'test_openid_%'
--   任何一条不成立就不会被删。真实用户三个条件全不满足，绝不会被碰到。
--
-- 【怎么跑】
--   mysql -h 127.0.0.1 -P 13306 -u kuile -p kuile < scripts/cleanup-devtool-users.sql
--   （本地是 13306，因为走 SSH 隧道；服务器上是 3306）
-- ============================================================================

-- ---------------------------------------------------------------------------
-- ① 先看一眼要删多少（安全检查）
-- ---------------------------------------------------------------------------
-- SELECT COUNT(*) AS test_users FROM `user`
--  WHERE user_type = 'test' AND id LIKE 'usr_test_%' AND openid LIKE 'test_openid_%';
-- SELECT COUNT(*) AS real_users FROM `user` WHERE user_type = 'real';

-- ---------------------------------------------------------------------------
-- ② 删 AI 判定留痕（没有外键指向 user，必须手工清）
-- ---------------------------------------------------------------------------
DELETE FROM `ai_review`
 WHERE `biz_id` IN (
   SELECT c.id FROM `checkin` c
     JOIN `user` u ON u.id = c.user_id
    WHERE u.user_type = 'test'
      AND u.id LIKE 'usr_test_%'
      AND u.openid LIKE 'test_openid_%'
 );

-- ---------------------------------------------------------------------------
-- ③ 删报名表（外键指向 recruit，链路可能断，这里显式清）
-- ---------------------------------------------------------------------------
DELETE FROM `recruit_applicant`
 WHERE `user_id` IN (
   SELECT id FROM `user`
    WHERE user_type = 'test' AND id LIKE 'usr_test_%' AND openid LIKE 'test_openid_%'
 );

-- ---------------------------------------------------------------------------
-- ④ 删测试账号
--    其余数据（flag / checkin / checkin_photo / flag_witness / verdict /
--    notification / session / user_stat / witness_pool / follow / like /
--    supervise / message / objection / credit_log / record_card …）
--    全部靠 ON DELETE CASCADE 自动清 —— 见 migrations/001_init.sql。
-- ---------------------------------------------------------------------------
DELETE FROM `user`
 WHERE user_type = 'test'
   AND id LIKE 'usr_test_%'
   AND openid LIKE 'test_openid_%';

-- ---------------------------------------------------------------------------
-- ⑤ 删工具自己的两张表
-- ---------------------------------------------------------------------------
DROP TABLE IF EXISTS `test_account`;
DROP TABLE IF EXISTS `test_asset`;

-- ---------------------------------------------------------------------------
-- ⑥ 删 user 表上新增的列
-- ---------------------------------------------------------------------------
ALTER TABLE `user` DROP COLUMN `user_type`;

-- ---------------------------------------------------------------------------
-- ⑦ 清迁移记录（必须和第 ⑥ 步配套）
-- ---------------------------------------------------------------------------
DELETE FROM `schema_migrations` WHERE filename = '004_devtool.sql';

-- ---------------------------------------------------------------------------
-- ⑧ 核对
-- ---------------------------------------------------------------------------
-- 确认 user_type 列没了：
--   SHOW COLUMNS FROM `user` LIKE 'user_type';   -- 应该查不到
-- 确认工具表没了：
--   SHOW TABLES LIKE 'test_account';             -- 应该查不到
--   SHOW TABLES LIKE 'test_asset';               -- 应该查不到
-- 确认真实用户还在：
--   SELECT COUNT(*) FROM `user` WHERE id NOT LIKE 'usr_test_%';
