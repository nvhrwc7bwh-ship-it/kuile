/**
 * 亏了 · 正式上线版 · 前端「测试账号编号」参数拼接测试
 * ===========================================================================
 * 【这个脚本做什么】
 *   验证 utils/api.js 会在【所有】请求上自动拼上 ?测试账号编号=<值>。
 *
 * 【为什么要在 Node 里测】
 *   小程序代码依赖 wx.* 全局对象，在 Node 里跑不了。
 *   所以这里用【替身】把 wx.request 换成假实现，
 *   捕获它实际收到的 url 来断言。
 *
 * 【验证的口径】
 *     ① 没选测试账号 → url 里【没有】这个参数（不能影响真实用户）
 *     ② 选了测试账号 → url 里【有】这个参数，且值正确
 *     ③ 原来就有 ? 的接口 → 用 & 接上，不能把参数弄丢
 *     ④ 原来就有 ? 且带别的参数 → 两个参数都在
 *     ⑤ 参数名是【中文】且已 URL 编码
 *     ⑥ 上传接口（wx.uploadFile）也要带上
 *     ⑦ 中文参数名在真实 HTTP 下能被 Express 解析到
 *        —— 这一条由后端 tests/cn-param.test.js 保证
 *
 * 【怎么跑】
 *   node tools/test-api-param.js
 * ===========================================================================
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

/* ---------------------------------------------------------------------------
 * 造 wx 全局替身
 * ------------------------------------------------------------------------- */
let captured = [];

/* 一个真的会存东西的假 storage —— 不然 get/set/remove 全是空操作，测不出东西 */
const fakeStorage = {};

global.wx = {
  request: function (opts) {
    /* ---- 模拟 wx.request 的 GET 参数序列化 ----
     * 【为什么必须模拟】
     *   小程序对 GET 请求会把 data 拼成查询串：
     *     encodeURIComponent(key) + '=' + encodeURIComponent(value)
     *   而 encodeURIComponent(undefined) === 'undefined'（字符串）——
     *   这正是「广场永远空」的根因。
     *   如果假实现不模拟这一层，测试就测不出真问题（会假通过）。 */
    let url = opts.url;
    if ((opts.method || 'GET') === 'GET' && opts.data) {
      const parts = [];
      Object.keys(opts.data).forEach(function (k) {
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(opts.data[k]));
      });
      if (parts.length) {
        url += (url.indexOf('?') >= 0 ? '&' : '?') + parts.join('&');
      }
    }
    captured.push({
      kind: 'request',
      url: url,
      method: opts.method,
      /* POST 的 body 走 JSON.stringify —— undefined 本来就会被丢掉 */
      body: opts.data,
    });
    /* 立刻回调成功，模拟一个空响应 */
    if (opts.success) {
      opts.success({ statusCode: 200, data: { code: 0, data: {} } });
    }
  },
  uploadFile: function (opts) {
    captured.push({ kind: 'upload', url: opts.url });
    if (opts.success) {
      opts.success({ statusCode: 200, data: '{"code":0,"data":{"url":"x"}}' });
    }
  },
  getStorageSync: function (k) {
    return Object.prototype.hasOwnProperty.call(fakeStorage, k) ? fakeStorage[k] : '';
  },
  setStorageSync: function (k, v) { fakeStorage[k] = v; },
  removeStorageSync: function (k) { delete fakeStorage[k]; },
};

/* 造 getApp 替身 */
global.getApp = function () {
  return { globalData: {} };
};

/* ---------------------------------------------------------------------------
 * 加载 store 与 api
 * ------------------------------------------------------------------------- */
const store = require(path.join(ROOT, 'utils', 'store'));
const api = require(path.join(ROOT, 'utils', 'api'));

/* ---------------------------------------------------------------------------
 * 测试
 * ------------------------------------------------------------------------- */
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('  ✓ ' + name); })
    .catch((e) => {
      failed++;
      failures.push({ name, message: e.message });
      console.log('  ✗ ' + name + '\n      ' + e.message);
    });
}

/** 参数名（与后端完全一致） */
const PARAM = '测试账号编号';
/** 编码后的参数名 */
const ENC = encodeURIComponent(PARAM);

function lastUrl() {
  return captured[captured.length - 1].url;
}

async function main() {
  console.log('\n══════ 亏了 · 前端参数拼接测试 ══════\n');

  await test('① 没选测试账号 → 请求里没有这个参数', async function () {
    store.remove(store.TEST_USER_KEY);
    captured = [];
    await api.get('/api/flags');
    const url = lastUrl();
    assert.ok(url.indexOf(ENC) < 0, '不该出现参数，实际：' + url);
    assert.ok(url.indexOf('/api/flags') >= 0, '原路径应该还在');
  });

  await test('② 选了测试账号 → 自动拼上 ?测试账号编号=', async function () {
    store.set(store.TEST_USER_KEY, 'usr_test_01');
    captured = [];
    await api.get('/api/flags');
    const url = lastUrl();
    assert.ok(url.indexOf(ENC + '=usr_test_01') >= 0, '实际：' + url);
  });

  await test('③ 原来就有 ? 的接口 → 用 & 接上，原参数不丢', async function () {
    store.set(store.TEST_USER_KEY, 'usr_test_03');
    captured = [];
    await api.get('/api/flags?page=2');
    const url = lastUrl();
    assert.ok(url.indexOf('page=2') >= 0, '原参数应该还在，实际：' + url);
    assert.ok(url.indexOf(ENC + '=usr_test_03') >= 0, '实际：' + url);
    assert.ok(url.indexOf('?page=2&') >= 0, '应该用 & 接上，实际：' + url);
  });

  await test('④ 多个参数时中文参数也在', async function () {
    captured = [];
    await api.get('/api/flags?page=2&size=10');
    const url = lastUrl();
    assert.ok(url.indexOf('page=2') >= 0 && url.indexOf('size=10') >= 0, '实际：' + url);
    assert.ok(url.indexOf(ENC + '=usr_test_03') >= 0, '实际：' + url);
  });

  await test('⑤ POST 请求也要带参数', async function () {
    captured = [];
    await api.post('/api/flags', { title: '测试' });
    const url = lastUrl();
    assert.ok(url.indexOf(ENC + '=usr_test_03') >= 0, '实际：' + url);
    assert.strictEqual(captured[0].method, 'POST');
  });

  await test('⑥ DELETE 请求也要带参数', async function () {
    captured = [];
    await api.del('/api/flags/flg_01');
    assert.ok(lastUrl().indexOf(ENC + '=usr_test_03') >= 0, '实际：' + lastUrl());
  });

  await test('⑦ 上传接口（wx.uploadFile）也要带参数', async function () {
    captured = [];
    await api.uploadPhoto('/tmp/a.jpg');
    const c = captured[captured.length - 1];
    assert.strictEqual(c.kind, 'upload');
    assert.ok(c.url.indexOf(ENC + '=usr_test_03') >= 0, '实际：' + c.url);
  });

  await test('⑧ 参数名是中文「测试账号编号」（已 URL 编码）', function () {
    const src = fs.readFileSync(path.join(ROOT, 'utils', 'api.js'), 'utf8');
    assert.ok(src.indexOf("const TEST_PARAM = '测试账号编号'") >= 0,
      'api.js 里应该有 TEST_PARAM = 测试账号编号');
  });

  await test('⑨ 前端用的参数名和后端完全一致', function () {
    const fe = fs.readFileSync(path.join(ROOT, 'utils', 'api.js'), 'utf8');
    const be = fs.readFileSync(path.join(ROOT, '..', '02-后端', 'src', 'middleware', 'testAuth.js'), 'utf8');
    const feName = (fe.match(/const TEST_PARAM = '([^']+)'/) || [])[1];
    const beName = (be.match(/const TEST_PARAM = '([^']+)'/) || [])[1];
    assert.ok(feName, '前端没读到参数名');
    assert.ok(beName, '后端没读到参数名');
    assert.strictEqual(feName, beName, '前后端参数名不一致：' + feName + ' vs ' + beName);
    assert.strictEqual(feName, PARAM);
  });

  await test('⑩ 清除测试账号后参数不再出现', async function () {
    store.remove(store.TEST_USER_KEY);
    captured = [];
    await api.get('/api/flags');
    assert.ok(lastUrl().indexOf(ENC) < 0, '实际：' + lastUrl());
  });

  await test('⑪ GET 请求不会发出 undefined 参数', async function () {
    /* 【这条锁的是一个真实踩过的坑】
     *   wx.request 序列化 GET 参数时用 encodeURIComponent(value)，
     *   而 encodeURIComponent(undefined) === 'undefined'（字符串）。
     *   后端于是收到 ?status=undefined，
     *   拼成 WHERE f.status IN ('undefined') → 恒 0 行 → 广场永远是空的。
     *   utils/api.js 的 cleanUndefined() 负责挡掉它。
     *
     * ⚠️【断言怎么写才准确】
     *   不能查 'undefined=' —— 参数值是 undefined 时，
     *   URL 里出现的是 'status=undefined&'（后面跟的是 & 不是 =），
     *   查 'undefined=' 会漏掉 → 测试假通过。
     *   正确做法：把查询串按 & 切开，逐个检查「值」不等于 'undefined'。 */
    store.set(store.TEST_USER_KEY, 'usr_test_01');
    captured = [];
    await api.get('/api/flags', {
      view: 'rec',
      status: undefined,
      days: undefined,
      tier: undefined,
      page: 1,
      size: 20,
    });
    const url = lastUrl();
    const qs = url.split('?')[1] || '';
    const bad = qs.split('&').filter(function (kv) {
      const v = kv.split('=')[1];
      return v === 'undefined';
    });
    assert.strictEqual(bad.length, 0, '不该有值为 undefined 的参数，实际：' + url);
    /* 该传的还得在 */
    assert.ok(url.indexOf('view=rec') >= 0, '实际：' + url);
    assert.ok(url.indexOf('page=1') >= 0, '实际：' + url);
    assert.ok(url.indexOf('size=20') >= 0, '实际：' + url);
  });

  await test('⑫ undefined 清洗不影响 null 和空串', async function () {
    /* null / '' 可能承载业务语义，不能动 */
    store.set(store.TEST_USER_KEY, 'usr_test_01');
    captured = [];
    await api.get('/api/x', { a: null, b: '', c: undefined });
    const url = lastUrl();
    const qs = url.split('?')[1] || '';
    const keys = qs.split('&').map(function (kv) { return kv.split('=')[0]; });
    assert.ok(keys.indexOf('a') >= 0, 'null 应该保留，实际：' + url);
    assert.ok(keys.indexOf('b') >= 0, '空串应该保留，实际：' + url);
    assert.ok(keys.indexOf('c') < 0, 'undefined 不该出现，实际：' + url);
  });

  await test('⑬ POST 请求不受 undefined 清洗影响（本来就会被 JSON.stringify 丢掉）', async function () {
    store.set(store.TEST_USER_KEY, 'usr_test_03');
    captured = [];
    await api.post('/api/flags', { title: '测试', note: undefined, tag: '' });
    const body = captured[0];
    assert.strictEqual(body.method, 'POST');
    assert.ok(body.url.indexOf(ENC + '=usr_test_03') >= 0, '实际：' + body.url);
  });

  /* ---------------------------------------------------------------------
   * 汇总
   * ------------------------------------------------------------------ */
  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');

  if (failed) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log('  · ' + f.name + '\n      ' + f.message);
    });
    console.log('\n❌ 前端参数拼接测试未通过');
    process.exit(1);
  }
  console.log('\n✅ 前端参数拼接测试全部通过');
}

main().catch(function (e) {
  console.error('\n❌ 测试脚本本身出错：', e);
  process.exit(1);
});
