/**
 * 亏了 · 网页后台 · 业务服务
 * ===========================================================================
 * 【这个文件是什么】
 *   网页后台的业务编排层。两大模块：
 *     · 模块 1：人工审核（打卡材料 / 异议）
 *     · 模块 2：内测账号管理（批量建号、建局、打卡、见证席）
 *
 * 【⚠️ 最重要的设计原则：对既有业务零影响】
 *   ① 本文件【不修改】任何既有文件的任何一行 —— 它只是【调用】它们。
 *   ② 所有数据库操作都走 src/db.js 的 query / queryOne / execute / transaction
 *      —— 不新建连接池、不重写数据库连接。
 *   ③ 改打卡状态【必须走】flagService.applyVerdict
 *      —— 那是全项目唯一写 checkin.status='ok' 的地方，
 *         带幂等保护（affectedRows === 0 就跳过重复计数）。
 *         后台自己写 UPDATE 会绕过那道保护，导致打卡天数重复 +1。
 *
 * 【审核时机：先发后审（方案 B）】
 *   打卡材料 → 先入库（status='pending'），后台审完才定 ok / rejected
 *   异议     → 先入库（status='pending'），后台审完才定 upheld / rejected
 *
 * 【审核记录存在哪】
 *   独立的 audit 表（迁移 011）。每次审核插一行，历史永久可追溯。
 *   —— 业务表只存【当前】结论，audit 表存【全部历史】。
 *
 * 【上线前清理】
 *   删掉整个 webadmin/ 文件夹 + 掉 audit 表即可。
 *   既有业务文件一行都不用改。
 *
 * 【⚠️ 目录名的由来】
 *   本目录叫 webadmin 而不是 admin ——
 *   因为 src/routes/admin.js 已经存在（小程序内的管理页，挂在 /api/admin）。
 *   两个都叫 admin 会让人搞混，改了名字也要提醒一句。
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const flagService = require('../src/services/flagService');
const { issueToken } = require('../src/middleware/auth');
const { newId, BizError, ERR } = require('../src/utils');
const R = require('../src/domain/rules');
const auditQueue = require('../src/services/auditQueue');
const postReview = require('../src/services/postReview');

/* ---------------------------------------------------------------------------
 * 一、常量
 * ------------------------------------------------------------------------ */

/** 审核对象类型 → 中文（给界面用） */
const BIZ_TYPES = {
  checkin: '打卡材料',
  objection: '异议',
};

/** 押金状态 → 中文（审核详情 / 押金对账共用） */
const DEPOSIT_STATUS_TEXT = {
  none: '未支付',
  free: '0 元档',
  paying: '支付中',
  paid: '已收齐',
  refunding: '退款中',
  refunded: '已全退',
  part_refunded: '部分退',
};

const ORDER_STATUS_TEXT = {
  created: '已创建',
  paying: '支付中',
  success: '支付成功',
  closed: '已关闭',
  refunded: '已全退',
  partial_refunded: '部分退',
};

/** 审核对象类型 → 业务表名（拼接 SQL 前会校验白名单，杜绝注入） */
const BIZ_TABLE = {
  checkin: 'checkin',
  objection: 'objection',
};

/* ---------------------------------------------------------------------------
 * 审核原因分类（2026-12-07 新增）
 * ---------------------------------------------------------------------------
 * 【用户口径】异议 / 作弊 / 存疑 / AI 判定错误
 *
 * 【为什么需要分类】
 *   原来待审列表只有「类型」（打卡材料 / 异议），
 *   审核员看不出【这条为什么要人审】——
 *   是用户提了异议？是见证席判了作弊？是模型自己拿不准？
 *   这三种的处理方式完全不同，必须在列表上直接标出来。
 *
 * 【分类是怎么判出来的】
 *   异议（objection）  → 业务类型就是 objection，原因 = 异议
 *   作弊（cheat）      → 这个局有见证席判了作弊（verdict.decision='cheat'）
 *   存疑（doubt）      → 这个局有见证席判了存疑（verdict.decision='doubt'）
 *   AI 判定错误        → 打卡材料本身，AI 给的结论是「照片不合格」那类
 *                        （ai_reason 里有明确的照片问题）
 *
 * 【优先级】异议 > 作弊 > 存疑 > AI 判定错误
 *   —— 异议是用户主动提的，最该先看。
 * ------------------------------------------------------------------------- */
const AUDIT_REASONS = {
  objection: '异议',
  cheat: '作弊',
  doubt: '存疑',
  aiError: 'AI 判定错误',
  manual: '人工复核',
};

/* ---------------------------------------------------------------------------
 * 审核人（2026-12-07 新增）
 * ---------------------------------------------------------------------------
 * 【为什么要有姓名】
 *   audit.reviewer 存的是 ID（'admin'），那是给排查用的。
 *   后台「审核历史」要同时显示【审核人 ID】和【审核人姓名】——
 *   光有 ID 看不出是谁审的。
 *
 * 【为什么不做成「多管理员登录」
 *   后台现在是【单管理员】（一个密码），
 *   所以姓名是固定的 —— 写死一个显示名就够了，
 *   不用为此引入账号体系。等真要多人协作时再扩展。
 * ------------------------------------------------------------------------- */
const REVIEWER_ID = 'admin';
const REVIEWER_NAME = '管理员';


/* ===========================================================================
 * 模块 1：人工审核
 * ========================================================================= */

/**
 * 入队一条待审记录（幂等）
 *
 * ⚠️【为什么要单独一张 audit 表，而不是直接查业务表的 status='pending'】
 *   业务表确实有 status='pending'，但那张表【不区分】
 *   「AI 还没判完」和「已经排队等人审了」两种状态。
 *   而且业务表的 pending 记录【不一定都需要人工审】
 *   （比如 AI 判定服务不可用时的记录，业务上是「不放行」而不是「等人审」）。
 *   独立一张 audit 表 = 「谁在等人工审」这件事是【明确、可查询、可追溯】的。
 *
 * @param {string} bizType  checkin / objection
 * @param {string} bizId    业务对象 ID
 * @returns {Promise<object>} audit 行
 */
async function enqueueAudit(bizType, bizId) {
  if (!BIZ_TABLE[bizType]) {
    throw new BizError(ERR.PARAM, '不支持的审核类型：' + bizType);
  }

  /* ⚠️ 先查一次再插 —— 唯一键 uk_audit_pending 只能挡住并发插入，
   *   这里是挡住「重复调用」这种串行情况。 */
  const exist = await db.queryOne(
    `SELECT * FROM audit WHERE biz_type = ? AND biz_id = ? AND status = 'pending' LIMIT 1`,
    [bizType, bizId]
  );
  if (exist) return exist;

  const id = newId('aud');
  try {
    await db.execute(
      `INSERT INTO audit (id, biz_type, biz_id, status, review_note, pending_key, reviewer, reviewer_name)
       VALUES (?, ?, ?, 'pending', '', ?, ?, ?)`,
      [id, bizType, bizId, bizId, REVIEWER_ID, REVIEWER_NAME]
    );
  } catch (e) {
    /* 并发插入时唯一键会拦下来 —— 查一下返回已有的那条 */
    const again = await db.queryOne(
      `SELECT * FROM audit WHERE biz_type = ? AND biz_id = ? AND status = 'pending' LIMIT 1`,
      [bizType, bizId]
    );
    if (again) return again;
    throw e;
  }

  const row = await db.queryOne('SELECT * FROM audit WHERE id = ?', [id]);
  logger.info('网页后台：加入待审队列', { bizType, bizId, auditId: id });
  return row;
}

/**
 * 待审列表
 *
 * ⚠️ 2026-12-07：支持【筛选】和【排序】
 *   筛选：bizType（业务类型）/ reason（审核原因）
 *   排序：oldest（最久没处理，默认）/ newest（最新优先）
 *
 * 【为什么 reason 筛选放在 SQL 里做不到，改在 JS 里做】
 *   「审核原因」是从业务内容推出来的（见证席有没有判作弊、
 *   AI 有没有给结论），不是 audit 表上的一个字段 ——
 *   硬要在 SQL 里做，得 JOIN 好几张表再套一层 CASE WHEN，
 *   写出来又长又难懂，而且原因判定规则一改 SQL 就得跟着改。
 *   —— 所以先把 pending 的全量拉出来（上限 200 条，够用），
 *      在 JS 里过滤 + 排序。
 *
 * @param {object} p
 * @param {string} p.bizType  '' = 全部
 * @param {string} p.reason   '' = 全部
 * @param {string} p.sort     'oldest' | 'newest'
 * @param {number} p.limit
 * @param {number} p.offset
 * @returns {Promise<{total:number, list:Array}>}
 */
async function listPending(p) {
  const opt = p || {};
  const bizType = String(opt.bizType || '');
  const reason = String(opt.reason || '');
  const sort = String(opt.sort || 'oldest');
  const limit = Math.max(1, Math.min(200, Number(opt.limit) || 50));
  const offset = Math.max(0, Number(opt.offset) || 0);

  /* ⚠️ 2026-12-07：先把异议归并到「单条打卡」下并补入队
   *   —— 审核单元是事件（打卡），不是每个异议人。
   *   失败不影响列表（补扫是尽力而为）。 */
  await safeSyncObjectionAudits();

  /* ⚠️ 业务类型筛选改在 JS 层做 ——
   *   「异议」现在是挂在打卡行下面的（audit.biz_type 仍是 checkin），
   *   SQL 里分不出来，要看内容算出的 reason。 */
  const where = [`a.status = 'pending'`];
  const params = [];
  const whereSql = 'WHERE ' + where.join(' AND ');

  const totalRow = await db.queryOne(
    `SELECT COUNT(*) AS n FROM audit a ${whereSql}`,
    params
  );

  /* ⚠️ 一次拉 200 条 —— 审核原因要靠业务内容算，
   *   没法在 SQL 里筛（见函数头注释）。
   *   超过 200 条待审的情况在当前规模下不会发生。 */
  const rows = await db.query(
    `SELECT a.* FROM audit a ${whereSql}
      ORDER BY a.created_at ASC
      LIMIT 200`,
    params
  );

  let list = [];
  for (const a of rows || []) {
    list.push(await decorateAudit(a));
  }

  /* ---- 按业务类型过滤（JS 层）----
   *   objection = 有人提了异议的（事件聚合行 + 老的单条异议行）
   *   checkin   = 纯打卡材料（AI 拿不准 / 见证席存疑等，没有异议） */
  if (bizType === 'objection') {
    list = list.filter(function (it) { return it.reason === 'objection'; });
  } else if (bizType === 'checkin') {
    list = list.filter(function (it) { return it.reason !== 'objection'; });
  }

  /* ---- 按审核原因过滤（JS 层）---- */
  if (reason) {
    list = list.filter(function (it) { return it.reason === reason; });
  }

  /* ---- 排序 ---- */
  if (sort === 'newest') {
    list.reverse();
  } else if (sort === 'oldest') {
    /* 默认就是最久没处理的在前 —— created_at ASC 已经排好了，
     * 这里不用再动。 */
  } else if (sort === 'reason') {
    /* 按原因分组：异议优先（用户主动提的，最该先看） */
    const ORDER = ['objection', 'cheat', 'doubt', 'aiError', 'manual'];
    list.sort(function (x, y) {
      const xi = ORDER.indexOf(x.reason);
      const yi = ORDER.indexOf(y.reason);
      return (xi < 0 ? 99 : xi) - (yi < 0 ? 99 : yi);
    });
  }

  const total = list.length;
  const page = list.slice(offset, offset + limit);

  return { total: total, list: page, allTotal: Number(totalRow ? totalRow.n : 0) };
}

/**
 * 审核历史
 *
 * @param {object} p
 * @param {string} p.bizType  '' = 全部
 * @param {string} p.bizId    '' = 全部
 * @param {number} p.limit
 * @param {number} p.offset
 */
async function listHistory(p) {
  const opt = p || {};
  const bizType = String(opt.bizType || '');
  const bizId = String(opt.bizId || '');
  const limit = Math.max(1, Math.min(200, Number(opt.limit) || 50));
  const offset = Math.max(0, Number(opt.offset) || 0);

  const where = [`a.status <> 'pending'`];
  const params = [];
  if (bizType && BIZ_TABLE[bizType]) {
    where.push('a.biz_type = ?');
    params.push(bizType);
  }
  if (bizId) {
    where.push('a.biz_id = ?');
    params.push(bizId);
  }
  const whereSql = 'WHERE ' + where.join(' AND ');

  const totalRow = await db.queryOne(
    `SELECT COUNT(*) AS n FROM audit a ${whereSql}`,
    params
  );
  const rows = await db.query(
    `SELECT a.* FROM audit a ${whereSql}
      ORDER BY a.reviewed_at DESC, a.id DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  const list = [];
  for (const a of rows || []) {
    list.push(await decorateAudit(a));
  }
  return { total: Number(totalRow ? totalRow.n : 0), list: list };
}

/**
 * 审核详情（含业务内容 + 该对象的历史记录）
 *
 * @param {string} auditId
 */
async function getAuditDetail(auditId) {
  const a = await db.queryOne('SELECT * FROM audit WHERE id = ?', [auditId]);
  if (!a) throw new BizError(ERR.NOT_FOUND, '审核记录不存在');

  const detail = await decorateAudit(a);

  /* 附上这个业务对象的全部审核历史 */
  const history = await db.query(
    `SELECT * FROM audit WHERE biz_type = ? AND biz_id = ? ORDER BY created_at DESC`,
    [a.biz_type, a.biz_id]
  );
  detail.history = (history || []).map(function (h) {
    return {
      id: h.id,
      status: h.status,
      statusText: h.status === 'approved' ? '通过' : (h.status === 'rejected' ? '驳回' : '待审'),
      reviewNote: h.review_note,
      /* ---- 审核人 ID + 姓名（2026-12-07 新增）---- */
      reviewer: h.reviewer,
      reviewerName: h.reviewer_name || (h.reviewer === REVIEWER_ID ? REVIEWER_NAME : h.reviewer),
      reviewedAt: h.reviewed_at,
      createdAt: h.created_at,
    };
  });

  return detail;
}

/**
 * 审核详情的数据组装（把业务内容拼上去）
 *
 * @param {object} a audit 行
 */
async function decorateAudit(a) {
  const base = {
    id: a.id,
    bizType: a.biz_type,
    bizTypeText: BIZ_TYPES[a.biz_type] || a.biz_type,
    bizId: a.biz_id,
    status: a.status,
    statusText: a.status === 'pending' ? '待审'
      : (a.status === 'approved' ? '通过' : '驳回'),
    reviewNote: a.review_note,
    /* ---- 审核人：ID + 姓名（2026-12-07 新增）---- */
    reviewer: a.reviewer,
    reviewerName: a.reviewer_name || (a.reviewer === REVIEWER_ID ? REVIEWER_NAME : a.reviewer),
    reviewedAt: a.reviewed_at,
    createdAt: a.created_at,
    content: null,
    /* ---- 审核原因（2026-12-07 新增）---- */
    reason: '',
    reasonText: '',
    /* ---- 列表要显示的关键字段（2026-12-07 新增）----
     * 审核员在列表上就要能判断「这条要不要现在处理」，
     * 不能点进详情才知道。 */
    summary: {
      userName: '',
      userId: '',
      checkedDays: 0,      /* 打卡天数 */
      periodDays: 0,       /* 周期天数 */
      depositAmount: 0,    /* 押金 */
      creditScore: 0,      /* 信用分 */
      flagTitle: '',
    },
  };

  if (a.biz_type === 'checkin') {
    base.content = await loadCheckinContent(a.biz_id);
  } else if (a.biz_type === 'objection') {
    base.content = await loadObjectionContent(a.biz_id);
  }

  const c = base.content;
  if (c) {
    base.summary = {
      userName: c.userNickname || '',
      userId: c.userId || '',
      checkedDays: Number(c.checkedDays) || 0,
      periodDays: Number(c.periodDays) || 0,
      depositAmount: Number(c.depositAmount) || 0,
      creditScore: Number(c.creditScore) || 0,
      flagTitle: c.flagTitle || '',
    };
    base.reason = c.reason || '';
    base.reasonText = c.reasonText || '';
  }

  base.resultText = await buildAuditResultText(a, c);
  return base;
}

/**
 * 审核结果一句话（列表用）：通过 / 扣押金 / 退押金 / 造假 等
 */
async function buildAuditResultText(a, content) {
  if (!a || a.status === 'pending') return '';
  if (a.status === 'approved') return '通过 · 无押金变动';

  const note = String(a.review_note || '');
  const parts = [];
  if (note.indexOf('造假') >= 0) parts.push('造假');
  else if (note.indexOf('不合规') >= 0) parts.push('不合规');

  const flagId = content && content.flagId ? content.flagId : '';
  if (flagId) {
    const f = await db.queryOne(
      'SELECT lost_amount, deposit_paid, deposit_status FROM flag WHERE id = ?',
      [flagId]
    );
    const ref = await db.queryOne(
      'SELECT COALESCE(SUM(refund_amount), 0) AS s FROM pay_order WHERE flag_id = ?',
      [flagId]
    );
    const lost = Number(f && f.lost_amount) || 0;
    const refunded = Number(ref && ref.s) || 0;
    if (lost > 0) parts.push('扣 ¥' + lost.toFixed(2));
    if (refunded > 0) parts.push('退 ¥' + refunded.toFixed(2));
    if (!lost && !refunded && Number(f && f.deposit_paid) > 0
        && (f.deposit_status === 'paid' || f.deposit_status === 'paying')) {
      parts.push('押金仍在持');
    }
  }

  if (!parts.length) return '不通过';
  return '不通过 · ' + parts.join(' · ');
}

/**
 * 打卡材料的内容（含照片 URL）
 */
async function loadCheckinContent(checkinId) {
  const ck = await db.queryOne(
    `SELECT c.*, f.title AS flag_title, f.user_id AS flag_user_id,
            f.checked_days AS flag_checked_days, f.period_days AS flag_period_days,
            f.deposit_amount AS flag_deposit_amount,
            f.deposit_paid AS flag_deposit_paid,
            f.deposit_status AS flag_deposit_status,
            u.nickname AS user_nickname, u.avatar_url, u.credit_score AS user_credit_score
       FROM checkin c
       JOIN flag f ON f.id = c.flag_id
       JOIN \`user\` u ON u.id = c.user_id
      WHERE c.id = ?`,
    [checkinId]
  );
  if (!ck) return null;

  const photos = await db.query(
    'SELECT id, slot, photo_url FROM checkin_photo WHERE checkin_id = ? ORDER BY slot ASC',
    [checkinId]
  );

  /* ---- 审核原因（2026-12-07 新增）----
   * 打卡材料本身没有「异议」属性，
   * 原因只有两种可能：
   *   ① 这个局有见证席判了作弊 / 存疑 → 那一票要人确认
   *   ② 模型判定拿不准 → AI 判定错误，人来看一眼
   */
  let reasonInfo = await classifyCheckinReason(ck.flag_id, ck.ai_verdict, ck.ai_reason);

  /* ---- 2026-12-07：以【这条打卡】为单元聚合异议 ----
   * 有人对这条打卡提了异议 → 审核原因就是「异议」（最该先看），
   * 同时把所有异议人、理由、留言、见证席判定都带上。 */
  const event = await loadEventObjections(ck);
  if (event && event.total > 0) {
    reasonInfo = { reason: 'objection', reasonText: AUDIT_REASONS.objection };
  }

  return {
    kind: 'checkin',
    /* 有异议，或者见证席判了作弊/存疑 → 都是「事件」 */
    event: event || null,
    checkinId: ck.id,
    flagId: ck.flag_id,
    flagTitle: ck.flag_title,
    userId: ck.user_id,
    userNickname: ck.user_nickname,
    userAvatar: ck.avatar_url || '',
    /* ---- 列表要显示的字段（2026-12-07 新增）---- */
    creditScore: Number(ck.user_credit_score) || 0,
    depositAmount: Number(ck.flag_deposit_amount) || 0,
    depositPaid: Number(ck.flag_deposit_paid) || 0,
    depositStatus: ck.flag_deposit_status || 'none',
    depositStatusText: DEPOSIT_STATUS_TEXT[ck.flag_deposit_status] || ck.flag_deposit_status || '',
    checkedDays: Number(ck.flag_checked_days) || 0,
    periodDays: Number(ck.flag_period_days) || 0,
    /* ---- 审核原因 ---- */
    reason: reasonInfo.reason,
    reasonText: reasonInfo.reasonText,
    dayIndex: Number(ck.day_index),
    checkDate: ck.check_date,
    weight: Number(ck.weight),
    handwrite: ck.handwrite,
    randomWord: ck.random_word,
    note: ck.note,
    photoUrl: ck.photo_url,
    photoOcr: ck.photo_ocr,
    extraPhotos: (photos || []).map(function (p) {
      return { id: p.id, slot: Number(p.slot), url: p.photo_url };
    }),
    isMakeup: Number(ck.is_makeup) === 1,
    isNodeDay: Number(ck.is_node_day) === 1,
    bizStatus: ck.status,
    bizStatusText: ck.status === 'ok' ? '已通过'
      : (ck.status === 'rejected' ? '已驳回' : '待审'),
    aiVerdict: ck.ai_verdict,
    aiScore: ck.ai_score === null ? null : Number(ck.ai_score),
    aiReason: ck.ai_reason,
    /* ⚠️ 提交时间 = 打卡记录创建时间（不是审核入队时间）——
     *   审核员要知道「这条是什么时候提交的」。 */
    submittedAt: ck.created_at,
  };
}

/* ---------------------------------------------------------------------------
 * 事件（单条打卡）聚合：异议人 / 理由 / 留言 / 见证席判定
 * ---------------------------------------------------------------------------
 * 【审核单元 = 事件 = 单条打卡】
 *   多条异议指向同一条打卡 → 在同一行聚合展示：
 *     · 各类异议理由有多少人
 *     · 围观者几人、见证人几人
 *     · 每个人的理由 + 留言内容
 *   审核员看这一条打卡的照片，判一次。
 * ------------------------------------------------------------------------- */

const OBJECTION_REASON_TEXT = {
  weight_fake: '体重造假',
  photo_fake: '照片造假',
  identity_fake: '身份造假',
  other: '其他',
};

/** 这几类理由属于「造假」，其余（other）按「不合规」建议 */
const FAKE_REASON_CODES = ['weight_fake', 'photo_fake', 'identity_fake'];

/**
 * 读取某条打卡下的全部异议并聚合
 * @param {object} ck checkin 行（需含 id / flag_id / day_index / is_node_day / flag_period_days）
 * @returns {Promise<object|null>}
 */
async function loadEventObjections(ck) {
  const rows = await db.query(
    `SELECT o.id, o.user_id, o.type, o.reason_code, o.content, o.evidence_url,
            o.status, o.created_at, u.nickname AS nickname
       FROM objection o
       JOIN \`user\` u ON u.id = o.user_id
      WHERE o.checkin_id = ?
      ORDER BY o.created_at ASC`,
    [ck.id]
  );
  const list = (rows || []).filter(function (o) { return o.status !== 'withdrawn'; });

  const wits = await db.query(
    `SELECT user_id FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
    [ck.flag_id]
  );
  const witSet = {};
  (wits || []).forEach(function (w) { witSet[w.user_id] = true; });

  const items = list.map(function (o) {
    const role = witSet[o.user_id] ? 'witness' : 'supervisor';
    return {
      id: o.id,
      userId: o.user_id,
      nickname: o.nickname || '',
      role: role,
      roleText: role === 'witness' ? '见证人' : '围观者',
      type: o.type,
      typeText: o.type === 'doubt' ? '质疑' : '举报',
      reasonCode: o.reason_code,
      reasonText: OBJECTION_REASON_TEXT[o.reason_code] || o.reason_code,
      content: o.content || '',
      evidenceUrl: o.evidence_url || '',
      status: o.status,
      createdAt: o.created_at,
    };
  });

  /* ---- 聚合：按理由 / 按类型 / 按身份，【按人去重】----
   * 同一个人对同一条打卡提了两条异议，算一个人（计分也按人算一次）。 */
  function countUsers(pick) {
    const map = {};
    items.forEach(function (it) {
      const k = pick(it);
      if (!map[k]) map[k] = {};
      map[k][it.userId] = true;
    });
    const out = {};
    Object.keys(map).forEach(function (k) { out[k] = Object.keys(map[k]).length; });
    return out;
  }
  const byReasonMap = countUsers(function (it) { return it.reasonCode; });
  const byTypeMap = countUsers(function (it) { return it.type; });
  const byRoleMap = countUsers(function (it) { return it.role; });
  const allUsers = {};
  items.forEach(function (it) { allUsers[it.userId] = true; });

  const byReason = Object.keys(byReasonMap).map(function (code) {
    return { code: code, text: OBJECTION_REASON_TEXT[code] || code, count: byReasonMap[code] };
  }).sort(function (a, b) { return b.count - a.count; });

  /* ---- 建议性质：造假类理由的人数 ≥ 其它 → 建议「造假」，否则「不合规」 ---- */
  let fakeN = 0;
  let otherN = 0;
  byReason.forEach(function (r) {
    if (FAKE_REASON_CODES.indexOf(r.code) >= 0) fakeN += r.count; else otherN += r.count;
  });
  let suggestedNature = fakeN >= otherN ? 'cheat' : 'invalid';

  /* ---- 见证席对该节点的判定（只有节点日才有）---- */
  let witnessVerdicts = [];
  if (Number(ck.is_node_day) === 1) {
    const node = R.nodeIndexOf(Number(ck.flag_period_days) || 0, Number(ck.day_index));
    if (node > 0) {
      const vs = await db.query(
        `SELECT v.witness_id, v.decision, u.nickname AS nickname
           FROM verdict v JOIN \`user\` u ON u.id = v.witness_id
          WHERE v.flag_id = ? AND v.node_index = ? AND v.decision IS NOT NULL`,
        [ck.flag_id, node]
      );
      const dtext = { pass: '通过', cheat: '作弊', doubt: '存疑' };
      witnessVerdicts = (vs || []).map(function (v) {
        return {
          userId: v.witness_id,
          nickname: v.nickname || '',
          decision: v.decision,
          decisionText: dtext[v.decision] || v.decision,
        };
      });
    }
  }

  /* ---- 2026-12-07：见证席判「作弊 / 存疑」也会把这条打卡送进人工复核 ----
   *   没有任何异议、也没有人判作弊/存疑 → 这条打卡不是「事件」，返回 null。
   *   只有见证席判定（没有异议）→ 也是事件，只是「异议人数」是 0。 */
  const flaggedByWitness = witnessVerdicts.some(function (v) {
    return v.decision === 'cheat' || v.decision === 'doubt';
  });
  if (!list.length && !flaggedByWitness) return null;
  if (!list.length) {
    /* 没有异议 → 性质建议只看见证席：有人判作弊 → 造假；只有存疑 → 不合规 */
    suggestedNature = witnessVerdicts.some(function (v) { return v.decision === 'cheat'; })
      ? 'cheat' : 'invalid';
  }

  return {
    flaggedByWitness: flaggedByWitness,
    total: Object.keys(allUsers).length,
    pendingCount: items.filter(function (it) { return it.status === 'pending'; }).length,
    byReason: byReason,
    byType: { doubt: byTypeMap.doubt || 0, report: byTypeMap.report || 0 },
    byRole: { supervisor: byRoleMap.supervisor || 0, witness: byRoleMap.witness || 0 },
    suggestedNature: suggestedNature,
    items: items,
    witnessVerdicts: witnessVerdicts,
  };
}

/**
 * 打卡材料的审核原因分类
 *
 * 【判定顺序】
 *   ① 这个局有见证席判了作弊  → 作弊
 *   ② 这个局有见证席判了存疑  → 存疑
 *   ③ AI 判定有具体问题      → AI 判定错误
 *   ④ 兜底                  → 人工复核
 *
 * @param {string} flagId
 * @param {string} aiVerdict
 * @param {string} aiReason
 */
async function classifyCheckinReason(flagId, aiVerdict, aiReason) {
  const verdicts = await db.query(
    `SELECT decision, COUNT(*) AS n
       FROM verdict WHERE flag_id = ? AND decision IS NOT NULL
      GROUP BY decision`,
    [flagId]
  );
  const map = {};
  (verdicts || []).forEach(function (v) { map[v.decision] = Number(v.n) || 0; });

  if (map.cheat > 0) {
    return { reason: 'cheat', reasonText: AUDIT_REASONS.cheat };
  }
  if (map.doubt > 0) {
    return { reason: 'doubt', reasonText: AUDIT_REASONS.doubt };
  }

  /* AI 判定有过明确结论（不是空的）→ 说明是模型判出来的问题 */
  if (aiVerdict || aiReason) {
    return { reason: 'aiError', reasonText: AUDIT_REASONS.aiError };
  }

  return { reason: 'manual', reasonText: AUDIT_REASONS.manual };
}

/**
 * 异议的内容
 */
async function loadObjectionContent(objectionId) {
  const o = await db.queryOne(
    `SELECT o.*, f.title AS flag_title, f.user_id AS flag_user_id,
            f.checked_days AS flag_checked_days, f.period_days AS flag_period_days,
            f.deposit_amount AS flag_deposit_amount,
            f.deposit_paid AS flag_deposit_paid,
            f.deposit_status AS flag_deposit_status,
            u.nickname AS user_nickname, u.avatar_url, u.credit_score AS user_credit_score
       FROM objection o
       JOIN flag f ON f.id = o.flag_id
       JOIN \`user\` u ON u.id = o.user_id
      WHERE o.id = ?`,
    [objectionId]
  );
  if (!o) return null;

  const reasonMap = {
    weight_fake: '体重造假',
    photo_fake: '照片造假',
    identity_fake: '身份造假',
    other: '其他',
  };

  /* ⚠️ 2026-12-07：【提交人是谁】跟【被异议的人是谁】是两回事
   *   o.user_id 是【提出异议的人】（可能是监督席，不是发起人）。
   *   列表上「用户名」要显示【被审的那个局的主人】——
   *   审核员处理的是「这个人的局被人提异议」，不是「这个人提了异议」。
   *   所以这里额外查一下局主人的昵称和信用分。 */
  const owner = await db.queryOne(
    `SELECT u.nickname, u.credit_score, u.avatar_url
       FROM \`user\` u WHERE u.id = ?`,
    [o.flag_user_id]
  );

  return {
    kind: 'objection',
    objectionId: o.id,
    flagId: o.flag_id,
    flagTitle: o.flag_title,
    /* ---- 提出异议的人 ---- */
    userId: o.user_id,
    userNickname: o.user_nickname,
    userAvatar: o.avatar_url || '',
    /* ---- 被异议的局的主人（列表上显示的是这个）---- */
    ownerId: o.flag_user_id,
    ownerName: owner ? (owner.nickname || '') : '',
    ownerAvatar: owner ? (owner.avatar_url || '') : '',
    /* ---- 列表要显示的字段（2026-12-07 新增）---- */
    creditScore: Number(owner ? owner.credit_score : 0) || 0,
    depositAmount: Number(o.flag_deposit_amount) || 0,
    depositPaid: Number(o.flag_deposit_paid) || 0,
    depositStatus: o.flag_deposit_status || 'none',
    depositStatusText: DEPOSIT_STATUS_TEXT[o.flag_deposit_status] || o.flag_deposit_status || '',
    checkedDays: Number(o.flag_checked_days) || 0,
    periodDays: Number(o.flag_period_days) || 0,
    /* ---- 审核原因：异议 ---- */
    reason: 'objection',
    reasonText: AUDIT_REASONS.objection,
    type: o.type,
    typeText: o.type === 'doubt' ? '质疑' : '举报',
    reasonCode: o.reason_code,
    reasonTextDetail: reasonMap[o.reason_code] || o.reason_code,
    content: o.content,
    evidenceUrl: o.evidence_url,
    bizStatus: o.status,
    bizStatusText: o.status === 'upheld' ? '异议成立'
      : (o.status === 'rejected' ? '异议不成立'
        : (o.status === 'withdrawn' ? '已撤回' : '待核实')),
    handledAt: o.handled_at,
    handleNote: o.handle_note,
    /* ⚠️ 2026-12-07：【提出异议的时间】——
     *   审核详情里要能看到「他是什么时候提的」，
     *   跟【审核时间】（reviewed_at）是两个时间，不能混。 */
    objectionRaisedAt: o.created_at,
    submittedAt: o.created_at,
  };
}

/**
 * 审核：把某条待审记录处理掉
 *
 * @param {object} p
 * @param {string} p.auditId
 * @param {string} p.action   'approve' | 'reject'
 * @param {string} p.note     备注（驳回时回写小程序）
 * @returns {Promise<object>}
 */
async function review(p) {
  const auditId = String((p && p.auditId) || '');
  const action = String((p && p.action) || '');
  const note = String((p && p.note) || '').slice(0, 300);

  if (!auditId) throw new BizError(ERR.PARAM, '缺少审核记录 ID');
  if (action !== 'approve' && action !== 'reject') {
    throw new BizError(ERR.PARAM, '审核动作只能是 approve 或 reject');
  }

  const a = await db.queryOne('SELECT * FROM audit WHERE id = ?', [auditId]);
  if (!a) throw new BizError(ERR.NOT_FOUND, '审核记录不存在');
  if (a.status !== 'pending') {
    throw new BizError(ERR.CONFLICT, '这条已经审过了');
  }

  const approved = action === 'approve';

  /* ---- 2026-12-07：事件审核（这条打卡下有待处理的异议）----
   *   审核单元是「单条打卡」：一次判定同时处理它名下的所有异议。 */
  if (a.biz_type === 'checkin') {
    /* 打卡已经是「通过」状态 → 一定是事件审核（有异议，或见证席判了作弊/存疑）；
     * 还是 pending 的 → 老口径（AI 拿不准的打卡材料）。 */
    const ckRow = await db.queryOne('SELECT status FROM checkin WHERE id = ?', [a.biz_id]);
    if (ckRow && ckRow.status === 'ok') {
      return reviewEvent(a, approved, p || {}, note);
    }
  }

  /* ⚠️【先改业务表，再改 audit 表】
     顺序不能反 —— 业务表是「事实」，audit 表是「记录」。
     反过来的话，业务失败了却留下「已审核」的假记录。 */
  if (a.biz_type === 'checkin') {
    await applyCheckinReview(a.biz_id, approved, note);
  } else if (a.biz_type === 'objection') {
    await applyObjectionReview(a.biz_id, approved, note);
  } else {
    throw new BizError(ERR.PARAM, '不支持的审核类型：' + a.biz_type);
  }

  /* ---- 业务表改完了，标记 audit 已审 ---- */
  await db.execute(
    `UPDATE audit
        SET status = ?, review_note = ?, pending_key = NULL,
            reviewer = ?, reviewer_name = ?, reviewed_at = NOW(), updated_at = NOW()
      WHERE id = ? AND status = 'pending'`,
    [approved ? 'approved' : 'rejected', note, REVIEWER_ID, REVIEWER_NAME, auditId]
  );

  logger.info('网页后台：完成审核', {
    auditId, bizType: a.biz_type, bizId: a.biz_id,
    action: approved ? 'approve' : 'reject',
  });

  return { auditId: auditId, status: approved ? 'approved' : 'rejected' };
}

/* ===========================================================================
 * 事件审核（2026-12-07）
 * ---------------------------------------------------------------------------
 * 审核单元 = 单条打卡。审核员看打卡照片，判一次：
 *
 *   通过（打卡无异常）
 *     · 这条打卡下的异议全部标记「不成立」，FLAG 正常继续
 *     · 按原规则计分：异议人 -8（围观者 supervisor_reject / 见证人 witness_false）
 *     · 通知：打卡用户 + 所有异议人 + 见证人
 *
 *   不通过（打卡有问题）—— 再选性质：
 *     · 造假（cheat）  ：作弊判负，信用分 -30，终止 FLAG
 *     · 不合规（invalid）：终止 FLAG、判负，但不算作弊，信用分按普通失败扣
 *     · 异议全部标记「成立」，按原规则计分：
 *         围观者 +1 / 举报的见证人 +3 / 判「通过」的见证人 -5
 *     · 通知：同上
 * ========================================================================= */

/** 性质 → 中文 */
const NATURE_TEXT = { cheat: '造假', invalid: '不合规' };

/**
 * 算「谁该加/扣多少分」
 * @returns {Object} userId → { event, note }
 */
function buildCreditPlan(approved, objs, witSet, verdicts) {
  const plan = {};

  /* ① 异议人（按人去重；见证人身份的走见证席口径）*/
  objs.forEach(function (o) {
    if (plan[o.user_id]) return;
    const isWit = !!witSet[o.user_id];
    let event;
    if (approved) event = isWit ? 'witness_false' : 'supervisor_reject';
    else event = isWit ? 'witness_cheat' : 'supervisor_upheld';
    plan[o.user_id] = {
      event: event,
      note: approved ? '提出的异议经审核不成立' : '提出的异议经审核成立',
    };
  });

  /* ② 见证席对该节点的判定（只有节点日才有）—— 覆盖上面同一个人的异议口径 */
  (verdicts || []).forEach(function (v) {
    let event = null;
    if (approved) {
      if (v.decision === 'pass') event = 'witness_pass';
      else if (v.decision === 'cheat') event = 'witness_false';
    } else {
      if (v.decision === 'pass') event = 'witness_missed';
      else if (v.decision === 'cheat') event = 'witness_cheat';
    }
    if (event) {
      plan[v.witness_id] = {
        event: event,
        note: '节点判定「' + ({ pass: '通过', cheat: '作弊' }[v.decision]) + '」，经审核'
          + (approved ? '打卡无异常' : '打卡有问题'),
      };
    }
  });

  return plan;
}

/**
 * 给一个人入账信用分（带幂等：同一个人、同一局、同一事件、同一条打卡只入一次）
 * 走 src/services/witnessCredit —— 同时写入进 App 到账卡队列。
 * @returns {Promise<number|null>} 实际入账分值；已入过账 / 用户不存在 → null
 */
async function grantEventCredit(userId, flagId, event, checkinId, note) {
  const witnessCredit = require('../src/services/witnessCredit');
  const r = await witnessCredit.grantEventCredit(userId, flagId, event, checkinId, note);
  return r ? r.delta : null;
}

async function pushNotification(userId, type, title, content, flagId) {
  await db.execute(
    `INSERT INTO notification (id, user_id, type, title, content, flag_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [newId('ntf'), userId, type, String(title).slice(0, 100), String(content).slice(0, 300), flagId]
  );
}

/**
 * 事件审核主流程
 * @param {object} a        audit 行（biz_type='checkin'）
 * @param {boolean} approved
 * @param {object} p        review 入参（含 nature）
 * @param {string} note
 */
async function reviewEvent(a, approved, p, note) {
  const ck = await db.queryOne('SELECT * FROM checkin WHERE id = ?', [a.biz_id]);
  if (!ck) throw new BizError(ERR.NOT_FOUND, '打卡记录不存在');
  const flag = await db.queryOne('SELECT * FROM flag WHERE id = ?', [ck.flag_id]);
  if (!flag) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  const objs = await db.query(
    `SELECT * FROM objection WHERE checkin_id = ? AND status = 'pending' ORDER BY created_at ASC`,
    [ck.id]
  );

  /* ---- 不通过 → 性质（造假 / 不合规）：没传就用系统建议 ---- */
  let nature = '';
  if (!approved) {
    nature = String((p && p.nature) || '');
    if (nature !== 'cheat' && nature !== 'invalid') {
      const ev = await loadEventObjections(Object.assign({}, ck, { flag_period_days: flag.period_days }));
      nature = ev ? ev.suggestedNature : 'cheat';
    }
  }

  /* ---- ① 先「占坑」：把 audit 从待审改成已审（条件更新 = 幂等锁）----
   *   后面要计分、发通知、终止 FLAG，任何一步重复执行都有副作用，
   *   所以先抢到这条审核的处理权。 */
  const finalNote = ((!approved ? '【判定：' + NATURE_TEXT[nature] + '】' : '') + note).slice(0, 300);
  const claim = await db.execute(
    `UPDATE audit
        SET status = ?, review_note = ?, pending_key = NULL,
            reviewer = ?, reviewer_name = ?, reviewed_at = NOW(), updated_at = NOW()
      WHERE id = ? AND status = 'pending'`,
    [approved ? 'approved' : 'rejected', finalNote, REVIEWER_ID, REVIEWER_NAME, a.id]
  );
  if (claim && Number(claim.affectedRows) === 0) {
    throw new BizError(ERR.CONFLICT, '这条已经审过了');
  }

  const ended = ['success', 'failed', 'cancelled'].includes(flag.status);
  let terminated = false;
  let settleInfo = null;
  let flippedCheckin = false;

  /* ---- ② 不通过：先终止 FLAG（最容易出错的一步放前面，出错可整体回滚）---- */
  if (!approved && !ended) {
    try {
      if (ck.status === 'ok') {
        await flagService.applyVerdict({
          checkinId: ck.id,
          flagId: ck.flag_id,
          day: ck.day_index,
          verdict: 'rejected',
          score: null,
          verdictText: '人工审核不通过',
          reason: finalNote || '人工审核不通过',
        });
        const f2 = await db.queryOne('SELECT checked_days FROM flag WHERE id = ?', [ck.flag_id]);
        const cd = Math.max(0, (Number(f2 ? f2.checked_days : 0) || 0) - 1);
        await db.execute('UPDATE flag SET checked_days = ? WHERE id = ?', [cd, ck.flag_id]);
        flippedCheckin = true;
      }
      settleInfo = await flagService.settleFlag(
        ck.flag_id,
        nature === 'cheat' ? { cheatEstablished: true } : { forceInvalid: true }
      );
      terminated = !(settleInfo && settleInfo.skipped);
    } catch (e) {
      /* 回滚：打卡改回通过、天数加回、audit 改回待审，让审核员重试 */
      logger.error('事件审核：终止 FLAG 失败，回滚', { auditId: a.id, err: e.message });
      if (flippedCheckin) {
        await db.execute(`UPDATE checkin SET status = 'ok', updated_at = NOW() WHERE id = ?`, [ck.id]);
        const f3 = await db.queryOne('SELECT checked_days FROM flag WHERE id = ?', [ck.flag_id]);
        await db.execute('UPDATE flag SET checked_days = ? WHERE id = ?',
          [(Number(f3 ? f3.checked_days : 0) || 0) + 1, ck.flag_id]);
      }
      await db.execute(
        `UPDATE audit SET status = 'pending', pending_key = ?, review_note = '',
                reviewed_at = NULL, updated_at = NOW() WHERE id = ?`,
        [a.biz_id, a.id]
      );
      throw e;
    }
  }

  /* ---- ②b 不通过，但这一局已经结算了 → 事后补扣（2026-12-07）----
   *   人工审核最多拦结算 24 小时；超时没处理会先按「没作弊」结算，
   *   这里审核员判了「不通过」就补扣：撤销结算时入账的分，改按作弊 -30 /
   *   普通失败扣，这一局改成失败。只执行一次（service 内部有幂等）。 */
  let postInfo = null;
  if (!approved && (flag.status === 'success' || flag.status === 'failed')) {
    try {
      postInfo = await postReview.applyPostSettleReject(flag.id, { nature: nature, checkinId: ck.id });
    } catch (e) {
      logger.error('事件审核：事后补扣失败', { auditId: a.id, flagId: flag.id, err: e.message });
    }
  }

  /* ---- ③ 异议逐条定性 ---- */
  await db.execute(
    `UPDATE objection
        SET status = ?, handled_at = NOW(), handle_note = ?
      WHERE checkin_id = ? AND status = 'pending'`,
    [approved ? 'rejected' : 'upheld', finalNote, ck.id]
  );

  /* ---- ④ 按原规则计分 ---- */
  const wits = await db.query(
    `SELECT fw.user_id, u.nickname FROM flag_witness fw
       JOIN \`user\` u ON u.id = fw.user_id
      WHERE fw.flag_id = ? AND fw.status = 'accepted'`,
    [ck.flag_id]
  );
  const witSet = {};
  (wits || []).forEach(function (w) { witSet[w.user_id] = true; });

  let verdicts = [];
  if (Number(ck.is_node_day) === 1) {
    const node = R.nodeIndexOf(Number(flag.period_days) || 0, Number(ck.day_index));
    if (node > 0) {
      verdicts = await db.query(
        `SELECT witness_id, decision FROM verdict
          WHERE flag_id = ? AND node_index = ? AND decision IS NOT NULL`,
        [ck.flag_id, node]
      );
    }
  }

  const plan = buildCreditPlan(approved, objs || [], witSet, verdicts || []);
  const deltas = {};
  const planIds = Object.keys(plan);
  for (let i = 0; i < planIds.length; i++) {
    const uid = planIds[i];
    if (uid === flag.user_id) continue;     /* 局主人不参与这类计分 */
    try {
      const d = await grantEventCredit(uid, ck.flag_id, plan[uid].event, ck.id, plan[uid].note);
      if (d !== null) deltas[uid] = d;
    } catch (e) {
      logger.error('事件审核：入账信用分失败', { userId: uid, err: e.message });
    }
  }

  /* ---- ⑤ 通知：打卡用户 + 所有异议人 + 见证人 ---- */
  const dayText = '第 ' + ck.day_index + ' 天';
  const title = flag.title || '这一局';
  const noteTail = note ? '备注：' + note : '';

  let ownerText;
  if (approved) {
    ownerText = '你' + dayText + '的打卡'
      + ((objs || []).length ? '被人提出异议' : '被见证人判为存疑/作弊')
      + '，平台已审核：打卡无异常，目标继续，你的信用分无变化。';
  } else if (terminated) {
    const od = settleInfo && Number.isFinite(Number(settleInfo.creditDelta)) ? Number(settleInfo.creditDelta) : null;
    ownerText = '平台审核认定你' + dayText + '的打卡' + (nature === 'cheat' ? '存在造假' : '不符合要求')
      + '，目标已终止并判负'
      + (od !== null ? '，你的信用分 ' + (od > 0 ? '+' : '') + od : '') + '。';
  } else if (postInfo && postInfo.applied) {
    ownerText = '平台审核认定你' + dayText + '的打卡' + (nature === 'cheat' ? '存在造假' : '不符合要求')
      + '，这一局已改判失败，你的信用分 ' + (postInfo.delta > 0 ? '+' : '') + postInfo.delta + '（已撤销结算时入账的分并重新计算）。';
  } else {
    ownerText = '平台审核认定你' + dayText + '的打卡' + (nature === 'cheat' ? '存在造假' : '不符合要求') + '。';
  }
  try {
    await pushNotification(
      flag.user_id, 'checkin_review',
      approved ? '打卡审核通过' : '打卡审核未通过',
      (ownerText + noteTail), ck.flag_id
    );
  } catch (e) {
    logger.error('事件审核：通知打卡用户失败', { err: e.message });
  }

  const recipients = {};
  (objs || []).forEach(function (o) { recipients[o.user_id] = true; });
  (wits || []).forEach(function (w) { recipients[w.user_id] = true; });
  delete recipients[flag.user_id];

  const rids = Object.keys(recipients);
  for (let i = 0; i < rids.length; i++) {
    const uid = rids[i];
    const d = deltas[uid];
    /* 2026-12-07 用户要求：作弊 / 异议的通知必须告知结果（+分 / -分），没分变化也要明说 */
    const deltaText = d
      ? '，你的信用分 ' + (d > 0 ? '+' : '') + d
      : '，你的信用分无变化';
    const body = approved
      ? '「' + title + '」' + dayText + '的打卡经平台审核：无异常，目标继续进行' + deltaText + '。'
      : '「' + title + '」' + dayText + '的打卡经平台审核：存在问题，该目标已终止'
        + (terminated ? '' : '（该局此前已结算）') + deltaText + '。';
    try {
      await pushNotification(
        uid, 'objection_result',
        (objs || []).length ? '异议审核结果' : '打卡审核结果',
        body + noteTail, ck.flag_id
      );
    } catch (e) {
      logger.error('事件审核：通知失败', { userId: uid, err: e.message });
    }
  }

  logger.info('网页后台：事件审核完成', {
    auditId: a.id, checkinId: ck.id, action: approved ? 'approve' : 'reject',
    nature: nature || null, objections: (objs || []).length,
    credited: Object.keys(deltas).length, terminated: terminated,
  });

  /* ---- ⑥ 审核出结果了 → 这一局如果在等它，现在就可以结算（不用等定时任务）---- */
  if (!terminated && flag.status === 'running') {
    await flagService.trySettleIfReady(flag.id);
  }

  return {
    auditId: a.id,
    status: approved ? 'approved' : 'rejected',
    nature: nature || null,
    terminated: terminated,
    objections: (objs || []).length,
    credited: deltas,
  };
}

/* ---------------------------------------------------------------------------
 * 异议 → 打卡 的归并与入队
 * ------------------------------------------------------------------------- */

/**
 * 给还没有 checkin_id 的老异议补上它指向的打卡
 * （口径：提交那一天的 day_index —— 跟「异议针对今天的物证」一致）
 */
async function linkObjectionsToCheckins() {
  const rows = await db.query(
    `SELECT o.id, o.flag_id, o.created_at, f.period_days, f.start_date
       FROM objection o JOIN flag f ON f.id = o.flag_id
      WHERE o.checkin_id IS NULL AND o.type = 'doubt'
      LIMIT 500`
  );
  let linked = 0;
  for (const o of rows || []) {
    const period = Number(o.period_days) || 0;
    if (!period || !o.start_date) continue;
    const day = R.dayIndexOf(period, String(o.start_date).slice(0, 10), new Date(o.created_at));
    if (day < 1 || day > period) continue;
    const ck = await db.queryOne(
      'SELECT id FROM checkin WHERE flag_id = ? AND day_index = ?',
      [o.flag_id, day]
    );
    if (!ck) continue;
    await db.execute('UPDATE objection SET checkin_id = ? WHERE id = ?', [ck.id, o.id]);
    linked++;
  }
  return linked;
}

/**
 * 把待处理异议归并到打卡并入队；关掉老的「单条异议」待审行
 */
async function syncObjectionAudits() {
  const linked = await linkObjectionsToCheckins();

  /* ---- 待处理异议所在的打卡 → 入队（一条打卡一行）---- */
  const pend = await db.query(
    `SELECT checkin_id FROM objection WHERE status = 'pending' AND checkin_id IS NOT NULL`
  );
  const seen = {};
  let enqueued = 0;
  for (const o of pend || []) {
    if (seen[o.checkin_id]) continue;
    seen[o.checkin_id] = true;
    const before = await db.queryOne(
      `SELECT id FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending' LIMIT 1`,
      [o.checkin_id]
    );
    if (before) continue;
    await auditQueue.enqueueCheckin(o.checkin_id);
    enqueued++;
  }

  /* ---- 见证席判「作弊 / 存疑」的节点打卡 → 转人工复核（补扫）----
   *   正常情况下判定那一刻就已入队（routes/witness.js），
   *   这里补的是「入队失败 / 上线前就存在」的。只看还在进行中的局，
   *   已经平台审核过的打卡不重复入队。 */
  const flagged = await db.query(
    `SELECT v.flag_id, v.node_index, f.period_days
       FROM verdict v JOIN flag f ON f.id = v.flag_id
      WHERE v.decision IN ('cheat','doubt')
        AND f.status IN ('prep','running','settling')`
  );
  const flaggedSeen = {};
  let verdictEnqueued = 0;
  for (const v of flagged || []) {
    const key = v.flag_id + '|' + v.node_index;
    if (flaggedSeen[key]) continue;
    flaggedSeen[key] = true;
    const period = R.PERIODS[Number(v.period_days)];
    const day = period ? period.nodeDays[Number(v.node_index) - 1] : 0;
    if (!day) continue;
    const ck = await db.queryOne(
      'SELECT id, status FROM checkin WHERE flag_id = ? AND day_index = ?',
      [v.flag_id, day]
    );
    if (!ck || ck.status !== 'ok') continue;
    if (await auditQueue.isCheckinReviewed(ck.id)) continue;
    const before = await db.queryOne(
      `SELECT id FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status = 'pending' LIMIT 1`,
      [ck.id]
    );
    if (before) continue;
    await auditQueue.enqueueCheckin(ck.id);
    verdictEnqueued++;
  }

  /* ---- 老的「单条异议」待审行：异议已经有归属打卡 → 并入事件，关掉旧行 ---- */
  const oldRows = await db.query(
    `SELECT id, biz_id FROM audit WHERE biz_type = 'objection' AND status = 'pending'`
  );
  let merged = 0;
  for (const r of oldRows || []) {
    const o = await db.queryOne('SELECT checkin_id FROM objection WHERE id = ?', [r.biz_id]);
    if (o && o.checkin_id) {
      await db.execute('DELETE FROM audit WHERE id = ?', [r.id]);
      merged++;
    }
  }

  return { linked: linked, enqueued: enqueued + verdictEnqueued, merged: merged };
}

/** 补扫失败不能拖垮列表 */
async function safeSyncObjectionAudits() {
  try {
    return await syncObjectionAudits();
  } catch (e) {
    logger.warn('网页后台：异议归并补扫失败', { err: e.message });
    return null;
  }
}

/**
 * 把审核结论应用到打卡记录
 *
 * ⚠️⚠️【必须走 flagService.applyVerdict，不能自己写 UPDATE】
 *   applyVerdict 是全项目【唯一】写 checkin.status='ok' 的地方，
 *   它带幂等保护：
 *     UPDATE ... WHERE id = ? AND status <> 'ok'
 *     affectedRows === 0 → 说明别人已经判过了 → 跳过重复计数
 *
 *   如果后台自己写 UPDATE checkin SET status='ok'：
 *     → 绕过了 applyVerdict 里的打卡天数 +1 / 连续天数重算
 *     → flag.checked_days 永远不加
 *     → 结算时按「打卡天数不够」判失败
 */
async function applyCheckinReview(checkinId, approved, note) {
  const ck = await db.queryOne('SELECT * FROM checkin WHERE id = ?', [checkinId]);
  if (!ck) throw new BizError(ERR.NOT_FOUND, '打卡记录不存在');

  if (ck.status === 'ok') {
    throw new BizError(ERR.CONFLICT, '这条打卡已经是「通过」了');
  }

  await flagService.applyVerdict({
    checkinId: ck.id,
    flagId: ck.flag_id,
    day: ck.day_index,
    verdict: approved ? 'ok' : 'rejected',
    score: null,
    verdictText: approved ? '人工审核通过' : '人工审核驳回',
    reason: note || (approved ? '人工审核通过' : '人工审核驳回'),
  });
}

/**
 * 把审核结论应用到异议
 *
 * ⚠️ 这里【不通知发起人】—— 站内通知的写入在 src/routes/social.js，
 *    后台不重写那套逻辑。需要通知时，在那里加一条就行。
 */
async function applyObjectionReview(objectionId, approved, note) {
  const o = await db.queryOne('SELECT * FROM objection WHERE id = ?', [objectionId]);
  if (!o) throw new BizError(ERR.NOT_FOUND, '异议记录不存在');
  if (o.status !== 'pending') {
    throw new BizError(ERR.CONFLICT, '这条异议已经处理过了');
  }

  await db.execute(
    `UPDATE objection
        SET status = ?, handled_at = NOW(), handle_note = ?
      WHERE id = ? AND status = 'pending'`,
    [approved ? 'upheld' : 'rejected', note, objectionId]
  );
}

/**
 * 审核总览（各状态各多少条）
 */
async function auditStats() {
  const rows = await db.query(
    `SELECT biz_type, status, COUNT(*) AS n
       FROM audit
      GROUP BY biz_type, status`
  );

  const out = {
    pending: 0,
    approved: 0,
    rejected: 0,
    pendingCheckin: 0,
    pendingObjection: 0,
  };
  (rows || []).forEach(function (r) {
    const n = Number(r.n);
    if (r.status === 'pending') {
      out.pending += n;
      if (r.biz_type === 'checkin') out.pendingCheckin += n;
      if (r.biz_type === 'objection') out.pendingObjection += n;
    } else if (r.status === 'approved') {
      out.approved += n;
    } else {
      out.rejected += n;
    }
  });

  /* ---- 2026-12-07：有异议的打卡事件算「异议」，不算「打卡材料」---- */
  try {
    const pendCk = await db.query(
      `SELECT biz_id FROM audit WHERE biz_type = 'checkin' AND status = 'pending'`
    );
    if (pendCk && pendCk.length) {
      const objs = await db.query(
        `SELECT checkin_id FROM objection WHERE status = 'pending' AND checkin_id IS NOT NULL`
      );
      const has = {};
      (objs || []).forEach(function (o) { has[o.checkin_id] = true; });
      pendCk.forEach(function (c) {
        if (has[c.biz_id]) {
          out.pendingCheckin = Math.max(0, out.pendingCheckin - 1);
          out.pendingObjection += 1;
        }
      });
    }
  } catch (e) {
    logger.warn('网页后台：统计异议事件失败', { err: e.message });
  }
  return out;
}

/**
 * 全库扫一遍，把「该审但还没入队」的记录补进待审队列
 *
 * 【为什么需要】
 *   audit 表是审核的「真相来源」，但打卡/异议入库时【不会自动入队】
 *   （业务代码不应该知道后台的存在）。
 *   所以要有个补偿动作，把漏掉的补上。
 *
 * 【扫什么】
 *   · 异议：status='pending'（归并到「单条打卡」事件）
 *   · 见证席判「作弊 / 存疑」的节点打卡（见 syncObjectionAudits）
 *
 * ⚠️ 2026-12-07 用户口径：「去掉后台打卡材料预审：后台不再设置打卡材料人工审定环节，
 *   材料问题交 AI 拦截 + 用户异议处理。」
 *   以前这里还会把【所有 status='pending' 的打卡】扫进待审队列（= 打卡材料预审），
 *   现在不再扫了：一条打卡只有被人提了异议、或被见证席判作弊/存疑，才会进人工审核。
 *   （返回值里的 checkinAdded 字段保留、恒为 0，是为了不破坏后台页面的读取。）
 *
 * @param {object} p
 * @param {number} p.limit 最多补多少条（防一次补太多卡住）
 */
async function resyncPending(p) {
  const opt = p || {};
  const limit = Math.max(1, Math.min(500, Number(opt.limit) || 200));

  const ckAdded = 0;

  /* ---- 异议：先归并到「单条打卡」下（事件审核）---- */
  const synced = await syncObjectionAudits();
  let objAdded = synced.enqueued;

  /* ---- 没有归属打卡的异议（举报类 / 找不到对应打卡）：保持老口径，一条一行 ---- */
  const objs = await db.query(
    `SELECT id, checkin_id FROM objection
      WHERE status = 'pending'
      ORDER BY created_at DESC
      LIMIT ${limit}`
  );
  for (const o of objs || []) {
    if (o.checkin_id) continue;
    const before = await db.queryOne(
      `SELECT id FROM audit WHERE biz_type='objection' AND biz_id=? AND status='pending' LIMIT 1`,
      [o.id]
    );
    if (before) continue;
    await enqueueAudit('objection', o.id);
    objAdded++;
  }

  logger.info('网页后台：重新扫描待审队列', { checkinAdded: ckAdded, objectionAdded: objAdded });
  return { checkinAdded: ckAdded, objectionAdded: objAdded };
}

/* ===========================================================================
 * 模块 2：内测账号管理
 * ========================================================================= */

/**
 * 批量建号（幂等）
 *
 * ⚠️【和 devtool 的关系】
 *   这一块直接【复用】devtool/service.js 的实现 —— 不重写一遍。
 *   devtool 里的建号逻辑已经处理好了「认领老账号 / 补齐档案行」这些细节。
 *
 * ⚠️【为什么可以依赖 devtool】
 *   devtool/ 是本项目内部工具目录，跟 admin/ 是平级的。
 *   两个后台共用同一套建号逻辑 —— 避免「两套建号逻辑越改越不一样」。
 *   （上线前如果删掉 devtool，把这里的调用换成 scripts/seed-test-users.js 即可，
 *     那是同一件事的脚本版本。）
 *
 * @param {object} p
 * @param {number} p.count
 * @param {number} p.startNo
 * @param {string} p.nicknameTpl
 * @param {number} p.creditScore
 * @param {number} p.flagsCreated
 * @param {number} p.depositDefault
 * @param {boolean} p.inPool
 */
async function initAccounts(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.initAccounts(p || {});
}

/**
 * 账号列表（复用 devtool 的实现）
 */
async function listAccounts() {
  const devtoolService = require('../devtool/service');
  return devtoolService.listAccounts();
}

/**
 * 改账号资料（昵称 / 签名 / 信用分）
 *
 * @param {string} accountId
 * @param {object} patch { nickname, bio, creditScore }
 */
async function updateAccount(accountId, patch) {
  const devtoolService = require('../devtool/service');
  return devtoolService.updateAccount(accountId, patch || {});
}

/**
 * 设账号头像（直接传 URL）
 *
 * ⚠️ avatarUrl 传空字符串 = 清空头像。
 */
async function setAccountAvatar(accountId, avatarUrl) {
  const devtoolService = require('../devtool/service');
  return devtoolService.setAccountAvatar(accountId, null, avatarUrl);
}

/* 差异化头像：picsum 固定 id 真图 + dicebear 多风格 + jsdelivr 插画 */
function buildDiverseAvatarPool() {
  const pool = [];
  const picIds = [
    10, 11, 15, 16, 19, 28, 29, 33, 37, 39, 48, 49, 54, 56, 57, 58, 64, 65, 76, 82,
    83, 91, 96, 101, 102, 111, 119, 120, 133, 137, 146, 157, 160, 169, 180, 183,
    193, 200, 201, 211, 219, 237, 238, 244, 259, 274, 287, 292, 306, 338,
  ];
  picIds.forEach(function (id) {
    pool.push('https://picsum.photos/id/' + id + '/400/400');
  });
  const styles = [
    'adventurer', 'lorelei', 'notionists', 'personas', 'avataaars', 'miniavs',
    'thumbs', 'shapes', 'bottts', 'fun-emoji', 'icons', 'pixel-art', 'croodles', 'micah',
  ];
  for (let i = 1; i <= 20; i++) {
    pool.push('https://api.dicebear.com/7.x/' + styles[i % styles.length] + '/png?seed=kuile' + i + '&size=400');
  }
  for (let i = 1; i <= 8; i++) {
    pool.push('https://cdn.jsdelivr.net/gh/alohe/avatars/png/memo_' + i + '.png');
  }
  return pool;
}
const DIVERSE_AVATAR_POOL = buildDiverseAvatarPool();

function downloadImageBuffer(url) {
  const https = require('https');
  const http = require('http');
  return new Promise(function (resolve, reject) {
    const lib = String(url).indexOf('https') === 0 ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'kuile-admin-avatar/1.0', Accept: 'image/*' },
      timeout: 15000,
      family: 4,
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return downloadImageBuffer(res.headers.location).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
    });
    req.on('error', reject);
    req.on('timeout', function () {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

/**
 * 内测账号头像打散：下载差异化图 → 上传 COS → 写回 avatar_url
 */
async function diversifyTestAvatars() {
  const cos = require('../src/services/cos');
  const users = await db.query(
    `SELECT id, nickname FROM \`user\` WHERE user_type = 'test' ORDER BY id ASC`
  );
  const pool = DIVERSE_AVATAR_POOL.slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = pool[i];
    pool[i] = pool[j];
    pool[j] = t;
  }

  let ok = 0;
  let fail = 0;
  const errors = [];
  for (let i = 0; i < (users || []).length; i++) {
    const u = users[i];
    const src = pool[i % pool.length];
    try {
      const buf = await downloadImageBuffer(src);
      if (!buf || buf.length < 800) throw new Error('图太小');
      const isPng = buf[0] === 0x89 && buf[1] === 0x50;
      const up = await cos.uploadAvatar(buf, isPng ? 'png' : 'jpg');
      const url = up && (up.url || up.cdnUrl || up.Location);
      if (!url) throw new Error('COS 无 URL');
      await db.execute('UPDATE `user` SET avatar_url = ? WHERE id = ?', [url, u.id]);
      ok++;
    } catch (e) {
      fail++;
      if (errors.length < 5) errors.push((u.nickname || u.id) + ': ' + e.message);
      logger.warn('打散头像失败', { userId: u.id, err: e.message });
    }
  }
  return { total: (users || []).length, ok: ok, fail: fail, errors: errors };
}

/**
 * 建一个局（复用 devtool 的实现）
 */
async function createFlag(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.createTestFlag(p || {});
}

/**
 * 结束筹备期（复用 devtool 的实现）
 *
 * ⚠️ 2026-12-07 新增
 *   用户要求：「刚建好的局应该有 24 小时筹备期，增加一个结束筹备的按钮」。
 *   —— 跟真实用户一样：建局后先落在「筹备中」，
 *      等满 24 小时自动转正，或者后台手动点「结束筹备期」提前转正。
 */
async function endPrep(flagId) {
  const devtoolService = require('../devtool/service');
  return devtoolService.endPrep(flagId);
}

/**
 * 【临时测试 · 用完删】结算快进 —— 直接复用 devtool 实现
 * ---------------------------------------------------------------------------
 * 挂在 webadmin「内测账号」页角落，方便联网后台操作；
 * 不改正式 settleSchedule / 小程序打卡。
 */
async function jumpToLastDay(flagId, opt) {
  const devtoolService = require('../devtool/service');
  return devtoolService.jumpToLastDay(flagId, opt || {});
}

async function forceSettle(flagId) {
  const devtoolService = require('../devtool/service');
  return devtoolService.forceSettle(flagId);
}

async function jumpLastAndSettle(flagId, opt) {
  const devtoolService = require('../devtool/service');
  return devtoolService.jumpLastAndSettle(flagId, opt || {});
}

/**
 * 建局可选参数（押金档位 + 见证人候选）
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-07 新增
 *   用户要求：「押金档位不用自己输入，按实际的逻辑，采用选择的方式；
 *              见证账号采用下拉选择的方式」。
 *
 * 【为什么押金档位要后端下发】
 *   押金档位是【规则】决定的（受周期 + 信用分 + 新人保护三层约束），
 *   跟小程序端完全一致 —— 见 src/domain/rules.js 的 depositOptionsFor()。
 *   让管理员手填金额 = 允许填出非法金额（createFlag 会直接报错），
 *   所以这里直接给出可选清单，前端渲染成下拉。
 *
 * @param {string} accountNo 测试账号编号
 */
async function flagOptions(accountNo) {
  const devtoolService = require('../devtool/service');
  const R = require('../src/domain/rules');
  const db = require('../src/db');

  /* ---- 这个号的档案 ---- */
  const acc = await db.queryOne(
    `SELECT ta.user_id, ta.credit_score, u.credit_score AS live_credit, u.flags_created
       FROM test_account ta
       JOIN user u ON u.id = ta.user_id
      WHERE ta.account_no = ?`,
    [accountNo]
  );
  if (!acc) {
    const e = new Error('找不到这个测试账号：' + accountNo);
    e.code = 40400;
    throw e;
  }

  /* 信用分取【库里实时值】（跑过业务后会变），跟小程序端一个口径 */
  const score = Number(acc.live_credit);
  const flagsCreated = Number(acc.flags_created) || 0;

  /* ---- 各周期可选的押金档位 ---- */
  const tierName = R.creditTierOf(score);
  const tierRule = R.CREDIT_TIER_RULES[tierName] || R.CREDIT_TIER_RULES['普通'];
  const periods = Object.keys(R.PERIODS).map(Number).map(function (d) {
    const opts = R.depositOptionsFor(flagsCreated, d, score);
    /* ⚠️ 这个周期【这个信用分能不能立】——
     *   信用分决定可立周期（见 rules.js 的 CREDIT_TIER_RULES.periods）。
     *   比如信用分 57 是「受限」档，只能立 7 天的局 ——
     *   那 14 天这一档就不该让人选，选了建局也会被后端拒绝。
     *   所以这里把它标成 disabled，前端置灰。 */
    const allowed = tierRule.periods.includes(d);
    return {
      days: d,
      totalDays: R.PERIODS[d].totalDays,
      depositMin: R.PERIODS[d].depositMin,
      depositMax: R.PERIODS[d].depositMax,
      allowed: allowed,
      disabledReason: allowed ? '' : ('信用分 ' + score + '（' + tierName + '）不能立 ' + d + ' 天的 Flag'),
      /* 全部档位（含 0 元）—— 前端渲染成下拉 */
      options: opts.map(function (o) {
        return {
          amount: o.amount,
          label: o.amount === 0 ? '0 元（新人保护）' : (o.amount + ' 元'),
          disabled: !!o.disabled || !allowed,
          disabledReason: !allowed ? ('信用分 ' + score + '（' + tierName + '）不能立 ' + d + ' 天的 Flag') : (o.disabledReason || ''),
        };
      }),
    };
  });

  /* ---- 见证人候选：所有测试账号（排除自己）---- */
  const witnesses = await db.query(
    `SELECT ta.account_no, u.nickname, u.credit_score, u.avatar_url
       FROM test_account ta
       JOIN user u ON u.id = ta.user_id
      ORDER BY ta.account_no ASC`
  );

  return {
    accountNo: accountNo,
    creditScore: score,
    creditTier: tierName,
    flagsCreated: flagsCreated,
    periods: periods,
    witnessCandidates: (witnesses || [])
      .filter(function (w) { return w.account_no !== accountNo; })
      .map(function (w) {
        return {
          accountNo: w.account_no,
          nickname: w.nickname || ('测试' + w.account_no + '号'),
          creditScore: Number(w.credit_score),
          avatarUrl: w.avatar_url || '',
        };
      }),
  };
}

/**
 * 打卡（复用 devtool 的实现）
 */
async function doCheckin(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.doCheckin(p || {});
}

/**
 * 打卡 —— 直接传照片 URL（不经过素材库）
 *
 * ⚠️ 这是「二次转发」问题的解法：
 *   浏览器选图 → 立刻上传 COS → 拿到 URL → 直接打卡。
   *   中间不落 test_asset 表，省掉「先传素材、再选素材」两次操作。
 */
async function doCheckinByUrl(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.doCheckinByUrl(p || {});
}

/**
 * 取某个账号【今天】的打卡详情（2026-12-07 新增）
 *
 * ⚠️ 用途：账号列表里，打过卡的按钮从「打卡」变成「查看详情」，
 *   点开就能看到今天这条打卡记录（照片 / 体重 / 判定结果），
 *   同时防止重复打卡。
 */
async function getTodayCheckin(accountNo) {
  const devtoolService = require('../devtool/service');
  return devtoolService.getTodayCheckin(accountNo);
}

/**
 * 快速见证 —— 给见证席账号直接投票（2026-12-07 新增）
 *
 * ⚠️ 为什么要单独做一个「快速见证」
 *   账号列表里「见证」列显示「待见证」，
 *   用户点一下就希望能直接投票，不用再走一遍完整的见证面板。
 *
 * 【规则跟小程序完全一样】
 *   走的是既有 /api/witness/verdict 接口（进程内自调用），
 *   所以「不能判自己的局」「局结束了不能判」「没打卡通过不能判」
 *   「不能重复判同一个节点」这些硬边界【原样生效】。
 *
 * @param {object} p { accountNo, flagId, nodeIndex, decision, reason }
 */
async function quickWitness(p) {
  /* 走见证弹窗同一个入口：测试账号校验 + 判定窗口检查 + 业务接口 */
  return require('./witnessPanel').verdict(p || {});
}

/**
 * 批量建局（见证账号自动轮换）
 */
async function batchCreateFlags(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.batchCreateFlags(p || {});
}

/**
 * 批量打卡（体重自动推算）
 */
async function batchCheckin(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.batchCheckin(p || {});
}

/**
 * 时间轴（账号 × 天）
 */
async function timeline(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.timeline(p || {});
}

/**
 * 编排见证席（复用 devtool 的实现）
 */
async function witnessSetup(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.witnessSetup(p || {});
}

/* ---------------------------------------------------------------------------
 * 上传图片到 COS
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-07【素材库整个删掉了】
 *   原来的「素材库」是一个中间层：选图 → 传素材 → 再选素材 → 打卡。
 *   用户明确不要它：「不要素材库，相当于二次转发」。
 *
 *   现在改成【直接上传、直接用】：
 *     · 头像   —— 账号列表点头像 → 上传 → 直接设（?sub=avatar）
 *     · 打卡照 —— 打卡弹窗点照片框 → 上传 → 直接打卡
 *
 *   所以 listAssets / addAsset / deleteAsset 三个方法【全部删掉】，
 *   只留下 uploadToCos（它是上面两条链路共用的底层能力）。
 * ------------------------------------------------------------------------- */

/**
 * 上传图片到 COS，返回可访问的 URL
 *
 * @param {Buffer} buffer
 * @param {string} ext     jpg / png / webp
 */
async function uploadToCos(buffer, ext) {
  const devtoolService = require('../devtool/service');
  return devtoolService.uploadToCos(buffer, ext);
}

/**
 * 列出某个账号名下的局（建局/打卡时要用）
 */
async function listTestFlags() {
  const devtoolService = require('../devtool/service');
  return devtoolService.listTestFlags();
}

/**
 * 列出某个测试号名下的全部 Flag（含已取消）—— 立 FLAG 弹窗清理用
 * ⚠️ 只认测试号；正式号直接拒绝
 */
async function listAccountFlags(accountNo) {
  const devtoolService = require('../devtool/service');
  const acc = await devtoolService.findAccountByNo(accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到这个测试账号：' + accountNo);
  if (!devtoolService.isTestUser(acc)) {
    throw new BizError(ERR.FORBIDDEN, '严禁操作正式账号的 Flag');
  }

  const rows = await db.query(
    `SELECT f.id, f.title, f.status, f.period_days, f.checked_days,
            f.deposit_amount, f.deposit_paid, f.deposit_status,
            f.tier, f.start_date, f.end_date, f.created_at, f.settled_at
       FROM flag f
      WHERE f.user_id = ?
      ORDER BY f.created_at DESC`,
    [acc.user_id]
  );

  const STATUS_TEXT = {
    prep: '筹备中',
    running: '进行中',
    settling: '结算中',
    success: '挣了',
    failed: '亏了',
    cancelled: '已取消',
  };

  return {
    accountNo: acc.account_no,
    userId: acc.user_id,
    nickname: acc.user_nickname || acc.nickname || '',
    list: (rows || []).map(function (f) {
      return {
        id: f.id,
        title: f.title || '',
        status: f.status,
        statusText: STATUS_TEXT[f.status] || f.status,
        periodDays: Number(f.period_days) || 0,
        checkedDays: Number(f.checked_days) || 0,
        depositAmount: Number(f.deposit_amount) || 0,
        depositPaid: Number(f.deposit_paid) || 0,
        depositStatus: f.deposit_status || '',
        tier: f.tier || 'T0',
        startDate: f.start_date,
        endDate: f.end_date,
        createdAt: f.created_at,
        settledAt: f.settled_at,
      };
    }),
  };
}

/**
 * 硬删一局 Flag（仅测试号）
 * ---------------------------------------------------------------------------
 * 【安全】
 *   · 发起人必须是测试账号（user_type=test + usr_test_ + test_openid_）
 *   · 正式用户的局一律拒绝
 *
 * 【删什么】
 *   · 先清无 CASCADE 的旁路表（audit / boost / pay_order 等）
 *   · 再 DELETE flag —— 有外键 CASCADE 的 checkin / 见证 / 留言等跟走
 *   · 重算该用户 flags_created = 剩余局数
 */
async function hardDeleteTestFlag(flagId) {
  if (!flagId) throw new BizError(ERR.PARAM, '缺少 Flag ID');

  const f = await db.queryOne(
    `SELECT f.id, f.user_id, f.title, f.status,
            u.user_type, u.openid, u.nickname
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE f.id = ?`,
    [flagId]
  );
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  const devtoolService = require('../devtool/service');
  if (!devtoolService.isTestUser(f)) {
    throw new BizError(ERR.FORBIDDEN, '严禁删除正式账号的 Flag');
  }

  const bag = {};
  async function safeDel(tx, sql, params, key) {
    try {
      const r = await tx.execute(sql, params);
      bag[key] = Number(r.affectedRows) || 0;
    } catch (err) {
      if (/doesn't exist|ER_NO_SUCH_TABLE|Unknown column/i.test(String(err.message || err))) {
        bag[key] = -1;
        return;
      }
      throw err;
    }
  }

  await db.transaction(async function (tx) {
    /* 旁路：AI / 审核指向本局打卡 */
    await safeDel(
      tx,
      `DELETE FROM ai_review
        WHERE biz_type = 'checkin'
          AND biz_id IN (SELECT id FROM checkin WHERE flag_id = ?)`,
      [flagId],
      'ai_review_checkin'
    );
    await safeDel(
      tx,
      `DELETE FROM audit
        WHERE biz_type = 'checkin'
          AND biz_id IN (SELECT id FROM checkin WHERE flag_id = ?)`,
      [flagId],
      'audit_checkin'
    );
    await safeDel(
      tx,
      `DELETE FROM audit WHERE biz_type = 'objection'
          AND biz_id IN (SELECT id FROM objection WHERE flag_id = ?)`,
      [flagId],
      'audit_objection'
    );

    /* 无 CASCADE / 外键已摘掉的旁路表（缺表或缺列时 safeDel 记 -1） */
    const sideByFlag = [
      'boost_plan',
      'boost_queue',
      'support_ticket',
      'pay_error_log',
      'credit_log',
      'notification',
      'pay_order',
      'refund_order',
      'deposit_ledger',
    ];
    for (let i = 0; i < sideByFlag.length; i++) {
      const t = sideByFlag[i];
      await safeDel(tx, 'DELETE FROM `' + t + '` WHERE flag_id = ?', [flagId], t);
    }

    /* 主表：CASCADE 清 checkin / photo / witness / verdict / recruit / like 等 */
    await safeDel(tx, 'DELETE FROM `flag` WHERE id = ?', [flagId], 'flag');

    /* 重算累计立局数（按剩余局数，方便测试号重新走新人 0 元） */
    const left = await tx.queryOne(
      'SELECT COUNT(*) AS c FROM `flag` WHERE user_id = ?',
      [f.user_id]
    );
    const n = Number(left && left.c) || 0;
    await tx.execute(
      'UPDATE `user` SET flags_created = ? WHERE id = ?',
      [n, f.user_id]
    );
    bag.flags_created = n;
  });

  logger.info('后台：已硬删测试号 Flag', {
    flagId: flagId,
    userId: f.user_id,
    title: f.title,
    bag: bag,
  });

  return {
    flagId: flagId,
    userId: f.user_id,
    title: f.title || '',
    deleted: bag,
  };
}

/**
 * 后台总览
 *
 * ⚠️ 2026-12-06：这个后台正式上线后也要用，
 *   所以总览要分【正式用户】和【内测账号】两个口径。
 *   devtool.stats() 返回 { real: {...}, test: {...} } 两套。
 */
async function stats() {
  const devtoolService = require('../devtool/service');
  const base = await devtoolService.stats();
  const audit = await auditStats();
  let ticketPending = 0;
  try {
    const row = await db.queryOne(
      `SELECT COUNT(*) AS c FROM support_ticket WHERE status IN ('pending','processing')`
    );
    ticketPending = Number(row && row.c) || 0;
  } catch (e) {
    /* 表未迁移时忽略 */
  }
  return Object.assign({}, base, {
    audit: audit,
    ticket: { pending: ticketPending },
  });
}

/* ===========================================================================
 * 押金支付 / 退款（只读对账）
 * ---------------------------------------------------------------------------
 * 后台不提供「点一下退款」——退款仍走结算自动退。
 * 这里只让运营看见：名义/实收/订单/流水/异常。
 * ========================================================================= */

function depositAnomalyOf(f, refundedSum, orders) {
  const paid = Number(f.deposit_paid) || 0;
  const lost = Number(f.lost_amount) || 0;
  if (f.deposit_status === 'paying') {
    return { code: 'paying_stuck', text: '支付中（可能未完成或回调未到）' };
  }
  if (f.settled_at && paid > 0) {
    const expectRefund = Math.max(0, Math.round((paid - lost) * 100) / 100);
    if (expectRefund > 0.001 && Number(refundedSum) + 0.01 < expectRefund) {
      return { code: 'refund_short', text: '已结算但应退金额未退足' };
    }
  }
  if (f.deposit_status === 'paid' && paid > 0) {
    const ok = (orders || []).some(function (o) {
      return o.status === 'success' || o.status === 'refunded' || o.status === 'partial_refunded';
    });
    if (!ok) return { code: 'ledger_mismatch', text: '已收齐但找不到成功支付单' };
  }
  return { code: '', text: '' };
}

/**
 * GET 单局押金详情
 */
async function getFlagDeposit(flagId) {
  if (!flagId) throw new BizError(ERR.PARAM, '缺少 Flag ID');
  const f = await db.queryOne(
    `SELECT f.id, f.title, f.status, f.user_id, f.deposit_amount, f.deposit_paid,
            f.deposit_status, f.deposit_rate, f.lost_amount, f.settled_at, f.result,
            f.period_days, f.created_at,
            u.nickname, u.user_type
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE f.id = ?`,
    [flagId]
  );
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  const orders = await db.query(
    `SELECT id, out_trade_no, transaction_id, amount, refund_amount, status,
            created_at, paid_at, refunded_at
       FROM pay_order
      WHERE flag_id = ?
      ORDER BY created_at DESC`,
    [flagId]
  );
  const ledger = await db.query(
    `SELECT id, type, amount, reason, order_id, created_at
       FROM deposit_ledger
      WHERE flag_id = ?
      ORDER BY created_at DESC`,
    [flagId]
  );

  const refundedSum = (orders || []).reduce(function (s, o) {
    return s + (Number(o.refund_amount) || 0);
  }, 0);
  const anomaly = depositAnomalyOf(f, refundedSum, orders);

  return {
    flagId: f.id,
    title: f.title,
    flagStatus: f.status,
    userId: f.user_id,
    nickname: f.nickname || '',
    userType: f.user_type || '',
    periodDays: Number(f.period_days) || 0,
    createdAt: f.created_at,
    depositAmount: Number(f.deposit_amount) || 0,
    depositPaid: Number(f.deposit_paid) || 0,
    depositStatus: f.deposit_status,
    depositStatusText: DEPOSIT_STATUS_TEXT[f.deposit_status] || f.deposit_status,
    depositRate: Number(f.deposit_rate) || 0,
    lostAmount: Number(f.lost_amount) || 0,
    settledAt: f.settled_at,
    result: f.result || '',
    refundedSum: refundedSum,
    anomaly: anomaly.code,
    anomalyText: anomaly.text,
    orders: (orders || []).map(function (o) {
      return {
        id: o.id,
        outTradeNo: o.out_trade_no,
        transactionId: o.transaction_id || '',
        amount: Number(o.amount) || 0,
        refundAmount: Number(o.refund_amount) || 0,
        status: o.status,
        statusText: ORDER_STATUS_TEXT[o.status] || o.status,
        createdAt: o.created_at,
        paidAt: o.paid_at,
        refundedAt: o.refunded_at,
      };
    }),
    ledger: (ledger || []).map(function (l) {
      return {
        id: l.id,
        type: l.type,
        typeText: l.type === 'in' ? '缴入' : '退还',
        amount: Number(l.amount) || 0,
        reason: l.reason || '',
        orderId: l.order_id || '',
        createdAt: l.created_at,
      };
    }),
  };
}

/**
 * GET 押金流水列表（对账）
 * query: scope=real|test|''  status=none|free|paying|paid|...|anomaly
 *        q=  limit=  offset=
 */
async function listDeposits(p) {
  const scope = p.scope === 'test' || p.scope === 'real' ? p.scope : '';
  const status = String(p.status || '').trim();
  const q = String(p.q || '').trim();
  const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 200);
  const offset = Math.max(Number(p.offset) || 0, 0);

  /* 已取消局不进押金对账列表与存量 KPI */
  const where = ["f.status <> 'cancelled'"];
  const params = [];
  if (scope) {
    where.push('u.user_type = ?');
    params.push(scope);
  }
  if (status && status !== 'anomaly') {
    where.push('f.deposit_status = ?');
    params.push(status);
  }
  if (status === 'anomaly') {
    where.push(`(
      f.deposit_status = 'paying'
      OR (
        f.settled_at IS NOT NULL AND f.deposit_paid > 0
        AND (
          SELECT COALESCE(SUM(po.refund_amount), 0) FROM pay_order po WHERE po.flag_id = f.id
        ) + 0.01 < GREATEST(0, f.deposit_paid - COALESCE(f.lost_amount, 0))
      )
    )`);
  }
  if (q) {
    where.push(`(
      f.id LIKE ? OR f.title LIKE ? OR IFNULL(u.nickname,'') LIKE ?
      OR EXISTS (
        SELECT 1 FROM pay_order po
         WHERE po.flag_id = f.id AND po.out_trade_no LIKE ?
      )
    )`);
    const like = '%' + q + '%';
    params.push(like, like, like, like);
  }

  const whereSql = where.join(' AND ');
  const cnt = await db.queryOne(
    `SELECT COUNT(*) AS c
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${whereSql}`,
    params
  );

  const rows = await db.query(
    `SELECT f.id, f.title, f.status, f.deposit_amount, f.deposit_paid, f.deposit_status,
            f.lost_amount, f.settled_at, f.created_at,
            u.nickname, u.user_type, u.id AS user_id,
            (SELECT COALESCE(SUM(po.refund_amount),0) FROM pay_order po WHERE po.flag_id = f.id) AS refunded_sum,
            (SELECT po.out_trade_no FROM pay_order po WHERE po.flag_id = f.id
              ORDER BY po.created_at DESC LIMIT 1) AS out_trade_no,
            (SELECT po.status FROM pay_order po WHERE po.flag_id = f.id
              ORDER BY po.created_at DESC LIMIT 1) AS order_status
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${whereSql}
      ORDER BY f.created_at DESC
      LIMIT ? OFFSET ?`,
    params.concat([limit, offset])
  );

  /* 顶部统计：永远只算正式用户；内测账号不入账；取消局一律不算。 */
  const scopeWhere = "u.user_type = 'real' AND f.status <> 'cancelled'";
  const scopeParams = [];
  const todayIn = await db.queryOne(
    `SELECT COALESCE(SUM(po.amount), 0) AS s
       FROM pay_order po
       JOIN flag f ON f.id = po.flag_id
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere}
        AND po.status IN ('success','refunded','partial_refunded')
        AND po.paid_at IS NOT NULL
        AND DATE(po.paid_at) = CURDATE()`,
    scopeParams
  );
  const todayOut = await db.queryOne(
    `SELECT COALESCE(SUM(po.refund_amount), 0) AS s
       FROM pay_order po
       JOIN flag f ON f.id = po.flag_id
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere}
        AND po.refunded_at IS NOT NULL
        AND DATE(po.refunded_at) = CURDATE()`,
    scopeParams
  );
  const payingN = await db.queryOne(
    `SELECT COUNT(*) AS c
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere} AND f.deposit_status = 'paying'`,
    scopeParams
  );
  const anomalyN = await db.queryOne(
    `SELECT COUNT(*) AS c
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere}
        AND (
          f.deposit_status = 'paying'
          OR (
            f.settled_at IS NOT NULL AND f.deposit_paid > 0
            AND (
              SELECT COALESCE(SUM(po.refund_amount), 0) FROM pay_order po WHERE po.flag_id = f.id
            ) + 0.01 < GREATEST(0, f.deposit_paid - COALESCE(f.lost_amount, 0))
          )
        )`,
    scopeParams
  );

  /* 总览参数：存量名义/在持实收/累计退还与扣收、状态分布 */
  const stock = await db.queryOne(
    `SELECT
       COUNT(*) AS flag_n,
       COALESCE(SUM(f.deposit_amount), 0) AS nominal_sum,
       COALESCE(SUM(CASE WHEN f.deposit_status IN ('paid','paying','refunding','part_refunded')
                         THEN f.deposit_paid ELSE 0 END), 0) AS paid_sum,
       COALESCE(SUM(f.lost_amount), 0) AS lost_sum,
       COALESCE(SUM(CASE WHEN f.deposit_status = 'none' THEN 1 ELSE 0 END), 0) AS st_none,
       COALESCE(SUM(CASE WHEN f.deposit_status = 'free' THEN 1 ELSE 0 END), 0) AS st_free,
       COALESCE(SUM(CASE WHEN f.deposit_status = 'paying' THEN 1 ELSE 0 END), 0) AS st_paying,
       COALESCE(SUM(CASE WHEN f.deposit_status = 'paid' THEN 1 ELSE 0 END), 0) AS st_paid,
       COALESCE(SUM(CASE WHEN f.deposit_status = 'refunded' THEN 1 ELSE 0 END), 0) AS st_refunded,
       COALESCE(SUM(CASE WHEN f.deposit_status = 'part_refunded' THEN 1 ELSE 0 END), 0) AS st_part
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere}`,
    scopeParams
  );
  const refundAll = await db.queryOne(
    `SELECT COALESCE(SUM(po.refund_amount), 0) AS s
       FROM pay_order po
       JOIN flag f ON f.id = po.flag_id
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere}`,
    scopeParams
  );
  const held = await db.queryOne(
    `SELECT COALESCE(SUM(
        GREATEST(0, f.deposit_paid - (
          SELECT COALESCE(SUM(po.refund_amount), 0) FROM pay_order po WHERE po.flag_id = f.id
        ))
      ), 0) AS s
       FROM flag f
       JOIN \`user\` u ON u.id = f.user_id
      WHERE ${scopeWhere}
        AND f.deposit_paid > 0`,
    scopeParams
  );

  return {
    total: Number(cnt && cnt.c) || 0,
    summary: {
      todayIn: Number(todayIn && todayIn.s) || 0,
      todayOut: Number(todayOut && todayOut.s) || 0,
      payingCount: Number(payingN && payingN.c) || 0,
      anomalyCount: Number(anomalyN && anomalyN.c) || 0,
      flagCount: Number(stock && stock.flag_n) || 0,
      nominalSum: Number(stock && stock.nominal_sum) || 0,
      paidSum: Number(stock && stock.paid_sum) || 0,
      heldSum: Number(held && held.s) || 0,
      refundedSum: Number(refundAll && refundAll.s) || 0,
      lostSum: Number(stock && stock.lost_sum) || 0,
      byStatus: {
        none: Number(stock && stock.st_none) || 0,
        free: Number(stock && stock.st_free) || 0,
        paying: Number(stock && stock.st_paying) || 0,
        paid: Number(stock && stock.st_paid) || 0,
        refunded: Number(stock && stock.st_refunded) || 0,
        part_refunded: Number(stock && stock.st_part) || 0,
      },
    },
    items: (rows || []).map(function (r) {
      const anomaly = depositAnomalyOf(
        {
          deposit_status: r.deposit_status,
          deposit_paid: r.deposit_paid,
          lost_amount: r.lost_amount,
          settled_at: r.settled_at,
        },
        r.refunded_sum,
        r.order_status
          ? [{ status: r.order_status }]
          : []
      );
      return {
        flagId: r.id,
        title: r.title,
        flagStatus: r.status,
        userId: r.user_id,
        nickname: r.nickname || '',
        userType: r.user_type || '',
        depositAmount: Number(r.deposit_amount) || 0,
        depositPaid: Number(r.deposit_paid) || 0,
        depositStatus: r.deposit_status,
        depositStatusText: DEPOSIT_STATUS_TEXT[r.deposit_status] || r.deposit_status,
        lostAmount: Number(r.lost_amount) || 0,
        refundedSum: Number(r.refunded_sum) || 0,
        outTradeNo: r.out_trade_no || '',
        orderStatus: r.order_status || '',
        orderStatusText: r.order_status
          ? (ORDER_STATUS_TEXT[r.order_status] || r.order_status)
          : '—',
        settledAt: r.settled_at,
        createdAt: r.created_at,
        anomaly: anomaly.code,
        anomalyText: anomaly.text,
      };
    }),
  };
}

/* ===========================================================================
 * 正式用户明细（只读）
 * ---------------------------------------------------------------------------
 * 与「内测账号」严格分开：这里不能建局、打卡、改资料、强制结算。
 * ========================================================================= */

const FLAG_STATUS_TEXT = {
  prep: '筹备中',
  running: '进行中',
  settling: '结算中',
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
};

/**
 * GET 正式用户列表（只读）
 * query: q=  flag=  credit=  sort=  limit=  offset=
 *   flag: all|running|prep|idle
 *   credit: all|low|mid|high
 *   sort: created_desc|created_asc|credit_desc|credit_asc|flags_desc|nick_asc
 */
async function listRealUsers(p) {
  const q = String(p.q || '').trim();
  const flag = String(p.flag || 'all').trim();
  const credit = String(p.credit || 'all').trim();
  const sort = String(p.sort || 'created_desc').trim();
  const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 200);
  const offset = Math.max(Number(p.offset) || 0, 0);

  const where = ["u.user_type = 'real'"];
  const params = [];
  if (q) {
    where.push('(u.id LIKE ? OR IFNULL(u.nickname,\'\') LIKE ? OR IFNULL(u.openid,\'\') LIKE ? OR IFNULL(u.bio,\'\') LIKE ?)');
    const like = '%' + q + '%';
    params.push(like, like, like, like);
  }
  if (credit === 'low') where.push('u.credit_score < 50');
  else if (credit === 'mid') where.push('u.credit_score >= 50 AND u.credit_score < 80');
  else if (credit === 'high') where.push('u.credit_score >= 80');

  const activeJoin = `LEFT JOIN flag af ON af.id = (
         SELECT f.id FROM flag f
          WHERE f.user_id = u.id AND f.status IN ('prep','running')
          ORDER BY CASE f.status WHEN 'running' THEN 0 ELSE 1 END, f.created_at DESC
          LIMIT 1
       )`;

  if (flag === 'running') where.push("af.status = 'running'");
  else if (flag === 'prep') where.push("af.status = 'prep'");
  else if (flag === 'idle') where.push('af.id IS NULL');

  const whereSql = where.join(' AND ');
  const orderMap = {
    created_desc: 'u.created_at DESC',
    created_asc: 'u.created_at ASC',
    credit_desc: 'u.credit_score DESC, u.created_at DESC',
    credit_asc: 'u.credit_score ASC, u.created_at DESC',
    flags_desc: 'flags_total DESC, u.created_at DESC',
    nick_asc: 'IFNULL(u.nickname,\'\') ASC, u.created_at DESC',
  };
  const orderSql = orderMap[sort] || orderMap.created_desc;

  const cnt = await db.queryOne(
    `SELECT COUNT(*) AS c
       FROM \`user\` u
       ${activeJoin}
      WHERE ${whereSql}`,
    params
  );

  const rows = await db.query(
    `SELECT u.id, u.nickname, u.avatar_url, u.bio, u.credit_score, u.flags_created, u.created_at,
            COALESCE(fc.cnt, 0) AS flags_total,
            af.id AS active_flag_id,
            af.title AS active_flag_title,
            af.status AS active_flag_status,
            af.deposit_amount AS active_deposit_amount,
            af.deposit_paid AS active_deposit_paid,
            af.deposit_status AS active_deposit_status,
            (ma.user_id IS NOT NULL) AS is_mp_admin
       FROM \`user\` u
       LEFT JOIN (
         SELECT user_id, COUNT(*) AS cnt FROM flag
          WHERE status <> 'cancelled'
          GROUP BY user_id
       ) fc ON fc.user_id = u.id
       LEFT JOIN mp_admin ma ON ma.user_id = u.id
       ${activeJoin}
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?`,
    params.concat([limit, offset])
  );

  return {
    total: Number(cnt && cnt.c) || 0,
    items: (rows || []).map(function (r) {
      const score = Number(r.credit_score) || 0;
      return {
        userId: r.id,
        nickname: r.nickname || '',
        avatarUrl: r.avatar_url || '',
        bio: r.bio || '',
        creditScore: score,
        creditTier: R.creditTierOf(score),
        flagsCreated: Number(r.flags_created) || 0,
        flagsTotal: Number(r.flags_total) || 0,
        createdAt: r.created_at,
        isMpAdmin: !!r.is_mp_admin,
        activeFlagId: r.active_flag_id || '',
        activeFlagTitle: r.active_flag_title || '',
        activeFlagStatus: r.active_flag_status || '',
        activeFlagStatusText: r.active_flag_status
          ? (FLAG_STATUS_TEXT[r.active_flag_status] || r.active_flag_status)
          : '无进行中局',
        activeDepositAmount: Number(r.active_deposit_amount) || 0,
        activeDepositPaid: Number(r.active_deposit_paid) || 0,
        activeDepositStatus: r.active_deposit_status || '',
        activeDepositStatusText: r.active_deposit_status
          ? (DEPOSIT_STATUS_TEXT[r.active_deposit_status] || r.active_deposit_status)
          : '—',
      };
    }),
  };
}

/**
 * GET 正式用户详情（只读）—— 基本信息 + 各局摘要
 */
async function getRealUserOverview(userId) {
  if (!userId) throw new BizError(ERR.PARAM, '缺少用户 ID');
  const u = await db.queryOne(
    `SELECT id, nickname, avatar_url, bio, credit_score, flags_created, created_at, user_type
       FROM \`user\` WHERE id = ?`,
    [userId]
  );
  if (!u) throw new BizError(ERR.NOT_FOUND, '用户不存在');
  if (u.user_type !== 'real') {
    throw new BizError(ERR.PARAM, '这不是正式用户（请到内测账号页查看）');
  }
  const mpAdminRow = await db.queryOne(
    'SELECT user_id, note FROM mp_admin WHERE user_id = ?',
    [userId]
  );

  const flags = await db.query(
    `SELECT id, title, status, period_days, deposit_amount, deposit_paid, deposit_status,
            lost_amount, start_date, end_date, settled_at, created_at, result
       FROM flag
      WHERE user_id = ?
        AND status <> 'cancelled'
      ORDER BY created_at DESC
      LIMIT 50`,
    [userId]
  );

  const score = Number(u.credit_score) || 0;
  return {
    userId: u.id,
    nickname: u.nickname || '',
    avatarUrl: u.avatar_url || '',
    bio: u.bio || '',
    creditScore: score,
    creditTier: R.creditTierOf(score),
    flagsCreated: Number(u.flags_created) || 0,
    createdAt: u.created_at,
    isMpAdmin: !!(mpAdminRow && mpAdminRow.user_id),
    mpAdminNote: (mpAdminRow && mpAdminRow.note) || '',
    flags: (flags || []).map(function (f) {
      return {
        flagId: f.id,
        title: f.title,
        status: f.status,
        statusText: FLAG_STATUS_TEXT[f.status] || f.status,
        periodDays: Number(f.period_days) || 0,
        depositAmount: Number(f.deposit_amount) || 0,
        depositPaid: Number(f.deposit_paid) || 0,
        depositStatus: f.deposit_status,
        depositStatusText: DEPOSIT_STATUS_TEXT[f.deposit_status] || f.deposit_status,
        lostAmount: Number(f.lost_amount) || 0,
        startDate: f.start_date,
        endDate: f.end_date,
        settledAt: f.settled_at,
        createdAt: f.created_at,
        result: f.result || '',
      };
    }),
  };
}

/**
 * 断言：正式用户 + 已在小程序管理员白名单
 * （特权接口统一门槛，普通正式用户不可改）
 */
async function requireMpAdminRealUser(userId) {
  if (!userId) throw new BizError(ERR.PARAM, '缺少用户 ID');
  const u = await db.queryOne(
    `SELECT id, nickname, bio, credit_score, flags_created, user_type, avatar_url
       FROM \`user\` WHERE id = ?`,
    [userId]
  );
  if (!u) throw new BizError(ERR.NOT_FOUND, '用户不存在');
  if (u.user_type !== 'real') {
    throw new BizError(ERR.PARAM, '这不是正式用户（请到内测账号页操作）');
  }
  const ma = await db.queryOne('SELECT user_id FROM mp_admin WHERE user_id = ?', [userId]);
  if (!ma) {
    throw new BizError(ERR.FORBIDDEN, '仅小程序管理员可使用此特权；请先设为管理员');
  }
  return u;
}

/**
 * 改小程序管理员账号资料（信用分 / 昵称 / 简介）
 * body: { nickname?, bio?, creditScore? }
 */
async function updateMpAdminUser(userId, patch) {
  const u = await requireMpAdminRealUser(userId);
  const p = patch || {};
  const hasNick = p.nickname !== undefined;
  const hasBio = p.bio !== undefined;
  const hasCredit = p.creditScore !== undefined && p.creditScore !== null && p.creditScore !== '';
  if (!hasNick && !hasBio && !hasCredit) {
    throw new BizError(ERR.PARAM, '没有可更新的字段');
  }

  const nickname = hasNick ? String(p.nickname).trim().slice(0, 7) : u.nickname;
  if (hasNick && !nickname) throw new BizError(ERR.PARAM, '昵称不能为空');
  const bio = hasBio ? String(p.bio).slice(0, 200) : (u.bio || '');
  const oldCredit = Number(u.credit_score) || 60;
  let newCredit = oldCredit;
  if (hasCredit) {
    newCredit = Math.max(R.CREDIT.min, Math.min(R.CREDIT.max, Number(p.creditScore)));
    if (!Number.isFinite(newCredit)) throw new BizError(ERR.PARAM, '信用分不合法');
  }

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE \`user\` SET nickname = ?, bio = ?, credit_score = ? WHERE id = ?`,
      [nickname, bio, newCredit, userId]
    );
    if (hasCredit && newCredit !== oldCredit) {
      const delta = newCredit - oldCredit;
      await tx.execute(
        `INSERT INTO credit_log (id, user_id, flag_id, event, delta, raw_delta, tier_at, note)
         VALUES (?, ?, NULL, 'admin_adjust', ?, ?, '', ?)`,
        [
          newId('cl'),
          userId,
          delta,
          delta,
          '网页后台调整小程序管理员信用分 ' + oldCredit + ' → ' + newCredit,
        ]
      );
    }
  });

  logger.info('后台：已更新小程序管理员资料', {
    userId, nickname, credit: newCredit, oldCredit,
  });
  return getRealUserOverview(userId);
}

/**
 * 清空小程序管理员业务数据（保留头像/昵称/openid/mp_admin）
 */
async function resetMpAdminUser(userId) {
  await requireMpAdminRealUser(userId);
  const DEFAULT_CREDIT = 60;
  const bag = {};

  async function del(tx, sql, params, key) {
    try {
      const r = await tx.execute(sql, params);
      bag[key] = Number(r.affectedRows) || 0;
    } catch (e) {
      if (/doesn't exist|ER_NO_SUCH_TABLE|Unknown column/i.test(String(e.message || e))) {
        bag[key] = -1;
        return;
      }
      throw e;
    }
  }

  await db.transaction(async (tx) => {
    await del(tx, 'DELETE FROM `flag` WHERE user_id = ?', [userId], 'flag');
    await del(tx, 'DELETE FROM `notification` WHERE user_id = ?', [userId], 'notification');
    await del(tx, 'DELETE FROM `credit_log` WHERE user_id = ?', [userId], 'credit_log');
    await del(tx, 'DELETE FROM `session` WHERE user_id = ?', [userId], 'session');
    await del(tx, 'DELETE FROM `like` WHERE user_id = ?', [userId], 'like');
    await del(tx, 'DELETE FROM `supervise` WHERE user_id = ?', [userId], 'supervise');
    await del(tx, 'DELETE FROM `message` WHERE user_id = ?', [userId], 'message');
    await del(tx, 'DELETE FROM `flag_witness` WHERE user_id = ?', [userId], 'flag_witness');
    await del(tx, 'DELETE FROM `follow` WHERE from_user = ? OR to_user = ?', [userId, userId], 'follow');
    await del(tx, 'DELETE FROM `objection` WHERE user_id = ?', [userId], 'objection');
    await del(tx, 'DELETE FROM `verdict` WHERE witness_id = ?', [userId], 'verdict');
    await del(tx, 'DELETE FROM `recruit_applicant` WHERE user_id = ?', [userId], 'recruit_applicant');
    await del(tx, 'DELETE FROM `witness_pool` WHERE user_id = ?', [userId], 'witness_pool');
    await del(tx, 'DELETE FROM `credit_pop` WHERE user_id = ?', [userId], 'credit_pop');
    await del(tx, 'DELETE FROM `support_ticket` WHERE user_id = ?', [userId], 'support_ticket');
    await del(tx, 'DELETE FROM `pay_error_log` WHERE user_id = ?', [userId], 'pay_error_log');
    await del(tx, 'DELETE FROM `record_card` WHERE user_id = ?', [userId], 'record_card');
    await del(tx, 'DELETE FROM `pay_order` WHERE user_id = ?', [userId], 'pay_order');
    await del(tx, 'DELETE FROM `deposit_ledger` WHERE user_id = ?', [userId], 'deposit_ledger');
    await del(tx, 'DELETE FROM `checkin` WHERE user_id = ?', [userId], 'checkin');
    await del(tx, 'DELETE FROM `session_switch` WHERE admin_user_id = ?', [userId], 'session_switch');
    await del(tx, 'DELETE FROM `boost_queue` WHERE actor_user_id = ?', [userId], 'boost_queue');
    /* ⚠️ 不删 mp_admin */

    await tx.execute(
      `UPDATE \`user\` SET bio = '', credit_score = ?, flags_created = 0 WHERE id = ?`,
      [DEFAULT_CREDIT, userId]
    );
    bag.user_reset = 1;
    try {
      await tx.execute('DELETE FROM `user_stat` WHERE user_id = ?', [userId]);
      bag.user_stat = 'deleted';
    } catch (e) {
      bag.user_stat = -1;
    }
  });

  logger.info('后台：已清空小程序管理员业务数据', { userId, bag });
  return { userId, deleted: bag, overview: await getRealUserOverview(userId) };
}

/**
 * 强制下线：删掉该管理员全部会话（需重新登录）
 */
async function forceLogoutMpAdminUser(userId) {
  await requireMpAdminRealUser(userId);
  let n = 0;
  try {
    const r = await db.execute('DELETE FROM `session` WHERE user_id = ?', [userId]);
    n = Number(r.affectedRows) || 0;
  } catch (e) {
    throw e;
  }
  try {
    await db.execute('DELETE FROM `session_switch` WHERE admin_user_id = ?', [userId]);
  } catch (e) { /* 表/列可能不存在 */ }
  logger.info('后台：已强制下线小程序管理员', { userId, sessions: n });
  return { userId, sessionsDeleted: n };
}

module.exports = {
  /* 审核 */
  enqueueAudit,
  listPending,
  listHistory,
  getAuditDetail,
  review,
  auditStats,
  resyncPending,
  syncObjectionAudits,
  BIZ_TYPES,
  /* 账号 */
  initAccounts,
  listAccounts,
  updateAccount,
  setAccountAvatar,
  diversifyTestAvatars,
  createFlag,
  endPrep,
  jumpToLastDay,
  forceSettle,
  jumpLastAndSettle,
  flagOptions,
  doCheckin,
  doCheckinByUrl,
  getTodayCheckin,
  quickWitness,
  batchCreateFlags,
  batchCheckin,
  timeline,
  witnessSetup,
  /* 上传 */
  uploadToCos,
  listTestFlags,
  listAccountFlags,
  hardDeleteTestFlag,
  /* 押金对账 */
  getFlagDeposit,
  listDeposits,
  listPayErrors,
  /* 正式用户只读 */
  listRealUsers,
  getRealUserOverview,
  /* 小程序管理员（可切测试号） */
  listMpAdmins,
  setMpAdmin,
  updateMpAdminUser,
  resetMpAdminUser,
  forceLogoutMpAdminUser,
  /* 客诉 */
  listSupportTickets,
  getSupportTicket,
  handleSupportTicket,
  refundSupportTicket,
  /* 其他 */
  stats,
};

async function listMpAdmins() {
  return require('../src/services/mpAdmin').listMpAdmins();
}

async function setMpAdmin(userId, enabled, note) {
  return require('../src/services/mpAdmin').setMpAdmin(userId, enabled, note);
}

/* ===========================================================================
 * 客诉工单（只读列表 + 回复/结案/补退；不改节点）
 * ========================================================================= */
async function listSupportTickets(p) {
  return require('../src/services/supportTicket').listTickets(p || {});
}
async function getSupportTicket(id) {
  return require('../src/services/supportTicket').getTicket(id);
}
async function handleSupportTicket(id, p) {
  return require('../src/services/supportTicket').handleTicket(id, p || {});
}
async function refundSupportTicket(id, p) {
  return require('../src/services/supportTicket').refundTicket(id, p || {});
}

async function listPayErrors(p) {
  return require('../src/services/payErrorLog').listPayErrors(p || {});
}
