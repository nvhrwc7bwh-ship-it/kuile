// ============================================================================
// 亏了 · 正式上线版 · 小程序入口
// ---------------------------------------------------------------------------
// 【小白须知】这个文件相当于小程序的「启动开关」。
//   app.js 里做三件事：
//     1. 读出本地存的登录身份（token）
//     2. 启动时向服务器要一次全局配置
//     3. 监听前后台切换，回来时刷新数据
// ============================================================================
const api = require('./utils/api');
const store = require('./utils/store');
const statusBar = require('./utils/statusBar');
const theme = require('./utils/theme');

/* ---------------------------------------------------------------------------
 * 【全局给每个页面注入布局数据】
 * ---------------------------------------------------------------------------
 * 为什么要有这么一段：
 *   页面顶部都有一个 <view class="status-bar"></view> 占位，
 *   高度原本靠 CSS 的 env(safe-area-inset-top)。
 *   但 env() 在【微信开发者工具】里经常返回 0 ——
 *   页面就顶到刘海下面，标题被状态栏压住。
 *   真机上 env() 是好的，所以这个 bug「只在开发者工具复现」，很难查。
 *
 *   官方 API（wx.getWindowInfo）拿的是真实数值，全平台都准。
 *
 * 与其 30 多个页面各写一遍 setData，不如在这里统一拦截 Page()，
 * 一处生效，新写的页面也不会漏。
 *
 * ⚠️ 为什么要同时给 capsuleGap（胶囊按钮避让距离）：
 *   微信右上角那个「··· / ◉」胶囊【盖在页面上层】，
 *   我们的右侧按钮（问号、筛选）画在它下面就会被挡住。
 *   —— 这不是 bug，是微信的设计，自定义导航栏必须自己让开。
 */
const _Page = Page;

Page = function (pageOptions) {
  const opts = Object.assign({}, pageOptions);

  /* ① 注入初始值 —— 页面还没 onLoad 时，wxml 里也能取到 */
  const layout = statusBar.getLayout();
  opts.data = Object.assign({}, theme.pageDataSeed(), opts.data, {
    statusBarHeight: layout.statusBarHeight,
    capsuleGap: layout.capsuleGap,
    navBarHeight: layout.navBarHeight,
  });

  /* ② 覆盖 onLoad —— 在页面自己的 onLoad 之前把数据塞进去。
   *    页面自己如果 setData 了 statusBarHeight，这里尊重页面的值。 */
  const rawOnLoad = opts.onLoad;
  opts.onLoad = function (query) {
    theme.applyToPage(this);
    if (this.data.statusBarHeight === undefined || this.data.statusBarHeight === null) {
      this.setData({ statusBarHeight: layout.statusBarHeight });
    }
    if (this.data.capsuleGap === undefined || this.data.capsuleGap === null) {
      this.setData({ capsuleGap: layout.capsuleGap });
    }
    if (this.data.navBarHeight === undefined || this.data.navBarHeight === null) {
      this.setData({ navBarHeight: layout.navBarHeight });
    }
    if (typeof rawOnLoad === 'function') {
      rawOnLoad.call(this, query);
    }
  };

  /* ③ 同步配色（「我的」切换后，其它页回来也能跟上） */
  const rawOnShow = opts.onShow;
  opts.onShow = function () {
    theme.applyToPage(this);
    if (typeof rawOnShow === 'function') {
      rawOnShow.call(this);
    }
  };

  return _Page(opts);
};

App({
  globalData: {
    /** 登录身份 */
    token: '',
    user: null,
    /** 服务器下发的规则参数（周期、押金档位、信用分上限等） */
    config: null,
    /** 2026-12-07：广场需要刷新的标记（首页发布招募后置 true，广场显示时清掉） */
    squareDirty: false,
    /** 配色：orange | yellow */
    theme: 'orange',
  },

  onLaunch() {
    /* 0. 配色（默认品牌橙；可在「我的」切暖黄） */
    const t = theme.get();
    this.globalData.theme = t.id;
    theme.applyTabBar(t);

    /* 1. 读出上次登录的身份 */
    const token = store.get('token');
    const user = store.get('user');
    this.globalData.token = token || '';
    this.globalData.user = user || null;

    /* 2. 有身份就去服务器核对一下（顺便拉配置） */
    if (this.globalData.token) {
      this.refreshSession();
    }
  },

  onShow() {
    /* 3. 从后台切回前台时，静默刷新身份 */
    if (this.globalData.token) {
      this.refreshSession();
    }
  },

  /**
   * 刷新登录态 + 拉全局配置
   */
  refreshSession() {
    const that = this;
    api.get('/api/auth/profile')
      .then(function (res) {
        if (res && res.code === 0) {
          that.globalData.user = res.data;
          store.set('user', res.data);
        }
        return api.get('/api/flags/config');
      })
      .then(function (res) {
        if (res && res.code === 0) {
          that.globalData.config = res.data;
          store.set('config', res.data);
        }
      })
      .catch(function () {
        /* 网络问题不打断使用，等用户下次操作时再试 */
      });
  },
});
