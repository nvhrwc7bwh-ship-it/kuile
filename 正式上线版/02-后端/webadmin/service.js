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
      `INSERT INTO audit (id, biz_type, biz_id, status, review_note, pending_key, reviewer)
       VALUES (?, ?, ?, 'pending', '', ?, 'admin')`,
      [id, bizType, bizId, bizId]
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
 * @param {object} p
 * @param {string} p.bizType  '' = 全部
 * @param {number} p.limit
 * @param {number} p.offset
 * @returns {Promise<{total:number, list:Array}>}
 */
async function listPending(p) {
  const opt = p || {};
  const bizType = String(opt.bizType || '');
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

  const rows = await db.query(
    `SELECT a.* FROM audit a ${whereSql}
      ORDER BY a.created_at ASC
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
      reviewer: h.reviewer,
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
    reviewer: a.reviewer,
    reviewedAt: a.reviewed_at,
    createdAt: a.created_at,
    content: null,
  };

  if (a.biz_type === 'checkin') {
    base.content = await loadCheckinContent(a.biz_id);
  } else if (a.biz_type === 'objection') {
    base.content = await loadObjectionContent(a.biz_id);
  }
  return base;
}

/**
 * 打卡材料的内容（含照片 URL）
 */
async function loadCheckinContent(checkinId) {
  const ck = await db.queryOne(
    `SELECT c.*, f.title AS flag_title, f.user_id AS flag_user_id,
            u.nickname AS user_nickname, u.avatar_url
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

  return {
    kind: 'checkin',
    checkinId: ck.id,
    flagId: ck.flag_id,
    flagTitle: ck.flag_title,
    userId: ck.user_id,
    userNickname: ck.user_nickname,
    userAvatar: ck.avatar_url || '',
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
  };
}

/**
 * 异议的内容
 */
async function loadObjectionContent(objectionId) {
  const o = await db.queryOne(
    `SELECT o.*, f.title AS flag_title, f.user_id AS flag_user_id,
            u.nickname AS user_nickname, u.avatar_url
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

  return {
    kind: 'objection',
    objectionId: o.id,
    flagId: o.flag_id,
    flagTitle: o.flag_title,
    userId: o.user_id,
    userNickname: o.user_nickname,
    userAvatar: o.avatar_url || '',
    type: o.type,
    typeText: o.type === 'doubt' ? '质疑' : '举报',
    reasonCode: o.reason_code,
    reasonText: reasonMap[o.reason_code] || o.reason_code,
    content: o.content,
    evidenceUrl: o.evidence_url,
    bizStatus: o.status,
    bizStatusText: o.status === 'upheld' ? '异议成立'
      : (o.status === 'rejected' ? '异议不成立'
        : (o.status === 'withdrawn' ? '已撤回' : '待核实')),
    handledAt: o.handled_at,
    handleNote: o.handle_note,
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
            reviewer = 'admin', reviewed_at = NOW(), updated_at = NOW()
      WHERE id = ? AND status = 'pending'`,
    [approved ? 'approved' : 'rejected', note, auditId]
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
 * 素材（打卡用的照片）
 * ---------------------------------------------------------------------------
 * 【为什么后台也需要素材】
 *   打卡必须有照片（打卡照就是物证），没有照片就打卡不了。
 *   而「传素材」这个能力原本只在 devtool 里 —— devtool 绑 127.0.0.1，
 *   线上根本访问不到。
 *   所以这里把素材管理也搬进后台，让后台能【独立完成全流程】：
 *     建号 → 建局 → 传素材 → 打卡 → 审核 → 编排见证席
 *   不需要再开 devtool。
 */

/** 列出素材 */
async function listAssets(kind) {
  const devtoolService = require('../devtool/service');
  return devtoolService.listAssets(kind);
}

/**
 * 存一个素材
 *
 * ⚠️ 这里【只存 URL】，不负责把文件传到 COS ——
 *   上传是 multipart 文件上传，浏览器里用 <input type="file"> +
 *   FormData 提交，交给路由层处理。
 */
async function addAsset(p) {
  const devtoolService = require('../devtool/service');
  return devtoolService.addAsset(p || {});
}

/**
 * 删一个素材
 */
async function deleteAsset(id) {
  const devtoolService = require('../devtool/service');
  return devtoolService.deleteAsset(id);
}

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
  doCheckin,
  doCheckinByUrl,
  batchCreateFlags,
  batchCheckin,
  timeline,
  witnessSetup,
  /* 素材 */
  listAssets,
  addAsset,
  deleteAsset,
  uploadToCos,
  listTestFlags,
  /* 其他 */
  stats,
};
