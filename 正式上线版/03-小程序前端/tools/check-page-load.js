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

/* ---------------------------------------------------------------------------
 * 附带检查：pages/ 下有没有「孤儿文件」
 * ---------------------------------------------------------------------------
 * ⚠️【为什么要查这个】
 *   微信开发者工具会监听项目目录里的每一���文件变化。
 *   如果某个临时目录（比如测试用的 _tmp_old/）被留在了 pages/ 下面，
 *   开发者工具会去编译它 —— 而那个目录里的 JS 并不是一个合法页面，
 *   于是工具报：
 *       Error: ENOENT: no such file or directory,
 *       open '.../pages/_tmp_old/index.js'
 *
 *   ⚠️【这个报错的迷惑性】
 *   它看起来像「文件丢了」，其实是「文件被删了但工具还在读」。
 *   工具的文件监听有延迟，删除操作触发 unlinkDir 之后，
 *   编译队列里还残留着 add 记录 —— 于是它去读一个已经不存在��文件。
 *
 *   判断方法：去开发者工具的日志里搜 unlinkDir / addDir，
 *   如果能看到对应的目录被删了，那就是这个原因。
 *
 *   所以这里加一条静态检查：pages/ 下每个 .js 都必须能对上同名 .wxml。
 *   多出来的（没有对应 .wxml 的）就是残留，删掉即可。
 */
const pageDirs = path.join(MP_DIR, 'pages');
if (fs.existsSync(pageDirs)) {
  for (const entry of fs.readdirSync(pageDirs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(pageDirs, entry.name);

    // 目录名必须和 app.json 里注册的路径对得上
    const js = path.join(dir, 'index.js');
    const wxml = path.join(dir, 'index.wxml');
    if (!fs.existsSync(js) && !fs.existsSync(wxml)) {
      problems.push({
        file: path.relative(MP_DIR, dir) + '/',
        line: '',
        msg: '这个目录里既没有 index.js 也没有 index.wxml —— 多半是临时目录残留。'
          + '开发者工具会去编译它并报 ENOENT。请删掉整个目录。',
      });
      continue;
    }

    // 有 .js 但没有对应的 .wxml → 开发者工具同样会编译失败
    if (fs.existsSync(js) && !fs.existsSync(wxml)) {
      problems.push({
        file: path.relative(MP_DIR, js),
        line: '',
        msg: '有 index.js 但没有 index.wxml —— 开发者工具会把它当成页面去编译并报错。',
      });
    }
  }
}

console.log('检查了 ' + files.length + ' 个页面 JS 文件');
console.log('');

if (!problems.length) {
  console.log('✅ 全部通过 —— 所有页面都能正常注册（不会有「注册即白屏」），pages/ 下也没有残留目录');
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
