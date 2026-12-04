/**
 * 亏了 · 正式上线版 · 通知服务（Phase 2）
 * ===========================================================================
 * 【这个文件解决什么】
 *   demo 的通知页有【两栏】：
 *     · 全部      —— 所有通知
 *     · 判定·邀请 —— 「需要我现在动手」的那部分
 *
 *   而且「判定·邀请」这一栏【不是从 notification 表里筛出来的】，
 *   它是【现算】出来的：
 *     ① 待我判定的见证席节点  → flag_witness + verdict 里我没投的那一步
 *     ② 邀请我当见证席        → flag_witness 里 status = 'invited' 且没过期
 *     ③ 我提的异议的进展      → objection 里 status 还是 pending
 *     ④ 库里存的、标了 cat='action' 的静态通知
 *
 *   —— 这四条来源统一在【本文件】里算，路由只负责组装返回值。
 *      为什么不放路由里？因为「全部」栏也要包含这四条来源里的第 ①②③ 条
 *      （demo 的 allNotifs() = plain.concat(action)）——
 *      写在路由里就会出现两处逻辑、迟早对不上。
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
const { addDays } = require('../utils');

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
  message_reply: 'message',
  default: 'bell',
};

/** 判定结果 → 一句话说明（demo: VERDICT_RESULT_TEXT） */
const VERDICT_RESULT_TEXT = {
  pass: '判定通过 · 分值待结算',
  doubt: '判定存疑 · 分值待结算',
  cheat: '判定作弊成立 · 分值待结算',
};

/* ---------------------------------------------------------------------------
 * 二、通知类型 → 分类 / 动作
 * ---------------------------------------------------------------------------
 * cat = 'action' 的类型会出现在「判定·邀请」栏里。
 */
const ACTION_TYPES = ['witness_invite', 'verdict_todo', 'objection'];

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
  const d = new Date(t);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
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
      WHERE user_id = ? AND dismissed = 0 ${onlyAction ? "AND cat = 'action'" : ''}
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
    const myMap = new Map(mine.map(v => [v.node_index, v]));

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
      'SELECT day_index, status FROM checkin WHERE flag_id = ?',
      [r.flag_id]
    );
    const ckByDay = new Map(cks.map(c => [c.day_index, c]));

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
        out.push({
          id: 'vd_' + r.flag_id + '_' + idx,
          key: 'task:' + r.flag_id + ':' + idx,
          type: 'verdict_done',
          icon: 'checkCircle',
          title: `${r.owner_name} 的${nodeName}已判定`,
          body: VERDICT_RESULT_TEXT[myVerdict.decision] || '你的判定已提交 · 分值待结算',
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
      const deadlineAt = new Date(new Date(nodeDate + 'T00:00:00Z').getTime() + 48 * 3600000);
      const expired = deadlineAt.getTime() <= Date.now();

      out.push({
        id: 'vt_' + r.flag_id + '_' + idx,
        key: 'task:' + r.flag_id + ':' + idx,
        type: 'verdict_todo',
        icon: 'gavel',
        title: `${r.owner_name} 的${nodeName}待你判定`,
        body: '需要你点一下 · 这个节点要由见证席共同确认',
        ts: deadlineAt.getTime(),
        tsText: expired ? '窗口已关闭' : ('还剩 ' + remainText(deadlineAt.getTime())),
        unread: true,
        act: expired ? '' : 'goVerdict',
        actLabel: expired ? '已过期' : '去判定',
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
      type: 'witness_invite',
      icon: 'clipboard',
      title: `${r.from_name || '有人'} 邀请你当见证席`,
      body: `${r.flag_title} · ${r.period_days} 天 · 押金 ¥${Number(r.deposit_amount) || 0}`,
      ts: r.invited_at,
      tsText: relTime(r.invited_at),
      unread: true,
      /* 接受 / 拒绝两个按钮 —— demo 的 notifRow 对 replyInvite 特殊处理 */
      act: expired ? '' : 'replyInvite',
      actLabel: expired ? '已过期' : '接受 / 拒绝',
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

/** 还剩多久（demo: remainText 同口径） */
function remainText(endMs) {
  const diff = endMs - Date.now();
  if (diff <= 0) return '已结束';
  const h = Math.floor(diff / 3600000);
  if (h >= 24) return Math.floor(h / 24) + ' 天';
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

  /* 去重：同一个 key 只留一条
   * ⚠️ 为什么要去重：库里存的 cat='action' 通知，
   *    可能和现算出来的第 ①②③ 条是同一件事
   *    （比如「见证席邀请」既写了库、又能从 flag_witness 算出来）。
   *    不去重的话，「全部」栏里同一条会出现两次。 */
  const seen = new Set();
  const merged = [];
  stored.concat(derived).forEach(n => {
    if (seen.has(n.key)) return;
    seen.add(n.key);
    merged.push(n);
  });

  /* 「判定·邀请」栏 = 要我行动的（已判定的那条 done=true 不算）
   * ⚠️ 口径与 demo 一致：判完的不占这个栏的位置，
   *    它留在「全部」栏里（灰态），让人看得见「这件事我做完了」。 */
  const action = merged.filter(n => n.cat === 'action' && !n.done);

  /* 排序：待办排前面，其余按时间倒序 */
  const actionKeys = new Set(action.map(n => n.key));
  merged.sort((a, b) => {
    const pa = actionKeys.has(a.key) ? 0 : 1;
    const pb = actionKeys.has(b.key) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return new Date(b.ts).getTime() - new Date(a.ts).getTime();
  });

  /* 未读数 —— 与列表同口径：列表里看得见的，才可能未读 */
  const unreadAll = merged.filter(n => n.unread).length;
  const unreadAction = action.filter(n => n.unread).length;

  return { all: merged, action, unreadAll, unreadAction };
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
  return rows.map(o => ({
    id: o.id,
    flagId: o.flag_id,
    flagUser: o.flag_user,
    flagTitle: o.flag_title,
    reason: o.content || o.reason_code,
    status: o.status,
    statusText: st[o.status] || o.status,
    ts: relTime(o.created_at),
    createdAt: o.created_at,
  }));
}

module.exports = {
  buildNotifs,
  myObjections,
  relTime,
  remainText,
  TYPE_ICON,
  ACTION_TYPES,
};
