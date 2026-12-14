/**
 * 亏了 · 正式上线版 · 监督席记录卡
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我围观过的那些局，能拿出来说成什么」
 *
 * 【结构对齐 demo: PAGES.supervisorCard】
 *   ① 一张橙色的监督席卡（三格：围观天数 / 互动次数 / 留言数）
 *   ② 「这张卡的特点」三行说明
 *   ③ 分享出去
 *
 * 【数据来源】
 *   GET /api/me/supervisor-card
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

Page({
  data: {
    loading: true,
    card: null,
    showRule: false,
  },

  onLoad() {
    this.load();
  },

  load() {
    const that = this;
    return api.get('/api/me/supervisor-card').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data;
      that.setData({
        loading: false,
        card: {
          title: d.title,
          sub: d.sub,
          stats: d.stats || [],
        },
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 交互 ---------------- */

  showRule() {
    this.setData({ showRule: true });
  },

  closeRule() {
    this.setData({ showRule: false });
  },

  noop() {},

  /* ---------------- 微信分享 ---------------- */

  onShareAppMessage() {
    return {
      title: this.data.card ? this.data.card.title : '我在「亏了」围观过一些 Flag',
      path: '/pages/square/index',
    };
  },

  onShareTimeline() {
    return {
      title: this.data.card ? this.data.card.title : '我在「亏了」围观过一些 Flag',
      query: '',
    };
  },

  onBack() {
    nav.safeBack();
  },
});
