/**
 * 亏了 · 正式上线版 · 本地存储工具
 * ---------------------------------------------------------------------------
 * 【小白须知】小程序的本地存储像一个「小抽屉」，关掉小程序再打开，
 *   东西还在（最多 10MB）。我们用它存：
 *     · token（登录身份）
 *     · 用户资料
 *     · 服务器下发的规则参数
 */
const TOKEN_KEY = 'token';
const USER_KEY = 'user';
const CONFIG_KEY = 'config';
/* ---------------------------------------------------------------------------
 * 测试账号编号 —— 内测用
 * ---------------------------------------------------------------------------
 * 选中了某个测试账号后，它的值存在这里；
 * utils/api.js 会在【所有】请求上自动拼上 ?测试账号编号=<这个值>。
 *
 * 上线前删除：这一行常量 + utils/api.js 里的拦截段。
 * ------------------------------------------------------------------------- */
const TEST_USER_KEY = 'testUserId';

function get(key) {
  try {
    return wx.getStorageSync(key);
  } catch (e) {
    return '';
  }
}

function set(key, value) {
  try {
    wx.setStorageSync(key, value);
  } catch (e) {
    console.error('存储失败', key, e);
  }
}

function remove(key) {
  try {
    wx.removeStorageSync(key);
  } catch (e) {
    /* 忽略 */
  }
}

module.exports = {
  get,
  set,
  remove,
  TOKEN_KEY,
  USER_KEY,
  CONFIG_KEY,
  TEST_USER_KEY,
};
