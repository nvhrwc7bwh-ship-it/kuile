/**
 * 亏了 · 正式上线版 · 打卡成功
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「刚才那张卡打卡成功了，我现在的数据是哪些」
 *
 * 【结构对齐 demo: PAGES.checkinDone】
 *   ① 一个大圆勾 + 「打卡成功」+ 连续天数
 *   ② 三格数据（今日体重 / 累计变化 / 打卡天数）
 *   ③ 「刚刚也发了的人」
 *   ④ 「回到首页」
 *
 * 【⚠️ 数据来源】
 *   打卡提交后，后端返回的是刚写入的那条打卡记录。
 *   但这一页要展示的是【整局的当前状态】（累计体重、连续天数、进度），
 *   所以这里重新拉一次 GET /api/flags/:id —— 拿最新的那一版，
 *   而不是用提交接口的返回值拼一个半旧的快照。
 */
const api = require('../../utils/api');

Page({
  data: {
    flagId: '',
    flag: null,
    loading: true,
    changedText: '0.0',
    milestoneText: '',
    others: [],
  },

  onLoad(options) {
    this.setData({ flagId: options.id || '' });
    this.load();
  },

  load() {
    const that = this;
    if (!this.data.flagId) {
      this.setData({ loading: false });
      return;
    }
    return api.get('/api/flags/' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const f = res.data;

      /* 累计变化 = 起始体重 - 当前体重 */
      const start = Number(f.startWeight) || 0;
      const cur = Number(f.curWeight) || 0;
      const changed = (start - cur).toFixed(1);

      that.setData({
        loading: false,
        flag: f,
        changedText: changed,
      });

      that.loadOthers();
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 「刚刚也发了的人」
   * ---------------------------------------------------------------------------
   *   demo 里这块原来写死了三个假数据（阿May 56.1kg / 小美 67.4kg…），
   *   后来改成扫【所有别人的局】挑最近打卡的那几个。
   *   —— 正式版：拉广场列表，按最近打卡时间倒序，取前几个。
   *   —— 没有真实数据就整块不显示（others 为空数组）——
   *      空列表比假数据诚实。
   */
  loadOthers() {
    const that = this;
    return api.get('/api/flags?view=latest&limit=10').then(function (res) {
      if (!res || res.code !== 0) return;
      const list = (res.data.list || []).filter(function (f) {
        /* 排除自己立的那一局 */
        return f.id !== that.data.flagId;
      });

      const others = list.slice(0, 3).map(function (f) {
        return {
          id: f.id,
          name: (f.user && f.user.name) || '有人',
          day: f.checkedDays || 1,
          weight: f.curWeight || '',
        };
      });
      that.setData({ others: others });
    }).catch(function () {
      /* 这一块失败不影响主流程 —— 静默跳过 */
    });
  },

  /* ---------------- 跳转 ---------------- */

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goHome() {
    wx.switchTab({ url: '/pages/index/index' });
  },

  onBack() {
    wx.navigateBack();
  },
});
