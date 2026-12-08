/**
 * 亏了 · Flag 小程序码 + 分享落地加入见证席
 * ===========================================================================
 * 【产品口径 · 2026-12-08】
 *   立据「带码版」/ 分享卡片 → 进 pages/flag 邀请落地页。
 *   外人点「接受，当见证」→ joinFlagAsWitness 立刻 accepted（不必发起人再审）。
 *
 * 【怎么做】
 *   ① 调微信 getwxacodeunlimit，scene = flagId（≤32 字符，flg_ + 24hex = 29）
 *   ② 上传 COS，URL 写回 flag.wxacode_url
 *   ③ 下次直接复用，不再打微信
 *
 * 【为什么生成时顺手确保招募开着】
 *   发起人保存带码版 = 打算发出去招见证。
 *   筹备期自动开一条招募（截止 = prep_end_at），跟手动发布同一张表。
 * ===========================================================================
 */
const db = require('../db');
const logger = require('../logger');
const cos = require('./cos');
const wechatMp = require('./wechatMp');
const R = require('../domain/rules');
const { BizError, ERR, newId } = require('../utils');

const FLAG_PAGE = 'pages/flag/index';

/**
 * 筹备期：确保这一局有一条 open 的招募
 * @returns {Promise<object>} recruit 行
 */
async function ensureOpenRecruit(flagRow) {
  const open = await db.queryOne(
    `SELECT * FROM recruit WHERE flag_id = ? AND status = 'open'`,
    [flagRow.id]
  );
  if (open) return open;

  if (flagRow.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '这一局已经不在筹备期，不能再招见证席');
  }

  const id = newId('rc');
  /* 截止跟筹备期对齐 —— 筹备一结束，报名窗口也关 */
  const deadline = flagRow.prep_end_at
    ? new Date(flagRow.prep_end_at)
    : new Date(Date.now() + 24 * 3600 * 1000);

  await db.execute(
    `INSERT INTO recruit (id, flag_id, publisher_id, slots, deadline_at, status)
     VALUES (?, ?, ?, ?, ?, 'open')`,
    [id, flagRow.id, flagRow.user_id, R.WITNESS_MAX, deadline]
  );
  logger.info('筹备期自动开启见证席招募', { flagId: flagRow.id, recruitId: id });
  return db.queryOne('SELECT * FROM recruit WHERE id = ?', [id]);
}

/**
 * 取这一局的小程序码 URL（没有就生成）
 * @param {string} flagId
 * @returns {Promise<{url:string, created:boolean}>}
 */
async function getOrCreateWxacode(flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  /* 筹备期顺手开招募 —— 带码发出去就要能报名 */
  if (f.status === 'prep') {
    try {
      await ensureOpenRecruit(f);
    } catch (e) {
      /* 开招募失败不阻断出码（码至少还能进详情） */
      logger.warn('开招募失败（继续出码）', { flagId, err: e.message });
    }
  }

  /* 码里带「版本」（正式/体验/开发）。缓存只在版本一致时复用，
   * 否则从体验版切到正式版后，旧码还指着体验版，扫了打不开。 */
  const env = wechatMp.resolveEnvVersion();
  const keyMark = '/wxacode/' + env + '/';
  if (f.wxacode_url && String(f.wxacode_url).indexOf(keyMark) >= 0) {
    return { url: f.wxacode_url, created: false };
  }

  if (String(flagId).length > 32) {
    throw new BizError(ERR.PARAM, 'Flag ID 太长，放不进小程序码 scene');
  }

  const png = await wechatMp.getWxaCodeUnlimited({
    scene: flagId,
    page: FLAG_PAGE,
    envVersion: env,
  });

  const key = 'wxacode/' + env + '/' + flagId + '.png';
  const uploaded = await cos.putObject(png, key, 'image/png');
  const url = uploaded.url;

  await db.execute('UPDATE flag SET wxacode_url = ? WHERE id = ?', [url, flagId]);

  logger.info('Flag 小程序码已生成', { flagId, key, size: png.length });
  return { url: url, created: true };
}

/**
 * 别人加入这一局的见证席（分享/扫码进详情「接受，当见证」）
 * ---------------------------------------------------------------------------
 * 【2026-12-08 口径 · 方案 A】
 *   分享进来的人点同意 →【立刻 accepted】，发起人不必再点一次。
 *   坑位满 / 非筹备 / 自己的局 → 拒绝。
 */
async function joinFlagAsWitness(userId, flagId) {
  const flagService = require('./flagService');
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id === userId) {
    throw new BizError(ERR.FORBIDDEN, '不能当自己局的见证席');
  }
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '这一局已经开始了，不能再加入见证席');
  }

  const accepted = Number(
    (await db.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [flagId]
    )).c
  );
  if (accepted >= R.WITNESS_MAX) {
    throw new BizError(ERR.CONFLICT, `见证席最多 ${R.WITNESS_MAX} 位`);
  }

  const recruit = await ensureOpenRecruit(f);

  const already = await db.queryOne(
    'SELECT id, status FROM flag_witness WHERE flag_id = ? AND user_id = ?',
    [flagId, userId]
  );
  if (already && already.status === 'accepted') {
    throw new BizError(ERR.CONFLICT, '你已经是这个局的见证席了');
  }

  if (already) {
    await db.execute(
      `UPDATE flag_witness
          SET status = 'accepted', respond_at = NOW()
        WHERE id = ?`,
      [already.id]
    );
  } else {
    await db.execute(
      `INSERT INTO flag_witness (id, flag_id, user_id, status, invited_by, respond_at)
       VALUES (?, ?, ?, 'accepted', ?, NOW())`,
      [newId('fw'), flagId, userId, f.user_id]
    );
  }

  /* 报名表同步为 accepted（有则改，无则插） */
  const applicant = await db.queryOne(
    'SELECT id, status FROM recruit_applicant WHERE recruit_id = ? AND user_id = ?',
    [recruit.id, userId]
  );
  if (applicant) {
    if (applicant.status !== 'accepted') {
      await db.execute(
        `UPDATE recruit_applicant SET status = 'accepted' WHERE id = ?`,
        [applicant.id]
      );
    }
  } else {
    await db.execute(
      `INSERT INTO recruit_applicant (id, recruit_id, user_id, status)
       VALUES (?, ?, ?, 'accepted')`,
      [newId('ra'), recruit.id, userId]
    );
  }

  const t = await flagService.refreshTierByWitness(flagId);

  /* 通知发起人 */
  try {
    const joiner = await db.queryOne('SELECT nickname FROM user WHERE id = ?', [userId]);
    const name = (joiner && joiner.nickname) || '有人';
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'witness_joined', ?, ?, ?)`,
      [
        newId('ntf'),
        f.user_id,
        name + ' 已加入你的见证席',
        (f.title || '这一局') + ' · 见证席 +1',
        flagId,
      ]
    );
  } catch (e) {
    logger.warn('见证席加入通知失败', { flagId, err: e.message });
  }

  return {
    recruitId: recruit.id,
    status: 'accepted',
    tier: t && t.tier,
  };
}

module.exports = {
  ensureOpenRecruit,
  getOrCreateWxacode,
  joinFlagAsWitness,
  FLAG_PAGE,
};
