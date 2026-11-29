'use strict';
/* ============================================================================
 * 亏了 · 页面 JS 运行时体检
 * ---------------------------------------------------------------------------
 * 【查什么】
 *   Page({ data: {...} }) / Component({ data: {...} }) 的【声明块】里
 *   是否调用了 this.xxx —— 这类写法会让页面在【注册阶段】直接崩掉。
 *
 * 【为什么必须查】
 *   Page 的配置对象是在【文件被 require 的那一刻】被求值的。
 *   那时 `this` 还是 CommonJS 的模块上下文，**不是页面实例** ——
 *   页面方法要等 Page() 内部构造完实例之后才挂到 this 上。
 *
 *   所以在 data 里写：
 *       filterGroups: this.decorateFilterGroups({...})
 *   会直接抛：
 *       TypeError: this.decorateFilterGroups is not a function
 *   页面在注册阶段就崩了 —— 白屏，连 onLoad 都进不去。
 *
 *   ⚠️ 这类问题【预览器发现不了】：
 *   tools/preview.js 只做 WXML → HTML 的静态转换 + 注入 mock，
 *   **从不执行页面 JS**，所以 data 里写什么代码都测不出来。
 *   —— 这正是「必须在开发者工具里真跑一遍」的盲区。
 *
 * 【正确写法】
 *   ① 把逻辑提成【模块级纯函数】（不吃 this、不用 this.data）：
 *        function decorateFilterGroups(filter) { ... }
 *      然后在 data 里直接调用 decorateFilterGroups(...)。
 *   ② 或者 data 里先给空值，在 onLoad 里 setData 补上。
 *
 * 【怎么用】
 *   node tools/check-page-js.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const ROOTS = ['pages', 'components'];

/* ---------------------------------------------------------------------------
 * 工具：把注释和字符串内容抹掉，只留结构字符
 * ---------------------------------------------------------------------------
 * ⚠️ 必须抹掉，否则这些地方会误报：
 *   // 这个 this.xxx 是注释
 *   const s = "data: { xxx: this.foo }"   ← 字符串里的不是代码
 */
function mask(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let mode = 'code'; // code / line / block / sq / dq / tpl

  while (i < n) {
    const c = src[i];
    const c2 = src.substr(i, 2);

    if (mode === 'code') {
      if (c2 === '//') { mode = 'line'; out += '  '; i += 2; continue; }
      if (c2 === '/*') { mode = 'block'; out += '  '; i += 2; continue; }
      if (c === "'") { mode = 'sq'; out += ' '; i++; continue; }
      if (c === '"') { mode = 'dq'; out += ' '; i++; continue; }
      if (c === '`') { mode = 'tpl'; out += ' '; i++; continue; }
      out += c; i++; continue;
    }
    if (mode === 'line') {
      if (c === '\n') { mode = 'code'; out += '\n'; } else { out += ' '; }
      i++; continue;
    }
    if (mode === 'block') {
      if (c2 === '*/') { mode = 'code'; out += '  '; i += 2; continue; }
      out += (c === '\n' ? '\n' : ' '); i++; continue;
    }
    // 字符串
    const quote = mode === 'sq' ? "'" : (mode === 'dq' ? '"' : '`');
    if (c === '\\') { out += (c === '\n' ? '\n' : ' '); out += ' '; i += 2; continue; }
    if (c === quote) { mode = 'code'; out += ' '; i++; continue; }
    out += (c === '\n' ? '\n' : ' '); i++; continue;
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * 找出 `data: {` / `properties: {` 这类声明块的【范围】
 * ---------------------------------------------------------------------------
 * 返回 { start, end } —— start/end 是块内第一行/最后一行的行号（1 基）。
 */
function findBlocks(masked) {
  const lines = masked.split('\n');
  const blocks = [];

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/(^|[,{(\s])(data|properties)\s*:\s*\{/);
    if (!m) continue;

    // 从这一行开始做花括号配平
    let depth = 0;
    let started = false;
    let endLine = i;

    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === '{') { depth++; started = true; }
        else if (ch === '}') { depth--; }
      }
      if (started && depth <= 0) { endLine = j; break; }
      endLine = j;
    }

    blocks.push({
      key: m[2],
      startLine: i + 1,
      endLine: endLine + 1,
    });
    i = endLine; // 跳过块内，避免嵌套误判
  }

  return blocks;
}

let total = 0;
const problems = [];

function report(file, line, msg) {
  total++;
  problems.push({ file: path.relative(MP_DIR, file), line, msg });
}

/* ---------------------------------------------------------------------------
 * 扫文件
 * --------------------------------------------------------------------------- */
const files = [];
for (const r of ROOTS) {
  const p = path.join(MP_DIR, r);
  if (!fs.existsSync(p)) continue;
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      const q = path.join(d, n);
      if (fs.statSync(q).isDirectory()) walk(q);
      else if (n.endsWith('.js')) files.push(q);
    }
  })(p);
}

for (const f of files) {
  const raw = fs.readFileSync(f, 'utf8');
  const masked = mask(raw);
  const rawLines = raw.split('\n');
  const maskedLines = masked.split('\n');

  const blocks = findBlocks(masked);

  for (const b of blocks) {
    for (let ln = b.startLine; ln <= b.endLine; ln++) {
      const text = maskedLines[ln - 1];
      if (!text) continue;

      // 只看 this. 后面跟一个标识符（排除 this.data 这种也不该出现，但一并报）
      const m = text.match(/\bthis\s*\.\s*([A-Za-z_$][\w$]*)/);
      if (!m) continue;

      report(
        f, ln,
        `${b.key} 块里出现了 this.${m[1]} —— 页面注册阶段 this 还不是页面实例，会抛 ` +
        `"this.${m[1]} is not a function"` + ` 导致白屏。请提成模块级纯函数，或改到 onLoad 里 setData。`
      );
    }
  }

  /* ---- 额外检查：模块级函数里误用 this.data ---- */
  // 找顶层 function 声明（非 Page 对象内）
  const fnRe = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm;
  let fm;
  while ((fm = fnRe.exec(raw)) !== null) {
    const name = fm[1];
    const bodyStart = raw.slice(fm.index);
    // 粗略取函数体范围
    const openIdx = bodyStart.indexOf('{');
    if (openIdx < 0) continue;
    let depth = 0, endIdx = -1;
    for (let k = openIdx; k < bodyStart.length; k++) {
      if (bodyStart[k] === '{') depth++;
      else if (bodyStart[k] === '}') { depth--; if (depth === 0) { endIdx = k; break; } }
    }
    if (endIdx < 0) continue;
    const body = bodyStart.slice(0, endIdx);
    if (/\bthis\s*\.\s*data\b/.test(body)) {
      const line = raw.slice(0, fm.index).split('\n').length;
      report(
        f, line,
        `模块级函数 ${name}() 里用了 this.data —— 模块顶层没有页面实例，` +
        `取不到 data。请把它做成纯函数（参数传入），或改成 Page 的方法。`
      );
    }
  }
}

console.log('检查了 ' + files.length + ' 个页面 JS 文件');
console.log('');

if (!total) {
  console.log('✅ 全部通过 —— data/properties 里没有 this 调用，模块级函数也没有误用 this.data');
} else {
  console.log('❌ 发现 ' + total + ' 处问题：');
  console.log('');
  problems.forEach(p => {
    console.log('  ' + p.file + ':' + p.line);
    console.log('      ' + p.msg);
  });
}

process.exit(total ? 1 : 0);
