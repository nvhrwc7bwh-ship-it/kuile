/* ============================================================================
 * 003 · checkin 表补字段（random_word / note）
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份 —— 一个很容易漏的坑】
 *   新版 001_init.sql 里的 checkin 表多了两个字段：
 *     · random_word  当日随机词（防模板化，服务端下发）
 *     · note         心情 / 体悟（最多 15 字）
 *
 *   但是！001_init.sql 在【老服务器上已经被执行过了】——
 *   migrate.js 按文件名记录已执行过的迁移，重复跑会跳过。
 *   所以老服务器上的 checkin 表【并没有】这两个字段。
 *
 *   而 002_phase2_fields.sql 只处理了 user 和 notification 两张表，
 *   也没管 checkin —— 于是这两个字段就漏掉了。
 *
 * 【漏掉的后果】
 *   新代码里到处是 `SELECT random_word, note FROM checkin`，
 *   字段不存在 → MySQL 报 "Unknown column 'random_word' in 'field list'"
 *   → 打卡页、目标详情页、见证席判定、日历 —— 全都 500。
 *
 * 【为什么不在 002 里补】
 *   002 可能已经在别的环境执行过了（schema_migrations 表记着）。
 *   改已执行过的迁移文件是危险做法 —— 那些环境不会重跑它，
 *   改动等于没生效。所以必须【新增一份 003】。
 *
 * 【为什么不用「先查列在不在再加」的写法】
 *   MySQL 的 ALTER TABLE 不支持「ADD COLUMN IF NOT EXISTS」。
 *   常规做法是写一个存储过程判断后再 ALTER。
 *   但这里用更简单的办法：migrate.js 按文件名记录，
 *   003 只会被执行一次，执行完就记进 schema_migrations。
 *   —— 「一次性」这个特性由 migrate.js 保证，SQL 本身不需要判断。
 *
 * 【幂等】
 *   迁移脚本按文件名记录已执行，重复跑不会重放这一份。
 * ========================================================================== */

ALTER TABLE `checkin`
  ADD COLUMN `random_word` VARCHAR(32) NOT NULL DEFAULT '' COMMENT '当日随机词（防模板化，服务端下发）' AFTER `photo_ocr`,
  ADD COLUMN `note`        VARCHAR(60) NOT NULL DEFAULT '' COMMENT '心情 / 体悟（最多 15 字）' AFTER `random_word`;
