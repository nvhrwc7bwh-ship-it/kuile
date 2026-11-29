/**
 * 亏了 · 正式上线版 · 我的 Flag 菜单
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我这一局的『更多』里有什么」
 *
 * 【结构对齐 demo: PAGES.flagMenu】
 *   ① 导航栏
 *   ② 三行：打卡历史 / 「立据」凭证 / 分享
 *   ③ 一条说明
 *
 * 【⚠️ 这一页没有「取消这个 Flag」】
 *   demo 的用户口径（2026-11-24 Part II⑦）明确删掉了这个入口：
 *   「删除目标详情右上角『・・・』菜单中的『取消 Flag』选项，该选项不再保留。」
 *   —— 产品里不再有「主动取消」这条路，所以这里不写、也不放占位。
 */
Page({
  data: {
    flagId: '',
  },

  onLoad(options) {
    this.setData({ flagId: (options && options.id) || '' });
  },

  /* ---------------- 跳转 ---------------- */

  goCheckinLog() {
    wx.navigateTo({
      url: '/pages/checkinLog/index?id=' + this.data.flagId,
    });
  },

  goCredDetail() {
    wx.navigateTo({
      url: '/pages/credDetail/index?id=' + this.data.flagId,
    });
  },

  goShare() {
    wx.navigateTo({
      url: '/pages/share/index?id=' + this.data.flagId,
    });
  },

  onBack() {
    wx.navigateBack();
  },
});
