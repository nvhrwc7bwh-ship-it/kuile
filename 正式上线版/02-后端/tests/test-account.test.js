/**
 * 亏了 · 正式上线版 · 测试账号通道测试
 * ===========================================================================
 * 【这个脚本做什么】
 *   验证「测试账号」这套能力真的能用，而且【不给任何特权】：
 *
 *     ① 开关关着（TEST_MODE=false）→ 参数完全无效，业务接口行为不变
 *     ② 开关打开 → 用「测试账号编号」能换到真实登录态
 *     ③ 中文参数名能正确解析
 *     ④ 编号归一化（usr_test_01 / 01 / 01号 都能认）
 *     ⑤ 测试账号在业务上【就是普通用户】——
 *        信用分一样决定能不能立某个周期、押金一样要付
 *     ⑥ 真实用户不能通过这个参数登录
 *     ⑦ 参数写错时【明确报错】，不静默降级成游客态
 *
 * 【不需要装 MySQL】—— 用内存版数据库替身（tests/_memdb.js）。
 *
 * 【怎么跑】
 *   node tests/test-account.test.js
 * ===========================================================================
 */
const Module = require('module');
const assert = require('assert');
const { makeMemDb } = require('./_memdb');

/* ---------------------------------------------------------------------------
 * 注入 mock
 * ------------------------------------------------------------------------ */
const memDb = makeMemDb();
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: memDb,
};

/* 配置 mock：让 TEST_MODE 可以随时切 */
const configPath = require.resolve('../src/config');
const realConfig = require(configPath);
realConfig.test = { enabled: true };
realConfig.deposit = { enabled: false };

/* ---------------------------------------------------------------------------
 * 测试
 * ------------------------------------------------------------------------ */
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e) => {
      failed++;
      failures.push({ name, message: e.message });
      console.log(`  ✗ ${name}\n      ${e.message}`);
    });
}

/* ---------------------------------------------------------------------------
 * 造数据
 * ------------------------------------------------------------------------ */
function seedUsers() {
  const users = [
    /* 测试账号 01 号 —— 新人（flags_created=0） */
    { id: 'usr_test_01', openid: 'test_openid_01', nickname: '测试01号', credit: 60, flags: 0 },
    /* 测试账号 06 号 —— 老手（flags_created=1，必须付押金） */
    { id: 'usr_test_06', openid: 'test_openid_06', nickname: '测试06号', credit: 60, flags: 1 },
    /* 真实用户 —— 不能通过测试通道登录 */
    { id: 'usr_real_01', openid: 'ox_real_01', nickname: '真实用户', credit: 60, flags: 0 },
  ];

  return Promise.all(users.map(function (u) {
    return memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', ?, ?)`,
      [u.id, u.openid, u.nickname, u.credit, u.flags]
    );
  }));
}

/* ---------------------------------------------------------------------------
 * 直接调用中间件，省掉起 HTTP 服务
 * ------------------------------------------------------------------------ */
const { testAuth } = require('../src/middleware/testAuth');
const testUserService = require('../src/services/testUserService');

/**
 * 造一个假的 req，跑一遍中间件
 * @param {object} opts { query, body, authorization }
 */
function runMiddleware(opts) {
  const req = {
    query: (opts && opts.query) || {},
    body: (opts && opts.body) || {},
    headers: (opts && opts.headers) || {},
    originalUrl: (opts && opts.url) || '/api/flags',
  };

  return new Promise(function (resolve) {
    testAuth(req, {}, function (err) {
      resolve({ req: req, err: err });
    });
  });
}

async function main() {
  console.log('══════ 亏了 · 测试账号通道测试 ══════\n');

  await seedUsers();

  /* ---------------------------------------------------------------------
   * ① 编号归一化（纯函数）
   * ------------------------------------------------------------------ */
  console.log('【编号归一化】');

  await test('usr_test_01 原样保留', function () {
    assert.strictEqual(testUserService.normalizeTestId('usr_test_01'), 'usr_test_01');
  });

  await test('"01" → usr_test_01', function () {
    assert.strictEqual(testUserService.normalizeTestId('01'), 'usr_test_01');
  });

  await test('"1" → usr_test_01（补零）', function () {
    assert.strictEqual(testUserService.normalizeTestId('1'), 'usr_test_01');
  });

  await test('"10" → usr_test_10', function () {
    assert.strictEqual(testUserService.normalizeTestId('10'), 'usr_test_10');
  });

  await test('"01号" → usr_test_01', function () {
    assert.strictEqual(testUserService.normalizeTestId('01号'), 'usr_test_01');
  });

  await test('空值 → null', function () {
    assert.strictEqual(testUserService.normalizeTestId(''), null);
    assert.strictEqual(testUserService.normalizeTestId(null), null);
    assert.strictEqual(testUserService.normalizeTestId(undefined), null);
  });

  await test('非法值 → null', function () {
    assert.strictEqual(testUserService.normalizeTestId('abc'), null);
    assert.strictEqual(testUserService.normalizeTestId('999'), null);
  });

  /* ---------------------------------------------------------------------
   * ② 开关关着 → 参数完全无效
   * ------------------------------------------------------------------ */
  console.log('\n【开关关闭时】');

  await test('开关关着：完全不介入（不改 Authorization）', async function () {
    realConfig.test.enabled = false;
    const r = await runMiddleware({
      query: { '测试账号编号': 'usr_test_01' },
      headers: { authorization: 'Bearer real_token' },
    });
    assert.ok(!r.err, '不应该报错');
    assert.strictEqual(r.req.headers.authorization, 'Bearer real_token',
      'Authorization 不该被改动');
  });

  await test('开关关着：不带参数也不介入', async function () {
    realConfig.test.enabled = false;
    const r = await runMiddleware({});
    assert.ok(!r.err);
    assert.strictEqual(r.req.headers.authorization, undefined);
  });

  /* ---------------------------------------------------------------------
   * ③ 开关打开
   * ------------------------------------------------------------------ */
  console.log('\n【开关打开时】');

  await test('开关开着但没带参数 → 不介入（正常走微信登录）', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({});
    assert.ok(!r.err);
    assert.strictEqual(r.req.headers.authorization, undefined);
  });

  await test('带参数 → 签发 token 并覆盖 Authorization', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'usr_test_01' } });
    assert.ok(!r.err, '不应该报错：' + (r.err && r.err.message));
    assert.ok(/^Bearer .+/.test(r.req.headers.authorization || ''),
      'Authorization 应该被覆盖成 Bearer <token>，实际：' + r.req.headers.authorization);
  });

  await test('token 在 session 表里真实存在（不是假 token）', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'usr_test_06' } });
    const token = (r.req.headers.authorization || '').replace('Bearer ', '');
    const sess = await memDb.queryOne('SELECT * FROM session WHERE token = ?', [token]);
    assert.ok(sess, 'session 表里应该有这一行');
    assert.strictEqual(sess.user_id, 'usr_test_06',
      'session 绑定的应该是选中的那个测试账号');
  });

  await test('同一个号重复请求 → 复用同一个 token（不刷 session 表）', async function () {
    realConfig.test.enabled = true;
    const a = await runMiddleware({ query: { '测试账号编号': 'usr_test_01' } });
    const b = await runMiddleware({ query: { '测试账号编号': 'usr_test_01' } });
    assert.strictEqual(a.req.headers.authorization, b.req.headers.authorization,
      '同一个测试账号应该复用同一个 token');
  });

  await test('参数放 body 里也认（POST 场景）', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ body: { '测试账号编号': 'usr_test_01' } });
    assert.ok(!r.err, '不应该报错');
    assert.ok(/^Bearer .+/.test(r.req.headers.authorization || ''));
  });

  /* ---------------------------------------------------------------------
   * ④ 安全闸门
   * ------------------------------------------------------------------ */
  console.log('\n【安全闸门】');

  await test('真实用户不能通过测试通道登录（主键不是 usr_test_ 开头）', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'usr_real_01' } });
    assert.ok(r.err, '应该报错');
    assert.strictEqual(r.err.code, 40001, '应该是参数错误（不是测试账号格式）');
  });

  await test('主键像测试号、但 openid 不对 → 权限错误（防绕过）', async function () {
    /* 造一个「主键是 usr_test_99，但 openid 是真实 openid」的号 ——
       模拟「有人伪造了一个测试号的主键来登录真实用户」的场景 */
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', ?, ?)`,
      ['usr_test_99', 'ox_real_99', '伪造号', 60, 0]
    );
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'usr_test_99' } });
    assert.ok(r.err, '应该报错');
    assert.strictEqual(r.err.code, 40300, '应该是权限错误');
  });

  await test('真实用户的 openid 前缀不对 → 归一化后查不到 → 明确报错', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'ox_real_01' } });
    assert.ok(r.err, '应该报错');
    assert.strictEqual(r.err.code, 40001, '应该是参数错误');
  });

  await test('不存在的号 → 明确报错（不静默降级成游客态）', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'usr_test_77' } });
    assert.ok(r.err, '应该报错');
    assert.strictEqual(r.err.code, 40400, '应该是找不到');
  });

  await test('格式不对 → 明确报错', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': '!!!' } });
    assert.ok(r.err, '应该报错');
    assert.strictEqual(r.err.code, 40001);
  });

  await test('错误信息是中文', async function () {
    realConfig.test.enabled = true;
    const r = await runMiddleware({ query: { '测试账号编号': 'usr_test_99' } });
    assert.ok(/[\u4e00-\u9fa5]/.test(r.err.message), '错误信息应该包含中文');
  });

  /* ---------------------------------------------------------------------
   * ⑤ 测试账号没有特权 —— 业务规则一样适用
   * ------------------------------------------------------------------ */
  console.log('\n【测试账号无特权】');

  const R = require('../src/domain/rules');

  await test('信用分 60 → 普通档：只能立 7 / 14 天（和真实用户一样）', function () {
    const rule = R.CREDIT_TIER_RULES[R.creditTierOf(60)];
    assert.deepStrictEqual(rule.periods, [7, 14]);
    assert.strictEqual(rule.depositMax, 500);
  });

  await test('新人保护：flags_created=0 时首个 7/14 天 Flag 免费', function () {
    const free = R.depositRequired(0, 7);
    assert.strictEqual(free.free, true);
    assert.strictEqual(free.amount, 0);
  });

  await test('flags_created=1 时必须付押金（06号 的处境）', function () {
    const free = R.depositRequired(1, 7);
    assert.strictEqual(free.free, false);
    assert.ok(free.amount > 0, '押金应该大于 0');
  });

  await test('测试账号读到的信用分 / 累计发起数与库里一致', async function () {
    const u = await testUserService.findUserById('usr_test_06');
    assert.strictEqual(testUserService.creditOf(u), 60);
    assert.strictEqual(testUserService.flagsCreatedOf(u), 1);
  });

  await test('测试账号的信用分低 → 同样立不了长周期（规则完全一致）', function () {
    const low = R.CREDIT_TIER_RULES[R.creditTierOf(45)];
    assert.deepStrictEqual(low.periods, [7], '受限档只能立 7 天');
    assert.strictEqual(low.depositMax, 200);
  });

  /* ---------------------------------------------------------------------
   * ⑥ 表结构自适应
   * ------------------------------------------------------------------ */
  console.log('\n【表结构自适应】');

  await test('探测到的用户表 / 列名与实际一致', async function () {
    const s = await testUserService.detectSchema();
    assert.strictEqual(s.userTable, 'user');
    assert.strictEqual(s.idColumn, 'id');
    assert.strictEqual(s.creditColumn, 'credit_score');
    assert.strictEqual(s.flagsCreatedColumn, 'flags_created');
    assert.strictEqual(s.openidColumn, 'openid');
  });

  await test('isTestUser 只认测试账号（主键 + openid 双条件）', async function () {
    const t = await testUserService.findUserById('usr_test_01');
    const r = await testUserService.findUserById('usr_real_01');
    assert.strictEqual(testUserService.isTestUser(t), true);
    assert.strictEqual(testUserService.isTestUser(r), false);
  });

  await test('能列出全部测试账号', async function () {
    const list = await testUserService.listTestUsers();
    assert.strictEqual(list.length, 2, '应该只列出 2 个测试账号，不含真实用户');
    const codes = list.map(function (u) { return testUserService.toAccount(u).code; });
    assert.ok(codes.indexOf('01号') >= 0, '应该有 01号');
    assert.ok(codes.indexOf('06号') >= 0, '应该有 06号');
  });

  await test('伪造的测试号（openid 不对）不会出现在列表里', async function () {
    const list = await testUserService.listTestUsers();
    const ids = list.map(function (u) { return String(u.id); });
    assert.ok(ids.indexOf('usr_test_99') < 0, 'openid 不对的号不该出现');
  });

  /* ---------------------------------------------------------------------
   * ⑦ 测试路由
   * ------------------------------------------------------------------ */
  console.log('\n【测试接口】');

  /* 用 supertest 风格：直接调路由的 handler。
     这里简单起见，用 mock 的 req/res 调 express 路由栈太麻烦，
     所以改为验证「路由挂载了 + 逻辑函数能跑通」——
     挂载由 tests/smoke.js 的「接口存在性」覆盖（39 个路由）。 */

  await test('/api/test 已挂载到 server', function () {
    const serverSrc = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.ok(serverSrc.indexOf("app.use('/api/test'") >= 0, 'server.js 里应该有 /api/test 挂载');
  });

  await test('testAuth 挂在业务路由之前（否则参数不生效）', function () {
    const serverSrc = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
    /* ⚠️ 注释里也提到了这些路径 —— 所以要取【真正那两行】的索引，
       也就是行首就是 app.use 的那两行 */
    const mwLine = serverSrc.split('\n').findIndex(function (l) {
      return /^\s*app\.use\('\/api',\s*require\('\.\/middleware\/testAuth'\)/.test(l);
    });
    const routeLine = serverSrc.split('\n').findIndex(function (l) {
      return /^\s*app\.use\('\/api\/flags'/.test(l);
    });
    assert.ok(mwLine >= 0, '应该有 testAuth 挂载（行首 app.use）');
    assert.ok(routeLine >= 0, '应该有 /api/flags 挂载');
    assert.ok(mwLine < routeLine,
      'testAuth 必须挂在业务路由之前（现在 testAuth 在第 ' + (mwLine + 1) +
      ' 行，/api/flags 在第 ' + (routeLine + 1) + ' 行）');
  });

  await test('配置里 test.enabled 默认是 false（安全默认）', function () {
    /* config.test 已经被我们改过了，这里检查 config.js 源码里的默认值 */
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'config.js'), 'utf8');
    assert.ok(/enabled:\s*bool\('TEST_MODE',\s*false\)/.test(src),
      'TEST_MODE 的默认值必须是 false');
  });

  /* ---------------------------------------------------------------------
   * 汇总
   * ------------------------------------------------------------------ */
  console.log('\n════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);

  if (failed) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log(`  · ${f.name}\n      ${f.message}`);
    });
    console.log('\n❌ 测试账号通道测试未通过');
    process.exit(1);
  }

  console.log('\n✅ 测试账号通道测试全部通过');
}

main().catch(function (e) {
  console.error('\n❌ 测试脚本本身出错：', e);
  process.exit(1);
});
