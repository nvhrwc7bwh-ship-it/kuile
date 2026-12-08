/**
 * 亏了 · 正式上线版 · 资料卡服务（Phase 2）
 * ===========================================================================
 * 【这个文件解决什么】
 *   demo 的「我的」页和「Ta 的主页」用的是【同一张资料卡】：
 *     左头像 + 右三行（名字 / ID号 / 性别·年龄·省份·加入亏了XX天）
 *     + 三格社交数据（累计点赞 / 关注我 / 我见证过）
 *   所以这两个页面的数据形状必须完全一致 —— 写两份逻辑必然走形。
 *   本文件是这套数据的【唯一出处】，两个路由都调它。
 *
 * 【为什么要单独成文件】
 *   「累计点赞」「关注我」「我见证过」这三个数都要跨表统计
 *   （like / flag / follow / flag_witness），写成 SQL 子查询散在两个路由里
 *   会抄错 —— 而且「关注我」的方向特别容易写反：
 *     · 关注我   = 有多少人关注了【他】  → COUNT(follow WHERE to_user = 他)
 *     · 我关注了 = 他关注了哪些人        → COUNT(follow WHERE from_user = 他)
 *   demo 明确要的是前者。这里在函数注释里写死，避免以后抄反。
 *
 * 【ID号（user_code）】
 *   demo 是「ID：A7K3M9」这种 6 位大写字母数字。
 *   后端在用户首次登录时生成（auth.js 里调 ensureUserCode），
 *   生成时检查唯一性 —— 因为 001 建出来的老用户这一列全是空串。
 * ===========================================================================
 */
const db = require('../db');
const R = require('../domain/rules');

/* ---------------------------------------------------------------------------
 * 一、ID号
 * ------------------------------------------------------------------------- */

/** ID号用的字符集（去掉 0/O/1/I 这些容易看错的） */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * 生成一个 6 位 ID号
 * ⚠️ 不用 crypto.randomUUID 之类 —— 短码要能被人念出来、报给客服。
 */
function randomCode(len = 6) {
  let s = '';
  for (let i = 0; i < len; i++) {
    s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return s;
}

/**
 * 确保用户有 ID号；没有就生成一个
 * @returns {Promise<string>} 用户当前的 ID号
 */
async function ensureUserCode(userId) {
  const u = await db.queryOne('SELECT user_code FROM user WHERE id = ?', [userId]);
  if (!u) return '';
  if (u.user_code) return u.user_code;

  /* 生成时检查唯一性 —— 撞了就再换一个（最多 10 次） */
  for (let i = 0; i < 10; i++) {
    const code = randomCode();
    const hit = await db.queryOne('SELECT id FROM user WHERE user_code = ?', [code]);
    if (!hit) {
      await db.execute('UPDATE user SET user_code = ? WHERE id = ?', [code, userId]);
      return code;
    }
  }
  /* 极端情况（10 次都撞）—— 退回到带用户 ID 后缀的号，保证一定有号 */
  const fallback = randomCode(4) + userId.slice(-2).toUpperCase();
  await db.execute('UPDATE user SET user_code = ? WHERE id = ?', [fallback, userId]);
  return fallback;
}

/* ---------------------------------------------------------------------------
 * 二、加入天数
 * ------------------------------------------------------------------------- */

/**
 * 我加入「亏了」多少天了
 * ⚠️ 口径：按【注册时间】算，不是「第一次立 Flag 的时间」——
 *    demo 的 myDaysInApp() 用的是 ME.profile.joinedAt（注册日）。
 */
function daysInApp(createdAt) {
  if (!createdAt) return 0;
  const t = new Date(createdAt).getTime();
  if (!Number.isFinite(t)) return 0;
  const diff = Math.floor((Date.now() - t) / 86400000);
  return diff > 0 ? diff : 0;
}

/* ---------------------------------------------------------------------------
 * 三、社交统计（三个数）
 * ------------------------------------------------------------------------- */

/**
 * 某个用户的三个社交数字
 * ---------------------------------------------------------------------------
 * ① 累计点赞 = 他发起的所有 Flag 收到的点赞数之和
 *    —— 不是「他点过多少次赞」，是「别人给他点了多少赞」。
 * ② 关注我   = 有多少人关注了他
 *    ⚠️ 方向：follow.to_user = 他。
 *    —— demo 用户口径明确说「关注」这一格指的是「用户被关注的数量」。
 * ③ 我见证过 = 他当过见证席的局数
 *    —— flag_witness 里 status = 'accepted'（已接受邀约并参与）的局数。
 *
 * @param {string} userId
 * @returns {Promise<{likeCount:number, followerCount:number, witnessCount:number}>}
 */
async function socialStats(userId) {
  /* ① 累计点赞
     flag 表自带 like_count（写入时维护的冗余计数），直接 SUM。
     ⚠️ 不要写成「COUNT(like 表的行数)」—— 那算的是「有多少条点赞记录」，
        而不是「有多少个赞」（一条记录也只有一个赞，但两处口径容易混）。 */
  const likeTotal = await db.queryOne(
    'SELECT COALESCE(SUM(like_count), 0) AS c FROM flag WHERE user_id = ?',
    [userId]
  );

  /* ② 关注我（有多少人关注了他） */
  const followerRow = await db.queryOne(
    'SELECT COUNT(*) AS c FROM follow WHERE to_user = ?',
    [userId]
  );

  /* ③ 我见证过 */
  const witnessRow = await db.queryOne(
    `SELECT COUNT(DISTINCT flag_id) AS c
       FROM flag_witness WHERE user_id = ? AND status = 'accepted'`,
    [userId]
  );

  return {
    likeCount: Number(likeTotal.c) || 0,
    followerCount: Number(followerRow.c) || 0,
    witnessCount: Number(witnessRow.c) || 0,
  };
}

/* ---------------------------------------------------------------------------
 * 四、资料卡（一张卡，两个页面共用）
 * ------------------------------------------------------------------------- */

/**
 * 组装一张资料卡的数据
 * @param {object} u        user 表的一行
 * @param {object} opts
 * @param {boolean} opts.isMe       看的是不是自己
 * @param {boolean} opts.isFollowing 我有没有关注他
 * @returns {Promise<object>} 资料卡数据
 */
async function buildProfileCard(u, opts = {}) {
  const stats = await socialStats(u.id);
  return {
    id: u.id,
    name: u.nickname,
    avatar: u.avatar_url,
    userCode: u.user_code || '',
    gender: u.gender || '保密',
    age: u.age === null || u.age === undefined ? null : Number(u.age),
    province: u.province || '中国',
    bio: u.bio || '',
    daysInApp: daysInApp(u.created_at),
    /* 三格社交数据 */
    likeCount: stats.likeCount,
    followerCount: stats.followerCount,
    witnessCount: stats.witnessCount,
    isMe: !!opts.isMe,
    isFollowing: !!opts.isFollowing,
  };
}

/* ---------------------------------------------------------------------------
 * 五、信用分面板
 * ------------------------------------------------------------------------- */

/**
 * 信用分面板的数据（demo: credit-panel）
 * ---------------------------------------------------------------------------
 *   · 大数字 + 等级徽标
 *   · 到顶：「已到顶」；未到顶：下一档权益提示（再加 N 分到「X」：上限…）
 *   · 进度条（60 → 100 映射到 0% → 100%）
 *   · 刻度：60 / 80 优秀 / 90 卓越
 */
function creditPanel(score) {
  const s = Number(score) || 0;
  /* 从高到低：找当前档用 find(s >= min)
   * 从低到高：找下一档用「第一个 min > s」——
   * ⚠️ 不能在降序列上 find(s < min)，否则 57 会先命中 90，gap 变成 33。 */
  const tiersDesc = [
    { min: 90, name: '卓越', cls: 'lv-excellent' },
    { min: 80, name: '优秀', cls: 'lv-great' },
    { min: 70, name: '良好', cls: 'lv-good' },
    { min: 60, name: '普通', cls: 'lv-normal' },
    { min: 45, name: '受限', cls: 'lv-limited' },
  ];
  /* 越界兜底【向下】落到最低档 —— 绝不能给最高权限（资损） */
  const tier = tiersDesc.find(t => s >= t.min) || tiersDesc[tiersDesc.length - 1];
  const tiersAsc = tiersDesc.slice().reverse();
  const next = tiersAsc.find(t => t.min > s);
  const gap = next ? next.min - s : 0;

  let nextHint = '';
  if (next) {
    const rule = R.CREDIT_TIER_RULES[next.name] || {};
    const depositMax = Number(rule.depositMax) || 0;
    const failPct = Math.round((Number(rule.failRate) || 0) * 100);
    const periods = rule.periods || [];
    const maxDays = periods.length ? periods[periods.length - 1] : 0;
    nextHint = '再加 ' + gap + ' 分到「' + next.name + '」：上限 ¥'
      + depositMax + ' · 失败扣 ' + failPct + '% · 可立 ' + maxDays + ' 天';
  }

  return {
    score: s,
    tierName: tier.name,
    tierCls: tier.cls,
    /* 已到顶 or 还差多少分 */
    atTop: !next,
    nextAt: next ? next.min : 100,
    gap: gap,
    nextTierName: next ? next.name : '',
    nextHint: nextHint,
    /* 进度条百分比（60 → 100 映射 0 → 100） */
    percent: Math.max(0, Math.min(100, ((s - 60) / 40) * 100)),
    /* 刻度尺上的三个标注 */
    scale: [
      { text: '60 普通' },
      { text: '80 优秀' },
      { text: '90 卓越' },
    ],
  };
}

module.exports = {
  ensureUserCode,
  randomCode,
  daysInApp,
  socialStats,
  buildProfileCard,
  creditPanel,
};
