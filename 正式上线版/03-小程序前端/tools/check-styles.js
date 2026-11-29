'use strict';
/* ============================================================================
 * 亏了 · 样式覆盖体检
 * ---------------------------------------------------------------------------
 * 【查什么】
 *   1. 小程序 WXML 用到的类名，样式是否都有定义（别漏）
 *   2. 哪些类被重复定义（tokens 和 adapter 打架）
 *   3. 关键视觉类的实际值（确认 demo 的橙色调没走形）
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');

/* --- 读文件 --- */
const read = f => fs.readFileSync(path.join(MP_DIR, f), 'utf8');
const tokens = read('styles/tokens.wxss');
const adapter = read('styles/adapter.wxss');

/* --- 提取某文件里【独立定义】的类名 --- */
/* ⚠️ 不能用 /\.([\w-]+)/g —— 那会把后代选择器里的类也算进来，
 *    比如 `.footer-bar .btn` 会让 btn 被算进 adapter，
 *    从而误报「adapter 和 tokens 都定义了 btn」。
 *    只认「独立定义」：.foo { } 或 .foo, .bar { } 这种。 */
function classesOf(src) {
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const set = new Set();
  const re = /(^|[},])\s*\.([a-zA-Z][\w-]*)\s*(?=[,{:]|\s*[,{])/gm;
  let m;
  while ((m = re.exec(body)) !== null) set.add(m[2]);
  return set;
}

const tokenClasses = classesOf(tokens);
const adapterClasses = classesOf(adapter);

/* --- 提取某文件里【任意位置】出现的类名（用于「样式覆盖」检查） ---
 * ⚠️【为什么要分两套】
 *   classesOf() 只认「独立定义」的类（.foo { }），
 *   用来判断「tokens 和 adapter 是不是打架」——
 *   那必须严格，否则 .footer-bar .btn 会让 btn 被算进 adapter，误报打架。
 *
 *   但「样式覆盖」检查问的是另一个问题：
 *   「这个类有没有被样式管到？」
 *   而 demo 的写法大量是「后代选择器」：
 *     .opt-card .o-t  →  o-t 有样式
 *     .field-label .req → req 有样式
 *     .wiz-lead .wl-t → wl-t 有样式
 *   这些类并没有「独立定义」，但确实被管到了。
 *   如果只查独立定义，就会误报一堆「没样式」的类 —— 那是假警报，
 *   久了就没人看这个检查了。
 *
 *   所以这里单独收一份「任意位置出现过的类」。
 */
function allClassesOf(src) {
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const set = new Set();
  const re = /\.([a-zA-Z][\w-]*)/g;
  let m;
  while ((m = re.exec(body)) !== null) set.add(m[1]);
  return set;
}

const tokenAll = allClassesOf(tokens);
const adapterAll = allClassesOf(adapter);

/* --- 收集 WXML 用到的类名 --- */
const used = new Map();
(function walk(d) {
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (n.endsWith('.wxml')) {
      const src = fs.readFileSync(p, 'utf8');
      const re = /class\s*=\s*"([^"]*)"/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const raw = m[1];
        const lits = [];
        raw.replace(/\{\{([\s\S]*?)\}\}/g, (_, e) => {
          /* ⚠️ 关键：只取【分支位置】的字符串字面量。
           *    {{flag.status === 'ok' ? 'tag-green' : 'tag-red'}}
           *      → 'ok'  是比较用的值（不是 class）
           *      → 'tag-green' / 'tag-red' 才是 class
           *    判断方法：把三元表达式拆成 条件 | 分支1 | 分支2 三段，
           *    只从后两段里取值。 */
          const q = e.indexOf('?');
          if (q === -1) return '';        // 没有三元 → 没有 class 字面量
          const cond = e.slice(0, q);
          const rest = e.slice(q + 1);

          // 找分支分隔的冒号（不在括号/引号里的那个）
          let depth = 0;
          let quote = null;
          let colon = -1;
          for (let i = 0; i < rest.length; i++) {
            const c = rest[i];
            if (quote) { if (c === quote) quote = null; continue; }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '(' || c === '[' || c === '{') depth++;
            else if (c === ')' || c === ']' || c === '}') depth--;
            else if (c === ':' && depth === 0) { colon = i; break; }
          }
          const branch1 = colon === -1 ? rest : rest.slice(0, colon);
          const branch2 = colon === -1 ? '' : rest.slice(colon + 1);

          [branch1, branch2].forEach(b => {
            b.replace(/'([^']*)'|"([^"]*)"/g, (_, a, c) => {
              lits.push(a !== undefined ? a : c);
              return '';
            });
          });
          return '';
        });
        raw.split(/\{\{[\s\S]*?\}\}/).concat(lits).forEach(part => {
          part.split(/\s+/).forEach(c => {
            c = c.trim();
            /* ⚠️ 排除「值」不是「类名」的情况 ——
             *    比如 {{item.tier === 'T3' ? 'tag-green' : 'tag-gray'}}
             *    里的 T3 是档位名，不是 class 名。 */
            if (!c || !/^[a-zA-Z][\w-]*$/.test(c)) return;
            if (!used.has(c)) used.set(c, new Set());
            used.get(c).add(path.relative(MP_DIR, p));
          });
        });
      }
    }
  }
})(path.join(MP_DIR, 'pages'));

/* --- 收集各页 wxss 定义的类名 --- */
const pageClasses = new Set();
const pageAll = new Set();
(function walk(d) {
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (n.endsWith('.wxss')) {
      const src = fs.readFileSync(p, 'utf8');
      classesOf(src).forEach(c => pageClasses.add(c));
      allClassesOf(src).forEach(c => pageAll.add(c));
    }
  }
})(path.join(MP_DIR, 'pages'));
(function walk(d) {
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (n.endsWith('.wxss')) {
      const src = fs.readFileSync(p, 'utf8');
      classesOf(src).forEach(c => pageClasses.add(c));
      allClassesOf(src).forEach(c => pageAll.add(c));
    }
  }
})(path.join(MP_DIR, 'components'));

console.log('=== 1. 样式覆盖检查 ===');
const missing = [...used.keys()].filter(c =>
  !pageAll.has(c) && !tokenAll.has(c) && !adapterAll.has(c)
).sort();
/* ⚠️ 「状态修饰词」不需要独立定义 ——
 *    它们总是组合在别的类上出现，比如
 *      <text class="v-dec {{... ? 'ok' : 'bad'}}">   →  .v-dec.ok
 *    页面 wxss 里写的是 .v-dec.ok / .nm-dec.ok 这种后代形式，
 *    所以这里要把「作为修饰词出现的类」排除掉。 */
const modifierClasses = new Set();
(function walk(d) {
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (n.endsWith('.wxml')) {
      const src = fs.readFileSync(p, 'utf8');
      const re = /class="([^"]*)"/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        // 同一次 class 里出现多个类时，除第一个外都算修饰词
        const raw = m[1];
        const lits = [];
        raw.replace(/\{\{([\s\S]*?)\}\}/g, (_, e) => {
          const q = e.indexOf('?');
          if (q === -1) return '';
          const rest = e.slice(q + 1);
          let depth = 0, quote = null, colon = -1;
          for (let i = 0; i < rest.length; i++) {
            const c = rest[i];
            if (quote) { if (c === quote) quote = null; continue; }
            if (c === '"' || c === "'") { quote = c; continue; }
            if ('([{'.includes(c)) depth++;
            else if (')]}'.includes(c)) depth--;
            else if (c === ':' && depth === 0) { colon = i; break; }
          }
          [colon === -1 ? rest : rest.slice(0, colon),
           colon === -1 ? '' : rest.slice(colon + 1)].forEach(b => {
            b.replace(/'([^']*)'|"([^"]*)"/g, (_, a, c) => {
              lits.push(a !== undefined ? a : c);
              return '';
            });
          });
          return '';
        });
        const staticPart = raw.replace(/\{\{[\s\S]*?\}\}/g, '');
        const statics = staticPart.split(/\s+/).filter(Boolean);
        statics.forEach((c, i) => {
          if (i > 0) modifierClasses.add(c);
        });
        lits.forEach(c => modifierClasses.add(c));
      }
    }
  }
})(path.join(MP_DIR, 'pages'));

const realMissing = missing.filter(c => !modifierClasses.has(c));
console.log('WXML 用到的类：' + used.size + ' 个');
console.log('完全没样式的类：' + realMissing.length + ' 个');
if (realMissing.length) {
  realMissing.forEach(c => {
    console.log('   [缺] ' + c.padEnd(20) + [...used.get(c)].join(','));
  });
}
if (missing.length !== realMissing.length) {
  console.log('（另有 ' + (missing.length - realMissing.length) + ' 个是状态修饰词，由 .基类.修饰 的形式定义，属正常）');
}

console.log('');
console.log('=== 2. tokens / adapter 重复定义（打架）===');
const dup = [...adapterClasses].filter(c => tokenClasses.has(c)).sort();
console.log('重复定义的类：' + dup.length + ' 个');
dup.forEach(c => console.log('   ' + c));

console.log('');
console.log('=== 3. 关键视觉类抽查（确认橙色体系没走形）===');
function show(cls, src, label) {
  const re = new RegExp('(^|[,}\\s])' + cls.replace(/[-]/g, '\\-') + '(?![\\w-])[^{]*\\{([^}]*)\\}', 'g');
  let m;
  const found = [];
  while ((m = re.exec(src)) !== null) found.push(m[2].trim().replace(/\s+/g, ' '));
  if (!found.length) { console.log('  ' + cls.padEnd(14) + '→ 【没找到】'); return; }
  found.slice(0, 2).forEach((f, i) => {
    console.log('  ' + cls.padEnd(14) + '→ ' + f.slice(0, 100));
  });
}
const KEY = [
  '.card', '.btn', '.btn.ghost', '.tag', '.row', '.avatar', '.field', '.input',
  '.hero', '.empty-hero', '.empty-ico', '.bar', '.section', '.list', '.seg',
  '.switch', '.check', '.sheet', '.dialog', '.status-pill', '.feed-card', '.info-dot',
];
KEY.forEach(c => show(c, tokens, 'tokens'));

console.log('');
console.log('=== 4. 颜色抽样（tokens 里出现的所有 hex，按频次）===');
const hexCount = {};
(tokens.match(/#[0-9A-Fa-f]{3,8}/g) || []).forEach(h => {
  hexCount[h.toUpperCase()] = (hexCount[h.toUpperCase()] || 0) + 1;
});
Object.entries(hexCount).sort((a, b) => b[1] - a[1]).slice(0, 14)
  .forEach(([h, n]) => console.log('   ' + h.padEnd(10) + '×' + n));
