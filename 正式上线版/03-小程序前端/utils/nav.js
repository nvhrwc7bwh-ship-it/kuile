/**
 * 亏了 · 正式上线版 · 页面返回兜底
 * ===========================================================================
 * 【为什么需要】
 *   自定义导航栏页普遍写 wx.navigateBack()。
 *   但从分享卡片 / 小程序码 / 支付后 进来时，页面栈经常只剩当前页 ——
 *   navigateBack 会静默失败，左上角和左滑都像「卡死」。
 *
 * 【用法】
 *   const nav = require('../../utils/nav');
 *   onBack() { nav.safeBack(); }
 *   onBack() { nav.safeBack('/pages/me/index'); }           // tab 兜底
 *   onBack() { nav.safeBack('/pages/witness/index'); }      // 非 tab → redirectTo
 * ===========================================================================
 */

const HOME = '/pages/index/index';

const TAB_PAGES = {
  '/pages/index/index': 1,
  '/pages/square/index': 1,
  '/pages/notifs/index': 1,
  '/pages/me/index': 1,
};

function isTab(url) {
  if (!url) return false;
  const path = String(url).split('?')[0];
  return !!TAB_PAGES[path];
}

/**
 * 优先退上一页；失败则去兜底页
 * @param {string} [fallback] tabBar 用 switchTab，其它用 redirectTo；默认首页
 */
function safeBack(fallback) {
  const dest = fallback || HOME;
  wx.navigateBack({
    fail: function () {
      if (isTab(dest)) {
        wx.switchTab({
          url: dest,
          fail: function () {
            wx.reLaunch({ url: HOME });
          },
        });
      } else {
        wx.redirectTo({
          url: dest,
          fail: function () {
            wx.reLaunch({ url: HOME });
          },
        });
      }
    },
  });
}

/**
 * 强制回首页（支付成功、邀请落地「去首页」等）
 * 用 reLaunch：避免 requestPayment 后 switchTab 静默失败
 */
function goHome() {
  wx.reLaunch({ url: HOME });
}

module.exports = {
  safeBack,
  goHome,
  HOME,
};
