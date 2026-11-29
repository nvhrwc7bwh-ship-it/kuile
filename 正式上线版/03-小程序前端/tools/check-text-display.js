'use strict';
/* ============================================================================
 * 工具 · 检测「行内/块级」不匹配
 * ---------------------------------------------------------------------------
 * 【为什么需要这个】
 *   demo 的 HTML 里，标题和副标题是 <div>（块级，各占一行）；
 *   小程序里我们写的是 <text>（行内）。
 *   如果类名在 tokens 里【没有显式 display】，那它在小程序里就是行内 ——
 *   于是「标题」和「副标题」会挤在同一行上，看起来像文字重叠。
 *
 *   这个脚本把「WXML 里用 <text> + tokens 里没有 display」的类全列出来，
 *   方便逐个确认是不是真的踩坑了。
 *
 * 【怎么用】
 *   node tools/check-text-display.js
 * ========================================================================== */
const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const tokens = fs.readFileSync(path.join(MP_DIR, 'styles/tokens.wxss'), 'utf8');

/* --- tokens 里每个类的声明 ---
 * ⚠️ 一个类可能有多条规则（比如后面追加的「块级语义对齐」补了一条 display:block），
 *    这里要把【所有】规则拼起来 —— 只取最后一条会漏掉前面写的样式。
 *
 * ⚠️ 正则不能要求「前面必须是 } 或 ,」——
 *    build-wxss.js 输出的「块级语义对齐」那一段里，
 *    规则之间【只有一个换行】没有多余的 } 分隔（因为 body 里只有一个声明），
 *    加上前缀要求的话会漏掉一整段。
 *    这里不要求前缀，只要「.类名 { ... }」就收。 */
const decls = {};
const re = /\.([a-zA-Z][\w-]*)\s*\{([^}]*)\}/g;
let m;
while ((m = re.exec(tokens)) !== null) {
  if (!decls[m[1]]) decls[m[1]] = [];
  decls[m[1]].push(m[2]);
}

/* 把某个类的所有声明拼成一段（便于统一判断） */
function declOf(c) {
  return (decls[c] || []).join(' ');
}

/* --- WXML 里用 <text class="..."> 的类 --- */
const used = {};
(function walk(d) {
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    if (fs.statSync(p).isDirectory()) { walk(p); continue; }
    if (!n.endsWith('.wxml')) continue;
    const src = fs.readFileSync(p, 'utf8');
    const tre = /<text class="([^"]*)"/g;
    let t;
    while ((t = tre.exec(src)) !== null) {
      t[1].split(/\s+/).forEach(function (c) {
        if (!c || c.indexOf('{') >= 0) return;
        if (!used[c]) used[c] = [];
        used[c].push(path.relative(MP_DIR, p));
      });
    }
  }
})(path.join(MP_DIR, 'pages'));

/* --- 过滤：tokens 里没有 display 声明的 --- */
const risky = Object.keys(used).filter(function (c) {
  const d = declOf(c);
  if (!d) return false;
  return !/display\s*:/.test(d);
});

console.log('=== <text> 且 tokens 里没有 display 的类 ===');
console.log('（这些类在小程序里是行内，如果 demo 里是块级就会挤成一行）');
console.log('');
if (!risky.length) {
  console.log('✅ 没有可疑类 —— 所有 <text> 类都明确了 display');
} else {
  risky.forEach(function (c) {
    const d = declOf(c).replace(/\s+/g, ' ').trim();
    console.log('  ' + c.padEnd(20) + '[' + [...new Set(used[c])].join(',') + ']');
    console.log('      ' + d.slice(0, 90));
  });
}
