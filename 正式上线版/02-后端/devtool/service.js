/**
 * 亏了 · 开发工具面板 · 业务服务
 * ===========================================================================
 * 【这个文件是什么】
 *   面板的「业务编排层」。所有对数据库 / 业务逻辑的操作都在这里，
 *   路由层（routes.js）只负责参数校验和返回。
 *
 * 【⚠️ 最重要的设计原则：对既有业务零影响】
 *   ① 本文件【不修改】任何既有文件的任何一行 —— 它只是【调用】它们。
 *   ② 所有数据库操作都走 src/db.js 的 query / queryOne / execute / transaction
 *      —— 不新建连接池、不重写数据库连接。
 *   ③ 所有业务规则都【复用】既有函数：
 *        flagService.createFlag   建局（含押金校验、新人保护、日期计算）
 *        flagService.submitCheckin 打卡（含 AI 判定触发）
 *        flagService.ensureCheckin  取/建当天打卡记录
 *        flagService.applyVerdict  判定写回（含 checked_days / streak 重算）
 *        R.calcDates              日期计算（UTC 口径，跟建局同一套）
 *        R.isNodeDay              节点日判定
 *      —— 不在这里【重写】一遍它们的规则。
 *   ④ 见证席流程走【进程内 HTTP 自调用】既有 /api/witness/* 接口，
 *      业务规则（5 位上限 / 48h TTL / 不能邀请自己 / 通知写入）100% 原样生效。
 *
 * 【⚠️ 关于「回溯日期」】
 *   面板可以创建「从 N 天前开始」的局 —— 这样才有几天打卡历史，
 *   广场上才有氛围。
 *   这属于【往测试数据里写指定的日期】，不是改业务逻辑：
 *     · 日期算法用 R.calcDates（跟建局同一个函数，UTC 口径一致）
 *     · 状态推进的步骤与 src/routes/admin.js 的 skipPrep 一致
 *       （admin.js 是既有文件，本文件是独立实现，两边互不调用）
 *   ⚠️ 服务器上的定时任务（syncLifecycles）会对「过去没打卡的���」判断卡。
 *      这是正常的业务规则，不是 bug —— 面板会把这件事写在界面上提醒。
 *
 * 【上线前清理】
 *   删掉整个 devtool/ 文件夹即可。既有文件一行都没改过。
 * ===========================================================================
 */
const db = require('../src/db');
const logger = require('../src/logger');
const cos = require('../src/services/cos');
const R = require('../src/domain/rules');
const flagService = require('../src/services/flagService');
const profileService = require('../src/services/profileService');
const { issueToken } = require('../src/middleware/auth');
const { newId, BizError, ERR } = require('../src/utils');

/* ---------------------------------------------------------------------------
 * 一、测试账号的判定口径
 * ---------------------------------------------------------------------------
 * 【双重条件】
 *   user_type = 'test'   —— 新加的列（004 迁移）
 *   id 前缀 usr_test_ 且 openid 前缀 test_openid_
 *
 * 为什么两个条件都要？
 *   只看 user_type → 万一以后有别的流程也写 user_type='test'，会被误当测试号。
 *   只看前缀       → 万一真实用户碰巧用了测试前缀，会被误删。
 *   两个同时满足才算 → 任何一种判定失效都不会误伤真实用户。
 * ------------------------------------------------------------------------ */
const TEST_ID_PREFIX = 'usr_test_';
const TEST_OPENID_PREFIX = 'test_openid_';

/* 候选池互动门槛 —— 必须跟 src/routes/witness.js 的 /pool/apply 一致 */
const POOL_MIN_INTERACTIONS = 10;

/** COS 上测试素材的专用前缀 —— 上线前在控制台按前缀批量删 */
const COS_PREFIX = 'devtool';

/* ---------------------------------------------------------------------------
 * 二、进程内 HTTP 自调用（见证席流程走既有接口）
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   见证席的业务规则全部写在 src/routes/witness.js 里，没有 service 层。
 *   如果面板直接写 SQL 调用，就等于把规则抄了一遍 —— 抄错一处就出 bug，
 *   而且以后规则变了面板不会跟着变。
 *
 * 【怎么解决】
 *   面板用测试账号的真实 session token，直接请求【本地业务后端】的 /api/witness/* 接口。
 *   → 下游 requireAuth 认出这是普通登录用户 → 全部既有规则原样执行。
 *   → 我们【一行业务代码都不用写】，也不用改 witness.js 一个字。
 *
 * 【目标端口】
 *   业务后端在 DEVTOOL_TARGET_PORT（默认 3000）。
 *   面板自己跑在 DEVTOOL_PORT（默认 3010）—— 两个进程互不干扰。
 * ------------------------------------------------------------------------ */

/** 业务后端端口（面板要调它） */
function targetPort() {
  return Number(process.env.DEVTOOL_TARGET_PORT) || Number(process.env.PORT) || 3000;
}

/**
 * 调用业务后端的一个 API
 *
 * @param {string} path   接口路径，如 '/api/witness/invite'
 * @param {object} opt    { method, token, body }
 * @returns {Promise<{code:number, msg:string, data:any}>}
 */
async function callApi(path, opt) {
  const o = opt || {};
  const url = 'http://127.0.0.1:' + targetPort() + path;

  const res = await fetch(url, {
    method: o.method || 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + o.token,
    },
    body: JSON.stringify(o.body || {}),
  });

  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    throw new BizError(ERR.SERVER, '接口返回了非 JSON 内容：' + text.slice(0, 200));
  }
  if (!body || typeof body.code !== 'number') {
    throw new BizError(ERR.SERVER, '接口返回格式异常');
  }
  if (body.code !== 0) {
    throw new BizError(body.code, body.msg || '接口调用失败');
  }
  return body;
}

/* ---------------------------------------------------------------------------
 * 三、账号管理
 * ------------------------------------------------------------------------ */

/**
 * 列出全部测试账号（含实时统计）
 *
 * @returns {Promise<Array>}
 */
async function listAccounts() {
  const rows = await db.query(
    `SELECT ta.*, u.nickname AS user_nickname, u.avatar_url, u.credit_score AS live_credit,
            u.flags_created AS live_flags,
            s.interaction_count,
            (SELECT COUNT(*) FROM flag f WHERE f.user_id = ta.user_id) AS flag_count,
            (SELECT COUNT(*) FROM checkin c WHERE c.user_id = ta.user_id AND c.status = 'ok') AS checkin_count,
            (SELECT COUNT(*) FROM flag_witness fw WHERE fw.user_id = ta.user_id AND fw.status = 'accepted') AS witness_count,
            (SELECT COUNT(*) FROM witness_pool wp WHERE wp.user_id = ta.user_id AND wp.status = 'open') AS in_pool
       FROM test_account ta
       JOIN user u ON u.id = ta.user_id
       LEFT JOIN user_stat s ON s.user_id = ta.user_id
      ORDER BY ta.account_no ASC`
  );

  return (rows || []).map(function (r) {
    return {
      id: r.id,
      userId: r.user_id,
      accountNo: r.account_no,
      nickname: r.user_nickname || r.nickname,
      avatarUrl: r.avatar_url || '',
      bio: r.bio || '',
      /* 档案里配的初始值 */
      creditScore: Number(r.credit_score),
      flagsCreated: Number(r.flags_created),
      depositDefault: Number(r.deposit_default),
      /* 库里【当前】的真实值（跑过业务后会变） */
      liveCredit: Number(r.live_credit),
      liveFlags: Number(r.live_flags),
      interactionCount: Number(r.interaction_count) || 0,
      flagCount: Number(r.flag_count) || 0,
      checkinCount: Number(r.checkin_count) || 0,
      witnessCount: Number(r.witness_count) || 0,
      inPool: Number(r.in_pool) > 0,
    };
  });
}

/**
 * 判断一个 user_id 是不是测试账号（三重条件）
 *
 * ⚠️ 传进来的对象可能来自两张表：
 *     · user 表的一行            → id 就是 user_id
 *     · test_account JOIN user    → id 是档案主键（ta_xxx），user_id 才是用户主键
 *   所以优先取 user_id，取不到再退回 id。
 *
 * @param {object} user user 表的一行，或 test_account JOIN user 的一行
 */
function isTestUser(user) {
  if (!user) return false;

  const type = String(user.user_type || 'real');
  const uid = String(user.user_id || user.id || '');
  const openid = String(user.openid || '');

  return type === 'test'
    && uid.indexOf(TEST_ID_PREFIX) === 0
    && openid.indexOf(TEST_OPENID_PREFIX) === 0;
}

/**
 * 按编号找测试账号（01 / 1 / usr_test_01 都认）
 * @param {string} raw
 * @returns {Promise<object|null>} test_account 行 + user 行
 */
async function findAccountByNo(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  let no = s.replace(TEST_ID_PREFIX, '');
  if (/^\d{1,3}$/.test(no)) no = String(Number(no)).padStart(2, '0');
  if (no.length > 3) return null;

  const row = await db.queryOne(
    `SELECT ta.*, u.nickname AS user_nickname, u.avatar_url, u.openid, u.user_type
       FROM test_account ta JOIN user u ON u.id = ta.user_id
      WHERE ta.account_no = ?`,
    [no]
  );
  if (!row) return null;
  if (!isTestUser(row)) return null;
  return row;
}

/**
 * 一键生成测试账号（幂等）
 *
 * ⚠️ 【接管已有测试账号】
 *   库里有两套测试账号：
 *     · 旧的 —— scripts/seed-test-users.js 种的（usr_test_01 ~ usr_test_10），
 *       它们只有 id / openid 前缀，没有 user_type 标记，也没有 test_account 档案行。
 *     · 新的 —— 本面板种的（带 user_type='test' + test_account 档案行）。
 *   所以这里的逻辑是【认领 + 补齐】，不是【跳过】：
 *     · user 行已存在 → 补上 user_type='test'，补上缺失的 user_stat / witness_pool
 *     · test_account 档案行已存在 → 更新配置（昵称 / 信用分 / 押金档位 / 候选池）
 *     · 全都没有 → 新建
 *   —— 这样跑一次「生成 50 个账号」，就把老的 10 个也一并接管过来了，
 *      不用手动清库重来。
 *
 * ⚠️ 【认领的安全边界】
 *   认领的前提是「id 前缀 usr_test_ 且 openid 前缀 test_openid_」同时成立。
 *   这两个前缀是微信 openid 不可能命中的假值，
 *   所以被认领的一定是测试账号，不可能是真实用户。
 *
 * @param {object} p
 * @param {number} p.count       生成几个（默认 50）
 * @param {string} p.nicknameTpl 昵称模板，支持 {n} 占位
 * @param {number} p.creditScore 初始信用分
 * @param {number} p.flagsCreated 初始累计发起数
 * @param {number} p.depositDefault 建局默认押金档位
 * @param {boolean} p.inPool     是否放进见证席候选池
 * @param {number} p.startNo     起始编号
 */
async function initAccounts(p) {
  const count = Math.max(1, Math.min(200, Number(p.count) || 50));
  const tpl = String(p.nicknameTpl || '测试{n}号');
  const credit = Math.max(45, Math.min(100, Number(p.creditScore) || 60));
  const flagsCreated = Math.max(0, Math.min(99, Number(p.flagsCreated) || 0));
  const depositDefault = Math.max(0, Number(p.depositDefault) || 0);
  const inPool = p.inPool === false ? 0 : 1;
  const startNo = Math.max(1, Number(p.startNo) || 1);

  const created = [];
  const adopted = [];
  const skipped = [];

  for (let i = 0; i < count; i++) {
    const no = String(startNo + i).padStart(2, '0');
    const userId = TEST_ID_PREFIX + no;
    const openid = TEST_OPENID_PREFIX + no;
    const nickname = tpl.replace(/\{n\}/g, no);

    const exist = await db.queryOne('SELECT * FROM `user` WHERE id = ?', [userId]);

    /* ⚠️ 安全边界：只有「id 前缀 + openid 前缀」都对的才接管。
     *   万一有人手工塞了一个 usr_test_XX 但 openid 不对（可能是真实用户），
     *   这里会拒绝认领 —— 宁可少管一个，也绝不误伤真实用户。 */
    if (exist && String(exist.openid || '').indexOf(TEST_OPENID_PREFIX) !== 0) {
      skipped.push({ no: no, reason: 'openid 不是测试前缀，拒绝接管' });
      continue;
    }

    await db.transaction(async (tx) => {
      /* ---- 用户行：不存在就建，存在就补上标记 ---- */
      if (!exist) {
        await tx.execute(
          `INSERT INTO \`user\`
             (id, openid, user_type, nickname, avatar_url, bio, credit_score, flags_created)
           VALUES (?, ?, 'test', ?, '', '', ?, ?)`,
          [userId, openid, nickname, credit, flagsCreated]
        );
      } else {
        /* 认领：打上测试标记 + 同步昵称 / 信用分 / 发起数 */
        await tx.execute(
          `UPDATE \`user\`
              SET user_type = 'test', nickname = ?, credit_score = ?, flags_created = ?
            WHERE id = ?`,
          [nickname, credit, flagsCreated, userId]
        );
      }

      /* ---- 档案行：不存在就建，存在就更新配置 ---- */
      const acc = await tx.queryOne('SELECT * FROM test_account WHERE user_id = ?', [userId]);
      if (!acc) {
        await tx.execute(
          `INSERT INTO \`test_account\`
             (id, user_id, account_no, nickname, credit_score, flags_created,
              deposit_default, in_pool, pool_interactions, bio)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
          [newId('ta'), userId, no, nickname, credit, flagsCreated,
            depositDefault, inPool, POOL_MIN_INTERACTIONS]
        );
      } else {
        await tx.execute(
          `UPDATE \`test_account\`
              SET nickname = ?, credit_score = ?, flags_created = ?,
                  deposit_default = ?, in_pool = ?
            WHERE id = ?`,
          [nickname, credit, flagsCreated, depositDefault, inPool, acc.id]
        );
      }

      /* ---- 统计行（没有这行，看板页拿不到 interaction_count）---- */
      const stat = await tx.queryOne('SELECT user_id FROM user_stat WHERE user_id = ?', [userId]);
      if (!stat) {
        try {
          await tx.execute(
            'INSERT INTO `user_stat` (user_id, interaction_count) VALUES (?, ?)',
            [userId, POOL_MIN_INTERACTIONS]
          );
        } catch (e) {
          logger.warn('开发工具面板：统计行插入失败（不影响主流程）', { userId, err: e.message });
        }
      }

      /* ---- 候选池 ----
       * ⚠️ 必须直接写：/api/witness/pool/apply 要求互动 ≥ 10 次，
       *    新号是 0 次 → 进不了池 → 一个见证席都邀请不到。 */
      const pool = await tx.queryOne('SELECT * FROM witness_pool WHERE user_id = ?', [userId]);
      if (inPool) {
        if (!pool) {
          await tx.execute(
            `INSERT INTO \`witness_pool\` (id, user_id, status, interaction_count)
             VALUES (?, ?, 'open', ?)`,
            [newId('wp'), userId, POOL_MIN_INTERACTIONS]
          );
        } else if (pool.status !== 'open') {
          await tx.execute(
            `UPDATE \`witness_pool\` SET status = 'open' WHERE id = ?`,
            [pool.id]
          );
        }
      } else if (pool) {
        await tx.execute(`UPDATE \`witness_pool\` SET status = 'closed' WHERE id = ?`, [pool.id]);
      }
    });

    if (exist) {
      adopted.push({ no: no, userId: userId, nickname: nickname });
    } else {
      created.push({ no: no, userId: userId, nickname: nickname });
    }
  }

  logger.info('开发工具面板：测试账号初始化完成', {
    created: created.length, adopted: adopted.length, skipped: skipped.length,
  });
  return { created: created, adopted: adopted, skipped: skipped };
}

/**
 * 修改单个测试账号的资料
 *
 * @param {string} accountId test_account.id
 * @param {object} patch { nickname, bio, creditScore, depositDefault, inPool }
 */
async function updateAccount(accountId, patch) {
  const acc = await db.queryOne('SELECT * FROM test_account WHERE id = ?', [accountId]);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '这个测试账号不存在');

  const nickname = patch.nickname !== undefined ? String(patch.nickname).slice(0, 64) : acc.nickname;
  const bio = patch.bio !== undefined ? String(patch.bio).slice(0, 200) : acc.bio;
  const credit = patch.creditScore !== undefined
    ? Math.max(45, Math.min(100, Number(patch.creditScore) || 60))
    : Number(acc.credit_score);
  const deposit = patch.depositDefault !== undefined
    ? Math.max(0, Number(patch.depositDefault) || 0)
    : Number(acc.deposit_default);
  const inPool = patch.inPool !== undefined ? (patch.inPool ? 1 : 0) : Number(acc.in_pool);

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE \`test_account\`
          SET nickname = ?, bio = ?, credit_score = ?, deposit_default = ?, in_pool = ?
        WHERE id = ?`,
      [nickname, bio, credit, deposit, inPool, accountId]
    );
    /* 资料卡上的昵称/简介跟 user 表同步（小程序展示读的是 user 表）*/
    await tx.execute(
      'UPDATE `user` SET nickname = ?, bio = ? WHERE id = ?',
      [nickname, bio, acc.user_id]
    );
    /* 信用分同步 —— 信用分影响可立周期和押金上限 */
    if (patch.creditScore !== undefined) {
      await tx.execute('UPDATE `user` SET credit_score = ? WHERE id = ?', [credit, acc.user_id]);
    }
    /* 候选池状态同步 */
    const pool = await tx.queryOne(
      'SELECT * FROM witness_pool WHERE user_id = ?',
      [acc.user_id]
    );
    if (inPool) {
      if (pool) {
        await tx.execute(
          `UPDATE \`witness_pool\` SET status = 'open', interaction_count = ? WHERE id = ?`,
          [POOL_MIN_INTERACTIONS, pool.id]
        );
      } else {
        await tx.execute(
          `INSERT INTO \`witness_pool\` (id, user_id, status, interaction_count)
           VALUES (?, ?, 'open', ?)`,
          [newId('wp'), acc.user_id, POOL_MIN_INTERACTIONS]
        );
      }
    } else if (pool) {
      await tx.execute(`UPDATE \`witness_pool\` SET status = 'closed' WHERE id = ?`, [pool.id]);
    }
  });

  return { id: accountId };
}

/**
 * 给测试账号设置头像（用素材库里的图片）
 *
 * @param {string} accountId
 * @param {string} assetId test_asset.id
 */
async function setAccountAvatar(accountId, assetId) {
  const acc = await db.queryOne('SELECT * FROM test_account WHERE id = ?', [accountId]);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '这个测试账号不存在');
  const asset = await db.queryOne('SELECT * FROM test_asset WHERE id = ?', [assetId]);
  if (!asset) throw new BizError(ERR.NOT_FOUND, '这个素材不存在');

  await db.execute('UPDATE `user` SET avatar_url = ? WHERE id = ?', [asset.photo_url, acc.user_id]);
  return { id: accountId, avatarUrl: asset.photo_url };
}

/**
 * 删除单个测试账号（连带清掉它的一切数据）
 *
 * ⚠️ 依赖 ON DELETE CASCADE —— migrations/001_init.sql 里所有引用 user 的表
 *    都建了级联删除，所以删掉 user 这一行，它名下的 Flag / 打卡 / 见证 /
 *    互动 / 通知 / 会话 会全部自动清掉。
 *
 * @param {string} accountId
 */
async function deleteAccount(accountId) {
  const acc = await db.queryOne('SELECT * FROM test_account WHERE id = ?', [accountId]);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '这个测试账号不存在');

  const user = await db.queryOne('SELECT * FROM `user` WHERE id = ?', [acc.user_id]);
  if (!isTestUser(user)) {
    throw new BizError(ERR.FORBIDDEN, '这不是测试账号，拒绝删除');
  }

  await db.execute('DELETE FROM `user` WHERE id = ?', [acc.user_id]);
  logger.info('开发工具面板：已删除测试账号', { userId: acc.user_id });
  return { id: accountId, userId: acc.user_id };
}

/* ---------------------------------------------------------------------------
 * 四、素材库
 * ------------------------------------------------------------------------ */

/**
 * 列出素材
 * @param {string} kind  photo / avatar / 空（全部）
 */
async function listAssets(kind) {
  const where = kind ? 'WHERE kind = ?' : '';
  const params = kind ? [kind] : [];
  const rows = await db.query(
    `SELECT * FROM \`test_asset\` ${where} ORDER BY created_at DESC`,
    params
  );
  return (rows || []).map(function (a) {
    return {
      id: a.id,
      kind: a.kind,
      photoUrl: a.photo_url,
      note: a.note,
      weight: a.weight === null ? null : Number(a.weight),
      handwrite: a.handwrite,
      usedCount: Number(a.used_count) || 0,
      createdAt: a.created_at,
    };
  });
}

/**
 * 存一个素材（图片已经传到 COS 了）
 *
 * @param {object} p { kind, photoUrl, note, weight, handwrite }
 */
async function addAsset(p) {
  const id = newId('tas');
  await db.execute(
    `INSERT INTO \`test_asset\` (id, kind, photo_url, note, weight, handwrite)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      id,
      p.kind === 'avatar' ? 'avatar' : 'photo',
      String(p.photoUrl || ''),
      String(p.note || '').slice(0, 300),
      p.weight === undefined || p.weight === null || p.weight === '' ? null : Number(p.weight),
      String(p.handwrite || '').slice(0, 200),
    ]
  );
  return { id: id };
}

/**
 * 删素材
 * @param {string} assetId
 */
async function deleteAsset(assetId) {
  const r = await db.execute('DELETE FROM `test_asset` WHERE id = ?', [assetId]);
  return { id: assetId, deleted: r.affectedRows };
}

/**
 * 上传图片到 COS（走 devtool/ 专用前缀，便于日后批量清理）
 *
 * ⚠️ 复用 src/services/cos.js 的 putObject / buildKey —— 不改那个文件。
 *
 * @param {Buffer} buffer
 * @param {string} ext      扩展名
 * @param {string} sub      子目录（photo / avatar / checkin）
 * @returns {Promise<string>} 图片 URL
 */
async function uploadToCos(buffer, ext, sub) {
  const e = String(ext || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
  const mime = e === 'png' ? 'image/png' : (e === 'webp' ? 'image/webp' : 'image/jpeg');
  /* 故意不走 cos.uploadCheckinPhoto —— 它固定写 checkin/ 前缀，
   * 那样就跟真实用户的打卡照片混在一起了，清理时容易误删。 */
  const key = cos.buildKey(COS_PREFIX + '/' + (sub || 'photo'), e);
  const r = await cos.putObject(buffer, key, mime);
  logger.info('开发工具面板：素材已上传 COS', { key });
  return r.url;
}

/* ---------------------------------------------------------------------------
 * 五、Flag（建局）
 * ------------------------------------------------------------------------ */

/**
 * 列出测试账号名下的所有局
 */
async function listTestFlags() {
  const rows = await db.query(
    `SELECT f.*, u.nickname, ta.account_no
       FROM flag f
       JOIN user u ON u.id = f.user_id
       LEFT JOIN test_account ta ON ta.user_id = f.user_id
      WHERE f.user_id LIKE ?
      ORDER BY f.created_at DESC`,
    [TEST_ID_PREFIX + '%']
  );

  return (rows || []).map(function (f) {
    return {
      id: f.id,
      accountNo: f.account_no || '',
      nickname: f.nickname,
      title: f.title,
      reason: f.reason,
      status: f.status,
      statusText: STATUS_TEXT[f.status] || f.status,
      tier: f.tier,
      periodDays: f.period_days,
      checkedDays: Number(f.checked_days) || 0,
      startWeight: Number(f.start_weight),
      targetWeight: Number(f.target_weight),
      curWeight: f.cur_weight === null ? null : Number(f.cur_weight),
      depositAmount: Number(f.deposit_amount),
      depositPaid: Number(f.deposit_paid),
      depositStatus: f.deposit_status,
      breaks: Number(f.breaks) || 0,
      breakLimit: Number(f.break_limit) || 0,
      startDate: f.start_date,
      endDate: f.end_date,
      prepEndAt: f.prep_end_at,
      createdAt: f.created_at,
    };
  });
}

/** 状态 → 中文 */
const STATUS_TEXT = {
  prep: '筹备中',
  running: '进行中',
  settling: '结算中',
  success: '挣了',
  failed: '亏了',
  cancelled: '已取消',
};

/**
 * 用测试账号建一个局
 *
 * 【流程】
 *   ① flagService.createFlag —— 押金校验 / 新人保护 / 日期计算 全走既有逻辑
 *   ② POST /api/pay/create —— 押金支付（走既有接口，DEPOSIT_ENABLED=false 时免收）
 *   ③ 邀请见证席（可选）—— ⚠️ 必须在【筹备期】做，
 *      既有规则是「筹备期结束后不能再邀请见证席」
 *      （src/routes/witness.js 的 /invite 就是这么卡的）
 *   ④ skipPrep —— 结束筹备期，进入进行中（步骤与 admin.js 一致）
 *   ⑤ 可选：backdateDays —— 把生效日往前挪，让它有几天打卡历史
 *   ⑥ 可选：fillHistory —— 用素材把过去几天补齐（已打卡）
 *
 * 【为什么不自动结束筹备期】
 *   真实用户建完局有 24 小时筹备期来邀人。
 *   面板如果建完局就立刻结束筹备期，见证席就一个都邀不到。
 *   所以：
 *     · 建局时如果给了见证人 → 邀完再结束（一步到位）
 *     · 建局时没给见证人 → 留在筹备期，
 *       用户可以在「见证席」页邀人，邀完再回「建局」页点「结束筹备期」
 *
 * @param {object} p
 * @param {string} p.accountNo      测试账号编号
 * @param {string} p.title
 * @param {string} p.reason
 * @param {number} p.startWeight
 * @param {number} p.targetWeight
 * @param {number} p.periodDays
 * @param {number} p.depositAmount
 * @param {number} p.backdateDays   回溯几天（0 = 从今天开始）
 * @param {boolean} p.fillHistory   是否用素材补齐过去几天的打卡
 * @param {Array}  p.assetIds       补齐时用的素材 id 列表
 * @param {Array}  p.witnessAccountNos 建局时顺便邀请的见证人编号
 * @param {boolean} p.keepPrep      是否留在筹备期（不自动结束）
 */
async function createTestFlag(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到这个测试账号：' + p.accountNo);

  /* ---- ① 建局（复用 flagService）---- */
  const flag = await flagService.createFlag({
    userId: acc.user_id,
    title: p.title || ('测试减肥目标 ' + acc.account_no),
    reason: p.reason || '测试账号自动创建',
    startWeight: Number(p.startWeight) || 60,
    targetWeight: Number(p.targetWeight) || 55,
    periodDays: Number(p.periodDays) || 7,
    depositAmount: Number(p.depositAmount) || Number(acc.deposit_default) || 0,
  });

  const flagId = flag.id;

  /* ---- ② 押金（走既有接口，规则原样生效）---- */
  const token = (await issueToken(acc.user_id)).token;
  try {
    await callApi('/api/pay/create', { method: 'POST', token: token, body: { flagId: flagId } });
  } catch (e) {
    /* 押金没付成功不阻断建局 —— 但要让用户知道 */
    logger.warn('开发工具面板：押金步骤未完成', { flagId, err: e.message });
  }

  /* ---- ③ 见证席：邀请 → 接受 → 结束筹备期（顺序不能颠倒）---- */
  const witnessNos = Array.isArray(p.witnessAccountNos) ? p.witnessAccountNos : [];
  let invited = 0;
  let accepted = [];
  let prep = { tier: 'T0', attended: 0 };

  if (witnessNos.length) {
    /* ③-1 邀请 */
    const r = await witnessInvite({
      accountNo: p.accountNo,
      flagId: flagId,
      witnessAccountNos: witnessNos,
    });
    invited = r.invited || 0;

    /* ③-2 逐个接受（必须全部接受，否则筹备期一结束就作废）*/
    for (const no of witnessNos) {
      try {
        await witnessRespond({ accountNo: no, flagId: flagId });
        accepted.push(no);
      } catch (e) {
        logger.warn('开发工具面板：见证人接受邀请失败', { no, flagId, err: e.message });
      }
    }
  }

  /* ---- ④ 结束筹备期（冻结见证席名单）---- */
  const keepPrep = p.keepPrep === true;
  if (!keepPrep) {
    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    prep = await skipPrep(f);
  }

  /* ---- ⑤ 回溯日期 ---- */
  const backdate = Math.max(0, Math.min(60, Number(p.backdateDays) || 0));
  if (backdate > 0) {
    await backdateFlag(flagId, backdate);
  }

  /* ---- ⑥ 补齐历史打卡 ---- */
  let filled = [];
  if (p.fillHistory && Array.isArray(p.assetIds) && p.assetIds.length) {
    filled = await fillHistory(flagId, acc.user_id, backdate, p.assetIds);
  }

  const after = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  return {
    id: flagId,
    accountNo: acc.account_no,
    status: after.status,
    tier: prep.tier,
    invited: invited,
    accepted: accepted,
    startDate: after.start_date,
    endDate: after.end_date,
    checkedDays: Number(after.checked_days) || 0,
    filledDays: filled.length,
  };
}

/**
 * 单独结束筹备期（把「筹备中」的局推进到「进行中」）
 *
 * ⚠️ 既有规则：见证席名单在筹备期结束时冻结
 *    （未响应的邀请 → removed，不再算数）
 *    —— 所以一定要先把见证人都邀好、让他们接受，再点这个。
 *
 * @param {string} flagId
 */
async function endPrep(flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.status !== 'prep') {
    throw new BizError(ERR.CONFLICT, '这个局不是筹备中（已经是「' + (STATUS_TEXT[f.status] || f.status) + '」）');
  }
  const r = await skipPrep(f);
  return {
    id: flagId,
    status: 'running',
    tier: r.tier,
    attended: r.attended,
    startDate: r.startDate,
    endDate: r.endDate,
  };
}

/**
 * 结束筹备期 → 进入进行中
 *
 * 【步骤说明】
 *   与 src/routes/admin.js 的 skipPrep 完全一致（那边是既有文件，本文件独立实现）：
 *     ① 重算生效日 / 结束日
 *     ② 挪第 1 天的打卡记录日期
 *     ③ 冻结见证席名单（未响应的 invited → removed）→ 拍档位 → 发通知
 *
 * ⚠️ 为什么要独立写一遍
 *   为了「删掉 devtool/ = 业务代码零残留」——
 *   如果这里 require admin.js 并调它的内部函数，就得改 admin.js（加导出），
 *   删 devtool 时 admin.js 里会留下一段死代码。
 *   代价：这段逻辑有两份。以后改规则要两处都改。
 *
 * ⚠️【日期基准：已经回溯过的局不能被推回今天】
 *   正常情况：prep_end_at 在【未来】（建局时 = now + 24h）→ 基准取 now。
 *   回溯情况：prep_end_at 在【过去】（面板把它挪到了 N 天前）→ 基准取 prep_end_at。
 *   —— 否则「结束筹备期」会把已经造好的历史打卡日期又推回今天，历史就没了。
 *
 * @param {object} f flag 行
 */
async function skipPrep(f) {
  const now = new Date();

  /* ---- 日期基准 ---- */
  let base = now;
  const pe = f.prep_end_at ? new Date(f.prep_end_at) : null;
  if (pe && !isNaN(pe.getTime()) && pe.getTime() < now.getTime()) {
    base = pe;   /* 已经回溯过 → 沿用回溯后的基准 */
  }

  const { startDate, endDate } = R.calcDates(f.period_days, base);

  await db.execute(
    `UPDATE flag SET prep_end_at = ?, start_date = ?, end_date = ? WHERE id = ?`,
    [base, startDate, endDate, f.id]
  );
  await db.execute(
    'UPDATE checkin SET check_date = ? WHERE flag_id = ? AND day_index = 1',
    [startDate, f.id]
  );

  let tier = 'T0';
  let attended = 0;

  await db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE flag_witness SET status = 'removed'
        WHERE flag_id = ? AND status = 'invited'`,
      [f.id]
    );
    const accepted = await tx.queryOne(
      `SELECT COUNT(*) AS c FROM flag_witness WHERE flag_id = ? AND status = 'accepted'`,
      [f.id]
    );
    attended = Number(accepted.c) || 0;
    tier = R.tierByAttendance(attended);

    await tx.execute(
      `UPDATE flag SET status = 'running', tier = ?, tier_history = ? WHERE id = ?`,
      [tier, JSON.stringify([{ node: 0, attended: attended, tier: tier }]), f.id]
    );
    await tx.execute(
      `INSERT INTO notification (id, user_id, type, title, content, flag_id)
       VALUES (?, ?, 'flag_running', '筹备期结束，你的 Flag 开始了', '见证席名单已冻结，现在开始每天打卡', ?)`,
      [newId('ntf'), f.user_id, f.id]
    );
  });

  logger.info('开发工具面板：结束筹备期', { flagId: f.id, tier: tier, attended: attended });
  return { tier: tier, attended: attended, startDate: startDate, endDate: endDate };
}

/**
 * 把生效日往前挪 N 天（制造历史打卡）
 *
 * 【原理】
 *   start_date / end_date 是建局时按 prep_end_at 算好存死的。
 *   挪 prep_end_at → 用 R.calcDates 重算 → 日期就整体前移了。
 *   第 1 天的打卡记录日期也要跟着挪。
 *
 * ⚠️【基准必须是「今天」，不能直接减 prep_end_at】
 *   prep_end_at 有两个可能的值：
 *     · createFlag 刚建局时 = now + 24 小时（明天）—— 真实用户有 24 小时筹备期
 *     · skipPrep 执行后    = now（今天）
 *   如果拿「明天」当基准去减 N 天，结果会比预期少一天。
 *   所以这里统一以【今天】为基准 —— 跟 skipPrep 的口径完全一致。
 *
 * @param {string} flagId
 * @param {number} days
 */
async function backdateFlag(flagId, days) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  /* 基准 = 今天（UTC），跟 skipPrep 一致 */
  const base = new Date();
  const prepEndAt = new Date(base.getTime() - days * 86400000);
  const { startDate, endDate } = R.calcDates(f.period_days, prepEndAt);

  await db.execute(
    'UPDATE flag SET prep_end_at = ?, start_date = ?, end_date = ? WHERE id = ?',
    [prepEndAt, startDate, endDate, flagId]
  );
  await db.execute(
    'UPDATE checkin SET check_date = ? WHERE flag_id = ? AND day_index = 1',
    [startDate, flagId]
  );

  logger.info('开发工具面板：回溯生效日', { flagId, days, startDate, endDate });
  return { startDate: startDate, endDate: endDate };
}

/**
 * 用素材把过去的几天补齐打卡（历史打卡）
 *
 * ⚠️ 为什么历史补齐【不走 AI 判定】
 *   submitCheckin 会触发 AI 判定（异步、几秒到几十秒）。
 *   一次补 5 天 × 50 个号 = 250 次 AI 调用，又慢又可能被判驳回，
 *   一驳回那几天就变断卡，局直接失败 —— 反而达不到「填充氛围」的目的。
 *   所以历史补齐直接用 flagService.applyVerdict 记为「已打卡」，
 *   它会正确地累计 checked_days / 重算 streak（官方口径的写回函数）。
 *
 * ⚠️ 而【手动单次打卡】走完整的 AI 判定链路（见 doCheckin）——
 *    这是需求明确要求的「过 AI 判定」。
 *
 * @param {string} flagId
 * @param {string} userId
 * @param {number} backdateDays 回溯天数
 * @param {Array}  assetIds    素材 id 列表（循环使用）
 */
async function fillHistory(flagId, userId, backdateDays, assetIds) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  const days = Math.max(0, Math.min(60, Number(backdateDays) || 0));
  const filled = [];

  for (let d = 1; d <= days; d++) {
    const asset = await db.queryOne(
      'SELECT * FROM `test_asset` WHERE id = ?',
      [assetIds[(d - 1) % assetIds.length]]
    );
    if (!asset) continue;

    const ck = await flagService.ensureCheckin(f, d);
    if (ck.status === 'ok') continue;   /* 已打过，跳过 */

    const weight = asset.weight === null || asset.weight === undefined
      ? Number(f.start_weight)
      : Number(asset.weight);

    await db.execute(
      `UPDATE checkin
          SET weight = ?, handwrite = ?, photo_url = ?, note = ?, status = 'pending',
              is_node_day = ?, updated_at = NOW()
        WHERE id = ?`,
      [
        weight,
        asset.handwrite || ck.random_word || '',
        asset.photo_url,
        String(asset.note || '').slice(0, R.CHECKIN_NOTE_MAX),
        R.isNodeDay(f.period_days, d) ? 1 : 0,
        ck.id,
      ]
    );

    /* 补充照片（生活照）：主图 + 素材图 */
    await db.execute('DELETE FROM checkin_photo WHERE checkin_id = ?', [ck.id]);
    await db.execute(
      `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url, is_cover)
       VALUES (?, ?, 0, ?, 1)`,
      [newId('pho'), ck.id, asset.photo_url]
    );

    await db.execute('UPDATE flag SET cur_weight = ? WHERE id = ?', [weight, flagId]);

    /* 官方写回函数：累计 checked_days + 重算 streak */
    await flagService.applyVerdict({
      checkinId: ck.id,
      flagId: flagId,
      day: d,
      verdict: 'ok',
      score: null,
      verdictText: '补齐',
      reason: '测试账号历史补齐',
    });

    await db.execute(
      'UPDATE test_asset SET used_count = used_count + 1 WHERE id = ?',
      [asset.id]
    );

    filled.push({ day: d, checkinId: ck.id });
  }

  return filled;
}

/* ---------------------------------------------------------------------------
 * 六、打卡（手动单次 · 过 AI 判定）
 * ------------------------------------------------------------------------ */

/**
 * 用某个测试账号发布一条打卡记录
 *
 * 【流程 —— 完整走既有业务链路】
 *   ① flagService.submitCheckin —— 参数校验 / 提前打卡拦截 / 打卡词口径 /
 *      补充照片整份替换 / 触发 AI 判定（与小程序打卡完全一致）
 *   ② 轮询 checkin.status，等 AI 判定出结果（最多 AI_TIMEOUT_MS + 30 秒）
 *   ③ 如果结果是「存疑 / 驳回」，把结果如实返回给用户，
 *      并提供「强制记为通过」按钮（用户手动点才会执行）
 *
 * ⚠️ 为什么轮询要设上限
 *   AI 判定是异步的（方舟接口最多 20 秒超时）。面板是【手动工具】，
 *   这里只是【一次点击请求里的等待】，不是后台任务、不轮询数据库。
 *
 * @param {object} p
 * @param {string} p.accountNo
 * @param {string} p.flagId
 * @param {number} p.day         第几天
 * @param {string} p.assetId     素材 id
 * @param {number} p.weight      体重读数（不传就用素材里配的）
 * @param {string} p.note        留言（不传就用素材里配的）
 */
async function doCheckin(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到这个测试账号：' + p.accountNo);

  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [p.flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== acc.user_id) {
    throw new BizError(ERR.FORBIDDEN, '这个局不是这个测试账号的');
  }

  const asset = await db.queryOne('SELECT * FROM test_asset WHERE id = ?', [p.assetId]);
  if (!asset) throw new BizError(ERR.NOT_FOUND, '素材不存在');

  const weight = p.weight !== undefined && p.weight !== '' && p.weight !== null
    ? Number(p.weight)
    : (asset.weight === null || asset.weight === undefined
      ? Number(f.start_weight)
      : Number(asset.weight));

  const note = p.note !== undefined && p.note !== '' ? String(p.note) : String(asset.note || '');

  /* ---- ① 走既有打卡逻辑（会同步触发 AI 判定）----
   * ⚠️ 2026-12-02：submitCheckin 改成【同步判定】了 —— 判定通过才返回，
   *   判定不通过会直接返回 ok=false + issues（照片不落 COS、不落库）。
   *   所以这里【不用再轮询 status 了】（原来那套会空转 50 秒）。 */
  const r = await flagService.submitCheckin({
    userId: acc.user_id,
    flagId: p.flagId,
    dayIndex: Number(p.day),
    weight: weight,
    handwrite: asset.handwrite || '',
    photoUrl: asset.photo_url,
    note: note,
    photos: [],
  });

  /* ---- ② 看同步返回的结果 ----
   * ⚠️ 2026-12-02：三种失败的口径完全不同，要分开显示：
   *   AI_TIMEOUT     → 模型慢，再试一次就会放行
   *   AI_UNAVAILABLE → 服务不可用（401/断网），【再试多少次都不放行】
   *   其它（issues） → 照片本身不合格，要重拍 */
  if (!r.ok) {
    const isTimeout = r.code === 'AI_TIMEOUT';
    const isUnavailable = r.code === 'AI_UNAVAILABLE';

    return {
      checkinId: r.checkinId || '',
      day: Number(p.day),
      status: isTimeout ? 'ai_error' : (isUnavailable ? 'ai_unavailable' : 'rejected'),
      statusText: isTimeout
        ? 'AI 判定超时（再试一次即可放行）'
        : (isUnavailable
          ? 'AI 服务不可用（不会自动放行，请检查 API Key）'
          : '照片没通过：' + (r.issues || []).map(function (i) { return i.title; }).join('、')),
      aiVerdict: '',
      /* ⚠️ 面板是【排查看的】，所以这里把完整问题清单都给出来。
       *   小程序端给用户看的才是「只挑一条」。 */
      aiReason: isUnavailable
        ? (r.message || '识别服务暂时不可用，晚点再试')
        : ((r.allIssues && r.allIssues.length)
          ? ('全部命中：' + r.allIssues.join('、')
            + '（已给用户看：' + (r.issues || []).map(function (i) { return i.code; }).join('、') + '）')
          : (r.issues || []).map(function (i) { return i.title + '：' + i.text; }).join('\n')),
      issues: r.issues || [],
      allIssues: r.allIssues || [],
      /* ⚠️ 只有「照片不合格」才需要重拍；
       *   超时 / 服务不可用都是同一个素材再试一次就行。 */
      canForce: !!r.checkinId && !isUnavailable,
    };
  }

  if (r.checkinId) {
    await db.execute(
      'UPDATE test_asset SET used_count = used_count + 1 WHERE id = ?',
      [asset.id]
    );
  }

  return {
    checkinId: r.checkinId,
    day: Number(p.day),
    status: 'ok',
    statusText: CHECKIN_STATUS_TEXT.ok || '通过（已计入打卡天数）',
    aiVerdict: 'pass',
    aiReason: 'AI 判定通过',
    issues: [],
    canForce: false,
  };
}

/** 打卡状态 → 中文 */
const CHECKIN_STATUS_TEXT = {
  pending: 'AI 判定中（没出结果）',
  ok: '通过（已计入打卡天数）',
  rejected: '被驳回',
  ai_error: 'AI 判定超时（再试一次即可放行）',
  ai_unavailable: 'AI 服务不可用（不会自动放行，请检查 API Key）',
};


/**
 * 强制把一次打卡记为「通过」
 *
 * ⚠️ 只有用户在面板上手动点这个按钮才会执行。
 *    走的是 flagService.applyVerdict（官方写回函数），
 *    checked_days / streak 的算法跟业务完全一致。
 *
 * @param {object} p { checkinId }
 */
async function forcePass(p) {
  const ck = await db.queryOne('SELECT * FROM checkin WHERE id = ?', [p.checkinId]);
  if (!ck) throw new BizError(ERR.NOT_FOUND, '打卡记录不存在');
  if (ck.status === 'ok') throw new BizError(ERR.CONFLICT, '这条已经是「通过」了');

  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [ck.flag_id]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  await flagService.applyVerdict({
    checkinId: ck.id,
    flagId: ck.flag_id,
    day: ck.day_index,
    verdict: 'ok',
    score: null,
    verdictText: '手动通过',
    reason: '测试账号手动强制通过',
  });

  logger.info('开发工具面板：强制通过打卡', { checkinId: ck.id, flagId: ck.flag_id });
  return { checkinId: ck.id, status: 'ok' };
}

/* ---------------------------------------------------------------------------
 * 七、见证席（走既有接口）
 * ------------------------------------------------------------------------ */

/**
 * 发起见证席邀请
 *
 * ⚠️ 既有规则：只能在【筹备期】邀请（src/routes/witness.js 的 /invite 会卡）
 *
 * @param {object} p { accountNo 发起人, flagId, witnessAccountNos 见证人编号数组 }
 */
async function witnessInvite(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到发起账号：' + p.accountNo);

  const nos = Array.isArray(p.witnessAccountNos) ? p.witnessAccountNos : [];
  if (!nos.length) throw new BizError(ERR.PARAM, '至少选一个见证账号');

  const userIds = [];
  for (const no of nos) {
    const w = await findAccountByNo(no);
    if (!w) throw new BizError(ERR.NOT_FOUND, '找不到见证账号：' + no);
    userIds.push(w.user_id);
  }

  const token = (await issueToken(acc.user_id)).token;
  const r = await callApi('/api/witness/invite', {
    method: 'POST',
    token: token,
    body: { flagId: p.flagId, userIds: userIds },
  });

  return { invited: (r.data && r.data.invited) || 0 };
}

/**
 * 接受见证席邀请
 *
 * @param {object} p { accountNo 见证人, flagId }
 */
async function witnessRespond(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到见证账号：' + p.accountNo);

  const token = (await issueToken(acc.user_id)).token;
  const r = await callApi('/api/witness/respond', {
    method: 'POST',
    token: token,
    body: { flagId: p.flagId, accept: true },
  });
  return { msg: r.msg || '已接受' };
}

/**
 * 一键编排见证席（邀请 → 全部接受 → 结束筹备期）
 *
 * ⚠️【为什么要这一整套是分步的】
 *   既有业务的顺序是【不能颠倒】的：
 *     ① 筹备期才能邀请
 *     ② 筹备期结束时【冻结名单】—— 还在「已邀请待回应」的会变成「已移除」
 *        （见 src/services/flagService.js 的 syncLifecycles 和 admin.js 的 skipPrep）
 *     ③ 冻结之后才能判定
 *   所以正确顺序必须是：邀请 → 见证人接受 → 结束筹备期 → 判定。
 *   一步做完的话，见证人还没来得及接受就被冻结了。
 *
 * @param {object} p { accountNo 发起人, flagId, witnessAccountNos, endPrep }
 */
async function witnessSetup(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到发起账号：' + p.accountNo);

  const nos = Array.isArray(p.witnessAccountNos) ? p.witnessAccountNos : [];
  if (!nos.length) throw new BizError(ERR.PARAM, '至少选一个见证账号');

  /* ---- ① 邀请 ---- */
  const invite = await witnessInvite({
    accountNo: p.accountNo,
    flagId: p.flagId,
    witnessAccountNos: nos,
  });

  /* ---- ② 逐个让见证人接受 ---- */
  const accepted = [];
  const failed = [];
  for (const no of nos) {
    try {
      await witnessRespond({ accountNo: no, flagId: p.flagId });
      accepted.push(no);
    } catch (e) {
      /* 接受失败不中断 —— 剩下的照常走，最后如实报告 */
      failed.push({ no: no, msg: e.message });
    }
  }

  /* ---- ③ 结束筹备期（冻结名单）---- */
  let prep = null;
  if (p.endPrep !== false) {
    try {
      prep = await endPrep(p.flagId);
    } catch (e) {
      logger.warn('开发工具面板：结束筹备期未完成', { flagId: p.flagId, err: e.message });
    }
  }

  return {
    invited: invite.invited,
    accepted: accepted,
    failed: failed,
    tier: prep ? prep.tier : '',
    attended: prep ? prep.attended : 0,
  };
}

/**
 * 提交见证席判定
 *
 * @param {object} p { accountNo 见证人, flagId, nodeIndex, decision, reason }
 */
async function witnessVerdict(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到见证账号：' + p.accountNo);

  const token = (await issueToken(acc.user_id)).token;
  const r = await callApi('/api/witness/verdict', {
    method: 'POST',
    token: token,
    body: {
      flagId: p.flagId,
      nodeIndex: Number(p.nodeIndex),
      decision: p.decision || 'pass',
      reason: p.reason || '',
    },
  });
  return { msg: r.msg || '判定已提交' };
}

/**
 * 列出某个局的见证席现状（面板展示用）
 *
 * @param {string} flagId
 */
async function listWitnesses(flagId) {
  const rows = await db.query(
    `SELECT fw.user_id, fw.status, fw.invited_at, fw.respond_at, u.nickname, ta.account_no
       FROM flag_witness fw
       JOIN user u ON u.id = fw.user_id
       LEFT JOIN test_account ta ON ta.user_id = fw.user_id
      WHERE fw.flag_id = ?
      ORDER BY fw.status ASC, fw.invited_at ASC`,
    [flagId]
  );
  return (rows || []).map(function (w) {
    return {
      userId: w.user_id,
      accountNo: w.account_no || '',
      nickname: w.nickname,
      status: w.status,
      statusText: WITNESS_STATUS_TEXT[w.status] || w.status,
      invitedAt: w.invited_at,
      respondedAt: w.respond_at,
    };
  });
}

/** 见证席状态 → 中文 */
const WITNESS_STATUS_TEXT = {
  invited: '已邀请，待回应',
  accepted: '已接受',
  declined: '已拒绝',
  removed: '已移除',
};

/* ---------------------------------------------------------------------------
 * 八、总览
 * ------------------------------------------------------------------------ */

/**
 * 面板总览统计
 */
async function stats() {
  const q = async function (sql, params) {
    const row = await db.queryOne(sql, params);
    return row ? Number(Object.values(row)[0]) || 0 : 0;
  };

  const testIds = 'SELECT id FROM `user` WHERE user_type = \'test\' AND id LIKE ?';

  const accounts = await q('SELECT COUNT(*) AS c FROM test_account');
  const users = await q('SELECT COUNT(*) AS c FROM `user` WHERE user_type = \'test\'');
  const flags = await q(
    `SELECT COUNT(*) AS c FROM flag WHERE user_id IN (${testIds})`,
    [TEST_ID_PREFIX + '%']
  );
  const checkins = await q(
    `SELECT COUNT(*) AS c FROM checkin WHERE user_id IN (${testIds})`,
    [TEST_ID_PREFIX + '%']
  );
  const witnesses = await q(
    `SELECT COUNT(*) AS c FROM flag_witness WHERE user_id IN (${testIds})`,
    [TEST_ID_PREFIX + '%']
  );
  const verdicts = await q(
    `SELECT COUNT(*) AS c FROM verdict WHERE witness_id IN (${testIds})`,
    [TEST_ID_PREFIX + '%']
  );
  const assets = await q('SELECT COUNT(*) AS c FROM test_asset');
  const pool = await q(
    `SELECT COUNT(*) AS c FROM witness_pool WHERE user_id IN (${testIds})`,
    [TEST_ID_PREFIX + '%']
  );

  /* 真实用户数（用来确认没误伤）*/
  const realUsers = await q('SELECT COUNT(*) AS c FROM `user` WHERE user_type = \'real\'');

  return {
    accounts: accounts,
    testUsers: users,
    realUsers: realUsers,
    flags: flags,
    checkins: checkins,
    witnesses: witnesses,
    verdicts: verdicts,
    assets: assets,
    poolMembers: pool,
  };
}

/* ---------------------------------------------------------------------------
 * 九、清理
 * ------------------------------------------------------------------------ */

/**
 * 清理预览：将被删除多少行
 *
 * ⚠️ 【只读】—— 这一步绝不改数据。
 */
async function purgePreview() {
  const ids = await testUserIds();
  if (!ids.length) {
    return { testUsers: 0, tables: {}, total: 0 };
  }
  const ph = ids.map(() => '?').join(',');

  const TABLES = [
    ['flag', 'user_id'],
    ['checkin', 'user_id'],
    ['flag_witness', 'user_id'],
    ['witness_pool', 'user_id'],
    ['recruit_applicant', 'user_id'],
    ['verdict', 'witness_id'],
    ['`like`', 'user_id'],
    ['supervise', 'user_id'],
    ['message', 'user_id'],
    ['notification', 'user_id'],
    ['session', 'user_id'],
    ['objection', 'user_id'],
    ['follow', 'from_user'],
  ];

  const tables = {};
  let total = 0;
  for (const t of TABLES) {
    try {
      const row = await db.queryOne(
        `SELECT COUNT(*) AS c FROM ${t[0]} WHERE ${t[1]} IN (${ph})`,
        ids
      );
      const n = row ? Number(row.c) || 0 : 0;
      tables[t[0].replace(/`/g, '') + '.' + t[1]] = n;
      total += n;
    } catch (e) {
      /* 表不存在 —— 跳过 */
    }
  }

  const assetRow = await db.queryOne('SELECT COUNT(*) AS c FROM test_asset');
  const accRow = await db.queryOne('SELECT COUNT(*) AS c FROM test_account');
  const assets = assetRow ? Number(assetRow.c) || 0 : 0;
  const accs = accRow ? Number(accRow.c) || 0 : 0;

  return {
    testUsers: ids.length,
    tables: tables,
    total: total,
    testAccounts: accs,
    testAssets: assets,
  };
}

/**
 * 找出全部测试账号的 user_id
 */
async function testUserIds() {
  const rows = await db.query(
    `SELECT id FROM \`user\`
      WHERE user_type = 'test' AND id LIKE ? AND openid LIKE ?`,
    [TEST_ID_PREFIX + '%', TEST_OPENID_PREFIX + '%']
  );
  return (rows || []).map(function (r) { return r.id; });
}

/**
 * 一键清空全部测试数据
 *
 * ⚠️ 三重条件保证真实用户绝不会被删：
 *      user_type='test' AND id LIKE 'usr_test_%' AND openid LIKE 'test_openid_%'
 *
 * ⚠️ 其余数据绝大多数靠 ON DELETE CASCADE 自动清（见 migrations/001_init.sql）
 *    —— 但有两张表没有外键指向 user，必须手工清：
 *      · ai_review    —— AI 判定留痕（biz_id 是裸字符串，没有外键）
 *      · recruit_applicant —— 报名表（外键指向 recruit，recruit 指向 flag，
 *                              删 user 时 flag 被级联删了，理论上会带走；
 *                              但如果 flag 已经被人工删过，就会残留）
 *    所以这里显式清一遍。
 *
 * ⚠️ 本函数【不动数据库结构】
 *    删表 / 删列属于「不可逆的 schema 变更」，
 *    而且删了 user_type 列之后，migrations/004_devtool.sql 再跑会报「列已存在」。
 *    —— 所以结构清理交给 scripts/cleanup-devtool-users.sql 手工执行，
 *       那里会把迁移记录一并清掉，两边配套。
 *
 * @param {object} opt { dropTables: 是否连 test_account / test_asset 表一起删 }
 */
async function purge(opt) {
  const o = opt || {};
  const ids = await testUserIds();

  /* ---- 素材库与档案（test_account 随 user 级联删，这里先删保险）---- */
  await db.execute('DELETE FROM test_asset');
  await db.execute('DELETE FROM test_account');

  let deletedUsers = 0;

  if (ids.length) {
    const ph = ids.map(() => '?').join(',');

    /* ---- 无外键的表：先手工清 ---- */
    await db.execute(
      `DELETE FROM ai_review WHERE biz_id IN (
         SELECT id FROM checkin WHERE user_id IN (${ph})
       )`,
      ids
    );
    await db.execute(
      `DELETE FROM recruit_applicant WHERE user_id IN (${ph})`,
      ids
    );

    /* ---- 删测试账号（其余表靠 CASCADE 自动清）---- */
    const del = await db.execute(
      `DELETE FROM \`user\`
        WHERE user_type = 'test' AND id LIKE ? AND openid LIKE ?`,
      [TEST_ID_PREFIX + '%', TEST_OPENID_PREFIX + '%']
    );
    deletedUsers = del.affectedRows || 0;
  }

  /* ---- 可选：连工具自己的两张表一起删 ---- */
  let droppedTables = false;
  if (o.dropTables) {
    await db.execute('DROP TABLE IF EXISTS `test_account`');
    await db.execute('DROP TABLE IF EXISTS `test_asset`');
    droppedTables = true;
  }

  logger.info('开发工具面板：测试数据已清空', {
    deletedUsers: deletedUsers,
    droppedTables: droppedTables,
  });

  return {
    deletedUsers: deletedUsers,
    deletedAssets: 0,
    droppedTables: droppedTables,
  };
}

/* ---------------------------------------------------------------------------
 * 十、导出
 * ------------------------------------------------------------------------ */

module.exports = {
  /* 账号 */
  listAccounts,
  initAccounts,
  updateAccount,
  deleteAccount,
  setAccountAvatar,
  findAccountByNo,
  isTestUser,
  /* 素材 */
  listAssets,
  addAsset,
  deleteAsset,
  uploadToCos,
  /* Flag */
  listTestFlags,
  createTestFlag,
  endPrep,
  skipPrep,
  backdateFlag,
  fillHistory,
  /* 打卡 */
  doCheckin,
  forcePass,
  /* 见证席 */
  witnessInvite,
  witnessRespond,
  witnessSetup,
  witnessVerdict,
  listWitnesses,
  /* 其他 */
  stats,
  purgePreview,
  purge,
  callApi,
  /* 常量 */
  TEST_ID_PREFIX,
  TEST_OPENID_PREFIX,
  POOL_MIN_INTERACTIONS,
  COS_PREFIX,
};
