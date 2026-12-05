/**
 * 亏了 · 正式上线版 · 留言区重排 —— 针对性测试
 * ===========================================================================
 * 【为什么单独写一个脚本】
 *   smoke.js 只测「接口存不存在」，测不到内容。
 *   这次改了留言的数据结构（取消匿名 + 回复人三字段），
 *   光看「接口在」不够 —— 得真的发一条留言、回一条回复，
 *   然后确认返回的 JSON 里字段是对的。
 *
 * 【怎么跑】
 *   node tests/msg-reply.js
 *
 * 【⚠️ 会写数据库】
 *   会在测试库里插一条留言并回一条回复（都是假 flag / 假用户）。
 *   跑完不会自动删 —— 但 id 带 'test' 前缀，肉眼可辨。
 * ===========================================================================
 */
const http = require('http');

const PORT = Number(process.env.MSG_TEST_PORT || 3998);

/* ⚠️ 端口必须【在任何 require 之前】设好 ——
     config.js 在被 require 的那一刻就把 port 读进内存了，
     之后再改 process.env.PORT 已经来不及（config.port 早就定了）。
     而 db.js → config.js 这条链在下面第一行 require 就被拉起来了，
     所以这个赋值必须顶在最前面。 */
process.env.PORT = String(PORT);

const db = require('../src/db');

let passed = 0;
let failed = 0;
const failures = [];

function assert(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  ✅ ' + name);
  } else {
    failed++;
    failures.push(name + (extra ? ' — ' + extra : ''));
    console.log('  ❌ ' + name + (extra ? ' — ' + extra : ''));
  }
}

function call(method, path, { body, token } = {}) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);

    const req = http.request(
      { host: '127.0.0.1', port: PORT, path, method, headers, timeout: 8000 },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (e) { /* 非 JSON 也算失败 */ }
          resolve({ status: res.statusCode, body: parsed, raw });
        });
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: null, raw: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null, raw: 'timeout' }); });
    if (data) req.write(data);
    req.end();
  });
}

function newId(prefix) {
  return 'test_' + prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function main() {
  console.log('\n【1. 准备测试数据】');

  const userId = newId('user');
  const replierId = newId('user');
  const flagId = newId('flag');

  await db.execute(
    `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, created_at, updated_at)
     VALUES (?, ?, ?, '', 60, NOW(), NOW())`,
    [userId, 'openid_msgtest_' + userId.slice(-6), '留言人小测']
  );
  await db.execute(
    `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, created_at, updated_at)
     VALUES (?, ?, ?, '', 60, NOW(), NOW())`,
    [replierId, 'openid_msgtest_' + replierId.slice(-6), '回复人小测']
  );
  await db.execute(
    `INSERT INTO flag (id, user_id, title, reason, period_days, deposit_amount,
                       deposit_paid, deposit_status, tier, status, breaks, break_limit,
                       start_weight, cur_weight, target_weight, tier_history, result,
                       settled_at, prep_end_at,
                       start_date, end_date, created_at, updated_at)
     VALUES (?, ?, '留言区测试局', '测试', 7, 0,
             0, 'none', 'T0', 'running', 0, 4,
             60, 60, 55, '[]', 'success',
             NOW(), NOW(),
             CURDATE(), DATE_ADD(CURDATE(), INTERVAL 7 DAY), NOW(), NOW())`,
    [flagId, userId]
  );
  console.log('  flagId = ' + flagId);

  /* ---- 2. 跑真实接口：发留言 → 回复 ---- */
  console.log('\n【2. 真实 HTTP 接口】');
  /* ⚠️ server.js 自己 listen（端口从 config 读），
   *   所以先设 PORT 环境变量再 require —— 让它起在我要的端口上。
   *   （config.js 读 .env 时不会覆盖已存在的环境变量，所以这样有效。） */
  /* ⚠️ server.js 里 `start()` 只在 require.main === module 时才自动跑，
     *   被 require 进来时要手动调一次。 */
  const server = require('../src/server');
  server.start();
  /* start() 是【异步】的（要 ping 数据库、注册路由）——
     所以这里轮询等它把端口监听起来，而不是死等固定毫秒数。 */
  let up = false;
  for (let i = 0; i < 40; i++) {
    const probe = await call('GET', '/api/health');
    if (probe.status > 0) { up = true; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert('服务起来了（监听 ' + PORT + '）', up);
  if (!up) {
    console.log('\n【汇总】服务没起来，后面没法测');
    process.exit(1);
  }

  /* 签两个真实 token（走的是跟小程序完全一样的登录态） */
  const { issueToken } = require('../src/middleware/auth');
  const tokenUser = (await issueToken(userId)).token;
  const tokenReplier = (await issueToken(replierId)).token;

  /* 2.1 发一条留言（走真实接口，anonymous=false） */
  const post = await call('POST', `/api/social/flags/${flagId}/messages`, {
    body: { content: '这是一条通过接口发的留言', anonymous: false },
    token: tokenUser,
  });
  assert('发留言接口返回 200', post.status === 200, `status=${post.status} raw=${post.raw}`);
  const newMsgId = post.body && post.body.data && post.body.data.id;
  assert('接口返回了留言 id', !!newMsgId, `raw=${post.raw}`);

  /* 2.2 列表接口 —— 昵称头像要公开 */
  const list = await call('GET', `/api/social/flags/${flagId}/messages`, { token: tokenUser });
  assert('留言列表接口返回 200', list.status === 200, `status=${list.status}`);
  const listRows = (list.body && list.body.data && list.body.data.list) || [];
  const newMsg = listRows.find((x) => x.id === newMsgId);
  assert('列表里能查到刚发的留言', !!newMsg);
  assert('列表里昵称是真实的（不再替换成「监督席」）',
    newMsg && newMsg.nickname === '留言人小测', `nickname=${newMsg && newMsg.nickname}`);
  assert('anonymous 字段是 false',
    newMsg && newMsg.anonymous === false, `anonymous=${newMsg && newMsg.anonymous}`);

  /* 2.3 回复 —— 要写入回复人的三字段 */
  const reply = await call('POST', `/api/social/messages/${newMsgId}/reply`, {
    body: { content: '这是一条回复' },
    token: tokenReplier,
  });
  assert('回复接口返回 200', reply.status === 200, `status=${reply.status} raw=${reply.raw}`);

  const list2 = await call('GET', `/api/social/flags/${flagId}/messages`, { token: tokenUser });
  const listRows2 = (list2.body && list2.body.data && list2.body.data.list) || [];
  const repliedMsg = listRows2.find((x) => x.id === newMsgId);
  assert('回复内容能查到', !!(repliedMsg && repliedMsg.reply && repliedMsg.reply.content === '这是一条回复'));
  assert('回复人 ID 写进去了',
    !!(repliedMsg && repliedMsg.reply && repliedMsg.reply.userId === replierId),
    `userId=${repliedMsg && repliedMsg.reply && repliedMsg.reply.userId}`);
  assert('回复人昵称写进去了',
    !!(repliedMsg && repliedMsg.reply && repliedMsg.reply.nickname === '回复人小测'),
    `nickname=${repliedMsg && repliedMsg.reply && repliedMsg.reply.nickname}`);
  assert('isOwner 为 false（回复人不是发起人）',
    !!(repliedMsg && repliedMsg.reply && repliedMsg.reply.isOwner === false));

  /* ---- 3. 发起人回复要标 isOwner ---- */
  console.log('\n【3. 发起人回复】');
  const replyByOwner = await call('POST', `/api/social/messages/${newMsgId}/reply`, {
    body: { content: '我是发起人，我来回复' },
    token: tokenUser,
  });
  assert('发起人回复接口返回 200', replyByOwner.status === 200, `status=${replyByOwner.status}`);
  const list3 = await call('GET', `/api/social/flags/${flagId}/messages`, { token: tokenUser });
  const listRows3 = (list3.body && list3.body.data && list3.body.data.list) || [];
  const ownerMsg = listRows3.find((x) => x.id === newMsgId);
  assert('发起人回复 isOwner = true',
    !!(ownerMsg && ownerMsg.reply && ownerMsg.reply.isOwner === true));

  /* ---- 4. 老回复（没有回复人信息）要能降级 ---- */
  console.log('\n【老数据降级】');
  const oldMsgId = newId('msg');
  await db.execute(
    `INSERT INTO message (id, flag_id, user_id, is_anonymous, content,
                          reply_content, reply_at, is_owner_reply, created_at)
     VALUES (?, ?, ?, 0, '一条老回复的留言', '老回复内容', NOW(), 0, NOW())`,
    [oldMsgId, flagId, userId]
  );
  const list4 = await call('GET', `/api/social/flags/${flagId}/messages`, { token: tokenUser });
  const listRows4 = (list4.body && list4.body.data && list4.body.data.list) || [];
  const oldMsg = listRows4.find((x) => x.id === oldMsgId);
  assert('老留言也能查到', !!oldMsg);
  assert('老回复的 userId 是空串（前端据此降级）',
    !!(oldMsg && oldMsg.reply && oldMsg.reply.userId === ''),
    `userId=${oldMsg && oldMsg.reply && oldMsg.reply.userId}`);
  assert('老回复的 nickname 是空串（前端降级成「某人回复」）',
    !!(oldMsg && oldMsg.reply && oldMsg.reply.nickname === ''));

  /* ---- 5. 接口本身能通 ---- */
  console.log('\n【HTTP 接口】');
  const noAuth = await call('GET', `/api/social/flags/${flagId}/messages`);
  assert('无 token 被拒（鉴权生效）',
    noAuth.status === 400 && noAuth.body && noAuth.body.code === 40100,
    `status=${noAuth.status}`);

  /* ---- 汇总 ---- */
  console.log('\n【汇总】');
  console.log('  通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) {
    failures.forEach((f) => console.log('  ❌ ' + f));
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('\n❌ 测试脚本崩了：', e && e.message);
  console.error(e && e.stack);
  process.exit(1);
});
