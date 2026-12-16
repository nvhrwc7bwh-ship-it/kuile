'use strict';
/**
 * 亏了 · 正式上线版 · 内存数据库注入器
 * ===========================================================================
 * 【这个文件做什么】
 *   给「子进程」预加载一个内存版数据库替身，
 *   并注入几个测试用户 + 一个测试 Flag。
 *
 * 【为什么需要它】
 *   端到端测试要起【真实的 HTTP 服务】（src/server.js），
 *   而 server.js 会去连真的 MySQL —— CI / 新机器上根本没装数据库。
 *
 *   Node 的 `-r` 参数可以在主模块【之前】预加载一个文件，
 *   预加载时改掉 require 缓存里的 src/db.js，
 *   于是 server.js 里 require('../src/db') 拿到的就是内存替身。
 *
 * 【怎么用】
 *   node -r tests/mockdb-inject.js src/server.js
 * ===========================================================================
 */
const path = require('path');
const { makeMemDb } = require(path.join(__dirname, '_memdb'));

const memDb = makeMemDb();

const dbPath = require.resolve(path.join(__dirname, '..', 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* 造测试数据 */
(async function () {
  const users = [
    ['usr_test_01', 'test_openid_01', '测试01号', 60, 0],
    ['usr_test_06', 'test_openid_06', '测试06号', 60, 1],
    ['usr_real_01', 'ox_real_01', '真实用户', 60, 0],
  ];
  for (const u of users) {
    await memDb.execute(
      `INSERT INTO user (id, openid, nickname, avatar_url, credit_score, flags_created)
       VALUES (?, ?, ?, '', ?, ?)`, u);
    /* ⚠️ 2026-12-16：测试账号通道（?测试账号编号=）已在 55cb5de 删掉，
     *   e2e 改成带 [REDACTED_TOKEN] 走真实鉴权 —— 这里预置固定 token：e2e_tok_<用户id> */
    await memDb.execute(
      'INSERT INTO session (token, user_id, expires_at) VALUES (?, ?, ?)',
      ['e2e_tok_' + u[0], u[0], new Date(Date.now() + 86400000)]);
  }

  /* 造一个 Flag —— profileService 会查 flag 表的 SUM(like_count)。
     内存库在空表上做聚合查询会返回 0 行（真 MySQL 会返回一行 0），
     所以这里必须有数据，否则 /api/auth/profile 会 500。
     —— 这是【内存替身的局限】，不是业务代码的问题。 */
  await memDb.execute(
    `INSERT INTO flag
       (id, user_id, title, reason, start_weight, target_weight, cur_weight,
        period_days, start_date, end_date, status, tier, tier_history,
        deposit_amount, deposit_paid, deposit_rate, deposit_status,
        checked_days, streak, breaks, break_limit, watch_count, like_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['flg_test_01', 'usr_test_01', '测试打卡计划', '端到端验证用', 70, 68, 70,
      30, '2026-01-01', '2026-01-30', 'running', 'T2', '[]',
      500, 0, 0.35, 'paid', 10, 3, 0, 2, 5, 12]);

  console.error('[mock-db] 测试数据已注入');
})();

module.exports = { memDb };
