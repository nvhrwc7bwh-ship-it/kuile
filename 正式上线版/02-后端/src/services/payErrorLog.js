/**
 * 支付异常日志（后台排查用）
 */
const db = require('../db');
const logger = require('../logger');
const { newId } = require('../utils');

async function logPayError(p) {
  const id = newId('pel');
  const userId = String((p && p.userId) || '').slice(0, 32);
  const flagId = String((p && p.flagId) || '').slice(0, 32);
  const orderId = String((p && p.orderId) || '').slice(0, 32);
  const outTradeNo = String((p && p.outTradeNo) || '').slice(0, 64);
  const stage = String((p && p.stage) || 'unknown').slice(0, 32);
  const errMsg = String((p && p.errMsg) || 'unknown').slice(0, 500);
  const errDetail = String((p && p.errDetail) || '').slice(0, 2000);
  try {
    await db.execute(
      `INSERT INTO pay_error_log
         (id, user_id, flag_id, order_id, out_trade_no, stage, err_msg, err_detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, flagId, orderId, outTradeNo, stage, errMsg, errDetail]
    );
  } catch (e) {
    logger.warn('写支付异常日志失败', { err: e.message, stage, flagId });
  }
  return { id };
}

async function listPayErrors(p) {
  const q = String((p && p.q) || '').trim();
  const limit = Math.min(Math.max(Number((p && p.limit) || 50), 1), 200);
  const offset = Math.max(Number((p && p.offset) || 0), 0);
  const where = ['1=1'];
  const params = [];
  if (q) {
    where.push('(e.user_id LIKE ? OR e.flag_id LIKE ? OR e.out_trade_no LIKE ? OR e.err_msg LIKE ? OR IFNULL(u.nickname,\'\') LIKE ?)');
    const like = '%' + q + '%';
    params.push(like, like, like, like, like);
  }
  const whereSql = where.join(' AND ');
  const cnt = await db.queryOne(
    `SELECT COUNT(*) AS c
       FROM pay_error_log e
       LEFT JOIN \`user\` u ON u.id = e.user_id
      WHERE ${whereSql}`,
    params
  );
  const rows = await db.query(
    `SELECT e.*, u.nickname
       FROM pay_error_log e
       LEFT JOIN \`user\` u ON u.id = e.user_id
      WHERE ${whereSql}
      ORDER BY e.created_at DESC
      LIMIT ? OFFSET ?`,
    params.concat([limit, offset])
  );
  return {
    total: Number(cnt && cnt.c) || 0,
    items: (rows || []).map(function (r) {
      return {
        id: r.id,
        userId: r.user_id,
        nickname: r.nickname || '',
        flagId: r.flag_id,
        orderId: r.order_id,
        outTradeNo: r.out_trade_no,
        stage: r.stage,
        errMsg: r.err_msg,
        errDetail: r.err_detail,
        createdAt: r.created_at,
      };
    }),
  };
}

module.exports = { logPayError, listPayErrors };
