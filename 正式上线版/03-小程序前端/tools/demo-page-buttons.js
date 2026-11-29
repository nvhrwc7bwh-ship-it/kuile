'use strict';
/* ============================================================================
 * demo 页面按钮计数（模块）
 * ---------------------------------------------------------------------------
 * 【为什么不能直接数 demo/js/pages.js 源码里的 <button>】
 *   demo 的页面大量委托给辅助函数：
 *     PAGES.home 内部调 homeEmpty() / homePrep() / homeWitnessSection()；
 *     PAGES.flagDetail 内部调 flagDetailBody() ……
 *   只看 PAGES.home 那一段源码，数出来的是「0 个按钮」——
 *   因为真正的 <button> 在 helpers 里面。
 *
 * 【正确做法：真的把页面跑起来】
 *   把 demo 的 js 拼成一段脚本丢进 vm 里执行，
 *   再用 demo 自带的 INJECTORS 把状态注入成各种形态
 *   （有内容 / 空态 / 筹备期 / 已结算 …），
 *   每个形态都渲染一遍，取【按钮数最大值】——
 *   那个最大值才是「这一页最多能出现多少个按钮」，
 *   小程序只要做到不低于它，就说明没有漏控件。
 *
 * 【导出】
 *   module.exports = { countDemoButtons() } → { 页面名: { buttons, states } }
 * ========================================================================== */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { identityKey } = require('./btn-identity');

const REPO = path.resolve(__dirname, '../../..');
const DEMO = path.join(REPO, 'demo/js');

function countDemoButtons() {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { innerHTML: '', appendChild() {}, classList: { add() {}, remove() {} } },
      documentElement: { style: {} },
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {} }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: '', search: '' },
    addEventListener: () => {},
    alert: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  /* ⚠️ 关键：所有 demo 文件必须【拼成一段脚本】一次跑完。
   *   vm.runInContext 每调用一次就是一个新的顶层作用域，
   *   `const STATE` / `let STATE` 是词法绑定 —— 不会挂到 sandbox 上，
   *   下一个文件（pages.js）根本看不到 state.js 里声明的 STATE。
   *   拼成一段就共享同一个顶层作用域了。 */
  const FILES = ['avatars.js', 'data.js', 'state.js', 'info.js', 'pages.js'];
  const bundle = FILES.map(function (f) {
    const p = path.join(DEMO, f);
    if (!fs.existsSync(p)) throw new Error('缺文件 ' + f);
    return '/* ==== ' + f + ' ==== */\n' + fs.readFileSync(p, 'utf8');
  }).join('\n');

  /* ICON / ic 定义在 app.js 里，但 app.js 一跑就会去抓 DOM（#screen/#viewport…），
   * 在 node 里没有 DOM 会直接抛错。
   * 所以这里【只截取图标那一段】：从 const ICON_RAW 到 ic 函数结束。 */
  const appJs = fs.readFileSync(path.join(DEMO, 'app.js'), 'utf8');
  const iconStart = appJs.indexOf('const ICON_RAW');
  const iconEndMark = 'return cls ? svg.replace';
  const iconEnd = appJs.indexOf(iconEndMark);
  if (iconStart < 0 || iconEnd < 0) throw new Error('在 app.js 里找不到图标定义');
  const iconBlock = appJs.slice(iconStart, appJs.indexOf('\n}', iconEnd) + 2);

  vm.runInContext(iconBlock + '\n' + bundle, ctx, { filename: 'demo-bundle.js' });

  const PAGES = vm.runInContext('PAGES', ctx);
  if (!PAGES) throw new Error('没拿到 PAGES');

  /* demo 的 STATE 初始是 null，要手动 init */
  vm.runInContext('initState();', ctx);

  /* demo 提供了 INJECTORS —— 用来把状态注入成「有内容」的样子。
   * 我们要数的是【页面模板里到底有几个按钮】，
   * 空态的页面（空数组）渲染出来的按钮会明显偏少，
   * 所以要把几种典型状态都跑一遍，取【最大值】——
   * 这才是「这一页最多能出现多少个按钮」，
   * 小程序只要做到不低于它，就说明没漏控件。 */
  const INJECTORS = vm.runInContext('INJECTORS', ctx);
  const injectorNames = INJECTORS ? Object.keys(INJECTORS) : [];

  const out = {};
  Object.keys(PAGES).forEach(function (name) {
    const counts = [];
    const errors = [];
    const sigs = new Set();

    /* 每种状态都渲染一遍 */
    injectorNames.forEach(function (inj) {
      try {
        vm.runInContext('INJECTORS[' + JSON.stringify(inj) + ']();', ctx);
      } catch (e) { return; }
      const id = vm.runInContext(
        '(STATE.myFlags && STATE.myFlags[0] && STATE.myFlags[0].id) || 1', ctx);
      vm.runInContext('var routeId = ' + JSON.stringify(id) + ';', ctx);
      try {
        const html = vm.runInContext('PAGES[' + JSON.stringify(name) + '](' +
          JSON.stringify(id) + ', 1) || ""', ctx);
        counts.push((html.match(/<button\b/g) || []).length);
        collectButtonSigs(html, sigs);
      } catch (e) {
        errors.push(inj + ': ' + e.message);
      }
    });

    /* 回到干净状态再跑一次（覆盖 reset 之外的纯空态） */
    vm.runInContext('initState();', ctx);
    try {
      const html = vm.runInContext('PAGES[' + JSON.stringify(name) + '](1, 1) || ""', ctx);
      counts.push((html.match(/<button\b/g) || []).length);
      collectButtonSigs(html, sigs);
    } catch (e) {
      errors.push('empty: ' + e.message);
    }

    if (!counts.length) {
      out[name] = { buttons: -1, error: errors[0] || '渲染失败' };
      return;
    }
    out[name] = {
      buttons: Math.max.apply(null, counts),
      states: counts.length,
      sigs: Array.from(sigs),
    };
    if (errors.length) out[name].partial = errors.length;
  });

  return out;
}

/* ---------------------------------------------------------------------------
 * 按钮「签名」——用来做逐页控件覆盖对照
 * ---------------------------------------------------------------------------
 * 【为什么不能只比按钮个数】
 *   demo 的广场页有 38 个 <button> —— 那不是「38 种按钮」，
 *   而是 19 张内容卡 × 每张 2 个（点赞 / 监督）重复渲染出来的。
 *   小程序里这 19 张卡是一条 wx:for —— 源码里只有 2 个 <button>。
 *   所以比个数必然误报。
 *
 * 【签名是什么】
 *   一个按钮的「身份」= 它的 class 组合（去掉状态修饰词）。
 *   广场的「点赞」签名 = feed-like，「监督」= feed-sup，
 *   不管渲染了多少张卡，签名都只有一个。
 *
 *   这样比的是【控件种类有没有被漏掉】，
 *   正好对应需求里「所有交互元素不允许缺失」那一条。
 */

/* 状态类：同一类控件在不同状态下的修饰词，比对时要剔除，
   否则「点赞按钮 on/off」会被当成两种按钮。 */
const STATE_CLASSES = [
  'on', 'off', 'active', 'disabled', 'joined', 'followed', 'liked',
  'supervised', 'done', 'warn', 'error', 'ok', 'muted', 'primary',
];

function normalizeSig(cls) {
  const parts = String(cls).split(/\s+/).filter(Boolean);
  const kept = parts.filter(function (c) {
    return STATE_CLASSES.indexOf(c) < 0;
  });
  kept.sort();
  return kept.join(' ');
}

/* 从一段 HTML 里抽出所有 <button> 的控件身份 */
function collectButtonSigs(html, set) {
  const re = /<button\b([^>]*)>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1];
    const cm = attrs.match(/class\s*=\s*"([^"]*)"/);
    if (!cm) { set.add('btn'); continue; }
    /* class 里可能有模板表达式残留 */
    const raw = cm[1].replace(/\$\{[^}]*\}/g, ' ').replace(/\{\{[^}]*\}\}/g, ' ');
    const sig = identityKey(raw);
    if (sig) set.add(sig);
  }
}

module.exports = { countDemoButtons: countDemoButtons };

/* 直接运行时打印结果，方便单独调试 */
if (require.main === module) {
  console.log(JSON.stringify(countDemoButtons(), null, 2));
}
