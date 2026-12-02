/* ============================================================================
 * 005 · 打卡留言长度放宽（note：VARCHAR(60) → VARCHAR(300)）
 * ---------------------------------------------------------------------------
 * 【为什么需要这一份】
 *   产品要求：打卡时的「心情 / 体悟」留言，从最多 15 字放宽到最多 100 字。
 *
 *   代码里已经改了（R.CHECKIN_NOTE_MAX = 100），但数据库这一列还是
 *   VARCHAR(60) —— 超过 60 个字会被 MySQL 直接截断，
 *   用户会发现「我写了 80 字，存进去只剩 60 字」。
 *   ⚠️ 这是静默丢数据，不报错，很难查 —— 所以必须先把列放宽。
 *
 * 【⚠️ 为什么给到 VARCHAR(300)，不是 VARCHAR(100)】
 *   MySQL 的 VARCHAR(N) 里的 N 是【字符数】，不是字节数，
 *   所以理论上 VARCHAR(100) 就够 100 个中文字。
 *   但这里给到 300，是为了：
 *     · 留出余量 —— 万一以后前端/后端的口径又微调（比如放宽到 120 字），
 *       不用再发一次迁移；
 *     · 顺便兼容 emoji（一个 emoji 在 utf8mb4 下算 1 个字符，
 *       但在 utf8 下可能被算成多个）。
 *   VARCHAR(300) utf8mb4 最多占 1200 字节，行长度完全没问题。
 *
 * 【⚠️ 老数据怎么办】
 *   不用动 —— 放宽列宽不会影响已有的短留言，
 *   原来存了 15 个字的还是 15 个字。
 *
 * 【⚠️ 为什么下面要用「条件执行」而不是直接 ALTER】
 *   checkin.note 肯定存在（001 建表时就有），可以直接 ALTER。
 *   但 test_asset 表是 004_devtool.sql 建的 —— 【线上服务器可能没有这张表】
 *   （004 是开发者工具专用迁移，老服务器不一定跑过）。
 *   如果直接 ALTER 一张不存在的表，这条迁移就会报错中断，
 *   连带把上面的 checkin.note 也没改掉。
 *   —— 所以用 PREPARE + IF 判断表在不在，动态拼 SQL 执行。
 *
 * 【执行方式】
 *   cd 02-后端 && npm run migrate
 *   （migrate.js 按文件名记录已执行过的迁移，不会重复跑。）
 * ========================================================================== */

-- ---- 1. checkin.note（打卡留言本体）—— 这张表一定有，直接改 ----
ALTER TABLE `checkin`
  MODIFY COLUMN `note` VARCHAR(300) NOT NULL DEFAULT '' COMMENT '心情 / 体悟（最多 100 字）';

-- ---- 2. test_asset.note（开发者工具的「配套留言文案」）----
--      它会被原样写进 checkin.note，所以也得一起放宽，
--      否则用开发者工具造 100 字的素材时会被截断。
--      ⚠️ 但这张表可能不存在（004 没跑过的老服务器）→ 条件执行。
SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'test_asset'
    ),
    'ALTER TABLE `test_asset` MODIFY COLUMN `note` VARCHAR(300) NOT NULL DEFAULT '''' COMMENT ''配套留言文案（最多 100 字）''',
    'DO 0'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
