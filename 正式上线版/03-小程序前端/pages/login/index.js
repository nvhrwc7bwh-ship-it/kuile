/**
 * 亏了 · 正式上线版 · 登录
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「怎么进来」—— 点一下微信登录即可。
 *
 * 【协议勾选是强制的】
 *   没勾就是灰的、点不动。这是合规要求（首次使用需明示同意隐私政策）。
 *
 * 【结构对齐 demo: PAGES.login】
 *   装饰弧线 / 柴犬头像 + 大字「亏了」/ 登录卡片 / 先吃瓜围观 / 底部协议链接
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

  /* ---------------- 微信登录 ---------------- */

  /**
   * 微信一键登录
   *   → api.login() 内部调 wx.login 拿 code → 发给服务器换 token
   *   → 成功后进首页（reLaunch，清掉登录页）
   *
   * ⚠️【为什么不传昵称头像】
   *   微信从 2021 年起不再允许小程序直接读取昵称头像 ——
   *   必须用户主动点 open-type="chooseAvatar" 按钮
   *   或在 type="nickname" 输入框里点「使用微信昵称」气泡才能拿到。
   *   现在改成：登录页只有一个按钮，一键进；
   *   昵称头像不在本页管，用户自己在「我的」页改。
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
   */
  goGuest() {
    wx.reLaunch({ url: '/pages/square/index' });
  },
});
