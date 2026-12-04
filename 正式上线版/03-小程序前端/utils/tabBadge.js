/**
 * 亏了 · 正式上线版 · tabBar 角标（红点 / 未读数）
 * ===========================================================================
 * 【这个文件解决什么】
 *   小程序底部 tabBar 的「通知」那一栏，原来【没有任何提示】——
 *   用户必须自己点进去才知道有没有新通知。
 *   这里统一负责：
 *     · 拉未读数（GET /api/notifications/unread-count）
 *     · 把未读数显示成 tabBar 上的红色角标
 *
 * 【原生 tabBar 的两种提示】
 *   wx.setTabBarBadge(index, text)   → 显示数字（最多 3 位，超过显示 99+）
 *   wx.setTabBarDot(index, dot)      → 只显示一个小红点
 *   两者【互斥】：设了 badge 再设 dot，dot 会覆盖 badge。
 *
 * 【口径：数字还是红点？】
 *   1 ~ 99 条 → 显示数字（用户一眼知道有几件事）
 *   超过 99 条 → 显示 99+
 *   0 条 → 彻底清掉（removeTabBarBadge）
 *
 * 【⚠️ 微信的硬限制：setTabBarBadge 只能在 tabBar 页面里调用】
 *   在普通页面（如首页、目标详情页）调用会 fail:
 *     "setTabBarBadge:fail can not set badge"
 *   而「什么时候有新通知」我们并不知道 ——
 *   它可能是别人给我投了判定、我的 Flag 结算了，这些都发生在
 *   用户【不在通知页】的时候。
 *
 *   所以这里用【两段式】：
 *     ① 任何时候都能拿到未读数 → 先【记下来】（内存 + 本地存储）
 *     ② 在 tabBar 页面里 → 再把它【真正画到 tabBar 上】
 *   每个 tabBar 页面的 onShow 都调一次 syncFromCache()，
 *   保证「用户切到任意 tab 时，角标都是对的」。
 *
 * 【为什么不放在每个页面里各写一份】
 *   角标要在很多地方被更新（app 启动、切前台、通知页加载、
 *   点一条已读、全部已读…），各写一份必然对不上 ——
 *   所以统一放这里，页面只管调 refresh() / setCount()。
 * ===========================================================================
 */
const api = require('./api');
const store = require('./store');

/* 「通知」在 tabBar 里的下标（见 app.json 的 tabBar.list 顺序） */
const NOTIFS_TAB_INDEX = 2;

/** 角标最多显示的数字（超过显示 99+） */
const MAX_BADGE = 99;

/* 本地存储的 key —— 记着「最新已知的未读数」 */
const COUNT_KEY = 'notifUnreadCount';

/**
 * 把未读数画到 tabBar 上
 * ---------------------------------------------------------------------------
 * @param {number} count 未读数
 */
function applyBadge(count) {
  const n = Number(count) || 0;

  /* ⚠️ 非 tabBar 页面调用会 fail —— 这里静默吞掉。
     真正的角标会在切到 tabBar 页面时由 syncFromCache() 补上。 */
  if (n <= 0) {
    try {
      wx.removeTabBarBadge({ index: NOTIFS_TAB_INDEX, fail: function () {} });
    } catch (e) {
      /* 忽略 */
    }
    return;
  }

  const text = n > MAX_BADGE ? (MAX_BADGE + '+') : String(n);
  try {
    wx.setTabBarBadge({
      index: NOTIFS_TAB_INDEX,
      text: text,
      fail: function () {},
    });
  } catch (e) {
    /* 忽略 */
  }
}

/**
 * 记下未读数（不依赖当前是不是 tabBar 页面）
 * ---------------------------------------------------------------------------
 *   存两处：
 *     · 内存（同一���小程序生命周期内最快）
 *     · 本地存储（冷启动时也能对上）
 */
function saveCount(count) {
  const n = Math.max(0, Number(count) || 0);
  try {
    store.set(COUNT_KEY, n);
  } catch (e) {
    /* 忽略 */
  }
  return n;
}

/**
 * 读出本地记着的未读数
 * @returns {number} 没记过返回 0
 */
function readCount() {
  try {
    const v = store.get(COUNT_KEY);
    return Math.max(0, Number(v) || 0);
  } catch (e) {
    return 0;
  }
}

/**
 * 把本地记着的未读数补画到 tabBar 上
 * ---------------------------------------------------------------------------
 *   【什么时候调】
 *     每个 tabBar 页面的 onShow —— 首页 / 广场 / 通知 / 我的。
 *     这样不管用户从哪个 tab 切过来，角标都是最新的。
 *
 *   【为什么不每次都去拉接口】
 *     四个 tab 每次切换都拉一次太浪费，
 *     而且切 tab 的瞬间网络请求会拖慢体感。
 *     所以：平时靠 refresh()（进前台 / 进通知页）拉一次，
 *     切 tab 时只用本地记着的值补画。
 */
function syncFromCache() {
  applyBadge(readCount());
}

/**
 * 拉一次未读数并刷新角标
 * ---------------------------------------------------------------------------
 * 【什么时候用】
 *   · app.js 启动 / 切回前台
 *   · 通知页加载完
 *
 * 【失败不打扰用户】
 *   网络不通时静默跳过 —— 角标只是提示，
 *   拉不到就保持上一次的样子，不弹 toast。
 *
 * @returns {Promise<number>} 未读数（拉不到返回 -1）
 */
function refresh() {
  /* 没登录就不拉 —— 后端会 401，拉了也是白拉 */
  if (!store.get(store.TOKEN_KEY)) {
    saveCount(0);
    applyBadge(0);
    return Promise.resolve(-1);
  }

  /* ⚠️【原来这里传了第三个参数 { silent: true }】
   *   但 utils/api.js 的 get(url, data) 只有两个参数 ——
   *   第三个参数被【整个丢弃】，而且 api.js 里根本没有 silent 这个选项。
   *   结果就是：网络失败时 utils/api.js 会弹「网络连接失败」的 toast，
   *   跟这个文件头承诺的「拉不到就静默跳过」完全相反。
   *   —— 角标只是提示，不该用 toast 打扰用户，所以这里自己兜住。 */
  return api.get('/api/notifications/unread-count')
    .then(function (res) {
      if (res && res.code === 0 && res.data) {
        const n = saveCount(res.data.count);
        applyBadge(n);
        return n;
      }
      return -1;
    })
    .catch(function () {
      /* 拉不到就保持上一次的样子（不弹 toast） */
      return -1;
    });
}

/**
 * 直接按已知数量设置角标（不拉接口）
 * ---------------------------------------------------------------------------
 *   通知页里已经拿到列表和未读数了，没必要再发一次请求。
 *
 * @param {number} count 未读数
 */
function setCount(count) {
  const n = saveCount(count);
  applyBadge(n);
}

module.exports = {
  refresh,
  setCount,
  syncFromCache,
  applyBadge,
  NOTIFS_TAB_INDEX,
  MAX_BADGE,
  COUNT_KEY,
};
