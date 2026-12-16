/**
 * 亏了 · 正式上线版 · 通知服务（Phase 2）
 * ===========================================================================
 * 【这个文件解决什么】
 *   demo 的通知页有【两栏】（2026-12-08 改成互斥）：
 *     · 全部      —— 只放普通进展（筹备结束、取消、结算、已判定灰态等）
 *     · 判定·邀请 —— 只放要我动手的（待判定 / 邀请 / 异议进展）
 *
 *   「判定·邀请」【不是从 notification 表里筛出来的】，主要靠现算：
 *     ① 待我判定的见证席节点  → flag_witness + verdict 里我没投的那一步
 *     ② 邀请我当见证席        → flag_witness 里 status = 'invited' 且没过期
 *     ③ 我提的异议的进展      → objection 里 status 还是 pending
 *     ④ 库里存的、标了 cat='action' 的静态通知
 *
 *   —— 这四条来源统一在【本文件】里算，路由只负责组装返回值。
 *   ⚠️「已判定」灰态（verdict_done / done=true）留在「全部」，不占判定·邀请。
 *
 * 【与 demo 的三个口径差异（都是 demo 的浏览器限制，小程序不需要）】
 *   ① demo 的「已读」记在 STATE.notifReadKeys（本地），
 *      小程序用数据库的 is_read 字段 —— 换设备也能保持已读。
 *   ② demo 的「左滑删除」记在 STATE.notifDismissed（本地），
 *      小程序用 notification.dismissed 字段（不物理删，留痕）。
 *   ③ demo 的「已判定」通知是从 verdictTasks 现算的，
 *      小程序这边：已判定的那条保留在库里、显示为灰态（done = true）。
 * ===========================================================================
 */
const db = require('../db');
const R = require('../domain/rules');
const { addDays, newId } = require('../utils');

/* ---------------------------------------------------------------------------
 * 一、图标映射
 * ---------------------------------------------------------------------------
 * 通知类型 → 小程序 utils/icons.js 里的图标名
 * ⚠️ 小程序的 k-icon 只能画「图标库里有的」，
 *    写一个不存在的名字会渲染成空白 —— 所以这里要严格对齐图标库。
 */
const TYPE_ICON = {
  witness_invite: 'clipboard',
  verdict_todo: 'gavel',
  verdict_done: 'checkCircle',
  flag_running: 'flag',
  flag_success: 'trophy',
  flag_failed: 'archive',
  flag_broken: 'alert',
  objection: 'alert',
  /* 2026-12-07：人工审核（事件）出结果后的通知 */
  objection_result: 'gavel',
  checkin_review: 'gavel',
  message_reply: 'message',
  default: 'bell',
};

/** 判定结果 → 一句话说明（demo: VERDICT_RESULT_TEXT） */
const VERDICT_RESULT_TEXT = {
  pass: '判定通过 · 分值待结算',
  /* 2026-12-07：判作弊 / 存疑不再「直接成立」，而是转人工审核，结果出来才算分 */
  doubt: '判定存疑 · 已转人工审核',
  cheat: '已转人工审核',
};

const VERDICT_LABEL = { pass: '判定通过', doubt: '判定存疑', cheat: '判定作弊' };
/** 见证席判定相关的信用分事件（credit_log.event）*/
const WITNESS_CREDIT_EVENTS = ['witness_pass', 'witness_cheat', 'witness_false', 'witness_missed'];
/** +2 / -8 */
function signed(n) {
  return (n > 0 ? '+' : '') + n;
}

/* ---------------------------------------------------------------------------
 * 二、通知类型 → 分类 / 动作
 * ---------------------------------------------------------------------------
 * cat = 'action' 的类型会出现在「判定·邀请」栏里。
 */
const ACTION_TYPES = ['witness_invite', 'verdict_todo', 'objection'];

/* ---------------------------------------------------------------------------
 * 二·再补、需要「语义去重」的通知类型
 * ---------------------------------------------------------------------------
 *   这些类型【既可能写在库里、也能现算出来】，
 *   但两边的 key 不一样（库里是 'n:<id>'，现算是 'task:...' / 'invite:...'），
 *   所以按 key 去重【去不掉】—— 同一条通知会在列表里出现两次，
 *   未读数还会被重复计一次。
 *
 *   口径：同一个局里的同一个类型 = 同一件事。
 *   ⚠️ 普通的进展通知（flag_running / flag_success 等）不在这个列表里 ——
 *     同一个局里可以有多条进展通知，那是【不同的事】，不能合并。
 * ------------------------------------------------------------------------- */
const SEMANTIC_DEDUP_TYPES = [
  'verdict_todo',
  'verdict_done',
  'witness_invite',
  'objection',
];

/* ---------------------------------------------------------------------------
 * 二·补、现算通知的「已读状态」
 * ---------------------------------------------------------------------------
 * 【为什么需要这一段】
 *   通知分两类：
 *     ① 库里存的（有 id，比如 'ntf_xxx'）—— 已读状态在 notification.is_read
 *     ② 现算的（没有库里的行，id 是拼出来的）
 *        · 待我判定   id = 'vt_<flagId>_<节点号>'
 *        · 见证邀请   id = 'iv_<flagWitnessId>'
 *        · 异议待投票 id = 'ob_<objectionId>'
 *       这些通知每次都是现算出来的，库里【没有对应的行】。
 *
 * 【原来的 bug（用户报的现象：角标永远是 2）】
 *   ① 标记已读的接口只 UPDATE notification 表 —— 现算通知不在表里，
 *      所以【怎么点都标不了已读】；
 *   ② 现算通知的 unread 又是【写死的 true】。
 *   两个叠加 → 只要用户还有一条待判定或没回应的邀请，
 *              未读数就永远减不下去。
 *
 * 【怎么修】
 *   用 notification.read_key 这一列记「哪些【业务键】被标成已读了」。
 *   业务键就是下面各处的 key：
 *     · 'task:<flagId>:<节点号>'
 *     · 'invite:<flagId>'
 *     · 'ob:<objectionId>'
 *   标已读时把 key 写进表里（复用 notification 表，不另建表）。
 * ------------------------------------------------------------------------- */

/**
 * 读出「我已标记过已读的业务键」集合
 * @param {string} userId
 * @returns {Promise<Set<string>>}
 */
async function readKeysOf(userId) {
  const rows = await db.query(
    `SELECT read_key FROM notification
      WHERE user_id = ? AND read_key <> '' AND dismissed = 0`,
    [userId]
  );
  return new Set(rows.map(r => r.read_key));
}

/**
 * 现算通知被左滑删除后的业务键集合
 * （库里存的通知直接 UPDATE dismissed=1，现算的用 read_key + dismissed=1 留痕）
 */
async function dismissKeysOf(userId) {
  const rows = await db.query(
    `SELECT read_key FROM notification
      WHERE user_id = ? AND dismissed = 1 AND read_key <> ''`,
    [userId]
  );
  return new Set(rows.map(r => r.read_key));
}

/**
 * 左滑删除一条通知
 * ---------------------------------------------------------------------------
 *   · 库里存的（id 如 ntf_xxx）→ UPDATE dismissed = 1
 *   · 现算的（vd_/vt_/iv_/ob_…）→ 插入 dismiss 标记行（read_key=业务键）
 */
async function dismissNotif(userId, id) {
  if (!id) return false;

  /* 库内通知：直接逻辑删除 */
  if (String(id).indexOf('ntf_') === 0) {
    await db.execute(
      'UPDATE notification SET dismissed = 1 WHERE user_id = ? AND id = ?',
      [userId, id]
    );
    return true;
  }

  /* 现算：找当前可见通知的 key，写 dismiss 标记 */
  const cur = await buildNotifs(userId);
  const visible = (cur.action || []).concat(cur.all || []);
  let key = '';
  for (let i = 0; i < visible.length; i++) {
    if (visible[i].id === id) {
      key = visible[i].key || '';
      break;
    }
  }
  if (!key) return false;

  /* 已删过就幂等成功 */
  const exist = await db.queryOne(
    `SELECT id FROM notification
      WHERE user_id = ? AND dismissed = 1 AND read_key = ? LIMIT 1`,
    [userId, key]
  );
  if (exist) return true;

  await db.execute(
    `INSERT INTO notification (id, user_id, type, title, content, read_key, dismissed)
     VALUES (?, ?, 'dismiss_mark', '已删除标记', '', ?, 1)`,
    [newId('ds'), userId, key]
  );
  return true;
}

/**
 * 标记已读
 * ---------------------------------------------------------------------------
 *   两种通知分别处理：
 *     · 库里存的   → UPDATE is_read = 1（老逻辑）
 *     · 现算的     → 把业务键记进 read_key
 *
 * @param {string} userId
 * @param {string[]} ids 通知 id 数组；不传 / 空数组 = 全部标记已读
 * @returns {Promise<number>} 实际标记了几条
 */
async function markRead(userId, ids) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];

  /* 两栏互斥后，现算待办在 action 里；查已读键要两栏一起看 */
  function allVisible(cur) {
    return (cur.action || []).concat(cur.all || []);
  }

  /* ---- 全部已读 ---- */
  if (!list.length) {
    /* ① 库里存的 */
    await db.execute(
      'UPDATE notification SET is_read = 1 WHERE user_id = ?',
      [userId]
    );
    /* ② 现算的 —— 把当前所有现算通知的 key 都记成已读 */
    const cur = await buildNotifs(userId);
    const keys = allVisible(cur)
      .filter(n => n.derived && !n.done)
      .map(n => n.key);
    if (keys.length) {
      await db.execute(
        `INSERT INTO notification (id, user_id, type, title, content, read_key)
         VALUES ${keys.map(() => '(?, ?, ?, ?, ?, ?)').join(',')}`,
        keys.reduce(function (acc, k) {
          acc.push(newId('rd'), userId, 'read_mark', '已读标记', '', k);
          return acc;
        }, [])
      );
    }
    return keys.length;
  }

  /* ---- 标记指定的几条 ---- */
  /* 库里存的：id 是真实 id */
  const storedIds = list.filter(id => id.indexOf('ntf_') === 0 || id.indexOf('rd_') !== 0);
  if (storedIds.length) {
    await db.execute(
      `UPDATE notification SET is_read = 1 WHERE user_id = ? AND id IN (${storedIds.map(() => '?').join(',')})`,
      [userId].concat(storedIds)
    );
  }

  /* 现算的：id 是拼出来的，要反查它的 key（在 action / all 两栏找） */
  const cur = await buildNotifs(userId);
  const keys = allVisible(cur)
    .filter(n => n.derived && list.indexOf(n.id) >= 0)
    .map(n => n.key);
  if (keys.length) {
    await db.execute(
      `INSERT INTO notification (id, user_id, type, title, content, read_key)
       VALUES ${keys.map(() => '(?, ?, ?, ?, ?, ?)').join(',')}`,
      keys.reduce(function (acc, k) {
        acc.push(newId('rd'), userId, 'read_mark', '已读标记', '', k);
        return acc;
      }, [])
    );
  }

  return keys.length + storedIds.length;
}

/* ---------------------------------------------------------------------------
 * 三、时间格式化
 * ---------------------------------------------------------------------------
 * demo 的通知时间是「刚刚 / 3 分钟前 / 昨天 14:20」这种。
 * 后端给毫秒时间戳，前端自己格式化 —— 但这里也备一个纯文本的
 * 「相对时间」，前端用不用都行。
 */
function relTime(ts) {
  if (!ts) return '';
  const t = new Date(ts).getTime();
  if (!Number.isFinite(t)) return '';
  const diff = Date.now() - t;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  if (diff < 86400000 * 2) return '昨天';
  /* ⚠️ 2026-12-16：服务器是 UTC，getHours() 会比北京时间早 8 小时 —— 平移后用 UTC 取值 */
  const d = new Date(t + 8 * 3600000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

/* ---------------------------------------------------------------------------
 * 四、库里存的普通通知
 * ------------------------------------------------------------------------- */

/**
 * 读库里存的普通通知（cat = 'plain'）
 * @param {string} userId
 * @param {boolean} onlyAction true = 只取 cat='action' 的
 */
async function storedNotifs(userId, onlyAction) {
  const rows = await db.query(
    `SELECT * FROM notification
      WHERE user_id = ? AND dismissed = 0
        AND read_key = ''
        ${onlyAction ? "AND cat = 'action'" : ''}
      ORDER BY created_at DESC LIMIT 100`,
    [userId]
  );
  return rows.map(n => ({
    id: n.id,
    key: 'n:' + n.id,
    type: n.type,
    icon: n.icon || TYPE_ICON[n.type] || TYPE_ICON.default,
    title: n.title,
    body: n.content || '',
    ts: n.created_at,
    tsText: relTime(n.created_at),
    unread: !n.is_read,
    /* 动作按钮 */
    act: n.act || '',
    actLabel: n.act_label || '',
    expired: !!n.expired,
    done: false,
    /* 跳转目标 */
    go: n.go_page || '',
    goId: n.go_id || '',
    flagId: n.flag_id || '',
    /* 分栏：action 的排在前面 */
    cat: n.cat || 'plain',
  }));
}

/* ---------------------------------------------------------------------------
 * 五、① 待我判定的节点
 * ------------------------------------------------------------------------- */

/**
 * 找出「轮到我判定」的节点
 * ---------------------------------------------------------------------------
 * 数据来源：flag_witness（我已接受邀约的局）+ verdict（我还没投的那一步）
 * 判定窗口是 48 小时（参数表 4.3），过了窗口就不再提示。
 */
async function pendingVerdictNotifs(userId) {
  const rows = await db.query(
    `SELECT fw.flag_id, f.title AS flag_title, f.user_id AS owner_id,
            f.start_date, f.period_days, u.nickname AS owner_name
       FROM flag_witness fw
       JOIN flag f ON f.id = fw.flag_id
       JOIN user u ON u.id = f.user_id
      WHERE fw.user_id = ? AND fw.status = 'accepted' AND f.status = 'running'
      ORDER BY f.end_date ASC`,
    [userId]
  );

  const out = [];
  for (const r of rows) {
    const period = R.PERIODS[r.period_days];
    if (!period) continue;
    const names = R.nodeNames(r.period_days);

    /* 我在这个局里已经投过的票 */
    const mine = await db.query(
      'SELECT node_index, decision, decided_at FROM verdict WHERE flag_id = ? AND witness_id = ?',
      [r.flag_id, userId]
    );
    const myMap = new Map(mine.map(v => [Number(v.node_index), v]));

    /* 打卡到哪天了 —— 只有【打卡通过】才需要判
     * ⚠️ 2026-12-03：口径收紧了
     *   原来只看「这天的 checkin 记录存不存在」（ckDays.has(day)）——
     *   但 checkin 是【懒生成】的：
     *     ① 还没打卡 → ensureCheckin 建了一条空记录（status='pending'）
     *     ② 打卡照被 AI 拒了 → status 保持 'pending'、photo_url 为空
     *   这两种情况都会让见证席收到「待你判定」通知，
     *   点进去却【没照片可判】。
     *
     *   现在只认 status='ok' —— 【打卡通过 = 照片一定已经在 COS 上了】
     *   （打卡流程是「先传照片 → AI 判定 → 通过」，照片是打卡成功的前提）。
     *   所以不需要单独判断照片存不存在。
     *
     *   status='rejected' = 断卡 → 发起人自己的失败，见证席不用管，不通知。 */
    const cks = await db.query(
      'SELECT id, day_index, status, passed_at FROM checkin WHERE flag_id = ?',
      [r.flag_id]
    );
    const ckByDay = new Map(cks.map(c => [Number(c.day_index), c]));

    /* 我在这个局里因为见证判定拿到 / 被扣的信用分（用来在「已判定」通知里告知结果）*/
    const myCredits = await db.query(
      'SELECT event, delta, note FROM credit_log WHERE user_id = ? AND flag_id = ?',
      [userId, r.flag_id]
    );

    for (let i = 0; i < period.nodeDays.length; i++) {
      const idx = i + 1;
      const day = period.nodeDays[i];
      const ck = ckByDay.get(day);
      /* ⚠️ 只有打卡通过才通知 —— 断卡 / 没打卡都不通知 */
      if (!ck || ck.status !== 'ok') continue;

      const myVerdict = myMap.get(idx);
      const nodeName = names[i] || '节点';

      /* ---- 已经判过了：保留成「已判定」的灰态通知 ----
       * demo 的口径：已判定的那条【不删掉】——
       * 它是「我做过的」的流水，直接消失会让人以为这条通知丢了。 */
      if (myVerdict && myVerdict.decision) {
        /* ⚠️ 2026-12-07 用户要求：作弊 / 异议相关的通知要告知结果（+分 / -分）
         *   · 平台审核后给了分 → 直接写「信用分 +2 / -8」
         *   · 平台审核过、但这一票没有计分（比如判的是「存疑」）→ 写「信用分无变化」
         *   · 还没审核 → 才写「分值待结算」 */
        let doneBody = VERDICT_RESULT_TEXT[myVerdict.decision] || '你的判定已提交 · 分值待结算';
        const tag = '[' + ck.id + '] ';
        const hit = (myCredits || []).filter(l =>
          WITNESS_CREDIT_EVENTS.indexOf(l.event) >= 0 && String(l.note || '').indexOf(tag) === 0
        )[0];
        const label = VERDICT_LABEL[myVerdict.decision] || '已判定';
        if (hit) {
          doneBody = `${label} · 经平台审核，信用分 ${signed(Number(hit.delta))}`;
        } else {
          const reviewed = await db.queryOne(
            `SELECT status FROM audit WHERE biz_type = 'checkin' AND biz_id = ? AND status <> 'pending' LIMIT 1`,
            [ck.id]
          );
          if (reviewed) doneBody = `${label} · 经平台审核，信用分无变化`;
        }
        out.push({
          id: 'vd_' + r.flag_id + '_' + idx,
          key: 'task:' + r.flag_id + ':' + idx,
          /* ⚠️ derived=true —— 标记「这条是现算出来的」
           *   buildNotifs 会用这个标记 + read_key 表来判断它是否已读。 */
          derived: true,
          type: 'verdict_done',
          icon: 'checkCircle',
          title: `${r.owner_name} 的${nodeName}已判定`,
          body: doneBody,
          ts: myVerdict.decided_at,
          tsText: relTime(myVerdict.decided_at),
          unread: false,
          act: '',
          actLabel: '',
          expired: false,
          done: true,
          /* 已判定的那条【不带跳转目标】—— 它是「回顾」，不是「入口」 */
          go: '',
          goId: '',
          flagId: r.flag_id,
          cat: 'action',
        });
        continue;
      }

      /* ---- 还没判：这是「要我行动」的 ---- */
      const nodeDate = addDays(r.start_date, day - 1);
      /* ⚠️ 2026-12-05：这里原来【自己算了一遍】48 小时
       *   （new Date(nodeDate + 'T00:00:00Z').getTime() + 48 * 3600000）——
       *   那是判定窗口规则的【第三份副本】。
       *   而起算点已经改成「打卡通过的那一刻」，
       *   所以这里必须改成调 rules.js 的统一函数，
       *   否则通知页显示的「还剩 X 小时」跟见证席面板对不上。
       *   （老数据 passed_at 是 NULL → 自动退回按节点日算，跟以前一样。）*/
      const deadlineAt = new Date(R.judgeDeadlineMsByCheckin(ck.passed_at, nodeDate));
      const expired = deadlineAt.getTime() <= Date.now();

      out.push({
        id: 'vt_' + r.flag_id + '_' + idx,
        key: 'task:' + r.flag_id + ':' + idx,
        /* ⚠️ derived=true —— 见上面 verdict_done 那条的说明 */
        derived: true,
        type: 'verdict_todo',
        icon: 'gavel',
        title: `${r.owner_name} 的${nodeName}待你判定`,
        body: '需要你点一下 · 这个节点要由见证席共同确认',
        ts: deadlineAt.getTime(),
        tsText: expired ? '窗口已关闭' : ('还剩 ' + remainText(deadlineAt.getTime())),
        unread: true,
        /* ⚠️ 2026-12-05 用户口径：
         *   「通知是提示有判定就行了，不需要在通知里给一个『去判定』的按钮，
         *     这个按钮应该放首页。」
         *
         *   所以 act 置空 —— 通知页不再出现那个按钮。
         *   但【整条通知还是可点的】（go 仍然是 witness），
         *   点通知本身照样能进到那一局的判定页 ——
         *   按钮只是「不再单独占一个视觉位」，不是把入口堵死。
         *
         *   为什么这样更好：
         *   · 首页那张「N 个判定等你点」卡才是【主入口】——
         *     它带倒计时、带全局的待办数量，一眼能看到「有几件事等我」
         *   · 通知里每条都挂一个按钮 → 一屏下来全是重复的「去判定」，
         *     反而把「有件事要做」这个信号稀释了
         *   · 而「去判定」按钮放在首页，是【一个入口管所有待办】，
         *     不需要每条通知都自己带一个
         *
         *   ⚠️ 顺带修掉一个老问题：
         *   原来 expired 的时候 act='' 但 actLabel='已过期'，
         *   而前端是 `wx:if="{{item.act}}"` 才渲染按钮、
         *   `wx:if="{{item.expired}}"` 单独渲染一个灰字 ——
         *   两套逻辑。现在 act 恒空，expired 那条灰字也没了，
         *   过期了就显示「窗口已关闭」，干干净净。 */
        act: '',
        actLabel: '',
        expired,
        done: false,
        go: expired ? '' : 'witness',
        goId: r.flag_id,
        flagId: r.flag_id,
        cat: 'action',
      });
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * 六、② 邀请我当见证席
 * ------------------------------------------------------------------------- */

/**
 * 找出「邀请我当见证席、还没回应」的记录
 * 有效期 12 小时（参数表 4.12）—— 过期了按钮变灰「已过期」。
 */
async function pendingInviteNotifs(userId) {
  const rows = await db.query(
    `SELECT fw.*, f.title AS flag_title, f.period_days, f.deposit_amount,
            u.nickname AS from_name, u.avatar_url AS from_avatar
       FROM flag_witness fw
       JOIN flag f ON f.id = fw.flag_id
       JOIN user u ON u.id = fw.invited_by
      WHERE fw.user_id = ? AND fw.status = 'invited'
      ORDER BY fw.invited_at DESC`,
    [userId]
  );

  return rows.map(r => {
    const expired = !!(r.expire_at && new Date(r.expire_at).getTime() <= Date.now());
    return {
      id: 'iv_' + r.id,
      key: 'invite:' + r.flag_id,
      /* ⚠️ derived=true —— 见上面 verdict_done 那条的说明 */
      derived: true,
      type: 'witness_invite',
      icon: 'clipboard',
      title: `${r.from_name || '有人'} 邀请你当见证席`,
      body: `${r.flag_title} · ${r.period_days} 天 · 押金 ¥${Number(r.deposit_amount) || 0}`,
      ts: r.invited_at,
      tsText: relTime(r.invited_at),
      unread: true,
      /* ⚠️ 2026-12-06 用户口径：
       *   「按钮出现『拒绝』、『接受/拒绝』。按钮重复了，
       *     只需要一个『拒绝』、一个『接受』就行。」
       * —— 原来 actLabel 写的是 '接受 / 拒绝'，
       *    而前端还额外渲染了一个写死的「拒绝」按钮，
       *    结果一行上出现「拒绝」+「接受 / 拒绝」两个东西。
       * —— 这里 actLabel 只给「接受」两个字，
       *    「拒绝」由前端那一支负责（成对出现，才好点）。
       *    详见 pages/notifs/index.wxml 的 notif-acts。 */
      act: expired ? '' : 'replyInvite',
      actLabel: expired ? '已过期' : '接受',
      expired,
      done: false,
      go: expired ? '' : 'flag',
      goId: r.flag_id,
      flagId: r.flag_id,
      cat: 'action',
    };
  });
}

/* ---------------------------------------------------------------------------
 * 七、③ 我提的异议
 * ------------------------------------------------------------------------- */

/**
 * 我提的异议里、还在等待中的
 * （已出结果的异议在「全部」栏的「我提的异议」区里单独展示，不走通知列表）
 */
async function pendingObjectionNotifs(userId) {
  const rows = await db.query(
    `SELECT o.*, f.title AS flag_title, u.nickname AS flag_user
       FROM objection o
       JOIN flag f ON f.id = o.flag_id
       JOIN user u ON u.id = f.user_id
      WHERE o.user_id = ? AND o.status = 'pending'
      ORDER BY o.created_at DESC`,
    [userId]
  );
  return rows.map(o => ({
    id: 'ob_' + o.id,
    key: 'obj:' + o.id,
    /* ⚠️ derived=true —— 见上面 verdict_done 那条的说明 */
    derived: true,
    type: 'objection',
    icon: 'alert',
    title: `你的异议 · ${o.flag_user} 的${o.flag_title}`,
    body: o.content || '已提交 · 结果出来会通知你',
    ts: o.created_at,
    tsText: relTime(o.created_at),
    unread: false,
    act: 'goObjection',
    actLabel: '查看',
    expired: false,
    done: false,
    go: 'flag',
    goId: o.flag_id,
    flagId: o.flag_id,
    cat: 'action',
  }));
}

/* ---------------------------------------------------------------------------
 * 八、倒计时文案
 * ------------------------------------------------------------------------- */

/**
 * 还剩多久（demo: remainText 同口径）
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-05：统一用【小时】，不用天】
 *   用户口径：「不要用天，用小时倒计时。」
 *   判定窗口最长 48 小时 —— 「还剩 2 天」会让人以为还有一整天，
 *   「还剩 47 小时」才让人立刻意识到紧迫。
 *
 *   ⚠️ 这里的口径必须跟 witness.js 的 judgeDeadlineText() 一致 ——
 *      否则通知页显示的「还剩 X 小时」跟见证席面板对不上。
 *      （两边现在都是「≥1 小时 → 小时，不足 1 小时 → 分钟」。）
 */
function remainText(endMs) {
  const diff = endMs - Date.now();
  if (diff <= 0) return '已结束';
  const h = Math.floor(diff / 3600000);
  if (h >= 1) return h + ' 小时';
  return Math.max(1, Math.floor(diff / 60000)) + ' 分钟';
}

/* ---------------------------------------------------------------------------
 * 九、汇总
 * ------------------------------------------------------------------------- */

/**
 * 拿到某个用户的全部通知（已按 demo 的口径合并、去重、排序）
 * @param {string} userId
 * @returns {Promise<{all:Array, action:Array, unreadAll:number, unreadAction:number}>}
 */
async function buildNotifs(userId) {
  /* 库里存的普通通知 */
  const stored = await storedNotifs(userId, false);

  /* 现算的三类「要我行动」 */
  const verdicts = await pendingVerdictNotifs(userId);
  const invites = await pendingInviteNotifs(userId);
  const objections = await pendingObjectionNotifs(userId);
  const derived = verdicts.concat(invites, objections);

  /* ⚠️【现算通知的未读状态】
   *   现算通知没有库里的行，unread 之前是【写死的 true】——
   *   也就是说【永远标不了已读】，未读数只增不减。
   *   现在读出「已标记过已读的业务键」，用它来判断。 */
  const readKeys = await readKeysOf(userId);
  const dismissKeys = await dismissKeysOf(userId);

  /* 去重：同一个 key 只留一条
   * ⚠️ 为什么要去重：库里存的 cat='action' 通知，
   *    可能和现算出来的第 ①②③ 条是同一件事
   *    （比如「见证席邀请」既写了库、又能从 flag_witness 算出来）。
   *    不去重的话，「全部」栏里同一条会出现两次。
   *
   * ⚠️ 2026-12-04：现算的排在【前面】——
   *   原来用 stored.concat(derived)，
   *   库里存的那条（key = 'n:<id>'）会【先】占位，
   *   现算那条（key = 'task:...'）就被丢掉了 ——
   *   而库里那条没有「去判定」按钮、没有跳转目标，
   *   它的 is_read 状态还跟现算的完全对不上。
   *   改成 derived.concat(stored)：现算优先，库里的作为兜底。 */
  const seen = new Set();
  const merged = [];
  derived.concat(stored).forEach(n => {
    if (seen.has(n.key)) return;
    /* 左滑删除过的现算通知不再出现 */
    if (n.derived && dismissKeys.has(n.key)) return;
    seen.add(n.key);
    /* 现算的：标记 derived=true，并按已读 key 集合决定 unread */
    if (n.derived) {
      n.unread = !readKeys.has(n.key);
    }
    merged.push(n);
  });

  /* ⚠️【语义去重】—— 同一件事不能出现两次
   *   上面按 key 去重只解决了「key 相同」的情况，
   *   但有一类情况 key 【本来就不同】，却是同一件事：
   *
   *     库里存的那条： key = 'n:ntf_xxx'      type = 'verdict_todo'
   *     现算出来那条： key = 'task:flg_1:1'   type = 'verdict_todo'
   *
   *   flagService.notifyWitnessesToJudge 会在打卡通过时往库里插一条
   *   verdict_todo，而 pendingVerdictNotifs 又会根据 flag_witness + checkin
   *   【现算】出同一条 —— 于是「全部」栏里同一条通知出现两次，
   *   未读数也被【重复计一次】。
   *
   *   【口径】同一件事 = 同一个 type + 同一个 flagId + 同一个业务身份：
   *     · verdict_todo / verdict_done → type + flagId + 节点号
   *     · witness_invite              → type + flagId
   *     · objection                   → type + flagId
   *   这里按「type + flagId」判重 ——
   *   同一个局里的同一个类型的通知，对用户来说就是同一件事。
   */
  const semanticSeen = new Set();
  const deduped = [];
  merged.forEach(n => {
    /* 只有「我要行动的」这几种需要语义去重 ——
     *   普通的进展通知（flag_running / flag_success 等）同类型不同局，
     *   是【不同的事】，不能合并。 */
    const needSemantic = SEMANTIC_DEDUP_TYPES.indexOf(n.type) >= 0;
    if (needSemantic) {
      const sk = n.type + '|' + (n.flagId || '');
      if (semanticSeen.has(sk)) return;
      semanticSeen.add(sk);
    }
    deduped.push(n);
  });

  /* 「判定·邀请」= 要我行动的（已判定 done=true 不算，放「全部」）
   * 「全部」= 其余普通消息 —— 两栏互斥，邀请/待判定不再出现在全部里。 */
  const action = deduped.filter(n => n.cat === 'action' && !n.done);
  const actionKeys = new Set(action.map(n => n.key));
  const all = deduped.filter(n => !actionKeys.has(n.key));

  const byTimeDesc = (a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime();
  action.sort(byTimeDesc);
  all.sort(byTimeDesc);

  /* 未读数与各栏列表同口径；total 给 tabBar 角标用 */
  const unreadAll = all.filter(n => n.unread).length;
  const unreadAction = action.filter(n => n.unread).length;

  return {
    all,
    action,
    unreadAll,
    unreadAction,
    unreadTotal: unreadAll + unreadAction,
  };
}

/**
 * 我提的异议列表（demo: 「我提的异议」区块，只在「全部」栏展示）
 */
async function myObjections(userId) {
  const rows = await db.query(
    `SELECT o.*, f.title AS flag_title, u.nickname AS flag_user
       FROM objection o
       JOIN flag f ON f.id = o.flag_id
       JOIN user u ON u.id = f.user_id
      WHERE o.user_id = ?
      ORDER BY o.created_at DESC LIMIT 50`,
    [userId]
  );
  const st = {
    pending: '等待投票',
    upheld: '异议成立',
    rejected: '异议不成立',
    withdrawn: '已撤回',
  };

  /* ⚠️ 2026-12-07：异议出结果后，把「信用分 +X / -X」一起告诉用户
   *   （计分在平台审核时入账，credit_log.note 以 '[打卡id] ' 开头）*/
  const OBJ_EVENTS = ['supervisor_upheld', 'supervisor_reject', 'witness_cheat', 'witness_false'];
  const creditLogs = await db.query(
    'SELECT flag_id, event, delta, note FROM credit_log WHERE user_id = ?',
    [userId]
  );
  function scoreOf(o) {
    if (!o.checkin_id || o.status === 'pending' || o.status === 'withdrawn') return '';
    const tag = '[' + o.checkin_id + '] ';
    const hit = (creditLogs || []).filter(l =>
      l.flag_id === o.flag_id && OBJ_EVENTS.indexOf(l.event) >= 0 && String(l.note || '').indexOf(tag) === 0
    )[0];
    return hit ? '信用分 ' + signed(Number(hit.delta)) : '信用分无变化';
  }

  return rows.map(o => ({
    id: o.id,
    flagId: o.flag_id,
    flagUser: o.flag_user,
    flagTitle: o.flag_title,
    reason: o.content || o.reason_code,
    status: o.status,
    statusText: st[o.status] || o.status,
    scoreText: scoreOf(o),
    ts: relTime(o.created_at),
    createdAt: o.created_at,
  }));
}

module.exports = {
  buildNotifs,
  myObjections,
  markRead,
  dismissNotif,
  readKeysOf,
  dismissKeysOf,
  relTime,
  remainText,
  TYPE_ICON,
  ACTION_TYPES,
};
