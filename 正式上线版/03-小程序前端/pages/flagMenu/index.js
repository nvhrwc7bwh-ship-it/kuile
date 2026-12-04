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
 *
 * 【⚠️ 2026-12-04：分享这一行改成了 open-type="share"】
 *   原来它跳的是 pages/share 那个页面（中间多了一层，没用）——
 *   那一页已经删掉了，现在直接弹微信分享面板。
 *
 *   ⚠️【open-type="share" 只能写在 <button> 上】
 *     所以这一整行必须是 <button> 而不是 <view class="row">。
 *     <button> 自带边框和背景 —— 要靠样式把它「洗」回列表行的样子
 *     （见 index.wxss 的 .fm-share）。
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

  onBack() {
    wx.navigateBack();
  },

  /* ---------------- 微信分享 ---------------- */

  /**
   * 转发给好友 / 群
   * ⚠️ open-type="share" 的按钮要求页面定义这个方法，
   *    不定义的话点了会报「该页面暂未定义分享」。
   * ⚠️ path 指向【目标详情页】——
   *    这一页只是「我的这一局的更多操作」，落到别人手机上没意义。
   */
  onShareAppMessage() {
    return {
      title: '我立了个减肥 Flag，押了押金，来见证我',
      path: '/pages/flag/index?id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
  },
});
