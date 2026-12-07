/**
 * 亏了 · 正式上线版 · 账号恢复初始状态（保留头像）
 * ===========================================================================
 * 【做什么】
 *   把库里现有账号清回「刚初始化」的状态，方便重新测：
 *     · 保留：user.avatar_url、昵称、test_account 行、见证席候选池资格
 *     · 清空：签名 / 备注 / 信用分流水 / FLAG / 打卡 / 见证 / 异议 /
 *             通知 / 会话 / 审核 / AI 留痕 / 素材库照片 等全部业务数据
 *     · 重置：credit_score=60、flags_created=0、bio=''、remark=''
 *
 * 【为什么不直接删 user】
 *   删 user 会级联清干净，但头像 URL 也没了，还得重新上传。
 *   这次只清业务数据，账号行和头像都留下。
 *
 * 【安全】
 *   · 默认 --dry-run：只打印将要清什么，不改库
 *   · 真跑必须同时带 --confirm
 *   · 生产环境（NODE_ENV=production）还要额外带 --prod
 *
 * 【怎么用】
 *   cd 正式上线版/02-后端
 *   node scripts/reset-accounts-keep-avatar.js                 ← 演练
 *   node scripts/reset-accounts-keep-avatar.js --confirm       ← 本地真跑
 *   node scripts/reset-accounts-keep-avatar.js --confirm --prod ← 线上真跑
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const config = require('../src/config');

const POOL_MIN_INTERACTIONS = 10;
const DEFAULT_CREDIT = 60;

const COUNTS = [
  'user',
  'test_account',
  'flag',
  'checkin',
  'checkin_photo',
  'flag_witness',
  'verdict',
  'objection',
  'notification',
  'credit_log',
  'follow',
  'session',
  'audit',
  'ai_review',
  'recruit',
  'recruit_applicant',
  'message',
  'like',
  'supervise',
  'record_card',
  'pay_order',
  'deposit_ledger',
  'test_asset',
  'witness_pool',
  'user_stat',
];

async function countAll() {
  const out = {};
  for (const t of COUNTS) {
    try {
      const row = await db.queryOne('SELECT COUNT(*) AS c FROM `' + t + '`');
      out[t] = Number(row && row.c) || 0;
    } catch (e) {
      out[t] = -1;
    }
  }
  return out;
}

function printCounts(label, counts) {
  console.log('\n【' + label + '】');
  Object.keys(counts).forEach(function (k) {
    if (counts[k] < 0) return;
    console.log('  ' + k.padEnd(20) + counts[k]);
  });
}

async function main() {
  const dryRun = !process.argv.includes('--confirm');
  const allowProd = process.argv.includes('--prod');
  /* ⚠️ 用 config.env —— .env 是手动解析的，不一定写进 process.env */
  const isProd = config.env === 'production';

  if (isProd && !dryRun && !allowProd) {
    console.error('\n❌ 这是生产库。真要清，请加上 --confirm --prod\n');
    process.exit(1);
  }

  const before = await countAll();
  printCounts('清理前', before);

  const users = await db.query(
    `SELECT id, nickname, user_type, credit_score, flags_created,
            CASE WHEN avatar_url IS NULL OR avatar_url = '' THEN 0 ELSE 1 END AS has_avatar,
            LEFT(IFNULL(bio,''), 24) AS bio
       FROM \`user\`
      ORDER BY id`
  );
  console.log('\n【将重置的账号】共 ' + users.length + ' 个');
  users.forEach(function (u) {
    console.log(
      '  ' + String(u.id).padEnd(32) +
      String(u.nickname || '').padEnd(10) +
      (u.user_type || '') +
      '  分' + u.credit_score +
      '  发起' + u.flags_created +
      '  头像' + (Number(u.has_avatar) ? '有' : '无') +
      (u.bio ? ('  签名:' + u.bio) : '')
    );
  });

  if (dryRun) {
    console.log('\n【--dry-run】只是演练，库没动。');
    console.log('确认无误后执行：');
    console.log('  node scripts/reset-accounts-keep-avatar.js --confirm' + (isProd ? ' --prod' : ''));
    console.log('');
    return;
  }

  console.log('\n▶ 开始清理…');

  /* 顺序说明：
   *   ① 先删 flag —— 多数业务表挂在 flag / checkin 上，有 ON DELETE CASCADE
   *   ② 再清没有外键 / 不挂 flag 的残留表（audit、ai_review、notification…）
   *   ③ 最后重置 user / test_account / user_stat / witness_pool 字段
   *   全程一个事务，中途失败全部回滚。
   */
  await db.transaction(async function (tx) {
    /* 1) 业务主数据 */
    await tx.execute('DELETE FROM `flag`');

    /* 2) 不挂 flag 的残留 / 用户侧数据 */
    const leftovers = [
      'audit',
      'ai_review',
      'notification',
      'credit_log',
      'follow',
      'session',
      'test_asset',
      /* 防万一 CASCADE 没覆盖到的旁路表 */
      'objection',
      'verdict',
      'flag_witness',
      'checkin',
      'recruit',
      'message',
      'like',
      'supervise',
      'record_card',
      'pay_order',
      'deposit_ledger',
    ];
    for (const t of leftovers) {
      try {
        await tx.execute('DELETE FROM `' + t + '`');
      } catch (e) {
        /* 表不存在就跳过 */
        if (!/doesn't exist|ER_NO_SUCH_TABLE/i.test(String(e.message || e))) throw e;
      }
    }

    /* 3) 账号字段回初始 —— 头像 / 昵称不动 */
    await tx.execute(
      `UPDATE \`user\`
          SET bio = '',
              credit_score = ?,
              flags_created = 0`,
      [DEFAULT_CREDIT]
    );
    await tx.execute(
      `UPDATE \`test_account\`
          SET bio = '',
              remark = '',
              credit_score = ?,
              flags_created = 0`,
      [DEFAULT_CREDIT]
    );

    /* 4) 互动次数 / 候选池 —— 跟 initAccounts 一致，保证还能被邀请 */
    await tx.execute(
      `UPDATE \`user_stat\` SET interaction_count = ?`,
      [POOL_MIN_INTERACTIONS]
    );
    await tx.execute(
      `UPDATE \`witness_pool\`
          SET status = 'open', interaction_count = ?`,
      [POOL_MIN_INTERACTIONS]
    );
  });

  const after = await countAll();
  printCounts('清理后', after);

  const avatars = await db.queryOne(
    `SELECT COUNT(*) AS c FROM \`user\`
      WHERE avatar_url IS NOT NULL AND avatar_url <> ''`
  );
  console.log('\n✅ 重置完成。仍保留头像的账号：' + (avatars ? avatars.c : 0) + ' 个');
  logger.info('账号已恢复初始状态（保留头像）', {
    users: users.length,
    avatarsKept: Number(avatars && avatars.c) || 0,
  });
}

main()
  .then(function () { return db.close(); })
  .catch(async function (e) {
    console.error('\n❌ 失败：', e && e.message ? e.message : e);
    try { await db.close(); } catch (_) {}
    process.exit(1);
  });
