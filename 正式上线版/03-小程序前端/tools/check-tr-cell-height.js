'use strict';
/* ============================================================================
 * 亏了 · 物证照片格子（.tr-cell）高度体检
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   2026-12-05 用户反馈：见证席面板里【看不到照片】。
 *
 * 【根因】
 *   demo 的 .tr-cell 靠这一行撑成正方形：
 *       aspect-ratio:1;
 *   而小程序的 WXSS 转换器把 aspect-ratio 【整个删掉了】
 *   （tools/build-wxss.js 的 BANNED_DECLS —— 小程序基础库不支持）。
 *
 *   于是 tokens 里的 .tr-cell 变成：
 *       flex: 0 0 calc((100% - 42rpx) / 4);   ← 只有宽度
 *       （没有 height）
 *
 *   里面的 image 是 height:100% —— 父元素高度是 0，
 *   所以照片被压成 0 高度 → 【完全看不见】。
 *
 *   pages/flag/index.wxss 早就单独补过 height:160rpx（所以那页正常），
 *   但 witness（见证席面板）和 objection（异议页）都漏了。
 *
 * 【这个脚本查什么】
 *   1. 凡是用了 .tr-cell 的页面，本地 WXSS 里必须给出高度
 *   2. tokens.wxss / app.wxss 里【不能】有 aspect-ratio
 *      （说明转换器的白名单被改坏了）
 *
 * 【怎么跑】
 *   node tools/check-tr-cell-height.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');

let problems = 0;
function fail(msg) {
  console.log('  ✗ ' + msg);
  problems++;
}
function pass(msg) {
  console.log('  ✓ ' + msg);
}

console.log('\n══════ 物证照片格子高度体检 ══════\n');

/* ---------------------------------------------------------------------------
 * 一、先找出哪些页面用了 .tr-cell
 * ------------------------------------------------------------------------- */
const pagesDir = path.join(MP_DIR, 'pages');
const usedPages = [];

function walk(dir) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    if (!e.name.endsWith('.wxml')) return;
    const src = fs.readFileSync(full, 'utf8');
    if (src.indexOf('tr-cell') >= 0) usedPages.push(full);
  });
}
walk(pagesDir);

if (!usedPages.length) {
  console.log('  ℹ️ 没有页面用 .tr-cell（跳过）\n');
  process.exit(0);
}

console.log('  用到 .tr-cell 的页面：');
usedPages.forEach(function (f) {
  console.log('    · ' + path.relative(MP_DIR, f));
});
console.log('');

/* ---------------------------------------------------------------------------
 * 二、每个页面都得给出高度
 * ------------------------------------------------------------------------- */
usedPages.forEach(function (wxmlPath) {
  const pageDir = path.dirname(wxmlPath);
  const pageName = path.basename(pageDir);
  const wxssPath = path.join(pageDir, 'index.wxss');

  if (!fs.existsSync(wxssPath)) {
    fail(pageName + '：用了 .tr-cell，但没有 index.wxss');
    return;
  }

  const css = fs.readFileSync(wxssPath, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')      /* 去注释 */
    .replace(/\/\/.*$/gm, '');

  /* 找 .tr-cell 的规则，看里面有没有 height
     ⚠️ 只认【.tr-cell 这个盒子本身】的规则，
        不认「.tr-cell image」这种后代规则 ——
        后者写的是图片自己的尺寸，盒子没高度照样是 0。 */
  const rules = css.match(/[^{}]*\.tr-cell[^{}]*\{[^}]*\}/g) || [];
  const hasHeight = rules.some(function (r) {
    const sel = r.slice(0, r.indexOf('{')).trim();
    /* 选择器里如果带了后代（空格后面还有东西），就不是盒子本身的规则 */
    const parts = sel.split(/\s+/);
    const last = parts[parts.length - 1];
    /* last 必须是 .tr-cell 或 .tr-cell.xxx 这种「盒子自己」的形状 */
    if (!/^\.tr-cell(\.[\w-]+)*$/.test(last)) return false;
    const body = r.slice(r.indexOf('{'));
    return /(^|[\s;])height\s*:/.test(body);
  });

  if (hasHeight) {
    pass(pageName + '：.tr-cell 有明确的高度（照片能显示）');
  } else {
    fail(pageName + '：.tr-cell 没有高度 —— ' +
      'aspect-ratio 被转换器删掉了，照片会被压成 0 高度看不见。' +
      '需要在本页 index.wxss 里补 .tr-cell { height: 160rpx; }');
  }
});

/* ---------------------------------------------------------------------------
 * 三、tokens / app 里不能有 aspect-ratio
 * ------------------------------------------------------------------------- */
console.log('');
[
  path.join(MP_DIR, 'styles', 'tokens.wxss'),
  path.join(MP_DIR, 'app.wxss'),
].forEach(function (f) {
  if (!fs.existsSync(f)) return;
  const css = fs.readFileSync(f, 'utf8');
  if (/aspect-ratio\s*:/.test(css)) {
    fail(path.basename(f) + ' 里出现了 aspect-ratio —— 小程序不支持，' +
      '转换器（build-wxss.js 的 BANNED_DECLS）应该把它删掉');
  } else {
    pass(path.basename(f) + ' 里没有 aspect-ratio（转换器把它删干净了）');
  }
});

/* ---------------------------------------------------------------------------
 * 四、转换器的 BANNED_DECLS 里必须还有 aspect-ratio
 * ------------------------------------------------------------------------- */
console.log('');
const buildWxss = path.join(MP_DIR, 'tools', 'build-wxss.js');
if (fs.existsSync(buildWxss)) {
  const src = fs.readFileSync(buildWxss, 'utf8');
  if (/aspect-ratio/.test(src)) {
    pass('build-wxss.js 仍然把 aspect-ratio 列为不支持（转换器口径没被改坏）');
  } else {
    fail('build-wxss.js 里找不到 aspect-ratio —— ' +
      '如果转换器开始保留它，各页的高度口径就乱了');
  }
}

console.log('\n════════════════════════════════════');
if (problems > 0) {
  console.log('发现 ' + problems + ' 个问题\n');
  console.log('❌ 物证照片格子高度体检未通过\n');
  process.exit(1);
} else {
  console.log('全部通过\n');
  console.log('✅ 所有用到 .tr-cell 的页面都给了高度，照片能显示\n');
  process.exit(0);
}
