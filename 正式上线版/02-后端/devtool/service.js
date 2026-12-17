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
const { closeRecruitOfFlag } = require('../src/services/recruitService');
const profileService = require('../src/services/profileService');
const { issueToken } = require('../src/middleware/auth');
const { newId, BizError, ERR, addDays } = require('../src/utils');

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

/**
 * 从 start_date 到今天过了多少天（UTC 口径，跟建局日期算法一致）
 *
 * @param {string} startDate  'YYYY-MM-DD'
 * @returns {number} 今天是这个局的第几天（1 起）；start_date 为空返回 0
 */
function daysSince(startDate) {
  if (!startDate) return 0;
  const s0 = new Date(String(startDate).slice(0, 10) + 'T00:00:00Z').getTime();
  const n0 = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
  if (isNaN(s0) || isNaN(n0)) return 0;
  return Math.floor((n0 - s0) / 86400000) + 1;
}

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
            (SELECT COUNT(*) FROM flag f WHERE f.user_id = ta.user_id AND f.status <> 'cancelled') AS flag_count,
            (SELECT COUNT(*) FROM checkin c WHERE c.user_id = ta.user_id AND c.status = 'ok') AS checkin_count,
            (SELECT COUNT(*) FROM flag_witness fw WHERE fw.user_id = ta.user_id AND fw.status = 'accepted') AS witness_count,
            (SELECT COUNT(*) FROM witness_pool wp WHERE wp.user_id = ta.user_id AND wp.status = 'open') AS in_pool,
            /* 待审条数：只算「真交过作业还在 pending」的打卡
             *   建局会预插第 1 天占位行（status=pending、photo_url 空），
             *   取消局也不删这些行 —— 若一起计入，空闲号也会显示「待审 N 条」。
             *   与「今天打卡」列同一口径：无照片 = 占位，不算待审。 */
            (SELECT COUNT(*) FROM checkin c2
              WHERE c2.user_id = ta.user_id
                AND c2.status = 'pending'
                AND c2.photo_url IS NOT NULL
                AND c2.photo_url <> '') AS pending_count,
            (SELECT COUNT(*) FROM flag f2 WHERE f2.user_id = ta.user_id AND f2.status = 'running') AS running_count
       FROM test_account ta
       JOIN user u ON u.id = ta.user_id
       LEFT JOIN user_stat s ON s.user_id = ta.user_id
      ORDER BY ta.account_no ASC`
  );

  /* ---------------------------------------------------------------------
   * 「当前局」= 这个号最近一个还在跑的局
   * ---------------------------------------------------------------------
   * ⚠️ 为什么单独查而不是用上面的子查询：
   *   账号列表要【每个号只显示一个当前局】，
   *   用子查询取「最新一个 running 的局」在一对多时会出错，
   *   这里一次性把所有 running 的局查出来，在 JS 里按 user_id 分组。
   */
  const runningRows = await db.query(
    `SELECT f.id, f.user_id, f.title, f.status, f.period_days, f.checked_days,
            f.streak, f.breaks, f.break_limit, f.start_date, f.end_date,
            f.start_weight, f.target_weight, f.cur_weight,
            f.deposit_amount, f.deposit_paid, f.deposit_status
       FROM flag f
      WHERE f.status = 'running'
      ORDER BY f.created_at DESC`
  );
  const runningByUser = {};
  (runningRows || []).forEach(function (f) {
    /* 同一个人可能有多个 running 的局 —— 取最近创建的那个 */
    if (!runningByUser[f.user_id]) runningByUser[f.user_id] = f;
  });

  /* ---------------------------------------------------------------------
   * 「未结束的局」= 筹备中 / 进行中 / 结算中
   * ---------------------------------------------------------------------
   * ⚠️ 2026-12-07 新增
   *   用户要求：「同一账号同一时间只能有一个局，建局后建局按钮置灰」。
   *   —— 能不能再建局，要看这个号【有没有还没结束的局】。
   *
   * 【为什么不能用 runningByUser】
   *   runningByUser 只查 status='running'，
   *   但「筹备中（prep）」的局也是【还没结束】——
   *   这时候再给同一个号建一个局，就会出现两个并行局，
   *   打卡页会不知道该往哪个局里打。所以口径要放宽到 prep/running/settling。
   */
  const activeRows = await db.query(
    `SELECT f.id, f.user_id, f.title, f.status, f.period_days, f.checked_days,
            f.breaks, f.start_date, f.end_date, f.deposit_amount, f.deposit_paid
       FROM flag f
      WHERE f.status IN ('prep','running','settling')
      ORDER BY f.created_at DESC`
  );
  /* ⚠️ 2026-12-07 新口径：「已立 FLAG」= 还挡着新局的那一局
   *   · 筹备中 → 挡
   *   · 进行中且最后一天还没打卡通过、结束日没过 → 挡
   *   · 最后一天已通过（待结算）→ 不挡，可以立新的
   *   和小程序「我的记录」、后端建局校验是同一个定义（services/flagPhase.js）。 */
  const flagPhase = require('../src/services/flagPhase');
  const phaseOkSet = await flagPhase.lastDayOkSet(activeRows || []);
  const todayStr0 = require('../src/utils').todayStr();
  const activeByUser = {};
  (activeRows || []).forEach(function (f) {
    if (!flagPhase.blocksNewFlag(f, phaseOkSet, todayStr0)) return;
    if (!activeByUser[f.user_id]) activeByUser[f.user_id] = f;
  });
  const waitingByUser = {};
  (activeRows || []).forEach(function (f) {
    if (flagPhase.isWaitingSettle(f, phaseOkSet)) waitingByUser[f.user_id] = (waitingByUser[f.user_id] || 0) + 1;
  });

  /* ---------------------------------------------------------------------
   * 「筹备中的局」（2026-12-07 新增）
   * ---------------------------------------------------------------------
   * ⚠️ 为什么单独查：
   *   上面那个 activeRows 把 prep/running/settling 混在一起，
   *   而且同一个人可能同时有多个 —— 取到的不一定是筹备中的那个。
   *   这里只要 prep 的，界面才知道该显示「结束筹备期」按钮。
   */
  const prepRows = await db.query(
    `SELECT f.id, f.user_id, f.title, f.prep_end_at
       FROM flag f
      WHERE f.status = 'prep'
      ORDER BY f.created_at DESC`
  );
  const prepByUser = {};
  (prepRows || []).forEach(function (f) {
    if (!prepByUser[f.user_id]) prepByUser[f.user_id] = f;
  });

  /* ---------------------------------------------------------------------
   * 「今天打卡没」
   * ---------------------------------------------------------------------
   * ⚠️ 为什么单独查而不是用子查询：
   *   子查询是「这个号所有局里今天有没有打卡」——
   *   但用户关心的是【当前这个局】今天打没打。
   *   一个号可能有旧局也今天打过，会误报「已打卡」。
   *   所以这里查「当前局 + 今天」的组合。
   */
  const todayCkRows = await db.query(
    `SELECT c.flag_id, c.user_id, c.status, c.day_index, c.check_date, c.photo_url
       FROM checkin c
      WHERE c.check_date = CURDATE()`
  );
  /* flagId → 今天的打卡记录
   *
   * ⚠️ 2026-12-07：只认【真的提交了打卡】的那些
   *   checkin 表里有一批【占位行】——
   *   建局时预生成第 1 天、后面几天懒生成（见 flagService.ensureCheckin）。
   *   那些行 photo_url 是空的、weight 还是起始体重、status='pending'，
   *   它们【不是用户打的卡】，只是「这一天的打卡位已经占好了」。
   *
   *   所以这里只把 photo_url 非空的行算进来 ——
   *   否则账号列表里会出现「今天已打卡」，但用户根本没交作业。 */
  const todayByFlag = {};
  (todayCkRows || []).forEach(function (c) {
    if (!c.photo_url) return;   /* 占位行，不算打卡 */
    /* 一个局今天可能有多条（补卡）—— 取最后一条 */
    todayByFlag[c.flag_id] = c;
  });

  /* ---------------------------------------------------------------------
   * 见证状态（2026-12-07 新增）
   * ---------------------------------------------------------------------
   * 【用户口径】待见证 / 无
   *   待见证 —— 这个号是某个进行中局的见证席，但还没给出判定
   *   无     —— 不是见证席，或者已经判完了
   *
   * 【怎么算「待见证」】
   *   ① 他接受了某个进行中局的见证席邀请（flag_witness.status='accepted'）
   *   ② 但在这个局上还没给过任何一票（没有 decision IS NOT NULL 的 verdict）
   *   —— 满足这两条就是「待见证」。
   *
   * 【为什么不用「今天待审」那套】
   *   原来账号列表里的「今日待审」指的是【他提交的打卡材料在等人审】，
   *   跟见证席完全不是一回事。用户明确要求：见证状态 = 待见证 / 无，
   *   原来的「今日待审」归到见证状态里。
   */
  const witnessRows = await db.query(
    `SELECT fw.user_id, fw.flag_id, fw.status,
            f.title AS flag_title, f.period_days, f.start_date, f.checked_days,
            f.status AS flag_status, f.user_id AS owner_id
       FROM flag_witness fw
       JOIN flag f ON f.id = fw.flag_id
      WHERE fw.status = 'accepted'
        AND f.status IN ('prep','running','settling')`
  );

  /* ---------------------------------------------------------------------
   * 待判节点要【精确】算出来，不能拍脑袋
   * ---------------------------------------------------------------------
   * ⚠️ 2026-12-07 再修正（用户反馈：有需要见证的节点时，页面上没有提示）
   *   之前有两处口径错了：
   *     ① 「这个局上只要给过一票就不再算待见证」——
   *        实际上一个局有好几个节点，判完第 1 个节点，第 2 个节点来了照样要判；
   *     ② 「我投过的票」没按【见证人】过滤 ——
   *        只要【别的见证人】在某个节点投过票，我这边也被当成「判过了」，
   *        于是多人见证时，后面的人永远看不到「待见证」。
   *
   * 【现在的口径】对每个「我已接受的、进行中的、不是我自己的」局，逐个节点看：
   *   ① 节点日 = PERIODS[周期].nodeDays[i]
   *   ② 那个节点日的打卡 status='ok'（有照片，才有的判）
   *   ③ 【我自己】在这个节点上还没投过票
   *   ④ 判定窗口（打卡通过后 48 小时）还没结束
   *   同时满足 → 这个节点就是「待我见证」的。
   *   待见证节点数 = witnessPendingCount，最小的节点号用来定位。
   */
  const pendingNodeRows = await db.query(
    `SELECT c.flag_id, c.day_index, c.status, c.passed_at
       FROM checkin c
      WHERE c.status = 'ok'`
  );
  /* flagId|dayIndex → passed_at */
  const okCheckins = new Map();
  (pendingNodeRows || []).forEach(function (c) {
    okCheckins.set(c.flag_id + '|' + c.day_index, c.passed_at);
  });

  /* 每个见证人自己投过的票（witnessId + flagId + nodeIndex）*/
  const myVerdictRows = await db.query(
    `SELECT witness_id, flag_id, node_index FROM verdict
      WHERE decision IS NOT NULL`
  );
  const myVerdictSet = new Set();
  (myVerdictRows || []).forEach(function (v) {
    myVerdictSet.add(v.witness_id + '|' + v.flag_id + '|' + v.node_index);
  });

  /* user_id → { pending: bool, flagId, flagTitle, nodeIndex, count } */
  const witnessState = {};
  (witnessRows || []).forEach(function (w) {
    const key = w.user_id;
    if (w.owner_id === w.user_id) return;   /* 自己的局不用自己见证 */

    const period = R.PERIODS[Number(w.period_days)] || R.PERIODS[7];
    let firstNode = 0;
    let count = 0;
    for (let i = 0; i < period.nodeDays.length; i++) {
      const idx = i + 1;
      const day = period.nodeDays[i];
      const key2 = w.flag_id + '|' + day;
      if (!okCheckins.has(key2)) continue;                                    /* 没打卡通过，没得判 */
      if (myVerdictSet.has(w.user_id + '|' + w.flag_id + '|' + idx)) continue; /* 我已经判过这一步 */
      const nodeDate = new Date(new Date(String(w.start_date) + 'T00:00:00Z').getTime() + (day - 1) * 86400000)
        .toISOString().slice(0, 10);
      if (R.isJudgeWindowClosedByCheckin(okCheckins.get(key2), nodeDate)) continue; /* 窗口结束了 */
      count++;
      if (!firstNode) firstNode = idx;
    }
    if (!firstNode) return;   /* 这个局上没有待我见证的事 */

    if (!witnessState[key]) {
      witnessState[key] = {
        pending: true,
        flagId: w.flag_id,
        flagTitle: w.flag_title,
        nodeIndex: firstNode,
        count: count,
      };
    } else {
      witnessState[key].count += count;
    }
  });

  /* ---------------------------------------------------------------------
   * 「见证」按钮角标：待处理数量汇总（2026-12-07 新增）
   * ---------------------------------------------------------------------
   * 【用户口径】「见证按钮增加消息数量汇总统计，显示待处理数量。」
   *   待处理 = 三类事相加（跟「见证」弹窗里三个页签的数字一致）：
   *     ① 待判定的节点数       —— 上面算好的 witnessPendingCount（见证节点页签）
   *     ② 待回应的邀请数       —— 别人邀请我当见证席，我还没接受/拒绝（收到的邀请页签）
   *                              只数【还能回应】的：没过期、局还在筹备期（名单冻结后接不了）
   *     ③ 待审批的见证申请数   —— 别人报名了我发起的局，我还没通过/拒绝（见证申请页签）
   *                              只数筹备期的局（名单只在筹备期能改）
   *   一次批量查完（不对每个账号单独查），账号多了也不会变慢。 */
  const inviteRows = await db.query(
    `SELECT fw.user_id, COUNT(*) AS n
       FROM flag_witness fw
       JOIN flag f ON f.id = fw.flag_id
      WHERE fw.status = 'invited'
        AND f.status = 'prep'
        AND (fw.expire_at IS NULL OR fw.expire_at > NOW())
      GROUP BY fw.user_id`
  );
  const inviteByUser = {};
  (inviteRows || []).forEach(function (x) { inviteByUser[x.user_id] = Number(x.n) || 0; });

  const applicantRows = await db.query(
    `SELECT f.user_id, COUNT(*) AS n
       FROM recruit_applicant ra
       JOIN recruit rc ON rc.id = ra.recruit_id
       JOIN flag f ON f.id = rc.flag_id
      WHERE ra.status = 'applied'
        AND rc.status = 'open'
        AND ra.user_id <> rc.publisher_id
        AND f.status = 'prep'
      GROUP BY f.user_id`
  );
  const applicantByUser = {};
  (applicantRows || []).forEach(function (x) { applicantByUser[x.user_id] = Number(x.n) || 0; });

  return (rows || []).map(function (r) {
    const cur = runningByUser[r.user_id] || null;

    /* 状态灯：绿=正常 黄=有断卡 红=有待审 白=空闲 */
    let state = 'idle';
    if (Number(r.pending_count) > 0) {
      state = 'pending';
    } else if (cur && Number(cur.breaks) > 0) {
      state = 'break';
    } else if (cur) {
      state = 'active';
    }

    /* 今天应该是第几天 —— 用开始日推算，实时反映「今天还没打卡」 */
    let todayIndex = 0;
    if (cur && cur.start_date) {
      const s0 = new Date(String(cur.start_date) + 'T00:00:00Z').getTime();
      const n0 = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').getTime();
      todayIndex = Math.floor((n0 - s0) / 86400000) + 1;
      if (todayIndex < 0) todayIndex = 0;
    }

    /* ---- 今天打卡状态 ----
     * ⚠️ 四种情况：
     *   done    —— 今天打了（通过或待审都算「打了」）
     *   pending —— 打了但还在等审核（红点提醒）
     *   none    —— 今天该打但没打（最需要提醒的）
     *   na      —— 没有进行中的局 / 今天不在打卡周期内 → 不提醒 */
    let todayCheckin = 'na';
    let todayCheckinText = '';
    if (cur) {
      const tc = todayByFlag[cur.id];
      if (tc) {
        todayCheckin = tc.status === 'ok' ? 'done'
          : (tc.status === 'pending' ? 'pending' : 'done');
        todayCheckinText = tc.status === 'ok' ? '今天已打卡'
          : (tc.status === 'pending' ? '今天待审' : '今天已打卡');
      } else if (todayIndex >= 1 && todayIndex <= Number(cur.period_days)) {
        /* 今天在打卡周期内但没打卡记录 */
        todayCheckin = 'none';
        todayCheckinText = '今天还没打卡';
      } else {
        /* 今天不在打卡周期内 */
        todayCheckin = 'na';
        todayCheckinText = '';
      }
    }

    return {
      id: r.id,
      userId: r.user_id,
      accountNo: r.account_no,
      nickname: r.user_nickname || r.nickname,
      avatarUrl: r.avatar_url || '',
      bio: r.bio || '',
      remark: r.remark || '',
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
      pendingCount: Number(r.pending_count) || 0,
      runningCount: Number(r.running_count) || 0,

      /* ---- 当前局（可能为 null）---- */
      state: state,
      todayIndex: todayIndex,
      /* ---- 今天打卡没（done / pending / none / na）---- */
      todayCheckin: todayCheckin,
      todayCheckinText: todayCheckinText,
      /* ---- 见证状态（2026-12-07 新增）---- */
      witnessPending: !!(witnessState[r.user_id] && witnessState[r.user_id].pending),
      witnessFlagId: witnessState[r.user_id] ? witnessState[r.user_id].flagId : '',
      witnessFlagTitle: witnessState[r.user_id] ? witnessState[r.user_id].flagTitle : '',
      witnessNodeIndex: witnessState[r.user_id] ? witnessState[r.user_id].nodeIndex : 0,
      witnessPendingCount: witnessState[r.user_id] ? witnessState[r.user_id].count : 0,
      /* ---- 「见证」按钮角标（待处理数量汇总）---- */
      witnessInviteCount: inviteByUser[r.user_id] || 0,
      witnessApplicantCount: applicantByUser[r.user_id] || 0,
      witnessBadge: (witnessState[r.user_id] ? witnessState[r.user_id].count : 0)
        + (inviteByUser[r.user_id] || 0)
        + (applicantByUser[r.user_id] || 0),
      /* ---- 未结束的局（2026-12-07 新增）----
       *   有它 → 这个号已经有局了，不能再建（按钮要置灰）。
       *   没有 → 可以建。 */
      hasActiveFlag: !!activeByUser[r.user_id],
      activeFlagId: activeByUser[r.user_id] ? activeByUser[r.user_id].id : '',
      activeFlagTitle: activeByUser[r.user_id] ? activeByUser[r.user_id].title : '',
      activeFlagStatus: activeByUser[r.user_id] ? activeByUser[r.user_id].status : '',
      /* 待结算的局数（最后一天已通过，等见证结果）—— 不挡新局 */
      waitingSettleCount: waitingByUser[r.user_id] || 0,
      /* ---- 筹备中的局（2026-12-07 新增）----
       *   刚建好的局先落在「筹备期」（跟真实用户一样有 24 小时）。
       *   账号列表里要能看到它，并且能点「结束筹备期」提前转正。
       *   —— 所以这里单独把 prep 的局查出来。 */
      prepFlagId: prepByUser[r.user_id] ? prepByUser[r.user_id].id : '',
      prepFlagTitle: prepByUser[r.user_id] ? prepByUser[r.user_id].title : '',
      prepEndAt: prepByUser[r.user_id] ? prepByUser[r.user_id].prep_end_at : '',
      currentFlag: cur ? {
        id: cur.id,
        title: cur.title,
        status: cur.status,
        periodDays: Number(cur.period_days) || 0,
        checkedDays: Number(cur.checked_days) || 0,
        streak: Number(cur.streak) || 0,
        breaks: Number(cur.breaks) || 0,
        breakLimit: Number(cur.break_limit) || 0,
        startDate: cur.start_date,
        endDate: cur.end_date,
        startWeight: Number(cur.start_weight) || 0,
        targetWeight: Number(cur.target_weight) || 0,
        curWeight: cur.cur_weight === null ? null : Number(cur.cur_weight),
        depositAmount: Number(cur.deposit_amount) || 0,
        depositPaid: Number(cur.deposit_paid) || 0,
        depositStatus: cur.deposit_status,
      } : null,
    };
  });
}

/**
 * 取某个账号【今天】的打卡详情
 *
 * ⚠️ 2026-12-07 新增
 *   用户要求：「打卡上传照片完成后状态改为已打卡，按钮切换为查看详情，
 *   禁止重复打卡提交」。
 *   —— 「查看详情」要能看到今天这条打卡记录：照片、体重、判定结果。
 *
 * 【为什么按日期查而不是按 day_index 查】
 *   补卡会让 day_index 跟今天对不上（今天补的是第 3 天）。
 *   用户在列表上看到的是「今天打没打」，所以按 check_date 查最准。
 *
 * @param {string} accountNo
 * @returns {Promise<object|null>}
 */
async function getTodayCheckin(accountNo) {
  const acc = await findAccountByNo(accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到测试账号：' + accountNo);

  const ck = await db.queryOne(
    `SELECT c.*, f.title AS flag_title, f.period_days
       FROM checkin c
       JOIN flag f ON f.id = c.flag_id
      WHERE c.user_id = ? AND c.check_date = CURDATE()
        AND c.photo_url <> ''
      ORDER BY c.created_at DESC
      LIMIT 1`,
    [acc.user_id]
  );
  if (!ck) return null;

  const photos = await db.query(
    `SELECT slot, photo_url, is_cover FROM checkin_photo
      WHERE checkin_id = ? ORDER BY slot ASC`,
    [ck.id]
  );

  return {
    id: ck.id,
    flagId: ck.flag_id,
    flagTitle: ck.flag_title,
    day: Number(ck.day_index),
    periodDays: Number(ck.period_days),
    date: ck.check_date,
    weight: Number(ck.weight),
    note: ck.note,
    handwrite: ck.handwrite,
    randomWord: ck.random_word,
    status: ck.status,
    statusText: CHECKIN_STATUS_TEXT[ck.status] || ck.status,
    photoUrl: ck.photo_url,
    photos: (photos || []).map(function (p) {
      return { url: p.photo_url, isCover: !!p.is_cover };
    }),
    aiVerdict: ck.ai_verdict,
    aiReason: ck.ai_reason,
    createdAt: ck.created_at,
  };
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

  /* ⚠️ 昵称上限 7 字 —— 跟小程序端保持一致（产品口径：用户名最长 7 个字） */
  const nickname = patch.nickname !== undefined ? String(patch.nickname).slice(0, 7) : acc.nickname;
  const bio = patch.bio !== undefined ? String(patch.bio).slice(0, 200) : acc.bio;
  /* 2026-12-07：后台备注（仅后台可见，不同步到 user 表） */
  const remark = patch.remark !== undefined ? String(patch.remark).slice(0, 200) : (acc.remark || '');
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
          SET nickname = ?, bio = ?, remark = ?, credit_score = ?, deposit_default = ?, in_pool = ?
        WHERE id = ?`,
      [nickname, bio, remark, credit, deposit, inPool, accountId]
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
 * 给测试账号设置头像
 *
 * ⚠️ 2026-12-06：支持两种方式
 *   ① 传 assetId —— 用素材库里的图片（老逻辑）
 *   ② 传 avatarUrl —— 直接给 URL（网页后台用的就是这个）
 *      后台里改头像是「选图 → 上传 COS → 拿 URL → 直接设」，
 *      不想再绕素材库那一步。
 *
 * @param {string} accountId
 * @param {string} assetId   test_asset.id（二选一）
 * @param {string} avatarUrl 图片 URL（二选一）
 */
async function setAccountAvatar(accountId, assetId, avatarUrl) {
  const acc = await db.queryOne('SELECT * FROM test_account WHERE id = ?', [accountId]);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '这个测试账号不存在');

  let url = '';
  if (avatarUrl !== undefined && avatarUrl !== null && String(avatarUrl).trim() !== '') {
    /* 直接用 URL —— 只允许 http/https，防止塞进 javascript: 之类的协议 */
    const s = String(avatarUrl).trim();
    if (!/^https?:\/\//i.test(s)) {
      throw new BizError(ERR.PARAM, '头像地址不合法');
    }
    url = s.slice(0, 512);
  } else if (assetId) {
  const asset = await db.queryOne('SELECT * FROM test_asset WHERE id = ?', [assetId]);
  if (!asset) throw new BizError(ERR.NOT_FOUND, '这个素材不存在');
    url = asset.photo_url;
  } else if (avatarUrl === undefined || avatarUrl === null) {
    /* 完全没传 avatarUrl 参数 —— 可能是老的「按素材设头像」调用 */
    throw new BizError(ERR.PARAM, '缺少头像地址');
  }
  /* ⚠️ avatarUrl 传了空字符串 = 主动清空头像 —— 允许 */

  await db.execute('UPDATE `user` SET avatar_url = ? WHERE id = ?', [url, acc.user_id]);
  return { id: accountId, avatarUrl: url };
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
        AND f.status <> 'cancelled'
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
      /* 今天是第几天（自动算；不在周期内 = 0）—— 打卡弹窗直接用，不让手填 */
      todayDay: (function () {
        const d = R.dayIndexOf(Number(f.period_days), String(f.start_date));
        return d >= 1 && d <= Number(f.period_days) ? d : 0;
      })(),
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

  /* ---- ② 押金：测试号【不走微信支付】----
   * ⚠️ 2026-12-14：正式环境 deposit.enabled=true 时，若仍调 /api/pay/create，
   *   测试 openid 会被微信打回「无效的openid」→ 支付路由软作废整局，
   *   后台就永远进不了筹备期（用户看到「卡住了」）。
   *   内测/后台建局口径：名义押金照记，直接标成已付，保留筹备→结束筹备→打卡链路。
   *   0 元档 / free 已在 createFlag 里处理，这里跳过。 */
  const fPay = await db.queryOne(
    'SELECT deposit_amount, deposit_status, deposit_paid FROM flag WHERE id = ?',
    [flagId]
  );
  const payAmt = Number(fPay && fPay.deposit_amount) || 0;
  if (fPay && fPay.deposit_status !== 'free' && fPay.deposit_status !== 'paid' && payAmt > 0) {
    await db.execute(
      `UPDATE flag SET deposit_status = 'paid', deposit_paid = ?
        WHERE id = ? AND status = 'prep'`,
      [payAmt, flagId]
    );
    logger.info('开发工具面板：测试号押金记为已付（不调微信）', { flagId, amount: payAmt });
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
    /* 2026-12-07：筹备期一结束，招募立刻关闭 */
    await closeRecruitOfFlag(tx, f.id, f.title);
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
 * 五之二、临时测试：快进到最后一天 / 强制结算
 * ---------------------------------------------------------------------------
 * 【用途】本地看不到结算结局时，用面板临时把某一局推到「今天=最后一天」，
 *   可选补齐历史、可选直接记末日通过，再强制调用 settleFlag。
 * 【对正式业务零影响】只改这一局自己的日期与打卡行；不改 settleSchedule /
 *   小程序打卡接口。上线前随整个 devtool/ 删除即可。
 * ------------------------------------------------------------------------ */

/** 素材库里现有的打卡照片 id（最多 30 张，循环用） */
async function listPhotoAssetIds() {
  const rows = await db.query(
    `SELECT id FROM test_asset WHERE kind = 'photo' ORDER BY created_at DESC LIMIT 30`
  );
  return (rows || []).map(function (r) { return r.id; });
}

/**
 * 测试补齐用的占位图：优先本局已有打卡照，其次素材库，再没有就空串（结算不强制看图）
 */
async function resolveTestPhotoUrl(flagId) {
  const fromCk = await db.queryOne(
    `SELECT photo_url FROM checkin
      WHERE flag_id = ? AND photo_url IS NOT NULL AND photo_url <> ''
      ORDER BY day_index DESC LIMIT 1`,
    [flagId]
  );
  if (fromCk && fromCk.photo_url) return fromCk.photo_url;

  const fromPho = await db.queryOne(
    `SELECT cp.photo_url FROM checkin_photo cp
       JOIN checkin c ON c.id = cp.checkin_id
      WHERE c.flag_id = ? AND cp.photo_url IS NOT NULL AND cp.photo_url <> ''
      ORDER BY c.day_index DESC, cp.slot ASC LIMIT 1`,
    [flagId]
  );
  if (fromPho && fromPho.photo_url) return fromPho.photo_url;

  const fromAsset = await db.queryOne(
    `SELECT photo_url FROM test_asset
      WHERE kind = 'photo' AND photo_url IS NOT NULL AND photo_url <> ''
      ORDER BY created_at DESC LIMIT 1`
  );
  return (fromAsset && fromAsset.photo_url) || '';
}

/**
 * 把某一天记为「已通过」（不走 AI，测试用；可无素材）
 * @param {object} f flag 行（须已是最新 start_date）
 * @param {number} day
 * @param {number} [weight]
 * @param {string} [photoUrl]
 */
async function passDayForTest(f, day, weight, photoUrl) {
  const ck = await flagService.ensureCheckin(f, day);
  if (ck.status === 'ok') return { day: day, checkinId: ck.id, skipped: true };

  const w = weight !== undefined && weight !== null && weight !== ''
    ? Number(weight)
    : Number(f.start_weight);
  const photo = photoUrl || ck.photo_url || '';

  await db.execute(
    `UPDATE checkin
        SET weight = ?, handwrite = ?, photo_url = ?, note = ?, status = 'pending',
            is_node_day = ?, updated_at = NOW()
      WHERE id = ?`,
    [
      w,
      ck.random_word || '',
      photo,
      '测试快进补齐',
      R.isNodeDay(f.period_days, day) ? 1 : 0,
      ck.id,
    ]
  );

  await db.execute('DELETE FROM checkin_photo WHERE checkin_id = ?', [ck.id]);
  if (photo) {
    await db.execute(
      `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url, is_cover)
       VALUES (?, ?, 0, ?, 1)`,
      [newId('pho'), ck.id, photo]
    );
  }
  await db.execute('UPDATE flag SET cur_weight = ? WHERE id = ?', [w, f.id]);

  await flagService.applyVerdict({
    checkinId: ck.id,
    flagId: f.id,
    day: day,
    verdict: 'ok',
    score: null,
    verdictText: '测试快进',
    reason: '开发工具：快进/补齐（可无素材）',
  });

  return { day: day, checkinId: ck.id, weight: w, skipped: false };
}

/**
 * 把某一天记为「已通过」（带素材；兼容旧调用）
 */
async function passDayWithAsset(f, day, assetId, weight) {
  const asset = await db.queryOne('SELECT * FROM `test_asset` WHERE id = ?', [assetId]);
  if (!asset) {
    return passDayForTest(f, day, weight, '');
  }

  const w = weight !== undefined && weight !== null && weight !== ''
    ? Number(weight)
    : (asset.weight === null || asset.weight === undefined
      ? Number(f.start_weight)
      : Number(asset.weight));

  const r = await passDayForTest(f, day, w, asset.photo_url);
  if (!r.skipped) {
    await db.execute(
      'UPDATE test_asset SET used_count = used_count + 1 WHERE id = ?',
      [asset.id]
    );
  }
  return r;
}

/**
 * 无素材时补齐第 1～days 天：体重从起始线性收到目标附近
 */
async function fillHistoryNoAsset(flagId, days) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');

  const n = Math.max(0, Math.min(60, Number(days) || 0));
  const photo = await resolveTestPhotoUrl(flagId);
  const startW = Number(f.start_weight) || 60;
  const targetW = Number(f.target_weight) || startW;
  const filled = [];

  for (let d = 1; d <= n; d++) {
    /* 接近目标但最后一天留给 jumpLastAndSettle 再压到 target */
    const ratio = n <= 1 ? 0.5 : (d - 1) / n;
    const w = Math.round((startW + (targetW - startW) * ratio) * 10) / 10;
    const r = await passDayForTest(f, d, w, photo);
    if (!r.skipped) filled.push(r);
  }
  return filled;
}

/**
 * 同步这一局所有打卡行的 check_date / random_word（按新的 start_date）
 * 已通过的行也改日期，方便日历对齐；词跟着日期走。
 */
async function resyncCheckinDates(flagId, startDate) {
  const rows = await db.query(
    'SELECT id, day_index FROM checkin WHERE flag_id = ? ORDER BY day_index ASC',
    [flagId]
  );
  for (let i = 0; i < (rows || []).length; i++) {
    const c = rows[i];
    const date = addDays(startDate, Number(c.day_index) - 1);
    const word = R.checkinWordForDate(date);
    await db.execute(
      'UPDATE checkin SET check_date = ?, random_word = ? WHERE id = ?',
      [date, word, c.id]
    );
  }
}

/**
 * 快进到最后一天：今天 = end_date
 *
 * @param {string} flagId
 * @param {object} [opt]
 * @param {boolean} [opt.fillHistory=true]  是否用素材把第 1~(周期-1) 天补齐为已通过
 * @param {string[]} [opt.assetIds]         素材 id；不传则自动取素材库
 * @param {boolean} [opt.resetBreaks=true]  清零断卡次数（否则历史断卡可能直接判负）
 */
async function jumpToLastDay(flagId, opt) {
  opt = opt || {};
  let f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (['success', 'failed', 'cancelled'].includes(f.status)) {
    throw new BizError(ERR.PARAM, '这一局已经结算过了');
  }

  /* 筹备中 → 先结束筹备，否则没有 running 日历 */
  if (f.status === 'prep') {
    await skipPrep(f);
    f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  }
  if (f.status !== 'running' && f.status !== 'settling') {
    throw new BizError(ERR.PARAM, '当前状态不能快进：' + f.status);
  }

  const period = Number(f.period_days) || 0;
  if (period < 1) throw new BizError(ERR.PARAM, '周期异常');

  /* backdate = period-1 → 生效日在 (period-1) 天前 → 今天正好是最后一天 */
  const backDays = period - 1;
  const dates = await backdateFlag(flagId, backDays);
  await resyncCheckinDates(flagId, dates.startDate);

  f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);

  if (opt.resetBreaks !== false) {
    await db.execute('UPDATE flag SET breaks = 0 WHERE id = ?', [flagId]);
  }

  let filled = [];
  const doFill = opt.fillHistory !== false;
  if (doFill && backDays > 0) {
    let assetIds = Array.isArray(opt.assetIds) ? opt.assetIds.filter(Boolean) : [];
    if (!assetIds.length) assetIds = await listPhotoAssetIds();
    if (assetIds.length) {
      filled = await fillHistory(flagId, f.user_id, backDays, assetIds);
    } else {
      /* 无素材也能补齐：只写体重 + 通过，结算测流程够用 */
      filled = await fillHistoryNoAsset(flagId, backDays);
    }
  }

  logger.info('开发工具面板：快进到最后一天', {
    flagId: flagId,
    startDate: dates.startDate,
    endDate: dates.endDate,
    filled: filled.length,
  });

  return {
    flagId: flagId,
    periodDays: period,
    startDate: dates.startDate,
    endDate: dates.endDate,
    todayIsLastDay: true,
    filledDays: filled.length,
    lastDayIndex: period,
  };
}

/**
 * 强制结算本局（绕过「等到明天 / 48h 窗口」）
 * 直接调 flagService.settleFlag —— 正式结算逻辑原样跑一遍。
 */
async function forceSettle(flagId) {
  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (['success', 'failed', 'cancelled'].includes(f.status)) {
    return { skipped: true, reason: '已结算过', status: f.status };
  }
  if (f.status === 'prep') {
    throw new BizError(ERR.PARAM, '还在筹备期，先结束筹备或先「快进到最后一天」');
  }

  const r = await flagService.settleFlag(flagId, {
    reason: 'auto',
    cheatEstablished: false,
  });

  const after = await db.queryOne(
    'SELECT status, result, credit_delta, lost_amount, settle_note FROM flag WHERE id = ?',
    [flagId]
  );

  logger.info('开发工具面板：强制结算', { flagId: flagId, status: after && after.status });

  return {
    skipped: !!(r && r.skipped),
    reason: r && r.reason,
    status: after && after.status,
    outcomeReason: after && (after.settle_note || after.result),
    result: after && after.result,
    creditDelta: after && after.credit_delta,
    lostAmount: after && after.lost_amount,
  };
}

/**
 * 一键：快进末日 + 补齐历史 + 末日记通过（体重=目标）+ 强制结算
 * 方便本地直接看到成功结算结局。
 */
async function jumpLastAndSettle(flagId, opt) {
  opt = opt || {};
  const jump = await jumpToLastDay(flagId, {
    fillHistory: opt.fillHistory !== false,
    assetIds: opt.assetIds,
    resetBreaks: true,
  });

  let f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
  const lastDay = Number(f.period_days);
  /* 体重压到目标，方便走出「达标成功」结局；要测失败可改 opt.failWeight */
  const weight = opt.failWeight !== undefined && opt.failWeight !== null
    ? Number(opt.failWeight)
    : Number(f.target_weight);

  let last;
  let assetIds = Array.isArray(opt.assetIds) ? opt.assetIds.filter(Boolean) : [];
  if (!assetIds.length) assetIds = await listPhotoAssetIds();
  if (assetIds.length) {
    last = await passDayWithAsset(f, lastDay, assetIds[0], weight);
  } else {
    const photo = await resolveTestPhotoUrl(flagId);
    last = await passDayForTest(f, lastDay, weight, photo);
  }
  const settle = await forceSettle(flagId);

  return { jump: jump, lastDay: last, settle: settle };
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
 * 打卡 —— 直接传照片 URL（不经过素材库）
 *
 * ⚠️ 为什么要有这个版本
 *   doCheckin() 走的是「素材 id」：照片先上传到 test_asset 表，打卡时再选。
 *   那是【两次转发】—— 传一次照片、选一次照片，管理 50 个号时非常低效。
 *
 *   这个版本直接把 photoUrl 传进来：
 *     浏览器选图 → 立刻上传到 COS → 拿到 URL → 直接打卡
 *   中间不落 test_asset 表。
 *
 * @param {object} p
 * @param {string} p.accountNo
 * @param {string} p.flagId
 * @param {number} p.day
 * @param {string} p.photoUrl      打卡照（物证）URL —— 必填
 * @param {string[]} p.photoUrls   补充照片 URL 列表（可选，最多 3 张）
 * @param {number} p.weight        体重（不传就用局的起始体重）
 * @param {string} p.handwrite     手写词（不传就空）
 * @param {string} p.note          留言
 */
async function doCheckinByUrl(p) {
  const acc = await findAccountByNo(p.accountNo);
  if (!acc) throw new BizError(ERR.NOT_FOUND, '找不到这个测试账号：' + p.accountNo);

  const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [p.flagId]);
  if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
  if (f.user_id !== acc.user_id) {
    throw new BizError(ERR.FORBIDDEN, '这个局不是这个测试账号的');
  }
  if (!p.photoUrl) {
    throw new BizError(ERR.PARAM, '打卡照是必填的 —— 先选一张照片');
  }

  /* ⚠️ 2026-12-07：第几天【自动算】，体重【由 AI 从照片读】，都不再让人填。
   *   · 没传 day → 按开始日算出今天是第几天（跟小程序「今天打卡」一致）
   *   · 没传 weight → 不写体重，交给 submitCheckin 里的 AI 识别（读不到时兜底）
   *   （批量打卡等老入口仍可显式传 day / weight，行为不变）*/
  let day = Number(p.day);
  if (!Number.isInteger(day) || day < 1) {
    day = R.dayIndexOf(Number(f.period_days), String(f.start_date));
    if (day < 1 || day > Number(f.period_days)) {
      throw new BizError(ERR.CONFLICT, '今天不在这个局的打卡周期内，不能打卡');
    }
  }
  const weight = p.weight !== undefined && p.weight !== '' && p.weight !== null
    ? Number(p.weight)
    : 0;

  const extra = Array.isArray(p.photoUrls) ? p.photoUrls.filter(Boolean).slice(0, 3) : [];

  /* ⚠️ 网页后台测号打卡：不走 AI，直接记通过。
   *   只影响本入口（/admin/api/checkin/by-url）。
   *   小程序打卡仍走 flagService.submitCheckin，必须实拍 + 完整判定。 */
  if (f.status !== 'running') {
    throw new BizError(ERR.CONFLICT, '当前状态不能打卡');
  }
  const w = (Number.isFinite(weight) && weight > 0)
    ? weight
    : (Number(f.cur_weight) || Number(f.start_weight) || 0);

  const pass = await passDayForTest(f, day, w, String(p.photoUrl));
  if (!pass.skipped) {
    await db.execute(
      `UPDATE checkin SET note = ?, handwrite = ?, updated_at = NOW() WHERE id = ?`,
      [String(p.note || ''), String(p.handwrite || ''), pass.checkinId]
    );
    for (let i = 0; i < extra.length; i++) {
      await db.execute(
        `INSERT INTO checkin_photo (id, checkin_id, slot, photo_url, is_cover)
         VALUES (?, ?, ?, ?, 0)`,
        [newId('pho'), pass.checkinId, i + 1, extra[i]]
      );
    }
  }

  return {
    checkinId: pass.checkinId || '',
    day: day,
    status: 'ok',
    statusText: CHECKIN_STATUS_TEXT.ok || '通过（已计入打卡天数）',
    aiVerdict: 'pass',
    aiReason: '网页后台测号打卡：跳过 AI 判定',
    issues: [],
    canForce: false,
  };
}

/* ---------------------------------------------------------------------------
 * 六之二、批量操作（管 50 个号用）
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   50 个号逐个点「操作」→ 建局 → 打卡 = 100+ 次点击。
 *   批量操作把「N 次点击」压成「1 次点击 + 1 次确认」。
 * ------------------------------------------------------------------------- */

/**
 * 批量建局
 *
 * @param {object} p
 * @param {string} p.fromNo       起始编号（'01'）
 * @param {string} p.toNo         结束编号（'50'）
 * @param {string} p.titleTpl     标题模板，{n} 会被替换成编号
 * @param {number} p.periodDays
 * @param {number} p.startWeight
 * @param {number} p.targetWeight
 * @param {number} p.depositAmount
 * @param {number} p.witnessCount 每个局配几个见证人
 * @param {string} p.witnessMode  'rotate'（自动轮换）| 'fixed'（固定一批）| 'none'
 * @param {string[]} p.witnessAccountNos  witnessMode='fixed' 时用这一批
 * @param {boolean} p.skipExisting 已有 running 的局就跳过（幂等）
 * @returns {Promise<object>}
 */
async function batchCreateFlags(p) {
  const opt = p || {};
  const fromNo = String(opt.fromNo || '01').padStart(2, '0');
  const toNo = String(opt.toNo || '50').padStart(2, '0');
  const from = Number(fromNo);
  const to = Number(toNo);
  if (!from || !to || to < from || to - from > 199) {
    throw new BizError(ERR.PARAM, '编号范围不合法');
  }

  const titleTpl = String(opt.titleTpl || '测试减肥目标 {n}');
  const periodDays = Number(opt.periodDays) || 14;
  const startWeight = Number(opt.startWeight) || 60;
  const targetWeight = Number(opt.targetWeight) || 55;
  const depositAmount = Number(opt.depositAmount) || 0;
  const witnessCount = Math.max(0, Math.min(5, Number(opt.witnessCount) || 0));
  const witnessMode = String(opt.witnessMode || 'rotate');
  const fixedWitnesses = Array.isArray(opt.witnessAccountNos) ? opt.witnessAccountNos : [];
  const skipExisting = opt.skipExisting !== false;

  /* ---- 找出所有测试账号，按编号排序 ---- */
  const accounts = await db.query(
    `SELECT ta.account_no, ta.user_id
       FROM test_account ta
      ORDER BY ta.account_no ASC`
  );
  const inRange = (accounts || []).filter(function (a) {
    const n = Number(a.account_no);
    return n >= from && n <= to;
  });
  if (!inRange.length) {
    throw new BizError(ERR.NOT_FOUND, '这个编号范围内没有测试账号');
  }

  /* ---- 见证账号池（排除自己）---- */
  const allNos = (accounts || []).map(function (a) { return a.account_no; });

  /* ---- 已有 running 的局（幂等：跳过）---- */
  const existingRows = await db.query(
    `SELECT f.user_id FROM flag f WHERE f.status = 'running'`
  );
  const runningUserIds = {};
  (existingRows || []).forEach(function (r) { runningUserIds[r.user_id] = true; });

  const results = [];
  let okCount = 0;
  let skipCount = 0;
  let failCount = 0;

  for (const acc of inRange) {
    if (skipExisting && runningUserIds[acc.user_id]) {
      skipCount++;
      results.push({ accountNo: acc.account_no, status: 'skipped', msg: '已有进行中的局' });
      continue;
    }

    /* ---- 见证账号：自动轮换 ----
     * ⚠️ 轮换的意义：让见证关系变成【网状】而不是【所有人看同一个人】。
     *   01 的局用 02/03，02 的局用 04/05 …… 尽量避开自己和前一个号。 */
    let witnessNos = [];
    if (witnessMode === 'fixed') {
      witnessNos = fixedWitnesses.filter(function (no) { return no !== acc.account_no; });
    } else if (witnessMode === 'rotate' && witnessCount > 0) {
      const startAt = (Number(acc.account_no) - 1) % Math.max(1, allNos.length);
      for (let k = 0; k < witnessCount; k++) {
        const idx = (startAt + 1 + k) % allNos.length;
        const no = allNos[idx];
        if (no && no !== acc.account_no && witnessNos.indexOf(no) < 0) {
          witnessNos.push(no);
        }
      }
    }

    const title = titleTpl.replace(/\{n\}/g, acc.account_no);

    try {
      const r = await createTestFlag({
        accountNo: acc.account_no,
        title: title,
        periodDays: periodDays,
        startWeight: startWeight,
        targetWeight: targetWeight,
        depositAmount: depositAmount,
        witnessAccountNos: witnessNos,
      });
      okCount++;
      results.push({
        accountNo: acc.account_no,
        status: 'ok',
        flagId: r.id,
        title: title,
        witnesses: r.accepted || witnessNos,
        msg: '已建局',
      });
    } catch (e) {
      failCount++;
      results.push({ accountNo: acc.account_no, status: 'failed', msg: e.message });
      logger.warn('批量建局：某个号失败', { accountNo: acc.account_no, err: e.message });
    }
  }

  logger.info('批量建局完成', { fromNo, toNo, okCount, skipCount, failCount });

  return {
    total: inRange.length,
    ok: okCount,
    skipped: skipCount,
    failed: failCount,
    results: results,
  };
}

/**
 * 批量打卡（按局推进）
 *
 * ⚠️【体重自动推算】
 *   体重按「起始体重 - 每天掉 0.2kg」算，并封顶在目标体重。
 *   这样 50 个号打出来的曲线是自然递减的，不像「同一个数字复制 50 遍」。
 *
 * @param {object} p
 * @param {Array} p.items  [{ accountNo, flagId, day, photoUrl, photoUrls?, weight?, note? }]
 * @param {number} p.weightStep 每天掉多少 kg（默认 0.2）
 * @param {boolean} p.autoWeight 体重是否自动推算（默认 true）
 */
async function batchCheckin(p) {
  const opt = p || {};
  const items = Array.isArray(opt.items) ? opt.items : [];
  if (!items.length) throw new BizError(ERR.PARAM, '没有要打卡的局');
  if (items.length > 100) throw new BizError(ERR.PARAM, '一次最多打 100 个');

  const autoWeight = opt.autoWeight !== false;
  const weightStep = Number(opt.weightStep) || 0.2;

  const results = [];
  let okCount = 0;
  let failCount = 0;

  for (const it of items) {
    try {
      /* ---- 体重自动推算 ---- */
      let weight = it.weight;
      if (autoWeight && (weight === undefined || weight === '' || weight === null)) {
        const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [it.flagId]);
        if (f) {
          const sw = Number(f.start_weight) || 0;
          const tw = Number(f.target_weight) || 0;
          const day = Math.max(1, Number(it.day) || 1);
          let w = sw - weightStep * (day - 1);
          if (tw > 0 && w < tw) w = tw;
          if (w < 1) w = 1;
          weight = Math.round(w * 100) / 100;
        }
      }

      const r = await doCheckinByUrl({
        accountNo: it.accountNo,
        flagId: it.flagId,
        day: it.day,
        photoUrl: it.photoUrl,
        photoUrls: it.photoUrls,
        weight: weight,
        note: it.note,
      });

      if (r.status === 'ok') {
        okCount++;
      } else {
        failCount++;
      }
      results.push({
        accountNo: it.accountNo,
        day: it.day,
        status: r.status,
        statusText: r.statusText,
        weight: weight,
      });
    } catch (e) {
      failCount++;
      results.push({
        accountNo: it.accountNo,
        day: it.day,
        status: 'failed',
        statusText: e.message,
      });
      logger.warn('批量打卡：某个失败', { accountNo: it.accountNo, err: e.message });
    }
  }

  logger.info('批量打卡完成', { total: items.length, ok: okCount, failed: failCount });

  return {
    total: items.length,
    ok: okCount,
    failed: failCount,
    results: results,
  };
}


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
 * 统计【某一类用户】的全局指标
 *
 * ⚠️ 2026-12-06 重构：
 *   原来 stats() 是「内测视角」—— 所有指标都只统计测试账号。
 *   但这个后台【正式上线后也要用】，那时候要看的是真实用户的数据。
 *   所以拆成两个口径：
 *     · real —— 正式用户（user_type='real'）
 *     · test —— 内测账号（user_type='test' 且 id 前缀 usr_test_）
 *
 * 【为什么不直接写两个函数】
 *   两边的指标口径【完全一样】，只是 WHERE 条件不同。
 *   写两遍 = 以后加指标要改两处 = 迟早不一致。
 *   所以做成一个通用函数，靠参数切换。
 *
 * @param {'real'|'test'} userType
 */
async function statsByType(userType) {
  const isTest = userType === 'test';

  const q = async function (sql, params) {
    const row = await db.queryOne(sql, params);
    return row ? Number(Object.values(row)[0]) || 0 : 0;
  };

  /* ⚠️ 内测口径：三重条件（user_type + id 前缀 + openid 前缀）
     正式口径：user_type='real'
     —— 跟 devtool/README 里「测试账号判定」保持一致，避免误伤。 */
  const uidSql = isTest
    ? 'SELECT id FROM `user` WHERE user_type = \'test\' AND id LIKE ?'
    : 'SELECT id FROM `user` WHERE user_type = \'real\'';
  const uidP = isTest ? [TEST_ID_PREFIX + '%'] : [];

  const users = await q(
    isTest
      ? 'SELECT COUNT(*) AS c FROM `user` WHERE user_type = \'test\' AND id LIKE ?'
      : 'SELECT COUNT(*) AS c FROM `user` WHERE user_type = \'real\'',
    uidP
  );

  /* ⚠️ 已取消局不进运营统计（总数 / 押金汇总 / 打卡天数等） */
  const flags = await q(
    `SELECT COUNT(*) AS c FROM flag
      WHERE user_id IN (${uidSql}) AND status <> 'cancelled'`,
    uidP
  );
  const checkins = await q(`SELECT COUNT(*) AS c FROM checkin WHERE user_id IN (${uidSql})`, uidP);
  const witnesses = await q(`SELECT COUNT(*) AS c FROM flag_witness WHERE user_id IN (${uidSql})`, uidP);
  const verdicts = await q(`SELECT COUNT(*) AS c FROM verdict WHERE witness_id IN (${uidSql})`, uidP);
  const pool = await q(`SELECT COUNT(*) AS c FROM witness_pool WHERE user_id IN (${uidSql})`, uidP);

  /* ---- Flag 状态分布（不含 cancelled；取消局运营侧忽略）---- */
  const flagStatusRows = await db.query(
    `SELECT f.status, COUNT(*) AS n
       FROM flag f
      WHERE f.user_id IN (${uidSql})
        AND f.status <> 'cancelled'
      GROUP BY f.status`,
    uidP
  );
  const flagByStatus = {};
  (flagStatusRows || []).forEach(function (r) {
    flagByStatus[r.status] = Number(r.n) || 0;
  });

  /* ---- 打卡天数 / 断卡 / 押金 汇总 ---- */
  const aggRow = await db.queryOne(
    `SELECT COALESCE(SUM(f.checked_days), 0)   AS total_checked_days,
            COALESCE(SUM(f.breaks), 0)         AS total_breaks,
            COALESCE(SUM(f.deposit_amount), 0) AS deposit_amount,
            COALESCE(SUM(f.deposit_paid), 0)   AS deposit_paid,
            COALESCE(AVG(f.period_days), 0)    AS avg_period
       FROM flag f
      WHERE f.user_id IN (${uidSql})
        AND f.status <> 'cancelled'`,
    uidP
  );

  /* ---- 信用分统计 ---- */
  const creditRow = await db.queryOne(
    `SELECT COUNT(*) AS n,
            COALESCE(AVG(u.credit_score), 0) AS avg_credit,
            COALESCE(MIN(u.credit_score), 0) AS min_credit,
            COALESCE(MAX(u.credit_score), 0) AS max_credit,
            COALESCE(SUM(CASE WHEN u.credit_score < 50 THEN 1 ELSE 0 END), 0) AS risky
       FROM \`user\` u
      WHERE u.user_type = ?${isTest ? ' AND u.id LIKE ?' : ''}`,
    isTest ? ['test', TEST_ID_PREFIX + '%'] : ['real']
  );

  /* ---- 打卡状态分布 ---- */
  const ckStatusRows = await db.query(
    `SELECT c.status, COUNT(*) AS n
       FROM checkin c
      WHERE c.user_id IN (${uidSql})
      GROUP BY c.status`,
    uidP
  );
  const checkinByStatus = {};
  (ckStatusRows || []).forEach(function (r) {
    checkinByStatus[r.status] = Number(r.n) || 0;
  });

  /* ---- 今天有没有打卡（正式用户运营最关心这个）---- */
  const todayRow = await db.queryOne(
    `SELECT COUNT(DISTINCT c.user_id) AS n
       FROM checkin c
      WHERE c.user_id IN (${uidSql})
        AND c.check_date = CURDATE()`,
    uidP
  );

  /* ---------------------------------------------------------------------
   * 今日打卡统计（已打卡 / 没打卡）—— 2026-12-07 新增
   * ---------------------------------------------------------------------
   * 【口径说明】
   *   「今天打卡人数」= 今天提交过打卡记录的人数。
   *   「今天没打卡」= 今天【应该】打卡、但没提交的人数。
   *
   * 【怎么算「应该打卡」】
   *   拿这个人口下【进行中】的局，用 start_date 推算今天是不是在打卡周期内：
   *     今天第 N 天 = 今天 - start_date + 1
   *   在周期内（1 ≤ N ≤ period_days）才算「今天该打卡」。
   *   —— 那些还没建局、或者局已经结束的号，不算「没打卡」，
   *      否则正式用户刚上线时「没打卡」会是一个吓人的大数字。
   */
  const todayDetail = await todayCheckinStats(uidSql, uidP);

  /* ---------------------------------------------------------------------
   * 失败原因分类 —— 2026-12-07 新增
   * ---------------------------------------------------------------------
   * 【用户口径】断卡 / 用户异议判定失败 / 作弊
   *
   * 【映射规则】
   *   断卡（break）        flag.result = 'break'
   *   作弊（cheat）        flag.result = 'cheat'
   *   异议判定失败         flag.result 不是上面两个，
   *                        但这个局【有成立的异议】（objection.status='upheld'）
   *   —— 只有「异议成立」才把这一局算到「异议判定失败」名下。
   *
   * 【为什么不能只看 flag.result】
   *   异议成立后如果局被判负，result 存的可能是 'failed' 或 'not_reached'，
   *   光看 result 分不出「是断卡导致的失败」还是「是异议导致的失败」。
   */
  const failReasons = await failureReasonStats(uidSql, uidP);

  /* ---------------------------------------------------------------------
   * 见证席待办 —— 2026-12-07 新增
   * ---------------------------------------------------------------------
   *   pendingWitness = 见证席已接受邀请，但还没给出判定（verdict.decision IS NULL）
   *   —— 对应账号列表里的「待见证」。
   */
  const pendingWitnessRow = await db.queryOne(
    `SELECT COUNT(DISTINCT fw.user_id) AS n
       FROM flag_witness fw
       JOIN flag f ON f.id = fw.flag_id
      WHERE fw.user_id IN (${uidSql})
        AND fw.status = 'accepted'
        AND f.status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM verdict v
           WHERE v.flag_id = fw.flag_id
             AND v.witness_id = fw.user_id
             AND v.decision IS NOT NULL
        )`,
    uidP
  );

  return {
    users: users,
    flags: flags,
    checkins: checkins,
    witnesses: witnesses,
    verdicts: verdicts,
    poolMembers: pool,

    /* ---- Flag 状态分布 ---- */
    flagByStatus: flagByStatus,
    flagPrep: flagByStatus.prep || 0,
    flagRunning: flagByStatus.running || 0,
    flagSettling: flagByStatus.settling || 0,
    flagSuccess: flagByStatus.success || 0,
    flagFailed: flagByStatus.failed || 0,
    /* 取消局不进统计；字段保留为 0，兼容旧前端 */
    flagCancelled: 0,

    /* ---- 打卡 / 断卡 / 押金 汇总 ---- */
    totalCheckedDays: Number(aggRow ? aggRow.total_checked_days : 0) || 0,
    totalBreaks: Number(aggRow ? aggRow.total_breaks : 0) || 0,
    depositAmount: Number(aggRow ? aggRow.deposit_amount : 0) || 0,
    depositPaid: Number(aggRow ? aggRow.deposit_paid : 0) || 0,
    avgPeriodDays: Number(aggRow ? aggRow.avg_period : 0) || 0,

    /* ---- 信用分统计 ---- */
    creditAvg: Number(creditRow ? creditRow.avg_credit : 0) || 0,
    creditMin: Number(creditRow ? creditRow.min_credit : 0) || 0,
    creditMax: Number(creditRow ? creditRow.max_credit : 0) || 0,
    creditRisky: Number(creditRow ? creditRow.risky : 0) || 0,

    /* ---- 打卡状态分布 ---- */
    checkinByStatus: checkinByStatus,
    checkinOk: checkinByStatus.ok || 0,
    checkinPending: checkinByStatus.pending || 0,
    checkinRejected: checkinByStatus.rejected || 0,

    /* ---- 今天有几个人打卡 ---- */
    checkedToday: Number(todayRow ? todayRow.n : 0) || 0,

    /* ---- 今日打卡统计（2026-12-07 新增）---- */
    todayChecked: todayDetail.checked,
    todayNotChecked: todayDetail.notChecked,
    todayShouldCheck: todayDetail.shouldCheck,

    /* ---- 失败原因分类（2026-12-07 新增）---- */
    failBreak: failReasons.break,
    failObjection: failReasons.objection,
    failCheat: failReasons.cheat,
    failNotReached: failReasons.notReached,
    failNoData: failReasons.noData,
    failOther: failReasons.other,

    /* ---- 待见证人数（2026-12-07 新增）---- */
    pendingWitness: Number(pendingWitnessRow ? pendingWitnessRow.n : 0) || 0,
  };
}

/* ===========================================================================
 * 统计辅助函数（2026-12-07 新增）
 * ========================================================================= */

/**
 * 今日打卡统计：已打卡 / 没打卡
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-07 用户要求：「已打卡 + 没打卡 应该等于进行中」】
 *   原来这里是【按人】算的：
 *     · 已打卡 = 今天提交过打卡记录的去重人数
 *     · 没打卡 = 有进行中局、但今天没提交的人数
 *   而上面的「进行中」是【按局】算的 ——
 *   一个号可以同时有多个进行中的局（测试数据里「测试01号」有 5 个），
 *   所以「按人」的数和「按局」的数天然对不上。
 *
 * 【现在统一按【局】算】
 *   已打卡 = 进行中的局里，今天有打卡记录的那些
 *   没打卡 = 进行中的局里，今天没有打卡记录的那些
 *   —— 两个数加起来【恒等于】进行中的局数，一分不差。
 *
 * 【为什么按局是对的】
 *   打卡记录是【每个局每天一条】（checkin 表按 flag_id + day_index 唯一），
 *   所以「这个局今天打没打卡」才是有业务意义的问题。
 *   同一个人给 A 局打了卡，不代表 B 局今天也打了。
 *
 * 【为什么原来「已打卡」会偏大】
 *   原来那条 SQL 是「今天提交过打卡记录的人」，
 *   不管他打的是哪个局 —— 哪怕他打的是一个已经结束的老局，
 *   也会被算成今天已打卡。改成按局之后就没这个问题了。
 *
 * @param {string} uidSql  用户筛选 SQL 片段（内含 IN (...)）
 * @param {Array}  uidP    对应参数
 * @returns {Promise<{checked:number, notChecked:number, shouldCheck:number}>}
 */
async function todayCheckinStats(uidSql, uidP) {
  /* ---- ① 进行中的局（按局算，这是分母）---- */
  const runningRows = await db.query(
    `SELECT f.id, f.user_id, f.period_days, f.start_date
       FROM flag f
      WHERE f.user_id IN (${uidSql})
        AND f.status = 'running'`,
    uidP
  );

  /* ---- ② 这些局里，今天哪些已经有打卡记录 ----
   * ⚠️【关键：怎么才算「打了卡」】
   *   checkin 表里的行不一定是用户真的打了卡 ——
   *   建局时会【预生成第 1 天那条记录】，后面几天也会【懒生成】
   *   （见 src/services/flagService.js 的 ensureCheckin）。
   *   这些占位行的特征是：
   *     · status = 'pending'
   *     · photo_url = ''     ← 关键：没上传照片
   *     · weight = 起始体重（没改过）
   *   用户真的提交了打卡，submitCheckin 会写上 photo_url、
   *   并把 status 推进到 'ok' / 'rejected'。
   *
   *   所以判断「今天打了卡」的正确口径是【有照片】：
   *     photo_url <> ''  —— 这才是用户真的提交了打卡。
   *
   * ⚠️【为什么不能只看 status='ok'】
   *   'rejected' 的行也是真提交了打卡（只是被 AI/人工驳回），
   *   从「今天打没打卡」的角度它算打了 ——
   *   用户看到的是「已打卡，待审 / 已打卡（被驳回）」，不是「没打卡」。
   *
   * ⚠️【为什么不能只看 status <> 'pending'】
   *   断卡判定会把过期的 pending 行改成 'rejected'（见 syncLifecycles），
   *   那行并没有照片 —— 它是「这天没打卡」，不是「打了卡被驳回」。
   *   所以【必须看 photo_url】。
   */
  const flagIds = (runningRows || []).map(function (f) { return f.id; });
  const checkedFlags = new Set();
  if (flagIds.length) {
    const ph = flagIds.map(function () { return '?'; }).join(',');
    const ckRows = await db.query(
      `SELECT DISTINCT c.flag_id
         FROM checkin c
        WHERE c.flag_id IN (${ph})
          AND c.check_date = CURDATE()
          AND c.photo_url <> ''`,
      flagIds
    );
    (ckRows || []).forEach(function (r) { checkedFlags.add(r.flag_id); });
  }

  let checked = 0;
  (runningRows || []).forEach(function (f) {
    if (checkedFlags.has(f.id)) checked++;
  });

  return {
    checked: checked,
    notChecked: (runningRows || []).length - checked,
    /* 「该打卡」= 进行中的局数 —— 已打卡 + 没打卡 恒等于它 */
    shouldCheck: (runningRows || []).length,
  };
}

/**
 * 失败原因分类
 * ---------------------------------------------------------------------------
 * 【为什么不能只分三类】
 *   原来只统计「断卡 / 异议 / 作弊」，
 *   但 flag.result 这一列实际能写的值远不止这三个 ——
 *   结算时 outcome.reason 会是 'break' / 'cheat' / 'no_data' / 'not_reached'
 *   （见 src/domain/rules.js 的 judgeOutcome）。
 *   只统计三类的话，「未达到目标体重」「缺少最终体重数据」这些失败
 *   全部落进「其它」，用户看不出到底为什么失败。
 *
 * 【现在分类的口径】
 *   断卡（break）        断卡次数超上限 / 打卡天数不足
 *   作弊（cheat）        见证席判作弊成立
 *   异议判定失败          这个局有【成立的异议】（objection.status='upheld'）
 *                        —— 优先于其它分类（用户主动提的，最该先看）
 *   未达标（not_reached） 打卡都打完了，但最终体重没到目标
 *   缺数据（no_data）    打卡天数够了，但拿不到最终体重数据
 *                        （比如最后一天没打卡、读不出体重）
 *
 * 【优先级（一个局只归一类）】
 *   异议 > 作弊 > 断卡 > 未达标 > 缺数据 > 其它
 *   —— 异议是用户主动提的，最该先看；
 *      作弊是见证席明确判的，比「客观没做到」更严重；
 *      断卡是「没按时打卡」，比「打卡了但没达标」更基础。
 *
 * 【为什么异议要优先于 result】
 *   异议成立后如果局被判负，result 存的可能是 'break' 或 'not_reached'，
 *   光看 result 分不出「是断卡导致的失败」还是「是异议导致的失败」。
 *
 * @param {string} uidSql
 * @param {Array}  uidP
 */
async function failureReasonStats(uidSql, uidP) {
  /* ---- ① 按 result 直接分的 ---- */
  const resultRows = await db.query(
    `SELECT f.result, COUNT(*) AS n
       FROM flag f
      WHERE f.user_id IN (${uidSql})
        AND f.status = 'failed'
      GROUP BY f.result`,
    uidP
  );
  const byResult = {};
  (resultRows || []).forEach(function (r) {
    byResult[r.result || ''] = Number(r.n) || 0;
  });

  /* ---- ② 有「异议成立」的局 ---- */
  const objRow = await db.queryOne(
    `SELECT COUNT(DISTINCT f.id) AS n
       FROM flag f
      WHERE f.user_id IN (${uidSql})
        AND f.status = 'failed'
        AND EXISTS (
          SELECT 1 FROM objection o
           WHERE o.flag_id = f.id
             AND o.status = 'upheld'
        )`,
    uidP
  );
  const objection = Number(objRow ? objRow.n : 0) || 0;

  /* 交集：既是 break 又有异议成立 —— 优先算「异议判定失败」 */
  const bothRow = await db.queryOne(
    `SELECT COUNT(*) AS n
       FROM flag f
      WHERE f.user_id IN (${uidSql})
        AND f.status = 'failed'
        AND f.result = 'break'
        AND EXISTS (
          SELECT 1 FROM objection o
           WHERE o.flag_id = f.id
             AND o.status = 'upheld'
        )`,
    uidP
  );
  const both = Number(bothRow ? bothRow.n : 0) || 0;

  const totalFailed = (resultRows || []).reduce(function (s, r) {
    return s + (Number(r.n) || 0);
  }, 0);

  /* 断卡 = result='break' 的，减去其中同时有异议成立的（那归到异议名下）*/
  const breakCount = Math.max(0, (byResult.break || 0) - both);
  /* 作弊 —— 只有 result='cheat' 的才算 */
  const cheat = byResult.cheat || 0;
  /* 未达标 —— result='not_reached' */
  const notReached = byResult.not_reached || 0;
  /* 缺数据 —— result='no_data' */
  const noData = byResult.no_data || 0;

  /* 「其它」= 失败总数里上面几类都没盖住的
   *   —— 比如 result 是空串、或者将来加了新的 reason 值。
   *   宁可放进「其它」，也不要让分类加起来跟失败总数对不上。 */
  const classified = objection + breakCount + cheat + notReached + noData;
  const other = Math.max(0, totalFailed - classified);

  return {
    break: breakCount,
    objection: objection,
    cheat: cheat,
    notReached: notReached,
    noData: noData,
    other: other,
    total: totalFailed,
  };
}

/**
 * 面板总览统计
 *
 * ⚠️ 2026-12-06 大幅扩展：
 *   原来只有几个 COUNT —— 看不到「失败多少」「押金多少」「打了多少天」「信用分多少」。
 *   现在补齐了管理 50 个账号真正需要的那些指标。
 *
 * ⚠️ 2026-12-06 再次扩展：
 *   这个后台正式上线后也要用，那时要看的是【正式用户】的数据。
 *   所以返回两个口径：real（正式用户）+ test（内测账号）。
 *   前端总览页分两块展示。
 *
 * 【为什么放在 devtool 而不是 webadmin】
 *   devtool 的 stats() 是底层实现，webadmin 的 stats() 在它基础上再叠加 audit 统计。
 *   两个后台共用同一份实现 —— 避免两套统计逻辑越改越不一样。
 */
async function stats() {
  const real = await statsByType('real');
  const test = await statsByType('test');

  /* ⚠️ 旧字段保留 —— devtool 自己的面板还在用它们
   *   （accounts / testUsers / realUsers / assets 等）。
   *   两边各自的老页面不会因为这次重构而崩。 */
  const q = async function (sql, params) {
    const row = await db.queryOne(sql, params);
    return row ? Number(Object.values(row)[0]) || 0 : 0;
  };
  const accounts = await q('SELECT COUNT(*) AS c FROM test_account');
  const assets = await q('SELECT COUNT(*) AS c FROM test_asset');

  return {
    /* ---- 新：分口径 ---- */
    real: real,
    test: test,

    /* ---- 旧：保留兼容 ---- */
    accounts: accounts,
    assets: assets,
    testUsers: test.users,
    realUsers: real.users,
    flags: test.flags,
    checkins: test.checkins,
    witnesses: test.witnesses,
    verdicts: test.verdicts,
    poolMembers: test.poolMembers,
    flagByStatus: test.flagByStatus,
    flagPrep: test.flagPrep,
    flagRunning: test.flagRunning,
    flagSettling: test.flagSettling,
    flagSuccess: test.flagSuccess,
    flagFailed: test.flagFailed,
    flagCancelled: test.flagCancelled,
    totalCheckedDays: test.totalCheckedDays,
    totalBreaks: test.totalBreaks,
    depositAmount: test.depositAmount,
    depositPaid: test.depositPaid,
    avgPeriodDays: test.avgPeriodDays,
    creditAvg: test.creditAvg,
    creditMin: test.creditMin,
    creditMax: test.creditMax,
    creditRisky: test.creditRisky,
    checkinByStatus: test.checkinByStatus,
    checkinOk: test.checkinOk,
    checkinPending: test.checkinPending,
    checkinRejected: test.checkinRejected,
    failBreak: test.failBreak,
    failObjection: test.failObjection,
    failCheat: test.failCheat,
    failNotReached: test.failNotReached,
    failNoData: test.failNoData,
    failOther: test.failOther,
    todayChecked: test.todayChecked,
    todayNotChecked: test.todayNotChecked,
    todayShouldCheck: test.todayShouldCheck,
  };
}

/* ---------------------------------------------------------------------------
 * 八之二、时间轴（账号 × 天）
 * ---------------------------------------------------------------------------
 * 【解决什么问题】
 *   管 50 个号时，最难一眼看出的是【谁掉队了】和【哪天集体出问题】。
 *   「按账号列表」看到的是一堆数字，得自己在脑子里拼时间线；
 *   「按时间轴」看到的是一张网格图 —— 掉队的行一眼就红了一片。
 *
 * 【返回结构】
 *   {
 *     days: ['2026-12-07', '2026-12-08', ...],   ← 所有局涉及的总天数
 *     rows: [
 *       {
 *         accountNo: '01',
 *         nickname: '测试1号',
 *         flagId: 'flg_xxx',
 *         flagTitle: '测试减肥目标 01',
 *         cells: [
 *           { date: '2026-12-07', dayIndex: 1, state: 'ok' },
 *           { date: '2026-12-08', dayIndex: 2, state: 'break' },
 *           { date: '2026-12-09', dayIndex: 3, state: 'pending' },
 *           { date: '2026-12-10', dayIndex: 4, state: 'none' },   ← 没打卡
 *           { date: '2026-12-11', dayIndex: 5, state: 'future' }, ← 还没到
 *         ]
 *       }
 *     ]
 *   }
 *
 * 【state 的含义】
 *   ok      已打卡通过
 *   pending 打卡了但还在等人工审核
 *   rejected 打卡被驳回
 *   break   断卡（这天该打没打）
 *   none    还没打，但已经过了这天（= 本质上的断卡）
 *   future  还没到这天
 * ------------------------------------------------------------------------- */
async function timeline(p) {
  const opt = p || {};
  const limit = Math.max(1, Math.min(200, Number(opt.limit) || 60));

  /* ---- ① 取所有还在跑的局（一个号一行，取最近创建的）---- */
  const flagRows = await db.query(
    `SELECT f.id, f.user_id, f.title, f.period_days, f.checked_days,
            f.start_date, f.end_date, f.status, ta.account_no, u.nickname
       FROM flag f
       JOIN user u ON u.id = f.user_id
       LEFT JOIN test_account ta ON ta.user_id = f.user_id
      WHERE f.status = 'running'
      ORDER BY f.created_at DESC
      LIMIT ${limit}`
  );

  const byUser = {};
  (flagRows || []).forEach(function (f) {
    if (!byUser[f.user_id]) byUser[f.user_id] = f;
  });

  const userIds = Object.keys(byUser);
  if (!userIds.length) return { days: [], rows: [] };

  /* ---- ② 取这些局的打卡记录 ----
   * ⚠️ 2026-12-07：只取【真的提交了打卡】的行
   *   checkin 表里的占位行（建局预生成 / 懒生成）photo_url 是空的，
   *   它们不是用户打的卡 —— 不能算进「pending」（那会显示成"已打卡待审"）。 */
  const placeholders = userIds.map(function () { return '?'; }).join(',');
  const ckRows = await db.query(
    `SELECT c.flag_id, c.user_id, c.day_index, c.check_date, c.status
       FROM checkin c
      WHERE c.user_id IN (${placeholders})
        AND c.photo_url <> ''`,
    userIds
  );

  /* 打卡记录索引：flagId → { dayIndex → {status, date} } */
  const ckIndex = {};
  (ckRows || []).forEach(function (c) {
    if (!ckIndex[c.flag_id]) ckIndex[c.flag_id] = {};
    ckIndex[c.flag_id][Number(c.day_index)] = {
      status: c.status,
      date: c.check_date,
    };
  });

  /* ---- ③ 生成时间轴 ---- */
  const daySet = {};
  const rows = [];

  Object.keys(byUser).forEach(function (uid) {
    const f = byUser[uid];
    const days = Number(f.period_days) || 0;
    const start = new Date(String(f.start_date) + 'T00:00:00Z');
    const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
    const cks = ckIndex[f.id] || {};

    const cells = [];
    for (let d = 1; d <= days; d++) {
      const dt = new Date(start.getTime() + (d - 1) * 86400000);
      const dateStr = dt.toISOString().slice(0, 10);
      daySet[dateStr] = true;

      const ck = cks[d];
      let state;
      if (ck) {
        if (ck.status === 'ok') state = 'ok';
        else if (ck.status === 'pending') state = 'pending';
        else if (ck.status === 'rejected') state = 'rejected';
        else state = 'pending';
      } else if (dt.getTime() < today.getTime()) {
        /* 已经过去的日子却没打卡 —— 断卡 */
        state = 'break';
      } else if (dt.getTime() === today.getTime()) {
        /* 今天还没打 —— 单独一个状态，提醒「今天该打了」 */
        state = 'today';
      } else {
        state = 'future';
      }
      cells.push({ date: dateStr, dayIndex: d, state: state });
    }

    rows.push({
      accountNo: f.account_no || '',
      nickname: f.nickname || '',
      userId: uid,
      flagId: f.id,
      flagTitle: f.title,
      periodDays: days,
      startDate: f.start_date,
      endDate: f.end_date,
      checkedDays: Number(f.checked_days) || 0,
      cells: cells,
    });
  });

  const days = Object.keys(daySet).sort();

  /* ⚠️ 所有行的 cells 必须一样长（按同一组日期对齐）——
     不同局的开始日可能不一样，长度不齐表格会错位。
     这里统一按「所有出现过的日期」重排。 */
  const rowsAligned = rows.map(function (r) {
    const map = {};
    r.cells.forEach(function (c) { map[c.date] = c; });
    r.cells = days.map(function (dt) {
      return map[dt] || { date: dt, dayIndex: 0, state: 'none' };
    });
    return r;
  });

  return { days: days, rows: rowsAligned };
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
  jumpToLastDay,
  forceSettle,
  jumpLastAndSettle,
  /* 打卡 */
  doCheckin,
  doCheckinByUrl,
  batchCheckin,
  forcePass,
  getTodayCheckin,
  /* 批量建局 */
  batchCreateFlags,
  /* 时间轴 */
  timeline,
  /* 见证席 */
  witnessInvite,
  witnessRespond,
  witnessSetup,
  witnessVerdict,
  listWitnesses,
  /* 其他 */
  stats,
  statsByType,
  purgePreview,
  purge,
  callApi,
  /* 常量 */
  TEST_ID_PREFIX,
  TEST_OPENID_PREFIX,
  POOL_MIN_INTERACTIONS,
  COS_PREFIX,
};
