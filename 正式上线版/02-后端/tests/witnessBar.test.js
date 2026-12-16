/**
 * 亏了 · 正式上线版 · 见证条 + 判定窗口专项测试
 * ===========================================================================
 * 【这个测试是为了防住 2026-12-03 那个 500】
 * ---------------------------------------------------------------------------
 * 【事故回顾】
 *   routes/flags.js 的首页接口里有一行：
 *       deadlineAt: R.judgeDeadlineMs(nodeDate),
 *   而 domain/rules.js 【从来没导出过 judgeDeadlineMs】。
 *   → 只要「今天是节点日」，这行就抛
 *     TypeError: R.judgeDeadlineMs is not a function
 *   → GET /api/flags/my 直接 500
 *   → 首页整个加载不出来（用户看到的是白屏 / 加载失败）
 *
 *   根因：判定窗口「节点日 + 48 小时」这条规则，
 *         在 witness.js 和 flags.js 【各写了一份】，
 *         而 flags.js 那份调用了一个从来没定义过的函数。
 *         —— 同一规则写两遍，迟早出这种错。
 *
 * 【现在】
 *   规则只在 domain/rules.js 一处，witness.js 和 flags.js 都从那儿取。
 *   这个测试就是守住这条线。
 *
 * 【怎么跑】
 *   cd 02-后端
 *   node tests/witnessBar.test.js
 * ===========================================================================
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../src/domain/rules');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, message: e.message });
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

function group(title) {
  console.log(`\n【${title}】`);
}

/* ---------------------------------------------------------------------------
 * 工具
 * ------------------------------------------------------------------------- */

/** 加天数（跟后端 utils.addDays 一样：UTC） */
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/* ===========================================================================
 * 一、rules.js 必须导出这两个函数（防 500 的第一道闸）
 * ======================================================================== */
group('一、rules.js 的导出（防 500 的第一道闸）');

test('R.judgeDeadlineMs 存在（这就是 500 的根因）', function () {
  assert.strictEqual(typeof R.judgeDeadlineMs, 'function',
    'R.judgeDeadlineMs is not a function —— flags.js 会崩');
});

test('R.judgeDeadline 存在（witness.js 用）', function () {
  assert.strictEqual(typeof R.judgeDeadline, 'function');
});

test('R.JUDGE_WINDOW_HOURS = 48', function () {
  assert.strictEqual(R.JUDGE_WINDOW_HOURS, 48);
});

test('R.isJudgeWindowClosed 存在', function () {
  assert.strictEqual(typeof R.isJudgeWindowClosed, 'function');
});

/* ===========================================================================
 * 二、判定窗口的数值口径
 * ======================================================================== */
group('二、判定窗口 = 节点日 + 48 小时');

test('judgeDeadlineMs：节点日当天【北京时间】00:00 起算 48 小时', function () {
  /* 2026-12-16 起按北京时间：12-03 00:00 北京 = 12-02 16:00 UTC */
  assert.strictEqual(
    R.judgeDeadlineMs('2026-12-01'),
    Date.parse('2026-12-03T00:00:00+08:00')
  );
});

test('judgeDeadline（ISO 版）与 judgeDeadlineMs（毫秒版）一致', function () {
  assert.strictEqual(
    Date.parse(R.judgeDeadline('2026-12-01')),
    R.judgeDeadlineMs('2026-12-01')
  );
});

test('窗口未关：节点日当天 → closed = false', function () {
  assert.strictEqual(
    R.isJudgeWindowClosed('2026-12-01', Date.parse('2026-12-01T10:00:00Z')),
    false
  );
});

test('窗口未关：第 2 天中午（还剩不到 24 小时）→ closed = false', function () {
  assert.strictEqual(
    R.isJudgeWindowClosed('2026-12-01', Date.parse('2026-12-02T12:00:00Z')),
    false
  );
});

test('窗口已关：第 3 天 00:00（北京）→ closed = true', function () {
  assert.strictEqual(
    R.isJudgeWindowClosed('2026-12-01', Date.parse('2026-12-03T00:00:00+08:00')),
    true
  );
});

test('窗口未关：第 3 天 00:00（北京）前 1 分钟 → closed = false', function () {
  assert.strictEqual(
    R.isJudgeWindowClosed('2026-12-01', Date.parse('2026-12-02T23:59:00+08:00')),
    false
  );
});

test('窗口已关：第 3 天之后 → closed = true', function () {
  assert.strictEqual(
    R.isJudgeWindowClosed('2026-12-01', Date.parse('2026-12-10T00:00:00Z')),
    true
  );
});

/* ===========================================================================
 * 二之二、判定窗口的【起算点】= 打卡通过的那一刻（2026-12-05 口径变更）
 * ---------------------------------------------------------------------------
 * 【为什么要变】
 *   原来窗口从「节点日 00:00」起算：
 *     · 第 1 天【晚上 23:00】打卡 → 窗口第 3 天 00:00 关 → 只剩 1 小时！
 *     · 第 2 天才【补卡】          → 窗口还是第 3 天 00:00 关 → 只剩 24 小时
 *   对见证席不公平。用户口径 2026-12-05：
 *   「48 小时应该以用户提交打卡成功开始算」。
 *
 * 【新规则】
 *   有打卡通过时间（checkin.passed_at）→ 截止 = 打卡通过时刻 + 48 小时
 *   没有（老数据，passed_at 是 NULL）→ 退回按节点日算（历史显示不变）
 * ========================================================================== */
group('二之二、窗口起算点 = 打卡通过的那一刻');

test('R.judgeDeadlineByCheckin 存在', function () {
  assert.strictEqual(typeof R.judgeDeadlineByCheckin, 'function');
});

test('R.judgeDeadlineMsByCheckin 存在', function () {
  assert.strictEqual(typeof R.judgeDeadlineMsByCheckin, 'function');
});

test('R.isJudgeWindowClosedByCheckin 存在', function () {
  assert.strictEqual(typeof R.isJudgeWindowClosedByCheckin, 'function');
});

test('有打卡通过时间 → 从那一刻起算 48 小时', function () {
  const passed = Date.parse('2026-12-01T23:00:00Z');
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin(passed, '2026-12-01'),
    Date.parse('2026-12-03T23:00:00Z')
  );
});

test('【关键场景】晚上 23:00 打卡 → 窗口满 48 小时，不是只剩 1 小时', function () {
  const nodeDate = '2026-12-01';
  const passed = Date.parse('2026-12-01T23:00:00Z');

  /* 老口径：第 3 天 00:00（北京）就关了 */
  assert.strictEqual(
    R.judgeDeadlineMs(nodeDate),
    Date.parse('2026-12-03T00:00:00+08:00')
  );
  /* 新口径：第 3 天 23:00 才关 */
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin(passed, nodeDate),
    Date.parse('2026-12-03T23:00:00Z')
  );

  /* 在「第 3 天中午」这一刻：老口径已经关了，新口径还开着 */
  const noon = Date.parse('2026-12-03T12:00:00Z');
  assert.strictEqual(R.isJudgeWindowClosed(nodeDate, noon), true,
    '老口径在这个时刻应该已经关了');
  assert.strictEqual(R.isJudgeWindowClosedByCheckin(passed, nodeDate, noon), false,
    '新口径在这个时刻应该还开着 —— 晚上打卡的人必须还有时间判');
});

test('补卡（第 2 天才打卡）→ 窗口也满 48 小时', function () {
  const nodeDate = '2026-12-01';
  const passed = Date.parse('2026-12-02T10:00:00Z');
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin(passed, nodeDate),
    Date.parse('2026-12-04T10:00:00Z')
  );
});

test('老数据（passed_at = NULL）→ 退回按节点日算，跟以前一模一样', function () {
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin(null, '2026-12-01'),
    R.judgeDeadlineMs('2026-12-01')
  );
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin(undefined, '2026-12-01'),
    R.judgeDeadlineMs('2026-12-01')
  );
});

test('老数据：judgeDeadlineByCheckin（ISO 版）也退回节点日', function () {
  assert.strictEqual(
    R.judgeDeadlineByCheckin(null, '2026-12-01'),
    R.judgeDeadline('2026-12-01')
  );
});

test('老数据：isJudgeWindowClosedByCheckin 跟老函数结果一致', function () {
  const t = Date.parse('2026-12-02T12:00:00Z');
  assert.strictEqual(
    R.isJudgeWindowClosedByCheckin(null, '2026-12-01', t),
    R.isJudgeWindowClosed('2026-12-01', t)
  );
});

test('ISO 版与毫秒版结果一致（有打卡通过时间时）', function () {
  const passed = Date.parse('2026-12-01T15:30:00Z');
  assert.strictEqual(
    Date.parse(R.judgeDeadlineByCheckin(passed, '2026-12-01')),
    R.judgeDeadlineMsByCheckin(passed, '2026-12-01')
  );
});

test('时间戳可以是 Date 对象（MySQL 驱动默认返回 Date）', function () {
  const d = new Date('2026-12-01T08:00:00Z');
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin(d, '2026-12-01'),
    Date.parse('2026-12-03T08:00:00Z')
  );
});

test('时间戳可以是字符串（有的驱动返回字符串）', function () {
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin('2026-12-01T08:00:00Z', '2026-12-01'),
    Date.parse('2026-12-03T08:00:00Z')
  );
});

test('非法时间 → 退回按节点日算（不能算成 NaN）', function () {
  assert.strictEqual(
    R.judgeDeadlineMsByCheckin('不是时间', '2026-12-01'),
    R.judgeDeadlineMs('2026-12-01')
  );
});

/* ===========================================================================
 * 三、节点日位置（各周期）
 * ======================================================================== */
group('三、各周期的节点日');

test('7 天周期：节点日 = [1, 7]', function () {
  assert.deepStrictEqual(R.PERIODS[7].nodeDays, [1, 7]);
});

test('14 天周期：节点日 = [1, 7, 14]', function () {
  assert.deepStrictEqual(R.PERIODS[14].nodeDays, [1, 7, 14]);
});

test('节点之间至少隔 1 天（保证同一时刻最多 1 个窗口未关）', function () {
  [7, 14, 30, 90].forEach(function (p) {
    const days = R.PERIODS[p].nodeDays;
    for (let i = 1; i < days.length; i += 1) {
      assert.ok(days[i] - days[i - 1] >= 1,
        `${p} 天周期：第 ${i} 个节点和第 ${i + 1} 个节点间隔 < 1 天`);
    }
  });
});

/* ===========================================================================
 * 四、模拟「活跃节点」的选择逻辑
 * ---------------------------------------------------------------------------
 * ⚠️ 这里复刻的是 flags.js 里那段逻辑。
 *   如果 flags.js 改了而这里没改，这个测试就【测不到真东西】——
 *   所以更稳的做法是把这段逻辑抽成 rules.js 里的一个函数，两边共用。
 *   目前先靠人工同步 + 这个测试兜底。
 * ======================================================================== */
group('四、活跃节点的选择（复刻 flags.js 的逻辑）');

/**
 * 复刻 flags.js 的「找活跃节点」逻辑
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-03 改了两处：
 *   ① 加了【打卡了没有】的前置条件。
 *      节点日 = 第 N 天 00:00，判定窗口也从那儿起算 48 小时，
 *      所以「第 1 天早上还没打卡」时窗口天然开着 ——
 *      不挡一下的话，用户还没打卡就看到「起始称重待见证」。
 *
 *   ② 【只看最近的一个节点，不往回找】。
 *      往回找会出问题：14 天局第 8 天，节点 2（第 7 天）没打卡，
 *      节点 1（第 1 天）打卡了 —— 往回找就会弹出
 *      「起始称重待见证」，但那个节点的窗口 5 天前就关了。
 *
 * @param {Set<number>} checkedDays 这个局哪些天「打卡成立」（ok / pending）
 */
function pickActiveNode(periodDays, startDate, now, verdictsByNodeIndex, checkedDays) {
  const dayNow = R.dayIndexOf(periodDays, startDate, now);
  const period = R.PERIODS[periodDays];
  /* dayNow > 周期天数 = 局已经结束 → 不显示 */
  if (!period || dayNow <= 0 || dayNow > period.totalDays) return null;

  const passedIdx = [];
  period.nodeDays.forEach(function (day, i) {
    if (day <= dayNow) passedIdx.push(i);
  });

  let pickedIdx = -1;
  if (passedIdx.length > 0) {
    const idx = passedIdx[passedIdx.length - 1];
    const nodeDay = period.nodeDays[idx];
    const nodeDate = addDays(startDate, nodeDay - 1);
    const nv = (verdictsByNodeIndex && verdictsByNodeIndex[idx + 1]) || [];
    const agg = R.aggregateVerdict(nv);
    const windowOpen = !R.isJudgeWindowClosed(nodeDate, now.getTime());
    const nodeChecked = !checkedDays || checkedDays.has(nodeDay);

    if (nodeChecked) {
      if (windowOpen) pickedIdx = idx;
      else if (agg.outcome === 'cheat' || agg.outcome === 'doubt') pickedIdx = idx;
    }
  }

  if (pickedIdx < 0) return null;

  const nodeIndex = pickedIdx + 1;
  const nv = (verdictsByNodeIndex && verdictsByNodeIndex[nodeIndex]) || [];
  const agg = R.aggregateVerdict(nv);
  const nodeDate = addDays(startDate, period.nodeDays[pickedIdx] - 1);

  return {
    nodeIndex,
    nodeDate,
    outcome: agg.outcome,
    closed: R.isJudgeWindowClosed(nodeDate, now.getTime()),
  };
}

/** 快捷方式：造一个「打卡了的天」集合 */
function checked(days) {
  return new Set(days);
}

test('第 1 天（节点日，已打卡）→ 选出节点 1，窗口未关', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-01T15:00:00Z'), {}, checked([1]));
  assert.ok(r, '应该选出节点');
  assert.strictEqual(r.nodeIndex, 1);
  assert.strictEqual(r.closed, false);
});

test('第 1 天（节点日，但【还没打卡】）→ 不显示', function () {
  /* ⚠️ 这是 2026-12-03 用户反馈的第二个问题：
   *   「第一天还没打卡，见证条就弹出来了」
   *   —— 节点日 00:00 窗口就开了，但没打卡就没有物证，
   *      见证席无凭可判，用户也会困惑。 */
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-01T08:00:00Z'), {}, checked([]));
  assert.strictEqual(r, null, '还没打卡不该显示见证条');
});

test('第 2 天（用户反馈的场景，已打卡）→ 仍然选出节点 1，窗口未关', function () {
  /* ⚠️ 这就是 2026-12-03 用户反馈的那一幕：
   *   昨天第 1 天打卡，2 位见证席还没判，今天主页上见证条没了。
   *   期望：见证条【应该还在】，因为 48 小时窗口没关。 */
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-02T12:00:00Z'), {}, checked([1]));
  assert.ok(r, '第 2 天见证条不该消失');
  assert.strictEqual(r.nodeIndex, 1);
  assert.strictEqual(r.closed, false);
  assert.strictEqual(r.outcome, 'none');
});

test('第 3 天（窗口刚关，一票没有）→ 不显示（没有坏消息）', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-03T01:00:00Z'), {}, checked([1]));
  assert.strictEqual(r, null, '窗口关了 + 没坏结果 → 收起');
});

test('第 3 天（窗口刚关，判了作弊）→ 保留显示', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-03T01:00:00Z'),
    { 1: [{ decision: 'cheat' }] }, checked([1]));
  assert.ok(r, '坏结果必须让用户看见');
  assert.strictEqual(r.nodeIndex, 1);
  assert.strictEqual(r.outcome, 'cheat');
  assert.strictEqual(r.closed, true);
});

test('第 3 天（窗口刚关，判了存疑）→ 保留显示', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-03T01:00:00Z'),
    { 1: [{ decision: 'doubt' }] }, checked([1]));
  assert.ok(r);
  assert.strictEqual(r.outcome, 'doubt');
});

test('第 3 天（窗口刚关，判了通过）→ 收起（好结果不用挂）', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-03T01:00:00Z'),
    { 1: [{ decision: 'pass' }] }, checked([1]));
  assert.strictEqual(r, null);
});

test('第 3 天（窗口刚关，判了作弊，但【没打卡】）→ 不显示', function () {
  /* ⚠️ 没打卡就没有物证，见证席判了也白判 —— 不显示 */
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-03T01:00:00Z'),
    { 1: [{ decision: 'cheat' }] }, checked([]));
  assert.strictEqual(r, null);
});

test('14 天周期：第 8 天（节点 2 的窗口未关）→ 选出节点 2', function () {
  const r = pickActiveNode(14, '2026-12-01', new Date('2026-12-08T10:00:00Z'), {}, checked([1, 7]));
  assert.ok(r);
  assert.strictEqual(r.nodeIndex, 2);
  assert.strictEqual(r.closed, false);
});

test('14 天周期：第 8 天（节点 2 【没打卡】，节点 1 打卡了）→ 不显示', function () {
  /* ⚠️ 边界：不能往回找更早的节点！
   *   节点 1（第 1 天）确实打卡了，但它的窗口 5 天前就关了 ——
   *   弹「起始称重待见证」是荒谬的（那消息早就该有结论了）。
   *   所以只看【最近一个节点】：节点 2 没打卡 → 不显示。 */
  const r = pickActiveNode(14, '2026-12-01', new Date('2026-12-08T10:00:00Z'), {}, checked([1]));
  assert.strictEqual(r, null, '不该往回找更早的节点');
});

test('30 天周期：第 11 天（节点 2 的窗口未关）→ 选出节点 2', function () {
  const r = pickActiveNode(30, '2026-12-01', new Date('2026-12-11T10:00:00Z'), {}, checked([1, 10]));
  assert.ok(r);
  assert.strictEqual(r.nodeIndex, 2);
});

test('还没开始（第 0 天）→ 不显示', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-11-25T10:00:00Z'), {}, checked([1]));
  assert.strictEqual(r, null);
});

test('已结束（第 8 天，7 天局）→ 不显示', function () {
  /* ⚠️ 边界：7 天局第 7 天是最后一个节点日，
   *   但它的判定窗口要到第 9 天才关 —— 跨过了局的结束时间。
   *   第 8 天局已结算，这时候还显示「待见证」是错的。 */
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-08T10:00:00Z'), {}, checked([1, 7]));
  assert.strictEqual(r, null);
});

test('第 7 天（7 天局的最后一个节点日，已打卡）→ 选出节点 2，窗口未关', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-07T15:00:00Z'), {}, checked([1, 7]));
  assert.ok(r, '最后一个节点日也要显示');
  assert.strictEqual(r.nodeIndex, 2);
  assert.strictEqual(r.closed, false);
});

test('第 7 天判了作弊 → 窗口没关也照样显示', function () {
  const r = pickActiveNode(7, '2026-12-01', new Date('2026-12-07T15:00:00Z'),
    { 2: [{ decision: 'cheat' }] }, checked([1, 7]));
  assert.ok(r);
  assert.strictEqual(r.nodeIndex, 2);
  assert.strictEqual(r.outcome, 'cheat');
});

/* ===========================================================================
 * 五、flags.js 里调用的 R.xxx 都存在（扫源码）
 * ---------------------------------------------------------------------------
 * ⚠️ 这是【最关键】的一道闸——
 *   光测 rules.js 有没有导出还不够，
 *   还得测「flags.js 实际调用的时候不会炸」。
 * ======================================================================== */
group('五、flags.js 调用的 R.xxx 都存在（扫源码）');

/** 扫一个目录里所有 R.xxx 的调用，返回缺失的清单 */
function scanMissingR(dir, label) {
  const missing = [];

  function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return walk(p);
      if (!e.isFile() || !e.name.endsWith('.js')) return;

      const content = fs.readFileSync(p, 'utf8');
      const re = /\bR\.([A-Za-z_$][\w$]*)\s*\(/g;
      let mm;
      while ((mm = re.exec(content)) !== null) {
        if (R[mm[1]] === undefined) {
          missing.push(path.relative(dir, p) + ' → R.' + mm[1]);
        }
      }
    });
  }
  walk(dir);

  assert.strictEqual(missing.length, 0,
    label + ' 里调用了 rules.js 没导出的函数（会 500）：\n      ' + missing.join('\n      '));
  return missing;
}

test('flags.js 里所有 R.xxx 调用都在 rules.js 的 exports 里', function () {
  const dir = path.join(__dirname, '..', 'src', 'routes');
  scanMissingR(dir, 'routes/');
});

test('全后端 src/ 里所有 R.xxx 调用都存在（防止同类问题再犯）', function () {
  const dir = path.join(__dirname, '..', 'src');
  scanMissingR(dir, 'src/');
});

test('「48 小时」这条规则只写在一处（不重复定义）', function () {
  const srcDir = path.join(__dirname, '..', 'src');
  const hits = [];

  function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      if (!e.isFile() || !e.name.endsWith('.js')) return;

      const content = fs.readFileSync(p, 'utf8');
      /* 找「把 48 写死成判定窗口」的地方
       * ⚠️ 2026-12-05：补上了 `48 * 3600000` 这个写法 ——
       *   notificationService.js 里原来自己算了一遍
       *   （new Date(nodeDate + 'T00:00:00Z').getTime() + 48 * 3600000），
       *   那是这条规则的【第三份副本】。
       *   起算点改了之后它没跟着改 → 通知页显示的「还剩 X 小时」
       *   跟见证席面板对不上。
       *   —— 宁可多扫几个模式，也不能漏掉这种「手写 48」的副本。 */
      const strip = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      if (/JUDGE_WINDOW_HOURS\s*=\s*48/.test(strip)
        || /setUTCHours\(\s*d\.getUTCHours\(\)\s*\+\s*48/.test(strip)
        || /\+\s*48\s*\*\s*3600000/.test(strip)
        || /\+\s*48\s*\*\s*60\s*\*\s*60\s*\*\s*1000/.test(strip)) {
        hits.push(path.relative(srcDir, p).replace(/\\/g, '/'));
      }
    });
  }
  walk(srcDir);

  assert.deepStrictEqual(hits, ['domain/rules.js'],
    '判定窗口的 48 小时在多处重复定义：' + hits.join(', ') +
    '（一处改了另一处没改，就会出 500 这类错）');
});

/* ---------------------------------------------------------------------------
 * 汇总
 * ------------------------------------------------------------------------- */
console.log('\n' + '═'.repeat(56));
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed > 0) {
  console.log('\n失败明细：');
  failures.forEach(function (f) {
    console.log(`  ✗ ${f.name}`);
    console.log(`    ${f.message}`);
  });
  process.exit(1);
}
console.log('✅ 见证条 + 判定窗口专项测试全部通过');
