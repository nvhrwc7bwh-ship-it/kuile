'use strict';
/* ============================================================================
 * 亏了 · display 覆盖体检（防回归）
 * ---------------------------------------------------------------------------
 * 【查什么】
 *   「块级语义对齐」那一段（tokens.wxss 末尾自动生成的 display:block）
 *   会不会覆盖掉前面规则里已经写好的 display。
 *
 * 【为什么必须有这个检查】
 *   2026-11-29 踩过这个坑：
 *     build-wxss.js 收集「哪些类已经显式声明了 display」时，
 *     遇到逗号选择器就整条 return ——
 *     而别名展开会把 .btn 的声明复制给 .btn-primary，
 *     于是规则变成 `.btn,.btn-primary{display:inline-flex}`（带逗号），
 *     被整条跳过 → .btn 被当成「没写 display」→
 *     段末追加 `.btn{display:block}`（同优先级、源码在后、它赢）
 *     → 全站按钮的 inline-flex 变成 block，
 *       图标和文字不再居中，看起来就是「按键缺失、页面结构错乱」。
 *
 *   所以这个检查要盯两件事：
 *     ① 段末的 display:block 覆盖了谁的前置 display
 *     ② 被覆盖的那个 display 值，是不是「布局关键值」
 *        （flex / inline-flex / grid / inline-block）
 *
 * 【怎么跑】
 *   node tools/check-display-override.js
 *   （已纳入 npm run check）
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const tokens = fs.readFileSync(path.join(MP_DIR, 'styles/tokens.wxss'), 'utf8');

/* ---------------------------------------------------------------------------
 * 一、把 tokens.wxss 拆成「正文段」和「块级语义对齐段」
 * ------------------------------------------------------------------------- */
const MARK = '块级语义对齐（自动生成';
const markIdx = tokens.indexOf(MARK);
if (markIdx < 0) {
  console.log('⚠️  没找到「块级语义对齐」段 —— tokens.wxss 可能没重新生成过');
  console.log('   跑一次 npm run build 再检查');
  process.exit(1);
}
const head = tokens.slice(0, markIdx);
const seg = tokens.slice(markIdx);

/* ---------------------------------------------------------------------------
 * 二、收集正文段里每个类自己声明过的 display
 * ------------------------------------------------------------------------- */
/* Map<类名, {value, sel}> */
const selfDisplay = new Map();
const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
let m;
while ((m = ruleRe.exec(head)) !== null) {
  const sel = m[1].trim();
  const dm = m[2].match(/display\s*:\s*([^;]+)/);
  if (!dm) continue;
  const val = dm[1].trim();
  /* ⚠️ 必须按逗号切分 —— 这正是原 bug 的要害 */
  sel.split(',').forEach(part => {
    const s = part.trim();
    const cm = s.match(/^\.([\w-]+)$/);
    if (!cm) return;
    selfDisplay.set(cm[1], { value: val, sel: s });
  });
}

/* ---------------------------------------------------------------------------
 * 三、收集块级语义对齐段实际输出的类
 * ------------------------------------------------------------------------- */
const emitted = [];
const emitRe = /^\.([a-zA-Z][\w-]*)\s*\{\s*\n\s*display:block/gm;
let e;
while ((e = emitRe.exec(seg)) !== null) emitted.push(e[1]);

/* ---------------------------------------------------------------------------
 * 四、判定冲突
 * ------------------------------------------------------------------------- */
/* 这些 display 值一旦被覆盖成 block，布局就会塌 —— 必须零容忍 */
const LAYOUT_CRITICAL = ['flex', 'inline-flex', 'grid', 'inline-grid', 'inline-block'];

const problems = [];
emitted.forEach(function (cls) {
  const prev = selfDisplay.get(cls);
  if (!prev) return;
  if (prev.value === 'block') return;
  const critical = LAYOUT_CRITICAL.indexOf(prev.value) >= 0;
  problems.push({
    cls: cls,
    prev: prev.value,
    critical: critical,
    sel: prev.sel,
  });
});

/* ---------------------------------------------------------------------------
 * 五、额外检查：与 flex 类同元素共用的修饰类
 *    （如 .seg.sq-seg / .btn.block —— 这些修饰类在 demo 里本来没 display，
 *      追加 display:block 会毁掉父容器的 flex 布局）
 * ------------------------------------------------------------------------- */
const flexClasses = new Set();
selfDisplay.forEach(function (info, cls) {
  if (LAYOUT_CRITICAL.indexOf(info.value) >= 0 &&
      (info.value === 'flex' || info.value === 'inline-flex')) {
    flexClasses.add(cls);
  }
});

const coClassed = new Set();
function scanCoClasses(source) {
  const re = /class="([^"{]*)"/g;
  let mm;
  while ((mm = re.exec(source)) !== null) {
    const list = mm[1].split(/\s+/).filter(function (c) {
      return c && c.indexOf('{') < 0;
    });
    list.forEach(function (a) {
      if (!flexClasses.has(a)) return;
      list.forEach(function (b) {
        if (a !== b) coClassed.add(b);
      });
    });
  }
}
/* demo/js */
const DEMO_JS = path.resolve(MP_DIR, '../../..', 'demo/js');
try {
  fs.readdirSync(DEMO_JS).filter(function (f) {
    return f.endsWith('.js');
  }).forEach(function (f) {
    scanCoClasses(fs.readFileSync(path.join(DEMO_JS, f), 'utf8'));
  });
} catch (e) { /* 没有 demo 目录就跳过 */ }
/* 小程序 pages/ */
(function walk(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  names.forEach(function (n) {
    const p = path.join(dir, n);
    let st;
    try { st = fs.statSync(p); } catch (e) { return; }
    if (st.isDirectory()) { walk(p); return; }
    if (!n.endsWith('.wxml')) return;
    scanCoClasses(fs.readFileSync(p, 'utf8'));
  });
})(path.join(MP_DIR, 'pages'));

const coProblems = emitted.filter(function (cls) {
  return coClassed.has(cls);
});

/* ---------------------------------------------------------------------------
 * 六、输出
 * ------------------------------------------------------------------------- */
console.log('=== display 覆盖体检 ===');
console.log('块级语义对齐段输出的类：' + emitted.length + ' 个');
console.log('正文段里声明过 display 的类：' + selfDisplay.size + ' 个');

console.log('');
console.log('--- ① 覆盖了前置 display（布局关键值 = 必须为 0）---');
if (!problems.length) {
  console.log('  ✅ 没有任何类被覆盖 —— 正常');
} else {
  problems.forEach(function (p) {
    console.log('  ' + (p.critical ? '❌' : '⚠️ ') + ' .' + p.cls +
      '  前置 ' + p.prev + '（' + p.sel + '）→ 被改成了 block');
  });
}

console.log('');
console.log('--- ② 与 flex 类同元素的修饰类被降级（应为 0）---');
if (!coProblems.length) {
  console.log('  ✅ 没有 —— 正常');
} else {
  coProblems.forEach(function (c) {
    console.log('  ❌ .' + c + ' 与 flex 类同元素，却被降级成 block');
  });
}

const criticalCount = problems.filter(function (p) { return p.critical; }).length;
if (criticalCount || coProblems.length) {
  console.log('');
  console.log('❌ display 覆盖检查未通过');
  console.log('   根因多半在 tools/build-wxss.js 的「块级语义对齐」判定逻辑');
  console.log('   —— 逗号选择器必须逐段处理，且不能给「已有 display」和「与 flex 同元素」的类补 display:block');
  process.exit(1);
}

console.log('');
console.log('✅ 全部通过 —— 没有 display 被错误覆盖');
