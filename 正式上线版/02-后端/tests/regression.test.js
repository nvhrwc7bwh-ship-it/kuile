/**
 * 亏了 · 正式上线版 · 回归测试（本次修复的 bug 锁）
 * ===========================================================================
 * 【这个脚本防的是什么】
 *   把「这次修复过的、曾经会引发 500 或数据错误的 bug」写成断言。
 *   以后谁（或哪个 AI）把代码改回去，这里立刻红。
 *
 *   覆盖的 bug：
 *     1. app.js 解构了不存在的 api 导出 → 小程序启动即崩
 *     2. witness.js 查了不存在的 f.days 列 → 接口 500
 *     3. flag 表没有 total_days 列 → 进度天数取到 undefined
 *     4. flags_created 从不自增 → 新人保护永久有效
 *     5. AI 判定服务写了但没人调用 → 打卡永远 pending
 *     6. checked_days / streak 从不更新 → 进度条永远 0%
 *     7. 微信支付私钥走文件路径时签名被跳过 → 下单必失败
 *     8. 见证席节点日期全都等于生效日
 *
 * 【怎么跑】
 *   node tests/regression.test.js
 * ===========================================================================
 */
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { makeMemDb } = require('./_memdb');

const root = path.resolve(__dirname, '..');
const frontRoot = path.resolve(root, '..', '03-小程序前端');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e) => {
      failed++;
      failures.push({ name, message: e.message });
      console.log(`  ✗ ${name}\n      ${e.message}`);
    });
}

function readFile(p) {
  return fs.readFileSync(p, 'utf8');
}

async function main() {
  console.log('══════ 亏了 · 回归测试（防止旧 bug 复发）══════\n');

  /* ============================================================
     一、静态检查：源码里不该再出现的写法
     ============================================================ */
  console.log('【静态检查】');

  await test('app.js 不再解构不存在的 api 导出', () => {
    const src = readFile(path.join(frontRoot, 'app.js'));
    assert.ok(
      !/const\s*\{\s*api\s*\}\s*=\s*require/.test(src),
      'app.js 仍然写着 const { api } = require(...) —— api 导出不存在，小程序启动即崩'
    );
    assert.ok(
      /const\s+api\s*=\s*require/.test(src),
      'app.js 应该用 const api = require(...)'
    );
  });

  await test('前端 utils/api.js 确实导出了 get/post 等函数（不含 api 键）', () => {
    const src = readFile(path.join(frontRoot, 'utils', 'api.js'));
    const m = /module\.exports\s*=\s*\{([^}]*)\}/.exec(src);
    assert.ok(m, '找不到 module.exports');
    const exported = m[1].split(',').map((s) => s.split(':')[0].trim()).filter(Boolean);
    assert.ok(exported.includes('get'), 'api.js 应导出 get');
    assert.ok(exported.includes('post'), 'api.js 应导出 post');
    assert.ok(!exported.includes('api'), 'api.js 不应导出名为 api 的键');
  });

  await test('后端 SQL 不再引用 flag 表不存在的 days / total_days 列', () => {
    const files = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (['node_modules', '.git', 'logs'].includes(e.name)) continue;
          walk(p);
        } else if (e.name.endsWith('.js')) files.push(p);
      }
    })(path.join(root, 'src'));

    for (const f of files) {
      const src = readFile(f);
      const lines = src.split(/\r?\n/);
      lines.forEach((ln, i) => {
        assert.ok(
          !/\bf\.days\b/.test(ln),
          `${path.relative(root, f)}:${i + 1} 仍引用 f.days —— flag 表没有 days 列，会报 Unknown column`
        );
        assert.ok(
          !/\bf\.total_days\b/.test(ln),
          `${path.relative(root, f)}:${i + 1} 仍引用 f.total_days —— flag 表没有 total_days 列`
        );
      });
    }
  });

  await test('微信支付签名不再依赖 config.pay.privateKey（非空判断）', () => {
    const src = readFile(path.join(root, 'src', 'services', 'wechatPay.js'));
    assert.ok(
      !/if\s*\(\s*config\.pay\.serialNo\s*&&\s*config\.pay\.privateKey\s*\)/.test(src),
      'wechatPay.js 仍用 config.pay.privateKey 判断是否签名 —— 私钥走文件路径时会整段跳过 Authorization 头'
    );
    assert.ok(
      /getPrivateKey\(\)/.test(src),
      'wechatPay.js 应该用 getPrivateKey() 判断私钥是否存在'
    );
  });

  /* ============================================================
     二、行为检查：跑真实代码验证结果
     ============================================================ */
  console.log('\n【行为检查】');

  const memDb = makeMemDb();
  const dbPath = require.resolve('../src/db');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

  /* AI 服务 mock：不真的调模型 */
  const aiPath = require.resolve('../src/services/aiReview');
  let aiCalls = 0;
  /* ⚠️ 2026-12-02：判定改成【同步 + 结构化标签】了 ——
     · aiMode 决定 mock 返回什么：
       'pass'      → 照片合格（手写词回显目标词）
       'no_scale'  → 读不到秤面读数
       'no_word'   → 照片里没有手写
       'wrong_word'→ 手写词跟目标词不一样
       'timeout'   → AI 超时（可以「两次提交后放行」）
       'auth'      → AI 服务不可用（401，【永远不通过】）
     · 手写词的比对是【服务端】做的（checkinIssues.sameWord），
       所以 mock 必须回显 randomWord，否则会被判「写错词」。 */
  let aiMode = 'pass';

  /* ⚠️ 2026-12-02：AI 失败的两种口径
     · timeout → 写 verdict='error_timeout'  → countAiFailures 数它 → 第 2 次放行
     · auth / server / network
               → 写 verdict='error_service'  → countAiFailures 【不数它】→ 永不通过
     这个区分是本次修复的核心 —— 之前 401 也被算成 'error'，
     第 2 次就放行了，等于 AI 从没工作过用户也能打卡成功。 */
  const FAIL_VERDICT = {
    timeout: 'error_timeout',
    auth: 'error_service',
    server: 'error_service',
    network: 'error_service',
  };
  const FAIL_KIND = {
    timeout: 'timeout',
    auth: 'auth',
    server: 'server',
    network: 'network',
  };

  const aiMock = {
    reviewCheckin: async function (p) {
      aiCalls++;
      if (FAIL_KIND[aiMode]) {
        /* 模拟方舟超时 / 故障。
         * ⚠️ 必须像真的 aiReview 一样【写一条 ai_review 记录】——
         *   flagService.countAiFailures 就是数这个来判定「失败过几次」的。
         *   verdict 要按失败种类写对：只有 'error_timeout' 才计数。 */
        try {
          await memDb.execute(
            `INSERT INTO ai_review
               (id, biz_type, biz_id, model, prompt_version, request_id, raw_response, verdict, score, reason, cost_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['rev_test_' + aiCalls, 'checkin', p.checkinId || '', 'test-model', 'v2',
             'req_test', JSON.stringify({ error: '模拟的 AI 调用失败' }), FAIL_VERDICT[aiMode], null,
             '模拟的 AI 调用失败', 100]
          );
        } catch (e) { /* 内存库没这张表就跳过 */ }
        return {
          ok: false,
          aiError: '模拟的 AI 调用失败',
          errorKind: FAIL_KIND[aiMode],
          scaleReadable: false,
          scaleReading: null,
          handwritePresent: false,
          handwriteLegible: false,
          handwriteText: '',
          photoClear: true,
          photoSuspicious: false,
          aiEnabled: true,
        };
      }
      const base = {
        ok: true,
        aiError: '',
        errorKind: '',
        scaleReadable: true,
        scaleReading: 68.5,
        handwritePresent: true,
        handwriteLegible: true,
        handwriteText: p.randomWord || '',
        photoClear: true,
        photoSuspicious: false,
        aiEnabled: true,
      };
      if (aiMode === 'no_scale') { base.scaleReadable = false; base.scaleReading = null; }
      if (aiMode === 'no_word') { base.handwritePresent = false; base.handwriteLegible = false; base.handwriteText = ''; }
      if (aiMode === 'wrong_word') { base.handwriteText = '不是今天的词'; }
      /* ⚠️ 2026-12-02：模拟「照片糊」引发的连锁问题 ——
       *   糊 → 看不清手写 + 读不到秤 + 照片不清晰，
       *   一次命中 3 条，用来验证「只给用户看最该先改的那一条」。 */
      if (aiMode === 'blur_all') {
        base.scaleReadable = false;
        base.scaleReading = null;
        base.handwritePresent = true;
        base.handwriteLegible = false;
        base.handwriteText = '';
        base.photoClear = false;
      }
      return base;
    },
    /* ⚠️ flagService 会读 AI_ERROR_KIND 来区分
     *   「超时（可两次后放行）」和「服务不可用（永不通过）」。
     *   mock 必须把它也导出，否则 flagService 读到 undefined 会直接报错。 */
    AI_ERROR_KIND: {
      TIMEOUT: 'timeout',
      AUTH: 'auth',
      SERVER: 'server',
      NETWORK: 'network',
    },
    PROMPT_VERSION: 'v2',
  };
  require.cache[aiPath] = {
    id: aiPath,
    filename: aiPath,
    loaded: true,
    exports: aiMock,
  };

  const flagService = require('../src/services/flagService');

  /* 2026-12-07：同一个人同一时间只能有一个「挡着新局」的局（createFlag 已加校验）。
   * 这份回归测试要给同一个用户连建好几个局，所以建之前先把他名下的局暂时标成已结束，
   * 建完再还原 —— 只为绕开「一个人一个局」这条限制，不影响被测的打卡 / 断卡逻辑。
   * （这条限制本身在 tests/flag-phase.test.js 里测。） */
  async function createAnother(p) {
    const prev = await memDb.query('SELECT id, status FROM flag WHERE user_id = ?', [p.userId]);
    await memDb.execute("UPDATE flag SET status = 'success' WHERE user_id = ?", [p.userId]);
    try {
      return await flagService.createFlag(p);
    } finally {
      for (const r of prev) {
        await memDb.execute('UPDATE flag SET status = ? WHERE id = ?', [r.status, r.id]);
      }
    }
  }

  await memDb.execute(
    `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ['usr_reg', 'ox_reg', '回归用户', '', 60, 0]
  );
  await memDb.execute('INSERT INTO user_stat (user_id) VALUES (?)', ['usr_reg']);

  /* ---- flags_created 自增 ---- */
  await test('创建 Flag 后 flags_created 自增（新人保护只生效一次）', async () => {
    await createAnother({
      userId: 'usr_reg', title: '回归：第一个 Flag',
      startWeight: 70, targetWeight: 68, periodDays: 7, depositAmount: 100,
    });
    const u = await memDb.queryOne('SELECT * FROM user WHERE id = ?', ['usr_reg']);
    assert.strictEqual(Number(u.flags_created), 1, 'flags_created 应为 1');
  });

  await test('第二个 Flag 不再免押金（新人保护已失效）', async () => {
    const f = await createAnother({
      userId: 'usr_reg', title: '回归：第二个 Flag',
      startWeight: 70, targetWeight: 68, periodDays: 7, depositAmount: 100,
    });
    assert.strictEqual(Number(f.deposit), 100, '第二个 Flag 应收 100 元押金');
  });

  /* ---- checked_days / streak 更新 ---- */
  let flagId = null;

  /**
   * 把 Flag 的时间轴挪到「今天是第 dayNow 天」
   * ---------------------------------------------------------------------------
   * 【为什么需要】
   *   后端用 dayNow = dayIndexOf(period_days, start_date) 判断「今天是第几天」，
   *   并且拒绝提前打卡（day > dayNow 直接拒绝）。
   *   测试要打第 4、5、6、7 天，就得把 start_date 相应前移，
   *   否则会先被「不能提前打卡」拦下，测不到真正想测的逻辑。
   */
  async function setTodayIsDay(dayNow) {
    await memDb.execute(
      'UPDATE flag SET start_date = ?, end_date = ? WHERE id = ?',
      [
        new Date(Date.now() - (dayNow - 1) * 86400000).toISOString().slice(0, 10),
        new Date(Date.now() + (14 - dayNow) * 86400000).toISOString().slice(0, 10),
        flagId,
      ]
    );
  }

  await test('AI 判定通过后 checked_days 与 streak 递增', async () => {
    const f = await createAnother({
      userId: 'usr_reg', title: '回归：打卡统计',
      startWeight: 70, targetWeight: 68, periodDays: 14, depositAmount: 200,
    });
    flagId = f.id;
    /* 跳过筹备期。
     * ⚠️ prep_end_at / start_date / end_date 必须一起改 ——
     *    生产环境里生效日是由筹备期结束日算出来的，三者永远同步。
     *    只改状态不改 start_date 会让 dayNow=0，打卡全被「不能提前打卡」拦下。 */
    await memDb.execute(
      'UPDATE flag SET prep_end_at = ?, start_date = ?, end_date = ?, status = ? WHERE id = ?',
      [
        new Date(Date.now() - 1000).toISOString(),
        new Date(Date.now() - 86400000).toISOString().slice(0, 10),
        new Date(Date.now() + 12 * 86400000).toISOString().slice(0, 10),
        'running',
        flagId,
      ]
    );

    /* 补齐第 2 天的打卡记录（第 1 天由 createFlag 生成） */
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg2', flagId, 'usr_reg', 2, '2026-11-29', 69.5, '加油', 0]
    );

    /* 第 1 天打卡 → 触发 AI 判定 */
    await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 1,
      weight: 69.8, handwrite: '坚持', photoUrl: 'https://x/1.jpg',
    });
    /* 等异步判定完成 */
    await new Promise((r) => setTimeout(r, 50));

    assert.ok(aiCalls > 0, 'AI 判定服务应该被调用（之前完全没接线）');

    let flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 1, 'checked_days 应为 1');
    assert.strictEqual(Number(flag.streak), 1, 'streak 应为 1');
  });

  await test('连续打卡 streak 递增到 2', async () => {
    await setTodayIsDay(2);
    await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 2,
      weight: 69.5, handwrite: '加油', photoUrl: 'https://x/2.jpg',
    });
    await new Promise((r) => setTimeout(r, 50));

    const flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 2, 'checked_days 应为 2');
    assert.strictEqual(Number(flag.streak), 2, 'streak 应为 2（连续第 2 天）');
  });

  await test('断卡后 streak 归 1 而不是继续累加', async () => {
    /* 第 3 天跳过，第 4 天打卡 → 连续中断 */
    await setTodayIsDay(4);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg4', flagId, 'usr_reg', 4, '2026-12-01', 69.0, '继续', 0]
    );
    await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 4,
      weight: 69.0, handwrite: '继续', photoUrl: 'https://x/4.jpg',
    });
    await new Promise((r) => setTimeout(r, 50));

    const flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 3, 'checked_days 应为 3');
    assert.strictEqual(Number(flag.streak), 1, '断卡后 streak 应归 1');
  });

  await test('照片不合格（读不到秤面读数）时【什么都不落库】，用户可以重拍重提', async () => {
    aiMode = 'no_scale';
    await setTodayIsDay(5);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg5', flagId, 'usr_reg', 5, '2026-12-02', 68.8, 'x', 0]
    );
    const r = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 5,
      weight: 68.8, handwrite: 'x', photoUrl: 'https://x/5.jpg',
    });

    /* ① 返回 ok=false + 问题清单 */
    assert.strictEqual(r.ok, false, '照片不合格应该返回 ok=false');
    assert.ok(r.issues && r.issues.length > 0, '应该返回问题清单');
    const codes = r.issues.map(function (x) { return x.code; });
    assert.ok(codes.indexOf('NO_SCALE') >= 0, '应该命中 NO_SCALE，实际：' + codes.join(','));
    /* 文案是我们写死的，不能是 AI 生成的 */
    assert.ok(r.issues[0].text && r.issues[0].text.length > 0, '问题应该带文案');
    assert.ok(r.issues[0].title.indexOf('秤') >= 0, '标题应该说明是秤的问题');

    /* ② 数据库里什么都没变 */
    const ck = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 5]
    );
    assert.strictEqual(ck.status, 'pending', '失败时 status 应保持 pending（跟没打卡一样）');
    assert.ok(!ck.photo_url, '失败时不应该写 photo_url，实际：' + ck.photo_url);
    assert.strictEqual(Number(ck.weight), 68.8, '失败时不应该改体重');

    /* ③ 不计入打卡天数 */
    const flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 3, '失败不计入打卡天数');

    /* ④ 可以重拍重提（不撞「已经打过卡」那道闸）*/
    aiMode = 'pass';
    const r2 = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 5,
      weight: 68.8, handwrite: 'x', photoUrl: 'https://x/5b.jpg',
    });
    assert.strictEqual(r2.ok, true, '重拍之后应该能打卡成功');
    const flag2 = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag2.checkedDays), 4, '重拍成功后计入打卡天数');
  });
  await test('照片里没有手写打卡词时，提示语里带上今天的词', async () => {
    aiMode = 'no_word';
    await setTodayIsDay(6);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg6', flagId, 'usr_reg', 6, '2026-12-03', 68.5, 'x', 0]
    );
    const r = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 6,
      weight: 68.5, handwrite: 'x', photoUrl: 'https://x/6.jpg',
    });
    aiMode = 'pass';
    assert.strictEqual(r.ok, false, '没有手写词应该失败');
    const codes = r.issues.map(function (x) { return x.code; });
    assert.ok(codes.indexOf('NO_HANDWRITE') >= 0, '应该命中 NO_HANDWRITE，实际：' + codes.join(','));

    /* 文案里必须出现今天真正的打卡词 —— 用户才知道要写什么 */
    const ck = await memDb.queryOne(
      'SELECT random_word FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 6]
    );
    const issue = r.issues.filter(function (x) { return x.code === 'NO_HANDWRITE'; })[0];
    assert.ok(issue.text.indexOf(ck.random_word) >= 0,
      '文案里应该出现今天的词「' + ck.random_word + '」，实际：' + issue.text);
    aiMode = 'pass';
  });

  await test('手写词写错了时，文案里同时出现「写的是什么」和「该写什么」', async () => {
    aiMode = 'wrong_word';
    await setTodayIsDay(7);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg7', flagId, 'usr_reg', 7, '2026-12-04', 65.0, 'x', 0]
    );
    const r = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 7,
      weight: 65.0, handwrite: 'x', photoUrl: 'https://x/7.jpg',
    });
    aiMode = 'pass';
    assert.strictEqual(r.ok, false, '写错词应该失败');
    const issue = r.issues.filter(function (x) { return x.code === 'WRONG_HANDWRITE'; })[0];
    assert.ok(issue, '应该命中 WRONG_HANDWRITE，实际：' +
      r.issues.map(function (x) { return x.code; }).join(','));
    assert.ok(issue.text.indexOf('不是今天的词') >= 0, '文案里应该出现「写的是什么」');
    const ck = await memDb.queryOne(
      'SELECT random_word FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 7]
    );
    assert.ok(issue.text.indexOf(ck.random_word) >= 0, '文案里应该出现「该写什么」');
    aiMode = 'pass';
  });

  /* ---- 2026-12-02：多个问题同时命中时，只给用户看【最该先改的那一条】 ----
   * ⚠️ 这个测试守护的是「一次只让用户改一件事」这个口径：
   *   照片一糊，往往会连带命中 BLUR + HANDWRITE_UNREADABLE + NO_SCALE 三条。
   *   全倒给用户 → 一屏放不下、不知道先改哪个、改了还是失败。 */
  await test('同时命中多个问题时，只挑最该先改的那一条给用户', async () => {
    /* 糊 + 没读到秤 + 没看清手写 —— 根因是「糊」 */
    aiMode = 'blur_all';

    /* ⚠️ 单独建一个局来测 ——
     *   主线那个局只有 14 天，第 15 天会被「打卡天数不合法」拦下，
     *   测不到真正想测的逻辑。 */
    const f3 = await createAnother({
      userId: 'usr_reg', title: '回归：多问题只挑一条',
      startWeight: 70, targetWeight: 68, periodDays: 14, depositAmount: 200,
    });
    const id3 = f3.id;
    await memDb.execute(
      'UPDATE flag SET prep_end_at = ?, start_date = ?, end_date = ?, status = ? WHERE id = ?',
      [
        new Date(Date.now() - 1000).toISOString(),
        new Date(Date.now() - 86400000).toISOString().slice(0, 10),
        new Date(Date.now() + 12 * 86400000).toISOString().slice(0, 10),
        'running',
        id3,
      ]
    );

    const r = await flagService.submitCheckin({
      userId: 'usr_reg', flagId: id3, dayIndex: 2,
      weight: 68.0, handwrite: 'x', photoUrl: 'https://x/multi.jpg',
    });
    aiMode = 'pass';

    assert.strictEqual(r.ok, false, '照片不合格应该失败');
    assert.strictEqual(r.issues.length, 1,
      '给用户的 issues 应该【只有一条】，实际：'
      + r.issues.map(function (x) { return x.code; }).join(','));

    /* 根因是「糊」→ 应该先说 BLUR */
    assert.strictEqual(r.issues[0].code, 'BLUR',
      '应该先说「照片不够清晰」（它是根因，先修它其它问题大概率自动消失），实际：'
      + r.issues.map(function (x) { return x.code; }).join(','));

    /* ⚠️ 完整清单还在（给日志/面板排查用）*/
    assert.ok(Array.isArray(r.allIssues), '应该带上完整问题清单');
    assert.ok(r.allIssues.length >= 3,
      '完整清单应该包含全部命中项，实际：' + (r.allIssues || []).join(','));

    /* 不落库 */
    const ck = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [id3, 2]
    );
    assert.strictEqual(ck.status, 'pending', '失败时 status 应保持 pending');
  });

  await test('AI 第 1 次超时 → 提示重试；第 2 次仍超时 → 降级放行（不放行就永远打不了卡）', async () => {
    aiMode = 'timeout';
    await setTodayIsDay(9);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg9', flagId, 'usr_reg', 9, '2026-12-05', 68.0, 'x', 0]
    );

    /* ---- 第 1 次：提示用户再提交一次，什么都不写 ---- */
    const r1 = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 9,
      weight: 68.0, handwrite: 'x', photoUrl: 'https://x/9.jpg',
    });
    assert.strictEqual(r1.ok, false, '第 1 次超时应该返回 ok=false');
    assert.strictEqual(r1.code, 'AI_TIMEOUT', '应该带 AI_TIMEOUT 标记让前端提示重试');
    assert.ok(r1.message && r1.message.length > 0, '应该带一句给用户看的话');

    const ck1 = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 9]
    );
    assert.strictEqual(ck1.status, 'pending', '第 1 次超时时不应该改状态');
    assert.ok(!ck1.photo_url, '第 1 次超时时不应该写 photo_url');

    /* ---- 第 2 次：降级放行（AI 故障不能一直拦着用户）---- */
    const r2 = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 9,
      weight: 68.0, handwrite: 'x', photoUrl: 'https://x/9b.jpg',
    });
    /* ⚠️ 先把 mock 恢复正常 —— 下面的断言如果失败抛异常，
     *   aiMode 会一直停在 'timeout'，把后面几个测试全带偏。 */
    aiMode = 'pass';

    assert.strictEqual(r2.ok, true, '第 2 次超时应该降级放行');

    const ck2 = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 9]
    );
    assert.strictEqual(ck2.status, 'ok', '降级放行后 status 应为 ok');
    assert.ok(ck2.photo_url, '降级放行后照片应该写进库里');

    /* 降级放行也要计入打卡天数
     * ⚠️ 这里的期望值是 5：
     *   day1=1、day2=2、day4=3、day5（先失败后重拍成功）=4、
     *   day6（没手写词，失败）不计入、day7（写错词，失败）不计入、
     *   day9（降级放行）=5 */
    const flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 5, '降级放行也要计入打卡天数');
  });

  /* ---- 2026-12-02：AI 服务不可用（401）永不通过 ----
   * ⚠️ 这个测试守护的是本次修复的核心：
   *   之前 401 也被写进 verdict='error'，countAiFailures 把它算进去，
   *   第 2 次提交就【自动放行】—— 等于 AI 从头到尾没工作过，
   *   用户拍张风景照也能打卡成功。
   *   现在 401 → verdict='error_service' → 不计数 → 永远不通过。 */
  await test('AI 服务不可用（401）→ 提示晚点再试，【重试多少次都不放行】', async () => {
    aiMode = 'auth';
    await setTodayIsDay(13);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg13', flagId, 'usr_reg', 13, '2026-12-09', 68.0, 'x', 0]
    );

    /* ---- 第 1 次 ---- */
    const r1 = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 13,
      weight: 68.0, handwrite: 'x', photoUrl: 'https://x/13.jpg',
    });
    assert.strictEqual(r1.ok, false, '服务不可用时应该返回 ok=false');
    assert.strictEqual(r1.code, 'AI_UNAVAILABLE',
      '应该带 AI_UNAVAILABLE 标记（前端据此保留照片 + 提示晚点再试），实际：' + r1.code);
    assert.ok(r1.message && r1.message.length > 0, '应该带一句给用户看的话');

    const ck1 = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 13]
    );
    assert.strictEqual(ck1.status, 'pending', '服务不可用时不应该改状态');
    assert.ok(!ck1.photo_url, '服务不可用时不应该写 photo_url');

    /* ---- 第 2 次：⚠️【绝不能放行】---- */
    const r2 = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 13,
      weight: 68.0, handwrite: 'x', photoUrl: 'https://x/13b.jpg',
    });
    assert.strictEqual(r2.ok, false, '第 2 次也不能放行（401 不是超时）');
    assert.strictEqual(r2.code, 'AI_UNAVAILABLE', '第 2 次还是 AI_UNAVAILABLE');

    /* ---- 第 3 次：还是不放行 ---- */
    const r3 = await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 13,
      weight: 68.0, handwrite: 'x', photoUrl: 'https://x/13c.jpg',
    });
    assert.strictEqual(r3.ok, false, '第 3 次也不能放行');
    assert.strictEqual(r3.code, 'AI_UNAVAILABLE', '第 3 次还是 AI_UNAVAILABLE');

    const ck3 = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 13]
    );
    assert.strictEqual(ck3.status, 'pending', '重试多次后 status 仍然是 pending');
    assert.ok(!ck3.photo_url, '重试多次后 photo_url 仍然是空');

    /* 不计入打卡天数 */
    const flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 5, '服务不可用不计入打卡天数');

    aiMode = 'pass';
  });

  /* ---- applyVerdict 幂等：并发提交不能把打卡天数 +2 ---- */
  await test('同一天并发提交两次 → 打卡天数只 +1（不能 +2）', async () => {
    aiMode = 'pass';
    /* ⚠️ 用第 3 天而不是第 14 天：第 14 天是末日，
     *   2026-12-08 起末日打卡通过会立刻结算（0 见证席当场结），
     *   这局一结算，后面「按需补生成」那几条就全打在已结束的局上了。 */
    await setTodayIsDay(3);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
      ['cki_reg3', flagId, 'usr_reg', 3, '2026-11-30', 68.0, 'x', 0]
    );

    /* ⚠️ 两个请求【同时】打（同一天）——
     *   模拟用户开了两个小程序 / 慢网时狂点提交。
     *   如果 applyVerdict 没有幂等保护，checked_days 会变成 +2。 */
    await Promise.all([
      flagService.submitCheckin({
        userId: 'usr_reg', flagId, dayIndex: 3,
        weight: 68.0, handwrite: 'x', photoUrl: 'https://x/3a.jpg',
      }),
      flagService.submitCheckin({
        userId: 'usr_reg', flagId, dayIndex: 3,
        weight: 68.0, handwrite: 'x', photoUrl: 'https://x/3b.jpg',
      }),
    ]);
    await new Promise((r) => setTimeout(r, 50));

    const flag = await flagService.getFlag(flagId, 'usr_reg');
    assert.strictEqual(Number(flag.checkedDays), 6,
      '并发提交只应该 +1（原来会 +2，导致进度条超过实际天数）');
  });

  /* ---- ensureCheckin：按需补生成打卡记录 ---- */
  console.log('\n【按需补生成打卡记录】');

  await test('第 8 天打卡时记录不存在也能自动补出来（不再报「这一天不存在」）', async () => {
    await setTodayIsDay(8);
    /* 故意不预置第 8 天的记录 */
    const before = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 8]
    );
    assert.ok(!before, '前置条件：第 8 天此时不该有记录');

    await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 8,
      weight: 68.0, handwrite: '新的一天', photoUrl: 'https://x/8.jpg',
    });
    await new Promise((r) => setTimeout(r, 50));

    const after = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 8]
    );
    assert.ok(after, '第 8 天的记录应该被自动补出来');
    assert.strictEqual(after.status, 'ok', '补出来的记录应走完判定变成 ok');
  });

  await test('补生成的记录日期 = 生效日 + (第几天 - 1)', async () => {
    const f = await memDb.queryOne('SELECT start_date FROM flag WHERE id = ?', [flagId]);
    const ck = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 8]
    );
    const expected = new Date(f.start_date + 'T00:00:00Z');
    expected.setUTCDate(expected.getUTCDate() + 7);
    assert.strictEqual(
      ck.check_date,
      expected.toISOString().slice(0, 10),
      '补生成的 check_date 应等于 生效日 + 7 天'
    );
  });

  await test('补生成的「过去的日子」标记 is_makeup（补卡）', async () => {
    /* 把今天模拟成第 12 天，此时第 11 天已经过去了 → 应该标记为补卡。
     * ⚠️ 故意不预置第 11 天的记录 —— 必须走 ensureCheckin 真正的懒生成路径，
     *    is_makeup 是它生成时才打上的。
     * ⚠️ 用第 11 天而不是第 9 天：第 9 天已经被上面的
     *    「AI 超时降级放行」那条测试打卡过了（status='ok'），
     *    再打第 9 天会被「这天已经打过卡了」拦下。 */
    await setTodayIsDay(12);
    await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 11,
      weight: 67.8, handwrite: '补卡', photoUrl: 'https://x/11.jpg',
    });

    const ck = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [flagId, 11]
    );
    assert.ok(ck, '第 11 天的记录应该被补出来');
    assert.strictEqual(Number(ck.is_makeup), 1, '已经过去的日子应标记为补卡');
  });

  await test('补生成的「今天」不标记 is_makeup（正常打卡）', async () => {
    await setTodayIsDay(10);
    await memDb.execute(
      `INSERT INTO checkin (id, flag_id, user_id, day_index, check_date, weight, handwrite, status, is_makeup, is_node_day)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0)`,
      ['cki_reg10', flagId, 'usr_reg', 10, '2026-12-07', 0, '', 0]
    );
    await flagService.submitCheckin({
      userId: 'usr_reg', flagId, dayIndex: 10,
      weight: 67.5, handwrite: '今天', photoUrl: 'https://x/10.jpg',
    });
    await new Promise((r) => setTimeout(r, 50));

    const ck = await memDb.queryOne(
      'SELECT * FROM checkin WHERE id = ?', ['cki_reg10']
    );
    assert.strictEqual(Number(ck.is_makeup), 0, '今天打卡不算补卡');
  });

  await test('不允许提前打卡未来的日子', async () => {
    await setTodayIsDay(8);
    await assert.rejects(
      () => flagService.submitCheckin({
        userId: 'usr_reg', flagId, dayIndex: 10,
        weight: 67.0, handwrite: 'x', photoUrl: 'https://x/10.jpg',
      }),
      /不能提前打卡/
    );
  });

  await test('断卡判定能查出「没打卡的那些天」（懒生成后不再漏判）', async () => {
    /* 新建一个局：今天已是第 4 天，但只有第 1 天打卡了
     * ⚠️ 已过去且没打卡的是第 2、3 天 → 应该累计 2 次断卡。
     *    第 4 天是「今天」，还没到判负时刻，不算断卡。 */
    const f2 = await createAnother({
      userId: 'usr_reg', title: '回归：断卡漏判',
      startWeight: 70, targetWeight: 68, periodDays: 14, depositAmount: 200,
    });
    const id2 = f2.id;
    await memDb.execute(
      'UPDATE flag SET prep_end_at = ?, start_date = ?, end_date = ?, status = ? WHERE id = ?',
      [
        new Date(Date.now() - 1000).toISOString(),
        new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10),
        new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10),
        'running',
        id2,
      ]
    );
    /* 只打第 1 天 */
    await flagService.submitCheckin({
      userId: 'usr_reg', flagId: id2, dayIndex: 1,
      weight: 69.8, handwrite: '坚持', photoUrl: 'https://x/d1.jpg',
    });
    await new Promise((r) => setTimeout(r, 50));

    /* 跑生命周期同步 → 第 2、3 天应该被判为断卡 */
    await flagService.syncLifecycles();

    const after = await flagService.getFlag(id2, 'usr_reg');
    assert.strictEqual(Number(after.breaks), 2,
      '第 2、3 天没打卡，应该累计 2 次断卡（懒生成后不能漏判）');

    /* 而且那两天的记录应该已经被标成 rejected */
    const ck2 = await memDb.queryOne(
      'SELECT * FROM checkin WHERE flag_id = ? AND day_index = ?', [id2, 2]
    );
    assert.ok(ck2, '第 2 天的记录应该被补出来');
    assert.strictEqual(ck2.status, 'rejected', '断卡的那天状态应为 rejected');
  });

  /* ---- 汇总 ---- */
  console.log('\n════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed) {
    console.log('\n失败明细：');
    failures.forEach((f) => console.log(`  · ${f.name}\n      ${f.message}`));
    process.exit(1);
  }
  console.log('✅ 回归测试全部通过');
}

main().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
