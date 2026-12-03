'use strict';
/* ============================================================================
 * 亏了 · 安全区（状态栏 / 胶囊按钮）测试
 * ---------------------------------------------------------------------------
 * 【为什么要有这个测试】
 *   状态栏和胶囊按钮的取值有【四层兜底】，
 *   任何一层写错都会导致「标题被刘海压住」或者「问号被胶囊盖住」。
 *   而且这些分支在真机上很难手动触发（要换机型、要开开发者工具）。
 *   —— 所以用假的 wx 对象把每个分支都跑一遍。
 *
 * 【怎么跑】
 *   node tools/check-safe-area.js
 * ========================================================================== */

const path = require('path');
const fs = require('fs');
const Module = require('module');

/* ---------------------------------------------------------------------------
 * 造一个假的 wx
 * ------------------------------------------------------------------------- */
function makeWx(opts) {
  const o = opts || {};
  return {
    getWindowInfo: o.getWindowInfo,
    getSystemInfoSync: o.getSystemInfoSync,
    getMenuButtonBoundingClientRect: o.getMenuButtonBoundingClientRect,
  };
}

/** 加载 statusBar.js，并把全局 wx 换成假的 */
function loadWith(wxMock) {
  /* 清掉缓存，保证每次都重新 require */
  delete require.cache[require.resolve('../utils/statusBar')];
  global.wx = wxMock;
  return require('../utils/statusBar');
}

/* ---------------------------------------------------------------------------
 * 断言小工具
 * ------------------------------------------------------------------------- */
let passed = 0;
let failed = 0;

function ok(cond, name, extra) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    console.log('  ✗ ' + name + (extra ? ' —— ' + extra : ''));
  }
}

function eq(actual, expected, name) {
  ok(actual === expected, name, '期望 ' + expected + '，实际 ' + actual);
}

/* ===========================================================================
 * 一、状态栏高度
 * ======================================================================== */
console.log('--- 状态栏高度 ---');
{
  /* ① 新接口优先 */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { statusBarHeight: 47 }; },
    getSystemInfoSync: function () { return { statusBarHeight: 20 }; },
  }));
  eq(sb.getStatusBarHeight(), 47, '① 优先用 wx.getWindowInfo().statusBarHeight');

  /* ② 新接口没有 statusBarHeight → 用旧接口 */
  const sb2 = loadWith(makeWx({
    getWindowInfo: function () { return { windowWidth: 375 }; },
    getSystemInfoSync: function () { return { statusBarHeight: 25 }; },
  }));
  eq(sb2.getStatusBarHeight(), 25, '② 新接口没给值时退回 getSystemInfoSync');
}
{
  /* ③ 开发者工具场景：env() 返回 0，但 API 也拿不到 → 兜底 44 */
  const sb = loadWith(makeWx({}));
  eq(sb.getStatusBarHeight(), 44, '③ 两个 API 都拿不到时兜底 44px');
}
{
  /* ④ 拿到的值太小 → 抬到下限 20 */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { statusBarHeight: 10 }; },
  }));
  eq(sb.getStatusBarHeight(), 20, '④ 小于 20px 时抬到下限 20');
}
{
  /* ⑤ API 抛异常 → 不能炸 */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { throw new Error('boom'); },
    getSystemInfoSync: function () { throw new Error('boom'); },
  }));
  eq(sb.getStatusBarHeight(), 44, '⑤ API 抛异常时不炸，走兜底');
}

/* ===========================================================================
 * 二、胶囊按钮避让
 * ======================================================================== */
console.log('--- 胶囊按钮避让 ---');
{
  /* ① iPhone X 典型值：屏幕 375 宽，胶囊 left=281 → 让开 94px */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { windowWidth: 375, statusBarHeight: 44 }; },
    getMenuButtonBoundingClientRect: function () {
      return { left: 281, right: 368, top: 48, bottom: 80, width: 87, height: 32 };
    },
  }));
  eq(sb.getCapsuleGap(), 94, '① 胶囊 left=281、屏幕 375 → 让开 94px');
}
{
  /* ② 拿不到胶囊信息 → 让开 0（不白让） */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { windowWidth: 375 }; },
  }));
  eq(sb.getCapsuleGap(), 0, '② 没有胶囊按钮时让开 0px');
}
{
  /* ③ 胶囊 API 抛异常 → 让开 0，不炸 */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { windowWidth: 375 }; },
    getMenuButtonBoundingClientRect: function () { throw new Error('boom'); },
  }));
  eq(sb.getCapsuleGap(), 0, '③ 胶囊 API 抛异常时让开 0px，不炸');
}
{
  /* ④ 胶囊在屏幕外（异常数据）→ 让开 0 */
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { windowWidth: 375 }; },
    getMenuButtonBoundingClientRect: function () {
      return { left: 400, right: 480, top: 48, bottom: 80, width: 80, height: 32 };
    },
  }));
  eq(sb.getCapsuleGap(), 0, '④ 胶囊位置异常时让开 0px');
}

/* ===========================================================================
 * 三、组合输出
 * ======================================================================== */
console.log('--- 组合输出 ---');
{
  const sb = loadWith(makeWx({
    getWindowInfo: function () { return { windowWidth: 375, statusBarHeight: 47 }; },
    getMenuButtonBoundingClientRect: function () {
      return { left: 281, right: 368, top: 51, bottom: 83, width: 87, height: 32 };
    },
  }));
  const layout = sb.getLayout();
  eq(layout.statusBarHeight, 47, 'getLayout().statusBarHeight 正确');
  eq(layout.capsuleGap, 94, 'getLayout().capsuleGap 正确');
  ok(typeof layout.statusBarHeight === 'number', 'statusBarHeight 是数字');
  ok(typeof layout.capsuleGap === 'number', 'capsuleGap 是数字');
}

/* ===========================================================================
 * 四、app.js 的全局 Page() 拦截
 * ---------------------------------------------------------------------------
 * 【测法说明】
 *   app.js 里是这么写的：
 *       const _Page = Page;          ← 捕获【模块加载那一刻】的 Page
 *       Page = function (pageOptions) { ...; return _Page(opts); };
 *
 *   所以：只要在 require('../app.js') 【之前】把 global.Page 设成记录版，
 *   app.js 内部的 _Page 就是它 —— 之后 app.js 覆盖 global.Page 也没关系，
 *   因为它手里握着引用。
 * ======================================================================== */
console.log('--- app.js 全局注入 ---');
{
  /* 记录版：app.js 内部的 _Page 会指向它 */
  let registered = null;
  global.Page = function (opts) { registered = opts; return opts; };

  /* 假的 App */
  global.App = function (opts) { return opts; };

  /* 假的 wx */
  global.wx = makeWx({
    getWindowInfo: function () { return { windowWidth: 375, statusBarHeight: 47 }; },
    getMenuButtonBoundingClientRect: function () {
      return { left: 281, right: 368, top: 51, bottom: 83, width: 87, height: 32 };
    },
  });

  /* mock 掉 app.js 依赖的 utils/api 和 utils/store（它们会去请求服务器） */
  const noopPath = path.resolve(__dirname, '_noop-tmp.js');
  fs.writeFileSync(
    noopPath,
    'module.exports = { get:function(){return Promise.resolve({});}, set:function(){}, get:function(){return null;} };\n',
    'utf8'
  );

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (request === './utils/api' || request === './utils/store') return noopPath;
    return origResolve.call(this, request, ...rest);
  };

  delete require.cache[require.resolve('../app.js')];
  try {
    require('../app.js');
  } finally {
    Module._resolveFilename = origResolve;
    try { fs.unlinkSync(noopPath); } catch (e) { /* 忽略 */ }
  }

  /* app.js 已把 global.Page 换成拦截版 */
  const intercepted = global.Page;
  ok(typeof intercepted === 'function', '① app.js 把 global.Page 换成了拦截版');

  /* 用拦截版注册一个页面 —— 它会转交给记录版 */
  registered = null;
  intercepted({
    data: { foo: 'bar' },
    onLoad: function () { this.loaded = true; },
  });

  ok(registered !== null, '② 拦截版把页面转交给了原始 Page');
  if (registered) {
    eq(registered.data.statusBarHeight, 47, '③ 注入了 statusBarHeight');
    eq(registered.data.capsuleGap, 94, '④ 注入了 capsuleGap');
    eq(registered.data.foo, 'bar', '⑤ 页面自己的 data 没被覆盖');

    /* ⑥ onLoad 被包了一层 —— 调用它，验证页面自己的 onLoad 也会执行 */
    const page = {
      data: Object.assign({}, registered.data),
      setData: function (obj) { Object.assign(this.data, obj); },
    };
    registered.onLoad.call(page, { id: '1' });
    ok(page.loaded === true, '⑥ 页面自己的 onLoad 仍然会执行');

    /* ⑦ 值已经在 data 里 → 不重复 setData */
    let setDataCount = 0;
    const page2 = {
      data: Object.assign({}, registered.data),
      setData: function () { setDataCount += 1; },
    };
    registered.onLoad.call(page2, {});
    eq(setDataCount, 0, '⑦ 已有值时不重复 setData');

    /* ⑧ 值被清掉了 → 补上 */
    let setDataCount2 = 0;
    const page3 = {
      data: { statusBarHeight: undefined, capsuleGap: undefined },
      setData: function (obj) {
        setDataCount2 += 1;
        Object.assign(this.data, obj);
      },
    };
    registered.onLoad.call(page3, {});
    eq(setDataCount2, 2, '⑧ 值为空时补 setData');
    eq(page3.data.statusBarHeight, 47, '⑨ 补的值正确');
  }
}

/* ---------------------------------------------------------------------------
 * 汇总
 * ------------------------------------------------------------------------- */
console.log('');
console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
if (failed > 0) {
  console.log('❌ 有失败项');
  process.exit(1);
}
console.log('✅ 安全区测试全部通过');
