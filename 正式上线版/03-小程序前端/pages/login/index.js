/**
 * 亏了 · 正式上线版 · 登录
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「怎么进来」—— 只有一件事：让用户点一下微信登录。
 *
 * 【⚠️【A 方案】只做微信登录，不做手机号验证码】
 *   demo 有两种登录方式：微信一键登录 + 手机号+验证码。
 *   小程序端只做微信这一种，原因：
 *     ① 小程序拿不到短信验证码能力 —— 需要腾讯云短信服务 +
 *        号码认证，提审还要额外资质
 *     ② demo 里手机号表单是写死的假数据（13800006688 / 886611）
 *     ③ 后端 POST /api/auth/login 本来就是 wx.login 换 token ——
 *        【静默登录，用户无感】，根本不需要一个「登录页」
 *   所以手机号那一栏改成「更多登录方式」说明文案，不做表单。
 *
 * 【协议勾选是强制的】
 *   demo 的两个登录按钮都被协议勾选 gate 住 —— 没勾就是灰的、点不动。
 *   这是合规要求（首次使用需明示同意隐私政策），必须保留。
 *
 * 【结构对齐 demo: PAGES.login】
 *   装饰弧线 / 柴犬头像 + 大字「亏了」/ 登录方式分段 / 登录卡片 / 先吃瓜围观 / 底部协议链接
 */
const api = require('../../utils/api');
const store = require('../../utils/store');

Page({
  data: {
    /* 协议是否已勾选 —— 决定登录按钮能不能点 */
    agreed: false,
    /* 正在登录中 —— 防止重复点击 */
    logging: false,
  },

  onLoad() {
    /* 已经登录过就不用再登一次 */
    const token = store.get('token');
    if (token && token.length) {
      wx.reLaunch({ url: '/pages/index/index' });
    }
  },

  /* ---------------- 协议勾选 ---------------- */

  toggleAgree(e) {
    this.setData({ agreed: !!e.detail.checked });
  },

  /** 点协议链接 → 跳协议页（回来后勾选状态不变） */
  goAgreement() {
    wx.navigateTo({ url: '/pages/agreement/index' });
  },

  goPrivacy() {
    wx.navigateTo({ url: '/pages/privacy/index' });
  },

  /* ---------------- 登录 ---------------- */

  /**
   * 微信一键登录
   *   → api.login() 内部调 wx.login 拿 code → 发给服务器换 token
   *   → 成功后进首页（reLaunch，清掉登录页）
   */
  onLogin() {
    if (!this.data.agreed) {
      wx.showToast({ title: '请先阅读并同意协议', icon: 'none' });
      return;
    }
    if (this.data.logging) return;
    this.setData({ logging: true });

    const that = this;
    api.login()
      .then(function (res) {
        if (!res || res.code !== 0) {
          throw new Error((res && res.msg) || '登录失败');
        }
        wx.reLaunch({ url: '/pages/index/index' });
      })
      .catch(function (err) {
        that.setData({ logging: false });
        wx.showToast({
          title: (err && err.message) || '登录失败，请重试',
          icon: 'none',
          duration: 2200,
        });
      });
  },

  /**
   * 「先吃瓜围观」
   *   不登录也能看广场 —— 这是拉新入口，不能挡着。
   *   游客态：后端所有接口都是 optionalAuth，不带 token 也能读公开数据。
   */
  goGuest() {
    wx.reLaunch({ url: '/pages/square/index' });
  },
});
