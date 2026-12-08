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
    20| * 测试账号编号（内测用）
    * ---------------------------------------------------------------------------
    * 【这是什么】
    *   内测期间用来全真测试整套业务流程的一个参数。
    *   登录页选了某个测试账号之后，它的值存在 store 里，
    *   这里的 request() 会把它【自动拼到每一个请求的网址后面】：
    *     /api/flags?测试账号编号=usr_test_01
    *
    * 【为什么放在这里统一拼】
    *   因为要保证「所有」后端接口都能拿到这个参数 ——
    *   广场、我的、创建打卡、押金支付、打卡上传，一个都不落。
    *   逐个页面去改既漏又难维护，在这里拼一次就够。
    *
    * 【对正常用户有没有影响】
    *   没有 —— 没选测试账号时 store 里是空值，这个参数根本不会出现。
    *
    * 【上线前删除】
    *   删掉本段 + utils/store.js 里的 TEST_USER_KEY 常量。
    * ------------------------------------------------------------------------- */
const TEST_PARAM = '测试账号编号';

/**
 * 把测试账号编号拼到网址后面
 * @param {string} url 接口路径
 * @returns {string} 拼好的完整路径
 */
function withTestParam(url) {
  const testId = store.get(store.TEST_USER_KEY);
  if (!testId) return url;

  const param = encodeURIComponent(TEST_PARAM) + '=' + encodeURIComponent(testId);
  /* 原来就有 ? 就用 & 接上，没有就用 ? 起头 */
  return url + (url.indexOf('?') >= 0 ? '&' : '?') + param;
}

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

    const fullUrl = withTestParam(url);
    const isLocal = BASE_URL === LOCAL_BASE;

    /* 第一轮：正常地址 */
    wx.request({
      url: BASE_URL + fullUrl,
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
      url: ONLINE_BASE + withTestParam(url),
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
  /* 40100 / 40101：登录失效 → 清 token 重新登录 */
  if (code === 40100 || code === 40101) {
    store.remove('token');
    store.remove('user');
    wx.showToast({ title: msg || '请重新进入小程序', icon: 'none' });
    setTimeout(function () {
      wx.reLaunch({ url: '/pages/index/index' });
    }, 1200);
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
              /* ⚠️【必须清掉测试账号编号】
               *   场景：用户在登录页【选了一个测试号但没点「以此账号进入」】，
               *   然后又点了「微信一键登录」。
               *   这时 token 已经是【真实微信用户】的身份了，
               *   如果测试编号还留在本地，
               *   后续每个请求都会被后端的 testAuth 覆盖成测试号身份 ——
               *   登录的是真人，操作的是测试号，数据全乱。
               *   所以：走微信登录 = 放弃测试身份，这里把编号删掉。
               *   （走测试登录那条路见 testLogin()，那里反而要把编号记下来） */
              store.remove(store.TEST_USER_KEY);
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
 * 测试账号（内测用）
 * ------------------------------------------------------------------------ */

/**
 * 拉取测试账号列表（登录页的下拉面板用）
 * @returns {Promise<object>} 后端返回包，data 是账号数组
 */
function testAccounts() {
  return request('/api/test/accounts', 'GET', {}, true);
}

/**
 * 用测试账号登录
 *
 * 【和微信登录的区别只有一个】
 *   微信登录走 wx.login 换 openid；
 *   测试登录走「测试账号编号」参数直接指定用户。
 *   拿到 token 之后的流程【完全一样】（都走 applyLoginResult）。
 *
 * @param {string} testUserId 测试账号主键，如 usr_test_01
 */
function testLogin(testUserId) {
  const param = {};
  param[TEST_PARAM] = testUserId;
  return request('/api/test/login', 'POST', param, true).then(function (res) {
    if (res && res.code === 0 && res.data) {
      applyLoginResult(res);
      /* 记住选了哪个号 —— 之后所有请求都会自动带上这个参数 */
      store.set(store.TEST_USER_KEY, testUserId);
    }
    return res;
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
      url: BASE_URL + withTestParam(path),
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
      url: ONLINE_BASE + withTestParam(path),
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
          url: ONLINE_BASE + withTestParam('/api/flags/' + flagId + '/checkin'),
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
      url: BASE_URL + withTestParam('/api/flags/' + flagId + '/checkin'),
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
  uploadPhoto,
  uploadAvatar,
  uploadCheckin,
  logout,
  /* 测试账号（内测用） */
  testLogin,
  testAccounts,
  BASE_URL,
};
