/**
 * 物理删除 status=cancelled 的 Flag 及无 FK 级联的关联行。
 * 有 FK CASCADE 的表（checkin / pay_order / message…）会随 flag 自动清。
 *
 * 用法：node scripts/purge-cancelled-flags.js
 */
const db = require('../src/db');
const logger = require('../src/logger');

async function delByFlagIds(table, col, ids) {
  if (!ids.length) return 0;
  const ph = ids.map(function () { return '?'; }).join(',');
  try {
    const r = await db.execute(
      'DELETE FROM `' + table + '` WHERE `' + col + '` IN (' + ph + ')',
      ids
    );
    return (r && r.affectedRows) || 0;
  } catch (e) {
    /* 表不存在就跳过 */
    if (e && (e.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(e.message || ''))) {
      return 0;
    }
    throw e;
  }
}

(async function () {
  const rows = await db.query(
    "SELECT id, user_id FROM flag WHERE status = 'cancelled'"
  );
  const ids = (rows || []).map(function (r) { return r.id; });
  const userIds = {};
  (rows || []).forEach(function (r) { userIds[r.user_id] = true; });

  console.log('将删除 cancelled Flag 数:', ids.length);
  if (!ids.length) {
    process.exit(0);
  }

  /* 无 FK CASCADE 的旁路表先清 */
  const side = [
    ['boost_plan', 'flag_id'],
    ['boost_queue', 'flag_id'],
    ['support_ticket', 'flag_id'],
    ['pay_error_log', 'flag_id'],
    ['credit_log', 'flag_id'],
    ['notification', 'flag_id'],
  ];
  for (let i = 0; i < side.length; i++) {
    const n = await delByFlagIds(side[i][0], side[i][1], ids);
    console.log('  cleaned', side[i][0], n);
  }

  const ph = ids.map(function () { return '?'; }).join(',');
  const r = await db.execute(
    'DELETE FROM flag WHERE id IN (' + ph + ') AND status = \'cancelled\'',
    ids
  );
  console.log('deleted flags:', (r && r.affectedRows) || 0);

  /* 重算受影响用户的 flags_created（不含取消；取消已删） */
  const uids = Object.keys(userIds);
  for (let i = 0; i < uids.length; i++) {
    const uid = uids[i];
    const cnt = await db.queryOne(
      'SELECT COUNT(*) AS c FROM flag WHERE user_id = ?',
      [uid]
    );
    await db.execute(
      'UPDATE `user` SET flags_created = ? WHERE id = ?',
      [Number(cnt && cnt.c) || 0, uid]
    );
  }
  console.log('recounted flags_created for users:', uids.length);

  const left = await db.queryOne(
    "SELECT COUNT(*) AS c FROM flag WHERE status = 'cancelled'"
  );
  console.log('remaining cancelled:', left && left.c);
  logger.info('purge-cancelled-flags done', { deleted: ids.length });
  process.exit(0);
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
