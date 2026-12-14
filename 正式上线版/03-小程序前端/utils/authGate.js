/**
 * 亏了 · 登录闸门（围观友好）
 * ===========================================================================
 * demo 口径：登录是「动作的门槛」，不是「内容的门槛」。
 *   · 浏览首页 / 广场 / 通知 / 我的 / 目标详情 / 用户主页 —— 不强制登录
 *   · 点赞、留言、立 Flag、关注、监督、异议等实质性动作 —— 弹半屏登录
 *
 * 半屏：components/login-gate（盖在当前页，不 navigateTo）
 * 各页需放：<k-login-gate id="loginGate" />
 * ===========================================================================
 */
const store = require('./store');

/** 登录成功后要继续的回调（只保留最新一次） */
let _pendingOk = null;

/** 防止连点 / 401 连弹 */
let _opening = false;
let _lastOpenAt = 0;

function isLoggedIn() {
  const t = store.get(store.TOKEN_KEY) || store.get('token');
  return !!(t && String(t).length);
}

/**
 * 需要登录才继续
 * @param {Function} [onOk] 已登录或登录成功后的回调
 * @returns {boolean} true=已登录可继续；false=已弹出登录半屏
 */
function requireLogin(onOk) {
  if (isLoggedIn()) {
    if (typeof onOk === 'function') onOk();
    return true;
  }
  _pendingOk = typeof onOk === 'function' ? onOk : null;
  openLoginGate();
  return false;
}

/**
 * 打开登录半屏（当前页组件，不跳页）
 */
function openLoginGate() {
  const now = Date.now();
  if (_opening && now - _lastOpenAt < 800) return;
  if (now - _lastOpenAt < 600) return;
  _opening = true;
  _lastOpenAt = now;

  try {
    const pages = getCurrentPages();
    const cur = pages[pages.length - 1];
    if (cur && typeof cur.selectComponent === 'function') {
      const gate = cur.selectComponent('#loginGate');
      if (gate && typeof gate.open === 'function') {
        gate.open();
        _opening = false;
        return;
      }
    }
  } catch (e) { /* ignore */ }

  _opening = false;
  wx.showToast({ title: '请先登录', icon: 'none' });
}

/**
 * 登录半屏成功后调用：执行挂起的动作
 */
function resumeAfterLogin() {
  const fn = _pendingOk;
  _pendingOk = null;
  if (typeof fn === 'function') {
    try { fn(); } catch (e) { /* ignore */ }
  }
}

function clearPending() {
  _pendingOk = null;
}

/**
 * 401 统一入口：清登录态，温柔弹半屏（禁止 reLaunch 首页死循环）
 */
function onUnauthorized() {
  try {
    store.remove(store.TOKEN_KEY);
    store.remove('token');
    store.remove(store.USER_KEY);
    store.remove('user');
  } catch (e) { /* ignore */ }
  try {
    const app = getApp();
    if (app && app.globalData) {
      app.globalData.token = '';
      app.globalData.user = null;
    }
  } catch (e2) { /* ignore */ }
  openLoginGate();
}

module.exports = {
  isLoggedIn,
  requireLogin,
  openLoginGate,
  resumeAfterLogin,
  clearPending,
  onUnauthorized,
};
