/**
 * 亏了 · 正式上线版 · 我的 Flag 菜单
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我这一局的『更多』里有什么」
 *
 * 【结构】
 *   ① 导航栏
 *   ② 两行：「立据」凭证 / 分享
 *   ③ 一条说明
 *
 * 【⚠️ 没有「打卡历史」】
 *   详情页已有日历，菜单里不再重复。
 *
 * 【⚠️ 这一页没有「取消这个 Flag」】
 *   demo 的用户口径（2026-11-24 Part II⑦）明确删掉了这个入口。
 *
 * 【⚠️ 分享这一行改成了 open-type="share"】
 *   直接弹微信分享面板；只能写在 <button> 上。
 */
const nav = require('../../utils/nav');

Page({
  data: {
    flagId: '',
  },

  onLoad(options) {
    this.setData({ flagId: (options && options.id) || '' });
  },

  /* ---------------- 跳转 ---------------- */

  goCredDetail() {
    wx.navigateTo({
      url: '/pages/credDetail/index?id=' + this.data.flagId,
    });
  },

  onBack() {
    nav.safeBack();
  },

  /* ---------------- 微信分享 ---------------- */

  /**
   * 转发给好友 / 群
   * path 指向目标详情页 —— 这一页只是操作菜单，落到别人手机上没意义。
   */
  onShareAppMessage() {
    return {
      title: '我立了个减肥 Flag，押了押金，来见证我',
      path: '/pages/flag/index?id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
  },
});
