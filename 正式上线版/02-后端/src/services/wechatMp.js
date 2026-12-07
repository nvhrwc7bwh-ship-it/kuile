/**
 * 亏了 · 微信小程序开放接口（access_token / 小程序码）
 * ===========================================================================
 * 【做什么】
 *   ① 拿稳定版 access_token（带进程内缓存，过期前 5 分钟刷新）
 *   ② 调 getwxacodeunlimit：按 scene 生成「扫码进某一页」的小程序码
 *
 * 【为什么要单独抽服务】
 *   登录用的是 jscode2session，不需要 access_token。
 *   小程序码、订阅消息这类「服务端调微信」才要 token ——
 *   集中在这里，免得每个路由自己拼 URL、自己缓存。
 *
 * 【官方文档】
 *   getStableAccessToken:
 *     https://developers.weixin.qq.com/miniprogram/dev/OpenApiDoc/mp-access-token/getStableAccessToken.html
 *   getwxacodeunlimit:
 *     https://developers.weixin.qq.com/miniprogram/dev/OpenApiDoc/qrcode-link/qr-code/getUnlimitedQRCode.html
 * ===========================================================================
 */
const config = require('../config');
const logger = require('../logger');
const { BizError, ERR } = require('../utils');

/** 进程内 token 缓存：{ token, expireAtMs } */
let tokenCache = null;

/**
 * 拿可用的 access_token（稳定版接口，不会互相踢）
 */
async function getAccessToken() {
  if (!config.wechat.appid || !config.wechat.appsecret) {
    throw new BizError(ERR.WECHAT, '服务端未配置微信小程序 AppID/AppSecret');
  }

  const now = Date.now();
  if (tokenCache && tokenCache.expireAtMs > now + 60 * 1000) {
    return tokenCache.token;
  }

  let res;
  try {
    res = await fetch('https://api.weixin.qq.com/cgi-bin/stable_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credential',
        appid: config.wechat.appid,
        secret: config.wechat.appsecret,
      }),
    });
  } catch (e) {
    logger.error('获取微信 access_token 失败（网络）', { err: e.message });
    throw new BizError(ERR.WECHAT, '网络异常，无法向微信申请小程序码');
  }

  const data = await res.json().catch(function () { return null; });
  if (!data || !data.access_token) {
    logger.error('获取微信 access_token 被拒', data || {});
    throw new BizError(
      ERR.WECHAT,
      '微信 access_token 获取失败' + (data && data.errcode ? '（' + data.errcode + '）' : '')
    );
  }

  const ttlSec = Math.max(60, Number(data.expires_in) || 7200);
  tokenCache = {
    token: data.access_token,
    /* 提前 5 分钟过期，避免卡在临界点 */
    expireAtMs: now + (ttlSec - 300) * 1000,
  };
  return tokenCache.token;
}

/**
 * 生成不限制的小程序码（PNG Buffer）
 *
 * @param {object} p
 * @param {string} p.scene   场景值，最长 32 字符（我们放 flagId）
 * @param {string} p.page    落地页，如 'pages/flag/index'（不能以 / 开头）
 * @param {string} [p.envVersion]  release / trial / develop
 * @returns {Promise<Buffer>}
 */
async function getWxaCodeUnlimited(p) {
  const scene = String(p.scene || '');
  if (!scene || scene.length > 32) {
    throw new BizError(ERR.PARAM, '小程序码 scene 无效（1~32 字符）');
  }
  const page = String(p.page || 'pages/flag/index').replace(/^\//, '');
  const envVersion = resolveEnvVersion(p.envVersion);

  const token = await getAccessToken();
  const url = 'https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token='
    + encodeURIComponent(token);

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scene: scene,
        page: page,
        check_path: false,
        env_version: envVersion,
        width: 430,
        auto_color: false,
        line_color: { r: 28, g: 22, b: 19 },
        is_hyaline: false,
      }),
    });
  } catch (e) {
    logger.error('生成小程序码失败（网络）', { err: e.message, scene });
    throw new BizError(ERR.WECHAT, '网络异常，生成小程序码失败');
  }

  const buf = Buffer.from(await res.arrayBuffer());

  /* 微信失败时返回 JSON（Content-Type 可能仍是 application/json，
   * 也可能是 image/jpeg 却以 { 开头）。用文件头判断。 */
  const head = buf.slice(0, 1).toString('utf8');
  if (head === '{' || head === '[') {
    let err = null;
    try { err = JSON.parse(buf.toString('utf8')); } catch (_) { err = null; }
    logger.error('生成小程序码被拒', err || { raw: buf.toString('utf8').slice(0, 200) });
    /* access_token 失效 → 清缓存，下次重拿 */
    if (err && (err.errcode === 40001 || err.errcode === 42001)) {
      tokenCache = null;
    }
    throw new BizError(
      ERR.WECHAT,
      '生成小程序码失败' + (err && err.errcode ? '（' + err.errcode + '）' : '')
    );
  }

  return buf;
}

/**
 * 小程序码要打开的版本
 *   显式传入 > .env 的 WXACODE_ENV_VERSION > 生产 release / 其它 trial
 */
function resolveEnvVersion(explicit) {
  const ok = ['release', 'trial', 'develop'];
  const v = String(explicit || config.wechat.wxacodeEnv || '').toLowerCase();
  if (ok.indexOf(v) >= 0) return v;
  return config.env === 'production' ? 'release' : 'trial';
}

/** 测试用：清掉 token 缓存 */
function _clearTokenCacheForTest() {
  tokenCache = null;
}

module.exports = {
  getAccessToken,
  getWxaCodeUnlimited,
  resolveEnvVersion,
  _clearTokenCacheForTest,
};
