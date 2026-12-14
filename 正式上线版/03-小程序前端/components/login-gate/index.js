/**
 * 登录半屏闸门（组件）
 * ---------------------------------------------------------------------------
 * 盖在当前页上，不跳转新页。由 authGate.openLoginGate → selectComponent('#loginGate').open()
 */
const api = require('../../utils/api');
const authGate = require('../../utils/authGate');

Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  data: {
    visible: false,
    agreed: false,
    logging: false,
  },

  methods: {
    open() {
      if (authGate.isLoggedIn()) {
        authGate.resumeAfterLogin();
        return;
      }
      this.setData({ visible: true, logging: false });
    },

    close() {
      this.setData({ visible: false, logging: false });
    },

    noop() {},

    onMask() {
      this.onClose();
    },

    onClose() {
      authGate.clearPending();
      this.close();
      this.triggerEvent('close');
    },

    toggleAgree(e) {
      this.setData({ agreed: !!e.detail.checked });
    },

    goAgreement() {
      wx.navigateTo({ url: '/pages/agreement/index' });
    },

    goPrivacy() {
      wx.navigateTo({ url: '/pages/privacy/index' });
    },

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
          that.close();
          wx.showToast({ title: '已登录', icon: 'none', duration: 1000 });
          that.triggerEvent('success');
          setTimeout(function () {
            authGate.resumeAfterLogin();
          }, 50);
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
  },
});
