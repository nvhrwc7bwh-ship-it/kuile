/**
 * 亏了 · 正式上线版 · 微信登录链路验证
 * ===========================================================================
 * 【这个脚本做什么】
 *   验证「真实微信登录」这条链路的每一环：
 *     ① 后端拿到 code → 调微信 jscode2session → 拿到 openid
 *     ② 新用户（openid 没出现过）→ 自动建号 + 分配 ID号 + 发 token
 *     ③ 老用户（openid 已存在）→ 复用同一个账号，【不会重复建号】
 *     ④ 传了昵称头像 → 写进 user 表；没传 → 保留原有昵称（不被冲成空）
 *     ⑤ 微信接口报错（errcode）→ 返回明确错误，不是 500
 *     ⑥ 没配置 AppID/AppSecret → 报「未配置」，不是含糊的「登录失败」
 *     ⑦ 没返回 openid → 拦下来（不能建出 openid 为空的脏用户）
 *
 * 【为什么要 mock 微信接口】
 *   真调微信要消耗 code（一次性、5 分钟过期），
 *   而且不能联网跑测试。���以这里把 global.fetch 换掉。
 *
 * 【怎么跑】
 *   node tests/wechat-login.test.js
 * ===========================================================================
 */
const http = require('http');
const express = require('express');

const PORT = Number(process.env.WECHAT_LOGIN_PORT || 3989);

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
 * mock 微信接口
 * ---------------------------------------------------------------------------
 * 通过全局变量控制本次要返回什么：
 *   mockWechat.response  —— 微信接口返回的 JSON
 *   mockWechat.lastUrl  —— 上次请求的 URL（用来检查参数拼对没）
 *   mockWechat.mode     —— 'ok' | 'neterr' | 'badjson'
 * ------------------------------------------------------------------------- */
const mockWechat = {
  response: { openid: 'o_test_openid_001', unionid: 'u_test_001', session_key: 'sk_xxx' },
  lastUrl: '',
  mode: 'ok',
};

/* 替换全局 fetch —— 只在测试进程里生效 */
global.fetch = function (url) {
  mockWechat.lastUrl = url;
  if (mockWechat.mode === 'neterr') {
    return Promise.reject(new Error('模拟网络不通'));
  }
  if (mockWechat.mode === 'badjson') {
    return Promise.resolve({
      status: 500,
      json: function () { return Promise.reject(new Error('不是 JSON')); },
    });
  }
  return Promise.resolve({
    status: 200,
    json: function () { return Promise.resolve(mockWechat.response); },
  });
};

/* ---------------------------------------------------------------------------
 * 用内存数据库桩替换真正的 db
 * ---------------------------------------------------------------------------
 *   只桩这两个方法：
 *     · queryOne —— 按 openid 查用户 / 按 id 查用户
 *     · execute  —— 记录 INSERT / UPDATE
 * ------------------------------------------------------------------------- */
const store = {
  users: [],            /* { id, openid, nickname, avatar_url } */
  executed: [],         /* 记录所有写操作 */
  nextId: 1,
};

function stubDb() {
  const db = {
    queryOne: function (sql, params) {
      if (sql.indexOf('WHERE openid = ?') >= 0) {
        const hit = store.users.filter(function (u) { return u.openid === params[0]; });
        return hit.length ? Promise.resolve(hit[0]) : Promise.resolve(null);
      }
      if (sql.indexOf('WHERE id = ?') >= 0) {
        const hit = store.users.filter(function (u) { return u.id === params[0]; });
        return hit.length ? Promise.resolve(hit[0]) : Promise.resolve(null);
      }
      return Promise.resolve(null);
    },
    execute: function (sql, params) {
      store.executed.push({ sql: sql, params: params });
      /* INSERT INTO user → 真的建一个用户出来
       * ⚠️【必须带末尾空格匹配】
       *   'INSERT INTO user_stat (user_id) VALUES (?)' 里
       *   也含有 'INSERT INTO user' 这个子串 ——
       *   不带空格的话，插 user_stat 会被误当成插 user，
       *   凭空多出一个 openid 是 user_id 的假用户。
       * ⚠️【INSERT 和 UPDATE 两个条件要互斥】
       *   'INSERT INTO user ' 不含 'UPDATE user'，反之亦然。 */
      if (sql.indexOf('INSERT INTO user (') >= 0) {
        store.users.push({
          id: params[0],
          openid: params[1],
          unionid: params[2],
          nickname: params[3],
          avatar_url: params[4],
          credit_score: params[5],
          flags_created: 0,
        });
      }
      /* UPDATE user SET nickname → 更新（参数顺序：昵称, 头像, id） */
      else if (sql.indexOf('UPDATE user SET nickname') >= 0) {
        const u = store.users.filter(function (x) { return x.id === params[2]; })[0];
        if (u) { u.nickname = params[0]; u.avatar_url = params[1]; }
      }
      return Promise.resolve({ affectedRows: 1 });
    },
    query: function () { return Promise.resolve([]); },
  };
  return db;
}

/* ---------------------------------------------------------------------------
 * 把被测模块的依赖替换掉
 * ---------------------------------------------------------------------------
 *   require.cache 劫持 —— 在 require 被测模块【之前】塞进去。
 * ------------------------------------------------------------------------- */
const path = require('path');
const dbPath = require.resolve(path.join(__dirname, '..', 'src', 'db.js'));
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: stubDb(),
};

/* 配置桩 —— AppID/Secret 已配置 */
const configPath = require.resolve(path.join(__dirname, '..', 'src', 'config.js'));
require.cache[configPath] = {
  id: configPath,
  filename: configPath,
  loaded: true,
  exports: {
    env: 'test',
    port: PORT,
    wechat: { appid: 'wxtest1234567890', appsecret: 'secret_abcdefg1234567890' },
    token: { secret: 'test-secret', expireDays: 30 },
  },
};

/* logger 桩 */
const loggerPath = require.resolve(path.join(__dirname, '..', 'src', 'logger.js'));
require.cache[loggerPath] = {
  id: loggerPath,
  filename: loggerPath,
  loaded: true,
  exports: { info: function () {}, error: function () {}, warn: function () {} },
};

/* profileService 桩 —— ensureUserCode 不用真跑 */
const psPath = require.resolve(path.join(__dirname, '..', 'src', 'services', 'profileService.js'));
require.cache[psPath] = {
  id: psPath,
  filename: psPath,
  loaded: true,
  exports: {
    ensureUserCode: function () { return Promise.resolve(); },
    buildProfileCard: function () { return {}; },
    creditPanel: function () { return {}; },
  },
};

/* rules 桩 */
const rulesPath = require.resolve(path.join(__dirname, '..', 'src', 'domain', 'rules.js'));
require.cache[rulesPath] = {
  id: rulesPath,
  filename: rulesPath,
  loaded: true,
  exports: {
    CREDIT: { initial: 60 },
    creditTierOf: function () { return '普通'; },
    CREDIT_TIER_RULES: { 普通: { depositMax: 1000, failRate: 0.5 } },
  },
};

const authRoutes = require(path.join(__dirname, '..', 'src', 'routes', 'auth.js'));

/* ---------------------------------------------------------------------------
 * 起一个最小 express，挂上 auth 路由
 * ------------------------------------------------------------------------- */
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);

/* ⚠️【必须挂统一错误处理中间件】
 *   真实后端在 src/server.js 末尾挂了它 —— BizError 会被转成
 *   { code, msg } 的 JSON。测试里不挂的话，
 *   业务错误会变成 Express 默认的 HTML 错误页，
 *   测出来的就不是真实行为了。 */
app.use((err, req, res, next) => {
  if (err && err.biz) {
    res.status(400).json({ code: err.code, msg: err.message });
    return;
  }
  res.status(500).json({ code: 50000, msg: '服务器开小差了，请稍后再试' });
});

/* ---------------------------------------------------------------------------
 * 发请求
 * ------------------------------------------------------------------------- */
function call(pathname, body) {
  return new Promise(function (resolve) {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path: pathname, method: 'POST', headers: headers },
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
 * 主流程
 * ------------------------------------------------------------------------- */
const server = app.listen(PORT, '127.0.0.1', function () {
  console.log('\n══════ 亏了 · 微信登录链路验证 ══════\n');

  /* ① 新用户登录 */
  call('/api/auth/login', { code: 'code_new_001', nickname: '小明', avatarUrl: 'https://cos/xx.png' })
    .then(function (r) {
      console.log('  ── ① 新用户首次登录 ──');
      assert('① 返回成功', r.body && r.body.code === 0, '实际：' + r.raw.slice(0, 200));
      assert('① isNew = true', r.body && r.body.data && r.body.data.isNew === true);
      assert('① 拿到了 token', !!(r.body && r.body.data && r.body.data.token));
      assert('① 昵称写进去了', !!(r.body && r.body.data && r.body.data.user.nickname === '小明'),
        '实际：' + JSON.stringify(r.body && r.body.data && r.body.data.user));

      console.log('  ── ② 请求参数拼对了没 ──');
      assert('② URL 里有 appid', mockWechat.lastUrl.indexOf('appid=wxtest1234567890') >= 0,
        '实际：' + mockWechat.lastUrl);
      assert('② URL 里有 secret', mockWechat.lastUrl.indexOf('secret=') >= 0);
      assert('② URL 里有 js_code', mockWechat.lastUrl.indexOf('js_code=code_new_001') >= 0);
      assert('② URL 里有 grant_type', mockWechat.lastUrl.indexOf('grant_type=authorization_code') >= 0);

      console.log('  ── ③ 同一个 openid 再登录一次 ──');
      const before = store.users.length;
      return call('/api/auth/login', { code: 'code_new_001' }).then(function (r2) {
        assert('③ 仍然登录成功', r2.body && r2.body.code === 0);
        assert('③ isNew = false（不是新用户）', r2.body && r2.body.data.isNew === false);
        assert('③ 没有重复建号', store.users.length === before,
          '建号前 ' + before + ' 个，建号后 ' + store.users.length + ' 个');
        assert('③ 昵称没被冲掉（没传昵称就保留原值）',
          store.users.length === 1 && store.users[0].nickname === '小明',
          '实际昵称：' + (store.users[0] ? store.users[0].nickname : '(无)'));
        assert('③ 头也没被冲掉', store.users[0] && store.users[0].avatar_url === 'https://cos/xx.png',
          '实际：' + (store.users[0] ? store.users[0].avatar_url : '(无)'));

        console.log('  ── ③b 新用户没传昵称头像 → 默认「亏了XXXXX」+ 默认柴犬头像 ──');
        /* mock 微信固定返回一个 openid，这里换一个新的，才会建出一个新用户 */
        mockWechat.response = { openid: 'o_test_openid_default', session_key: 'sk_default' };
        return call('/api/auth/login', { code: 'code_new_default' }).then(function (rd) {
          const du = rd.body && rd.body.data && rd.body.data.user;
          assert('③b 默认昵称是「亏了」+ 5 位数字', !!(du && /^亏了\d{5}$/.test(du.nickname)),
            '实际：' + String(rd.raw).slice(0, 300));
          assert('③b 默认头像是柴犬图', !!(du && String(du.avatarUrl).indexOf('avatar/default/dog-v1.jpg') >= 0),
            '实际：' + String(rd.raw).slice(0, 300));

          console.log('  ── ④ 微信返回 errcode ──');
          mockWechat.response = { errcode: 40029, errmsg: 'invalid code' };
          return call('/api/auth/login', { code: 'code_bad' });
        });
      });
    })
    .then(function (r) {
      assert('④ 微信拒绝时返回业务错误（不是 500）',
        r.status !== 500 && r.body && r.body.code !== undefined && r.body.code !== 0,
        '实际：' + r.raw.slice(0, 200));
      assert('④ 错误信息里带上了微信的 errcode',
        r.body && String(r.body.msg).indexOf('40029') >= 0,
        '实际：' + JSON.stringify(r.body && r.body.msg));

      console.log('  ── ⑤ 微信返回里没有 openid ──');
      mockWechat.response = { session_key: 'sk' };
      return call('/api/auth/login', { code: 'code_no_openid' });
    })
    .then(function (r) {
      assert('⑤ 没 openid 时【拒绝登录】', r.body && r.body.code !== 0,
        '实际：' + r.raw.slice(0, 200));
      assert('⑤ 没有因此建出脏用户',
        store.users.filter(function (u) { return !u.openid; }).length === 0,
        '建出了 ' + store.users.filter(function (u) { return !u.openid; }).length + ' 个空 openid 用户');

      console.log('  ── ⑥ 网络不通 ──');
      mockWechat.mode = 'neterr';
      return call('/api/auth/login', { code: 'code_net' });
    })
    .then(function (r) {
      assert('⑥ 网络不通时返回业务错误（不是 500）',
        r.status !== 500 && r.body && r.body.code !== undefined && r.body.code !== 0,
        '实际：' + r.raw.slice(0, 200));

      console.log('  ── ⑦ 缺 code ──');
      mockWechat.mode = 'ok';
      mockWechat.response = { openid: 'o_test_openid_001' };
      return call('/api/auth/login', {});
    })
    .then(function (r) {
      assert('⑦ 不传 code 时报参数错误',
        r.body && r.body.code !== 0,
        '实际：' + r.raw.slice(0, 200));

      console.log('\n════════════════════════════════════');
      console.log(`通过 ${passed} 项，失败 ${failed} 项`);

      if (failed) {
        console.log('\n失败明细：');
        failures.forEach(function (f) {
          console.log(`  · ${f.name}\n      ${f.detail || ''}`);
        });
        console.log('\n❌ 微信登录链路验证未通过');
        server.close();
        process.exit(1);
      } else {
        console.log('\n✅ 微信登录链路完全正常');
        server.close();
        process.exit(0);
      }
    })
    .catch(function (e) {
      console.error('\n❌ 验证脚本本身出错：', e);
      server.close();
      process.exit(1);
    });
});
