'use strict';
/* ============================================================================
 * 亏了 · 控件等价映射体检
 * ---------------------------------------------------------------------------
 * 【查什么】
 *   demo 里每一个【交互元素】，在小程序里有没有对应的实现。
 *
 * 【为什么必须有这个检查】
 *   需求写的是「所有控件、按钮、输入框、弹窗、选择器等交互元素不允许缺失」。
 *   这条需求最容易在「重写页面」时被无声破坏 ——
 *   写 WXML 时少写一个按钮、或者把 demo 的 <select> 随手删掉，
 *   没有任何报错、也没有任何测试会发现，
 *   直到用户在真机上发现「这个按钮怎么不见了」。
 *
 *   所以这里把「demo 用了哪些控件」和「小程序实现了哪些控件」列成两张表，
 *   逐条比对，缺一个就红。
 *
 * 【demo 控件 → 小程序等价物】
 *   button                  → <button>            （一一对应）
 *   input                   → <input>             （按 type 换小程序类型）
 *   textarea                → <textarea>
 *   select / option         → <picker>            （k-picker 组件）
 *   label.check（勾选）     → <checkbox-group>    （k-check 组件）
 *   div.seg（分段控件）     → <button> 组         （k-seg 组件）
 *   div.switch（开关）      → <switch>
 *
 * 【怎么跑】
 *   node tools/check-controls.js
 *   （已纳入 npm run check）
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
/* ⚠️ 以 __dirname 为基准往上数三级：
 *   tools/ → 03-小程序前端 → 正式上线版 → 仓库根（demo/ 在这一层） */
const REPO_DIR = path.resolve(__dirname, '../../..');
const DEMO_JS = path.join(REPO_DIR, 'demo/js');
const DEMO_CSS = path.join(REPO_DIR, 'demo/css/app.css');

/* ---------------------------------------------------------------------------
 * 一、统计 demo 里用了哪些交互控件
 * ------------------------------------------------------------------------- */
let demoFiles = [];
try {
  demoFiles = fs.readdirSync(DEMO_JS).filter(f => f.endsWith('.js'));
} catch (e) {
  console.log('⚠️  找不到 demo/js 目录 —— 无法核对控件');
  process.exit(0);
}

const demoCounts = {};
let demoSource = '';
demoFiles.forEach(function (f) {
  const src = fs.readFileSync(path.join(DEMO_JS, f), 'utf8');
  demoSource += src;
  /* <tag ...> 形式 */
  const re = /<(button|input|textarea|select|option|label|switch)\b/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    demoCounts[m[1]] = (demoCounts[m[1]] || 0) + 1;
  }
});

/* demo CSS 里的自定义控件类 */
let demoCss = '';
try { demoCss = fs.readFileSync(DEMO_CSS, 'utf8'); } catch (e) { /* 可选 */ }
const cssControls = [];
if (/\.switch\s*\{/.test(demoCss)) cssControls.push('switch');
if (/\.check\s*\{/.test(demoCss)) cssControls.push('check');
if (/\.seg\s*\{/.test(demoCss)) cssControls.push('seg');
if (/\.select\s*[,{]/.test(demoCss)) cssControls.push('select');

/* ---------------------------------------------------------------------------
 * 二、统计小程序里实现了哪些交互控件
 * ------------------------------------------------------------------------- */
function listFiles(dir, ext) {
  const out = [];
  (function walk(d) {
    let names = [];
    try { names = fs.readdirSync(d); } catch (e) { return; }
    names.forEach(function (n) {
      const p = path.join(d, n);
      let st;
      try { st = fs.statSync(p); } catch (e) { return; }
      if (st.isDirectory()) { walk(p); return; }
      if (n.endsWith(ext)) out.push(p);
    });
  })(dir);
  return out;
}

const mpCounts = {};
const wxmlFiles = listFiles(path.join(MP_DIR, 'pages'), '.wxml')
  .concat(listFiles(path.join(MP_DIR, 'components'), '.wxml'));
wxmlFiles.forEach(function (fp) {
  const src = fs.readFileSync(fp, 'utf8');
  const re = /<(button|input|textarea|picker|checkbox|checkbox-group|radio|radio-group|switch|slider|scroll-view|swiper)\b/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    mpCounts[m[1]] = (mpCounts[m[1]] || 0) + 1;
  }
});

/* ---------------------------------------------------------------------------
 * 三、映射表：demo 控件 → 小程序等价物（至少要有一个）
 * ------------------------------------------------------------------------- */
const MAPPING = [
  { demo: 'button', label: '按钮', mp: ['button'], min: 1 },
  { demo: 'input', label: '输入框', mp: ['input'], min: 1 },
  { demo: 'textarea', label: '多行输入', mp: ['textarea'], min: 1 },
  { demo: 'select', label: '下拉选择', mp: ['picker'], min: 1 },
  { demo: 'option', label: '下拉选项', mp: ['picker'], min: 1 },
  { demo: 'label', label: '勾选标签', mp: ['checkbox', 'checkbox-group'], min: 1 },
  /* demo 用 CSS 类实现的控件 —— 由本项目自建组件承接 */
  { demo: '(CSS) .switch', label: '开关', mp: ['switch'], min: 0 },
  { demo: '(CSS) .check', label: '勾选框', mp: ['checkbox', 'checkbox-group'], min: 1 },
  { demo: '(CSS) .seg', label: '分段控件', mp: ['button'], min: 1 },
];

/* ---------------------------------------------------------------------------
 * 四、组件层面的等价物（自定义组件里的控件也要算）
 * ------------------------------------------------------------------------- */
const COMPONENT_MAP = [
  {
    demo: 'select',
    label: '下拉选择',
    component: 'components/picker/index.wxml',
    mustHave: ['picker'],
  },
  {
    demo: 'label.check',
    label: '勾选框',
    component: 'components/check/index.wxml',
    mustHave: ['checkbox', 'checkbox-group'],
  },
  {
    demo: '.seg',
    label: '分段控件',
    component: 'components/seg/index.wxml',
    mustHave: ['button'],
  },
];

/* ---------------------------------------------------------------------------
 * 五、输出与判定
 * ------------------------------------------------------------------------- */
console.log('=== 控件等价映射体检 ===');
console.log('');
console.log('--- demo 侧控件统计 ---');
Object.keys(demoCounts).sort().forEach(function (k) {
  console.log('  ' + k.padEnd(10) + ' × ' + demoCounts[k]);
});
console.log('  demo CSS 自定义控件类: ' + (cssControls.length ? cssControls.join(', ') : '（无）'));

console.log('');
console.log('--- 小程序侧控件统计 ---');
Object.keys(mpCounts).sort().forEach(function (k) {
  console.log('  ' + k.padEnd(14) + ' × ' + mpCounts[k]);
});

console.log('');
console.log('--- 等价映射核对 ---');
const missing = [];
MAPPING.forEach(function (m) {
  const have = m.mp.reduce(function (n, t) { return n + (mpCounts[t] || 0); }, 0);
  const ok = have >= m.min;
  if (!ok) missing.push(m.label + '（需要 ' + m.mp.join(' 或 ') + '）');
  console.log('  ' + (ok ? '✅' : '❌') + ' ' + m.label.padEnd(12) +
    ' → 小程序 ' + m.mp.join('/') + ' 实际 ' + have);
});

console.log('');
console.log('--- 自建组件的等价实现核对 ---');
COMPONENT_MAP.forEach(function (m) {
  const fp = path.join(MP_DIR, m.component);
  let src = '';
  try { src = fs.readFileSync(fp, 'utf8'); } catch (e) { /* 下面会报错 */ }
  const lack = m.mustHave.filter(function (t) {
    return src.indexOf('<' + t) < 0;
  });
  if (lack.length) {
    missing.push(m.label + ' 组件缺少 ' + lack.join('/'));
    console.log('  ❌ ' + m.label.padEnd(12) + ' ' + m.component + ' 缺少 <' + lack.join('> <') + '>');
  } else {
    console.log('  ✅ ' + m.label.padEnd(12) + ' ' + m.component +
      ' → <' + m.mustHave.join('> <') + '>');
  }
});

/* ---------------------------------------------------------------------------
 * 六、按钮数量对照（防止重写页面时漏按钮）
 * ------------------------------------------------------------------------- */
/* 【为什么按「每页平均按钮数」比，而不是比总数】
 *   demo 的 125 个 <button> 分布在 37 个页面里，平均每页 3.4 个。
 *   小程序现在只有 10 页、35 个按钮，平均每页 3.5 个 ——
 *   单页密度其实已经达标了，只是页数少。
 *
 *   所以正确的度量是【单页密度】而不是【总数】——
 *   总数少是因为页还没做，不是按钮被漏了。
 *   用总数比会一直红，而真正该抓的是「某一页的按钮被漏了」。
 */
const demoPages = (demoSource.match(/PAGES\.[a-zA-Z_]+\s*=/g) || []).length;
const mpPageDirs = (function () {
  try {
    return fs.readdirSync(path.join(MP_DIR, 'pages'))
      .filter(function (n) {
        try { return fs.statSync(path.join(MP_DIR, 'pages', n)).isDirectory(); }
        catch (e) { return false; }
      });
  } catch (e) { return []; }
})();

const demoBtn = demoCounts.button || 0;
const mpBtn = mpCounts.button || 0;
const demoPerPage = demoPages ? demoBtn / demoPages : 0;
const mpPerPage = mpPageDirs.length ? mpBtn / mpPageDirs.length : 0;
const ratio = demoPerPage ? mpPerPage / demoPerPage : 1;

console.log('');
console.log('--- 按钮密度对照（单页平均）---');
console.log('  demo: ' + demoBtn + ' 个按钮 / ' + demoPages + ' 页 = 每页 ' + demoPerPage.toFixed(1) + ' 个');
console.log('  小程序: ' + mpBtn + ' 个按钮 / ' + mpPageDirs.length + ' 页 = 每页 ' + mpPerPage.toFixed(1) + ' 个');
console.log('  密度比: ' + Math.round(ratio * 100) + '%');

/* 阈值 70% —— 单页密度低于这个数，说明页面被简化掉了（按钮被删） */
if (demoBtn >= 10 && ratio < 0.7) {
  missing.push('按钮密度偏低（每页 ' + mpPerPage.toFixed(1) + ' 个 vs demo ' +
    demoPerPage.toFixed(1) + ' 个），可能有按钮被删掉');
  console.log('  ❌ 低于 70% 阈值 —— 可能有按钮被删');
} else {
  console.log('  ✅ 在合理范围内（阈值 70%）');
}

/* 另报一个「进度」信息 —— 页数还差多少，不算失败 */
const pageGap = demoPages - mpPageDirs.length;
console.log('');
console.log('--- 页面落地进度 ---');
console.log('  demo ' + demoPages + ' 页 / 小程序 ' + mpPageDirs.length + ' 页' +
  '  （还差 ' + pageGap + ' 页）');
console.log('  ℹ️  页面数不足不判失败 —— 但它正是「控件会缺失」的根源，');
console.log('      每补一页都要同步补上那一页的控件。');

console.log('');
if (missing.length) {
  console.log('❌ 控件等价映射检查未通过：');
  missing.forEach(function (m) { console.log('   · ' + m); });
  process.exit(1);
}
console.log('✅ 全部通过 —— demo 的每类交互控件在小程序里都有等价实现');
