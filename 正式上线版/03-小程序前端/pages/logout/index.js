/**
 * 亏了 · 正式上线版 · 退出当前账号
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我要退出登录，换个人用」——
 *   把本机的登录身份清掉，回到登录页。
 *
 * 【为什么单独做一个页面，而不是在「我的」页里直接退】
 *   退出是不可逆操作，误触代价大。
 *   单独一页 + 二次确认，用户想退出时会主动点进来 ——
 *   这也保证了「我的」页原有的逻辑一点没被动过。
 *
 * 【退出到底清了什么】
 *   ① 服务器：删掉 session 表里这条 token —— 这台设备不能再用这个身份了
 *   ② 本机：token、用户资料、测试账号编号
 *   ③ 全局：app.globalData 里的 token / user
 *
 * 【⚠️ 不受影响的东西（用户最关心的）】
 *   · 你立过的 FLAG —— 在服务器上，重新登录还在
 *   · 打卡记录 —— 在服务器上，重新登录还在
 *   · 押金 —— 挂在 FLAG 上，不随账号退出而消失
 *   —— 本页面只做「登录态」的事，绝不碰任何业务数据。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');

Page({
  data: {
    /* 退出中 —— 防止重复点击 */
    loggingOut: false,
  },

  /**
   * 点「退出登录」→ 二次确认
   */
  onConfirmLogout() {
    if (this.data.loggingOut) return;
    const that = this;

    wx.showModal({
      title: '退出当前账号',
      content: '退出后需要重新登录，确定退出吗？',
      confirmText: '确定退出',
      confirmColor: '#F0413E',
      cancelText: '再想想',
      success: function (res) {
        if (!res.confirm) return;
        that.doLogout();
      },
    });
  },

  /**
   * 真正执行退出
   * ---------------------------------------------------------------------------
   *   【顺序不能反】
   *     先清本机 token 的话，后端就收不到 token 了（401），
   *     session 表里的那条记录会一直留着 —— 相当于「假退出」。
   *
   *   【后端调失败也要继续清本机】
   *     用户点了退出就是想走。就算网络断了，
   *     本机的 token 也必须清掉 —— 不然用户退不出去，会以为功能坏了。
   */
  doLogout() {
    this.setData({ loggingOut: true });
    const that = this;

    api.logout()
      .catch(function () {
        /* 后端没删成功也照样往下走 —— 用户想退出就得退出去 */
      })
      .then(function () {
        /* ① 清本机存的登录身份 */
        store.remove(store.TOKEN_KEY);
        store.remove(store.USER_KEY);
        /* 测试账号编号也要清 —— 不然下次请求还会带上它，
         *   后端 testAuth 会把身份覆盖成那个测试号。 */
        store.remove(store.TEST_USER_KEY);

        /* ② 清全局数据 */
        const app = getApp();
        if (app && app.globalData) {
          app.globalData.token = '';
          app.globalData.user = null;
        }

        /* ③ 回到登录页
         *   用 reLaunch 而不是 navigateBack ——
         *   reLaunch 会清掉整个页面栈，退完再按返回键不会又回到「我的」。 */
        wx.reLaunch({ url: '/pages/login/index' });
      });
  },

  /**
   * 取消退出 —— 回上一页
   */
  onCancel() {
    wx.navigateBack();
  },
});
