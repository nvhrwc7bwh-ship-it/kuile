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
 * 【自定义 tabBar】
 *   app.json 已开 tabBar.custom。原生 setTabBarBadge 无效，
 *   角标写到 custom-tab-bar 的 unread 字段。
 *
 * 【口径】
 *   1 ~ 99 条 → 显示数字
 *   超过 99 条 → 显示 99+
 *   0 条 → 不显示
 *
 * 【两段式】
 *   ① 任何时候都能拿到未读数 → 先记下来（本地存储）
 *   ② 在 tabBar 页面里 → 再画到自定义 tabBar 上
 * ===========================================================================
 */
const api = require('./api');
const store = require('./store');

/* 「通知」在 tabBar 里的下标（见 app.json / custom-tab-bar 顺序） */
const NOTIFS_TAB_INDEX = 2;

/** 角标最多显示的数字（超过显示 99+） */
const MAX_BADGE = 99;

/* 本地存储的 key —— 记着「最新已知的未读数」 */
const COUNT_KEY = 'notifUnreadCount';

/**
 * 把未读数写到当前页的自定义 tabBar
 * @param {number} count
 */
function applyBadge(count) {
  const n = Math.max(0, Number(count) || 0);
  try {
    const pages = getCurrentPages();
    const page = pages[pages.length - 1];
    if (page && typeof page.getTabBar === 'function') {
      const tabBar = page.getTabBar();
      if (tabBar) {
        tabBar.setData({ unread: n });
      }
    }
  } catch (e) {
    /* 忽略 */
  }
}

/**
 * 同步选中态 + 角标（各 tab 页 onShow 调用）
 * @param {number} selectedIndex
 */
function syncTabBar(selectedIndex) {
  const n = readCount();
  try {
    const pages = getCurrentPages();
    const page = pages[pages.length - 1];
    if (page && typeof page.getTabBar === 'function') {
      const tabBar = page.getTabBar();
      if (tabBar) {
        const patch = { unread: n };
        if (typeof selectedIndex === 'number') {
          patch.selected = selectedIndex;
        }
        tabBar.setData(patch);
      }
    }
  } catch (e) {
    /* 忽略 */
  }
}

/**
 * 记下未读数（不依赖当前是不是 tabBar 页面）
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
 * @returns {number}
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
 */
function syncFromCache() {
  applyBadge(readCount());
}

/**
 * 拉一次未读数并刷新角标
 * @returns {Promise<number>}
 */
function refresh() {
  if (!store.get(store.TOKEN_KEY)) {
    saveCount(0);
    applyBadge(0);
    return Promise.resolve(-1);
  }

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
      return -1;
    });
}

/**
 * 直接按已知数量设置角标（不拉接口）
 * @param {number} count
 */
function setCount(count) {
  const n = saveCount(count);
  applyBadge(n);
}

module.exports = {
  refresh,
  setCount,
  syncFromCache,
  syncTabBar,
  applyBadge,
  readCount,
  NOTIFS_TAB_INDEX,
  MAX_BADGE,
  COUNT_KEY,
};
