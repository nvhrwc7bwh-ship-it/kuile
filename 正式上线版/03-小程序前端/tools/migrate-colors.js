'use strict';
/* ============================================================================
 * 亏了 · 旧绿色主题 → 新橙色主题 颜色迁移
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   第一轮设计之前，小程序用的是「墨绿 + 米白」主题：
 *     #1F5F4E（主绿）  #F7F5F2（背景米）  #6B6560（文字灰）  ...
 *   现在要跟 demo 统一成「高饱和橙 + 暖白」：
 *     #FF6B00（品牌橙）  #FAF7F4（背景米）  #857A6F（文字灰）  ...
 *   全局样式（app.wxss）已经是新的了，
 *   但各页面自己的 wxss 里还留着旧色 —— 页面样式优先级更高，会盖掉全局，
 *   结果就是「首页是橙的、点进去还是绿的」。
 *   这个脚本把页面 wxss 里的旧色批量换成新色。
 *
 * 【颜色映射】
 *   墨绿 #1F5F4E → 品牌橙 #FF6B00
 *   深绿 #0E4438 → 深橙 #C94A00
 *   米白 #F7F5F2 → #FAF7F4
 *   灰字 #6B6560 → #857A6F
 *   ...
 *
 * 【用法】
 *   node tools/migrate-colors.js          ← 预览（不改文件）
 *   node tools/migrate-colors.js --write  ← 真的改
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const WRITE = process.argv.includes('--write');

/* ---------------------------------------------------------------------------
 * 颜色映射表
 * ---------------------------------------------------------------------------
 * 左边是旧的墨绿主题，右边是 demo 的高饱和橙主题。
 * 语义相同的才换 —— 不要做机械的字符串替换。
 * ------------------------------------------------------------------------- */
const MAP = {
  /* ---- 主色：墨绿 → 品牌橙 ---- */
  '#1F5F4E': '#FF6B00',   // 主品牌色
  '#0E4438': '#C94A00',   // 深色版
  '#2C2622': '#1C1613',   // 主文字

  /* ---- 背景 ---- */
  '#F7F5F2': '#FAF7F4',   // 页面底色
  '#EFECE7': '#F0E9E1',   // 次级块底
  '#E5E1DB': '#F0E8E0',   // 描边线
  '#D8D3CC': '#E6DACF',   // 深描边

  /* ---- 文字 ---- */
  '#6B6560': '#857A6F',   // 次要文字
  '#9A938A': '#B3A79A',   // 三级文字

  /* ---- 状态色 ---- */
  '#B3261E': '#C9302D',   // 失败红（demo 的 --rose 文字色）
  '#C2571A': '#E85A00',   // 橙红强调
  '#3F7A58': '#0A8A5C',   // 成功绿文字
  '#7A3A06': '#8A3D06',   // 橙底上的文字

  /* ---- 半透明叠加 ---- */
  'rgba(31, 95, 78, 0.10)': 'rgba(255, 107, 0, 0.10)',
  'rgba(31, 95, 78, 0.05)': 'rgba(255, 107, 0, 0.05)',
  'rgba(179, 38, 30, 0.10)': 'rgba(240, 65, 62, 0.10)',
  'rgba(179, 38, 30, 0.05)': 'rgba(240, 65, 62, 0.05)',
  'rgba(194, 87, 26, 0.10)': 'rgba(232, 90, 0, 0.10)',
  'rgba(194, 87, 26, 0.05)': 'rgba(232, 90, 0, 0.05)',
};

/* 收集要改的文件 */
const files = [];
['pages', 'components'].forEach(root => {
  const p = path.join(MP_DIR, root);
  if (!fs.existsSync(p)) return;
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      const q = path.join(d, n);
      if (fs.statSync(q).isDirectory()) walk(q);
      else if (n.endsWith('.wxss')) files.push(q);
    }
  })(p);
});

/* 大小写不敏感匹配 */
const entries = Object.keys(MAP).map(k => ({
  from: k,
  to: MAP[k],
  re: new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
}));

console.log(WRITE ? '【写入模式】' : '【预览模式】加 --write 才会真的改文件');
console.log('');

let changedFiles = 0;
let changedCount = 0;

files.forEach(f => {
  const src = fs.readFileSync(f, 'utf8');
  let out = src;
  const hits = [];

  entries.forEach(e => {
    const m = out.match(e.re);
    if (m) {
      hits.push(e.from + ' → ' + e.to + '  (×' + m.length + ')');
      changedCount += m.length;
      out = out.replace(e.re, e.to);
    }
  });

  if (out !== src) {
    changedFiles++;
    console.log(path.relative(MP_DIR, f));
    hits.forEach(h => console.log('   ' + h));
    if (WRITE) fs.writeFileSync(f, out, 'utf8');
  }
});

console.log('');
console.log((WRITE ? '已改写 ' : '将要改写 ') + changedFiles + ' 个文件，共 ' + changedCount + ' 处颜色');
if (!WRITE && changedFiles) {
  console.log('确认无误后执行：node tools/migrate-colors.js --write');
}
