/**
 * 亏了 · 正式上线版 · 测试账号清理脚本
 * ===========================================================================
 * 【这个脚本做什么】
 *   删掉那 10 个测试用户（01号 ~ 10号），
 *   以及他们创建的全部打卡计划数据。
 *
 * 【为什么删一个 user 就能清干净】
 *   migrations/001_init.sql 里，所有引用用户的外键都建了 ON DELETE CASCADE：
 *     flag / checkin / photo / flag_witness / verdict / witness_pool /
 *     recruit / recruit_applicant / flag_message / flag_like / flag_supervisor /
 *     follow / objection / pay_order / deposit_ledger / credit_log /
 *     checkin_log / notification / session / user_stat
 *   —— 所以【删 user 这一行】，上面这些表里对应的行会由数据库自动级联删除。
 *
 * 【安全】
 *   · 只删「主键前缀 usr_test_ 且 openid 前缀 test_openid_」的号
 *     —— 双重条件，真实用户绝不会被误删
 *   · 支持 --dry-run：先看将要删什么，确认无误再真删
 *
 * 【怎么用】
 *   cd 正式上线版/02-后端
 *   node scripts/cleanup-test-users.js --dry-run   ← 先看
 *   node scripts/cleanup-test-users.js             ← 真删
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const testUserService = require('../src/services/testUserService');

/* ---------------------------------------------------------------------------
 * 一、要检查残留的表
 * ------------------------------------------------------------------------ */

/**
 * 这些表里有 user_id / from_user / to_user 之类的列，
 * 删完 user 后理论上应该是 0 —— 脚本会逐张复查，
 * 有残留就报出来（说明可能没有 CASCADE，或者有别的引用路径）。
 */
const RESIDUE_TABLES = [
  { table: 'flag', col: 'user_id' },
  { table: 'checkin', col: 'user_id' },
  { table: 'photo', col: 'checkin_id', viaFlag: true },
  { table: 'flag_witness', col: 'user_id' },
  { table: 'verdict', col: 'witness_id', viaFlag: true },
  { table: 'witness_pool', col: 'user_id' },
  { table: 'recruit_applicant', col: 'user_id' },
  { table: 'flag_message', col: 'user_id', viaFlag: true },
  { table: 'flag_like', col: 'user_id', viaFlag: true },
  { table: 'flag_supervisor', col: 'user_id', viaFlag: true },
  { table: 'follow', col: 'from_user' },
  { table: 'follow', col: 'to_user' },
  { table: 'objection', col: 'user_id' },
  { table: 'pay_order', col: 'user_id' },
  { table: 'deposit_ledger', col: 'user_id' },
  { table: 'credit_log', col: 'user_id' },
  { table: 'checkin_log', col: 'user_id' },
  { table: 'notification', col: 'user_id' },
  { table: 'session', col: 'user_id' },
  { table: 'user_stat', col: 'user_id' },
];

/* ---------------------------------------------------------------------------
 * 二、主函数
 * ------------------------------------------------------------------------ */

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const schema = await testUserService.detectSchema();

  console.log('\n【数据库结构】用户表 = ' + schema.userTable + '\n');

  /* ① 找出所有测试账号 */
  const users = await testUserService.listTestUsers();

  if (!users.length) {
    console.log('✅ 没有找到测试账号 —— 数据库本来就是干净的。\n');
    return;
  }

  const ids = users.map(function (u) { return String(u[schema.idColumn]); });

  console.log('════════════════════════════════════════════');
  console.log('  找到 ' + users.length + ' 个测试账号');
  console.log('════════════════════════════════════════════');
  users.forEach(function (u) {
    console.log(
      '    ' + String(u[schema.idColumn]).padEnd(16) +
      String(u[schema.nicknameColumn] || '').padEnd(14) +
      '信用分 ' + testUserService.creditOf(u)
    );
  });

  /* ② 统计它们名下有多少 Flag（让人知道这次要清多少东西） */
  let flagCount = 0;
  try {
    const row = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag WHERE user_id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    flagCount = row ? Number(row.c) : 0;
  } catch (e) {
    /* flag 表可能不存在 —— 不影响清理 */
  }
  console.log('');
  console.log('  这些号名下共有 ' + flagCount + ' 个打卡计划（会一并级联删除）');

  if (dryRun) {
    console.log('');
    console.log('  【--dry-run】这是演练，没有删除任何东西。');
    console.log('  确认无误后，去掉 --dry-run 再跑一次即可真正删除。');
    console.log('');
    return;
  }

  /* ③ 删 session（先删会话表，避免删 user 时级联删 session 报外键冲突） */
  try {
    await db.execute(
      `DELETE FROM session WHERE user_id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
  } catch (e) {
    logger.warn('清理 session 失败（继续）', { err: e.message });
  }

  /* ④ 删 user —— 其余表靠 ON DELETE CASCADE 自动清 */
  const del = await db.execute(
    `DELETE FROM \`${schema.userTable}\` WHERE \`${schema.idColumn}\` IN (${ids.map(() => '?').join(',')})`,
    ids
  );

  console.log('');
  console.log('  已删除 ' + (del.affectedRows || ids.length) + ' 个测试用户');

  /* ⑤ 复查残留 */
  console.log('');
  console.log('  【残留复查】');
  let dirty = 0;
  for (const t of RESIDUE_TABLES) {
    try {
      const row = await db.queryOne(
        `SELECT COUNT(*) AS c FROM \`${t.table}\` WHERE \`${t.col}\` IN (${ids.map(() => '?').join(',')})`,
        ids
      );
      const n = row ? Number(row.c) : 0;
      if (n > 0) {
        dirty++;
        console.log('    ⚠️  ' + t.table + '.' + t.col + ' 还剩 ' + n + ' 行');
      }
    } catch (e) {
      /* 表不存在 —— 跳过 */
    }
  }

  if (dirty === 0) {
    console.log('    ✅ 所有关联表都已清空（级联删除生效）');
  } else {
    console.log('');
    console.log('    ⚠️  上面的表还有残留 —— 说明它们的级联规则没覆盖到，');
    console.log('       需要手工清理。可以用下面的 SQL 查详情：');
    console.log('       SELECT * FROM <表> WHERE <列> LIKE \'usr_test_%\'');
  }

  console.log('');
  console.log('  【还没完 —— 代码也要删】');
  console.log('    后端：src/routes/test.js');
  console.log('          src/middleware/testAuth.js');
  console.log('          src/services/testUserService.js');
  console.log('          scripts/seed-test-users.js（本文件）');
  console.log('          scripts/cleanup-test-users.js（本文件）');
  console.log('          src/server.js —— 删掉「测试账号通道」那一段挂载');
  console.log('          src/config.js —— 删掉 test 配置块');
  console.log('          .env —— 设 TEST_MODE=false（或删掉这一行）');
  console.log('    前端：pages/login/index.wxml —— 删掉测试面板那一段');
  console.log('          pages/login/index.js  —— 删掉测试面板相关方法');
  console.log('          utils/api.js         —— 删掉参数拦截与 testLogin/testAccounts');
  console.log('          utils/store.js       —— 删掉 TEST_USER_KEY');
  console.log('          styles/adapter.wxss  —— 删掉 .test-* 系列样式');
  console.log('');
}

main()
  .then(() => db.close())
  .catch(async (e) => {
    logger.error('清理测试账号失败', { err: e.message });
    console.error('\n❌ 失败：', e.message, '\n');
    await db.close();
    process.exit(1);
  });
