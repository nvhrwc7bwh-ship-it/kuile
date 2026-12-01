/**
 * 亏了 · 开发工具面板 · 数据库清理脚本
 * ===========================================================================
 * 【做什么】
 *   执行 scripts/cleanup-devtool-users.sql 里的那套清理逻辑。
 *
 * 【⚠️ 安全】
 *   · 测试账号的判定是【三重条件同时成立】：
 *       user_type = 'test' AND id LIKE 'usr_test_%' AND openid LIKE 'test_openid_%'
 *     真实用户绝不会被删。
 *   · 脚本先【打印要删多少】，删完再【打印核对结果】。
 *   · 删完会把 user_type 列和工具的两张表一起删掉 ——
 *     同时清掉 schema_migrations 里 004 的记录（否则下次 migrate 会跳过）。
 *
 * 【怎么跑】
 *   node scripts/cleanup-devtool.js
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');

const TEST_ID = 'usr_test_%';
const TEST_OPENID = 'test_openid_%';

async function main() {
  logger.info('开始清理开发工具面板的数据库痕迹');

  /* ---- ① 先看看要删多少 ---- */
  const before = await db.queryOne(
    `SELECT COUNT(*) AS c FROM \`user\`
      WHERE user_type = 'test' AND id LIKE ? AND openid LIKE ?`,
    [TEST_ID, TEST_OPENID]
  );
  const realBefore = await db.queryOne(
    `SELECT COUNT(*) AS c FROM \`user\` WHERE user_type = 'real'`
  );
  const testUsers = Number(before.c) || 0;
  const realUsers = Number(realBefore.c) || 0;

  console.log('\n══════ 亏了 · 开发工具面板 · 数据库清理 ══════\n');
  console.log(`待删除的测试账号：${testUsers} 个`);
  console.log(`保留的真实用户：  ${realUsers} 个`);
  console.log('');

  if (testUsers === 0) {
    console.log('[提示] 库里已经没有测试账号了 —— 继续清理表结构。\n');
  }

  /* ---- ② 无外键的表：先手工清 ---- */
  await db.execute(
    `DELETE FROM ai_review WHERE biz_id IN (
       SELECT c.id FROM checkin c JOIN \`user\` u ON u.id = c.user_id
        WHERE u.user_type = 'test' AND u.id LIKE ? AND u.openid LIKE ?
     )`,
    [TEST_ID, TEST_OPENID]
  );
  await db.execute(
    `DELETE FROM recruit_applicant WHERE user_id IN (
       SELECT id FROM \`user\`
        WHERE user_type = 'test' AND id LIKE ? AND openid LIKE ?
     )`,
    [TEST_ID, TEST_OPENID]
  );

  /* ---- ③ 删测试账号（其余靠 ON DELETE CASCADE）---- */
  const del = await db.execute(
    `DELETE FROM \`user\`
      WHERE user_type = 'test' AND id LIKE ? AND openid LIKE ?`,
    [TEST_ID, TEST_OPENID]
  );
  console.log(`已删除测试账号：${del.affectedRows || 0} 个`);

  /* ---- ④ 删工具的两张表 ---- */
  await db.execute('DROP TABLE IF EXISTS `test_account`');
  await db.execute('DROP TABLE IF EXISTS `test_asset`');
  console.log('已删除表：test_account / test_asset');

  /* ---- ⑤ 删 user_type 列 ---- */
  const cols = await db.query(
    "SHOW COLUMNS FROM `user` LIKE 'user_type'"
  );
  if (cols && cols.length) {
    await db.execute('ALTER TABLE `user` DROP COLUMN `user_type`');
    console.log('已删除列：user.user_type');
  } else {
    console.log('user.user_type 本来就不在，跳过');
  }

  /* ---- ⑥ 清迁移记录（必须和删列配套）---- */
  await db.execute("DELETE FROM `schema_migrations` WHERE filename = '004_devtool.sql'");
  console.log('已清迁移记录：004_devtool.sql');

  /* ---- ⑦ 核对 ---- */
  const after = await db.queryOne(
    "SELECT COUNT(*) AS c FROM `user` WHERE id LIKE 'usr_test_%'"
  );
  const realAfter = await db.queryOne('SELECT COUNT(*) AS c FROM `user`');

  console.log('\n────── 核对 ──────');
  console.log(`残留的 usr_test_% 用户：${Number(after.c) || 0} 个`);
  console.log(`剩余用户总数：        ${Number(realAfter.c) || 0} 个（清理前真实用户 ${realUsers} 个）`);
  console.log('\n✅ 数据库清理完成\n');
}

main()
  .then(() => db.close())
  .then(() => process.exit(0))
  .catch(async (e) => {
    logger.error('数据库清理失败', { err: e.message, stack: e.stack });
    console.error('\n❌ 清理失败：', e.message, '\n');
    try { await db.close(); } catch (_) { /* 忽略 */ }
    process.exit(1);
  });
