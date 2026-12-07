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

/* ---------------------------------------------------------------------------
 * 一、常量
 * ------------------------------------------------------------------------ */

/** 审核对象类型 → 中文（给界面用） */
const BIZ_TYPES = {
  checkin: '打卡材料',
  objection: '异议',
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

  const where = [`a.status = 'pending'`];
  const params = [];
  if (bizType && BIZ_TABLE[bizType]) {
    where.push('a.biz_type = ?');
    params.push(bizType);
  }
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

  return base;
}

/**
 * 打卡材料的内容（含照片 URL）
 */
async function loadCheckinContent(checkinId) {
  const ck = await db.queryOne(
    `SELECT c.*, f.title AS flag_title, f.user_id AS flag_user_id,
            f.checked_days AS flag_checked_days, f.period_days AS flag_period_days,
            f.deposit_amount AS flag_deposit_amount,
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
  const reasonInfo = await classifyCheckinReason(ck.flag_id, ck.ai_verdict, ck.ai_reason);

  return {
    kind: 'checkin',
    checkinId: ck.id,
    flagId: ck.flag_id,
    flagTitle: ck.flag_title,
    userId: ck.user_id,
    userNickname: ck.user_nickname,
    userAvatar: ck.avatar_url || '',
    /* ---- 列表要显示的字段（2026-12-07 新增）---- */
    creditScore: Number(ck.user_credit_score) || 0,
    depositAmount: Number(ck.flag_deposit_amount) || 0,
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
 *   · 打卡：status='pending' 且不是「AI 不可用导致的永不放行」
 *   · 异议：status='pending'
 *
 * @param {object} p
 * @param {number} p.limit 最多补多少条（防一次补太多卡住）
 */
async function resyncPending(p) {
  const opt = p || {};
  const limit = Math.max(1, Math.min(500, Number(opt.limit) || 200));

  /* ---- 打卡：pending 的 ---- */
  const cks = await db.query(
    `SELECT id FROM checkin
      WHERE status = 'pending'
      ORDER BY created_at DESC
      LIMIT ${limit}`
  );
  let ckAdded = 0;
  for (const c of cks || []) {
    const before = await db.queryOne(
      `SELECT id FROM audit WHERE biz_type='checkin' AND biz_id=? AND status='pending' LIMIT 1`,
      [c.id]
    );
    if (before) continue;
    await enqueueAudit('checkin', c.id);
    ckAdded++;
  }

  /* ---- 异议：pending 的 ---- */
  const objs = await db.query(
    `SELECT id FROM objection
      WHERE status = 'pending'
      ORDER BY created_at DESC
      LIMIT ${limit}`
  );
  let objAdded = 0;
  for (const o of objs || []) {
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
  const devtoolService = require('../devtool/service');
  return devtoolService.witnessVerdict(p || {});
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
  return Object.assign({}, base, { audit: audit });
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
  BIZ_TYPES,
  /* 账号 */
  initAccounts,
  listAccounts,
  updateAccount,
  setAccountAvatar,
  createFlag,
  endPrep,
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
  /* 其他 */
  stats,
};
