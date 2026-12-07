/**
 * 亏了 · 网页后台 · 「见证」弹窗的业务服务
 * ===========================================================================
 * 【这个文件是什么】
 *   内测账号页面「见证」列点开的那个弹窗，背后的全部数据和动作。
 *
 * 【⚠️ 硬边界：只能以「测试账号」的身份操作，不能动正式用户】
 *   ① 每个动作都要传 accountNo，并且必须能在 test_account 里找到、
 *      通过 devtool.isTestUser 的三重校验（user_type + id 前缀 + openid 前缀）。
 *      找不到 / 不是测试账号 → 直接拒绝（对正式用户的账号编号同样拒绝）。
 *   ② 所有写操作都是【用这个测试账号的 token 去调既有的业务接口】
 *      （/api/witness/*），不是直接改库 ——
 *      所以「只有发起人能招募/邀请/接受报名」「不能判自己的局」
 *      「局结束了不能判」「没打卡通过不能判」这些业务规则原样生效，
 *      而且接口天然只会改这个测试账号自己的东西。
 *   ③ 「邀请名单」展示全部用户（测试 + 正式）—— 因为是【测试账号发出的邀请】，
 *      被邀请的人是谁都行；但后台【不会替正式用户接受/拒绝邀请、不会替正式用户判定】。
 *      正式用户那一栏只展示，不给操作按钮。
 *
 * 【弹窗能力】
 *   1. 测试账号建局后：发起招募、发起见证邀请（候选 = 全部用户）
 *   2. 接受 / 拒绝所有见证申请（测试账号的、正式用户的都行）
 *   3. 到达见证节点：执行判定（通过 / 存疑 / 作弊），作弊/存疑自动转人工审核
 *   4. 展示每个节点的「应证总人数 / 已完成见证人数」
 *   5. 一条 FLAG 多名见证人依次见证：某人判完后，窗口没结束，
 *      其余测试账号仍可继续判
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const R = require('../src/domain/rules');
const { BizError, ERR, addDays, todayStr } = require('../src/utils');
const { issueToken } = require('../src/middleware/auth');

/** 懒加载 devtool（它依赖很多东西，没用到的时候不要加载） */
function devtool() {
  return require('../devtool/service');
}

const ACTIVE_STATUS = ['prep', 'running', 'settling'];
const DECISION_TEXT = { pass: '通过', doubt: '存疑', cheat: '作弊' };
const WITNESS_STATUS_TEXT = {
  invited: '已邀请，待回应',
  accepted: '已接受',
  declined: '已拒绝',
  removed: '已移除',
};
const APPLICANT_STATUS_TEXT = { applied: '待处理', accepted: '已接受', declined: '已拒绝' };

/* ---------------------------------------------------------------------------
 * 一、基础：找测试账号 / 判断某个用户是不是测试账号
 * ------------------------------------------------------------------------ */

/**
 * 按编号找【测试账号】—— 找不到就拒绝
 * ⚠️ 这是整个弹窗的安全闸：所有动作的第一步都是它。
 */
async function mustTestAccount(accountNo) {
  const acc = await devtool().findAccountByNo(accountNo);
  if (!acc) {
    throw new BizError(ERR.NOT_FOUND, '只能操作测试账号：找不到测试账号 ' + accountNo);
  }
  return acc;
}

/** 一批用户 id → { userId: { nickname, avatar, credit, isTest, accountNo } } */
async function loadUserBriefs(ids) {
  const out = {};
  const uniq = Array.from(new Set((ids || []).filter(Boolean)));
  const dt = devtool();
  for (const id of uniq) {
    const u = await db.queryOne(
      'SELECT id, nickname, avatar_url, credit_score, user_type, openid FROM `user` WHERE id = ?',
      [id]
    );
    if (!u) continue;
    const ta = await db.queryOne('SELECT account_no FROM test_account WHERE user_id = ?', [id]);
    out[id] = {
      userId: id,
      nickname: u.nickname || '',
      avatar: u.avatar_url || '',
      creditScore: Number(u.credit_score) || 0,
      isTest: dt.isTestUser(u) && !!ta,
      accountNo: ta ? ta.account_no : '',
    };
  }
  return out;
}

async function activeFlagOf(userId) {
  const rows = await db.query(
    `SELECT * FROM flag WHERE user_id = ? AND status IN ('prep','running','settling')
      ORDER BY created_at DESC`,
    [userId]
  );
  return rows && rows.length ? rows[0] : null;
}

/** 这个局必须是该测试账号自己的 */
async function mustOwnFlag(acc, flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== acc.user_id) {
    throw new BizError(ERR.FORBIDDEN, '这不是测试账号 ' + acc.account_no + ' 的局，后台不能替别人操作');
  }
  return f;
}

/* ---------------------------------------------------------------------------
 * 二、一个局的「见证视图」：名册 + 招募/申请 + 每个节点的见证进度
 * ------------------------------------------------------------------------ */

async function buildFlagView(f, opt) {
  const viewerId = opt && opt.viewerId ? opt.viewerId : '';
  const period = R.PERIODS[Number(f.period_days)];
  const ended = ['success', 'failed', 'cancelled'].indexOf(f.status) >= 0;

  /* ---- 名册 ---- */
  const fwRows = await db.query(
    'SELECT * FROM flag_witness WHERE flag_id = ? ORDER BY invited_at ASC',
    [f.id]
  );
  const verdicts = await db.query('SELECT * FROM verdict WHERE flag_id = ?', [f.id]);
  const recruit = await db.queryOne(
    `SELECT * FROM recruit WHERE flag_id = ? AND status = 'open' LIMIT 1`,
    [f.id]
  );
  const lastRecruit = recruit || (await db.queryOne(
    'SELECT * FROM recruit WHERE flag_id = ? ORDER BY created_at DESC LIMIT 1',
    [f.id]
  ));
  const appRows = lastRecruit
    ? await db.query(
      'SELECT * FROM recruit_applicant WHERE recruit_id = ? ORDER BY created_at ASC',
      [lastRecruit.id]
    )
    : [];

  const briefs = await loadUserBriefs(
    (fwRows || []).map(function (w) { return w.user_id; })
      .concat((appRows || []).map(function (a) { return a.user_id; }))
      .concat([f.user_id])
  );
  function brief(uid) {
    return briefs[uid] || { userId: uid, nickname: '', avatar: '', creditScore: 0, isTest: false, accountNo: '' };
  }

  const roster = (fwRows || [])
    .filter(function (w) { return w.user_id !== f.user_id; })
    .map(function (w) {
      const b = brief(w.user_id);
      return Object.assign({}, b, {
        status: w.status,
        statusText: WITNESS_STATUS_TEXT[w.status] || w.status,
        invitedAt: w.invited_at,
        expireAt: w.expire_at,
      });
    });
  const accepted = roster.filter(function (w) { return w.status === 'accepted'; });

  const applicants = (appRows || [])
    .filter(function (a) { return !lastRecruit || a.user_id !== lastRecruit.publisher_id; })
    .map(function (a) {
      const b = brief(a.user_id);
      /* 2026-12-07：招募已关闭（筹备期结束 / 取消）时，没处理的申请已作废 */
      const expired = a.status === 'applied' && lastRecruit && lastRecruit.status !== 'open';
      return Object.assign({}, b, {
        status: expired ? 'expired' : a.status,
        statusText: expired ? '招募已结束，已作废' : (APPLICANT_STATUS_TEXT[a.status] || a.status),
        appliedAt: a.created_at,
      });
    });

  /* ---- 每个节点 ---- */
  const nodes = [];
  const days = period ? period.nodeDays : [];
  for (let i = 0; i < days.length; i++) {
    const idx = i + 1;
    const day = days[i];
    const nodeDate = addDays(f.start_date, day - 1);
    const ck = await db.queryOne(
      'SELECT id, status, passed_at, photo_url, weight, note FROM checkin WHERE flag_id = ? AND day_index = ?',
      [f.id, day]
    );
    /* 2026-12-07：还没到的节点不展示（节点日还没到、也没有打卡）*/
    if (!ck && String(nodeDate) > todayStr()) continue;
    const ckStatus = ck ? ck.status : 'none';
    /* 见证人要对着照片判 —— 主图 + 多图 */
    const photos = [];
    if (ck && ck.photo_url) photos.push(ck.photo_url);
    if (ck) {
      const extra = await db.query(
        'SELECT photo_url FROM checkin_photo WHERE checkin_id = ? ORDER BY slot ASC',
        [ck.id]
      );
      (extra || []).forEach(function (p) {
        if (p.photo_url && photos.indexOf(p.photo_url) < 0) photos.push(p.photo_url);
      });
    }
    /* 2026-12-07：倒计时从「这天打卡审核通过」才开始算；没通过 → 没有截止时间 */
    const windowStarted = !!(ck && ck.status === 'ok');
    const deadlineAt = windowStarted ? R.judgeDeadlineByCheckin(ck.passed_at, nodeDate) : null;
    const closed = windowStarted ? new Date(deadlineAt).getTime() <= Date.now() : false;

    const nv = (verdicts || []).filter(function (v) {
      return Number(v.node_index) === idx && v.decision;
    });
    const byWitness = {};
    nv.forEach(function (v) { byWitness[v.witness_id] = v; });

    const votes = accepted.map(function (w) {
      const v = byWitness[w.userId];
      const decision = v ? v.decision : null;
      /* ⚠️ 只有【测试账号】才给操作按钮 —— 后台不替正式用户判定 */
      const canVerdict = !!(w.isTest && !decision && ckStatus === 'ok' && !closed && !ended);
      return {
        userId: w.userId,
        nickname: w.nickname,
        isTest: w.isTest,
        accountNo: w.accountNo,
        decision: decision,
        decisionText: decision ? DECISION_TEXT[decision] : '',
        reason: v ? v.reason || '' : '',
        canVerdict: canVerdict,
      };
    });
    const doneCount = votes.filter(function (v) { return !!v.decision; }).length;

    /* 节点状态文案 */
    let stateText;
    if (ckStatus === 'rejected') stateText = '发起人断卡，无需见证';
    else if (ckStatus !== 'ok') stateText = ckStatus === 'none' ? '节点未到 / 还没打卡' : '还没打卡成功';
    else if (closed) stateText = '判定窗口已结束';
    else stateText = '见证中';

    /* 作弊 / 存疑 → 人工审核情况 */
    let auditText = '';
    const flagged = nv.some(function (v) { return v.decision === 'cheat' || v.decision === 'doubt'; });
    if (ck && flagged) {
      const au = await db.queryOne(
        `SELECT status FROM audit WHERE biz_type = 'checkin' AND biz_id = ?
          ORDER BY created_at DESC LIMIT 1`,
        [ck.id]
      );
      auditText = !au ? '已转人工审核（待入队）'
        : (au.status === 'pending' ? '已转人工审核（待审）'
          : (au.status === 'approved' ? '人工审核：打卡通过' : '人工审核：打卡不通过'));
    }

    nodes.push({
      index: idx,
      day: day,
      date: nodeDate,
      checkinStatus: ckStatus,
      photos: photos,
      weight: ck && ck.weight !== undefined && ck.weight !== null ? Number(ck.weight) : null,
      note: ck ? ck.note || '' : '',
      deadlineAt: deadlineAt,
      closed: closed,
      stateText: stateText,
      /* ---- 见证人数统计（用户要求）---- */
      shouldTotal: accepted.length,   /* 本节点应证总人数 */
      doneCount: doneCount,           /* 已完成见证人数 */
      votes: votes,
      auditText: auditText,
    });
  }

  /* ---- 「我见证的局」视角（viewerId）：只看自己，看不到其他见证人 ----
   *   用户要求：我见证的局里，其他人的见证情况不需要看到。
   *   所以在这里【服务端直接剥掉】—— 名册 / 申请 / 别人的判定 / 人数统计都不返回，
   *   前端想显示也拿不到。只留「我自己」这一票和能不能判。 */
  if (viewerId) {
    const mineOnly = nodes.map(function (n) {
      const mine = n.votes.filter(function (v) { return v.userId === viewerId; })[0] || null;
      const mineFlagged = !!(mine && (mine.decision === 'cheat' || mine.decision === 'doubt'));
      return {
        index: n.index,
        day: n.day,
        date: n.date,
        checkinStatus: n.checkinStatus,
        photos: n.photos,
        weight: n.weight,
        note: n.note,
        deadlineAt: n.deadlineAt,
        closed: n.closed,
        stateText: n.stateText,
        auditText: mineFlagged ? n.auditText : '',
        mine: mine
          ? {
            decision: mine.decision,
            decisionText: mine.decisionText,
            reason: mine.reason,
            canVerdict: mine.canVerdict,
            accountNo: mine.accountNo,
          }
          : null,
      };
    });
    return {
      flagId: f.id,
      title: f.title,
      status: f.status,
      periodDays: Number(f.period_days) || 0,
      startDate: f.start_date,
      owner: brief(f.user_id),
      nodes: mineOnly,
    };
  }

  const isPrep = f.status === 'prep';
  return {
    flagId: f.id,
    title: f.title,
    status: f.status,
    periodDays: Number(f.period_days) || 0,
    startDate: f.start_date,
    tier: f.tier,
    owner: brief(f.user_id),
    isPrep: isPrep,
    acceptedCount: accepted.length,
    witnessMax: R.WITNESS_MAX,
    /* 2026-12-07：没有固定截止时间了 —— 招募跟着筹备期走 */
    recruit: recruit ? { open: true, id: recruit.id } : { open: false },
    /* ---- 哪些动作现在能做（名单只在筹备期可改，之后冻结）---- */
    canRecruit: isPrep && !recruit,
    canInvite: isPrep,
    canAccept: isPrep,
    applicants: applicants,
    roster: roster,
    nodes: nodes,
  };
}

/* ---------------------------------------------------------------------------
 * 三、弹窗的全部数据
 * ------------------------------------------------------------------------ */

async function getPanel(accountNo) {
  const acc = await mustTestAccount(accountNo);

  /* ---- 我发起的局 ---- */
  const myRow = await activeFlagOf(acc.user_id);
  const myFlag = myRow ? await buildFlagView(myRow) : null;

  /* ---- 我收到的邀请（待回应）---- */
  const inviteRows = await db.query(
    `SELECT * FROM flag_witness WHERE user_id = ? AND status = 'invited' ORDER BY invited_at DESC`,
    [acc.user_id]
  );
  const invites = [];
  for (const w of inviteRows || []) {
    const f = await db.queryOne('SELECT id, title, user_id, status FROM flag WHERE id = ?', [w.flag_id]);
    if (!f || ACTIVE_STATUS.indexOf(f.status) < 0) continue;
    const owner = (await loadUserBriefs([f.user_id]))[f.user_id];
    const expired = !!(w.expire_at && new Date(w.expire_at).getTime() < Date.now());
    invites.push({
      flagId: f.id,
      title: f.title,
      ownerName: owner ? owner.nickname : '',
      ownerIsTest: owner ? owner.isTest : false,
      invitedAt: w.invited_at,
      expireAt: w.expire_at,
      expired: expired,
      /* 局不在筹备期了也接不了（名单已冻结） */
      canRespond: !expired && f.status === 'prep',
    });
  }

  /* ---- 我作为见证人的局（已接受）---- */
  const accRows = await db.query(
    `SELECT * FROM flag_witness WHERE user_id = ? AND status = 'accepted'`,
    [acc.user_id]
  );
  const asWitness = [];
  for (const w of accRows || []) {
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [w.flag_id]);
    if (!f || f.user_id === acc.user_id || ACTIVE_STATUS.indexOf(f.status) < 0) continue;
    asWitness.push(await buildFlagView(f, { viewerId: acc.user_id }));
  }

  return {
    account: {
      accountNo: acc.account_no,
      userId: acc.user_id,
      nickname: acc.user_nickname || acc.nickname || '',
    },
    myFlag: myFlag,
    invites: invites,
    asWitness: asWitness,
  };
}

/* ---------------------------------------------------------------------------
 * 四、邀请候选：全部用户（测试 + 正式）
 * ------------------------------------------------------------------------ */

async function candidates(p) {
  const acc = await mustTestAccount(p.accountNo);
  const f = await mustOwnFlag(acc, p.flagId);
  const q = String(p.q || '').trim().slice(0, 30);
  const limit = Math.max(1, Math.min(500, Number(p.limit) || 300));

  const rows = q
    ? await db.query(
      'SELECT id, nickname, avatar_url, credit_score, user_type, openid FROM `user` WHERE nickname LIKE ? ORDER BY created_at DESC LIMIT ' + limit,
      ['%' + q + '%']
    )
    : await db.query(
      'SELECT id, nickname, avatar_url, credit_score, user_type, openid FROM `user` ORDER BY created_at DESC LIMIT ' + limit
    );

  const taRows = await db.query('SELECT user_id, account_no FROM test_account');
  const taMap = {};
  (taRows || []).forEach(function (t) { taMap[t.user_id] = t.account_no; });

  const fwRows = await db.query('SELECT user_id, status FROM flag_witness WHERE flag_id = ?', [f.id]);
  const rel = {};
  (fwRows || []).forEach(function (w) { rel[w.user_id] = w.status; });

  const dt = devtool();
  const list = (rows || [])
    .filter(function (u) { return u.id !== f.user_id; })   /* 自己不能当自己的见证 */
    .map(function (u) {
      const isTest = dt.isTestUser(u) && !!taMap[u.id];
      return {
        userId: u.id,
        nickname: u.nickname || '',
        avatar: u.avatar_url || '',
        creditScore: Number(u.credit_score) || 0,
        isTest: isTest,
        accountNo: taMap[u.id] || '',
        relation: rel[u.id] || '',
        relationText: rel[u.id] ? (WITNESS_STATUS_TEXT[rel[u.id]] || rel[u.id]) : '',
      };
    });
  /* 测试账号在前（按编号），正式用户在后 */
  list.sort(function (a, b) {
    if (a.isTest !== b.isTest) return a.isTest ? -1 : 1;
    return String(a.accountNo).localeCompare(String(b.accountNo));
  });
  return { list: list, total: list.length };
}

/* ---------------------------------------------------------------------------
 * 五、动作（全部以测试账号的身份调既有业务接口）
 * ------------------------------------------------------------------------ */

async function tokenOf(acc) {
  return (await issueToken(acc.user_id)).token;
}

/** 发起招募 */
async function recruitOpen(p) {
  const acc = await mustTestAccount(p.accountNo);
  const f = await mustOwnFlag(acc, p.flagId);
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '筹备期已结束，见证席名单已冻结，不能再招募');
  }
  const r = await devtool().callApi('/api/witness/recruit', {
    method: 'POST',
    token: await tokenOf(acc),
    body: { flagId: f.id },
  });
  return { id: r.data && r.data.id, msg: r.msg || '招募已发布' };
}

/**
 * 全部「招募中」的 FLAG（别人的局）—— 测试账号可以申请成为这些局的见证席
 * ---------------------------------------------------------------------------
 *   口径跟小程序广场「招募中」页一致：
 *     · 局在筹备期、招募开着
 *     · 不含这个账号自己的局
 *   每一条带「我跟这一局的关系」：能不能申请 / 已申请 / 已邀请 / 已是见证席
 */
async function listRecruiting(accountNo) {
  const acc = await mustTestAccount(accountNo);
  const allRows = await db.query(
    `SELECT r.id AS recruit_id, r.created_at AS recruit_at, f.id, f.title, f.user_id,
            f.period_days, f.tier, f.created_at
       FROM recruit r JOIN flag f ON f.id = r.flag_id
      WHERE r.status = 'open' AND f.status = 'prep'
      ORDER BY r.created_at DESC`
  );
  /* 不含自己的局（在 JS 里过滤，口径一目了然） */
  const rows = (allRows || []).filter(function (x) { return x.user_id !== acc.user_id; });
  const briefs = await loadUserBriefs((rows || []).map(function (x) { return x.user_id; }));
  const list = [];
  for (const x of rows || []) {
    const ap = await db.queryOne(
      'SELECT status FROM recruit_applicant WHERE recruit_id = ? AND user_id = ?',
      [x.recruit_id, acc.user_id]
    );
    const fw = await db.queryOne(
      'SELECT status FROM flag_witness WHERE flag_id = ? AND user_id = ?',
      [x.id, acc.user_id]
    );
    const accepted = await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [x.id]
    );
    let my = '';
    if (fw && fw.status === 'accepted') my = 'accepted';
    else if (fw && fw.status === 'invited') my = 'invited';
    else if (ap && ap.status === 'accepted') my = 'accepted';
    else if (ap && ap.status === 'applied') my = 'applied';
    else if (ap && ap.status === 'declined') my = 'declined';
    const owner = briefs[x.user_id] || { nickname: '', isTest: false, accountNo: '' };
    list.push({
      flagId: x.id,
      title: x.title,
      periodDays: Number(x.period_days) || 0,
      tier: x.tier,
      owner: owner,
      witnessCount: Number(accepted && accepted.c) || 0,
      witnessMax: R.WITNESS_MAX,
      recruitAt: x.recruit_at,
      myStatus: my,
      myStatusText: ({
        accepted: '已是见证席', invited: '已邀请，待回应',
        applied: '已申请，待发起人通过', declined: '申请被拒绝',
      })[my] || '',
      /* 没关系 / 之前被拒绝 → 不能重复申请（后端也会拦：已报名过） */
      canApply: !my,
    });
  }
  return { list: list, total: list.length };
}

/** 以测试账号的身份申请成为某个招募中 FLAG 的见证席（走既有业务接口，规则原样生效） */
async function applyRecruiting(p) {
  const acc = await mustTestAccount(p.accountNo);
  if (!p.flagId) throw new BizError(ERR.PARAM, '缺少 flagId');
  const f = await db.queryOne('SELECT user_id, status FROM flag WHERE id = ?', [p.flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id === acc.user_id) {
    throw new BizError(ERR.FORBIDDEN, '不能申请自己的局');
  }
  const r = await devtool().callApi('/api/witness/join-flag', {
    method: 'POST',
    token: await tokenOf(acc),
    body: { flagId: p.flagId },
  });
  return { msg: r.msg || '申请已提交' };
}

/** 发起见证邀请（被邀请的可以是任何用户） */
async function invite(p) {
  const acc = await mustTestAccount(p.accountNo);
  const f = await mustOwnFlag(acc, p.flagId);
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '筹备期结束后不能再邀请见证席');
  }
  const ids = Array.from(new Set(Array.isArray(p.userIds) ? p.userIds.map(String) : []))
    .filter(function (id) { return id && id !== f.user_id; });
  if (!ids.length) throw new BizError(ERR.PARAM, '请选择要邀请的用户');
  if (ids.length > 100) throw new BizError(ERR.PARAM, '一次最多邀请 100 人');

  for (const id of ids) {
    const u = await db.queryOne('SELECT id FROM `user` WHERE id = ?', [id]);
    if (!u) throw new BizError(ERR.NOT_FOUND, '用户不存在：' + id);
  }
  const r = await devtool().callApi('/api/witness/invite', {
    method: 'POST',
    token: await tokenOf(acc),
    body: { flagId: f.id, userIds: ids },
  });
  return { invited: (r.data && r.data.invited) || 0, msg: r.msg || '邀请已发出' };
}

/** 接受 / 拒绝一条见证申请（报名） */
async function handleApplicant(p) {
  const acc = await mustTestAccount(p.accountNo);
  const f = await mustOwnFlag(acc, p.flagId);
  const action = String(p.action || '');
  if (action !== 'accept' && action !== 'decline') {
    throw new BizError(ERR.PARAM, '动作只能是 accept 或 decline');
  }
  if (action === 'accept' && f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '筹备期已结束，见证席名单已冻结，不能再接受申请');
  }
  const rec = await db.queryOne(
    'SELECT * FROM recruit WHERE flag_id = ? ORDER BY created_at DESC LIMIT 1',
    [f.id]
  );
  if (!rec) throw new BizError(ERR.NOT_FOUND, '这一局还没有发起过招募');

  const r = await devtool().callApi(
    action === 'accept' ? '/api/witness/recruit/accept' : '/api/witness/recruit/decline',
    {
      method: 'POST',
      token: await tokenOf(acc),
      body: { recruitId: rec.id, userId: String(p.userId || '') },
    }
  );
  return { msg: r.msg || (action === 'accept' ? '已接受' : '已拒绝') };
}

/** 测试账号接受 / 拒绝收到的见证邀请 */
async function respondInvite(p) {
  const acc = await mustTestAccount(p.accountNo);
  const r = await devtool().callApi('/api/witness/respond', {
    method: 'POST',
    token: await tokenOf(acc),
    body: { flagId: p.flagId, accept: !!p.accept },
  });
  return { msg: r.msg || (p.accept ? '已接受' : '已拒绝') };
}

/**
 * 以测试账号的身份提交判定
 *
 * ⚠️ 除了业务接口自己的硬边界，这里再加一道：
 *   判定窗口（打卡通过后 48 小时）结束了就不再让判 ——
 *   窗口没结束时，其余测试账号仍然可以继续见证（互不影响）。
 */
async function verdict(p) {
  const acc = await mustTestAccount(p.accountNo);
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [p.flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  const period = R.PERIODS[Number(f.period_days)];
  const n = Number(p.nodeIndex);
  if (period && Number.isInteger(n) && n >= 1 && n <= period.judgeCount) {
    const day = period.nodeDays[n - 1];
    const ck = await db.queryOne(
      'SELECT status, passed_at FROM checkin WHERE flag_id = ? AND day_index = ?',
      [f.id, day]
    );
    if (ck && ck.status === 'ok') {
      const nodeDate = addDays(f.start_date, day - 1);
      if (R.isJudgeWindowClosedByCheckin(ck.passed_at, nodeDate)) {
        throw new BizError(ERR.CONFLICT, '这个节点的判定窗口已经结束了，不能再见证');
      }
    }
  }

  const r = await devtool().witnessVerdict({
    accountNo: acc.account_no,
    flagId: p.flagId,
    nodeIndex: p.nodeIndex,
    decision: p.decision,
    reason: p.reason,
  });
  const toAudit = p.decision === 'cheat' || p.decision === 'doubt';
  logger.info('网页后台：测试账号见证判定', {
    accountNo: acc.account_no, flagId: p.flagId, node: n, decision: p.decision,
  });
  return { msg: r.msg || '判定已提交', toAudit: toAudit };
}

module.exports = {
  getPanel,
  candidates,
  recruitOpen,
  listRecruiting,
  applyRecruiting,
  invite,
  handleApplicant,
  respondInvite,
  verdict,
  /* 测试用 */
  buildFlagView,
};
