'use strict';
/**
 * 亏了 · 正式上线版 · 测试账号链路端到端验证
 * ===========================================================================
 * 【这个脚本做什么】
 *   起【真实的 HTTP 服务】，打【真实的接口】，验证测试账号整条链路通：
 *     登录页列账号 → 登录换 token → 带 token 访问业务接口
 *     → 只带「测试账号编号」也能访问 → 广场正常 → 真实用户被拒
 *     → 开关关掉时测试能力彻底消失
 *
 * 【和 test-account.test.js 的区别】
 *   test-account.test.js 直接调中间件函数（快，但绕过了 HTTP 层）；
 *   这个脚本起真服务、走真路由、经过 nginx 之外的一切 ——
 *   它能抓到「中间件挂载顺序错了」「路由没注册」这类问题。
 *
 * 【不需要装 MySQL】
 *   用 tests/_memdb.js 内存替身，通过 tests/mockdb-inject.js 预加载注入子进程。
 *
 * 【怎么跑】
 *   node tests/e2e-test-account.js
 * ===========================================================================
 */
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.E2E_PORT || 3977);
const PARAM = '测试账号编号';

function call(method, p, body, token) {
  return new Promise(function (resolve) {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: p, method: method, headers: headers },
      function (res) {
        let raw = '';
        res.on('data', function (c) { raw += c; });
        res.on('end', function () {
          let json = null;
          try { json = JSON.parse(raw); } catch (e) { json = null; }
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on('error', function (e) { resolve({ status: 0, body: null, raw: e.message }); });
    if (data) req.write(data);
    req.end();
  });
}

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '  ' + (detail || '')); }
}

/* 用预加载脚本把内存库注入子进程 */
const server = spawn(process.execPath, [
  '-r', path.join(__dirname, 'mockdb-inject.js'),
  path.join(ROOT, 'src', 'server.js'),
], {
  env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', SKIP_DB_CHECK: '1', TEST_MODE: 'true' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', d => log += d.toString());
server.stderr.on('data', d => log += d.toString());

function waitUp(cb) {
  let n = 0;
  (function w() {
    http.get('http://127.0.0.1:' + PORT + '/api/health', res => { res.resume(); cb(true); })
      .on('error', () => { if (++n > 30) return cb(false); setTimeout(w, 500); });
  })();
}

/**
 * 等待一个服务起来（Promise 版）
 * ⚠️ 第二个服务（开关关掉的那个）不能靠「睡 2.5 秒」——
 *    机器慢的时候它还没起来，请求就发出去了，
 *    拿到的是连接错误（body 为 null），测试会【假失败】。
 *    这里老老实实轮询到健康检查能通为止。
 * @returns {Promise<boolean>}
 */
function waitUpAsync() {
  return new Promise(function (resolve) {
    let n = 0;
    (function w() {
      http.get('http://127.0.0.1:' + PORT + '/api/health', function (res) {
        res.resume();
        resolve(true);
      }).on('error', function () {
        if (++n > 60) return resolve(false);
        setTimeout(w, 500);
      });
    })();
  });
}

waitUp(async function (up) {
  if (!up) { console.error('服务没起来\n' + log.slice(-2000)); server.kill(); process.exit(1); }
  console.log('\n══════ 真实接口端到端验证 ══════\n');
  console.log('--- 服务端日志 ---\n' + log.slice(-3000) + '\n---');

  const enc = encodeURIComponent(PARAM);

  /* ① GET /api/test/accounts */
  const accounts = await call('GET', '/api/test/accounts');
  ok('① GET /api/test/accounts 返回 10 个（这里是 2 个）',
    accounts.body && accounts.body.code === 0 && accounts.body.data.length === 2,
    JSON.stringify(accounts.body));
  ok('① 账号带编号/昵称/信用分',
    accounts.body && accounts.body.data[0].code && accounts.body.data[0].nickname !== undefined
      && accounts.body.data[0].creditScore !== undefined,
    JSON.stringify(accounts.body && accounts.body.data[0]));

  /* ② POST /api/test/login */
  const login = await call('POST', '/api/test/login?' + enc + '=usr_test_01');
  ok('② POST /api/test/login 返回 token',
    login.body && login.body.code === 0 && login.body.data && login.body.data.token,
    JSON.stringify(login.body));
  const token = login.body && login.body.data && login.body.data.token;

  /* ③ 用这个 token 打业务接口 */
  const profile = await call('GET', '/api/auth/profile', null, token);
  if (!profile.body || profile.body.code !== 0) {
    /* 失败时把服务端日志打出来 —— 500 的原因只在服务端日志里 */
    console.log('\n--- 服务端日志（失败时的现场）---\n' + log.slice(-4000) + '\n---');
  }
  ok('③ 拿测试 token 能访问 /api/auth/profile',
    profile.body && profile.body.code === 0,
    JSON.stringify(profile.body));
  ok('③ profile 里的用户就是测试01号',
    profile.body && profile.body.data && profile.body.data.name === '测试01号',
    JSON.stringify(profile.body && profile.body.data));

  /* ④ 只带参数、不带 token，也能打业务接口（中间件自动换身份） */
  const profile2 = await call('GET', '/api/auth/profile?' + enc + '=usr_test_06');
  ok('④ 只带「测试账号编号」也能访问业务接口',
    profile2.body && profile2.body.code === 0,
    JSON.stringify(profile2.body));
  ok('④ 身份确实是 06 号',
    profile2.body && profile2.body.data && profile2.body.data.name === '测试06号',
    JSON.stringify(profile2.body && profile2.body.data));

  /* ⑤ 广场列表带参数也能用 */
  const square = await call('GET', '/api/flags?' + enc + '=usr_test_01');
  ok('⑤ GET /api/flags 带参数正常返回',
    square.body && square.body.code === 0,
    JSON.stringify(square.body).slice(0, 200));

  /* ⑥ 真实用户不能通过测试通道登录 */
  const bad = await call('POST', '/api/test/login?' + enc + '=usr_real_01');
  ok('⑥ 真实用户不能通过测试通道登录',
    bad.body && bad.body.code !== 0,
    JSON.stringify(bad.body));

  /* ⑦ 不存在的号 */
  const bad2 = await call('POST', '/api/test/login?' + enc + '=usr_test_77');
  ok('⑦ 不存在的号明确报错',
    bad2.body && bad2.body.code !== 0,
    JSON.stringify(bad2.body));

  /* ⑧ 开关关掉时，/api/test 拒绝 */
  server.kill();
  const server2 = spawn(process.execPath, [
    '-r', path.join(__dirname, 'mockdb-inject.js'),
    path.join(ROOT, 'src', 'server.js'),
  ], {
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', SKIP_DB_CHECK: '1', TEST_MODE: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  /* ⚠️ 必须等它【真的起来】再发请求 —— 睡固定时间会假失败 */
  const up2 = await waitUpAsync();
  if (!up2) {
    console.error('第二个服务没起来');
    server2.kill();
    process.exit(1);
  }

  const off = await call('GET', '/api/test/accounts');
  ok('⑧ 开关关着时 /api/test/accounts 被拒绝',
    off.body && off.body.code !== 0,
    JSON.stringify(off.body));

    /* ⑨ 开关关着时，带参数打业务接口 → 参数无效，走正常鉴权（401）
     *    ⚠️ 必须在 server2.kill()【之前】请求 —— 否则服务已经关了，拿到的是连接错误。 */
    const noParam = await call('GET', '/api/auth/profile?' + enc + '=usr_test_01');
    ok('⑨ 开关关着时「测试账号编号」完全无效（不会给任何特权）',
      noParam.body && noParam.body.code === 40100,
      JSON.stringify(noParam.body));

    server2.kill();

    console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
    console.log(fail ? '\n❌ 端到端验证未通过' : '\n✅ 端到端验证全部通过');
    process.exit(fail ? 1 : 0);
});
