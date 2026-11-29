/**
 * 亏了 · 正式上线版 · 我监督的局
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我盯着哪些局」
 *
 * 【结构对齐 demo: PAGES.subs】
 *   ① 「我监督的 Flag」列表
 *   ② 空态
 *
 * 【⚠️ 「取消监督」必须二次确认】
 *   demo 的用户口径：「把右边的按钮改为『取消监督』，
 *   用户点击后，小窗二次确认。」
 *   —— 广场卡片和详情页的眼睛图标是轻量的一下切换（那里没有整行可点），
 *      但这里是列表页、取消是不可逆的，所以必须 wx.showModal 确认。
 *
 * 【数据来源】
 *   GET /api/social/subscribed
 */
const api = require('../../utils/api');

/* 状态 → { 文案, 徽标类, 进度条类 }（demo 的 statusPill） */
const STATUS_MAP = {
  prep: { text: '筹备中', cls: 'tag-outline', bar: 'amber' },
  running: { text: '进行中', cls: 'tag-brand', bar: 'mint' },
  settling: { text: '结算中', cls: 'tag-amber', bar: 'amber' },
  success: { text: '挣了', cls: 'tag-mint', bar: '' },
  failed: { text: '亏了', cls: 'tag-gray', bar: 'rose' },
  cancelled: { text: '已取消', cls: 'tag-gray', bar: '' },
};

Page({
  data: {
    loading: true,
    list: [],
  },

  onLoad() {
    this.load();
  },

  onShow() {
    /* 从广场监督完回来，列表要刷新 */
    if (!this.data.loading) this.load();
  },

  load() {
    const that = this;
    return api.get('/api/social/subscribed').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const list = (res.data.list || []).map(function (f) {
        return that.decorate(f);
      });
      that.setData({ loading: false, list: list });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /** 给一行补上派生字段 */
  decorate(f) {
    const m = STATUS_MAP[f.status] || STATUS_MAP.running;
    const total = f.totalDays || 1;
    return Object.assign({}, f, {
      statusText: m.text,
      pillCls: m.cls,
      barCls: m.bar,
      initial: (f.name || '?').slice(0, 1),
      /* 「12/30 天 · 剩 8 天」 */
      progressText: f.checkedDays + '/' + total + ' 天' + (f.settled ? '' : ' · 剩 ' + f.leftDays + ' 天'),
    });
  },

  /* ---------------- 跳转 ---------------- */

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goSquare() {
    wx.switchTab({ url: '/pages/square/index' });
  },

  /* ---------------- 取消监督 ---------------- */

  doUnsubscribe(e) {
    const id = e.currentTarget.dataset.id;
    const name = e.currentTarget.dataset.name;
    if (!id) return;

    wx.showModal({
      title: '取消监督',
      content: '取消之后，这一局的断卡和结局不再推给你。确定取消？',
      confirmText: '确定取消',
      confirmColor: '#C9302D',
      success: function (r) {
        if (!r.confirm) return;
        api.post('/api/social/flags/' + id + '/watch', { off: true }).then(function () {
          wx.showToast({ title: '已取消监督', icon: 'success' });
          that.reload();
        }).catch(function () {});
      },
    });
  },

  reload() {
    const that = this;
    return api.get('/api/social/subscribed').then(function (res) {
      if (!res || res.code !== 0) return;
      const list = (res.data.list || []).map(function (f) { return that.decorate(f); });
      that.setData({ list: list });
    }).catch(function () {});
  },

  onBack() {
    wx.navigateBack();
  },
});
