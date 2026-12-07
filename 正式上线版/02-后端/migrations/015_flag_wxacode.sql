/* ============================================================================
 * 015 · Flag 表加「小程序码」缓存字段
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   立据「带码版」海报上的码，要能扫进【这一局】的详情页。
 *   微信 getwxacodeunlimit 有频率限制，同一局反复生成浪费额度，
 *   所以生成一次后把 COS URL 记在 flag.wxacode_url，下次直接复用。
 *
 * 【幂等】
 *   用 information_schema 判断列在不在，不在才 ALTER。
 * ========================================================================== */

SET @sql = (
  SELECT IF(
    EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'flag'
         AND COLUMN_NAME = 'wxacode_url'
    ),
    'DO 0',
    'ALTER TABLE `flag`
       ADD COLUMN `wxacode_url` VARCHAR(512) NOT NULL DEFAULT ''''
         COMMENT ''这一局的微信小程序码（COS URL，扫码进 pages/flag）''
         AFTER `like_count`'
  )
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
