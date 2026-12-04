/**
 * 亏了 · 正式上线版 · 启动页
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「亏了」是什么 —— 一句话说明 + 一个「开始」按钮。
 *   它是整个小程序的第 0 屏，也是唯一一处可以放「产品定位」的地方。
 *
 * 【结构对齐 demo: PAGES.splash】
 *   大字 logo「亏了」/ 一句提问 / 两行说明 / 开始按钮 / 底部免责声明
 *
 * 【流程】
 *   点「开始」→ 去登录页（已登录则直接去首页）。
 *   为什么不是自动跳？demo 是手动点的 —— 让人先看清「这是什么」。
 *
 * 【⚠️ 注意】
 *   这个页面【不自动跳转】，避免用户还没看完说明就被弹走。
 *   但如果用户是从别的页面 reLaunch 进来的（不是首次进入），
 *   就不该再看到它 —— 所以启动时先看有没有登录态。
 */
const store = require('../../utils/store');

Page({
  data: {
    /* 是否已经登录 —— 决定「开始」跳哪里 */
    logged: false,
  },

  onLoad() {
    const token = store.get('token');
    this.setData({ logged: !!(token && token.length) });
  },

  /**
   * 点「开始」
   *   已登录 → 首页（reLaunch，清掉启动页）
   *   没登录 → 登录页
   *
   * ⚠️【为什么用 reLaunch 而不是 navigateTo】
   *   登录成功后登录页会 reLaunch 到首页 —— 这会把整个页面栈清空。
   *   如果这里用 navigateTo，登录页在栈里，
   *   登录成功再 reLaunch 之后，虽然最终也是干净的栈，
   *   但用户在登录页点返回会先回到启动页（多按一次才退出）——
   *   体验上很别扭。
   *   统一用 reLaunch：栈里永远只有当前页。
   */
  onStart() {
    if (this.data.logged) {
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    wx.reLaunch({ url: '/pages/login/index' });
  },
});
