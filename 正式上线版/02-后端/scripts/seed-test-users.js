/**
 * 亏了 · 正式上线版 · 测试账号生成脚本
 * ===========================================================================
 * 【这个脚本做什么】
 *   在数据库里建 10 个测试用户（01号 ~ 10号），
 *   用来全真测试整套业务流程：创建打卡计划、广场展示、押金支付、
 *   信用分判断、打卡、见证席判定。
 *
 * 【核心口径：这些号和真实用户【完全一样】】
 *   · 没有免支付 —— 该付押金就付押金
 *   · 没有特殊拦截 —— 信用分低就立不了某些周期，一样
 *   · 走的全部是既有业务代码，一行都没改
 *   唯一的区别是：它们的身份是通过「测试账号编号」参数换来的，
 *   而不是通过 wx.login 换 openid 换来的。
 *
 * 【10 个号的初始状态（混合）】
 *   01号 ~ 05号：flags_created = 0
 *     → 触发「新人保护」，首个 7/14 天 Flag 免费
 *     → 用来测新人保护分支
 *   06号 ~ 10号：flags_created = 1
 *     → 必须付押金
 *     → 用来测押金校验 / 扣收 / 退款分支
 *   信用分统一 60（普通档：可立 7 / 14 天，押金上限 500）
 *
 * 【幂等】
 *   已经存在的号会被跳过（不会重复插入、不会重置已有数据）。
 *   想重来就先跑 cleanup-test-users.js。
 *
 * 【怎么用】
 *   cd 正式上线版/02-后端
 *   node scripts/seed-test-users.js
 *   （生产环境会拒绝执行，加了 --prod 参数也一样拒绝）
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const R = require('../src/domain/rules');
const testUserService = require('../src/services/testUserService');

/* ---------------------------------------------------------------------------
 * 一、10 个测试账号的定义
 * ------------------------------------------------------------------------ */

/**
 * 编号 → 初始状态
 *   flagsCreated = 0 → 新人（首个 7/14 天 Flag 免费）
 *   flagsCreated = 1 → 老手（必须付押金）
 */
const ACCOUNTS = [
  { no: '01', nickname: '测试01号', flagsCreated: 0 },
  { no: '02', nickname: '测试02号', flagsCreated: 0 },
  { no: '03', nickname: '测试03号', flagsCreated: 0 },
  { no: '04', nickname: '测试04号', flagsCreated: 0 },
  { no: '05', nickname: '测试05号', flagsCreated: 0 },
  { no: '06', nickname: '测试06号', flagsCreated: 1 },
  { no: '07', nickname: '测试07号', flagsCreated: 1 },
  { no: '08', nickname: '测试08号', flagsCreated: 1 },
  { no: '09', nickname: '测试09号', flagsCreated: 1 },
  { no: '10', nickname: '测试10号', flagsCreated: 1 },
];

/* ---------------------------------------------------------------------------
 * 二、主函数
 * ------------------------------------------------------------------------ */

async function main() {
  if (process.argv.includes('--prod')) {
    console.error('\n❌ 拒绝在生产环境生成测试账号。\n   测试数据不能进生产库。\n');
    process.exit(1);
  }

  /* 先把表结构探测出来 —— 后面所有 SQL 都用探测到的名字 */
  const schema = await testUserService.detectSchema();
  console.log('\n【数据库结构】');
  console.log('  用户表      : ' + schema.userTable);
  console.log('  主键列      : ' + schema.idColumn);
  console.log('  信用分列    : ' + schema.creditColumn);
  console.log('  累计发起列  : ' + schema.flagsCreatedColumn);
  console.log('  昵称列      : ' + schema.nicknameColumn);
  console.log('  统计表      : ' + schema.statTable);
  console.log('');

  logger.info('开始生成测试账号', { count: ACCOUNTS.length });

  const created = [];
  const skipped = [];

  for (const acc of ACCOUNTS) {
    const userId = testUserService.TEST_ID_PREFIX + acc.no;
    const openid = testUserService.TEST_OPENID_PREFIX + acc.no;

    /* 已存在就跳过 —— 保证幂等，不破坏已有测试进度 */
    const exist = await testUserService.findUserById(userId);
    if (exist) {
      skipped.push({ id: userId, nickname: exist[schema.nicknameColumn] });
      continue;
    }

    /* 【插入用户】
     * 字段用探测到的列名拼 SQL，不写死 */
    const cols = [
      schema.idColumn,
      schema.openidColumn,
      schema.nicknameColumn,
      schema.creditColumn,
      schema.flagsCreatedColumn,
    ];
    const vals = [
      userId,
      openid,
      acc.nickname,
      R.CREDIT.initial,
      acc.flagsCreated,
    ];

    await db.execute(
      `INSERT INTO \`${schema.userTable}\`
         (${cols.map(c => '`' + c + '`').join(', ')})
       VALUES (${cols.map(() => '?').join(', ')})`,
      vals
    );

    /* 【同步插一行统计】—— 没有这行，看板页会拿不到 interaction_count 等数据 */
    try {
      await db.execute(
        `INSERT INTO \`${schema.statTable}\` (\`user_id\`) VALUES (?)`,
        [userId]
      );
    } catch (e) {
      /* 统计表可能不存在或列名不同 —— 不影响主流程，只记一条 warn */
      logger.warn('测试账号：统计表插入失败（不影响登录）', {
        userId,
        err: e.message,
      });
    }

    created.push({ id: userId, nickname: acc.nickname });
  }

  /* ------------------------------------------------------------------------
   * 三、打印结果
   * ------------------------------------------------------------------------ */
  console.log('\n════════════════════════════════════════════');
  console.log('  测试账号生成完成');
  console.log('════════════════════════════════════════════');
  console.log('');
  console.log('  新建 ' + created.length + ' 个：');
  created.forEach(function (c) {
    console.log('    ' + c.id.padEnd(16) + c.nickname);
  });
  if (skipped.length) {
    console.log('');
    console.log('  已存在跳过 ' + skipped.length + ' 个：');
    skipped.forEach(function (c) {
      console.log('    ' + c.id.padEnd(16) + c.nickname);
    });
  }

  console.log('');
  console.log('  初始状态：');
  console.log('    信用分     ' + R.CREDIT.initial + '（' + R.creditTierOf(R.CREDIT.initial) + '档）');
  console.log('    01~05号    flags_created=0 → 新人保护，首个 7/14 天 Flag 免费');
  console.log('    06~10号    flags_created=1 → 必须付押金');
  console.log('');
  console.log('  【下一步】');
  console.log('    1. 后端 .env 里设 TEST_MODE=true 并重启服务');
  console.log('    2. 小程序打开登录页 → 展开测试账号面板 → 选一个号登录');
  console.log('');
  console.log('  【清理】上线前跑：node scripts/cleanup-test-users.js');
  console.log('');
}

main()
  .then(() => db.close())
  .catch(async (e) => {
    logger.error('生成测试账号失败', { err: e.message });
    console.error('\n❌ 失败：', e.message, '\n');
    await db.close();
    process.exit(1);
  });
