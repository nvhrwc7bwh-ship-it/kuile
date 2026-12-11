/**
 * 亏了 · 正式上线版 · 启动页
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「亏了」是什么 —— 大字品牌 + 一句提问 + 两行说明。
 *   它是整个小程序的第 0 屏，也是唯一一处可以放「产品定位」的地方。
 *
 * 【结构】
 *   大字 logo「亏了」/ 一句提问 / 两行说明 / 底部免责声明
 *   （无「开始」按钮：停留片刻后自动进登录或首页）
 *
 * 【流程】
 *   展示约 2 秒 → 已登录去首页，未登录去登录页。
 */
const store = require('../../utils/store');

/** 品牌页停留时长（毫秒）—— 够读完提问和两行说明 */
const HOLD_MS = 2000;

Page({
  data: {
    logged: false,
  },

  _timer: null,

  onLoad() {
    const token = store.get('token');
    this.setData({ logged: !!(token && token.length) });
    this._timer = setTimeout(() => {
      this._goNext();
    }, HOLD_MS);
  },

  onUnload() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  },

  /**
   * 自动跳转
   *   已登录 → 首页（reLaunch，清掉启动页）
   *   没登录 → 登录页
   *
   * ⚠️【为什么用 reLaunch】
   *   登录成功后登录页会 reLaunch 到首页 —— 整栈清空。
   *   这里统一 reLaunch：栈里永远只有当前页，避免返回又回到启动页。
   */
  _goNext() {
    this._timer = null;
    if (this.data.logged) {
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    wx.reLaunch({ url: '/pages/login/index' });
  },
});
