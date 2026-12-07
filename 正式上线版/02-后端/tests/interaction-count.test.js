/**
 * 亏了 · 正式上线版 · 互动次数计数测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   见证席候选池的门槛是「累计互动 ≥ 10 次」，
 *   而这个计数器之前【只认关注和举报】—— 点赞、留言、围观都不计数。
 *
 *   结果是个死循环：
 *     用户点赞留言了一大堆 → 互动次数还是 0 → 永远进不了候选池
 *     → 想进候选池就得互动 → 可互动又不计数 → 卡死。
 *
 *   这个测试把正确的口径锁住：
 *     · 点赞 / 留言 / 回复 / 围观 都要计数
 *     · 取消赞 / 取消围观【不减】（累计口径）
 *     · 关注 / 举报 的既有口径不变
 *     · 没有 user_stat 行时不能静默丢计数（要补插）
 *
 * 【怎么跑】
 *   node tests/interaction-count.test.js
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

/* ---------------------------------------------------------------------------
 * 一、准备：内存库 + 路由
 * ------------------------------------------------------------------------ */

const memDb = makeMemDb();

/* 把 db 模块换成内存替身 */
const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* ---------------------------------------------------------------------------
 * 二、造数据
 * ------------------------------------------------------------------------ */

const OWNER = 'usr_owner';   /* Flag 的主人 */
const ACTOR = 'usr_actor';   /* 点赞留言的人 */
const OTHER = 'usr_other';   /* 第三个号 */

const FLAG_ID = 'flg_test_01';

/* ---------------------------------------------------------------------------
 * 三、mock 鉴权中间件
 * ---------------------------------------------------------------------------
 * ⚠️ 必须 mock —— 不能用真的 requireAuth：
 *   真的 requireAuth 会拿 token 去 session 表查人，
 *   而内存库的 JOIN 处理会把它解析成【某个别的用户】，
 *   于是 handler 跑起来了但操作的是错的账号，测试全乱。
 *
 *   这里的替身：直接把 req.userId 设成 req.headers['x-test-user-id']。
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

async function seed() {
  for (const u of [OWNER, ACTOR, OTHER]) {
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
    [FLAG_ID, OWNER, '测试局', '测试用', 70, 68, 70,
      30, '2026-01-01', '2026-01-30', 'running', 'T2', '[]',
      500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );
}

/* ---------------------------------------------------------------------------
 * 三、取互动次数
 * ------------------------------------------------------------------------ */

async function countOf(userId) {
  const row = await memDb.queryOne(
    'SELECT interaction_count FROM user_stat WHERE user_id = ?',
    [userId]
  );
  return row ? Number(row.interaction_count) || 0 : 0;
}

/* ---------------------------------------------------------------------------
 * 四、跑路由
 * ------------------------------------------------------------------------ */

/**
 * 造一个能调路由的假 req/res
 */
function makeReq(method, url, body, userId) {
  return {
    method: method,
    url: url,
    originalUrl: url,
    body: body || {},
    /* mock 掉的 requireAuth 认这个头 */
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId,
    query: {},
    get: function () { return undefined; },
  };
}

function makeRes() {
  const r = {
    statusCode: 0,
    body: null,
    json: function (b) {
      r.body = b;
      r.statusCode = 200;
      /* 告诉调用方「已经响应了」—— router.handle 不会调 next() */
      if (r._onDone) r._onDone(null);
      return r;
    },
  };
  return r;
}

/**
 * 让 router 能正确捕获【异步 handler 抛出的错误】
 *
 * ⚠️ Express 4 不会自动 catch 异步 handler 的 reject ——
 *   本项目的路由全是 `async (req, res, next) => {...}`，
 *   所以 throw 出来的 BizError 会变成【未处理的 Promise 拒绝】，
 *   既不会走到 next(err)，测试也测不到「应该报错」。
 *
 *   这里把每个 handler 包一层，把 reject 转成 next(err)。
 */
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
        } catch (e) {
          next(e);
        }
      };
    });
  });
  return router;
}

/**
 * 调一个路由，捕获它抛出的错误
 *
 * ⚠️ 用 router.handle() 而不是自己匹配路由 ——
 *   Express 自己的匹配最准（能正确处理 :id 之类的参数），
 *   自己写正则反而容易漏掉各种情况。
 *
 * ⚠️ URL 要【去掉挂载前缀】——
 *   social 路由挂在 /api/social 上，
 *   它自己的路由路径是 /flags/:id/like（不含 /api/social）。
 */
async function call(router, method, url, body, userId) {
  /* 去掉 /api/social 前缀 */
  const rel = url.replace(/^\/api\/social/, '') || '/';

  const req = makeReq(method, rel, body, userId);
  const res = makeRes();
  let captured = null;

  await new Promise(function (resolve) {
    let settled = false;
    function finish(err) {
      if (settled) return;
      settled = true;
      captured = err || null;
      resolve();
    }
    res._onDone = finish;
    /* 路由跑完但没响应（比如抛错走了 next(err)）→ next 会被调到 */
    router.handle(req, res, finish);
  });

  if (captured) throw captured;
  return res.body;
}

/* ---------------------------------------------------------------------------
 * 五、测试
 * ------------------------------------------------------------------------ */

async function main() {
  console.log('\n══════ 亏了 · 互动次数计数测试 ══════\n');

  await seed();

  const social = makeAsyncAware(require(path.join(root, 'src', 'routes', 'social')));

  /* ============================================================
     一、点赞
     ============================================================ */
  console.log('【点赞】');

  await test('点赞一次 → 互动次数 +1', async function () {
    const before = await countOf(ACTOR);
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/like', {}, ACTOR);
    assert.strictEqual(await countOf(ACTOR), before + 1, '点赞后互动次数没涨');
  });

  await test('点赞自己的 Flag 被拒绝，且不计数', async function () {
    const before = await countOf(OWNER);
    let threw = false;
    try {
      await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/like', {}, OWNER);
    } catch (e) {
      threw = true;
    }
    assert.ok(threw, '给自己点赞应该报错');
    assert.strictEqual(await countOf(OWNER), before, '被拒绝的操作不该计数');
  });

  /* ⚠️ 2026-12-07 点赞规则改了：只增不减，点过不可取消、不能撤销。
   *   重复点赞是幂等的：不删赞、不减 like_count、不重复计互动。 */
  await test('重复点赞 → 不会取消，赞数不减、互动次数不变', async function () {
    const before = await countOf(ACTOR);
    const likesBefore = Number((await memDb.queryOne('SELECT like_count FROM flag WHERE id = ?', [FLAG_ID])).like_count);
    const body = await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/like', {}, ACTOR);
    assert.strictEqual(body.data.liked, true, '重复点赞后仍应是已赞');
    assert.strictEqual(body.data.already, true, '应告知「已经点过了」');
    assert.strictEqual(await countOf(ACTOR), before, '重复点赞不该再计互动');
    const likesAfter = Number((await memDb.queryOne('SELECT like_count FROM flag WHERE id = ?', [FLAG_ID])).like_count);
    assert.strictEqual(likesAfter, likesBefore, '重复点赞不该改赞数');
    const rows = await memDb.query('SELECT id FROM `like` WHERE flag_id = ? AND user_id = ?', [FLAG_ID, ACTOR]);
    assert.strictEqual(rows.length, 1, '赞记录应该还在，且只有一条');
  });

  /* 详情页靠 isLiked 决定按钮状态；没有它，页面会把「已赞」当成「没赞」 */
  await test('详情接口带 isLiked：点过赞的人 true，没点过的人 / 游客 false', async function () {
    const flagService = require(path.join(root, 'src', 'services', 'flagService'));
    const mine = await flagService.getFlag(FLAG_ID, ACTOR);
    assert.strictEqual(mine.isLiked, true, '点过赞的人应该是 isLiked=true');
    const owner = await flagService.getFlag(FLAG_ID, OWNER);
    assert.strictEqual(owner.isLiked, false, '没点过赞的人应该是 false');
    const guest = await flagService.getFlag(FLAG_ID, null);
    assert.strictEqual(guest.isLiked, false, '游客应该是 false');
  });

  /* ============================================================
     二、留言
     ============================================================ */
  console.log('\n【留言】');

  await test('留言一条 → 互动次数 +1', async function () {
    const before = await countOf(ACTOR);
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/messages',
      { content: '测试留言', anonymous: true }, ACTOR);
    assert.strictEqual(await countOf(ACTOR), before + 1, '留言后互动次数没涨');
  });

  await test('回复留言 → 互动次数 +1', async function () {
    const msgs = await memDb.query('SELECT id FROM message WHERE user_id = ?', [ACTOR]);
    const before = await countOf(OWNER);
    await call(social, 'POST', '/api/social/messages/' + msgs[0].id + '/reply',
      { content: '测试回复' }, OWNER);
    assert.strictEqual(await countOf(OWNER), before + 1, '回复后互动次数没涨');
  });

  await test('空留言被拒绝，且不计数', async function () {
    const before = await countOf(ACTOR);
    let threw = false;
    try {
      await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/messages',
        { content: '   ' }, ACTOR);
    } catch (e) {
      threw = true;
    }
    assert.ok(threw, '空留言应该报错');
    assert.strictEqual(await countOf(ACTOR), before, '被拒绝的操作不该计数');
  });

  /* ============================================================
     三、围观
     ============================================================ */
  console.log('\n【围观】');

  await test('围观 → 互动次数 +1', async function () {
    const before = await countOf(OTHER);
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/watch', {}, OTHER);
    assert.strictEqual(await countOf(OTHER), before + 1, '围观后互动次数没涨');
  });

  await test('取消围观 → 互动次数【不减】（累计口径）', async function () {
    const before = await countOf(OTHER);
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/watch', {}, OTHER);
    assert.strictEqual(await countOf(OTHER), before, '取消围观不该改变累计次数');
  });

  await test('带 off=true 取消围观 → 互动次数【不减】', async function () {
    /* ⚠️ 前置状态：必须【先围观一次】，让 supervise 表里有这行。
     *   否则 off=true 时已无记录，会落进「新增」分支（那是既有业务行为，不归这里管）。
     *   上一条测试刚把围观取消了，所以这里要先补回来。 */
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/watch', {}, OTHER);

    const before = await countOf(OTHER);
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/watch',
      { off: true }, OTHER);
    assert.strictEqual(await countOf(OTHER), before, '取消围观不该改变累计次数');
  });

  /* ============================================================
     四、关注 / 举报（既有口径不能变）
     ============================================================ */
  console.log('\n【关注 / 举报】');

  await test('关注 → 互动次数 +1（既有口径不变）', async function () {
    const before = await countOf(ACTOR);
    await call(social, 'POST', '/api/social/follow', { userId: OWNER }, ACTOR);
    assert.strictEqual(await countOf(ACTOR), before + 1, '关注后互动次数没涨');
  });

  await test('重复关注同一个人 → 不再计数（既有口径不变）', async function () {
    const before = await countOf(ACTOR);
    await call(social, 'POST', '/api/social/follow', { userId: OWNER }, ACTOR);
    assert.strictEqual(await countOf(ACTOR), before, '重复关注不该计数');
  });

  await test('举报 → 互动次数 +1（既有口径不变）', async function () {
    const before = await countOf(OTHER);
    await call(social, 'POST', '/api/social/objections', {
      flagId: FLAG_ID, type: 'report', reasonCode: 'other', content: '测试举报',
    }, OTHER);
    assert.strictEqual(await countOf(OTHER), before + 1, '举报后互动次数没涨');
  });

  /* ============================================================
     五、兜底：没有 user_stat 行也不能丢计数
     ============================================================ */
  console.log('\n【兜底】');

  await test('没有 user_stat 行的用户，互动不会被静默丢掉', async function () {
    /* 造一个没有统计行的用户 */
    const NOSTAT = 'usr_nostat';
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', 60, 0)`,
      [NOSTAT, 'ox_nostat', '没有统计行']
    );

    const row = await memDb.queryOne(
      'SELECT interaction_count FROM user_stat WHERE user_id = ?', [NOSTAT]);
    assert.strictEqual(row, null, '前置条件：这个用户不该有统计行');

    /* 点赞 —— 应该把统计行补出来，且计数为 1 */
    await call(social, 'POST', '/api/social/flags/' + FLAG_ID + '/like', {}, NOSTAT);

    const after = await memDb.queryOne(
      'SELECT interaction_count FROM user_stat WHERE user_id = ?', [NOSTAT]);
    assert.ok(after, '互动之后应该补出 user_stat 行');
    assert.strictEqual(Number(after.interaction_count), 1, '补出来的行计数应该是 1');
  });

  /* ============================================================
     六、静态检查：不能有人绕过 addInteraction 直接改计数
     ============================================================ */
  console.log('\n【静态检查】');

  await test('social.js 里所有互动计数都走 addInteraction（口径统一）', function () {
    const fs = require('fs');
    const src = fs.readFileSync(path.join(root, 'src', 'routes', 'social.js'), 'utf8');
    /* 除了 addInteraction 函数体本身，不该再有裸的 interaction_count + 1
     * ⚠️ 用 \r?\n 而不是 \n —— Windows 上读出来的文件是 CRLF，
     *    只匹配 \n 会导致函数体没被摘掉，把自己也算成「绕过」。 */
    const body = src.replace(/async function addInteraction[\s\S]*?\r?\n}\r?\n/, '');
    const bare = body.match(/interaction_count\s*=\s*interaction_count\s*\+\s*1/g);
    assert.strictEqual(bare, null,
      '还有地方绕过 addInteraction 直接改计数 —— 口径会不一致：' + (bare || []).join(' | '));
  });
  await test('addInteraction 存在且被 5 个互动点调用', function () {
    const fs = require('fs');
    const src = fs.readFileSync(path.join(root, 'src', 'routes', 'social.js'), 'utf8');
    assert.ok(/async function addInteraction/.test(src), '缺少 addInteraction 函数');
    const calls = src.match(/await addInteraction\(/g) || [];
    assert.strictEqual(calls.length, 6,
      'addInteraction 应该被调用 6 次（点赞/围观/留言/回复/关注/举报），实际 ' + calls.length);
  });

  await test('addInteraction 没有碰任何业务表（只有 user_stat）', function () {
    const fs = require('fs');
    const src = fs.readFileSync(path.join(root, 'src', 'routes', 'social.js'), 'utf8');
    const fn = src.match(/async function addInteraction[\s\S]*?\r?\n}/);
    assert.ok(fn, '找不到 addInteraction');
    const body = fn[0];
    /* 只允许出现 user_stat —— 抓出所有 FROM/INTO/UPDATE 后面的表名 */
    const tables = body.match(/\b(?:FROM|INTO|UPDATE)\s+`?(\w+)`?/gi) || [];
    assert.ok(tables.length > 0, 'addInteraction 里应该至少有一处表操作');
    tables.forEach(function (t) {
      const name = t.replace(/^(?:FROM|INTO|UPDATE)\s+/i, '').replace(/`/g, '');
      assert.strictEqual(name, 'user_stat',
        'addInteraction 只准碰 user_stat，发现它碰到了：' + name);
    });
  });

  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');

  if (failed) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log('  · ' + f.name + '\n      ' + f.message);
    });
    console.log('\n❌ 互动次数计数测试未通过');
    process.exit(1);
  }
  console.log('\n✅ 互动次数计数测试全部通过');
}

main().catch(function (e) {
  console.error('\n❌ 测试脚本本身出错：', e);
  process.exit(1);
});
