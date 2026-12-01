/**
 * 亏了 · 正式上线版 · 首页
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我今天该干什么」——
 *     · 有正在跑的 Flag → 显示今日打卡卡片
 *     · 筹备期（24 小时）→ 显示倒计时 + 招人
 *     · 没有 → 显示「立一个 Flag」的引导
 *     · 有断卡预警 → 顶部红条提示
 *
 * 【三种状态（对应 demo 的 homeEmpty / homePrep / 进行中）】
 *   ① 没有任何 Flag        → empty-hero 空态引导
 *   ② status === 'prep'   → 24 小时筹备期倒计时（逐秒）+ 招人
 *   ③ 其他（running）      → 打卡主卡
 *   已结算（success/failed/broken）→ 走 ①，文案变成「立下我的 FLAG」
 *
 * 【重要】demo 里已结算的局【不在首页展示】，去「我的 → 我的记录」看。
 *
 * 【本轮新增 · 我见证的 Flag】
 *   demo 的首页三种状态（空态 / 筹备期 / 进行中）底部
 *   都挂着一个「我见证的 Flag」区块 —— 见证关系跟打卡无关，所以三种状态都显示。
 *   · 列表装的是【我正在见证】的局（flag_witness 里我已被接受的那种）
 *   · 哪怕下一个判定节点还没到，这一局照样在列表里
 *   · 点进去走的就是普通的目标详情页（不做特殊跳转）
 *   · 一个都没有 → 显示「还没在见证任何 Flag」+「去见证席面板」按钮
 *
 *   ⚠️【硬边界】后端一行没动。
 *      数据来源就是现成的 GET /api/witness/tasks ——
 *      它返回的 list 就是「我正在见证的局」（按局分组），
 *      每个分组里带 owner（谁的局）、checkedDays/totalDays（进度）、
 *      pending（待我判的那一步）、status/statusText（状态徽标）。
 *      前端只负责把它渲染成 demo 的样子。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');

/* 见证席坑位上限（跟后端 R.WITNESS_MAX 一致，见 utils/store.js） */
const SLOT_MAX = store.WITNESS_MAX;

/* 筹备期倒计时的定时器句柄 */
let prepTimer = null;

/* ---------------------------------------------------------------------------
 * 状态徽标（对齐 demo 的 statusPill / 广场页的 STATUS_PILL）
 * ---------------------------------------------------------------------------
 *   witness/tasks 返回的 statusText 已经是后端算好的中文，
 *   这里只负责挑颜色（跟广场页用同一套口径）。
 * ------------------------------------------------------------------------- */
const PILL_CLS = {
  prep: 'status-pill-soon',
  running: 'status-pill-live',
  settling: 'status-pill-soon',
  success: 'status-pill-live',
  failed: 'status-pill-done',
  cancelled: 'status-pill-done',
  broken: 'status-pill-broke',
};

/* ---------------------------------------------------------------------------
 * 「最近一个待判节点还剩多久」
 * ---------------------------------------------------------------------------
 * 【口径跟后端完全一致】
 *   后端 judgeDeadlineText(deadlineAt, done) 的算法原样搬过来：
 *     · 已过窗口 → 「窗口已关闭」
 *     · ≥ 24 小时 → 「还剩 N 天」
 *     · ≥ 1 小时  → 「还剩 N 小时」
 *     · 不足 1 小时 → 「还剩 N 分钟」
 *   —— 为什么要在前端再算一遍？
 *     后端 pending.deadlineText 已经算好了，但它是【服务器算的那一刻】的快照，
 *     页面放着不动不会变。而且首页只需要「最近一个」那一个的口径，
 *     跟 summary 里的其它数字无关，自己算一遍最省事、也最准。
 * ------------------------------------------------------------------------- */
function remainTextOf(deadlineAt) {
  if (!deadlineAt) return '';
  const left = new Date(deadlineAt).getTime() - Date.now();
  if (left <= 0) return '窗口已关闭';
  const hours = Math.floor(left / 3600000);
  if (hours >= 24) return '还剩 ' + Math.floor(hours / 24) + ' 天';
  if (hours >= 1) return '还剩 ' + hours + ' 小时';
  return '还剩 ' + Math.max(1, Math.floor(left / 60000)) + ' 分钟';
}

/* ---------------------------------------------------------------------------
 * 「只算时长，不带『还剩』前缀」
 * ---------------------------------------------------------------------------
 * 【为什么多写一个】
 *   remainTextOf 给的是「还剩 6 小时」——
 *   那是【给人看的一句话】，句子自带主谓。
 *   但召集令那句是「报名窗口还剩 6 小时」，
 *   前缀「还剩」在模板里、时长在数据里，分开更不容易说错话。
 *   所以这里只吐时长（"6 小时" / "2 天" / "已结束"）。
 * ------------------------------------------------------------------------- */
function durationTextOf(deadlineAt) {
  if (!deadlineAt) return '';
  const left = new Date(deadlineAt).getTime() - Date.now();
  if (left <= 0) return '已结束';
  const hours = Math.floor(left / 3600000);
  if (hours >= 24) return Math.floor(hours / 24) + ' 天';
  if (hours >= 1) return hours + ' 小时';
  return Math.max(1, Math.floor(left / 60000)) + ' 分钟';
}

/* ---------------------------------------------------------------------------
 * 档位代码 → 展示名（T0 独自打卡 / T1 轻见证 / T2 标准见证 / T3 强见证）
 * ---------------------------------------------------------------------------
 * 【为什么前端要有一份】
 *   后端 rules.js 的 tierNameOf 是同一套映射。
 *   这里接受邀请后能拿到后端返回的新档位代码，
 *   但展示名要自己翻 —— 跟后端同口径。
 * ------------------------------------------------------------------------- */
const TIER_NAME_MAP = {
  T0: '独自打卡',
  T1: '轻见证',
  T2: '标准见证',
  T3: '强见证',
};

function tierNameOf(tier) {
  return TIER_NAME_MAP[tier] || TIER_NAME_MAP.T0;
}

/* ---------------------------------------------------------------------------
 * 「我见证的 Flag」区块 —— 把 /api/witness/tasks 的返回整理成 demo 要的形状
 * ---------------------------------------------------------------------------
 * 【为什么提成模块级纯函数】
 *   tools/check-page-js.js 规定：data 声明块里不能出现 this.xxx
 *   （Page 的配置对象在 require 的那一刻就被求值，那时 this 还不是页面实例）。
 *   这里既要给 setData 用、又不能挂在 this 上，所以提成纯函数。
 *
 * 【demo 的原始口径（homeWitnessSection）】
 *   标题「我见证的 Flag」+ 右侧「N 个」
 *   每一行：
 *     · 标题  「谁的昵称 · 目标标题（超 14 字截断）」
 *     · 副标题 三选一：
 *         ① 有待我判的 → 「待你判定 · {节点名}」（品牌橙加粗）
 *         ② 我判过几步 → 「你已判定 X/Y 步 · 下一个节点还没到」
 *         ③ 都没判过   → 「你是见证席 · 下一个节点还没到」
 *     · 右侧状态徽标（statusPill）
 *   空态：「还没在见证任何 Flag」+ 按钮「去见证席面板」
 * -------------------------------------------------------------------------
 * @param {object|null} res  /api/witness/tasks 的完整返回包
 * @returns {object}         直接塞给 setData 的字段
 */
function buildWitnessData(res) {
  const groups = res && res.data && res.data.list ? res.data.list : [];

  const list = groups.map(function (g) {
    const owner = g.owner || {};
    const name = owner.name || '某人';
    const title = g.title || '';

    /* 标题截断 —— demo 是 slice(0,14) + 省略号 */
    const shortTitle = title.length > 14 ? title.slice(0, 14) + '…' : title;

    /* 副标题三选一（口径见上面的注释）*/
    let sub = '';
    let subPending = false;
    if (g.pending) {
      sub = '待你判定 · ' + (g.pending.name || '判定节点');
      subPending = true;
    } else if (Number(g.done) > 0) {
      sub = '你已判定 ' + Number(g.done) + '/' + Number(g.total || 0) + ' 步 · 下一个节点还没到';
    } else {
      sub = '你是见证席 · 下一个节点还没到';
    }

    /* 进度「X/Y 天」*/
    const checked = Number(g.checkedDays) || 0;
    const total = Number(g.totalDays) || Number(g.days) || 0;

    return {
      id: g.flagId,
      ownerName: name,
      ownerInitial: name ? name[0] : '?',
      ownerAvatar: owner.avatar || '',
      title: shortTitle,
      /* 「X/Y 天」*/
      progText: checked + '/' + total + ' 天',
      sub: sub,
      subPending: subPending,
      statusText: g.statusText || g.status || '',
      pillCls: PILL_CLS[g.status] || 'status-pill-done',
    };
  });

  /* ---- 见证席待办（demo: 「N 个判定等你点」）----
   * 【口径】
   *   demo 用的是 STATE.verdictTasks.length —— 那是「我还没判的节点」总数。
   *   后端这边是【按局分组】的，一个局最多一个待判节点，
   *   所以对应的量就是「有 pending 的局数」（= summary.pending）。
   *   ⚠️ 不能用 list.length（那是【我在见证的局数】，含已判完的）。 */
  const pendings = groups.filter(function (g) { return !!g.pending; });

  /* 最近的一个 —— 取 deadlineAt 最小的那个（谁最快到期谁最急）*/
  let nearest = null;
  pendings.forEach(function (g) {
    const t = new Date(g.pending.deadlineAt || 0).getTime();
    if (nearest === null || t < nearest.t) {
      nearest = { t: t, node: g.pending };
    }
  });

  const remainText = nearest ? remainTextOf(nearest.node.deadlineAt) : '';

  return {
    witnessList: list,
    witnessCount: list.length,
    witnessEmpty: list.length === 0,
    /* 「N 个判定等你点」*/
    taskCount: pendings.length,
    /* 「最近一个还剩 6 小时」*/
    taskRemainText: remainText ? '最近一个' + remainText : '',
  };
}

Page({
  data: {
    user: null,
    mainFlag: null,
    todayDone: false,
    canCreate: true,
    breakWarn: '',
    loading: true,
    notifUnread: 0,

    /* 筹备期倒计时文字，形如 "23:45:12" */
    prepCountdown: '',
    /* 主卡进度百分比 */
    progress: 0,
    /* 筹备期 · 招人状态 */
    appCount: 0,        // 收到的申请数
    pendingCount: 0,    // 待接受数
    slotUsed: 0,        // 已占坑位
    slotMax: SLOT_MAX,  // 坑位总数（统一常量，= 10）
    slotPercent: 0,     // 坑位占用百分比
    /* 产品说明弹层 */
    showAbout: false,
    aboutHtml: '',

    /* ---- 我见证的 Flag（demo: homeWitnessSection）----
     * 数据源：GET /api/witness/tasks（现成接口，后端零改动）*/
    witnessList: [],
    witnessCount: 0,
    witnessEmpty: true,

    /* ---- 见证席待办（demo: 「N 个判定等你点」）----
     * taskCount      有待判节点的局数（0 = 没有要处理的事，不显示这张卡）
     * taskRemainText 最近一个待判节点还剩多久（真算，不是写死的）*/
    taskCount: 0,
    taskRemainText: '',

    /* ---- 见证席召集令（demo: homePrep 的「发布见证席召集令」）----
     * ⚠️【硬边界】后端只加了 POST /api/witness/recruit/decline 一个接口。
     *    数据来源全部是现成接口：
     *      · POST /api/witness/recruit          发布召集令
     *      · GET  /api/witness/recruit/:flagId  查招募状态 + 报名名单
     *      · POST /api/witness/recruit/accept   接受报名（成为见证席）
     * recruitOn     召集令是否已发布（决定按钮文案）
     * recruitId     召集令 id（接受报名时要带上）
     * appCount      已报名人数（按钮上显示「· N 人报名」）
     * applicants    报名名单（每行带信用分等信息）
     * acceptedCount 已接受人数（半屏汇总行用）*/
    recruitOn: false,
    recruitId: '',
    appCount: 0,
    acceptedCount: 0,
    applicants: [],
    recruitRemainText: '',
    showRecruitConfirm: false,
    showRecruitSheet: false,
  },

  onLoad() {
    this.ensureLogin();
  },

  onShow() {
    this.loadData();
  },

  onUnload() {
    this.clearPrepTimer();
  },

  onHide() {
    this.clearPrepTimer();
  },

  onPullDownRefresh() {
    this.loadData().then(() => wx.stopPullDownRefresh());
  },

  /** 确保已登录 */
  ensureLogin() {
    if (store.get('token')) {
      this.loadData();
      return;
    }
    const that = this;
    api.login()
      .then(function () { return that.loadData(); })
      .catch(function () {
        that.setData({ loading: false });
        wx.showToast({ title: '登录失败，请重试', icon: 'none' });
      });
  },

  /** 拉取首页数据 */
  loadData() {
    const that = this;
    return Promise.all([
      api.get('/api/flags/my'),
      api.get('/api/notifications/unread-count'),
      /* 「我见证的 Flag」区块 + 见证席待办的数据源。
       * ⚠️ 后端零改动 —— /api/witness/tasks 本来就是「我的见证任务（按局分组）」，
       *    它返回的 list 正好就是「我正在见证的局」。
       *    这里【单独包一个 catch】，理由见下面 buildWitnessData 的注释：
       *    见证数据挂掉不应该让整个首页白屏。 */
      api.get('/api/witness/tasks').catch(function () { return null; }),
    ]).then(function (res) {
      const list = res[0] && res[0].data ? res[0].data.list : [];
      const running = list.filter(function (f) {
        return f.status === 'prep' || f.status === 'running';
      });
      const main = running.length ? running[0] : null;

      /* 断卡预警 —— 口径对齐后端 rules.breakWarning()
       * ⚠️ 原来写的是 breaks >= breakLimit，在 7 天档（breakLimit=0）恒为真，
       *    用户一进首页就看到「再断 1 次就结束了」，属于误报。
       * 正确口径：还剩 1 次容错时才预警，而且必须已经断过卡。 */
      let breakWarn = '';
      if (main) {
        const remain = Number(main.breakLimit) - Number(main.breaks);
        if (Number(main.breaks) > 0 && remain <= 1) {
          breakWarn = '再断 1 次，这个 Flag 就结束了';
        }
      }

      const user = store.get('user');
      const days = Number(main && main.days) || 0;
      const checked = Number(main && main.checkedDays) || 0;

      /* 筹备期 · 招人状态（对应 demo 的 homePrep 里的四格 + 坑位进度条）
       * ⚠️ demo 里这四个数字来自前端全局 STATE（见证人列表 / 招募申请表），
       *    小程序这边接口只给了 witnessCount（已接受数），
       *    所以「收到申请 / 待接受」暂时取 0 —— 等后端补了接口再接。
       *    坑位总数用统一的 SLOT_MAX（= utils/store.js 的 WITNESS_MAX = 10）。 */
      const accepted = Number(main && main.witnessCount) || 0;
      const slotUsed = Math.min(accepted, SLOT_MAX);
      const slotPercent = SLOT_MAX > 0 ? Math.round(slotUsed / SLOT_MAX * 100) : 0;

      that.setData({
        mainFlag: main,
        user: user || null,
        breakWarn: breakWarn,
        canCreate: !main,
        notifUnread: res[1] && res[1].data ? res[1].data.count : 0,
        progress: days > 0 ? Math.round(checked / days * 100) : 0,
        appCount: Number(main && main.applyCount) || 0,
        pendingCount: Number(main && main.pendingCount) || 0,
        slotUsed: slotUsed,
        slotMax: SLOT_MAX,
        slotPercent: slotPercent,
        loading: false,
      });

      /* 「我见证的 Flag」区块（三种状态都显示）+ 见证席待办 */
      that.setData(buildWitnessData(res[2]));

      /* 筹备期才启动倒计时 */
      if (main && main.status === 'prep') {
        that.startPrepTimer(main);
        /* 筹备期才可能有召集令 —— 拉一下，看按钮该显示「发布」还是「已发布」 */
        that.loadRecruit();
      } else {
        that.clearPrepTimer();
        that.setData({ recruitOn: false, applicants: [], appCount: 0, acceptedCount: 0 });
      }
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 24 小时筹备期倒计时 ---------------- */

  /**
   * 启动倒计时
   *
   * ⚠️ 为什么不用后端返回的剩余时间？
   *   后端给的是「筹备期还剩多久」，但页面每帧都要显示，
   *   所以本地从「截止时刻」开始自己递减 —— 这样秒数是连续走的，
   *   不会因为接口刷新而跳变。
   *
   * 截止时刻的来源优先级：
   *   ① 后端给的 prepEndAt（毫秒时间戳）
   *   ② 后端给的剩余秒数 prepRemainSec
   *   ③ 按 24 小时估算（兜底）
   */
  startPrepTimer(flag) {
    const that = this;
    this.clearPrepTimer();

    let endAt = Number(flag.prepEndAt) || 0;
    if (!endAt) {
      const remain = Number(flag.prepRemainSec || flag.prepRemain) || 0;
      if (remain > 0) {
        endAt = Date.now() + remain * 1000;
      } else {
        endAt = Date.now() + 24 * 3600 * 1000;
      }
    }

    const tick = function () {
      const ms = Math.max(0, endAt - Date.now());
      if (ms <= 0) {
        that.setData({ prepCountdown: '筹备期已结束' });
        that.clearPrepTimer();
        /* 到点了自动刷新一次，把筹备期切成进行中 */
        that.loadData();
        return;
      }
      const total = Math.floor(ms / 1000);
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
      that.setData({ prepCountdown: pad(h) + ':' + pad(m) + ':' + pad(s) });
    };

    tick();
    prepTimer = setInterval(tick, 1000);
  },

  clearPrepTimer() {
    if (prepTimer) {
      clearInterval(prepTimer);
      prepTimer = null;
    }
  },

  /* ---------------- 交互 ---------------- */

  goCreate() {
    wx.navigateTo({ url: '/pages/create/index' });
  },

  goCheckin() {
    if (!this.data.mainFlag) return;
    wx.navigateTo({
      url: '/pages/checkin/index?flagId=' + this.data.mainFlag.id,
    });
  },

  goFlag() {
    if (!this.data.mainFlag) return;
    wx.navigateTo({
      url: '/pages/flag/index?id=' + this.data.mainFlag.id,
    });
  },

  /**
   * 「查看我的立据」→ 跳【我的立据】页（demo: data-go="created"）
   * ⚠️ 不能跳目标详情页 —— 那一页是「打卡情况」，
   *    筹备期还没开始打卡，用户点进去看到的是一片空白，
   *    而这一屏的主角是「我立的那张据长什么样」（要分享也得先看得见）。
   *    立据凭证 / 倒计时 / 找见证人都在这一页（跟 DEMO 一致）。
   */
  goVoucher() {
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) return;
    wx.navigateTo({ url: '/pages/created/index?id=' + flagId });
  },

  /**
   * 「我见证的 Flag」区块 · 点某一局
   * —— 走普通的目标详情页（跟 demo 一样，不做特殊跳转）
   */
  goWitnessFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  /**
   * 「我见证的 Flag」区块 · 空态的「去见证席面板」
   * —— 去见证席面板（就是「我要见证的这一局，现在该我判什么」那个页面）
   */
  goWitnessPanel() {
    wx.navigateTo({ url: '/pages/witness/index' });
  },

  goWitnessPool() {
    /* ⚠️ 必须带上 flagId —— 候选池里的「邀请」按钮依赖它。
     *   缺了 flagId，witness 页 pool 模式的邀请按钮整块不渲染，
     *   而且 inviteFromPool 也会直接拦下（「请从筹备期的目标里邀请」）。
     *   筹备期分支下 mainFlag 一定 status === 'prep'，
     *   符合后端 POST /api/witness/pool/invite 的校验要求。 */
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) {
      wx.showToast({ title: '没有筹备中的目标', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/witness/index?tab=pool&flagId=' + flagId });
  },

  goNotifs() {
    wx.switchTab({ url: '/pages/notifs/index' });
  },

  /* =======================================================================
   * 见证席召集令（demo: homePrep 的「发布见证席召集令」）
   * -----------------------------------------------------------------------
   * 【demo 的原始交互】
   *   ① 点「发布见证席召集令」→ 弹半屏，只有【再想想】【确认发布】两个按钮
   *      —— 不展示任何文案（用户口径 2026-11-23：「不需要文案」）
   *   ② 发布后按钮变成「见证席召集令已发布 · N 人报名」
   *   ③ 再点 → 弹【报名情况半屏】：每行「头像 + 名字 + 信用/成立率/见证次数
   *      + 拒绝 + 接受」两个等大按钮；处理完显示「已接受」「已拒绝」标签
   *
   * 【⚠️ 硬边界】后端只加了 POST /api/witness/recruit/decline 这一个接口，
   *    其余全部用现成接口，押金 / 状态机 / 判定逻辑一行没动。
   * ==================================================================== */

  /** 点「发布见证席召集令」→ 弹确认半屏 */
  openRecruitConfirm() {
    if (!this.data.mainFlag) return;
    this.setData({ showRecruitConfirm: true });
  },

  closeRecruitConfirm() {
    this.setData({ showRecruitConfirm: false });
  },

  /** 确认发布 */
  confirmRecruit() {
    const that = this;
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) return;
    api.post('/api/witness/recruit', { flagId: flagId }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '见证席召集令已发布', icon: 'success' });
        that.setData({ showRecruitConfirm: false, recruitOn: true });
        /* 发布完直接把报名情况拉出来 —— 用户大概率想看有没有人报名 */
        that.loadRecruit();
      }
    }).catch(function () {});
  },

  /** 点「见证席召集令已发布」→ 打开报名情况半屏 */
  openRecruitSheet() {
    this.setData({ showRecruitSheet: true });
    this.loadRecruit();
  },

  closeRecruitSheet() {
    this.setData({ showRecruitSheet: false });
  },

  /**
   * 拉招募状态 + 报名名单
   * GET /api/witness/recruit/:flagId
   */
  loadRecruit() {
    const that = this;
    const flagId = this.data.mainFlag && this.data.mainFlag.id;
    if (!flagId) return Promise.resolve();
    return api.get('/api/witness/recruit/' + flagId).then(function (res) {
      if (!res || res.code !== 0) return;
      const r = res.data || {};
      if (!r.open) {
        /* 招募已经关闭 / 没在招 → 按钮回到「发布」态 */
        that.setData({
          recruitOn: false,
          recruitId: '',
          applicants: [],
          appCount: 0,
          acceptedCount: 0,
          recruitRemainText: '',
        });
        return;
      }
      const applicants = (r.applicants || []).map(function (a) {
        return {
          userId: a.userId,
          name: a.name || '某人',
          avatar: a.avatar || '',
          initial: (a.name || '?').slice(0, 1),
          creditScore: Number(a.creditScore) || 0,
          /* 后端加的 status 字段：applied / accepted / declined */
          status: a.status || 'applied',
        };
      });
      /* 已报名人数 = 不含已拒绝的（跟 demo 的 appCount 口径一致）*/
      const appCount = applicants.filter(function (a) {
        return a.status !== 'declined';
      }).length;
      const acceptedCount = applicants.filter(function (a) {
        return a.status === 'accepted';
      }).length;

      that.setData({
        recruitOn: true,
        recruitId: r.id || '',
        applicants: applicants,
        appCount: appCount,
        acceptedCount: acceptedCount,
        recruitRemainText: durationTextOf(r.deadlineAt),
      });
    }).catch(function () {});
  },

  /**
   * 接受报名 —— 这人成为我的见证席
   * POST /api/witness/recruit/accept
   */
  acceptApplicant(e) {
    const that = this;
    const userId = e.currentTarget.dataset.id;
    if (!userId || !this.data.recruitId) return;
    api.post('/api/witness/recruit/accept', {
      recruitId: this.data.recruitId,
      userId: userId,
    }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已加入见证席', icon: 'success' });
        that.loadRecruit();
        /* ⚠️【档位 / 坑位要跟着变】
         *   接受一个人 → 已接受见证席 +1 → 档位可能升级（T1→T2→T3），
         *   坑位进度条也要重画。
         *   后端 accept 接口会返回新的 tier，这里直接用；
         *   拿不到就整体重拉一次 loadData（保证数字准）。 */
        const tier = res.data && res.data.tier;
        if (tier && that.data.mainFlag) {
          that.setData({
            'mainFlag.tier': tier,
            'mainFlag.tierName': tierNameOf(tier),
          });
        }
        that.loadData();
      }
    }).catch(function () {});
  },

  /**
   * 拒绝报名
   * POST /api/witness/recruit/decline（本次唯一新增的后端接口）
   */
  declineApplicant(e) {
    const that = this;
    const userId = e.currentTarget.dataset.id;
    if (!userId || !this.data.recruitId) return;
    api.post('/api/witness/recruit/decline', {
      recruitId: this.data.recruitId,
      userId: userId,
    }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已拒绝', icon: 'none' });
        that.loadRecruit();
      }
    }).catch(function () {});
  },

  /** 报名情况里的头像/名字 → 进他的用户主页 */
  goApplicantProfile(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/profile/index?id=' + id });
  },

  goMe() {
    wx.switchTab({ url: '/pages/me/index' });
  },

  /* ---------------- 产品说明弹层 ---------------- */

  showAbout() {
    this.setData({
      showAbout: true,
      aboutHtml:
        '<p>公开立减肥目标，<b>熟人见证，陌生人围观，失败留痕</b>。</p>' +
        '<p>你在一个有硬性周期的期限里，公开承诺一个减重目标，' +
        '每天提交带物证的打卡照片，由你邀请的「见证席」在几个关键节点各判定一次，' +
        '陌生人可以在广场围观。</p>' +
        '<p><b>见证席</b> —— 你主动邀请的微信好友，有判定权也有责任。<br/>' +
        '<b>监督席</b> —— 扫码进来看热闹的人，只有「看」和「传」两项权力。<br/>' +
        '<b>押金</b> —— 履约保证金，达标全额退还，失败按信用等级扣收一小部分。</p>',
    });
  },

  closeAbout() {
    this.setData({ showAbout: false });
  },
});
