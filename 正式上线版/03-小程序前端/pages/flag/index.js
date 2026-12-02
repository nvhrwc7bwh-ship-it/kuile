/**
 * 亏了 · 正式上线版 · Flag 详情页
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这个人的减肥目标具体是什么、进行到哪了、有没有人看着」
 *
 * 【按身份显示不同内容】（demo: isMine 分支）
 *   · 发起人 → 看到「我今天的照片」、目标卡不显示体重数据、可取消、可打卡
 *   · 围观者 → 看到「Ta 今天的照片」、目标卡显示目标描述与体重变化、可监督、可提异议
 *
 * 【本页所有派生数据都在前端算】
 *   日历格子、照片条、进度百分比、断卡文案 —— 都是从后端返回的原始数据
 *   派生出来的展示层数据。放在 JS 里算，WXML 就只负责「显示什么」。
 */
const api = require('../../utils/api');

/** 日历表头 */
const CAL_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

Page({
  data: {
    flagId: '',
    flag: null,
    loading: true,

    /* 派生数据 */
    progress: 0,
    todayPhotos: [],
    todaySlots: [],
    todayNote: '',
    photoStrip: [],
    lifePhotos: [],
    calendar: [],
    calWeekdays: CAL_WEEKDAYS,
    breakText: '',
    breakDanger: false,
    breakDead: false,
    objectionText: '',
    objectionReason: '',
    canCancel: false,

    /* 交互状态 */
    calOpen: false,
    messageInput: '',
    replyTo: null,
    replyText: '',
    showReplyBox: false,
    showWitnessList: false,
    showVerdict: false,
    showMsg: false,
    verdictNode: null,
    /* 半屏标题：「见证席判定 · 节点名」（点开时才算出来） */
    verdictSheetTitle: '',
    tickerIndex: 0,
  },

  onLoad(options) {
    if (!options.id) return;
    this.setData({ flagId: options.id });
    this.tickerTimer = null;
  },

  onShow() {
    this.load();
  },

  onUnload() {
    if (this.tickerTimer) clearInterval(this.tickerTimer);
  },

  load() {
    const that = this;
    api.get('/api/flags/' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      that.setData(Object.assign({ loading: false }, that.derive(res.data)));
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* =======================================================================
   * 一、派生数据（后端给原始数据，这里算展示层）
   * ==================================================================== */
  derive(f) {
    const total = f.totalDays || f.days || 0;
    const progress = total > 0 ? Math.round((f.checkedDays || 0) / total * 100) : 0;

    /* ---- 打卡记录：按天整理 ---- */
    const checkins = f.checkins || [];
    const okDays = {};
    checkins.forEach(c => {
      if (c.status === 'ok') okDays[c.day] = c;
    });

    /* ---- 今天的照片（demo: todayRowBlock）----
     * 固定 4 格：打卡照 + 今天补的生活照，不足补空位。 */
    const dayNow = f.dayNow || 0;
    const todayCk = checkins.find(c => c.day === dayNow);
    const todayPhotos = [];
    if (todayCk && todayCk.photoUrl) {
      todayPhotos.push({ kind: 'checkin', src: todayCk.photoUrl, day: todayCk.day });
    }
    (todayCk && todayCk.photos ? todayCk.photos : []).forEach(p => {
      if (todayPhotos.length >= 4) return;
      todayPhotos.push({ kind: 'life', src: p.url, day: todayCk.day });
    });
    /* 空位：透明底 + 线框，只占位不写字 */
    const todaySlots = [];
    for (let i = todayPhotos.length; i < 4; i++) todaySlots.push({ index: i });

    /* ---- 打卡照片条（横向可滑）---- */
    const photoStrip = [];
    checkins.forEach(c => {
      if (!c.photoUrl) return;
      let state = 'done';
      if (c.status === 'rejected') state = 'miss';
      else if (c.isMakeup) state = 'makeup';
      photoStrip.push({ day: c.day, src: c.photoUrl, state });
    });
    photoStrip.reverse();

    /* ---- 生活照（把所有打卡日的生活照汇总，第 1 张是封面）---- */
    const lifePhotos = [];
    checkins.forEach(c => {
      (c.photos || []).forEach(p => {
        if (lifePhotos.length >= 12) return;
        lifePhotos.push({ url: p.url, day: c.day });
      });
    });

    /* ---- 打卡日历 ---- */
    const calendar = this.buildCalendar(f, okDays, total);

    /* ---- 断卡文案（demo: 折叠头右侧「断卡 N/M 次」）---- */
    const limit = f.breakLimit || 0;
    const used = f.breaks || 0;
    const breakText = limit ? `断卡 ${used}/${limit} 次` : '不能断卡';
    const breakDanger = limit > 0 && used >= limit
      && f.status !== 'success' && f.status !== 'failed';
    const breakDead = f.status === 'failed';

    /* ---- 异议状态文案 ---- */
    const objectionMap = { pending: '等待更多监督席投票', upheld: '异议成立', rejected: '异议不成立' };
    const objectionText = f.objection ? (objectionMap[f.objection.status] || f.objection.status) : '';
    /* 异议理由代码 → 中文（别把 weight_fake 这种内部代码给用户看）*/
    const reasonMap = {
      weight_fake: '体重造假',
      photo_fake: '照片造假',
      identity_fake: '身份造假',
      other: '其他',
    };
    const objectionReason = f.objection ? (reasonMap[f.objection.reasonCode] || f.objection.reasonCode) : '';

    /* ---- 能不能取消（只有进行中的本人局能取消）---- */
    const canCancel = !!f.isMine && (f.status === 'running' || f.status === 'prep');

    /* ---- 节点条右侧的「见证状态」徽标（2026-12-02）----
     * 【为什么要有】
     *   节点条原来只有一个圆点（深=已判定/浅=未判定），
     *   用户看不出「这个节点到底见证了没有」「几号开始」「几号判的」。
     *
     * 【三档状态】
     *   已见证（绿）—— 已经有见证席投过票了（outcome != none）。
     *                 后面跟【实际投票时间】。
     *   待见证（橙）—— 打卡了，但判定窗口里还没人表态。
     *                 后面跟【节点日】（用户能知道从哪天开始）。
     *   未开始（灰）—— 节点日还没到。后面跟【节点日】。
     *
     * 【⚠️ 为什么「已见证」可以用 outcome != none】
     *   后端的 outcome 是实时聚合的（有一票就非 none）。
     *   这跟「延迟公示」不冲突 ——
     *   延迟公示保护的是【谁投了什么票】，
     *   而「有没有人判过」这个事实本身不泄露任何人的选择。
     *   所以这里只说「判过了」，不说「判成什么」。
     */
    f.nodes = (f.nodes || []).map(function (n) {
      return Object.assign({}, n, {
        witnessBadge: buildWitnessBadge(n),
      });
    });

    return {
      flag: f,
      progress,
      todayPhotos,
      todaySlots,
      todayNote: (todayCk && todayCk.note) || '',
      photoStrip,
      lifePhotos,
      calendar,
      breakText,
      breakDanger,
      breakDead,
      objectionText,
      objectionReason,
      canCancel,
    };
  },

  /**
   * 生成日历格子
   * ---------------------------------------------------------------------------
   * 【口径】
   *   · 已打卡：素面（浅底 + 灰字）
   *   · 断卡当天：小圆点 + 红字（唯一的异常标记）
   *   · 未来：半透明
   *   · 已结算的局：没打卡的那天 = 真的没打卡（标红），不是「未来」
   */
  buildCalendar(f, okDays, total) {
    const cells = [];
    if (!total) return cells;

    /* 起始日是星期几 —— 前面补空位 */
    const start = new Date(f.startDate + 'T00:00:00Z');
    const firstDow = start.getUTCDay();
    for (let i = 0; i < firstDow; i++) cells.push({ key: 'pad' + i, day: '', state: 'pad' });

    const settled = f.settled;
    const dayNow = f.dayNow || 0;

    for (let d = 1; d <= total; d++) {
      let state = 'future';
      if (d <= dayNow) state = 'done';

      /* 断卡：已过去的天里，没打卡的那天算断卡 */
      if (d < dayNow && !okDays[d]) state = 'brk';
      /* 已结算的局：没走到的天不再是「未来」 */
      if (settled && state === 'future') state = 'brk';

      cells.push({
        key: 'd' + d,
        day: d,
        state: state === 'brk' ? 'brk' : (state === 'done' ? 'done' : 'future'),
        today: !settled && d === dayNow,
      });
    }
    return cells;
  },

  /* =======================================================================
   * 二、交互
   * ==================================================================== */

  toggleCal() {
    this.setData({ calOpen: !this.data.calOpen });
  },

  toggleLike() {
    const that = this;
    api.post('/api/social/flags/' + this.data.flagId + '/like', {}).then(function (res) {
      if (res && res.code === 0) that.load();
    });
  },

  toggleWatch() {
    const that = this;
    api.post('/api/social/flags/' + this.data.flagId + '/watch', {}).then(function (res) {
      if (res && res.code === 0) that.load();
    });
  },

  openWitnessList() {
    this.setData({ showWitnessList: true });
  },

  closeWitnessList() {
    this.setData({ showWitnessList: false });
  },

  openVerdictSummary(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const node = (this.data.flag.nodes || [])[idx];
    if (!node) return;
    /* ⚠️ 2026-12-02：判定时间要显示成「10 月 18 日」这种中文格式，
     *   后端给的是原始的 DATETIME 字符串（2026-10-18 14:23:05），
     *   直接显示会很长、也不好看。这里加工一下。 */
    const verdict = Object.assign({}, node.verdict || {}, {
      lastAtText: fmtVerdictTime(node.verdict && node.verdict.lastAt),
    });
    this.setData({
      showVerdict: true,
      /* ⚠️ 半屏标题 = 「见证席判定 · 节点名」（参考图的形态） */
      verdictSheetTitle: '见证席判定 · ' + (node.name || ''),
      verdictNode: Object.assign({}, node, { verdict: verdict }),
    });
  },

  closeVerdict() {
    this.setData({ showVerdict: false, verdictNode: null, verdictSheetTitle: '' });
  },

  openMsgSheet() {
    this.setData({ showMsg: true });
  },

  closeMsg() {
    this.setData({ showMsg: false });
  },

  previewPhoto(e) {
    const src = e.currentTarget.dataset.src;
    if (!src) return;
    wx.previewImage({ urls: [src], current: src });
  },

  /* ---------------- 留言 ---------------- */

  onMessageInput(e) {
    this.setData({ messageInput: e.detail.value });
  },

  sendMessage() {
    const content = (this.data.messageInput || '').trim();
    if (!content) return;
    const that = this;
    api.post('/api/social/flags/' + this.data.flagId + '/messages', {
      content: content,
      anonymous: true,
    }).then(function (res) {
      if (res && res.code === 0) {
        that.setData({ messageInput: '' });
        that.load();
      }
    });
  },

  /* ---------------- 回复 ---------------- */

  openReply(e) {
    this.setData({
      replyTo: e.currentTarget.dataset.id,
      replyText: '',
      showReplyBox: true,
    });
  },

  closeReply() {
    this.setData({ showReplyBox: false, replyTo: null, replyText: '' });
  },

  onReplyInput(e) {
    this.setData({ replyText: e.detail.value });
  },

  sendReply() {
    const content = (this.data.replyText || '').trim();
    if (!content || !this.data.replyTo) return;
    const that = this;
    api.post('/api/social/messages/' + this.data.replyTo + '/reply', {
      content: content,
    }).then(function (res) {
      if (res && res.code === 0) {
        that.closeReply();
        that.load();
      }
    });
  },

  /* ---------------- 跳转 ---------------- */

  goCheckin() {
    wx.navigateTo({ url: '/pages/checkin/index?flagId=' + this.data.flagId });
  },

  goWitness() {
    wx.navigateTo({ url: '/pages/witness/index?flagId=' + this.data.flagId });
  },

  goRecord() {
    wx.navigateTo({ url: '/pages/record/index?id=' + this.data.flagId });
  },

  goProfile(e) {
    const uid = e.currentTarget.dataset.uid;
    if (!uid) return;
    wx.navigateTo({ url: '/pages/profile/index?id=' + uid });
  },

  cancelFlag() {
    const that = this;
    wx.showModal({
      title: '取消这个 Flag',
      content: '取消需按未达标结算，押金不退还。确定吗？',
      success: function (res) {
        if (!res.confirm) return;
        api.post('/api/flags/' + that.data.flagId + '/cancel', {}).then(function (r) {
          if (r && r.code === 0) {
            wx.showToast({ title: '已取消', icon: 'none' });
            that.load();
          }
        });
      },
    });
  },

  /**
   * 提出异议 → 跳到独立的异议页（demo: PAGES.objection）
   * ---------------------------------------------------------------------------
   *   【为什么改成跳页面】
   *     demo 的「提出异议」是一个【独立页面】，不是弹窗：
   *       · 今天的照片四格（先看物证，再怀疑）
   *       · 异议理由（多选，至少一条）
   *       · 补充说明（选填）
   *       · 上传物证（选填）
   *       · 提交异议
   *     原来这里用 wx.showActionSheet 弹一个菜单 ——
   *     只能选一个理由、不能写说明、不能传物证，
   *     跟 demo 的形态对不上。
   *
   *   【⚠️ 后端 / 接口 / 数据库一律不动】
   *     pages/objection/index.js 已经真的调 POST /api/social/objections，
   *     页面也已经写好、app.json 里也已注册 ——
   *     这次只是把入口接上。
   */
  reportFlag() {
    wx.navigateTo({ url: '/pages/objection/index?id=' + this.data.flagId });
  },

  shareFlag() {
    wx.showToast({ title: '点击右上角菜单分享', icon: 'none' });
  },

  onShareAppMessage() {
    const f = this.data.flag;
    return {
      title: f ? f.title : '亏了 · 公开立减肥目标',
      path: '/pages/flag/index?id=' + this.data.flagId,
    };
  },

  /** 返回上一页 */
  onBack() {
    wx.navigateBack();
  },

  /** 空函数 —— 用于阻止弹层内点击冒泡 */
  noop() {},
});

/* ---------------------------------------------------------------------------
 * 判定时间格式化
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   后端给的是数据库里的原始值（形如 "2026-10-18 14:23:05"），
 *   直接显示又长又丑。参考图的写法是「10 月 18 日」。
 *
 * 【⚠️ 2026-12-02：月、日都补零】
 *   原来写的是「12 月 6 日」—— 个位数不补零的话，
 *   并排显示时字对不齐（尤其见证席节点条那种一行几个数字的地方）。
 *   现在统一走 utils/date.js：月、日都补零 →「12 月 06 日」。
 */
const dateUtil = require('../../utils/date');

function fmtVerdictTime(raw) {
  return dateUtil.fmtDate(raw, '');
}

/* ---------------------------------------------------------------------------
 * 见证状态徽标
 * ---------------------------------------------------------------------------
 * 【三档】
 *   done  已见证（绿）—— 已经有见证席投过票了。
 *                 后面跟【实际投票时间】。
 *   wait  待见证（橙）—— 打卡了，但判定窗口里还没人表态。
 *                 后面跟【节点日】（用户能知道从哪天开始）。
 *   todo  未开始（灰）—— 节点日还没到。后面跟【节点日】。
 *
 * 【⚠️ 为什么不显示「判成什么」】
 *   「延迟公示」保护的是【谁投了什么票】。
 *   「有没有人判过」这个事实本身不泄露任何人的选择 ——
 *   所以徽标只说「判过了」，不说「判成什么」。
 *   想看结论得点开那个半屏（那里也有同样的口径）。
 *
 * 【state 的含义（后端给的）】
 *   future   节点日还没到
 *   now      打卡了，判定还没结论
 *   done     打卡通过了
 *   rejected 打卡被判不合格
 *   skip     这一局没走到这里（已结算的局）
 */
function buildWitnessBadge(node) {
  if (!node) return null;

  const v = node.verdict || {};
  const nodeDay = fmtVerdictTime(node.date);   /* 节点日：2026-10-30 → 10 月 30 日 */
  const votedAt = fmtVerdictTime(v.lastAt);     /* 实际投票时间 */

  /* ---- 已见证：有人投过票了 ---- */
  if (v.outcome && v.outcome !== 'none') {
    return {
      cls: 'tl-badge-done',
      text: '已见证',
      time: votedAt || nodeDay,
      hasTime: !!votedAt,
    };
  }

  /* ---- 这一局没走到这里 ---- */
  if (node.state === 'skip') {
    return { cls: 'tl-badge-todo', text: '未开始', time: nodeDay, hasTime: !!nodeDay };
  }

  /* ---- 打卡了但还没人判 → 待见证 ---- */
  if (node.state === 'now' || node.state === 'done') {
    return { cls: 'tl-badge-wait', text: '待见证', time: nodeDay, hasTime: !!nodeDay };
  }

  /* ---- 还没到节点日 → 未开始 ---- */
  return { cls: 'tl-badge-todo', text: '未开始', time: nodeDay, hasTime: !!nodeDay };
}
