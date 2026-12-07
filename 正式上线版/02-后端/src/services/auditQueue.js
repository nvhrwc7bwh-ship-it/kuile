/**
 * 亏了 · 正式上线版 · 人工审核队列（业务侧入队 + 审核状态查询）
 * ===========================================================================
 * 【为什么单独放一个文件】
 *   人工审核的审核单元是「事件 = 单条打卡」（见 migrations/013）。
 *   提异议的接口（routes/social.js）需要做两件事：
 *     ① 提交前：问一句「这条打卡平台是不是已经审核过了」→ 审过就不再收异议
 *     ② 提交后：把这条打卡放进待审队列
 *   这两件事不该 require 整个 webadmin（那是后台，依赖很多），
 *   所以抽成这个只依赖 db 的小文件，webadmin 也复用它。
 *
 * 【审核记录的口径】
 *   audit(biz_type='checkin', biz_id=打卡ID) 一条打卡同一时刻只有一行待审
 *   （uk_audit_pending 唯一键兜底）。
 * ===========================================================================
 */
const db = require('../db');
const { newId } = require('../utils');

const REVIEWER_ID = 'admin';
const REVIEWER_NAME = '管理员';

/**
 * 这条打卡是否已经被平台人工审核过
 * @param {string} checkinId
 * @returns {Promise<boolean>}
 */
async function isCheckinReviewed(checkinId) {
  if (!checkinId) return false;
  const row = await db.queryOne(
    `SELECT id FROM audit
      WHERE biz_type = 'checkin' AND biz_id = ? AND status IN ('approved','rejected')
      LIMIT 1`,
    [checkinId]
  );
  return !!row;
}

/**
 * 把一条打卡放进待审队列（幂等）
 * @param {string} checkinId
 * @returns {Promise<object|null>} audit 行
 */
async function enqueueCheckin(checkinId) {
  const exist = await db.queryOne(
    `SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending' LIMIT 1`,
    [checkinId]
  );
  if (exist) return exist;

  const id = newId('aud');
  try {
    await db.execute(
      `INSERT INTO audit (id, biz_type, biz_id, status, review_note, pending_key, reviewer, reviewer_name)
       VALUES (?, 'checkin', ?, 'pending', '', ?, ?, ?)`,
      [id, checkinId, checkinId, REVIEWER_ID, REVIEWER_NAME]
    );
  } catch (e) {
    /* 并发插入被唯一键拦下 —— 返回已有那条 */
    const again = await db.queryOne(
      `SELECT * FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending' LIMIT 1`,
      [checkinId]
    );
    if (again) return again;
    throw e;
  }
  return db.queryOne('SELECT * FROM audit WHERE id = ?', [id]);
}

module.exports = { isCheckinReviewed, enqueueCheckin };
