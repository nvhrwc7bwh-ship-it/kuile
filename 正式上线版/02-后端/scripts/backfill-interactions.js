/**
 * 亏了 · 正式上线版 · 互动次数回填脚本
 * ===========================================================================
 * 【这个脚本做什么】
 *   根据【已经存在的】互动记录（点赞 / 留言 / 回复 / 围观 / 关注 / 举报），
 *   把 user_stat.interaction_count 补算成正确的值。
 *
 * 【为什么需要它】
 *   在 2026-11-30 之前，点赞 / 留言 / 回复 / 围观【都不会】累加互动次数
 *   （只有关注和举报会）。所以你在那之前点过的赞、留过的言，
 *   业务表里有记录、但计数器是 0 —— 候选池门槛永远达不到。
 *
 *   修好计数逻辑之后：
 *     · 【新】产生的互动 → 实时累加（见 routes/social.js 的 addInteraction）
 *     · 【旧】已经产生的互动 → 需要这个脚本回填一次
 *
 * 【跟已有计数的口径对齐】
 *   注意「回复」不单独计数 ——
 *   回复是【更新】已有留言的 reply_content，不新增 message 行，
 *   所以它数不出来。留言行的 is_owner_reply / reply_content 只能说明
 *   「被人回过」，无法区分是谁回的。因此回填口径是：
 *
 *     点赞（like 表里的行）      → 一次
 *     留言（message 表里的行）    → 一次
 *     围观（supervise 表里的行）  → 一次
 *     关注（follow 表里的行）    → 一次
 *     举报（objection 表里的行）  → 一次
 *
 *   这跟修好之后的实时口径【一致】（回复不额外计数）。
 *   —— 跟实时口径一致比"多算一点"更重要，否则回填完数字会前后跳。
 *
 * 【为什么用「重算」而不是「累加」】
 *   重算 = 直接把 user_stat.interaction_count 设成算出来的值。
 *   这样可以【反复跑】而不会重复累加（脚本是幂等的）。
 *
 * 【安全】
 *   · 只写 user_stat.interaction_count 这【一个字段】
 *   · 不碰 flag / checkin / verdict / witness / 押金 / 信用分 / 任何接口
 *   · 不改表结构
 *   · 默认【只处理测试账号】（usr_test_*）——
 *     真人用户的计数会在脚本里【跳过并单独报告】，避免误伤真实数据。
 *     要连真人一起算，加 --all。
 *   · 支持 --dry-run
 *
 * 【怎么用】
 *   cd 正式上线版/02-后端
 *   node scripts/backfill-interactions.js --dry-run   ← 先看
 *   node scripts/backfill-interactions.js             ← 真写
 *   node scripts/backfill-interactions.js --all       ← 连真人一起算
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');

/* ---------------------------------------------------------------------------
 * 一、各类互动的统计口径
 * ------------------------------------------------------------------------ */

/**
 * 每一项互动对应哪张表的哪一列
 * ⚠️ 顺序无所谓 —— 最后是【相加】。
 */
const SOURCES = [
  { table: '`like`', col: 'user_id', label: '点赞' },
  { table: 'message', col: 'user_id', label: '留言' },
  { table: 'supervise', col: 'user_id', label: '围观' },
  { table: 'follow', col: 'from_user', label: '关注' },
  { table: 'objection', col: 'user_id', label: '举报/异议' },
];

/* ---------------------------------------------------------------------------
 * 二、工具
 * ------------------------------------------------------------------------ */

/**
 * 算某个用户的互动总数
 * @param {string} userId
 * @returns {Promise<{total:number, parts:object}>}
 */
async function calcInteractions(userId) {
  const parts = {};
  let total = 0;

  for (const s of SOURCES) {
    try {
      const row = await db.queryOne(
        `SELECT COUNT(*) AS c FROM ${s.table} WHERE ${s.col} = ?`,
        [userId]
      );
      const n = row ? Number(row.c) || 0 : 0;
      parts[s.label] = n;
      total += n;
    } catch (e) {
      /* 表不存在（老库）—— 当 0 */
      parts[s.label] = 0;
    }
  }

  return { total: total, parts: parts };
}

/**
 * 列出所有用户
 * @returns {Promise<Array>}
 */
async function listUsers() {
  try {
    return await db.query('SELECT id FROM `user` ORDER BY id');
  } catch (e) {
    /* 老库可能叫别的表名 */
    logger.warn('读 user 表失败', { err: e.message });
    return [];
  }
}

/* ---------------------------------------------------------------------------
 * 三、主函数
 * ------------------------------------------------------------------------ */

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const all = process.argv.includes('--all');

  const users = await listUsers();
  if (!users.length) {
    console.log('\n⚠️  没读到任何用户 —— 检查数据库连接。\n');
    return;
  }

  /* 只处理测试账号（默认）—— 真人的计数单独报告，不动 */
  const targets = all ? users : users.filter(function (u) {
    return String(u.id).indexOf('usr_test_') === 0;
  });
  const skippedReal = users.length - targets.length;

  console.log('');
  console.log('════════════════════════════════════════════');
  console.log('  互动次数回填');
  console.log('════════════════════════════════════════════');
  console.log('');
  console.log('  全库用户 ' + users.length + ' 个');
  console.log('  本次处理 ' + targets.length + ' 个' +
    (all ? '（含真人）' : '（仅测试账号）'));
  if (skippedReal > 0) {
    console.log('  跳过真人 ' + skippedReal + ' 个（加 --all 可一并处理）');
  }
  console.log('');

  const changes = [];
  let noStatRow = 0;

  for (const u of targets) {
    const userId = String(u.id);

    /* 算「应该」是多少 */
    const calc = await calcInteractions(userId);

    /* 现在是多少 */
    let current = null;
    try {
      const row = await db.queryOne(
        'SELECT interaction_count FROM user_stat WHERE user_id = ?',
        [userId]
      );
      current = row ? Number(row.interaction_count) || 0 : null;
    } catch (e) {
      current = null;
    }

    if (current === null) {
      /* 没有 user_stat 行 —— 这次顺手补上 */
      noStatRow++;
      changes.push({ userId: userId, from: null, to: calc.total, parts: calc.parts });
      continue;
    }

    if (current !== calc.total) {
      changes.push({ userId: userId, from: current, to: calc.total, parts: calc.parts });
    }
  }

  if (!changes.length) {
    console.log('  ✅ 所有账号的互动次数都是对的，不需要改。\n');
    return;
  }

  console.log('【将要改动】');
  changes.forEach(function (c) {
    const from = c.from === null ? '(没有统计行)' : String(c.from);
    const detail = Object.keys(c.parts)
      .filter(function (k) { return c.parts[k] > 0; })
      .map(function (k) { return k + ' ' + c.parts[k]; })
      .join(' + ') || '无记录';
    console.log('  ' + c.userId + ' : ' + from + ' → ' + c.to + '   (' + detail + ')');
  });
  console.log('');

  if (noStatRow > 0) {
    console.log('  ⚠️  其中 ' + noStatRow + ' 个账号没有 user_stat 行 —— 会顺手补建。');
    console.log('');
  }

  if (dryRun) {
    console.log('  【--dry-run】这是演练，没有写入任何东西。');
    console.log('  确认无误后，去掉 --dry-run 再跑一次即可真正写入。');
    console.log('');
    return;
  }

  /* ---- 真写 ---- */
  let updated = 0;
  let created = 0;

  for (const c of changes) {
    try {
      if (c.from === null) {
        await db.execute(
          'INSERT INTO user_stat (user_id, interaction_count) VALUES (?, ?)',
          [c.userId, c.to]
        );
        created++;
      } else {
        await db.execute(
          'UPDATE user_stat SET interaction_count = ? WHERE user_id = ?',
          [c.to, c.userId]
        );
        updated++;
      }
    } catch (e) {
      logger.warn('回填失败', { userId: c.userId, err: e.message });
    }
  }

  console.log('');
  console.log('  已更新 ' + updated + ' 个，新建统计行 ' + created + ' 个');
  console.log('');

  /* ---- 复查：重新算一遍，确认跟数据库一致 ---- */
  let mismatch = 0;
  for (const u of targets) {
    const userId = String(u.id);
    const calc = await calcInteractions(userId);
    const row = await db.queryOne(
      'SELECT interaction_count FROM user_stat WHERE user_id = ?',
      [userId]
    );
    const now = row ? Number(row.interaction_count) || 0 : 0;
    if (now !== calc.total) {
      mismatch++;
      console.log('  ⚠️  ' + userId + ' 复查不一致：数据库 ' + now + '，应为 ' + calc.total);
    }
  }

  if (mismatch === 0) {
    console.log('  ✅ 复查通过 —— 所有账号的互动次数都对上了');
  }
  console.log('');

  console.log('  【下一步】');
  console.log('    登录小程序 → 「我的」页 → 看看互动次数是不是已经上去了');
  console.log('    满 10 次就能点「申请进入候选池」了');
  console.log('');
}

main()
  .then(() => db.close())
  .catch(async (e) => {
    logger.error('互动次数回填失败', { err: e.message });
    console.error('\n❌ 失败：', e.message, '\n');
    await db.close();
    process.exit(1);
  });
