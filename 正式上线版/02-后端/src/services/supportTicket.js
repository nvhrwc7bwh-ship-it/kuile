/**
 * 亏了 · 客诉工单
 * ---------------------------------------------------------------------------
 * 用户提交 → 后台回复 / 结案；可选补退押金。
 * 默认不改 Flag 成败 / 打卡节点。
 */
const db = require('../db');
const logger = require('../logger');
const { newId, BizError, ERR } = require('../utils');

const CATEGORY = {
  verdict: '判负异议',
  deposit: '押金扣收',
  checkin: '打卡判定',
  credit: '信用分',
  other: '其他',
};

const STATUS = {
  pending: '待处理',
  processing: '处理中',
  closed: '已结案',
};

function parsePhotos(raw) {
  if (!raw) return [];
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr)) return [];
    return arr.map(function (u) { return String(u || '').trim(); }).filter(Boolean).slice(0, 3);
  } catch (e) {
    return [];
  }
}

function decorate(row, user, flag) {
  const photos = parsePhotos(row.photos_json);
  return {
    id: row.id,
    userId: row.user_id,
    nickname: user ? (user.nickname || '') : '',
    avatarUrl: user ? (user.avatar_url || '') : '',
    creditScore: user ? (Number(user.credit_score) || 0) : 0,
    flagId: row.flag_id || '',
    flagTitle: flag ? (flag.title || '') : '',
    flagStatus: flag ? (flag.status || '') : '',
    depositAmount: flag ? (Number(flag.deposit_amount) || 0) : 0,
    depositPaid: flag ? (Number(flag.deposit_paid) || 0) : 0,
    lostAmount: flag ? (Number(flag.lost_amount) || 0) : 0,
    depositStatus: flag ? (flag.deposit_status || '') : '',
    category: row.category,
    categoryText: CATEGORY[row.category] || row.category,
    content: row.content || '',
    photos: photos,
    status: row.status,
    statusText: STATUS[row.status] || row.status,
    reply: row.reply || '',
    refundAmount: Number(row.refund_amount) || 0,
    refundedAt: row.refunded_at,
    handledBy: row.handled_by || '',
    handledAt: row.handled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 用户提交客诉
 */
async function createTicket(userId, p) {
  const category = String((p && p.category) || '').trim();
  if (!CATEGORY[category]) throw new BizError(ERR.PARAM, '请选择客诉类型');
  const content = String((p && p.content) || '').trim();
  if (!content) throw new BizError(ERR.PARAM, '请填写说明');
  if (content.length > 1000) throw new BizError(ERR.PARAM, '说明太长（最多 1000 字）');

  let flagId = String((p && p.flagId) || '').trim() || null;
  if (flagId) {
    const f = await db.queryOne('SELECT id, user_id FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, '关联的局不存在');
    /* 允许对本局或相关局投诉；不强制必须是本人局（见证/监督也可能投诉） */
  }

  const photos = parsePhotos((p && p.photos) || []);
  const id = newId('stk');
  await db.execute(
    `INSERT INTO support_ticket
       (id, user_id, flag_id, category, content, photos_json, status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    [id, userId, flagId, category, content, JSON.stringify(photos)]
  );
  logger.info('客诉已提交', { id, userId, category, flagId });
  return { id };
}

/**
 * 用户看自己的客诉列表
 */
async function listMine(userId) {
  const rows = await db.query(
    `SELECT t.*, f.title AS flag_title
       FROM support_ticket t
       LEFT JOIN flag f ON f.id = t.flag_id
      WHERE t.user_id = ?
      ORDER BY t.created_at DESC
      LIMIT 50`,
    [userId]
  );
  return {
    list: (rows || []).map(function (r) {
      return {
        id: r.id,
        category: r.category,
        categoryText: CATEGORY[r.category] || r.category,
        content: r.content,
        flagId: r.flag_id || '',
        flagTitle: r.flag_title || '',
        status: r.status,
        statusText: STATUS[r.status] || r.status,
        statusCls: r.status === 'closed' ? 'mint' : 'rose',
        reply: r.reply || '',
        refundAmount: Number(r.refund_amount) || 0,
        createdAt: r.created_at,
        handledAt: r.handled_at,
      };
    }),
  };
}

/**
 * 后台列表
 */
async function listTickets(p) {
  const status = String((p && p.status) || '').trim();
  const category = String((p && p.category) || '').trim();
  const q = String((p && p.q) || '').trim();
  const limit = Math.min(Math.max(Number((p && p.limit) || 50), 1), 200);
  const offset = Math.max(Number((p && p.offset) || 0), 0);

  const where = ['1=1'];
  const params = [];
  if (status && STATUS[status]) {
    where.push('t.status = ?');
    params.push(status);
  }
  if (category && CATEGORY[category]) {
    where.push('t.category = ?');
    params.push(category);
  }
  if (q) {
    where.push('(t.id LIKE ? OR t.user_id LIKE ? OR IFNULL(u.nickname,\'\') LIKE ? OR IFNULL(t.content,\'\') LIKE ?)');
    const like = '%' + q + '%';
    params.push(like, like, like, like);
  }
  const whereSql = where.join(' AND ');

  const cnt = await db.queryOne(
    `SELECT COUNT(*) AS c
       FROM support_ticket t
       JOIN \`user\` u ON u.id = t.user_id
      WHERE ${whereSql}`,
    params
  );
  const pendingN = await db.queryOne(
    `SELECT COUNT(*) AS c FROM support_ticket WHERE status IN ('pending','processing')`
  );

  const rows = await db.query(
    `SELECT t.*, u.nickname, u.avatar_url, u.credit_score,
            f.title AS flag_title, f.status AS flag_status,
            f.deposit_amount, f.deposit_paid, f.lost_amount, f.deposit_status
       FROM support_ticket t
       JOIN \`user\` u ON u.id = t.user_id
       LEFT JOIN flag f ON f.id = t.flag_id
      WHERE ${whereSql}
      ORDER BY CASE t.status WHEN 'pending' THEN 0 WHEN 'processing' THEN 1 ELSE 2 END,
               t.created_at DESC
      LIMIT ? OFFSET ?`,
    params.concat([limit, offset])
  );

  return {
    total: Number(cnt && cnt.c) || 0,
    pendingCount: Number(pendingN && pendingN.c) || 0,
    items: (rows || []).map(function (r) {
      return decorate(r, {
        nickname: r.nickname,
        avatar_url: r.avatar_url,
        credit_score: r.credit_score,
      }, {
        title: r.flag_title,
        status: r.flag_status,
        deposit_amount: r.deposit_amount,
        deposit_paid: r.deposit_paid,
        lost_amount: r.lost_amount,
        deposit_status: r.deposit_status,
      });
    }),
  };
}

async function getTicket(id) {
  const r = await db.queryOne(
    `SELECT t.*, u.nickname, u.avatar_url, u.credit_score, u.user_type,
            f.title AS flag_title, f.status AS flag_status, f.result AS flag_result,
            f.deposit_amount, f.deposit_paid, f.lost_amount, f.deposit_status, f.settled_at
       FROM support_ticket t
       JOIN \`user\` u ON u.id = t.user_id
       LEFT JOIN flag f ON f.id = t.flag_id
      WHERE t.id = ?`,
    [id]
  );
  if (!r) throw new BizError(ERR.NOT_FOUND, '工单不存在');

  let refundable = 0;
  if (r.flag_id) {
    const po = await db.queryOne(
      `SELECT amount, refund_amount FROM pay_order
        WHERE flag_id = ? AND type = 'deposit'
          AND status IN ('success','partial_refunded','refunded')
        ORDER BY paid_at DESC LIMIT 1`,
      [r.flag_id]
    );
    if (po) {
      refundable = Math.max(0, Math.round((Number(po.amount) - Number(po.refund_amount || 0)) * 100) / 100);
    }
  }

  const d = decorate(r, r, {
    title: r.flag_title,
    status: r.flag_status,
    deposit_amount: r.deposit_amount,
    deposit_paid: r.deposit_paid,
    lost_amount: r.lost_amount,
    deposit_status: r.deposit_status,
  });
  d.userType = r.user_type || '';
  d.flagResult = r.flag_result || '';
  d.settledAt = r.settled_at;
  d.refundable = refundable;
  return d;
}

/**
 * 回复（不结案）或结案
 * action: reply | close
 */
async function handleTicket(id, p) {
  const action = String((p && p.action) || 'reply').trim();
  const reply = String((p && p.reply) || '').trim();
  const handler = String((p && p.handler) || 'admin').slice(0, 64);

  const t = await db.queryOne('SELECT * FROM support_ticket WHERE id = ?', [id]);
  if (!t) throw new BizError(ERR.NOT_FOUND, '工单不存在');

  if (action === 'close') {
    await db.execute(
      `UPDATE support_ticket
          SET status = 'closed',
              reply = CASE WHEN ? <> '' THEN ? ELSE reply END,
              handled_by = ?, handled_at = NOW(), updated_at = NOW()
        WHERE id = ?`,
      [reply, reply, handler, id]
    );
    if (reply) {
      try {
        await db.execute(
          `INSERT INTO notification (id, user_id, type, title, content, flag_id)
           VALUES (?, ?, 'support_reply', ?, ?, ?)`,
          [newId('ntf'), t.user_id, '客诉已结案',
            ('你的客诉已处理。' + (reply ? '回复：' + reply : '')).slice(0, 300),
            t.flag_id || null]
        );
      } catch (e) {
        logger.warn('客诉结案通知失败', { id, err: e.message });
      }
    }
    return getTicket(id);
  }

  if (!reply) throw new BizError(ERR.PARAM, '请填写回复');
  await db.execute(
    `UPDATE support_ticket
        SET status = IF(status = 'closed', 'closed', 'processing'),
            reply = ?, handled_by = ?, updated_at = NOW()
      WHERE id = ?`,
    [reply.slice(0, 1000), handler, id]
  );
  try {
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'support_reply', ?, ?, ?)`,
      [newId('ntf'), t.user_id, '客诉有新回复',
        ('客服回复：' + reply).slice(0, 300), t.flag_id || null]
    );
  } catch (e) {
    logger.warn('客诉回复通知失败', { id, err: e.message });
  }
  return getTicket(id);
}

/**
 * 补退押金（不改节点 / 成败）
 */
async function refundTicket(id, p) {
  const amount = Math.round(Number((p && p.amount) || 0) * 100) / 100;
  if (!(amount > 0)) throw new BizError(ERR.PARAM, '补退金额须大于 0');
  const handler = String((p && p.handler) || 'admin').slice(0, 64);
  const note = String((p && p.note) || '').trim().slice(0, 200);

  const t = await db.queryOne('SELECT * FROM support_ticket WHERE id = ?', [id]);
  if (!t) throw new BizError(ERR.NOT_FOUND, '工单不存在');
  if (!t.flag_id) throw new BizError(ERR.PARAM, '这单没有关联局，无法补退押金');

  const f = await db.queryOne(
    'SELECT id, lost_amount, deposit_paid, deposit_status FROM flag WHERE id = ?',
    [t.flag_id]
  );
  if (!f) throw new BizError(ERR.NOT_FOUND, '关联局不存在');

  const { refundDeposit } = require('./wechatPay');
  const reason = ('客诉补退' + (note ? '：' + note : '')).slice(0, 80);
  const r = await refundDeposit({
    flagId: t.flag_id,
    refundAmount: amount,
    reason: reason,
    source: 'support',
    sourceRef: id,
    operator: handler,
  });
  if (r && r.skipped) {
    throw new BizError(ERR.CONFLICT, r.reason || '无法退款');
  }

  /* 只调账上的「扣收额」，不改 status / result / 打卡节点 */
  const lost = Number(f.lost_amount) || 0;
  const newLost = Math.max(0, Math.round((lost - amount) * 100) / 100);
  await db.execute(
    'UPDATE flag SET lost_amount = ? WHERE id = ?',
    [newLost, t.flag_id]
  );

  await db.execute(
    `UPDATE support_ticket
        SET refund_amount = refund_amount + ?,
            refunded_at = NOW(),
            status = IF(status = 'closed', 'closed', 'processing'),
            reply = CASE WHEN ? <> '' AND reply = '' THEN ? ELSE reply END,
            handled_by = ?,
            updated_at = NOW()
      WHERE id = ?`,
    [amount, note, note, handler, id]
  );

  try {
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'support_refund', ?, ?, ?)`,
      [newId('ntf'), t.user_id, '客诉补退已发起',
        ('已为你补退押金 ¥' + amount.toFixed(2) + '，原路退回，请留意到账。').slice(0, 300),
        t.flag_id]
    );
  } catch (e) {
    logger.warn('客诉补退通知失败', { id, err: e.message });
  }

  logger.info('客诉补退完成', { ticketId: id, flagId: t.flag_id, amount, newLost });
  return getTicket(id);
}

module.exports = {
  CATEGORY,
  STATUS,
  createTicket,
  listMine,
  listTickets,
  getTicket,
  handleTicket,
  refundTicket,
};
