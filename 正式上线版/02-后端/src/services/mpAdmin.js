/**
 * 小程序管理员 · 切测试号
 * ===========================================================================
 * 网页后台把正式用户写入 mp_admin；该用户可在小程序签发测试号 token。
 * ===========================================================================
 */
const db = require('../db');
const { issueToken } = require('../middleware/auth');
const { BizError, ERR } = require('../utils');

async function isMpAdmin(userId) {
  if (!userId) return false;
  const row = await db.queryOne(
    'SELECT user_id FROM mp_admin WHERE user_id = ?',
    [userId]
  );
  return !!row;
}

async function listMpAdmins() {
  const rows = await db.query(
    `SELECT a.user_id, a.note, a.created_at,
            u.nickname, u.avatar_url, u.openid, u.user_code
       FROM mp_admin a
       JOIN \`user\` u ON u.id = a.user_id
      ORDER BY a.created_at DESC`
  );
  return (rows || []).map(function (r) {
    return {
      userId: r.user_id,
      note: r.note || '',
      createdAt: r.created_at,
      nickname: r.nickname || '',
      avatarUrl: r.avatar_url || '',
      openid: r.openid || '',
      userCode: r.user_code || '',
    };
  });
}

/**
 * 设为 / 取消 小程序管理员（仅正式用户）
 */
async function setMpAdmin(userId, enabled, note) {
  if (!userId) throw new BizError(ERR.PARAM, '缺少用户 ID');
  const u = await db.queryOne(
    'SELECT id, user_type, nickname FROM `user` WHERE id = ?',
    [userId]
  );
  if (!u) throw new BizError(ERR.NOT_FOUND, '用户不存在');
  if (u.user_type !== 'real') {
    throw new BizError(ERR.PARAM, '只能把正式微信号设为小程序管理员');
  }

  if (enabled) {
    await db.execute(
      `INSERT INTO mp_admin (user_id, note) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE note = VALUES(note)`,
      [userId, String(note || '').slice(0, 128)]
    );
    return { userId: userId, enabled: true, nickname: u.nickname || '' };
  }

  await db.execute('DELETE FROM mp_admin WHERE user_id = ?', [userId]);
  return { userId: userId, enabled: false, nickname: u.nickname || '' };
}

async function getSwitchMeta(token) {
  if (!token) return null;
  return db.queryOne(
    'SELECT token, admin_user_id, account_no FROM session_switch WHERE token = ?',
    [token]
  );
}

/**
 * 当前请求是否具备「切测试号」能力
 *   · 本人是 mp_admin
 *   · 或当前会话已是切号态（仍可再切 / 切回）
 */
async function canSwitchTest(userId, token) {
  if (await isMpAdmin(userId)) return true;
  const sw = await getSwitchMeta(token);
  return !!(sw && sw.admin_user_id);
}

/**
 * 能否使用 1 元测试押金（测微信支付回调）
 *   · 本人是 mp_admin
 *   · 或当前会话是「管理员切到测试号」（按管理员身份放行）
 */
async function canMicroDeposit(userId, token) {
  if (await isMpAdmin(userId)) return true;
  const sw = await getSwitchMeta(token);
  if (sw && sw.admin_user_id && (await isMpAdmin(sw.admin_user_id))) return true;
  return false;
}

/** 可切换的测试号列表（精简） */
async function listSwitchableAccounts() {
  const rows = await db.query(
    `SELECT ta.account_no, ta.user_id, u.nickname, u.avatar_url, u.credit_score
       FROM test_account ta
       JOIN \`user\` u ON u.id = ta.user_id
      WHERE u.user_type = 'test'
      ORDER BY ta.account_no ASC`
  );
  return (rows || []).map(function (r) {
    return {
      accountNo: r.account_no,
      userId: r.user_id,
      nickname: r.nickname || ('测试号' + r.account_no),
      avatarUrl: r.avatar_url || '',
      creditScore: Number(r.credit_score) || 0,
      label: r.account_no + ' · ' + (r.nickname || '测试号'),
    };
  });
}

function tokenFromReq(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

/**
 * 切到测试号
 * @returns {{ token, expiresAt, user, switched, accountNo, adminUserId }}
 */
async function switchToTest(req, accountNo) {
  const no = String(accountNo || '').trim();
  if (!no) throw new BizError(ERR.PARAM, '请选择测试号');

  const curToken = tokenFromReq(req);
  const sw = await getSwitchMeta(curToken);
  const adminId = (sw && sw.admin_user_id) || req.userId;

  if (!(await isMpAdmin(adminId))) {
    throw new BizError(ERR.FORBIDDEN, '你不是小程序管理员');
  }

  const acc = await db.queryOne(
    `SELECT ta.account_no, ta.user_id, u.nickname, u.avatar_url, u.credit_score, u.flags_created, u.user_type
       FROM test_account ta
       JOIN \`user\` u ON u.id = ta.user_id
      WHERE ta.account_no = ?`,
    [no]
  );
  if (!acc || acc.user_type !== 'test') {
    throw new BizError(ERR.NOT_FOUND, '找不到这个测试号：' + no);
  }

  /* 作废当前会话，签发测试号会话并记下管理员 */
  if (curToken) {
    await db.execute('DELETE FROM session WHERE token = ?', [curToken]);
  }
  const issued = await issueToken(acc.user_id);
  await db.execute(
    'INSERT INTO session_switch (token, admin_user_id, account_no) VALUES (?, ?, ?)',
    [issued.token, adminId, acc.account_no]
  );

  const R = require('../domain/rules');
  return {
    token: issued.token,
    expiresAt: issued.expiresAt,
    switched: true,
    accountNo: acc.account_no,
    adminUserId: adminId,
    user: {
      id: acc.user_id,
      nickname: acc.nickname,
      avatarUrl: acc.avatar_url,
      creditScore: acc.credit_score,
      creditTier: R.creditTierOf(acc.credit_score),
      flagsCreated: acc.flags_created,
      isTestUser: true,
      accountNo: acc.account_no,
    },
  };
}

/**
 * 切回管理员微信身份
 */
async function switchBack(req) {
  const curToken = tokenFromReq(req);
  const sw = await getSwitchMeta(curToken);
  if (!sw || !sw.admin_user_id) {
    throw new BizError(ERR.PARAM, '当前不是测试号会话，无需切回');
  }

  const admin = await db.queryOne(
    'SELECT id, nickname, avatar_url, credit_score, flags_created FROM `user` WHERE id = ?',
    [sw.admin_user_id]
  );
  if (!admin) throw new BizError(ERR.NOT_FOUND, '管理员账号不存在');

  if (curToken) {
    await db.execute('DELETE FROM session WHERE token = ?', [curToken]);
  }
  const issued = await issueToken(admin.id);
  const R = require('../domain/rules');
  return {
    token: issued.token,
    expiresAt: issued.expiresAt,
    switched: false,
    accountNo: '',
    adminUserId: '',
    user: {
      id: admin.id,
      nickname: admin.nickname,
      avatarUrl: admin.avatar_url,
      creditScore: admin.credit_score,
      creditTier: R.creditTierOf(admin.credit_score),
      flagsCreated: admin.flags_created,
      isTestUser: false,
      accountNo: '',
    },
  };
}

module.exports = {
  isMpAdmin,
  listMpAdmins,
  setMpAdmin,
  getSwitchMeta,
  canSwitchTest,
  canMicroDeposit,
  listSwitchableAccounts,
  switchToTest,
  switchBack,
  tokenFromReq,
};
