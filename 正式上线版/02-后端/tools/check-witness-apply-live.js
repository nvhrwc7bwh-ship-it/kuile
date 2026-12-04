'use strict';
/**
 * 亏了 · 正式上线版 · 见证席申请状态体检（只读）
 * ---------------------------------------------------------------------------
 * 【这个脚本做什么】
 *   连真实开发库，把每个测试账号的：
 *     · witness_pool 里的状态（open / invited / closed / 没记录）
 *     · flag_witness 里的 accepted 记录（是不是已经是见证席）
 *   打出来 —— 用来核对「applied」这个新字段算得对不对。
 *
 * ⚠️【只读】全程只 SELECT，绝不写库。
 * ===========================================================================
 */
const db = require('../src/db');

async function main() {
  console.log('══════ 真实库 · 见证席申请状态 ══════\n');

  const pool = await db.query(
    `SELECT p.user_id, p.status, p.interaction_count,
            u.nickname,
            (SELECT COUNT(*) FROM flag_witness fw
              WHERE fw.user_id = p.user_id AND fw.status = 'accepted') AS accepted_cnt
       FROM witness_pool p JOIN user u ON u.id = p.user_id
      ORDER BY p.user_id`
  );

  const noPool = await db.query(
    `SELECT u.id, u.nickname,
            (SELECT COUNT(*) FROM flag_witness fw
              WHERE fw.user_id = u.id AND fw.status = 'accepted') AS accepted_cnt,
            (SELECT COUNT(*) FROM flag_witness fw
              WHERE fw.user_id = u.id) AS witness_rows
       FROM user u
      WHERE u.id NOT IN (SELECT user_id FROM witness_pool)
      ORDER BY u.id`
  );

  const APPLIED_STATUS = ['open', 'invited'];

  console.log('【候选池里的账号】');
  console.log('账号                  昵称          pool状态  互动  已是见证席  applied');
  console.log('────────────────────────────────────────────────────────────────');
  pool.forEach(function (r) {
    const applied = APPLIED_STATUS.indexOf(r.status) >= 0;
    console.log(
      String(r.user_id).padEnd(21)
      + String(r.nickname || '').padEnd(13)
      + String(r.status).padEnd(10)
      + String(r.interaction_count).padEnd(6)
      + String(r.accepted_cnt).padEnd(12)
      + (applied ? 'true' : 'false')
    );
  });

  console.log('\n【不在候选池的账号】');
  console.log('账号                  昵称          见证记录  已是见证席  applied');
  console.log('────────────────────────────────────────────────────────────────');
  if (noPool.length === 0) {
    console.log('（没有）');
  }
  noPool.forEach(function (r) {
    console.log(
      String(r.id).padEnd(21)
      + String(r.nickname || '').padEnd(13)
      + String(r.witness_rows).padEnd(10)
      + String(r.accepted_cnt).padEnd(12)
      + 'false'
    );
  });

  console.log('\n══════ 结论 ══════');
  const closed = pool.filter(function (r) { return r.status === 'closed'; });
  console.log(`候选池总数：${pool.length}`);
  console.log(`  → applied=true  的：${pool.filter(function (r) { return APPLIED_STATUS.indexOf(r.status) >= 0; }).length}`);
  console.log(`  → applied=false 的：${pool.filter(function (r) { return APPLIED_STATUS.indexOf(r.status) < 0; }).length}`);
  if (closed.length) {
    console.log(`  ⚠️ status='closed' 的 ${closed.length} 个 —— ` +
      '按规则算「没申请」（按钮会保留），因为 closed 只在 devtool 关候选池开关时出现');
    closed.forEach(function (r) {
      console.log(`      ${r.user_id} · ${r.nickname || ''}`);
    });
  } else {
    console.log(`  → 没有 status='closed' 的账号`);
  }
  console.log(`不在池里的账号：${noPool.length}（applied 全是 false → 按钮保留）`);

  process.exit(0);
}

main().catch(function (e) {
  console.error('查库失败：', e.message);
  process.exit(1);
});
