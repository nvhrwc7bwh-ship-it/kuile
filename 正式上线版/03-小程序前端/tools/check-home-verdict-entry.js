'use strict';
/* ============================================================================
 * 亏了 · 首页「待判定」入口体检
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   2026-12-05 用户反馈：
 *     「已经有了待判定的节点，但是首页没有弹出原来待判定的窗口和按钮」
 *
 *   根因：首页那张「N 个判定等你点」的卡，条件写成了
 *        wx:if="{{mainFlag && taskCount > 0}}"
 *
 *   而 mainFlag = 【我自己】发起、且还在进行中的局。
 *   「N 个判定等你点」说的是【我作为见证席】的事 ——
 *   跟我自己有没有局【完全无关】。
 *
 *   所以那个条件等于：
 *     「我得先自己有个进行中的 Flag，才配看到『轮到你判定』」
 *
 *   用户的情况正是：
 *     我自己的局都结算完了（mainFlag = null），
 *     但我还在见证别人的局、那一局正等着我判定
 *     → 通知里有这条，首页却没有入口 → 找不到地方去判。
 *
 * 【这个脚本查什么】
 *   1. 首页待办卡片的条件【不能】再带上 mainFlag
 *   2. 这张卡必须在【三个状态分支之外】（不然空态下依然看不到）
 *   3. 「去处理」按钮的跳转目标还在（goWitnessPanel）
 *
 * 【怎么跑】
 *   node tools/check-home-verdict-entry.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const HOME_WXML = path.join(MP_DIR, 'pages', 'index', 'index.wxml');
const HOME_JS = path.join(MP_DIR, 'pages', 'index', 'index.js');

let problems = 0;
function fail(msg) {
  console.log('  ✗ ' + msg);
  problems++;
}
function pass(msg) {
  console.log('  ✓ ' + msg);
}

const wxml = fs.readFileSync(HOME_WXML, 'utf8');
const js = fs.readFileSync(HOME_JS, 'utf8');

/* 把 WXML 里的注释去掉 —— 否则注释里写的例子会被误判 */
const wxmlBody = wxml.replace(/<!--[\s\S]*?-->/g, '');

console.log('\n══════ 首页「待判定」入口体检 ══════\n');

/* ---------------------------------------------------------------------------
 * 一、找到那张待办卡片
 * ------------------------------------------------------------------------- */
const cardMatch = wxmlBody.match(/<view class="section" wx:if="\{\{([^"]*)\}\}">\s*<view class="card task-card">/);
if (!cardMatch) {
  fail('首页找不到「见证席待办」卡片（class="card task-card"）');
  console.log('\n❌ 检查未通过\n');
  process.exit(1);
}
const cond = cardMatch[1];
console.log('  找到待办卡片，条件 = {{' + cond + '}}');

/* ---------------------------------------------------------------------------
 * 二、条件里不能有 mainFlag
 * ------------------------------------------------------------------------- */
if (/mainFlag/.test(cond)) {
  fail('待办卡片的条件里还有 mainFlag —— ' +
    '「我作为见证席有判定要判」跟「我自己有没有进行中的局」是两件事，' +
    '用 mainFlag 兜住会导致「自己的局都结算完了 → 首页没有待判定入口」');
} else {
  pass('条件里没有 mainFlag（待判定跟我自己有没有局无关）');
}

/* ---------------------------------------------------------------------------
 * 三、条件必须真的看 taskCount
 * ------------------------------------------------------------------------- */
if (!/taskCount/.test(cond)) {
  fail('待办卡片的条件里没有 taskCount —— 没有待判定就不该显示这张卡');
} else {
  pass('条件里有 taskCount（有待判定才显示）');
}

/* ---------------------------------------------------------------------------
 * 四、这张卡必须在三个状态分支【之外】
 * ------------------------------------------------------------------------- */
/* 找出 <block wx:if / wx:elif / wx:else> ... </block> 的三个分支 */
const blocks = [];
const blockRe = /<block wx:(if|elif|else)[^>]*>/g;
let bm;
while ((bm = blockRe.exec(wxmlBody)) !== null) blocks.push(bm.index);

/* 卡片位置 */
const cardPos = wxmlBody.indexOf('card task-card');

/* 每个 <block> 的结束位置 —— 用简单的深度计数 */
function blockEndPositions(src) {
  const openRe = /<block\b[^>]*>/g;
  const closeRe = /<\/block>/g;
  const opens = [];
  const closes = [];
  let m;
  while ((m = openRe.exec(src)) !== null) opens.push(m.index);
  while ((m = closeRe.exec(src)) !== null) closes.push(m.index);
  const ends = [];
  closes.forEach(function (c) {
    /* 找到包住这个 </block> 的那个 <block> */
    let depth = 0;
    for (let i = 0; i < opens.length; i++) {
      if (opens[i] > c) break;
      /* 统计这个 open 到 close 之间有多少个 open 和 close */
      let d = 0;
      for (let j = 0; j < opens.length; j++) {
        if (opens[j] > opens[i] && opens[j] < c) d++;
      }
      for (let j = 0; j < closes.length; j++) {
        if (closes[j] > opens[i] && closes[j] < c) d--;
      }
      if (d === 0) { ends.push(c); return; }
    }
  });
  return ends;
}

const ends = blockEndPositions(wxmlBody);
const insideBlock = ends.some(function (e) {
  /* 找出包住它的 <block> 的起点 */
  let start = -1;
  for (const o of blocks) {
    if (o < cardPos && o < e) start = Math.max(start, o);
  }
  return start >= 0 && cardPos > start && cardPos < e;
});

if (insideBlock) {
  fail('待办卡片被包在某个 <block> 分支里 —— ' +
    '那意味着「空态」（我自己没有进行中的局）下这张卡还是看不到，' +
    '这正是用户反馈的那个 bug');
} else {
  pass('待办卡片在三个状态分支之外（空态下也能看到）');
}

/* ---------------------------------------------------------------------------
 * 五、跳转方法还在
 * ------------------------------------------------------------------------- */
if (!/bindtap="goWitnessPanel"/.test(wxmlBody)) {
  fail('待办卡片上的「去处理」按钮不见了');
} else {
  pass('「去处理」按钮还在');
}

if (!/goWitnessPanel\s*\(/.test(js)) {
  fail('index.js 里找不到 goWitnessPanel 方法 —— 点「去处理」会报错');
} else {
  pass('goWitnessPanel 方法还在');
}

/* ---------------------------------------------------------------------------
 * 六、前端确实算出了 taskCount
 * ------------------------------------------------------------------------- */
if (!/taskCount\s*:\s*pendings\.length/.test(js)) {
  fail('index.js 里没找到 taskCount 的赋值（buildWitnessData）');
} else {
  pass('taskCount 由 buildWitnessData 算出');
}

console.log('\n════════════════════════════════════');
if (problems > 0) {
  console.log('发现 ' + problems + ' 个问题\n');
  console.log('❌ 首页「待判定」入口体检未通过\n');
  process.exit(1);
} else {
  console.log('全部通过\n');
  console.log('✅ 首页的待判定入口不受「我自己有没有局」影响\n');
  process.exit(0);
}
