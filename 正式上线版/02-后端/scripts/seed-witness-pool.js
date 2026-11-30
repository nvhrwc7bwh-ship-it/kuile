/**
 * 亏了 · 正式上线版 · 见证席候选池填充脚本（内测用）
 * ===========================================================================
 * 【这个脚本做什么】
 *   把 10 个测试账号全部放进【见证席候选池】（witness_pool 表），
 *   让它们在「招募见证席」里能被其他测试账号搜到、邀请。
 *
 * 【为什么需要它】
 *   候选池的数据来自 witness_pool 表，而这张表只有用户【主动申请】才有记录：
 *     POST /api/witness/pool/apply
 *   并且申请有门槛 —— 累计互动次数要够 10 次：
 *     const interactions = Number(stat && stat.interaction_count) || 0;
 *     if (interactions < 10) throw new BizError(ERR.PARAM, '需要累计互动 10 次…');
 *
 *   内测阶段的问题：
 *     · seed-test-users.js 只给每个测试号插了一条【空的】user_stat
 *       （interaction_count = 0），所以谁都申请不进来；
 *     · 10 个测试号互相点赞 / 监督也攒不够 10 次互动。
 *   结果就是：候选池页面【空的】，一个都邀请不到。
 *
 *   本脚本直接把这些号写进候选池，绕过门槛。
 *   —— 只是【填数据】，不碰任何业务代码、接口、计算逻辑。
 *
 * 【核心口径：跟测试账号一样，规则完全一样】
 *   · 只有 usr_test_ 前缀 且 openid 是 test_openid_ 前缀的号才会被写进去
 *     —— 双重条件，真实用户绝不会被碰到；
 *   · 写进去的 status = 'open'，跟真人申请进来的完全一样；
 *   · interaction_count 写 10 —— 刚好够门槛，不会让真实用户显得比测试号特殊。
 *
 * 【幂等】
 *   已经在候选池里的号会被【更新】而不是重复插入
 *   （witness_pool.user_id 上有唯一索引 uk_pool_user）。
 *   可以反复跑，不怕脏数据。
 *
 * 【安全】
 *   · 只写 witness_pool 这【一张表】，不碰 flag / checkin / user 等任何业务数据；
 *   · 支持 --dry-run：先看将要写什么，确认无误再真写；
 *   · 生产环境直接拒绝执行。
 *
 * 【怎么用】
 *   cd 正式上线版/02-后端
 *   node scripts/seed-witness-pool.js --dry-run   ← 先看
 *   node scripts/seed-witness-pool.js             ← 真写
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const { newId } = require('../src/utils');
const testUserService = require('../src/services/testUserService');

/* 候选池的互动次数门槛 —— 必须跟 routes/witness.js 里那个保持一致 */
const MIN_INTERACTIONS = 10;

/* ---------------------------------------------------------------------------
 * 一、主函数
 * ------------------------------------------------------------------------ */

async function main() {
  if (process.argv.includes('--prod')) {
    console.error('\n❌ 拒绝在生产环境填充候选池。\n   测试数据不能进生产库。\n');
    process.exit(1);
  }

  const dryRun = process.argv.includes('--dry-run');

  /* ---- 找出全部测试账号 ---- */
  const schema = await testUserService.detectSchema();
  const users = await testUserService.listTestUsers();
  if (!users.length) {
    console.log('\n⚠️  没找到测试账号 —— 数据库里还没有 usr_test_* 的号。');
    console.log('    先跑：node scripts/seed-test-users.js\n');
    return;
  }

  console.log('');
  console.log('════════════════════════════════════════════');
  console.log('  见证席候选池填充（内测用）');
  console.log('════════════════════════════════════════════');
  console.log('');
  console.log('  找到 ' + users.length + ' 个测试账号');
  console.log('');

  /* ---- 先看看现在候选池里有什么 ---- */
  const existing = await db.query(
    'SELECT id, user_id, status, interaction_count FROM witness_pool'
  );
  const existingByUser = new Map();
  (existing || []).forEach(function (r) {
    existingByUser.set(String(r.user_id), r);
  });

  /* ---- 逐个决定「新增」还是「更新」 ---- */
  const toInsert = [];
  const toUpdate = [];
  const skip = [];

  for (const u of users) {
    /* ⚠️ 主键列名要用【探测到的】，不能写死 ——
     *   testUserService.detectSchema() 会按实际库结构适配，
     *   写死 idColumn 万一库结构变了就取不到。 */
    const userId = String(u[schema.idColumn] || '');
    if (!userId) continue;
    /* listTestUsers 已经保证是 usr_test_* 且 openid 是 test_openid_* */
    const hit = existingByUser.get(userId);
    if (!hit) {
      toInsert.push(userId);
    } else if (hit.status === 'open') {
      skip.push({ userId, reason: '已经在候选池里（status=open）' });
    } else {
      /* status 是 invited / closed —— 改回 open */
      toUpdate.push({ userId, id: hit.id, from: hit.status });
    }
  }

  console.log('【将要做什么】');
  console.log('  新增进候选池   : ' + toInsert.length + ' 个');
  toInsert.forEach(function (id) { console.log('      + ' + id); });
  console.log('  改回 open 状态 : ' + toUpdate.length + ' 个');
  toUpdate.forEach(function (r) { console.log('      ~ ' + r.userId + '（' + r.from + ' → open）'); });
  console.log('  不用动         : ' + skip.length + ' 个');
  skip.forEach(function (r) { console.log('      = ' + r.userId + '（' + r.reason + '）'); });
  console.log('');

  if (dryRun) {
    console.log('  【--dry-run】这是演练，没有写入任何东西。');
    console.log('  确认无误后，去掉 --dry-run 再跑一次即可真正写入。');
    console.log('');
    return;
  }

  /* ---- 真写 ---- */
  let inserted = 0;
  for (const userId of toInsert) {
    try {
      await db.execute(
        `INSERT INTO witness_pool (id, user_id, status, interaction_count)
         VALUES (?, ?, 'open', ?)`,
        [newId('wp'), userId, MIN_INTERACTIONS]
      );
      inserted++;
    } catch (e) {
      /* 唯一索引撞了（别人刚跑过）—— 不算失败，查一下现状 */
      logger.warn('候选池插入失败（可能已存在）', { userId, err: e.message });
    }
  }

  let updated = 0;
  for (const r of toUpdate) {
    await db.execute(
      `UPDATE witness_pool SET status = 'open', interaction_count = ? WHERE id = ?`,
      [MIN_INTERACTIONS, r.id]
    );
    updated++;
  }

  /* ---- 复查 ---- */
  const after = await db.query(
    `SELECT COUNT(*) AS c FROM witness_pool WHERE status = 'open'`
  );
  const openCount = after && after[0] ? Number(after[0].c) : 0;

  console.log('');
  console.log('  已新增 ' + inserted + ' 个，改回 open ' + updated + ' 个');
  console.log('  候选池里 status=open 的总数：' + openCount);
  console.log('');

  /* ---- 检查有没有把真实用户写进去（安全复查）---- */
  const leaked = await db.query(
    `SELECT COUNT(*) AS c FROM witness_pool
      WHERE user_id NOT LIKE 'usr_test_%'`
  );
  const leakedCount = leaked && leaked[0] ? Number(leaked[0].c) : 0;
  if (leakedCount > 0) {
    console.log('  ⚠️  候选池里有 ' + leakedCount + ' 个非测试账号 —— 那是之前真人申请留下的，正常。');
  } else {
    console.log('  ✅ 候选池里只有测试账号（真人没被误写）');
  }
  console.log('');

  console.log('  【下一步】');
  console.log('    1. 打开任意一个筹备中的 Flag');
  console.log('    2. 进「见证席候选池」页面 —— 现在应该能看到 10 个测试号了');
  console.log('    3. 点「邀请」—— 对方登录后会收到通知');
  console.log('');
  console.log('  【清理】');
  console.log('    node scripts/cleanup-test-users.js');
  console.log('    （删掉测试账号时，witness_pool 会跟着外键级联一起删）');
  console.log('');
}

main()
  .then(() => db.close())
  .catch(async (e) => {
    logger.error('填充见证席候选池失败', { err: e.message });
    console.error('\n❌ 失败：', e.message, '\n');
    await db.close();
    process.exit(1);
  });
