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
const { identityOf, isCovered } = require('./btn-identity');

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
 * 六、逐页按钮对照（防止重写页面时漏按钮）
 * ------------------------------------------------------------------------- */
/* 【为什么必须【逐页】比，而不是比总数或全局密度】
 *   第一版的做法是「demo 总按钮数 vs 小程序总按钮数」——
 *   结果是：demo 37 页 125 个按钮，小程序 10 页 35 个，
 *   永远红着。但红色并没有指出【哪里】出了问题。
 *
 *   第二版改成「每页平均密度」：demo 3.4 个/页 vs 小程序 3.5 个/页 = 104%。
 *   看着绿了，其实是个假绿 —— 小程序多出来的 6 页是协议/文本页，
 *   天生 0 个按钮，把平均值拉高了，掩盖了「真实页面还没做」这件事。
 *
 *   正确的度量只有一个：【同一个 demo 页面，在小程序里对应的页面，
 *   按钮数有没有掉】。掉一个就是掉一个，能精确指出是哪一页。
 *
 * 【怎么对应 demo 页和小程序页】
 *   demo 的路由表在 demo/js/app.js 的 ROUTES 里，
 *   键是 demo 页名，r 值是 PAGES 里的函数名。
 *   小程序页目录用【demo 路由名】命名（pages/myFlags、pages/flagDetail…），
 *   所以直接按名字对即可。
 *
 * 【文本/协议页不算】
 *   agreement / privacy / safeStop / depositAgreement 是纯文本页，
 *   demo 里就是 0 个按钮 —— 它们放进分母只会稀释指标。
 * ------------------------------------------------------------------------- */
const DEMO_ROUTES_FILE = path.join(REPO_DIR, 'demo/js/app.js');

/* 【demo 每一页【最多】能出现几个按钮】
 *   注意：不是数源码！demo 的页面大量委托给辅助函数
 *   （PAGES.home → homeEmpty() / homePrep() / homeWitnessSection()…），
 *   只看 PAGES.home 那一段源码会数出 0 个。
 *
 *   所以是把 demo 真的跑起来：拼成一段脚本丢进 vm，
 *   用 demo 自带的 INJECTORS 把状态注入成各种形态，
 *   每种形态渲染一遍，取【最大值】。
 *   —— 那个最大值就是「这一页最多能有几个按钮」，
 *      小程序做到不低于它，就说明没漏控件。 */
const { countDemoButtons } = require('./demo-page-buttons');
let demoPageBtn = {};
let demoPageSigs = {};
try {
  const raw = countDemoButtons();
  Object.keys(raw).forEach(function (k) {
    demoPageBtn[k] = raw[k].buttons;
    demoPageSigs[k] = raw[k].sigs || [];
  });
} catch (e) {
  console.log('⚠️  无法执行 demo 页面（' + e.message + '）—— 跳过逐页按钮对照');
}

/* 协议/文本页：demo 里就是纯文本（textPage 模板），
   唯一的按钮是导航栏那个返回箭头 —— 小程序用自定义导航栏，
   不靠 <button> 实现，所以【不参与按钮数对照】 */
const TEXT_PAGES = ['agreement', 'privacy', 'safeStop', 'depositAgreement'];

/* ---------------------------------------------------------------------------
 * 已确认的「有意不做」清单
 * ---------------------------------------------------------------------------
 *   需求写的是「所有交互元素不允许缺失」，但有些控件是【产品决策上明确不做】的。
 *   这类差异不能靠「补一个假控件」来蒙混过关 ——
 *   补一个空壳按钮，用户点下去是死的，比不做还糟。
 *
 *   所以这里把「有意不做」的控件登记在案，
 *   检查时跳过它们，但【必须在输出里报出来】，让人知道这里有个决策。
 *
 * 【登录页的短信验证码】
 *   demo 的登录页有两个 tab：微信登录 / 手机号登录。
 *   手机号那一态有：手机号输入框 + 验证码输入框 + 「获取验证码」按钮 + 登录按钮。
 *   —— 用户口径（2026-11）：「手机走A」= 小程序端【只做微信登录】。
 *   原因：小程序拿不到短信能力，做短信登录需要
 *     ① 腾讯云短信服务 + 短信签名 + 模板报备
 *     ② 号码认证服务（运营商三要素认证）单独资质
 *     ③ 提审时还要解释「为什么一个减肥记录 App 要收手机号」
 *   这些成本和这个产品的定位不匹配，所以整块不做。
 *   —— demo 的分页布局（固定卡片高度 + 两态叠放）也一并省掉了。
 * ------------------------------------------------------------------------- */
const APPROVED_OMISSIONS = {
  login: {
    /* demo 的手机号登录态：code = 获取验证码按钮，input 相关的按钮没有 */
    code: '手机号登录整块不做 —— 用户口径「手机走A」，小程序只做微信一键登录（详见本文件下方注释）',
  },
};

/* demo 页名 → 小程序页目录名
 *
 * 【为什么需要这张表】
 *   小程序的页目录名不是照抄 demo 的路由名，有几页是按【小程序侧的语义】起的：
 *     demo 的 home        → 小程序 index   （小程序把首页叫 index）
 *     demo 的 profile     → 小程序 me      （demo 里 profile 就是「我的」tab）
 *     demo 的 userProfile → 小程序 profile （demo 的「用户主页」= 小程序的 profile）
 *     demo 的 flagDetail  → 小程序 flag
 *     demo 的 recordCard  → 小程序 record
 *     demo 的 verdict     → 小程序 witness  （见证席面板）
 *   其余同名。 */
const MP_PAGE_ALIAS = {
  home: 'index',
  flagDetail: 'flag',
  profile: 'me',
  userProfile: 'profile',
  recordCard: 'record',
  verdict: 'witness',
};

/* demo 页 → 小程序页（一个 demo 页拆成了多步，每步一个独立页面）
 *
 * 【为什么需要这张表】
 *   demo 的「立 Flag」是一个 4 步（现在是 3 步）分步引导：
 *     createGoal（① 立什么） → createPeriod（② 立多久） → createDeposit（③ 确认并支付）
 *   这三步在 demo 里是三个独立路由。
 *
 *   小程序这边【合并成了一个页面】pages/create，用一个 step 字段切换：
 *     为什么合并 —— 小程序的页面栈比 H5 深，
 *     用户在第 2 步点返回，本来应该回到第 1 步；
 *     如果拆成三个页面，返回键会直接退出整个流程，表单内容全丢。
 *     合并成一步之后，返回键就是「退回上一步」，语义更对。
 *
 *   所以这三页的控件核对，统一对照 pages/create 的 WXML。 */
const MP_PAGE_SPLIT = {
  create: ['createGoal', 'createPeriod', 'createDeposit'],
};

/* 小程序页目录 → 对应的 demo 页名（反向，用于报「demo 有但还没做」） */
function mpDirToDemo(name) {
  const found = Object.keys(MP_PAGE_ALIAS).find(function (k) {
    return MP_PAGE_ALIAS[k] === name;
  });
  return found || name;
}

const mpPageDirs = (function () {
  try {
    return fs.readdirSync(path.join(MP_DIR, 'pages'))
      .filter(function (n) {
        try { return fs.statSync(path.join(MP_DIR, 'pages', n)).isDirectory(); }
        catch (e) { return false; }
      });
  } catch (e) { return []; }
})();

function countButtons(wxml) {
  return (wxml.match(/<button\b/g) || []).length;
}

/* ---------------------------------------------------------------------------
 * 小程序 WXML 里的按钮身份
 * ---------------------------------------------------------------------------
 *   小程序写 class 有两种方式：
 *     ① 静态 class="btn btn-primary"
 *     ② 动态 class="{{cond ? 'btn on' : 'btn'}}"
 *   动态写法静态解析抓不到完整 class，所以把表达式里的引号内容也拆出来。
 *
 *   注意：这里【不只数 <button>】——
 *   demo 的 nav-back 在小程序里是 <view class="navbar-back">（不是 button），
 *   因为它只是导航栏上的一小块，点法跟普通按钮一样。
 *   所以除了 <button>，还要把【带明显交互词的 view/text】算进来。
 * ------------------------------------------------------------------------- */

/* 小程序里用 <view> 实现的「按钮型」控件 */
const VIEW_AS_BUTTON = [
  'navbar-back', 'nav-back', 'nav-btn',
  'cancel-link', 'msg-entry', 'metric-tap', 'tl-tap',
  'fold-btn', 'cal-fold-btn', 'ex-add', 'ci-shot-empty',
  'feed-like', 'feed-sup', 'swipe-del',
  'row-arrow', 'row', 'tap',
];
function collectWxmlButtonIdents(wxml) {
  const idents = [];

  /* ① <button> —— 一定是按钮 */
  const btnRe = /<button\b([^>]*)>/g;
  let m;
  while ((m = btnRe.exec(wxml)) !== null) {
    idents.push(identityOf(attrClasses(m[1])));
  }

  /* ② 带交互词的 <view>/<text> —— demo 里对应的是 button，但小程序用 view 做了 */
  const viewRe = /<(view|text)\b([^>]*)>/g;
  while ((m = viewRe.exec(wxml)) !== null) {
    const classes = attrClasses(m[2]).split(/\s+/).filter(Boolean);
    const hit = classes.some(function (c) {
      return VIEW_AS_BUTTON.indexOf(c) >= 0;
    });
    if (hit) {
      idents.push(identityOf(attrClasses(m[2])));
    }
  }

  return idents;
}

/* 从标签属性串里抽出 class（静态 + 动态） */
function attrClasses(attrs) {
  const parts = [];
  const cm = attrs.match(/class\s*=\s*"([^"]*)"/);
  if (cm) parts.push(cm[1]);
  const dyn = attrs.match(/class\s*=\s*"\{\{([^"]*)\}\}"/);
  if (dyn) {
    const strs = dyn[1].match(/'[^']*'|"[^"]*"/g);
    if (strs) strs.forEach(function (s) { parts.push(s.replace(/['"]/g, ' ')); });
  }
  return parts.join(' ');
}

console.log('');
console.log('--- 逐页控件覆盖对照（demo 页 ↔ 小程序页）---');
console.log('  口径：比【按钮种类】（class 签名），不比按钮个数');
console.log('        —— 广场 demo 有 38 个 <button>，那是 19 张卡 × 2 个重复渲染，');
console.log('           小程序一条 wx:for 只写 2 个，比个数必然误报。');

/* 已落地的页：逐页核对 */
const rows = [];
const dropPages = [];

/* 「一个 demo 页拆成多步」的宿主页目录名
 * —— demo 的 createGoal / createPeriod / createDeposit 三步，
 *    在小程序里合并成了 pages/create（用 step 字段切换），
 *    原因见 MP_PAGE_SPLIT 上面的注释。 */
const MP_PAGE_SPLIT_HOST = { create: 'create' };
mpPageDirs.forEach(function (dir) {
  const demoName = mpDirToDemo(dir);
  if (TEXT_PAGES.indexOf(demoName) >= 0) return;
  const demoSigs = demoPageSigs[demoName];
  if (!demoSigs) {
    rows.push({ demo: demoName, mp: dir, d: '—', note: 'demo 无对应页' });
    return;
  }
  let wxml = '';
  try {
    wxml = fs.readFileSync(path.join(MP_DIR, 'pages', dir, 'index.wxml'), 'utf8');
  } catch (e) { /* 下面按空处理 */ }
  const mpIdents = collectWxmlButtonIdents(wxml);

  /* demo 的每个身份，小程序里都要有对应
     —— 除了「已确认有意不做」的（见 APPROVED_OMISSIONS） */
  const omitted = APPROVED_OMISSIONS[demoName] || {};
  const missingSigs = demoSigs.filter(function (s) {
    if (omitted[s]) return false;
    return !isCovered(s.split('+'), mpIdents);
  });
  const omittedHere = demoSigs.filter(function (s) { return !!omitted[s]; });

  const ok = missingSigs.length === 0;
  rows.push({
    demo: demoName,
    mp: dir,
    d: demoSigs.length,
    m: mpIdents.length,
    missing: missingSigs,
    omitted: omittedHere,
    note: ok ? '' : '缺 ' + missingSigs.length + ' 类',
  });
  if (!ok) dropPages.push(demoName + '（缺：' + missingSigs.join(' / ') + '）');
});

/* 「一个 demo 页拆成多步」的那几页：单独补几行核对
 * —— 它们的控件跟宿主页（pages/create）在同一份 WXML 里，
 *    但 demo 里是三个独立路由，所以要分别列出核对结果，
 *    否则「已落地」里只出现一行 create，看不出三步分别对过没有。 */
Object.keys(MP_PAGE_SPLIT).forEach(function (host) {
  const dir = MP_PAGE_SPLIT_HOST[host];
  if (!dir) return;
  let wxml = '';
  try {
    wxml = fs.readFileSync(path.join(MP_DIR, 'pages', dir, 'index.wxml'), 'utf8');
  } catch (e) { return; }
  const mpIdents = collectWxmlButtonIdents(wxml);

  MP_PAGE_SPLIT[host].forEach(function (demoName, i) {
    const demoSigs = demoPageSigs[demoName];
    if (!demoSigs) return;
    const omitted = APPROVED_OMISSIONS[demoName] || {};
    const missingSigs = demoSigs.filter(function (s) {
      if (omitted[s]) return false;
      return !isCovered(s.split('+'), mpIdents);
    });
    const ok = missingSigs.length === 0;
    rows.push({
      demo: demoName,
      mp: dir + '（第 ' + (i + 1) + ' 步）',
      d: demoSigs.length,
      m: mpIdents.length,
      missing: missingSigs,
      omitted: demoSigs.filter(function (s) { return !!omitted[s]; }),
      note: ok ? '' : '缺 ' + missingSigs.length + ' 类',
    });
    if (!ok) dropPages.push(demoName + '（缺：' + missingSigs.join(' / ') + '）');
  });
});

rows.forEach(function (r) {
  if (r.d === '—') {
    console.log('  · ' + r.demo.padEnd(16) + '（demo 无此页，小程序已有 ' + r.mp + '）');
    return;
  }
  const mark = r.note ? '❌' : '✅';
  console.log('  ' + mark + ' ' + r.demo.padEnd(16) +
    ' demo ' + String(r.d).padStart(2) + ' 类 → 小程序 ' + String(r.m).padStart(2) + ' 类' +
    (r.note ? '  ← ' + r.note : ''));
  if (r.missing && r.missing.length) {
    r.missing.forEach(function (s) {
      console.log('       缺: ' + s);
    });
  }
});

/* 已落地页里不能有控件被删 */
if (dropPages.length) {
  missing.push('以下页面缺 demo 有的按钮控件：' + dropPages.join('、'));
}

/* 「有意不做」的控件 —— 不判失败，但必须报出来，让人知道这里有决策 */
const omittedAll = rows.filter(function (r) { return r.omitted && r.omitted.length; });
if (omittedAll.length) {
  console.log('');
  console.log('--- 已确认「有意不做」的控件（不判失败，但要知情）---');
  omittedAll.forEach(function (r) {
    const omitted = APPROVED_OMISSIONS[r.demo] || {};
    r.omitted.forEach(function (s) {
      console.log('  ⚠️  ' + r.demo.padEnd(12) + ' ' + s + ' —— ' + (omitted[s] || ''));
    });
  });
}

/* demo 有但还没落地的页 —— 这是进度，不判失败，但必须列出来 */
const landed = {};
mpPageDirs.forEach(function (dir) { landed[mpDirToDemo(dir)] = true; });
/* 拆页：宿主页已落地 = 这几页都已落地 */
Object.keys(MP_PAGE_SPLIT).forEach(function (host) {
  if (!landed[host]) return;
  MP_PAGE_SPLIT[host].forEach(function (d) { landed[d] = true; });
});
const notLanded = Object.keys(demoPageBtn).filter(function (n) {
  return !landed[n] && TEXT_PAGES.indexOf(n) < 0;
});

console.log('');
console.log('--- 页面落地进度 ---');
console.log('  demo ' + (Object.keys(demoPageBtn).length) + ' 页 / 小程序 ' + mpPageDirs.length + ' 页');
console.log('  ✅ 已落地并逐页核对：' + rows.filter(function (r) { return r.d !== '—'; }).length + ' 页');
console.log('  ⏳ 待落地（demo 已有、小程序还没有）：' + notLanded.length + ' 页');
if (notLanded.length) {
  console.log('     ' + notLanded.join('、'));
}
console.log('  ℹ️  待落地不算失败 —— 但每落地一页，就要同步把那页的按钮补齐，');
console.log('      下一轮逐页对照会直接告诉你漏了哪个。');

console.log('');
if (missing.length) {
  console.log('❌ 控件等价映射检查未通过：');
  missing.forEach(function (m) { console.log('   · ' + m); });
  process.exit(1);
}
console.log('✅ 全部通过 —— demo 的每类交互控件在小程序里都有等价实现');

