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
 *   两栏互斥（2026-12-08）：
 *     · 进展 —— 普通进展（含已判定灰态）；不叫「全部」，避免误以为含判定·邀请
 *     · 判定·邀请 —— 待判定 / 邀请 / 异议进展（后端现算，见 notificationService）
 *   这一页【不要】自己按 type 过滤 —— 会和后端对不上。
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

/* 左滑露出删除按钮的宽度（与 tokens .swipe-del width 152rpx 对齐，按 750 设计稿换 px） */
function swipeDelPx() {
  try {
    const w = wx.getSystemInfoSync().windowWidth || 375;
    return Math.round(152 * w / 750);
  } catch (e) {
    return 76;
  }
}

Page({
  data: {
    tab: 'all',
    tabs: [
      { key: 'all', label: '进展', n: 0 },
      { key: 'action', label: '判定·邀请', n: 0 },
    ],
    list: [],
    detail: null,
    objections: [],
    unreadCount: 0,
    loading: true,
    guest: false,
  },

  /* 触摸滑动状态（不进 data，避免每帧 setData） */
  _swipe: null,

  onShow() {
    tabBadge.syncTabBar(2);
    const authGate = require('../../utils/authGate');
    if (!authGate.isLoggedIn()) {
      this.setData({
        loading: false,
        guest: true,
        list: [],
        unreadCount: 0,
        tabs: [
          { key: 'all', label: '进展', n: 0 },
          { key: 'action', label: '判定·邀请', n: 0 },
        ],
      });
      return;
    }
    this.setData({ guest: false });
    this.load();
  },

  onPullDownRefresh() {
    const authGate = require('../../utils/authGate');
    if (!authGate.isLoggedIn()) {
      wx.stopPullDownRefresh();
      return;
    }
    this.load().then(function () { wx.stopPullDownRefresh(); });
  },

  goLogin() {
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      that.setData({ guest: false });
      that.load();
    });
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

      /* 分栏未读互斥；tabBar 用两栏之和 */
      const unreadAll = d.unreadCount || 0;
      const unreadAction = d.actionUnreadCount || 0;
      const unreadTotal = d.unreadTotal != null
        ? Number(d.unreadTotal) || 0
        : (unreadAll + unreadAction);

      that.setData({
        tabs: [
          { key: 'all', label: '进展', n: unreadAll },
          { key: 'action', label: '判定·邀请', n: unreadAction },
        ],
        unreadCount: unreadTotal,
        /* 当前栏的列表 —— 后端已按时间倒序排好 */
        list: that.decorate(that.data.tab === 'action' ? action : all),
        objections: that.decorateObjections(d.objections || []),
        loading: false,
      });

      /* tabBar 角标 = 两栏未读之和 */
      tabBadge.setCount(unreadTotal);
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
        swipeX: 0,
        swipeDrag: false,
        swipeOut: false,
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
    /* 刚滑过则不当点击 */
    if (this._blockTapUntil && Date.now() < this._blockTapUntil) return;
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

  /* ---------------- 左滑跟手 + 过阈值直接删除 ---------------- */

  onSwipeStart(e) {
    const t = e.touches && e.touches[0];
    if (!t) return;
    const id = e.currentTarget.dataset.id;
    const index = e.currentTarget.dataset.index;
    /* 其它行复位 */
    this.resetOtherSwipes(id);
    this._swipe = {
      id: id,
      index: index,
      x0: t.clientX,
      y0: t.clientY,
      moved: false,
      horizontal: null,
    };
  },

  onSwipeMove(e) {
    const s = this._swipe;
    const t = e.touches && e.touches[0];
    if (!s || !t) return;
    const dx = t.clientX - s.x0;
    const dy = t.clientY - s.y0;
    if (s.horizontal == null) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      s.horizontal = Math.abs(dx) > Math.abs(dy);
      if (!s.horizontal) {
        this._swipe = null;
        return;
      }
    }
    if (!s.horizontal) return;
    s.moved = true;
    /* 只允许左滑；跟手位移 */
    const x = Math.min(0, Math.max(dx, -swipeDelPx() * 1.6));
    const key = 'list[' + s.index + ']';
    this.setData({
      [key + '.swipeX']: x,
      [key + '.swipeDrag']: true,
    });
  },

  onSwipeEnd(e) {
    const s = this._swipe;
    this._swipe = null;
    if (!s) return;
    const idx = s.index;
    const id = s.id;
    const item = this.data.list[idx];
    if (!item || item.id !== id) return;

    if (!s.horizontal || !s.moved) {
      this.setSwipeX(idx, 0, false);
      return;
    }

    this._blockTapUntil = Date.now() + 280;

    const t = (e.changedTouches && e.changedTouches[0]) || null;
    const dx = t ? (t.clientX - s.x0) : (item.swipeX || 0);
    const threshold = -swipeDelPx() * 0.45;

    if (dx < threshold) {
      /* 滑出屏幕再删除 */
      let winW = 375;
      try { winW = wx.getSystemInfoSync().windowWidth || 375; } catch (err) {}
      this.setData({
        ['list[' + idx + '].swipeDrag']: false,
        ['list[' + idx + '].swipeOut']: true,
        ['list[' + idx + '].swipeX']: -winW,
      });
      const that = this;
      setTimeout(function () {
        that.dismissNow(id);
      }, 220);
      return;
    }

    /* 未过阈值：弹回 */
    this.setSwipeX(idx, 0, false);
  },

  setSwipeX(index, x, drag) {
    this.setData({
      ['list[' + index + '].swipeX']: x,
      ['list[' + index + '].swipeDrag']: !!drag,
      ['list[' + index + '].swipeOut']: false,
    });
  },

  resetOtherSwipes(exceptId) {
    const list = this.data.list;
    const patch = {};
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.id === exceptId) continue;
      if (n.swipeX || n.swipeDrag || n.swipeOut) {
        changed = true;
        patch['list[' + i + '].swipeX'] = 0;
        patch['list[' + i + '].swipeDrag'] = false;
        patch['list[' + i + '].swipeOut'] = false;
      }
    }
    if (changed) this.setData(patch);
  },

  /** 立刻删除（先本地移除，再请求；失败则刷新回来） */
  dismissNow(id) {
    if (!id || this._dismissing === id) return;
    const that = this;
    const item = this.findById(id);
    const list = this.data.list.filter(function (n) { return n.id !== id; });
    let unreadCount = this.data.unreadCount;
    if (item && item.unread) {
      unreadCount = Math.max(0, unreadCount - 1);
      tabBadge.setCount(unreadCount);
    }
    this.setData({ list: list, unreadCount: unreadCount });
    this._dismissing = id;
    api.post('/api/notifications/dismiss', { id: id }, { quiet: true }).then(function () {
      that._dismissing = null;
    }).catch(function () {
      that._dismissing = null;
      that.load();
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
