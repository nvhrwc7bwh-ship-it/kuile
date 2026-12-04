/**
 * 亏了 · 正式上线版 · 前端微信登录参数传递验证
 * ===========================================================================
 * 【这个脚本做什么】
 *   验证 utils/api.js 的 login() 在拿到微信授权的昵称头像后，
 *   【确实把它们发给了后端】—— 以及没授权时【不】发空值。
 *
 * 【为什么必须测】
 *   微信登录最常见的坑：
 *     前端明明拿到了昵称头像，却忘了传给后端 ——
 *     结果用户注册后还是叫「新朋友」、头像是空的，
 *     而且【看不出哪里错了】（登录成功了，只是资料没进去）。
 *   这个脚本把 wx 全桩掉，直接看发出去的请求体。
 *
 * 【怎么跑】
 *   node tests/wechat-login-params.test.js
 * ===========================================================================
 */

let passed = 0;
let failed = 0;
const failures = [];

function assert(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}  ${detail || ''}`);
  }
}

/* ---------------------------------------------------------------------------
 * 桩掉小程序运行时
 * ---------------------------------------------------------------------------
 *   utils/api.js 依赖：
 *     · wx.login          —— 拿 code
 *     · wx.request        —— 发请求
 *     · wx.getStorageSync / setStorageSync —— store.js
 *     · wx.showToast       —— 错误提示
 * ------------------------------------------------------------------------- */
let lastRequest = null;      /* 最后一次 wx.request 的参数 */
let loginCalls = 0;          /* wx.login 被调了几次 */

global.wx = {
  login: function (opts) {
    loginCalls++;
    opts.success({ code: 'mock_code_001' });
  },
  request: function (opts) {
    lastRequest = opts;
    opts.success({
      statusCode: 200,
      data: { code: 0, data: { token: 'tk', user: { nickname: '林小满' } } },
    });
  },
  getStorageSync: function () { return ''; },
  setStorageSync: function () {},
  removeStorageSync: function () {},
  showToast: function () {},
  showLoading: function () {},
  hideLoading: function () {},
  showModal: function () {},
  getAccountInfoSync: function () {
    return { miniProgram: { envVersion: 'develop' } };
  },
};

/* getApp —— api.js 的 applyLoginResult 会调 */
global.getApp = function () { return { globalData: {} }; };

const path = require('path');
/* ⚠️ 路径：tests/ 在 03-小程序前端/tests/，
 *    utils/ 在 03-小程序前端/utils/ —— 只上一层。 */
const api = require(path.join(__dirname, '..', 'utils', 'api.js'));

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------- */
console.log('\n══════ 亏了 · 前端微信登录参数传递验证 ══════\n');

/* ① 带了昵称头像 → 请求体里必须有 */
api.login({ nickname: '林小满', avatarUrl: 'https://cos/xx.png' })
  .then(function () {
    console.log('  ── ① 带昵称头像 ──');
    const body = lastRequest.data;

    assert('① code 传了', body.code === 'mock_code_001',
      '实际：' + JSON.stringify(body));
    assert('① 昵称传了', body.nickname === '林小满',
      '实际：' + JSON.stringify(body));
    assert('① 头像传了', body.avatarUrl === 'https://cos/xx.png',
      '实际：' + JSON.stringify(body));

    console.log('  ── ② 没授权（不传 profile）──');
    return api.login();
  })
  .then(function () {
    const body = lastRequest.data;
    assert('② 只有 code，没有 nickname 字段', body.nickname === undefined,
      '实际：' + JSON.stringify(body));
    assert('② 只有 code，没有 avatarUrl 字段', body.avatarUrl === undefined,
      '实际：' + JSON.stringify(body));

    console.log('  ── ③ profile 里字段是空串 ──');
    /* ⚠️ 空串不能发过去 ——
     *   后端 `nickname || '新朋友'` 虽然也兜得住，
     *   但传空串会让「老用户更新昵称」走进 UPDATE 分支，
     *   把已有昵称冲成空。 */
    return api.login({ nickname: '', avatarUrl: '' });
  })
  .then(function () {
    const body = lastRequest.data;
    assert('③ 空昵称不会被当成「要清空昵称」发出去', body.nickname === undefined,
      '实际：' + JSON.stringify(body));
    assert('③ 空头像同理', body.avatarUrl === undefined,
      '实际：' + JSON.stringify(body));

    console.log('  ── ④ wx.login 被调用了 ──');
    assert('④ wx.login 确实被调了', loginCalls === 3,
      '实际调用次数：' + loginCalls);

    console.log('\n════════════════════════════════════');
    console.log(`通过 ${passed} 项，失败 ${failed} 项`);

    if (failed) {
      console.log('\n失败明细：');
      failures.forEach(function (f) {
        console.log(`  · ${f.name}\n      ${f.detail || ''}`);
      });
      console.log('\n❌ 前端微信登录参数传递验证未通过');
      process.exit(1);
    } else {
      console.log('\n✅ 昵称头像正确传到了后端');
      process.exit(0);
    }
  })
  .catch(function (e) {
    console.error('\n❌ 验证脚本本身出错：', e);
    process.exit(1);
  });
