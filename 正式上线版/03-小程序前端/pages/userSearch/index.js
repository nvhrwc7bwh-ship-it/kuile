/**
 * 亏了 · 正式上线版 · 搜索用户
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我要找一个人」—— 用他的 ID 号或昵称，找到他，看他立的局。
 *
 * 【为什么需要它】
 *   「保存立据图」生成的无码版海报上印着用户的 ID 号，
 *   用户把图发到小红书之后，陌生人看到 ID 就来这儿搜。
 *   —— 没有这个页面，海报上的 ID 就是个死号码。
 *
 * 【数据来源】
 *   GET /api/users/search?q=xxx
 *   后端先按 ID 精确匹配（命中只返一个），没命中再按昵称模糊匹配（最多 20 个）。
 *
 * 【搜索时机】
 *   · 回车（bindconfirm）—— 立刻搜
 *   · 输入停止 500ms —— 自动搜（防抖）
 *   —— 两者都要，不然用户在小红书上照着 ID 一个个敲，敲完还要再点一次搜索。
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

Page({
  data: {
    keyword: '',
    list: [],
    loading: false,
  },

  onLoad() {
    this.timer = null;
  },

  onUnload() {
    if (this.timer) clearTimeout(this.timer);
  },

  /* ---------------- 交互 ---------------- */

  onInput(e) {
    const keyword = e.detail.value;
    this.setData({ keyword: keyword });

    /* ⚠️ 防抖 —— 不防抖的话每敲一个字就发一次请求 */
    if (this.timer) clearTimeout(this.timer);
    const q = keyword.trim();
    if (!q) {
      this.setData({ list: [], loading: false });
      return;
    }
    this.timer = setTimeout(() => {
      this.doSearch();
    }, 500);
  },

  /** 回车 / 点搜索 */
  doSearch() {
    if (this.timer) clearTimeout(this.timer);
    const q = (this.data.keyword || '').trim();
    if (!q) {
      this.setData({ list: [] });
      return;
    }

    const that = this;
    this.setData({ loading: true });

    return api.get('/api/users/search', { q: q }).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false, list: [] });
        return;
      }
      const list = (res.data.list || []).map(function (u) {
        return {
          id: u.id,
          name: u.name || '有人',
          avatar: u.avatar || '',
          /* 头像首字 —— 没有头像图片时用名字的第一个字占位 */
          initial: (u.name || '?').slice(0, 1),
          userCode: u.userCode || '',
          bio: u.bio || '',
        };
      });
      that.setData({ loading: false, list: list });
    }).catch(function () {
      that.setData({ loading: false, list: [] });
    });
  },

  /** 清空输入框（顺手把结果也清掉） */
  clearKeyword() {
    if (this.timer) clearTimeout(this.timer);
    this.setData({ keyword: '', list: [], loading: false });
  },

  /** 点结果 → 进 TA 的主页 */
  goProfile(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/profile/index?id=' + id });
  },

  onBack() {
    nav.safeBack('/pages/square/index');
  },
});
