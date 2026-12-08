/**
 * 亏了 · 正式上线版 · 通知未读数口径专项测试
 * ===========================================================================
 * 【这个脚本做什么】
 *   验证 tabBar 角标的未读数会【跟着通知状态变】，不会卡在一个死数字上。
 *
 * 【背景：用户报的现象】
 *   「通知 tabBar 上的数字，无论有没有通知，都是 2 条。」
 *
 * 【根因（两个叠加的 bug）】
 *   Bug A（前端）：tabBadge.refresh() 全项目从没被调用过，
 *     本地缓存 notifUnreadCount 永远不更新 → 角标画的是死值。
 *     ✅ 已修：首页 onShow 改调 refresh()，通知页同步 setCount()。
 *
 *   Bug B（后端）：现算类通知（待判定 / 见证邀请）的 unread 是【写死的 true】，
 *     而且【无法被标记已读】——
 *       · 标记已读的接口只 UPDATE notification 表（有 id 的那批）
 *       · 现算的通知 id 是 'vt_xxx' / 'iv_xxx' 这种【虚拟 id】，不在表里
 *     结果：只要用户还有一个待判定节点或一条没回应的邀请，
 *           未读数就【永远】减不下去。
 *     ✅ 已修：现算类通知改用「是否在已读集合里」来判断，
 *              标记已读时把虚拟 id 记进 notification 表的 read_key。
 *
 * 【怎么跑】
 *   node tests/notif-unread.test.js
 * ===========================================================================
 */
const path = require('path');
const { makeMemDb } = require('./_memdb');

/* ---------------------------------------------------------------------------
 * 替换 db 模块
 * ------------------------------------------------------------------------- */
const memDb = makeMemDb();
const dbPath = require.resolve(path.join(__dirname, '..', 'src', 'db.js'));
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true, exports: memDb,
};

const notificationService = require(path.join(__dirname, '..', 'src', 'services', 'notificationService.js'));

let passed = 0;
let failed = 0;
const failures = [];

function assert(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push({ name, detail }); console.log(`  ✗ ${name}  ${detail || ''}`); }
}

/* ---------------------------------------------------------------------------
 * 造数据
 * ---------------------------------------------------------------------------
 *   一个用户 usr_w：
 *     · 我是某个局的见证席（status='accepted'）
 *     · 这个局已打卡通过，到了一个节点（day = 节点日）
 *     · 所以我有一条「待我判定」的现算通知
 * ------------------------------------------------------------------------- */
async function seed() {
  const db = memDb;

  await db.execute(
    `INSERT INTO user (id, openid, nickname, credit_score) VALUES (?, ?, ?, ?)`,
    ['usr_owner', 'o_owner', '发起人', 60]
  );
  await db.execute(
    `INSERT INTO user (id, openid, nickname, credit_score) VALUES (?, ?, ?, ?)`,
    ['usr_w', 'o_w', '见证人', 60]
  );

  /* 局：7 天周期，第 1 天是节点日（7天周期的节点日是 [1,7] 之类，
     这里按 rules 的口径来 —— 具体节点日在测试里读 R.PERIODS） */
  const R = require(path.join(__dirname, '..', 'src', 'domain', 'rules.js'));
  const period = R.PERIODS[7];
  const nodeDay = period.nodeDays[0];

  /* ⚠️ start_date 要用【今天】——
   *   判定窗口是「打卡通过那一刻 + 48 小时」，
   *   如果写死一个过去的日期，窗口早就关了，
   *   那条通知会变成 expired（go=''、不可点），
   *   测不出「可点的通知长什么样」了。
   *   —— 用今天，窗口肯定是开着的。 */
  const today = new Date();
  const y = today.getFullYear();
  const m = String(today.getMonth() + 1).padStart(2, '0');
  const d = String(today.getDate()).padStart(2, '0');
  const startDate = `${y}-${m}-${d}`;
  const endDate = `${y}-${m}-${String(Math.min(today.getDate() + 6, 28)).padStart(2, '0')}`;

  await db.execute(
    `INSERT INTO flag (id, user_id, title, status, period_days, deposit_amount,
                       start_date, end_date, credit_score)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
    ['flg_1', 'usr_owner', '30 天瘦 5 公斤', 7, 100, startDate, endDate, 60]
  );

  /* 我是见证席，已接受 */
  await db.execute(
    `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by) VALUES (?, ?, ?, 'accepted', ?)`,
    ['fw_1', 'flg_1', 'usr_w', 'usr_owner']
  );

  /* 节点日的打卡通过了 */
  await db.execute(
    `INSERT INTO checkin (id, flag_id, user_id, day_index, status) VALUES (?, ?, ?, ?, 'ok')`,
    ['cki_1', 'flg_1', 'usr_owner', nodeDay]
  );

  return { nodeDay };
}

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------- */
(async function main() {
  console.log('\n══════ 亏了 · 通知未读数口径专项测试 ══════\n');

  const { nodeDay } = await seed();
  const USER = 'usr_w';

  console.log(`  （7 天周期的第 1 个节点日 = 第 ${nodeDay} 天）\n`);

  /* ① 一开始：有 1 条待判定 → 在「判定·邀请」，不在「全部」 */
  let d = await notificationService.buildNotifs(USER);
  console.log('  ── ① 刚有节点打卡通过 ──');
  assert('①「全部」里没有待判定（两栏互斥）',
    !d.all.some(n => n.type === 'verdict_todo'),
    '实际全部类型：' + JSON.stringify(d.all.map(n => n.type)));
  assert('①「判定·邀请」里有一条「待我判定」',
    d.action.some(n => n.type === 'verdict_todo'),
    '实际 action 类型：' + JSON.stringify(d.action.map(n => n.type)));
  assert('① 全部栏未读 = 0', d.unreadAll === 0,
    '实际：' + d.unreadAll);
  assert('① 判定·邀请栏未读 = 1', d.unreadAction === 1,
    '实际：' + d.unreadAction);
  assert('① 总未读 = 1（给 tabBar）', d.unreadTotal === 1,
    '实际：' + d.unreadTotal);

  const todoId = d.action.find(n => n.type === 'verdict_todo').id;
  console.log(`     （这条通知的 id = ${todoId}）`);

  /* ② 标记已读 → 未读数必须变成 0 */
  console.log('\n  ── ② 点「全部已读」之后 ──');
  await notificationService.markRead(USER, [todoId]);
  d = await notificationService.buildNotifs(USER);
  assert('② 总未读变成 0', d.unreadTotal === 0,
    '实际：' + d.unreadTotal);
  assert('② 判定·邀请栏也是 0', d.unreadAction === 0,
    '实际：' + d.unreadAction);
  assert('② 通知【还在判定·邀请栏】（只是变灰，不是消失）',
    d.action.some(n => n.type === 'verdict_todo'),
    '实际：' + JSON.stringify(d.action.map(n => n.type)));

  /* ③ 再查一次，状态必须【保持】已读（不能刷新就变回未读） */
  console.log('\n  ── ③ 刷新页面（重新 buildNotifs）──');
  const d2 = await notificationService.buildNotifs(USER);
  assert('③ 刷新后仍然是已读', d2.unreadTotal === 0,
    '实际：' + d2.unreadTotal);

  /* ④ 关键回归：不能出现「同一件事算两遍」 */
  console.log('\n  ── ④ 同一件事不能算两遍 ──');
  const typeCount = {};
  d2.action.forEach(n => { typeCount[n.type] = (typeCount[n.type] || 0) + 1; });
  assert('④ verdict_todo 只出现 1 次',
    (typeCount.verdict_todo || 0) === 1,
    '实际出现次数：' + (typeCount.verdict_todo || 0) + '（列表：' + JSON.stringify(d2.action.map(n => ({ t: n.type, k: n.key }))) + '）');

  /* ⑤ 库里也存了一条同类型的通知时，不能重复算 */
  console.log('\n  ── ⑤ 库里存了同类型通知时 ──');
  await memDb.execute(
    `INSERT INTO notification (id, user_id, type, title, content, flag_id, cat, is_read, dismissed)
     VALUES (?, ?, 'verdict_todo', ?, ?, ?, 'action', 0, 0)`,
    ['ntf_stored', USER, '库里的那条', '内容', 'flg_1']
  );
  const d3 = await notificationService.buildNotifs(USER);
  const vCount = d3.action.filter(n => n.type === 'verdict_todo').length;
  assert('⑤ verdict_todo 仍然只出现 1 次（现算的覆盖库里的）',
    vCount === 1,
    '实际出现次数：' + vCount + '（列表：' + JSON.stringify(d3.action.map(n => ({ t: n.type, k: n.key, id: n.id }))) + '）');
  assert('⑤「全部」里仍没有 verdict_todo',
    !d3.all.some(n => n.type === 'verdict_todo'),
    '实际全部：' + JSON.stringify(d3.all.map(n => n.type)));

  /* ⑥ 用户标记全部已读后，库里的那条也不能再算未读 */
  console.log('\n  ── ⑥ 全部已读后重新统计 ──');
  await notificationService.markRead(USER, []);
  const d4 = await notificationService.buildNotifs(USER);
  assert('⑥ 总未读 = 0', d4.unreadTotal === 0,
    '实际：' + d4.unreadTotal + '（action：' + JSON.stringify(d4.action.map(n => ({ t: n.type, u: n.unread }))) + '）');

  /* ---------------------------------------------------------------------------
   * ⑦ ⚠️ 2026-12-05 用户口径：「通知是提示有判定就行了，
   *   不需要在通知里给一个『去判定』的按钮，这个按钮应该放首页。」
   * ------------------------------------------------------------------------- */
  console.log('\n  ── ⑦ 「待你判定」的通知不再带按钮 ──');
  const d5 = await notificationService.buildNotifs(USER);
  const todo = d5.action.filter(n => n.type === 'verdict_todo')[0];
  assert('⑦「待你判定」的通知 act 是空的（页面上不会渲染按钮）',
    todo && !todo.act,
    '实际 act=' + JSON.stringify(todo && todo.act) + ' actLabel=' + JSON.stringify(todo && todo.actLabel));
  assert('⑦ actLabel 也是空的（否则会渲染出一个空白的灰块）',
    todo && !todo.actLabel,
    '实际 actLabel=' + JSON.stringify(todo && todo.actLabel));
  assert('⑦ 但整条通知还是【可点的】—— 点它照样能进判定页',
    todo && todo.go === 'witness' && !!todo.goId,
    '实际 go=' + JSON.stringify(todo && todo.go) + ' goId=' + JSON.stringify(todo && todo.goId));
  assert('⑦ 它仍然在「判定·邀请」栏里（要我知道这件事）',
    d5.action.some(n => n.type === 'verdict_todo'),
    '实际 action 栏类型：' + JSON.stringify(d5.action.map(n => n.type)));
  assert('⑦ unread 字段仍然存在（还是一条正常的、可标已读的通知）',
    typeof todo.unread === 'boolean',
    '实际 unread=' + JSON.stringify(todo.unread));

  console.log('\n════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed) {
    console.log('\n失败明细：');
    failures.forEach(f => console.log(`  · ${f.name}\n      ${f.detail || ''}`));
    console.log('\n❌ 通知未读数口径验证未通过');
    process.exit(1);
  } else {
    console.log('\n✅ 未读数会跟着通知状态变，不会卡在死数字上');
    process.exit(0);
  }
})().catch(function (e) {
  console.error('\n❌ 验证脚本本身出错：', e);
  process.exit(1);
});
