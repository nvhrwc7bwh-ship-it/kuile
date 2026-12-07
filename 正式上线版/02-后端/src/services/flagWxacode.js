/**
 * 亏了 · Flag 小程序码
 * ===========================================================================
 * 【产品口径 · 2026-12-07】
 *   立据「带码版」上的码，扫开后要进【这一局】的详情页（pages/flag/index），
 *   别人在详情页可以点「我想当见证」报名。
 *
 * 【怎么做】
 *   ① 调微信 getwxacodeunlimit，scene = flagId（≤32 字符，flg_ + 24hex = 29）
 *   ② 上传 COS，URL 写回 flag.wxacode_url
 *   ③ 下次直接复用，不再打微信
 *
 * 【为什么生成时顺手确保招募开着】
 *   发起人保存带码版 = 打算发出去招见证。
 *   若筹备期还没点「发布召集令」，别人扫进来点「参加」会失败。
 *   所以这里在筹备期自动开一条招募（截止 = prep_end_at），
 *   跟手动发布同一张表，发起人审报名流程不变。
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
 * 别人申请当这一局的见证席（详情页「我想当见证」）
 * ---------------------------------------------------------------------------
 *   跟 /recruit/apply 同一套业务规则，只是入口变成 flagId：
 *     · 筹备期自动开招募（若还没有）
 *     · 不能报自己的局
 *     · 已是见证 / 已报名 / 已有邀请 → 原样冲突提示
 */
async function joinFlagAsWitness(userId, flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id === userId) {
    throw new BizError(ERR.FORBIDDEN, '不能报名自己发布的召集令');
  }
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '这一局已经开始了，不能再申请当见证席');
  }

  const recruit = await ensureOpenRecruit(f);
  if (recruit.status !== 'open') {
    throw new BizError(ERR.CONFLICT, '招募已经结束了');
  }
  if (new Date(recruit.deadline_at).getTime() < Date.now()) {
    throw new BizError(ERR.CONFLICT, '招募已经截止了');
  }

  const exist = await db.queryOne(
    'SELECT id FROM recruit_applicant WHERE recruit_id = ? AND user_id = ?',
    [recruit.id, userId]
  );
  if (exist) throw new BizError(ERR.CONFLICT, '你已经报名过了');

  const already = await db.queryOne(
    'SELECT id, status FROM flag_witness WHERE flag_id = ? AND user_id = ?',
    [flagId, userId]
  );
  if (already) {
    if (already.status === 'accepted') {
      throw new BizError(ERR.CONFLICT, '你已经是这个局的见证席了');
    }
    throw new BizError(ERR.CONFLICT, '你已经收到这个局的见证席邀请，请先回应');
  }

  await db.execute(
    'INSERT INTO recruit_applicant (id, recruit_id, user_id, status) VALUES (?, ?, ?, \'applied\')',
    [newId('ra'), recruit.id, userId]
  );

  return { recruitId: recruit.id };
}

module.exports = {
  ensureOpenRecruit,
  getOrCreateWxacode,
  joinFlagAsWitness,
  FLAG_PAGE,
};
