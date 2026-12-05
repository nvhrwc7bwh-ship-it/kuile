'use strict';
/* ============================================================================
 * 亏了 · 判定窗口倒计时口径体检
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   2026-12-05 用户口径：「不要用天，用小时倒计时。」
 *
 *   判定窗口是 48 小时 —— 写成「还剩 2 天」会让人以为【还有一整天】，
 *   「还剩 47 小时」才让人立刻意识到紧迫。
 *
 * 【这个脚本查什么】
 *   1. 前端 utils/date.js 的 fmtCountdownHours / fmtDurationHours
 *      · 【不能】出现「天」
 *      · 各个时间段的文案要正确
 *   2. 后端 witness.js 的 judgeDeadlineText / notificationService 的 remainText
 *      —— 两边口径必须一致（否则通知页和见证席面板对不上）
 *   3. 前端 utils/date.js 是不是真的被用上了（不能各处自己抄一份）
 *
 * 【怎么跑】
 *   node tools/check-countdown-hours.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
/* 正式上线版（03-小程序前端 的上一级）*/
const APP_DIR = path.resolve(MP_DIR, '..');

const DATE_JS = path.join(MP_DIR, 'utils', 'date.js');
const INDEX_JS = path.join(MP_DIR, 'pages', 'index', 'index.js');
const WITNESS_JS = path.join(APP_DIR, '02-后端', 'src', 'routes', 'witness.js');
const NOTIF_JS = path.join(APP_DIR, '02-后端', 'src', 'services', 'notificationService.js');

let problems = 0;
function fail(msg) {
  console.log('  ✗ ' + msg);
  problems++;
}
function pass(msg) {
  console.log('  ✓ ' + msg);
}

console.log('\n══════ 判定窗口倒计时口径体检 ══════\n');

/* ---------------------------------------------------------------------------
 * 一、前端 utils/date.js —— 跑一遍真实函数
 * ------------------------------------------------------------------------- */
const dateUtil = require(DATE_JS);

console.log('  ── 前端 utils/date.js ──');

/* 用固定基准时间测，避免依赖当前时间 */
const NOW = new Date('2026-12-05T12:00:00Z').getTime();
const H = 3600000;

const cases = [
  { name: '47 小时后',  delta: 47 * H,   want: '还剩 47 小时' },
  { name: '24 小时后',  delta: 24 * H,   want: '还剩 24 小时' },
  { name: '2 小时后',   delta: 2 * H,    want: '还剩 2 小时' },
  { name: '1 小时后',   delta: 1 * H,    want: '还剩 1 小时' },
  { name: '59 分钟',    delta: 59 * 60000, want: '还剩 59 分钟' },
  { name: '1 分钟',     delta: 60000,   want: '还剩 1 分钟' },
  { name: '刚过期',     delta: -1000,   want: '窗口已关闭' },
];

cases.forEach(function (c) {
  const at = NOW + c.delta;
  const got = dateUtil.fmtCountdownHours(at, NOW);
  if (got === c.want) {
    pass('倒计时「' + c.name + '」→ ' + got);
  } else {
    fail('倒计时「' + c.name + '」应为「' + c.want + '」，实际「' + got + '」');
  }
});

/* ⚠️ 关键：不能出现「天」 */
const dayText = dateUtil.fmtCountdownHours(NOW + 30 * H, NOW);
if (/天/.test(dayText)) {
  fail('倒计时里出现了「天」—— 判定窗口最长 48 小时，用天太粗：' + dayText);
} else {
  pass('倒计时里没有「天」（' + dayText + '）');
}

/* 时长版（不带「还剩」前缀）*/
const durCases = [
  { delta: 47 * H,     want: '47 小时' },
  { delta: 30 * 60000, want: '30 分钟' },
  { delta: -1,         want: '已结束' },
];
durCases.forEach(function (c) {
  const got = dateUtil.fmtDurationHours(NOW + c.delta, NOW);
  if (got === c.want) pass('时长「' + c.delta + 'ms」→ ' + got);
  else fail('时长应为「' + c.want + '」，实际「' + got + '」');
});

if (/天/.test(dateUtil.fmtDurationHours(NOW + 30 * H, NOW))) {
  fail('时长里出现了「天」');
} else {
  pass('时长里没有「天」');
}

/* ---------------------------------------------------------------------------
 * 二、前端首页用的是共享函数，不是自己抄一份
 * ------------------------------------------------------------------------- */
console.log('\n  ── 前端 pages/index/index.js ──');
const indexJs = fs.readFileSync(INDEX_JS, 'utf8');
if (/require\(['"]\.\.\/\.\.\/utils\/date['"]\)/.test(indexJs)) {
  pass('首页引入了 utils/date');
} else {
  fail('首页没有引入 utils/date —— 倒计时口径会各处走形');
}

/* 首页里不能再有一份自己算的「还剩 N 天」
   —— 要先把注释去掉，否则注释里解释「为什么不用天」也会被误判。 */
const indexJsNoComment = indexJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const homeLocalDays = indexJsNoComment.match(/还剩[^'"\n]*天/g);
if (homeLocalDays) {
  fail('首页里还有自己写的「天」口径：' + JSON.stringify(homeLocalDays));
} else {
  pass('首页没有自己写「天」口径');
}

/* ---------------------------------------------------------------------------
 * 三、后端两处口径
 * ------------------------------------------------------------------------- */
console.log('\n  ── 后端 ──');

function checkBackend(file, label, fnName) {
  const src = fs.readFileSync(file, 'utf8');
  const re = new RegExp('function ' + fnName + '\\s*\\([\\s\\S]*?\\n\\}');
  const m = src.match(re);
  if (!m) {
    fail(label + '：找不到函数 ' + fnName);
    return null;
  }
  /* 去掉注释再查 —— 注释里解释「为什么不用天」不该被误判 */
  const body = m[0]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  if (/天/.test(body)) {
    fail(label + '：' + fnName + ' 里还有「天」口径 —— 判定窗口最长 48 小时，用天太粗');
  } else {
    pass(label + '：' + fnName + ' 里没有「天」口径');
  }
  return body;
}

const witnessBody = checkBackend(WITNESS_JS, 'witness.js', 'judgeDeadlineText');
const notifBody = checkBackend(NOTIF_JS, 'notificationService.js', 'remainText');

/* 两边的分档必须一样：≥1 小时 → 小时，不足 → 分钟 */
if (witnessBody && notifBody) {
  const wHour = /hours\s*>=\s*1/.test(witnessBody);
  const nHour = /h\s*>=\s*1/.test(notifBody);
  if (wHour && nHour) {
    pass('后端两处分档一致（≥1 小时 → 小时，不足 1 小时 → 分钟）');
  } else {
    fail('后端两处分档不一致 —— 通知页和见证席面板显示会不一样');
  }
}

/* ---------------------------------------------------------------------------
 * 四、接口文档要同步
 * ------------------------------------------------------------------------- */
console.log('\n  ── 接口文档 ──');
const docPath = path.join(APP_DIR, '01-文档', '接口文档.md');
if (fs.existsSync(docPath)) {
  const doc = fs.readFileSync(docPath, 'utf8');
  /* ⚠️ 要找的是【表格里那一行】的说明（带「人话版倒计时」），
     不是 JSON 示例里的 deadlineText 字段。 */
  const row = doc.split('\n').filter(function (l) {
    return l.indexOf('deadlineText') >= 0 && l.indexOf('人话版倒计时') >= 0;
  })[0] || '';
  if (!row) {
    console.log('  ℹ️ 接口文档里没找到 deadlineText 的表格说明（跳过）');
  } else if (/还剩 \d+ 天/.test(row)) {
    fail('接口文档里 deadlineText 还写着「还剩 N 天」');
  } else if (/小时/.test(row)) {
    pass('接口文档已改成小时口径');
  } else {
    console.log('  ℹ️ 接口文档里没找到 deadlineText 的说明（跳过）');
  }
}

console.log('\n════════════════════════════════════');
if (problems > 0) {
  console.log('发现 ' + problems + ' 个问题\n');
  console.log('❌ 倒计时口径体检未通过\n');
  process.exit(1);
} else {
  console.log('全部通过\n');
  console.log('✅ 判定窗口倒计时统一用小时，不用天\n');
  process.exit(0);
}
