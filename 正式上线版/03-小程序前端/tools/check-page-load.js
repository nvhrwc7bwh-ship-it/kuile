'use strict';
/* ============================================================================
 * 亏了 · 页面加载体检（运行时）
 * ---------------------------------------------------------------------------
 * 【查什么】
 *   在 Node 里用假的 Page/Component/wx 把每个页面 JS 真正 require 一遍，
 *   捕捉「页面【注册阶段】就抛错」的问题。
 *
 * 【为什么必须有这个检查】
 *   Page({ data: {...} }) 的配置对象是在【文件被 require 的那一刻】被求值的。
 *   那时 `this` 还是 CommonJS 的模块上下文，**不是页面实例** ——
 *   页面方法要等 Page() 内部构造完实例之后才挂到 this 上。
 *
 *   所以在 data 里写：
 *       filterGroups: this.decorateFilterGroups({...})
 *   会直接抛：
 *       TypeError: this.decorateFilterGroups is not a function
 *   页面在注册阶段就崩了 —— 白屏，连 onLoad 都进不去。
 *
 *   ⚠️【为什么静态检查发现不了】
 *   ① tools/preview.js 只做 WXML → HTML 的静态转换 + 注入 mock，
 *      **从不执行页面 JS**，所以 data 里写什么代码都测不出来。
 *   ② 开发者工具里的报错是【运行时】的，只有真跑一遍才会出现。
 *
 *   所以本检查的价值在于：把「必须去开发者工具里点一遍才能发现」的问题，
 *   提前到提交前就能挡住。
 *
 * 【怎么用】
 *   node tools/check-page-load.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const ROOTS = ['pages', 'components'];

/* ---------------------------------------------------------------------------
 * 收集文件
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

/* ---------------------------------------------------------------------------
 * 装一套假的运行环境
 * ---------------------------------------------------------------------------
 * ⚠️ 只装「页面注册阶段」会用到的东西。
 *    onLoad / onShow 这些生命周期【不会】被调用 ——
 *    它们需要真实的 setData 和页面上下文，模拟出来的结果没有参考价值，
 *    反而容易误导。我们只关心「能不能注册成功」。
 */
function installStubs() {
  let registered = null;

  global.Page = function (cfg) { registered = cfg; };
  global.Component = function (cfg) { registered = cfg; };
  global.Behavior = function (cfg) { return cfg; };
  global.App = function (cfg) { return cfg; };
  global.getApp = function () { return { globalData: {} }; };
  global.getCurrentPages = function () { return []; };

  global.wx = {
    request: function () {
      return { onHeadersReceived() {}, onSuccess() {}, onFail() {}, onComplete() {} };
    },
    showToast() {}, showLoading() {}, hideLoading() {}, showModal() {},
    navigateTo() {}, redirectTo() {}, switchTab() {}, navigateBack() {},
    stopPullDownRefresh() {}, startPullDownRefresh() {},
    setStorageSync() {}, getStorageSync() { return ''; },
    removeStorageSync() {}, setStorage() {}, getStorage() { return null; },
    createSelectorQuery() {
      return { select() { return this; }, selectAll() { return this; },
               boundingClientRect() { return this; }, exec(cb) { if (cb) cb([]); } };
    },
    createAnimation() { return { step() { return this; }, export: () => ({}), opacity() { return this; } }; },
    vibrateShort() {}, vibrateLong() {}, setClipboardData() {},
    login() { return null; }, getSystemInfoSync() { return { windowWidth: 375, windowHeight: 667 }; },
  };

  return {
    get: () => registered,
    reset: () => { registered = null; },
  };
}

/* ---------------------------------------------------------------------------
 * 逐个页面跑
 * --------------------------------------------------------------------------- */
const stub = installStubs();
const problems = [];

for (const f of files) {
  const rel = path.relative(MP_DIR, f);
  stub.reset();

  try {
    // 清掉缓存，保证每次都是"首次 require"
    delete require.cache[require.resolve(path.resolve(f))];
    require(path.resolve(f));
  } catch (e) {
    problems.push({
      file: rel,
      line: (e.stack || '').split('\n')[1] || '',
      msg: e.message,
    });
    continue;
  }

  const cfg = stub.get();
  if (!cfg) {
    problems.push({ file: rel, line: '', msg: '文件里没有调用 Page() / Component()，可能是路径写错了' });
  }
}

console.log('检查了 ' + files.length + ' 个页面 JS 文件');
console.log('');

if (!problems.length) {
  console.log('✅ 全部通过 —— 所有页面都能正常注册（不会有「注册即白屏」）');
} else {
  console.log('❌ 发现 ' + problems.length + ' 处问题：');
  console.log('');
  problems.forEach(p => {
    console.log('  ' + p.file + (p.line ? '  (' + p.line.trim() + ')' : ''));
    console.log('      ' + p.msg);
    console.log('');
  });
}

process.exit(problems.length ? 1 : 0);
