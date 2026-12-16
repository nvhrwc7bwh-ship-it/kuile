/**
 * 亏了 · 正式上线版 · 见证席「打卡状态守卫 + 打卡推送」专项测试
 * ===========================================================================
 * 【这个文件防的是什么】
 *   2026-12-03 用户提出（三句话）：
 *     ① 打卡通过 → 推送给见证席
 *     ② 断卡 → 不显示
 *     ③ 打卡通过 = 一定有照片（打卡流程是「先传照片 → AI 判定 → 通过」，
 *        照片是打卡成功的前提）
 *
 *   【原来错在哪】
 *     ① notificationService.pendingVerdictNotifs
 *          只看「这天的 checkin 记录存不存在」→ 太松
 *          ⚠️ checkin 是【懒生成】的：
 *            ① 还没打卡 → ensureCheckin 建了一条空记录（status='pending'）
 *            ② 打卡照被 AI 拒了 → status 保持 'pending'、photo_url 为空
 *          这两种情况见证席都会收到「待你判定」，点进去却没照片可判。
 *
 *     ② witness.js 的 buildWitnessGroup
 *          把 status='pending' 也算成 'now（轮到你判）」→ 太松
 *
 *     ③ POST /api/witness/verdict
 *          【完全不检查】打卡状态 → 洞
 *          （见证席可以在没物证的情况下凭空盖章）
 *
 *   【修法 —— 口径统一成一句话】
 *     只有 checkin.status='ok'（打卡通过）才需要见证席判定。
 *     既然「打卡通过 = 照片一定在」，就不必再单独判断照片存不存在。
 *
 *     status='pending'  → 还没打卡      → 面板 'future'，不通知，不能判
 *     status='rejected' → 断卡          → 面板 'fail'，  不通知，不能判
 *     status='ok'       → 打卡通过      → 面板 'now'/'done'，通知，能判
 *
 *   【断卡为什么不显示】
 *     断卡是【发起人自己的失败】，不是见证席能判的东西：
 *       · 断卡由凌晨定时任务自动判定（checkin.status='rejected'）
 *       · 结算时 breaks > limit 直接判负，不等见证席投票
 *       · 见证席能选的只有「通过 / 判作弊 / 存疑」，没有「算他断卡」
 *
 * 【本次改动不碰的东西】
 *   ❌ 押金逻辑   ❌ 状态机   ❌ 登录鉴权
 *   ❌ 接口契约（已有接口只加字段，不删不改）
 *   ❌ 数据库表结构（一张没动）
 *
 * 【怎么跑】
 *   node tests/witness-evidence.test.js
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
 * 一、准备：内存库 + mock 鉴权
 * ------------------------------------------------------------------------ */

const memDb = makeMemDb();

const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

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

/* ---------------------------------------------------------------------------
 * 二、造数据
 * ------------------------------------------------------------------------ */

const OWNER = 'usr_owner';      /* Flag 的主人 */
const W1 = 'usr_w1';            /* 见证席 1 */
const W2 = 'usr_w2';            /* 见证席 2 */
const STRANGER = 'usr_x';       /* 不相关的号 */

const FLAG_ID = 'flg_ev_01';
const PERIOD = 30;              /* nodeDays = [1, 10, 20, 30] */
const NODE_DAYS = [1, 10, 20, 30];

/* ---------------------------------------------------------------------------
 * ⚠️ 2026-12-04 修：日期必须【相对今天】算，不能写死
 * ---------------------------------------------------------------------------
 * 【原来错在哪】
 *   start_date 写死 '2026-01-01'，check_date 写死 '2026-01-0N'。
 *   而判定窗口是「节点日之后的 48 小时」——
 *   一旦运行日期超过 2026-01-03，所有节点的窗口都【早就关了】，
 *   算出来的通知全是 expired（窗口已关闭）、go 为空。
 *
 * 【怎么修】
 *   把「第 30 天」锚定在【今天】——
 *   于是「第 30 天」这个节点的判定窗口一定是开的（正在等我判定），
 *   往前推的节点（第 1/10/20 天）自然都在过去。
 *   start_date = 今天 - 29 天，于是「第 N 天」的节点日 = 今天 - (30 - N)。
 *
 * 【为什么用第 30 天做「ok 节点」】
 *   只有【最新的那个节点】窗口才可能是开的，
 *   拿它测「打卡通过 → 生成待判定通知」才符合用例语义。
 * ------------------------------------------------------------------------- */
function nodeDate(day) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (PERIOD - day));
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + mm + '-' + dd;
}

const START_DATE = nodeDate(1);
const END_DATE = nodeDate(PERIOD);
/* 最新的节点（第 30 天）—— 判定窗口一定是开的 */
const LATEST_DAY = PERIOD;
const LATEST_NODE_INDEX = NODE_DAYS.indexOf(LATEST_DAY) + 1;   /* = 4 */

async function seed() {
  for (const u of [OWNER, W1, W2, STRANGER]) {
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
      PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
      500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
  );

  /* W1 / W2 是这个局的见证席 */
  for (const w of [W1, W2]) {
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw_' + w, FLAG_ID, w, OWNER]
    );
  }
}

/**
 * 造一条打卡记录
 * @param {number} dayIndex 第几天
 * @param {string} status    pending / ok / rejected
 * @param {string} photoUrl  照片地址（空 = 没照片）
 */
async function seedCheckin(dayIndex, status, photoUrl, extraPhotos = 0) {
  const id = 'cki_' + dayIndex + '_' + status;
  await memDb.execute(
    `INSERT INTO checkin
       (id, flag_id, user_id, day_index, check_date, weight, photo_url,
        random_word, note, status, is_node_day)
     VALUES (?, ?, ?, ?, ?, 70, ?, '测试词', '', ?, ?)`,
    [id, FLAG_ID, OWNER, dayIndex, nodeDate(dayIndex), photoUrl || '',
      status, NODE_DAYS.includes(dayIndex) ? 1 : 0]
  );
  for (let i = 0; i < extraPhotos; i++) {
    await memDb.execute(
      `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url, is_cover)
       VALUES (?, ?, ?, ?, ?)`,
      ['pho_' + id + '_' + i, id, i, 'http://x/extra' + i + '.jpg', i === 0 ? 1 : 0]
    );
  }
  return id;
}

/* ---------------------------------------------------------------------------
 * 三、跑路由
 * ------------------------------------------------------------------------ */

function makeReq(method, url, body, userId) {
  return {
    method: method,
    url: url,
    originalUrl: url,
    body: body || {},
    headers: { authorization: 'Bearer test', 'x-test-user-id': userId },
    userId: userId,
    query: {},
    params: {},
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
        } catch (e) {
          next(e);
        }
      };
    });
  });
  return router;
}

async function call(router, method, url, body, userId) {
  const rel = url.replace(/^\/api\/witness/, '') || '/';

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
    router.handle(req, res, finish);
  });

  if (captured) throw captured;
  return res.body;
}

/* ---------------------------------------------------------------------------
 * 四、测试
 * ------------------------------------------------------------------------ */

async function main() {
  console.log('\n══════ 亏了 · 见证席「打卡状态守卫 + 打卡推送」专项测试 ══════\n');

  await seed();

  const witness = makeAsyncAware(require(path.join(root, 'src', 'routes', 'witness')));
  const notificationService = require(path.join(root, 'src', 'services', 'notificationService'));

  /* ============================================================
   * 一、通知：只有「打卡通过」才生成「待判定」
   * ============================================================ */
  console.log('【一、通知的可见性】');

  /* ⚠️ 用公开的 buildNotifs（pendingVerdictNotifs 没导出）——
   *   buildNotifs = 现算的三类「要我行动」+ 库里存的普通通知，
   *   里面能拿到 type='verdict_todo' 的那些。 */
  async function todoNotifs(uid) {
    const d = await notificationService.buildNotifs(uid);
    /* 两栏互斥后待判定在 action 栏，这里两栏一起看 */
    return d.action.concat(d.all).filter(x => x.type === 'verdict_todo');
  }

  await test('没打卡 → 不生成「待你判定」通知', async function () {
    const todo = await todoNotifs(W1);
    assert.strictEqual(todo.length, 0, '不应该有待判通知');
  });

  await test('status=pending（没打卡 / 照片没落库）→ 不生成通知', async function () {
    await seedCheckin(1, 'pending', '');
    const todo = await todoNotifs(W1);
    assert.strictEqual(todo.length, 0,
      '打卡照还没落库就通知判定，见证席点进去没照片可判 —— ' + JSON.stringify(todo));
  });

  await test('status=rejected（断卡）→ 不生成通知', async function () {
    await seedCheckin(10, 'rejected', '');
    const todo = await todoNotifs(W1);
    assert.strictEqual(todo.length, 0, '断卡是发起人自己的失败，见证席不用管');
  });

  await test('status=ok（打卡通过）→ 生成「待你判定」通知', async function () {
    /* ⚠️ 用【最新节点】（第 30 天）——
     *   只有它的判定窗口还是开的（正在等我判定），
     *   用已经过去的日子算出来的都是「窗口已关闭」。 */
    await seedCheckin(LATEST_DAY, 'ok', 'http://x/ok.jpg');
    const todo = await todoNotifs(W1);
    assert.strictEqual(todo.length, 1, '应该有一条待判通知：' + JSON.stringify(todo));
    assert.strictEqual(todo[0].go, 'witness', '待判通知要能跳到见证席面板：' + JSON.stringify(todo[0]));
    assert.strictEqual(todo[0].flagId, FLAG_ID);
  });

  await test('已经判过的节点 → 变成灰态「已判定」，不再是待办', async function () {
    await memDb.execute(
      `INSERT INTO verdict (id, flag_id, node_index, witness_id, decision, reason)
       VALUES (?, ?, ?, ?, 'pass', '')`,
      ['vd_1', FLAG_ID, LATEST_NODE_INDEX, W1]
    );
    const d = await notificationService.buildNotifs(W1);
    const todo = d.all.filter(x => x.type === 'verdict_todo');
    const done = d.all.filter(x => x.type === 'verdict_done');
    assert.strictEqual(todo.filter(x => !x.done).length, 0,
      '判过的节点不该再出现在待办里');
    assert.ok(done.length >= 1, '判过的应该保留成灰态流水');
  });

  /* ============================================================
   * 二、POST /verdict 的打卡状态守卫（服务端硬拦）
   * ============================================================ */
  console.log('\n【二、POST /verdict 的打卡状态守卫】');

  await test('status=pending（没打卡通过）→ 拒绝判定', async function () {
    /* 第 1 天是 pending（照片没落库） */
    let threw = null;
    try {
      await call(witness, 'POST', '/api/witness/verdict',
        { flagId: FLAG_ID, nodeIndex: 1, decision: 'pass' }, W1);
    } catch (e) { threw = e; }
    assert.ok(threw, '没打卡通过应该拒绝判定');
    assert.ok(/打卡/.test(threw.message), '错误提示要说清楚是打卡的问题：' + threw.message);
  });

  await test('断卡节点 → 拒绝判定', async function () {
    let threw = null;
    try {
      await call(witness, 'POST', '/api/witness/verdict',
        { flagId: FLAG_ID, nodeIndex: 2, decision: 'pass' }, W1);
    } catch (e) { threw = e; }
    assert.ok(threw, '断卡节点应该拒绝判定');
  });

  await test('打卡通过 → 判定成功', async function () {
    /* ⚠️ 用【独立的新局】——
     *   前面「已经判过的节点」那个用例已经给 FLAG_ID 的最新节点插了一条判定，
     *   同一个节点不能再判（幂等保护会挡掉）。
     *   这里另起一个干净的局来验证「正常判定能成功」。 */
    const f6 = 'flg_ev_06';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f6, OWNER, '判定成功局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw6_' + W1, f6, W1, OWNER]
    );
    await memDb.execute(
      `INSERT INTO checkin
         (id, flag_id, user_id, day_index, check_date, weight, photo_url,
          random_word, note, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, 70, ?, '测试词', '', 'ok', 1)`,
      ['cki_6_ok', f6, OWNER, LATEST_DAY, nodeDate(LATEST_DAY), 'http://x/ok6.jpg']
    );

    const r = await call(witness, 'POST', '/api/witness/verdict',
      { flagId: f6, nodeIndex: LATEST_NODE_INDEX, decision: 'pass', reason: '照片正常' }, W1);
    assert.ok(r && r.code === 0, '应该判定成功：' + JSON.stringify(r));
    const rows = await memDb.query(
      'SELECT decision FROM verdict WHERE flag_id = ? AND node_index = ? AND witness_id = ?',
      [f6, LATEST_NODE_INDEX, W1]
    );
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].decision, 'pass');
  });

  await test('同一个节点重复判定 → 拒绝（幂等）', async function () {
    let threw = null;
    try {
      await call(witness, 'POST', '/api/witness/verdict',
        { flagId: FLAG_ID, nodeIndex: LATEST_NODE_INDEX, decision: 'cheat' }, W1);
    } catch (e) { threw = e; }
    assert.ok(threw, '重复判定应该被挡住');
  });

  await test('不是见证席 → 拒绝（老规则没被破坏）', async function () {
    let threw = null;
    try {
      await call(witness, 'POST', '/api/witness/verdict',
        { flagId: FLAG_ID, nodeIndex: 4, decision: 'pass' }, STRANGER);
    } catch (e) { threw = e; }
    assert.ok(threw, '非见证席应该被挡住');
  });

  /* ============================================================
   * 三、面板节点状态（buildWitnessGroup）
   * ============================================================ */
  console.log('\n【三、面板的节点状态】');

  await test('pending 节点在面板上是 future 不是 now', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, W1);
    assert.ok(r && r.code === 0, '接口应该成功：' + JSON.stringify(r));
    const n1 = r.data.nodes.find(n => n.index === 1);
    assert.strictEqual(n1.state, 'future',
      '第 1 天是 pending（没打卡通过），不该是 now');
    const n2 = r.data.nodes.find(n => n.index === 2);
    assert.strictEqual(n2.state, 'fail', '第 10 天断卡 → fail');
  });

  await test('ok 节点在面板上是 now（还没人判）', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, W1);
    /* ⚠️ 用【最新节点】—— 上面已经给它插了一条 W1 的 pass 判定，
     *   所以这里要另起一个干净的局来验证「没人判 → now」。
     *   （原用例跟「已经判过的节点」用例共用同一个局，互相污染。） */
    const f5 = 'flg_ev_05';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f5, OWNER, '面板状态局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw5_' + W1, f5, W1, OWNER]
    );
    await memDb.execute(
      `INSERT INTO checkin
         (id, flag_id, user_id, day_index, check_date, weight, photo_url,
          random_word, note, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, 70, ?, '测试词', '', 'ok', 1)`,
      ['cki_5_ok', f5, OWNER, LATEST_DAY, nodeDate(LATEST_DAY), 'http://x/ok5.jpg']
    );

    const r5 = await call(witness, 'GET', '/api/witness/panel/' + f5, null, W1);
    assert.ok(r5 && r5.code === 0, '接口应该成功：' + JSON.stringify(r5));
    const nLast = r5.data.nodes.find(n => n.index === LATEST_NODE_INDEX);
    assert.strictEqual(nLast.state, 'now',
      '打卡通过但还没人判 → now（实际拿到 ' + nLast.state + '）');
  });

  /* ============================================================
   * 四、物证照片（shots）—— 见证席要判的就是照片
   * ============================================================ */
  console.log('\n【四、物证照片（shots）】');

  await test('待判节点的打卡照要出现在 shots 里', async function () {
    /* 用一个干净的局：打卡通过 + 有照片 */
    const f7 = 'flg_ev_07';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f7, OWNER, '物证测试局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw7_' + W1, f7, W1, OWNER]
    );
    await memDb.execute(
      `INSERT INTO checkin
         (id, flag_id, user_id, day_index, check_date, weight, photo_url,
          random_word, note, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, 70, ?, '测试词', '', 'ok', 1)`,
      ['cki_7_ok', f7, OWNER, LATEST_DAY, nodeDate(LATEST_DAY), 'http://x/ok7.jpg']
    );

    const r = await call(witness, 'GET', '/api/witness/panel/' + f7, null, W1);
    assert.ok(r && r.code === 0, '接口应该成功：' + JSON.stringify(r));
    assert.ok(r.data.pending, '这一局应该有待判节点');
    assert.ok(Array.isArray(r.data.shots), 'shots 必须是数组');
    assert.strictEqual(r.data.shots.length, 1,
      '打卡照应该出现在 shots 里（实际 ' + JSON.stringify(r.data.shots) + '）');
    assert.strictEqual(r.data.shots[0].src, 'http://x/ok7.jpg',
      '照片地址要原样带出来');
    assert.strictEqual(r.data.shots[0].day, LATEST_DAY,
      '要标清楚是第几天的照片');
    /* 空位：4 格固定，不足补空 */
    assert.strictEqual(r.data.shotSlots.length, 3,
      '1 张照片 + 3 个空位 = 4 格（实际 ' + r.data.shotSlots.length + '）');
  });

  await test('补充照片（checkin_photo）也要进 shots', async function () {
    const f8 = 'flg_ev_08';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f8, OWNER, '补充照片局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw8_' + W1, f8, W1, OWNER]
    );
    await memDb.execute(
      `INSERT INTO checkin
         (id, flag_id, user_id, day_index, check_date, weight, photo_url,
          random_word, note, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, 70, ?, '测试词', '', 'ok', 1)`,
      ['cki_8_ok', f8, OWNER, LATEST_DAY, nodeDate(LATEST_DAY), 'http://x/cover8.jpg']
    );
    /* 补充照片（checkin_photo）*/
    for (let i = 0; i < 2; i++) {
      await memDb.execute(
        `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url, is_cover)
         VALUES (?, ?, ?, ?, ?)`,
        ['pho_8_' + i, 'cki_8_ok', i, 'http://x/extra8_' + i + '.jpg', i === 0 ? 1 : 0]
      );
    }

    const r = await call(witness, 'GET', '/api/witness/panel/' + f8, null, W1);
    const shots = r.data.shots || [];
    assert.ok(shots.length >= 2,
      '主图 + 补充照片都要能拿到（实际 ' + JSON.stringify(shots) + '）');
    assert.ok(shots.some(s => s.src === 'http://x/cover8.jpg'),
      '主图要在：' + JSON.stringify(shots));
    assert.ok(shots.some(s => s.src.indexOf('/extra') >= 0),
      '补充照片也要在：' + JSON.stringify(shots));
  });

  /* ============================================================
   * 五、打卡通过 → 推送给见证席（notifyWitnessesToJudge）
   * ============================================================ */
  console.log('\n【五、打卡通过 → 推送见证席】');

  await test('notifyWitnessesToJudge 给未判定的见证席各推一条', async function () {
    /* 用一个干净的局，避免受上面的种子数据干扰 */
    const f2 = 'flg_ev_02';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f2, OWNER, '推送测试局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    for (const w of [W1, W2]) {
      await memDb.execute(
        `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
         VALUES (?, ?, ?, 'accepted', ?)`,
        ['fw2_' + w, f2, w, OWNER]
      );
    }

    const flagService = require(path.join(root, 'src', 'services', 'flagService'));
    const n = await flagService.notifyWitnessesToJudge({
      flagId: f2, flagTitle: '推送测试局', day: 20, ownerId: OWNER,
    });
    assert.strictEqual(n, 2, '两个见证席都该收到通知');

    const rows = await memDb.query(
      `SELECT user_id, type, flag_id FROM notification
        WHERE flag_id = ? AND type = 'verdict_todo'`,
      [f2]
    );
    assert.strictEqual(rows.length, 2, '应该落了两条 verdict_todo 通知');
    assert.ok(rows.every(r => r.flag_id === f2));
    assert.ok(rows.some(r => r.user_id === W1));
    assert.ok(rows.some(r => r.user_id === W2));
  });

  await test('非节点日不推送', async function () {
    const flagService = require(path.join(root, 'src', 'services', 'flagService'));
    const n = await flagService.notifyWitnessesToJudge({
      flagId: 'flg_ev_02', flagTitle: '推送测试局', day: 15, ownerId: OWNER,
    });
    assert.strictEqual(n, 0, '第 15 天不是节点日，不该推送');
  });

  await test('已经判过这个节点的见证席 → 不重复推', async function () {
    const f3 = 'flg_ev_03';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f3, OWNER, '去重测试局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw3_' + W1, f3, W1, OWNER]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'accepted', ?)`,
      ['fw3_' + W2, f3, W2, OWNER]
    );
    /* W1 已经判过第 3 个节点（day=20） */
    await memDb.execute(
      `INSERT INTO verdict (id, flag_id, node_index, witness_id, decision, reason)
       VALUES (?, ?, 3, ?, 'pass', '')`,
      ['vd_3', f3, W1]
    );

    const flagService = require(path.join(root, 'src', 'services', 'flagService'));
    const n = await flagService.notifyWitnessesToJudge({
      flagId: f3, flagTitle: '去重测试局', day: 20, ownerId: OWNER,
    });
    assert.strictEqual(n, 1, '只有 W2 该收到通知（W1 已经判过了）');
  });

  await test('还没接受的见证席 → 不推送', async function () {
    const f4 = 'flg_ev_04';
    await memDb.execute(
      `INSERT INTO flag
         (id, user_id, title, reason, start_weight, target_weight, cur_weight,
          period_days, start_date, end_date, status, tier, tier_history,
          deposit_amount, deposit_paid, deposit_rate, deposit_status,
          checked_days, streak, breaks, break_limit, watch_count, like_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f4, OWNER, '待接受测试局', '测试用', 70, 68, 70,
        PERIOD, START_DATE, END_DATE, 'running', 'T2', '[]',
        500, 0, 0.35, 'paid', 0, 0, 0, 2, 0, 0]
    );
    await memDb.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by)
       VALUES (?, ?, ?, 'invited', ?)`,
      ['fw4_' + W1, f4, W1, OWNER]
    );

    const flagService = require(path.join(root, 'src', 'services', 'flagService'));
    const n = await flagService.notifyWitnessesToJudge({
      flagId: f4, flagTitle: '待接受测试局', day: 20, ownerId: OWNER,
    });
    assert.strictEqual(n, 0, '还没接受邀请的不算见证席');
  });

  /* ============================================================
   * 六、接口契约：只加不改
   * ============================================================ */
  console.log('\n【六、接口契约】');

  await test('/panel/:flagId 原有字段一个没少', async function () {
    const r = await call(witness, 'GET', '/api/witness/panel/' + FLAG_ID, null, W1);
    assert.ok(Array.isArray(r.data.nodes), 'nodes 还在');
    assert.ok('isWitness' in r.data);
    assert.ok('applied' in r.data);
  });

  await test('数据库表结构没动', async function () {
    const fs = require('fs');
    const sql = fs.readFileSync(
      path.join(root, 'migrations', '001_init.sql'), 'utf8'
    );
    /* notification 表没加列 */
    const m = sql.match(/CREATE TABLE `notification` \(([\s\S]*?)\n\) ENGINE/);
    assert.ok(m, '应该能找到 notification 的建表语句');
    assert.ok(!/node_index/.test(m[1]), 'notification 没加 node_index 列 —— 不用改表结构');
  });

  /* ============================================================
   * 收尾
   * ============================================================ */
  console.log('\n════════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);

  if (failed > 0) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log(`  ✗ ${f.name}\n    ${f.message}`);
    });
    console.log('');
    process.exit(1);
  }

  console.log('✅ 见证席「打卡状态守卫 + 打卡推送」专项测试全部通过');
  console.log('');
  process.exit(0);
}

main().catch(function (e) {
  console.error('测试崩了：', e && e.stack ? e.stack : e);
  process.exit(1);
});
