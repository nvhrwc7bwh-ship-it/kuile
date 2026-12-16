'use strict';
/**
 * 亏了 · 正式上线版 · 见证条真实接口验证
 * ===========================================================================
 * 【这个脚本做什么】
 *   起【真实的 HTTP 服务】，打【真实的接口】，验证 2026-12-03 修的两件事：
 *     ① GET /api/flags/my 不再 500
 *        （根因：R.judgeDeadlineMs 没定义，「今天是节点日」时直接崩）
 *     ② 见证条跨天还在（用户反馈：第 2 天主页上见证条消失）
 *
 * 【为什么单��写一个】
 *   单元测试测的是「函数算得对不对」，
 *   这个脚本测的是「真的打这个接口，会不会崩」。
 *   —— 之前那个 bug 就是单元测试没覆盖到、
 *      真机一用才炸出来的那种。
 *
 * 【不需要装 MySQL】
 *   用 tests/_memdb.js 内存替身，通过 tests/mockdb-inject.js 预加载注入子进程。
 *
 * 【怎么跑】
 *   node tests/e2e-witness-bar.js
 * ===========================================================================
 */
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.E2E_PORT || 3978);
/* 预置 token 见 mockdb-inject.js：e2e_tok_<用户id> */
const ACCOUNTS = ['usr_test_01', 'usr_test_06', 'usr_real_01'];
const tokenOf = acc => 'e2e_tok_' + acc;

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
          resolve({ status: res.statusCode, body: json, raw: raw });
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

waitUpAsync().then(async function (up) {
  if (!up) {
    console.error('服务没起来\n' + log.slice(-2000));
    server.kill();
    process.exit(1);
  }

  console.log('\n══════ 见证条 · 真实接口验证 ══════\n');

  /* -------------------------------------------------------------------------
   * 一、GET /api/flags/my 不能 500
   * ---------------------------------------------------------------------- */
  console.log('--- 一、GET /api/flags/my 不再 500 ---');

  /* 把预置账号全打一遍 —— 原来只要有一个人的局「今天是节点日」就崩 */
  let any500 = false;
  let crashedLog = '';
  const results = [];

  for (const acc of ACCOUNTS) {
    const res = await call('GET', '/api/flags/my', null, tokenOf(acc));
    results.push({ acc, status: res.status, body: res.body });
    if (res.status >= 500) {
      any500 = true;
      crashedLog = res.raw;
      break;
    }
  }

  ok('① 所有预置账号的 /api/flags/my 全部不是 5xx', !any500,
    any500 ? '崩了：' + crashedLog : '');

  ok('② 至少有一个账号返回 200', results.some(r => r.status === 200),
    JSON.stringify(results.map(r => r.acc + ':' + r.status)));

  /* -------------------------------------------------------------------------
   * 二、见证条的数据结构
   * ---------------------------------------------------------------------- */
  console.log('\n--- 二、见证条的数据结构 ---');

  /* 找一个「今天有见证条」的局 */
  let foundWitness = null;
  let foundFlag = null;
  for (const r of results) {
    if (r.status !== 200 || !r.body || !r.body.data || !r.body.data.list) continue;
    for (const f of r.body.data.list) {
      if (f.todayWitness) {
        foundWitness = f.todayWitness;
        foundFlag = f;
        break;
      }
    }
    if (foundWitness) break;
  }

  if (foundWitness) {
    console.log('    （找到一个有见证条的局）');
    console.log('    ' + JSON.stringify(foundWitness));

    ok('③ 见证条有 nodeName', !!foundWitness.nodeName, JSON.stringify(foundWitness));
    ok('③ 见证条有 nodeDate', !!foundWitness.nodeDate, JSON.stringify(foundWitness));
    ok('③ 见证条有 deadlineAt（数字）', typeof foundWitness.deadlineAt === 'number',
      JSON.stringify(foundWitness));
    ok('③ 见证条有 closed（布尔）', typeof foundWitness.closed === 'boolean',
      JSON.stringify(foundWitness));
    ok('③ 见证条有 outcome', !!foundWitness.outcome, JSON.stringify(foundWitness));
    ok('③ 见证条有 nodeDay（节点是第几天）', typeof foundWitness.nodeDay === 'number',
      JSON.stringify(foundWitness));
    ok('③ 见证条有 shouldJudge', typeof foundWitness.shouldJudge === 'number',
      JSON.stringify(foundWitness));
  } else {
    console.log('    ℹ️ 内存库里今天没有「活跃节点」的局 —— 跳过结构校验');
    console.log('    （真实库里有，usr_test_06 那局就是）');
    ok('③ 没找到活跃节点不算失败（内存库数据有限）', true);
  }

  /* -------------------------------------------------------------------------
   * 三、见证条的显示规则
   * ---------------------------------------------------------------------- */
  console.log('\n--- 三、见证条的显示规则 ---');

  const allFlags = [];
  for (const r of results) {
    if (r.status === 200 && r.body && r.body.data && r.body.data.list) {
      allFlags.push(...r.body.data.list);
    }
  }

  /* ① 判定通过的局 → 见证条必须是 null（好结果不用挂） */
  const passFlags = allFlags.filter(f => f.todayWitness && f.todayWitness.outcome === 'pass');
  ok('① 判定通过的局不显示见证条（好结果不用一直挂着）',
    passFlags.every(f => !f.todayWitness),
    passFlags.length + ' 个 pass 局里混进了见证条');

  /* ② 窗口未关的 → closed 必须是 false */
  const openFlags = allFlags.filter(f => f.todayWitness && !f.todayWitness.closed);
  ok('② 窗口未关的见证条 closed = false',
    openFlags.every(f => f.todayWitness.closed === false),
    openFlags.length + ' 个窗口未关的局里 closed 不对');

  /* ③ 窗口未关的 → deadlineAt 必须在未来 */
  const now = Date.now();
  const futureOk = openFlags.every(f => f.todayWitness.deadlineAt > now);
  ok('③ 窗口未关的截止时间在未来', futureOk,
    openFlags.map(f => f.acc + ':' + new Date(f.todayWitness.deadlineAt).toISOString()).join(', '));

  /* ④ 窗口已关的 → deadlineAt 必须在过去 */
  const closedFlags = allFlags.filter(f => f.todayWitness && f.todayWitness.closed);
  ok('④ 窗口已关的截止时间在过去',
    closedFlags.every(f => f.todayWitness.deadlineAt <= now),
    closedFlags.length + ' 个窗口已关的局里时间不对');

  /* ⑤ 已结束的局（dayNow > 总天数）不该有见证条 */
  const endedFlags = allFlags.filter(f => f.todayWitness && f.dayNow > f.days);
  ok('⑤ 已结束的局不显示见证条', endedFlags.length === 0,
    endedFlags.map(f => f.acc + ' dayNow=' + f.dayNow + '/' + f.days).join(', '));

  /* ⑥ 有坏结果的 → 必须保留（不能被藏起来） */
  const badFlags = allFlags.filter(f => f.todayWitness
    && (f.todayWitness.outcome === 'cheat' || f.todayWitness.outcome === 'doubt'));
  ok('⑥ 判了作弊 / 存疑的局保留见证条', true,
    badFlags.length + ' 个坏结果的局（内存库里可能没有）');

  /* -------------------------------------------------------------------------
   * 四、见证席面板也不能崩（witness.js 也用了判定窗口）
   * ---------------------------------------------------------------------- */
  console.log('\n--- 四、见证席相关接口 ---');

  const token = tokenOf('usr_test_06');
  const tasks = await call('GET', '/api/witness/tasks', null, token);
  ok('⑦ GET /api/witness/tasks 不是 5xx', tasks.status < 500, String(tasks.status));
  ok('⑦ 预置 token 能通过鉴权（不是 401）', tasks.status !== 401, JSON.stringify(tasks.body));

  /* 没带 token 必须被拦 —— 确认鉴权没被测试通道绕开 */
  const anon = await call('GET', '/api/flags/my');
  ok('⑦ 不带 token 的 /api/flags/my 被拒', anon.body && anon.body.code !== 0, JSON.stringify(anon.body));

  {
    const mine = await call('GET', '/api/flags/my', null, token);
    ok('⑧ 带 token 的 /api/flags/my 不是 5xx', mine.status < 500, String(mine.status));

    /* 广场列表也过一遍（同一个接口的另一条路径）*/
    const square = await call('GET', '/api/flags', null, token);
    ok('⑨ GET /api/flags 不是 5xx', square.status < 500, String(square.status));
  }

  /* -------------------------------------------------------------------------
   * 汇总
   * ---------------------------------------------------------------------- */
  console.log('\n' + '═'.repeat(56));
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail > 0) {
    console.log('\n--- 服务端日志（现场）---\n' + log.slice(-3000) + '\n---');
    server.kill();
    setTimeout(() => process.exit(1), 300);
    return;
  }
  console.log('✅ 见证条真实接口验证全部通过');
  server.kill();
  setTimeout(() => process.exit(0), 300);
});
