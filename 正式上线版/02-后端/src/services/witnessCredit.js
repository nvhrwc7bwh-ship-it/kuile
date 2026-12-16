/**
 * 亏了 · 见证席信用入账 + 到账卡
 * ===========================================================================
 * 【方案 C + 48h】
 *   · 提交判定：不改分，只返回 creditHint（待入账文案）
 *   · 无争议：判定窗关闭后给 pass +2（本文件 settleClosedWindows）
 *   · 有争议：后台审核走 grantEventCredit（与 webadmin 共用）
 *   · 真入账后写入 credit_pop，进 App 弹到账卡
 * ===========================================================================
 */
const db = require('../db');
const R = require('../domain/rules');
const logger = require('../logger');
const { newId, addDays, chinaDateStr } = require('../utils');

const WITNESS_POP_EVENTS = {
  witness_pass: {
    title: '见证信用已到账',
    subtitle: '认真判定 · 已计入你的信用',
  },
  witness_cheat: {
    title: '见证信用已到账',
    subtitle: '抓到问题 · 已计入你的信用',
  },
  witness_false: {
    title: '见证信用变动',
    subtitle: '本次判定经核定有误',
  },
  witness_missed: {
    title: '见证信用变动',
    subtitle: '节点未判定，按漏判扣分',
  },
};

/** 提交判定时的即时文案（不改分） */
function creditHintFor(decision) {
  if (decision === 'pass') {
    return {
      delta: 2,
      pending: true,
      text: '已记录 · 见证信用 +2（核定后到账）',
    };
  }
  if (decision === 'cheat') {
    return {
      delta: 3,
      pending: true,
      text: '已记录 · 抓作弊 +3（审核后到账）',
    };
  }
  if (decision === 'doubt') {
    return {
      delta: 0,
      pending: true,
      text: '已记录 · 已转人工（此判定暂不计分）',
    };
  }
  return {
    delta: 0,
    pending: false,
    text: '判定已提交',
  };
}

function asDateStr(d) {
  if (!d) return '';
  if (typeof d === 'string') return d.slice(0, 10);
  if (d instanceof Date && !Number.isNaN(d.getTime())) {
    /* 2026-12-16：时刻 → 北京日历日 */
    return chinaDateStr(d);
  }
  return String(d).slice(0, 10);
}

function popCopy(event) {
  return WITNESS_POP_EVENTS[event] || {
    title: '见证信用变动',
    subtitle: '已计入你的信用',
  };
}

/**
 * 幂等入账（同人同局同事件同打卡只一次）+ 写入到账卡队列
 * @returns {Promise<{id:string, delta:number}|null>}
 */
async function grantEventCredit(userId, flagId, event, checkinId, note) {
  const ev = R.CREDIT_EVENTS[event];
  if (!ev) return null;

  const tag = '[' + checkinId + '] ';
  const done = await db.query(
    'SELECT id, note FROM credit_log WHERE user_id = ? AND flag_id = ? AND event = ?',
    [userId, flagId, event]
  );
  if ((done || []).some(function (r) {
    return String(r.note || '').indexOf(tag) === 0;
  })) {
    return null;
  }

  const u = await db.queryOne('SELECT credit_score FROM `user` WHERE id = ?', [userId]);
  if (!u) return null;
  const cur = Number(u.credit_score) || 0;
  const next = R.applyCredit(cur, ev.raw);
  const actual = next - cur;
  const logId = newId('cl');

  await db.execute('UPDATE `user` SET credit_score = ? WHERE id = ?', [next, userId]);
  await db.execute(
    `INSERT INTO credit_log (id, user_id, flag_id, event, delta, raw_delta, tier_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [logId, userId, flagId, event, actual, ev.raw, '', (tag + note).slice(0, 200)]
  );

  await enqueuePop(userId, logId, actual, event);
  return { id: logId, delta: actual };
}

async function enqueuePop(userId, creditLogId, delta, event) {
  const copy = popCopy(event);
  try {
    await db.execute(
      `INSERT INTO credit_pop (id, user_id, credit_log_id, delta, event, title, subtitle)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('cp'),
        userId,
        creditLogId,
        delta,
        event,
        copy.title,
        copy.subtitle,
      ]
    );
  } catch (e) {
    /* 表未迁 / 重复 credit_log_id：不影响入账本身 */
    logger.warn('credit_pop 写入失败', { userId, creditLogId, err: e.message });
  }
}

async function notifyCreditArrival(userId, flagId, delta) {
  const signed = (delta > 0 ? '+' : '') + delta;
  try {
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'credit_arrive', ?, ?, ?)`,
      [
        newId('ntf'),
        userId,
        '见证信用已到账',
        signed + ' · 已计入你的信用',
        flagId,
      ]
    );
  } catch (e) {
    logger.warn('见证信用到账通知失败', { userId, flagId, err: e.message });
  }
}

/**
 * 扫已关闭的判定窗：无争议 pass → +2；未表态 → missed −5
 * @returns {Promise<{scanned:number, granted:number}>}
 */
async function settleClosedWindows(now) {
  const t = now || Date.now();
  let scanned = 0;
  let granted = 0;

  let rows;
  try {
    rows = await db.query(
      `SELECT c.id AS checkin_id, c.flag_id, c.day_index, c.passed_at,
              f.start_date, f.period_days, f.user_id AS owner_id
         FROM checkin c
         JOIN flag f ON f.id = c.flag_id
        WHERE c.status = 'ok'
          AND c.is_node_day = 1
          AND f.status IN ('running', 'settling', 'success', 'failed', 'cancelled')
        ORDER BY c.passed_at ASC
        LIMIT 200`
    );
  } catch (e) {
    logger.error('见证信用扫窗查询失败', { err: e.message });
    return { scanned: 0, granted: 0 };
  }

  for (let i = 0; i < (rows || []).length; i++) {
    const row = rows[i];
    const nodeDate = addDays(asDateStr(row.start_date), Number(row.day_index) - 1);
    if (!R.isJudgeWindowClosedByCheckin(row.passed_at, nodeDate, t)) continue;
    scanned += 1;

    const nodeIndex = R.nodeIndexOf(Number(row.period_days), Number(row.day_index));
    if (nodeIndex <= 0) continue;

    const pendingAudit = await db.queryOne(
      `SELECT id FROM audit
        WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending'
        LIMIT 1`,
      [row.checkin_id]
    );
    if (pendingAudit) continue;

    const pendingObj = await db.queryOne(
      `SELECT id FROM objection
        WHERE checkin_id = ? AND status = 'pending'
        LIMIT 1`,
      [row.checkin_id]
    );
    if (pendingObj) continue;

    const verdicts = await db.query(
      `SELECT witness_id, decision FROM verdict
        WHERE flag_id = ? AND node_index = ?`,
      [row.flag_id, nodeIndex]
    );

    const contested = (verdicts || []).some(function (v) {
      return v.decision === 'cheat' || v.decision === 'doubt';
    });
    /* 有争议票：等审核路径入账，这里不自动发 */
    if (contested) continue;

    for (let j = 0; j < (verdicts || []).length; j++) {
      const v = verdicts[j];
      if (v.decision !== 'pass') continue;
      if (v.witness_id === row.owner_id) continue;
      const r = await grantEventCredit(
        v.witness_id,
        row.flag_id,
        'witness_pass',
        row.checkin_id,
        '节点判定「通过」，无争议窗关入账'
      );
      if (r) {
        granted += 1;
        await notifyCreditArrival(v.witness_id, row.flag_id, r.delta);
      }
    }

    const witnesses = await db.query(
      `SELECT user_id FROM flag_witness
        WHERE flag_id = ? AND status = 'accepted'`,
      [row.flag_id]
    );
    const voted = {};
    (verdicts || []).forEach(function (v) {
      voted[v.witness_id] = true;
    });
    for (let k = 0; k < (witnesses || []).length; k++) {
      const wid = witnesses[k].user_id;
      if (wid === row.owner_id) continue;
      if (voted[wid]) continue;
      const r = await grantEventCredit(
        wid,
        row.flag_id,
        'witness_missed',
        row.checkin_id,
        '节点判定窗关闭，未表态'
      );
      if (r) {
        granted += 1;
        await notifyCreditArrival(wid, row.flag_id, r.delta);
      }
    }
  }

  if (granted) {
    logger.info('见证信用扫窗入账', { scanned: scanned, granted: granted });
  }
  return { scanned: scanned, granted: granted };
}

async function getPendingPop(userId) {
  const row = await db.queryOne(
    `SELECT id, delta, event, title, subtitle, credit_log_id, created_at
       FROM credit_pop
      WHERE user_id = ? AND shown_at IS NULL
      ORDER BY created_at ASC
      LIMIT 1`,
    [userId]
  );
  if (!row) return null;
  const delta = Number(row.delta) || 0;
  return {
    id: row.id,
    delta: delta,
    deltaText: (delta > 0 ? '+' : '') + delta,
    event: row.event,
    title: row.title,
    subtitle: row.subtitle,
    creditLogId: row.credit_log_id,
    createdAt: row.created_at,
  };
}

async function ackPop(userId, popId) {
  if (!popId) return false;
  const r = await db.execute(
    `UPDATE credit_pop
        SET shown_at = NOW()
      WHERE id = ? AND user_id = ? AND shown_at IS NULL`,
    [popId, userId]
  );
  return !!(r && (r.affectedRows > 0 || r.affectedRows === undefined));
}

module.exports = {
  creditHintFor,
  grantEventCredit,
  enqueuePop,
  settleClosedWindows,
  getPendingPop,
  ackPop,
  popCopy,
  WITNESS_POP_EVENTS,
};
