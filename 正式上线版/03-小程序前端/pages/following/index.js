/**
 * 亏了 · 正式上线版 · 我关注的人
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我盯着哪些人」
 *
 * 【结构对齐 demo: PAGES.following】
 *   ① 列表（每行有「已关注」按钮）
 *   ② 一行说明
 *   ③ 空态
 *
 * 【⚠️ 关注 ≠ 监督】
 *   demo 的用户口径（需求规格 R2.12）：
 *   「关注的是【人】—— 他新开的局我会看到。与『监督』不同：
 *    监督盯的是一局的结局通知，关注盯的是一个人。」
 *   —— 所以这一页的说明行和 demo 一样，要说清这个区别。
 *
 * 【数据来源】
 *   GET /api/social/following
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

Page({
  data: {
    loading: true,
    list: [],
  },

  onLoad() {
    this.load();
  },

  onShow() {
    if (!this.data.loading) this.load();
  },

  load() {
    const that = this;
    return api.get('/api/social/following').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const list = (res.data.list || []).map(function (u) {
        return {
          id: u.id,
          name: u.name,
          avatar: u.avatar,
          initial: (u.name || '?').slice(0, 1),
          creditScore: u.creditScore,
          /* 「信用 72 · 良好」 */
          subText: '信用 ' + (u.creditScore || 60) + ' · ' + tierName(u.creditScore),
        };
      });
      that.setData({ loading: false, list: list });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 交互 ---------------- */

  goProfile(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/profile/index?id=' + id });
  },

  goSquare() {
    wx.switchTab({ url: '/pages/square/index' });
  },

  /** 取消关注 —— 点了真的会取消 */
  doUnfollow(e) {
    const id = e.currentTarget.dataset.id;
    const name = e.currentTarget.dataset.name;
    if (!id) return;

    const that = this;
    wx.showModal({
      title: '取消关注',
      content: '取消之后，' + (name || '他') + ' 新开的局你不会再第一时间看到。确定取消？',
      confirmText: '确定取消',
      confirmColor: '#C9302D',
      success: function (r) {
        if (!r.confirm) return;
        api.del('/api/social/follow', { userId: id }).then(function (res) {
          if (res && res.code === 0) {
            wx.showToast({ title: '已取消关注', icon: 'success' });
            that.load();
          }
        }).catch(function () {});
      },
    });
  },

  onBack() {
    nav.safeBack('/pages/square/index');
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 信用分 → 档位名（后端 rules.js 的 creditTierOf 同口径） */
function tierName(score) {
  const s = Number(score) || 0;
  if (s >= 90) return '卓越';
  if (s >= 80) return '优秀';
  if (s >= 70) return '良好';
  if (s >= 60) return '普通';
  return '受限';
}
