/**
 * 亏了 · 正式上线版 · 中文参数名联调验证
 * ===========================================================================
 * 【这个脚本做什么】
 *   需求要求参数名统一叫「测试账号编号」——
 *   这是个【中文】query 参数名，必须确认 Express 真能解析它。
 *
 *   验证五件事：
 *     ① 前端用 encodeURIComponent 拼出来的 GET 参数能解析到
 *     ② 解析出来的键【确实】就是中文「测试账号编号」
 *     ③ POST 把参数放 body 里能解析到
 *     ④ POST 把参数放 query 里能解析到
 *     ⑤ 不带参数时取到 null
 *
 * 【为什么必须用真实 HTTP】
 *   「URL 解码」这一步发生在 Express 的 query 解析中间件里 ——
 *   直接调函数是测不到这一层的。
 *   —— 这个坑踩过：写测试时如果路径少了个 `?`，
 *      参数会被当成路径的一部分，测试会【假失败】。
 *
 * 【怎么跑】
 *   node tests/cn-param.test.js
 * ===========================================================================
 */
const http = require('http');
const express = require('express');

const PORT = Number(process.env.CN_PARAM_PORT || 3988);
/** 测试账号编号 —— 全项目统一的参数名 */
const PARAM = '测试账号编号';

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

/**
 * 发一个 HTTP 请求
 * @param {string} method
 * @param {string} path 完整路径（含 query）
 * @param {object} body
 */
function call(method, path, body) {
  return new Promise(function (resolve) {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);

    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: path, method: method, headers: headers },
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

/* ---------------------------------------------------------------------------
 * 一个最小 express 应用：模拟后端读取参数的方式
 * ------------------------------------------------------------------------ */
const app = express();
app.use(express.json());

app.get('/probe', function (req, res) {
  res.json({
    direct: req.query[PARAM] === undefined ? null : req.query[PARAM],
    keys: Object.keys(req.query),
  });
});

app.post('/probe', function (req, res) {
  res.json({
    direct: req.query[PARAM] === undefined ? null : req.query[PARAM],
    bodyDirect: req.body[PARAM] === undefined ? null : req.body[PARAM],
  });
});

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------ */
const server = app.listen(PORT, '127.0.0.1', function () {
  console.log('\n══════ 亏了 · 中文参数名联调验证 ══════\n');

  /* 编码后的参数名 —— 前端 utils/api.js 里就是这么拼的 */
  const enc = encodeURIComponent(PARAM);

  call('GET', '/probe?' + enc + '=usr_test_01')
    .then(function (r) {
      assert('① GET：encodeURIComponent 拼的参数能解析到值',
        r.body && r.body.direct === 'usr_test_01',
        '实际：' + JSON.stringify(r.body));

      assert('② GET：解析出来的键就是中文「测试账号编号」',
        r.body && r.body.keys.indexOf(PARAM) >= 0,
        '实际键：' + JSON.stringify(r.body && r.body.keys));

      assert('③ GET：只有一个参数（没多出别的东西）',
        r.body && r.body.keys.length === 1,
        '实际键：' + JSON.stringify(r.body && r.body.keys));

      /* ④ POST 放 body */
      const body = {};
      body[PARAM] = 'usr_test_03';
      return call('POST', '/probe', body);
    })
    .then(function (r) {
      assert('④ POST：body 里的中文键能解析到值',
        r.body && r.body.bodyDirect === 'usr_test_03',
        '实际：' + JSON.stringify(r.body));

      /* ⑤ POST 放 query */
      return call('POST', '/probe?' + enc + '=usr_test_01', {});
    })
    .then(function (r) {
      assert('⑤ POST：query 里的中文参数能解析到值',
        r.body && r.body.direct === 'usr_test_01',
        '实际：' + JSON.stringify(r.body));

      /* ⑥ 不带参数 */
      return call('GET', '/probe');
    })
    .then(function (r) {
      assert('⑥ 不带参数时取到 null（不会误判成有值）',
        r.body && r.body.direct === null,
        '实际：' + JSON.stringify(r.body));

      /* ⑦ 多个参数时中文参数仍然正确 */
      return call('GET', '/probe?other=1&' + enc + '=usr_test_07&more=2');
    })
    .then(function (r) {
      assert('⑦ 多个参数混排时中文参数仍能解析到',
        r.body && r.body.direct === 'usr_test_07',
        '实际：' + JSON.stringify(r.body));

      console.log('\n════════════════════════════════════');
      console.log(`通过 ${passed} 项，失败 ${failed} 项`);

      if (failed) {
        console.log('\n失败明细：');
        failures.forEach(function (f) {
          console.log(`  · ${f.name}\n      ${f.detail || ''}`);
        });
        console.log('\n❌ 中文参数名验证未通过');
        process.exitCode = 1;
      } else {
        console.log('\n✅ 中文参数名「测试账号编号」在真实 HTTP 下完全可用');
      }

      server.close();
      process.exit(failed ? 1 : 0);
    })
    .catch(function (e) {
      console.error('\n❌ 验证脚本本身出错：', e);
      server.close();
      process.exit(1);
    });
});
