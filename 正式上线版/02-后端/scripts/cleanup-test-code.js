/**
 * 亏了 · 正式上线版 · 测试代码一键清理
 * ===========================================================================
 * 【这个脚本做什么】
 *   上线前，把「测试账号」这一整套东西从代码库里彻底拿掉：
 *     · 后端：3 个新增源文件 + 3 个脚本 + 4 个测试文件
 *     · 前端：登录页测试面板 + api.js 拦截段 + store.js 常量 + adapter 样式
 *
 * 【安全第一】
 *   · 默认是【演练模式】—— 只告诉你将要删什么，不会真的删
 *   · 加上 --apply 才真的动手
 *   · 每删一个文件都会先备份到 .cleanup-backup/ —— 删错了能找回来
 *   · 只删本脚本【明确列出来】的文件，不做任何通配符式的批量删除
 *   · 对被部分修改的文件（api.js / store.js / 登录页 / adapter.wxss），
 *     【不自动删】，而是提示手工处理 —— 因为它们同时含有业务代码
 *
 * 【为什么用 Node 而不是 shell 脚本】
 *   开发机是 Windows，没有 bash；
 *   而且这个项目所有工具链都是 Node —— 保持一致。
 *
 * 【怎么用】
 *   node scripts/cleanup-test-code.js            # 演练：看看会删什么
 *   node scripts/cleanup-test-code.js --apply    # 真删（会先备份）
 * ===========================================================================
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FRONT = path.resolve(ROOT, '..', '03-小程序前端');
const BACKUP = path.join(ROOT, '.cleanup-backup');

const APPLY = process.argv.indexOf('--apply') >= 0;

/* ---------------------------------------------------------------------------
 * 一、要【整份删掉】的文件
 * ------------------------------------------------------------------------- */

/** 后端：整份都是测试代码，删了不影响任何业务 */
const DELETE_WHOLE = [
  /* 后端 */
  ['backend', 'src/routes/test.js'],
  ['backend', 'src/middleware/testAuth.js'],
  ['backend', 'src/services/testUserService.js'],
  ['backend', 'scripts/seed-test-users.js'],
  ['backend', 'scripts/seed-witness-pool.js'],
  ['backend', 'scripts/backfill-interactions.js'],
  ['backend', 'scripts/cleanup-test-users.js'],
  ['backend', 'scripts/cleanup-test-code.js'],
  ['backend', 'tests/test-account.test.js'],
  ['backend', 'tests/cn-param.test.js'],
  ['backend', 'tests/e2e-test-account.js'],
  ['backend', 'tests/seed-witness-pool.test.js'],
  ['backend', 'tests/interaction-count.test.js'],
  ['backend', 'tests/mockdb-inject.js'],
  /* 前端 */
  ['frontend', 'tools/test-api-param.js'],
];

/* ---------------------------------------------------------------------------
 * 二、要【手工改】的文件（不能整份删 —— 里面混着业务代码）
 * ------------------------------------------------------------------------- */
const MANUAL = [
  ['backend', 'src/server.js', '删掉「测试账号通道」那一段挂载（2 行）'],
  ['backend', 'src/config.js', '删掉 test 配置块（test: { enabled: ... }）'],
  ['backend', '.env', '确认 TEST_MODE=false（或删掉这一行）'],
  ['backend', 'package.json', '删掉 seed:test / seed:test:pool / backfill:interactions / cleanup:test / test:account / test:cnparam / test:e2e / test:seedpool / test:interaction'],
  ['backend', 'package.json', '并从 test 那行里去掉 seed-witness-pool.test.js 和 interaction-count.test.js'],
  ['frontend', 'pages/login/index.js', '删掉测试面板的 4 个方法 + data 里的 test* 字段'],
  ['frontend', 'pages/login/index.wxml', '删掉 .test-box 那一整块'],
  ['frontend', 'utils/api.js', '删掉 withTestParam / TEST_PARAM / testLogin / testAccounts，以及两处 withTestParam(...) 调用'],
  ['frontend', 'utils/store.js', '删掉 TEST_USER_KEY 常量及其导出'],
  ['frontend', 'styles/adapter.wxss', '删掉「十二、登录页 · 测试账号面板」整段'],
  ['frontend', 'package.json', '删掉 check:apiparam script，并从 check 那行里去掉 test-api-param.js'],
  ['frontend', 'app.wxss', '跑一次 npm run build 重新生成'],
];

/* ---------------------------------------------------------------------------
 * 三、工具
 * ------------------------------------------------------------------------- */
function absOf(side, rel) {
  return path.join(side === 'backend' ? ROOT : FRONT, rel);
}

/** 建目录（递归） */
function mkdirp(dir) {
  if (fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  fs.mkdirSync(dir);
}

/* ---------------------------------------------------------------------------
 * 四、主流程
 * ------------------------------------------------------------------------- */
console.log('');
console.log('════════════════════════════════════════════');
console.log('  亏了 · 测试代码清理');
console.log('════════════════════════════════════════════');
console.log('');

if (APPLY) {
  console.log('  模式：【真删】（会先备份到 .cleanup-backup/）');
} else {
  console.log('  模式：【演练】—— 只报告，不删任何东西');
  console.log('        确认无误后加 --apply 再跑一次。');
}
console.log('');

/* ---- 整份删掉的文件 ---- */
console.log('【要删的文件】');
let deleted = 0;
let missing = 0;

DELETE_WHOLE.forEach(function (item) {
  const side = item[0];
  const rel = item[1];
  const src = absOf(side, rel);

  if (!fs.existsSync(src)) {
    console.log('  - ' + rel + '  （本来就不存在，跳过）');
    missing++;
    return;
  }

  if (APPLY) {
    const dst = path.join(BACKUP, side, rel);
    mkdirp(path.dirname(dst));
    fs.copyFileSync(src, dst);
    fs.unlinkSync(src);
    console.log('  ✓ 已备份并删除  ' + rel);
  } else {
    console.log('  · 将删除          ' + rel);
  }
  deleted++;
});

console.log('');
console.log('  共 ' + deleted + ' 个文件将被删除' + (missing ? '（跳过 ' + missing + ' 个不存在的）' : ''));

/* ---- 手工确认项 ---- */
console.log('');
console.log('【还要手工改的地方】');
console.log('  （这些文件里【混着业务代码】，所以本脚本不自动删 —— 避免误伤）');
MANUAL.forEach(function (item) {
  const side = item[0];
  const rel = item[1];
  const what = item[2];
  const src = absOf(side, rel);
  const mark = fs.existsSync(src) ? ' ' : '（不存在）';
  const tag = side === 'backend' ? '' : '03-小程序前端/';
  console.log('  ' + mark + tag + rel);
  console.log('      → ' + what);
});

console.log('');
if (APPLY) {
  console.log('  备份在：' + BACKUP);
  console.log('  确认没问题后，可以把 .cleanup-backup 一起删掉。');
} else {
  console.log('  （以上都是【手工确认】项 —— 本脚本不碰它们，避免误伤业务代码）');
}
console.log('');
