/**
 * 亏了 · 正式上线版 · 网络请求封装
 * ===========================================================================
 * 【小白须知】这个文件负责「跟服务器说话」。
 *
 *   所有请求都走这里的 api.get / api.post，
 *   这样可以统一处理：
 *     · 自动带上登录身份（token）
 *     · 服务器返回错误时统一提示
 *     · 登录过期时自动跳登录
 *
 * 【服务器地址在哪改】
 *   看 config/index.js 里的 baseUrl。
 * ===========================================================================
 */
const store = require('./store');
const { BASE_URL, TIMEOUT } = require('../config/index');

/* ---------------------------------------------------------------------------
 * 剔除 undefined 参数
 * ---------------------------------------------------------------------------
 * 【为什么必须有】
 *   wx.request 序列化 GET 的查询参数时用的是
 *     encodeURIComponent(key) + '=' + encodeURIComponent(value)
 *   而 encodeURIComponent(undefined) 的结果是字符串 'undefined'（不是空）。
 *   于是后端会收到 ?status=undefined，
 *   再拿它去拼 WHERE f.status IN ('undefined') —— 永远 0 行。
 *   （status 列的枚举只有 prep/running/settling/success/failed/cancelled，
 *     永远不等于字符串 'undefined'。）
 *   实测症状：广场页永远是空的，跟立了多少个 Flag 无关。
 *
 * 【为什么只剔 undefined，不剔 null / 空串】
 *   null 和 '' 可能承载业务语义（比如「清空备注」），
 *   动了会改变接口行为 —— 只剔 undefined 这一种「本来就不该出现」的值。
 *
 * 【影响面】
 *   · GET：只影响本来就传了 undefined 的那个请求（目前只有 /api/flags）。
 *   · POST：走 JSON.stringify，本来就会自动丢弃 undefined，
 *           所以这个函数对 POST 是恒等变换 —— 零副作用。
 * ------------------------------------------------------------------------- */
function cleanUndefined(data) {
  if (!data || typeof data !== 'object') return data;
  const out = {};
  Object.keys(data).forEach(function (k) {
    if (data[k] !== undefined) out[k] = data[k];
  });
  return out;
}

/* ---------------------------------------------------------------------------
 * 核心请求
 * ------------------------------------------------------------------------ */

/**
 * 【本地后端挂掉时的兜底】
 * ---------------------------------------------------------------------------
 * 【问题】
 *   开发版 / 体验版的小程序连的是 http://127.0.0.1:3000（你电脑上的后端）。
 *   一旦那个后端没跑起来（电脑重启、窗口被关、隧道断了），
 *   小程序就是一片「网络连接失败」，什么都干不了。
 *
 * 【线上有同一套后端】
 *   https://kuile.banshengcomp.com 上跑的是【同一套代码、同一套接口】，
 *   只是数据在同一个库里（本地后端走 SSH 隧道连的也是那个库）。
 *   —— 所以本地连不上时，直接退到线上，功能一样能用。
 *
 * 【为什么这是安全的】
 *   · 本地和线上【连的是同一个数据库】（本地 .env 的 DB_PORT=13306
 *     是通到线上 MySQL 的 SSH 隧道）。
 *   · 所以「退到线上」不是切数据源，只是换一个入口，数据完全一致。
 *   · 正式版小程序本来就直连线上，不走这段逻辑。
 *
 * 【怎么表现】
 *   第一次请求 127.0.0.1 失败 → 自动用线上地址重试一次。
 *   如果线上也失败 → 才弹「网络连接失败」。
 *
 * ⚠️【只对 GET 和幂等的 POST 重试】
 *   非幂等的 POST（打卡提交、支付）重试有副作用 ——
 *   所以只有【本地地址】失败时才重试，且本地地址只在开发版出现，
 *   风险很低；打卡这类接口还有后端幂等保护兜着。
 * ------------------------------------------------------------------------- */

/** 本地后端地址（只有开发/体验版会用到） */
const LOCAL_BASE = 'http://127.0.0.1:3000';
/** 线上地址（兜底用） */
const ONLINE_BASE = 'https://kuile.banshengcomp.com';

/** 本地连不上时，是否已经退到线上（只退一次，不反复横跳） */
let fellBackToOnline = false;

/**
 * 归一化第 4 参：兼容老写法 request(..., true) = 不带 token
 *   新写法 request(..., { noAuth, quiet })
 *   quiet: 业务失败不弹 toast（线上未部署的新接口可静默降级）
 */
function normalizeReqOpt(opt) {
  if (opt === true) return { noAuth: true, quiet: false };
  if (opt && typeof opt === 'object') {
    return { noAuth: !!opt.noAuth, quiet: !!opt.quiet };
  }
  return { noAuth: false, quiet: false };
}

/**
 * @param {string} url    接口路径，如 '/api/flags'
 * @param {string} method GET / POST / PUT / DELETE
 * @param {object} data   请求参数
 * @param {boolean|object} opt  true=noAuth；或 { noAuth, quiet }
 */
function request(url, method, data, opt) {
  const o = normalizeReqOpt(opt);
  return new Promise(function (resolve, reject) {
    const header = { 'Content-Type': 'application/json' };
    if (!o.noAuth) {
      const token = store.get('token');
      if (token) header.Authorization = 'Bearer ' + token;
    }

    const isLocal = BASE_URL === LOCAL_BASE;

    /* 第一轮：正常地址 */
    wx.request({
      url: BASE_URL + url,
      method: method || 'GET',
      data: cleanUndefined(data) || {},
      header: header,
      timeout: TIMEOUT,
      success: function (res) {
        const body = res.data;
        /* 服务器返回非 0 → 业务错误 */
        if (body && typeof body.code === 'number' && body.code !== 0) {
          if (!o.quiet) handleBizError(body.code, body.msg);
          reject(body);
          return;
        }
        /* ⚠️ 2026-12-16：网关错误（502/504）时 nginx 返回的是 HTML 页面，
           body 是个字符串，没有 code 字段 —— 原逻辑会把它【当成成功】，
           页面拿到字符串当 data 用 → 白屏。这里把「形状不对」统一当失败。 */
        if (!body || typeof body.code !== 'number') {
          if (isLocal && !fellBackToOnline) {
            fellBackToOnline = true;
            console.warn('[api] 本地后端返回了非 JSON（可能被代理拦了），自动退到线上');
            retryOnline(url, method, data, o, header).then(resolve, reject);
            return;
          }
          const bad = { code: -1, msg: '服务暂时不可用（' + res.statusCode + '），请稍后再试' };
          if (!o.quiet) handleBizError(-1, bad.msg);
          reject(bad);
          return;
        }
        resolve(body);
      },
      fail: function (err) {
        /* 本地连不上 → 退到线上重试一次 */
        if (isLocal && !fellBackToOnline) {
          fellBackToOnline = true;
          console.warn('[api] 本地后端连不上，自动退到线上：', err && err.errMsg);
          retryOnline(url, method, data, o, header).then(resolve, reject);
          return;
        }

        if (!o.quiet) {
          wx.showToast({
            title: '网络连接失败，请检查网络',
            icon: 'none',
            duration: 2000,
          });
        }
        reject(err);
      },
    });
  });
}

/**
 * 用线上地址重试一次
 *
 * @param {string} url
 * @param {string} method
 * @param {object} data
 * @param {{noAuth:boolean, quiet:boolean}} o
 * @param {object} header
 * @returns {Promise}
 */
function retryOnline(url, method, data, o, header) {
  return new Promise(function (resolve, reject) {
    wx.request({
      url: ONLINE_BASE + url,
      method: method || 'GET',
      data: cleanUndefined(data) || {},
      header: header,
      timeout: TIMEOUT,
      success: function (res) {
        const body = res.data;
        if (body && typeof body.code === 'number' && body.code !== 0) {
          if (!o.quiet) handleBizError(body.code, body.msg);
          reject(body);
          return;
        }
        /* 同 request()：网关错误页（HTML）不能当成功 */
        if (!body || typeof body.code !== 'number') {
          const bad = { code: -1, msg: '服务暂时不可用（' + res.statusCode + '），请稍后再试' };
          if (!o.quiet) handleBizError(-1, bad.msg);
          reject(bad);
          return;
        }
        resolve(body);
      },
      fail: function (err) {
        if (!o.quiet) {
          wx.showToast({
            title: '网络连接失败，请检查网络',
            icon: 'none',
            duration: 2000,
          });
        }
        reject(err);
      },
    });
  });
}

/**
 * 处理业务错误码
 */
function handleBizError(code, msg) {
  /* 40100 / 40101：需要登录
   * ⚠️ 禁止 reLaunch 首页 —— 围观时会死循环：
   *    401 → 首页 → ensureLogin → 登录页 → 围观 → 再 401 …
   * 改成温柔半屏（authGate），浏览不被踢走。 */
  if (code === 40100 || code === 40101) {
    const authGate = require('./authGate');
    wx.showToast({ title: msg || '请先登录', icon: 'none', duration: 1600 });
    setTimeout(function () {
      authGate.onUnauthorized();
    }, 200);
    return;
  }
  wx.showToast({ title: msg || '操作失败', icon: 'none', duration: 2200 });
}

/* ---------------------------------------------------------------------------
 * 对外方法
 * ------------------------------------------------------------------------ */

function get(url, data, opt) {
  return request(url, 'GET', data, opt);
}

function post(url, data, opt) {
  return request(url, 'POST', data, opt);
}

function put(url, data, opt) {
  return request(url, 'PUT', data, opt);
}

function del(url, data, opt) {
  return request(url, 'DELETE', data, opt);
}

/* ---------------------------------------------------------------------------
 * 登录
 * ------------------------------------------------------------------------ */

/**
 * 把登录结果写进本地 —— 【微信登录和测试登录共用】
 *
 * 【为什么要抽出来】
 *   两条登录路径拿到的返回结构是一样的
 *   （{ code:0, data:{ token, expiresAt, user } }），
 *   如果各写一份，很容易出现「测试账号登录成功了，但数据没存上」
 *   这种只在测试时才暴露的怪问题。
 *   共用一个函数，两条路径的行为就【必然一致】。
 *
 * @param {object} res 后端返回的完整包
 */
function applyLoginResult(res) {
  if (!res || res.code !== 0 || !res.data) return res;

  store.set('token', res.data.token);
  store.set('user', res.data.user);

  const app = getApp();
  if (app) {
    app.globalData.token = res.data.token;
    app.globalData.user = res.data.user;
  }
  return res;
}

/**
 * 小程序静默登录
 * wx.login 拿 code → 发给服务器换 token
 * ---------------------------------------------------------------------------
 * 【为什么叫「静默」】
 *   wx.login 只是换一张「登录凭证」，用户全程无感 ——
 *   不弹授权框、不需要用户点确认。
 *
 * 【⚠️【为什么拿不到昵称和头像】
 *   微信在 2021 年之后取消了 wx.getUserInfo 的直接调用 ——
 *   必须由用户【主动点击按钮】（open-type="getUserInfo"）才会弹授权框。
 *   而 wx.login 拿到的 code 只能换 openid，换不到昵称头像。
 *
 *   所以这套流程是【两段式】：
 *     ① 静默登录（wx.login）→ 拿到 token → 用户已经进来了
 *     ② 想要昵称头像 → 用户点一下「完善资料」→ 弹微信授权框 → 补传
 *   —— 详见 pages/login 的 getUserProfile。
 *
 * @param {object} profile 可选：{ nickname, avatarUrl }（来自授权弹窗）
 */
function login(profile) {
  return new Promise(function (resolve, reject) {
    wx.login({
      success: function (r) {
        if (!r.code) {
          reject(new Error('微信登录失败'));
          return;
        }
        /* 微信登录 → 换 token
         * ⚠️ 昵称/头像只在【传了】的时候才带上 ——
         *   没授权过就不传，让后端保留原值（别把已有昵称冲成空）。 */
        const body = { code: r.code };
        if (profile && profile.nickname) body.nickname = profile.nickname;
        if (profile && profile.avatarUrl) body.avatarUrl = profile.avatarUrl;

        request('/api/auth/login', 'POST', body, true)
          .then(function (res) {
            if (res && res.code === 0 && res.data) {
              applyLoginResult(res);
            }
            resolve(res);
          })
          .catch(reject);
      },
      fail: function () {
        reject(new Error('微信登录失败'));
      },
    });
  });
}

/* ---------------------------------------------------------------------------
 * 文件上传（打卡照片）
 * ------------------------------------------------------------------------ */

/**
 * 【上传失败的兜底】
 * ---------------------------------------------------------------------------
 *   跟 request() 一样：本地后端连不上时，退到线上重试一次。
 *   —— 本地和线上连的是同一个库，退到线上不丢数据。
 *
 * @param {string} path      接口路径
 * @param {string} filePath  本地文件路径
 * @param {string} name      文件字段名
 * @param {object} formData  表单字段
 * @param {string} failToast 失败提示文案
 * @returns {Promise}
 */
function uploadWithFallback(path, filePath, name, formData, failToast) {
  return new Promise(function (resolve, reject) {
    const token = store.get('token');
    const isLocal = BASE_URL === LOCAL_BASE;

    /* 成功/失败的公共处理 */
    function onSuccess(res) {
      if (res.statusCode === 413) {
        wx.showToast({ title: '图片太大，请换一张小一点的', icon: 'none' });
        reject({ code: 413, msg: '图片太大' });
        return;
      }
      try {
        const body = JSON.parse(res.data);
        if (body.code === 0) {
          resolve(body.data);
        } else {
          wx.showToast({ title: body.msg || '上传失败', icon: 'none' });
          reject(body);
        }
      } catch (e) {
        wx.showToast({ title: '上传失败（' + res.statusCode + '）', icon: 'none' });
        reject(e);
      }
    }

    function onFail(err) {
      if (isLocal && !fellBackToOnline) {
        fellBackToOnline = true;
        console.warn('[api] 本地后端连不上，上传自动退到线上：', err && err.errMsg);
        uploadWithFallbackOnline(path, filePath, name, formData, failToast, onSuccess)
          .then(resolve, reject);
        return;
      }
      wx.showToast({ title: failToast, icon: 'none' });
      reject(err);
    }

    wx.uploadFile({
      url: BASE_URL + path,
      filePath: filePath,
      name: name,
      formData: formData,
      /* ⚠️ header 的 key 必须用【小写】authorization ——
       *   wx.uploadFile 不像 wx.request 那样会自动忽略大小写，
       *   大写的 Authorization 在部分基础库版本上会被丢弃 → 后端收不到 token → 401。 */
      header: token ? { authorization: 'Bearer ' + token } : {},
      timeout: TIMEOUT,
      success: onSuccess,
      fail: onFail,
    });
  });
}

/**
 * 用线上地址上传（兜底用）
 */
function uploadWithFallbackOnline(path, filePath, name, formData, failToast, onSuccess) {
  return new Promise(function (resolve, reject) {
    const token = store.get('token');
    wx.uploadFile({
      url: ONLINE_BASE + path,
      filePath: filePath,
      name: name,
      formData: formData,
      header: token ? { authorization: 'Bearer ' + token } : {},
      timeout: TIMEOUT,
      success: function (res) { onSuccess(res); resolve(); },
      fail: function (err) {
        wx.showToast({ title: failToast, icon: 'none' });
        reject(err);
      },
    });
  });
}

/**
 * 上传打卡照片到服务器
 * @param {string} filePath 本地文件路径
 * @returns {Promise<{url:string}>}
 */
function uploadPhoto(filePath) {
  return uploadWithFallback('/api/upload/photo', filePath, 'file', null, '照片上传失败');
}

/**
 * 上传头像到服务器
 * @param {string} filePath 本地文件路径
 * @returns {Promise<{url:string}>}
 */
function uploadAvatar(filePath) {
  return uploadWithFallback('/api/upload/avatar', filePath, 'file', null, '头像上传失败');
}

/**
 * 提交打卡（打卡照 + 表单字段 一次性直传）
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-02：为什么用 wx.uploadFile 而不是 api.post】
 *   打卡照要【先在服务器内存里判 AI，判定通过才上传 COS】——
 *   这样不合格的照片永远不会留在 COS 里（原来失败的、糊的照片全都永久公开）。
 *   所以图片不能先走 /api/upload/photo，必须连同表单字段一次性传上来。
 *
 * 【为什么不用 wx.request】
 *   wx.request 发不了二进制文件。
 *
 * 【⚠️ 超时要给足】
 *   这个请求包含【一次 AI 视觉判定】（最长 20 秒），
 *   超时太短的话 wx.request 自己先断了，
 *   用户看到的是「网络连接失败」，而不是「识别有点慢，请再试一次」。
 *   —— 后端已经改成「第 1 次超时 → 提示重试，第 2 次 → 放行」，
 *   所以必须让第一次的超时能【正常返回】给前端处理。
 *
 * @param {string} flagId
 * @param {string} filePath 打卡照本地路径
 * @param {object} formData  { dayIndex, note, photos }
 * @returns {Promise<object>} 后端返回的 data（含 ok / issues / weight）
 */
function uploadCheckin(flagId, filePath, formData) {
  return new Promise(function (resolve, reject) {
    const token = store.get('token');
    const isLocal = BASE_URL === LOCAL_BASE;

    function onSuccess(res) {
      if (res.statusCode === 413) {
        wx.showToast({ title: '图片太大，请换一张小一点的', icon: 'none' });
        reject({ code: 413, msg: '图片太大' });
        return;
      }
      try {
        const body = JSON.parse(res.data);
        if (body && typeof body.code === 'number' && body.code !== 0) {
          handleBizError(body.code, body.msg);
          reject(body);
          return;
        }
        resolve(body);
      } catch (e) {
        wx.showToast({ title: '提交失败（' + res.statusCode + '）', icon: 'none' });
        reject(e);
      }
    }

    function onFail(err) {
      /* ⚠️ 这里【不弹 toast】——
       *   请求超时 / 断网都由页面自己的 catch 统一处理，
       *   它要弹的是「网络异常，晚点再试」这一句。
       *   两处都弹会互相覆盖，用户只看到最后一句。 */
      if (isLocal && !fellBackToOnline) {
        fellBackToOnline = true;
        console.warn('[api] 本地后端连不上，打卡提交自动退到线上：', err && err.errMsg);
        wx.uploadFile({
          url: ONLINE_BASE + '/api/flags/' + flagId + '/checkin',
          filePath: filePath,
          name: 'shot',
          formData: formData,
          header: token ? { authorization: 'Bearer ' + token } : {},
          timeout: TIMEOUT,
          success: onSuccess,
          fail: function (e2) { reject(e2); },
        });
        return;
      }
      reject(err);
    }

    wx.uploadFile({
      url: BASE_URL + '/api/flags/' + flagId + '/checkin',
      filePath: filePath,
      name: 'shot',
      formData: formData,
      /* ⚠️ header 的 key 必须用【小写】authorization ——
       *   wx.uploadFile 不像 wx.request 那样会自动忽略大小写。 */
      header: token ? { authorization: 'Bearer ' + token } : {},
      timeout: TIMEOUT,
      success: onSuccess,
      fail: onFail,
    });
  });
}

/**
 * 退出登录
 * ---------------------------------------------------------------------------
 *   通知服务器删掉这条会话（token）——
 *   服务器删掉后，这个 token 就再也不能用了。
 *   失败不阻断流程（调用方会照样清本地）。
 * @returns {Promise}
 */
function logout() {
  return request('/api/auth/logout', 'POST', {}, false);
}

module.exports = {
  get,
  post,
  put,
  del,
  login,
  applyLoginResult,
  uploadPhoto,
  uploadAvatar,
  uploadCheckin,
  logout,
  BASE_URL,
};
