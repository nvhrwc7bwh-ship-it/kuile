/**
 * 亏了 · 正式上线版 · 通知
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「有什么在等我处理」——
 *     · 待判定的见证席节点
 *     · 见证席邀请
 *     · 我提的异议的进展
 *     · 断卡与结算结果
 *
 * 【结构对齐 demo: PAGES.notifs】
 *   两栏：全部 / 判定·邀请。
 *   ⚠️ 「判定·邀请」这一栏【不是从库里筛出来的】，
 *      它是后端【现算】出来的（见 services/notificationService.js）：
 *      待我判定的节点 + 邀请我当见证席 + 我提的异议的进展。
 *      所以这一页【不要】自己按 type 过滤 —— 会和后端对不上。
 *
 * 【⚠️ 已读的口径（第一阶段的老问题，这里改掉了）】
 *   老代码是「拉完就 POST /api/notifications/read（全部标记已读）」——
 *   结果用户还没看，角标就没了；而且「未读」这个状态根本没机会展示。
 *   现在改成：
 *     · 进页面【不】自动全读
 *     · 点某一条 → 只标记那一条已读
 *     · 右上角「全部已读」→ 才全读
 */
const api = require('../../utils/api');
const tabBadge = require('../../utils/tabBadge');

Page({
  data: {
    tab: 'all',
    tabs: [
      { key: 'all', label: '全部', n: 0 },
      { key: 'action', label: '判定·邀请', n: 0 },
    ],
    list: [],
    detail: null,
    objections: [],
    unreadCount: 0,
    loading: true,
  },

  onShow() {
    this.load();
  },

  onPullDownRefresh() {
    this.load().then(function () { wx.stopPullDownRefresh(); });
  },

  load() {
    const that = this;
    api.get('/api/notifications').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data || {};
      const all = d.list || [];
      const action = d.actionList || [];

      /* 分栏的未读数 —— 跟后端给的口径一致 */
      that.setData({
        tabs: [
          { key: 'all', label: '全部', n: d.unreadCount || 0 },
          { key: 'action', label: '判定·邀请', n: d.actionUnreadCount || 0 },
        ],
        unreadCount: d.unreadCount || 0,
        /* 当前栏的列表 —— 后端已经按「待办排前面、时间倒序」排好了 */
        list: that.decorate(that.data.tab === 'action' ? action : all),
        objections: that.decorateObjections(d.objections || []),
        loading: false,
      });

      /* ⚠️【tabBar 角标同步】—— 通知页是唯一能拿到权威未读数的地方
       *   这里拿到的 d.unreadCount 就是后端算的「未点开的通知数」，
       *   直接写进 tabBar 角标。
       *   ⚠️ 原来这条链路是【断的】：
       *     · tabBadge.refresh() 全项目【从没被调用过】
       *     · 本地缓存 notifUnreadCount 因此永远不更新
       *     · 首页的 syncFromCache() 画的是一个【死值】
       *   —— 结果就是角标一直停在某个数字不动。 */
      tabBadge.setCount(d.unreadCount || 0);
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 给每条通知补上前端要用的小字段
   * ⚠️ 这里【只做展示层的加工】，不做业务判断（哪些算「要行动」由后端决定）。
   */
  decorate(list) {
    return (list || []).map(function (n) {
      return Object.assign({}, n, {
        swipeOpen: false,
      });
    });
  },

  /** 异议的状态标签 */
  decorateObjections(list) {
    const map = {
      pending: { text: '等待投票', cls: 'tag-outline' },
      upheld: { text: '异议成立', cls: 'tag-brand' },
      rejected: { text: '异议不成立', cls: 'tag-coral' },
      withdrawn: { text: '已撤回', cls: 'tag-gray' },
    };
    return (list || []).map(function (o) {
      const m = map[o.status] || map.pending;
      return Object.assign({}, o, {
        statusText: o.statusText || m.text,
        tagCls: m.cls,
      });
    });
  },

  setTab(e) {
    const key = e.currentTarget.dataset.key;
    if (key === this.data.tab) return;
    this.setData({ tab: key });
    this.load();
  },

  /**
   * 点一条通知
   * ---------------------------------------------------------------------------
   * ① 标记这一条已读（不是全部）
   * ② 按 go 字段跳转
   * —— 「已判定」的那条（done=true）没有 go 目标，
   *    点它只是标记已读、原地不动 —— 它是「回顾」，不是「入口」。
   */
  openItem(e) {
    const id = e.currentTarget.dataset.id;
    const item = this.findById(id);
    if (!item) return;

    if (item.unread) {
      const that = this;
      api.post('/api/notifications/read', { ids: [id] }).then(function () {
        that.markReadLocally(id);
      });
    }

    /* 2026-12-07 用户口径：卡片可点，弹一个小窗看完整内容
     *   （列表里正文是一行省略的，长的看不全）。
     *   要跳转的，在小窗里点「去查看」。 */
    this.setData({ detail: item });
  },

  closeDetail() {
    this.setData({ detail: null });
  },

  goDetail() {
    const item = this.data.detail;
    this.setData({ detail: null });
    if (item && item.go) this.navigate(item);
  },

  noop() {},

  /** 动作按钮：去判定 / 查看 / 接受 */
  doAction(e) {
    const id = e.currentTarget.dataset.id;
    const item = this.findById(id);
    if (!item) return;
    if (item.act === 'replyInvite') {
      wx.showModal({
        title: '接受见证席邀请？',
        content: '接受后你会进入这一局的见证席，需要在每个节点参与判定。',
        confirmText: '接受',
        cancelText: '再想想',
        success: (res) => {
          if (res.confirm) this.replyInvite(item, true);
        },
      });
      return;
    }
    this.navigate(item);
  },

  /** 拒绝见证席邀请 */
  declineInvite(e) {
    const id = e.currentTarget.dataset.id;
    const item = this.findById(id);
    if (!item) return;
    this.replyInvite(item, false);
  },

  replyInvite(item, accept) {
    const that = this;
    api.post('/api/witness/respond', {
      flagId: item.flagId,
      accept: accept,
    }).then(function () {
      wx.showToast({ title: accept ? '已接受邀请' : '已拒绝邀请', icon: 'none' });
      that.load();
    });
  },

  /** 跳转 */
  navigate(item) {
    switch (item.go) {
      case 'witness':
        wx.navigateTo({ url: '/pages/witness/index?flagId=' + item.goId });
        break;
      case 'flag':
        wx.navigateTo({ url: '/pages/flag/index?id=' + item.goId });
        break;
      case 'me':
        wx.switchTab({ url: '/pages/me/index' });
        break;
      default:
        break;
    }
  },

  /** 右上角「全部已读」 */
  readAll() {
    const that = this;
    api.post('/api/notifications/read', {}).then(function () {
      wx.showToast({ title: '已全部标记为已读', icon: 'none' });
      /* ⚠️ 角标立刻清掉 —— 不等 load() 回来
       *   （load() 里也会 setCount，但那是异步的，先清一次更跟手） */
      tabBadge.setCount(0);
      that.load();
    });
  },

  /** 左滑删除（demo: R2.30⑥ —— 两步确认：滑出来 → 点删除才真删） */
  dismiss(e) {
    const id = e.currentTarget.dataset.id;
    const that = this;
    wx.showModal({
      title: '删除这条通知？',
      content: '删了就看不到了。',
      confirmText: '删除',
      confirmColor: '#D9403F',
      success: function (res) {
        if (!res.confirm) return;
        api.post('/api/notifications/dismiss', { id: id }).then(function () {
          wx.showToast({ title: '已删除', icon: 'none' });
          that.load();
        });
      },
    });
  },

  /** 在当前列表里找一条 */
  findById(id) {
    const list = this.data.list;
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  },

  /** 本地标记已读（不等接口回来，先把红点消掉） */
  markReadLocally(id) {
    const list = this.data.list.map(function (n) {
      return n.id === id ? Object.assign({}, n, { unread: false }) : n;
    });
    const next = Math.max(0, this.data.unreadCount - 1);
    this.setData({
      list: list,
      unreadCount: next,
    });
    /* ⚠️ 角标要跟着减 —— 不减的话角标会一直停在旧数字 */
    tabBadge.setCount(next);
  },

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goSquare() {
    wx.switchTab({ url: '/pages/square/index' });
  },
});
