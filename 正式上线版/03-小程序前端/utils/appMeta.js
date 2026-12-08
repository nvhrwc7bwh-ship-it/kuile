/**
 * 亏了 · 小程序元信息（版本号等）
 * ---------------------------------------------------------------------------
 * 【怎么改版本】
 *   发版前改 APP_VERSION。正式线上若微信后台已填版本号，
 *   优先显示 getAccountInfoSync().miniProgram.version。
 * ===========================================================================
 */

/** 客户端展示用版本号（开发 / 体验版兜底；正式版可被微信后台版本覆盖） */
const APP_VERSION = '1.0.0';

/**
 * @returns {{ version: string, envLabel: string, versionText: string }}
 *   versionText 给列表右侧用，如「1.0.0」或「1.0.0 · 体验版」
 */
function getVersionInfo() {
  let online = '';
  let env = 'release';
  try {
    const mp = (wx.getAccountInfoSync() || {}).miniProgram || {};
    online = mp.version || '';
    env = mp.envVersion || 'release';
  } catch (e) {
    /* 极老基础库没有该 API —— 忽略 */
  }

  const version = online || APP_VERSION;
  let envLabel = '';
  if (env === 'develop') envLabel = '开发版';
  else if (env === 'trial') envLabel = '体验版';

  return {
    version: version,
    envLabel: envLabel,
    versionText: envLabel ? (version + ' · ' + envLabel) : version,
  };
}

module.exports = {
  APP_VERSION: APP_VERSION,
  getVersionInfo: getVersionInfo,
};
