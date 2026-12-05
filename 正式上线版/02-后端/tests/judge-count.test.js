/**
 * 亏了 · 正式上线版 · 「应判人数」口径体检
 * ===========================================================================
 * 【这个测试在防什么】
 *   用户反馈（2026-12-05）：
 *     「见证席判定的人数有问题，明明只有一个见证人，
 *       但是这里显示应判人数是两个。」
 *
 * 【根因】
 *   节点判定汇总里的 shouldJudge 填的是 period.judgeCount ——
 *   而 judgeCount 的真实含义是【这个周期一共有几个判定节点】：
 *     7 天档  → judgeCount: 2（节点是第 1 天、第 7 天）
 *     14 天档 → judgeCount: 3（第 1 / 7 / 14 天）
 *     30/90 天档 → judgeCount: 4
 *   —— 【节点个数】被当成【人数】显示了。
 *   所以 7 天档的局不管有几个见证席，详情页都显示「应判人数 2」。
 *
 * 【正确口径】
 *   「应判人数」= 这一节点应该由几个见证席投票
 *              = 已接受邀请的见证席人数（排除发起人自己）。
 *
 * 【为什么要排除发起人自己】
 *   发起人不能给自己盖章 —— POST /api/witness/verdict 明确拦了
 *   「不能判定自己的局」。历史脏数据里发起人可能也在 flag_witness 名单里，
 *   那种行算进去的话「应判 2」但实际最多只有 1 个人能投票 —— 又对不上。
 *   （这些脏数据后续会清理，但计算口径必须先自己兜住。）
 *
 * 【这个文件测什么】
 *   ① GET /api/flags/:id → 1 个见证席时，节点 shouldJudge 必须是 1
 *   ② GET /api/flags/:id → 2 个见证席时，节点 shouldJudge 必须是 2
 *   ③ GET /api/flags/:id → 发起人自己在名单里，不算进应判人数
 *   ④ GET /api/flags/:id → acceptedWitnessCount 跟 shouldJudge 永远一致
 *   ⑤ GET /api/flags/my → 首页见证条的 shouldJudge 也是同一口径
 *
 * 【怎么跑】
 *   node tests/judge-count.test.js
 * ===========================================================================
 */
'use strict';

const assert = require('assert');
const path = require('path');
const { makeMemDb } = require('./_memdb');

const root = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(function () { passed++; console.log('  ✓ ' + name); })
    .catch(function (e) {
      failed++;
      failures.push({ name: name, message: e.message });
      console.log('  ✗ ' + name + '\n      ' + e.message);
    });
}

const memDb = makeMemDb();

const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* ---------------------------------------------------------------------------
 * 一、造数据
 * ------------------------------------------------------------------------ */

const OWNER = 'usr_jc_owner';
const W1 = 'usr_jc_w1';
const W2 = 'usr_jc_w2';

/* 7 天周期 → 节点日 = [1, 7]，judgeCount = 2
   正是「恒显示应判 2」的那个档位 */
const FLAG_ID = 'flg_jc_test';
const START_DATE = '2026-01-01';

/* 另一个局：今天刚开（第 1 天 = 节点日），专门用来测首页见证条
   —— 见证条只在「最近一个节点日打卡了、窗口还开着」的时候才出现 */
const LIVE_FLAG = 'flg_jc_live';

function todayStr() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

async function seed() {
  for (const u of [OWNER, W1, W2]) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [u, 'ox_' + u, '测试' + u]
    );
    await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', [u]);
  }

  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [FLAG_ID, OWNER, '应判人数测试局', '测试用', 70, 68, 70,
      7, START_DATE, '2026-01-08', 'running', 'T0', '[]',
      500, 0, 0.35, 'paid', 1, 1, 0, 0, 0, 0]
  );

  /* 第 1 天打卡成功（这样节点状态是 done，verdict 汇总才有意义） */
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        status, is_node_day)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', 1)`,
    ['cki_jc_1', FLAG_ID, OWNER, 1, START_DATE, 70, 'https://cos.example/jc.jpg']
  );

  /* 只放 1 个真正的见证席（accepted）—— 复现用户说的「只有一个见证人」 */
  await memDb.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
     VALUES (?, ?, ?, 'accepted', ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
    ['fw_jc_w1', FLAG_ID, W1, OWNER]
  );

  /* ---- 另一个局：今天刚开，专门测首页见证条 ---- */
  const today = todayStr();
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [LIVE_FLAG, OWNER, '见证条测试局', '测试用', 70, 68, 70,
      7, today, today, 'running', 'T0', '[]',
      500, 0, 0.35, 'paid', 1, 1, 0, 0, 0, 0]
  );

  /* 今天第 1 天打卡成功（= 节点日 + 窗口刚开）→ 首页见证条会出现 */
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        status, is_node_day, passed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', 1, NOW())`,
    ['cki_jc_live', LIVE_FLAG, OWNER, 1, today, 70, 'https://cos.example/jclive.jpg']
  );

  /* 这个局放 2 个见证席（其中发起人自己也在名单里 → 排除后只剩 1 个） */
  await memDb.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
     VALUES (?, ?, ?, 'accepted', ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
    ['fw_jc_live_w1', LIVE_FLAG, W1, OWNER]
  );
  await memDb.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
     VALUES (?, ?, ?, 'accepted', ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
    ['fw_jc_live_owner', LIVE_FLAG, OWNER, OWNER]
  );
}

/* ---------------------------------------------------------------------------
 * 二、mock 鉴权 + 取路由
 * ------------------------------------------------------------------------ */

const authPath = require.resolve(path.join(root, 'src', 'middleware', 'auth'));
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    requireAuth: function (req, res, next) {
      req.userId = req.headers['x-test-user-id'];
      req.user = { user_id: req.userId };
      next();
    },
    optionalAuth: function (req, res, next) { next(); },
    issueToken: async function () { return { token: 't', expiresAt: new Date() }; },
    resolveUser: async function () { return {}; },
    code2Openid: async function () { return { openid: 'ox' }; },
  },
};

function makeReq(method, url, body, userId) {
  return {
    method: method, url: url, originalUrl: url, body: body || {},
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId, query: {}, params: {}, get: function () { return undefined; },
  };
}

function makeRes() {
  const r = {
    statusCode: 0, body: null,
    json: function (b) {
      r.body = b; r.statusCode = 200;
      if (r._onDone) r._onDone(null);
      return r;
    },
  };
  return r;
}

function makeAsyncAware(router) {
  router.stack.forEach(function (layer) {
    if (!layer.route) return;
    layer.route.stack.forEach(function (s) {
      const orig = s.handle;
      s.handle = function (req, res, next) {
        try {
          const r = orig(req, res, next);
          if (r && typeof r.catch === 'function') {
            r.catch(function (e) { next(e); });
          }
        } catch (e) { next(e); }
      };
    });
  });
  return router;
}

async function call(router, method, url, body, userId) {
  /* ⚠️ 路由是【挂在 /api/flags 上】的（server.js 里 app.use('/api/flags', flagsRouter)），
     所以这里要把前缀去掉，只留路由自己认的那一段。
     （witness-settled-pending.test.js 也是这么做的。） */
  const rel = url.replace(/^\/api\/flags/, '') || '/';
  const req = makeReq(method, rel, body, userId);
  const res = makeRes();
  let captured = null;
  await new Promise(function (resolve) {
    let settled = false;
    function finish(err) {
      if (settled) return;
      settled = true; captured = err || null; resolve();
    }
    res._onDone = finish;
    router.handle(req, res, finish);
  });
  if (captured) throw captured;
  return res.body;
}

/* ---------------------------------------------------------------------------
 * 三、跑
 * ------------------------------------------------------------------------ */

(async function () {
  await seed();

  const flagsRouter = makeAsyncAware(require(path.join(root, 'src', 'routes', 'flags')));

  console.log('\n【应判人数 = 已接受邀请的见证席人数】');

  /* ---- ① 1 个见证席 → 应判 1 ---- */
  await test('只有 1 个见证席时，节点 shouldJudge = 1（不是 2）', async function () {
    const res = await call(flagsRouter, 'GET', '/api/flags/' + FLAG_ID, null, W1);
    assert.ok(res && res.code === 0, 'GET /api/flags/:id 返回异常：' + JSON.stringify(res));

    const nodes = (res.data && res.data.nodes) || [];
    assert.ok(nodes.length > 0, '返回里没有节点');

    nodes.forEach(function (n) {
      assert.strictEqual(
        n.verdict.shouldJudge, 1,
        '第 ' + n.index + ' 个节点的 shouldJudge 应该是 1，实际是 ' + n.verdict.shouldJudge +
        '（7 天档的 judgeCount=2 是【节点个数】，不是人数）'
      );
    });
  });

  /* ---- ② 加第 2 个见证席 → 应判 2 ---- */
  await test('有 2 个见证席时，节点 shouldJudge = 2', async function () {
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
       VALUES (?, ?, ?, 'accepted', ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
      ['fw_jc_w2', FLAG_ID, W2, OWNER]
    );

    const res = await call(flagsRouter, 'GET', '/api/flags/' + FLAG_ID, null, W1);
    const nodes = (res.data && res.data.nodes) || [];
    nodes.forEach(function (n) {
      assert.strictEqual(
        n.verdict.shouldJudge, 2,
        '第 ' + n.index + ' 个节点的 shouldJudge 应该是 2，实际是 ' + n.verdict.shouldJudge
      );
    });
  });

  /* ---- ③ 发起人自己不算 ---- */
  await test('发起人自己在名单里，不算进应判人数', async function () {
    /* 脏数据：发起人也有一条 accepted 的见证记录 */
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, expire_at)
       VALUES (?, ?, ?, 'accepted', ?, DATE_ADD(NOW(), INTERVAL 48 HOUR))`,
      ['fw_jc_owner', FLAG_ID, OWNER, OWNER]
    );

    const res = await call(flagsRouter, 'GET', '/api/flags/' + FLAG_ID, null, W1);
    const nodes = (res.data && res.data.nodes) || [];
    nodes.forEach(function (n) {
      assert.strictEqual(
        n.verdict.shouldJudge, 2,
        '发起人自己不能给自己盖章，不该算进应判人数 —— 第 ' + n.index +
        ' 个节点实际是 ' + n.verdict.shouldJudge
      );
    });
  });

  /* ---- ④ 「位见证席」人数跟「应判人数」永远一致 ---- */
  await test('acceptedWitnessCount 跟 shouldJudge 永远对得上', async function () {
    const res = await call(flagsRouter, 'GET', '/api/flags/' + FLAG_ID, null, W1);
    const nodes = (res.data && res.data.nodes) || [];
    const accepted = res.data.acceptedWitnessCount;

    nodes.forEach(function (n) {
      assert.strictEqual(
        n.verdict.shouldJudge, accepted,
        '第 ' + n.index + ' 个节点 shouldJudge=' + n.verdict.shouldJudge +
        '，但 acceptedWitnessCount=' + accepted + ' —— 两个数必须一致'
      );
    });
  });

  /* ---- ⑤ 首页见证条同一口径 ---- */
  await test('首页见证条 todayWitness.shouldJudge 也是同一口径', async function () {
    const res = await call(flagsRouter, 'GET', '/api/flags/my', null, OWNER);
    assert.ok(res && res.code === 0, 'GET /api/flags/my 返回异常：' + JSON.stringify(res));

    const list = (res.data && res.data.list) || [];
    const live = list.filter(function (f) { return f.id === LIVE_FLAG; })[0];
    assert.ok(live, '返回的 list 里找不到见证条测试局');
    assert.ok(live.todayWitness,
      '这个局今天刚打卡（第 1 天 = 节点日），见证条应该出现 —— ' +
      '没有 todayWitness 说明口径改动把见证条也弄没了');

    /* 见证席名单里有 2 条 accepted，但其中 1 条是发起人自己 → 应判 1 */
    assert.strictEqual(
      live.todayWitness.shouldJudge, 1,
      '首页见证条的 shouldJudge 应该是 1（2 个见证席里排除发起人自己），实际是 ' +
      live.todayWitness.shouldJudge
    );
  });

  /* ---- ⑥ 7 天档的 judgeCount 不能被当人数用 ---- */
  await test('7 天档 judgeCount = 2（节点个数），跟应判人数无关', async function () {
    const R = require(path.join(root, 'src', 'domain', 'rules'));
    assert.strictEqual(R.PERIODS[7].judgeCount, 2, '7 天档的 judgeCount 应该是 2（两个节点）');
    assert.deepStrictEqual(R.PERIODS[7].nodeDays, [1, 7], '7 天档的节点日应该是 [1, 7]');
  });

  console.log('\n════════════════════════════════════');
  if (failed > 0) {
    failures.forEach(function (f) {
      console.log('  ✗ ' + f.name);
      console.log('    ' + f.message);
    });
    console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
    console.log('❌ 「应判人数」口径体检未通过\n');
    process.exit(1);
  }
  console.log('通过 ' + passed + ' 项，失败 0 项');
  console.log('✅ 「应判人数」= 已接受邀请的见证席人数\n');
  process.exit(0);
})();
