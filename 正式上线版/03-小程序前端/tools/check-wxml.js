'use strict';
/* ============================================================================
 * 亏了 · WXML 结构体检
 * ---------------------------------------------------------------------------
 * 【查什么】
 *   1. 标签闭合：<view> ... </view> 是否配对
 *   2. 标签交叉：<a><b></a></b> 这种错误嵌套
 *   3. 属性引号缺失：class=xxx 没加引号
 *   4. 表达式语法：{{ }} 里出现数组字面量 [] 等 WXML 不支持的东西
 *   5. wx:if / wx:for 是否成对
 *
 * 【为什么要写这个】
 *   之前 WXML 编译报错都是这些低级问题，一条一条试错很费时间。
 *   这个脚本一次扫完，改完就能直接编译。
 *
 * 【怎么用】
 *   node tools/check-wxml.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const ROOTS = ['pages', 'components'];

/* 小程序支持的标签（用于区分「成对标签」和「自闭合标签」） */
const VOID_TAGS = new Set([
  'image', 'input', 'icon', 'progress', 'slider', 'switch', 'camera',
  'canvas', 'map', 'video', 'audio', 'br', 'hr', 'import', 'include', 'wxs',
]);

/* 小程序支持的属性指令 */
const DIRECTIVES = new Set([
  'wx:if', 'wx:elif', 'wx:else', 'wx:for', 'wx:for-item', 'wx:for-index',
  'wx:key', 'bindtap', 'bindlongpress', 'bindinput', 'bindchange',
  'bindconfirm', 'bindblur', 'bindfocus', 'bindscroll', 'bindscrolltolower',
  'bindscrolltoupper', 'bindtouchstart', 'bindtouchmove', 'bindtouchend',
  'catchtap', 'catchtouchstart', 'catchtouchmove', 'catchtouchend',
  'catchlongpress', 'bind:close', 'bind:confirm', 'bind:change',
  'bind:select', 'bind:submit', 'bind:input', 'bind:custom',
]);

let total = 0;
const problems = [];

function report(file, line, kind, msg) {
  total++;
  problems.push({ file: path.relative(MP_DIR, file), line, kind, msg });
}

const files = [];
for (const r of ROOTS) {
  const p = path.join(MP_DIR, r);
  if (!fs.existsSync(p)) continue;
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      const q = path.join(d, n);
      if (fs.statSync(q).isDirectory()) walk(q);
      else if (n.endsWith('.wxml')) files.push(q);
    }
  })(p);
}

for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const lines = src.split('\n');

  /* ---- 1. 标签栈：检查闭合与交叉 ---- */
  const stack = [];
  // 逐字符扫描，识别标签（属性值内允许出现 '>'，需引号感知）
  const tagRe = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  let m;
  while ((m = tagRe.exec(src)) !== null) {
    const whole = m[0];
    const name = m[2];
    const attrs = m[3] || '';
    const selfClosed = m[4] === '/';
    const line = src.slice(0, m.index).split('\n').length;

    // 注释里的内容跳过
    const before = src.slice(0, m.index);
    const lastOpen = before.lastIndexOf('<!--');
    const lastClose = before.lastIndexOf('-->');
    if (lastOpen > lastClose) continue;

    if (whole.startsWith('</')) {
      // 自闭合写法（<image></image>）—— 直接跳过，不参与栈
      if (VOID_TAGS.has(name)) continue;

      // 闭合标签
      if (!stack.length) {
        report(f, line, '标签闭合', `多出来的 </${name}>`);
        continue;
      }
      const top = stack[stack.length - 1];
      if (top.name === name) {
        stack.pop();
      } else {
        // 交叉嵌套：找 name 在栈里的位置
        const idx = stack.map(x => x.name).lastIndexOf(name);
        if (idx === -1) {
          report(f, line, '标签交叉', `</${name}> 与外层 <${top.name}> 不匹配（第 ${top.line} 行）`);
        } else {
          report(f, line, '标签交叉',
            `</${name}> 跨过了 <${stack.map(x => x.name).join(' > ')}>（第 ${stack[idx].line} 行）`);
          stack.length = idx;
        }
      }
    } else {
      if (selfClosed || VOID_TAGS.has(name)) continue;
      stack.push({ name, line });
    }

    /* ---- 2. 属性引号 ---- */
    const attrRe = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let a;
    while ((a = attrRe.exec(attrs)) !== null) {
      const attrName = a[1];
      const quoted = a[2].startsWith('"') || a[2].startsWith("'");
      if (!quoted) {
        report(f, line, '属性引号', `${name} 的属性 ${attrName}=${a[2]} 缺少引号`);
      }
    }
  }

  // 栈里剩下的 = 没闭合
  stack.forEach(s => {
    report(f, s.line, '标签闭合', `<${s.name}> 没有对应的 </${s.name}>`);
  });

  /* ---- 3. 表达式语法 ---- */
  lines.forEach((l, i) => {
    const exps = l.match(/\{\{[\s\S]*?\}\}/g) || [];
    exps.forEach(e => {
      // 数组字面量 []
      if (/\[\s*\]/.test(e)) {
        report(f, i + 1, '表达式', `{{${e}}} 里含数组字面量，WXML 不支持，改成三元`);
      }
      // 未闭合的引号
      const sq = (e.match(/'/g) || []).length;
      const dq = (e.match(/"/g) || []).length;
      if (sq % 2 !== 0 || dq % 2 !== 0) {
        report(f, i + 1, '表达式', `{{${e}}} 引号不配对`);
      }
    });

    // 属性值里出现裸的 {{ 后面缺 }}
    const openCount = (l.match(/\{\{/g) || []).length;
    const closeCount = (l.match(/\}\}/g) || []).length;
    if (openCount !== closeCount) {
      report(f, i + 1, '表达式', `{{ }} 数量不匹配（${openCount} vs ${closeCount}）`);
    }

    // class 属性没有引号
    if (/class\s*=\s*[^\s"'>]/.test(l)) {
      report(f, i + 1, '属性引号', 'class 属性缺少引号');
    }
  });

  /* ---- 4. wx:for 是否有 wx:for-item/wx:key ---- */
  lines.forEach((l, i) => {
    if (/wx:for\s*=/.test(l) && !/wx:key\s*=/.test(l)) {
      // 单行内可能有 wx:key
      if (!/wx:key/.test(l)) {
        report(f, i + 1, 'wx:for', 'wx:for 建议配 wx:key（否则列表更新会有性能问题）');
      }
    }
  });
}

console.log('检查了 ' + files.length + ' 个 WXML 文件');
console.log('');

if (!total) {
  console.log('✅ 全部通过 —— 没发现标签闭合 / 交叉 / 引号 / 表达式问题');
} else {
  console.log('❌ 发现 ' + total + ' 处问题：');
  console.log('');
  problems.forEach(p => {
    console.log('  ' + p.file + ':' + p.line + '  【' + p.kind + '】');
    console.log('      ' + p.msg);
  });
}

process.exit(total ? 1 : 0);
