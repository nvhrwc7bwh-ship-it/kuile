/**
 * 亏了 · 正式上线版 · 广场
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「现在有哪些人在减肥、他们的 Flag 是什么」
 *
 * 【三个视图（对齐 demo 的 PAGES.square）】
 *   · 推荐      —— 广场推荐流（双列瀑布流）
 *   · 关注的人  —— 我关注的人正在跑的局
 *   · 招募中    —— 正在招见证席的局（横条，不是双列卡片）
 *
 * ⚠️【为什么「招募中」要单独一种版式】
 *   招募中的局还在筹备期、连封面照都没有 ——
 *   走双列大卡片的话，卡片里是一大块灰色占位，很怪。
 *   而且用户在这个视图里只做一件事：看看有没有想参加的，
 *   不需要看体重曲线和进度条。所以改成【横条】。
 *
 * 【筛选是半屏抽屉，不是独立页面】
 *   筛选是【调节动作】不是【目的地】——
 *   独立页面会让用户以为「进了另一个地方」，回退还得再点一次。
 *
 * ⚠️【2026-12-05：筛选功能【删掉了】】
 *   用户口径：「广场上的筛选功能，不需要了，删了吧，只保留搜索功能。」
 *
 *   【删的是什么】
 *     · 导航栏上的漏斗按钮（+ 它角标上的条件数）
 *     · 半屏筛选抽屉（状态 / 周期 / 见证席强度 三组 chips）
 *     · 筛选状态条（"进行中 · 30 天" 那一行）
 *     · 空态里的「清除筛选」按钮
 *
 *   【后端 / 接口 / 数据库：一个字节都没改】
 *     GET /api/flags 的 status / days / tier 参数全都还在，
 *     前端只是【不再传了】——
 *     不传 = 后端走它本来就设计好的「不过滤」分支，行为完全正常。
 *     （这三个参数是后端本来就有的，不是为了筛选新加的，
 *       所以删前端不需要动后端任何一行。）
 *
 *   【为什么删】
 *     筛选要开抽屉、选条件、关抽屉 —— 而广场的核心体验是【刷推荐流】。
 *     命中率不高的筛选器，反而把推荐流这个核心功能挤掉了。
 */
const api = require('../../utils/api');

/** 视图定义（demo: views 数组） */
const VIEWS = [
  { key: 'rec', label: '推荐' },
  { key: 'follow', label: '关注的人' },
  { key: 'recruit', label: '招募中' },
];

/** demo 的状态 → 卡片上的状态标签样式（对齐 demo 的 statusPill） */
const STATUS_PILL = {
  prep: 'status-pill-soon',
  running: 'status-pill-live',
  settling: 'status-pill-soon',
  success: 'status-pill-live',
  failed: 'status-pill-done',
  cancelled: 'status-pill-done',
};

const STATUS_TEXT = {
  prep: '筹备中',
  running: '进行中',
  settling: '即将结算',
  success: '达标',
  failed: '未达标',
  cancelled: '已取消',
};

/**
 * ⚠️ 2026-12-05【原来这里有个 decorateFilterGroups(filter)】
 *   —— 给筛选抽屉的每个 chip 预计算「选中没选中」。
 *   —— 筛选功能删掉了，这个函数一起删。
 *   （它必须放在模块顶层，不能写成 Page 的方法 ——
 *     Page({ data: {...} }) 的 data 是在文件被 require 的那一刻求值的，
 *     那时 this 还是模块上下文，不是页面实例。）
 */
Page({
  data: {
    /* ---- 视图 ---- */
    view: 'rec',
    views: VIEWS,

    /* ---- 列表 ---- */
    list: [],
    total: 0,
    page: 1,
    loading: true,
    loadingMore: false,
    hasMore: true,

    /* 点赞烟花：锚在点击坐标，播完熄灭 */
    likeBurst: { show: false, x: 0, y: 0 },

    /* ---- 筛选 ---- */
    /* ⚠️ 2026-12-05：筛选删了，这一组字段（showFilter / filterGroups /
       filter / filterLabel / filterCount）全部删掉。
       —— showFilter   控制筛选抽屉的显示
       —— filterGroups 抽屉里那三组 chips
       —— filter       当前生效的条件
       —— filterLabel  条件条上的文案（"进行中 · 30 天"）
       —— filterCount  导航栏漏斗角标上的数字 */

  },

  /* ⚠️ 2026-12-07：招募倒计时【整体去掉】
   *   招募不再有固定 24 小时窗口 —— 只要这一局还在筹备期就一直招，
   *   筹备期结束招募自动关闭。所以这里不需要每秒走表的 timer 了。 */

  onUnload() {
    this.stopAutoRefresh();
  },

  onShow() {
    const tabBadge = require('../../utils/tabBadge');
    tabBadge.syncTabBar(1);
    this.loadList();
    /* 刚在首页发布了招募 → 上面这次重载已经把它拉进来了，清掉标记 */
    const app = getApp();
    if (app && app.globalData) app.globalData.squareDirty = false;
    this.startAutoRefresh();
  },

  onHide() {
    this.stopAutoRefresh();
  },

  /* ⚠️ 2026-12-07：「招募中」页前台自动刷新
   *   别人刚发布招募 / 刚结束筹备期，这一页不用手动下拉就能跟上。
   *   · 只在【招募中】视图、停留在第一页时刷新（翻过页的不打断用户）
   *   · 页面不在前台（切走 / 退到后台）就停，不白耗流量
   *   · 静默刷新：不闪「加载中」，只在数据真有变化时才 setData */
  startAutoRefresh() {
    this.stopAutoRefresh();
    const that = this;
    this._refreshTimer = setInterval(function () {
      if (that.data.view !== 'recruit') return;
      if ((that.data.page || 1) > 1) return;
      if (that.data.loading || that.data.loadingMore) return;
      that.silentRefresh();
    }, 12000);
  },

  stopAutoRefresh() {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  },

  silentRefresh() {
    const that = this;
    return api.get('/api/flags', { view: this.data.view, page: 1, size: 20 }).then(function (res) {
      if (!res || res.code !== 0) return;
      /* 请求回来时用户可能已经切走视图 / 翻了页 —— 不覆盖 */
      if (that.data.view !== 'recruit' || (that.data.page || 1) > 1) return;
      const list = that.decorate(res.data.list || []);
      const sig = function (arr) {
        return arr.map(function (x) { return x.id + ':' + x.witnessCount + ':' + (x.myApplied ? 1 : 0); }).join('|');
      };
      if (sig(list) === sig(that.data.list || [])) return;
      that.setData({
        list: list,
        total: res.data.total || list.length,
        hasMore: list.length < (res.data.total || 0),
      });
    }).catch(function () {});
  },

  onPullDownRefresh() {
    this.loadList().then(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (!this.data.hasMore || this.data.loadingMore) return;
    this.loadList(true);
  },

  /* =======================================================================
   * 一、拉列表
   * ==================================================================== */
  loadList(more) {
    const that = this;
    const page = more ? (this.data.page || 1) + 1 : 1;
    this.setData(more ? { loadingMore: true } : { loading: true });

    /* ---- 组装查询参数 ----
     * ⚠️ 2026-12-05【筛选删了，所以这里不再传 status / days / tier】
     *   以前是按筛选条件拼的：
     *     const st = STATUS_MAP[f.status];
     *     if (st) params.status = st;
     *     if (f.days !== 'all') params.days = f.days;
     *     if (f.tier !== 'all') params.tier = f.tier;
     *
     *   ⚠️【为什么不写成 `status: undefined` 了事】
     *   wx.request 序列化 GET 参数时用的是
     *     encodeURIComponent(key) + '=' + encodeURIComponent(value)
     *   而 encodeURIComponent(undefined) 的结果是字符串 'undefined'（不是空）——
     *   后端于是收到 ?status=undefined，
     *   再拿它去拼 WHERE f.status IN ('undefined') —— 永远 0 行，
     *   广场于是永远是空的（实测症状，跟 Flag 数量无关）。
     *
     *   现在【一个都不传】：后端走它本来就设计好的默认分支
     *   （不加任何过滤条件）—— 行为完全正常。
     *   接口契约（路径 / 参数名 / 响应结构）一个字都没变。
     */
    const params = {
      view: this.data.view,
      page: page,
      size: 20,
    };

    return api.get('/api/flags', params).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false, loadingMore: false });
        return;
      }
      const raw = res.data.list || [];
      const list = that.decorate(raw);
      const merged = more ? that.data.list.concat(list) : list;

      that.setData({
        list: merged,
        total: res.data.total || merged.length,
        page: page,
        loading: false,
        loadingMore: false,
        hasMore: merged.length < (res.data.total || 0),
      });
    }).catch(function () {
      that.setData({ loading: false, loadingMore: false });
    });
  },

  /* =======================================================================
   * 二、派生展示数据
   *   后端给原始数据，这里算「卡片上要显示什么」。
   *   ⚠️ 不在 WXML 里写复杂三元 —— 预览器的表达式求值不支持嵌套三元，
   *      而且真机上嵌套三元可读性极差。
   * ==================================================================== */
  decorate(raw) {
    return raw.map(f => {
      const total = f.totalDays || f.days || 1;
      const prog = Math.min(100, Math.round((f.checkedDays || 0) / total * 100));

      /* 进度条颜色：断卡=红、即将结算=琥珀、已完成=绿、进行中=绿 */
      let barCls = 'mint';
      if (f.status === 'failed') barCls = 'rose';
      else if (f.status === 'settling' || f.waitingSettle) barCls = 'amber';
      else if (f.status === 'success') barCls = '';

      /* 押金角标文案 */
      const depositText = f.isZeroDeposit ? '0 元' : (f.depositPaid || f.deposit) + ' 元';

      /* 剩余天数文案 */
      const left = Math.max(0, (f.totalDays || f.days || 0) - (f.checkedDays || 0));
      const progText = (f.status === 'success' || f.status === 'failed')
        ? (f.checkedDays || 0) + '/' + (f.totalDays || f.days) + '天'
        : (f.checkedDays || 0) + '/' + (f.totalDays || f.days) + '天 · 剩' + left + '天';

      return Object.assign({}, f, {
        prog: prog,
        barCls: barCls,
        /* 2026-12-07：最后一天已打卡通过 → 「待结算」（后端算好 waitingSettle），和进行中一起展示 */
        pillCls: f.waitingSettle ? 'status-pill-soon' : (STATUS_PILL[f.status] || 'status-pill-done'),
        statusText: f.waitingSettle ? '待结算' : (STATUS_TEXT[f.status] || f.statusText || f.status),
        depositText: depositText,
        progText: progText,
        /* ⚠️ 2026-12-07 头像：
         *   之前广场只显示「昵称首字」文字圆，压根没渲染头像图片 ——
         *   所以在网页后台给内测账号换了头像，广场看到的还是文字圆。
         *   后端 /api/flags 本来就返回 user.avatar，只是前端没接。
         *   现在透传出来，WXML 里【有图显示图、没图才退回首字】。 */
        avatar: (f.user && f.user.avatar) || '',
        /* 昵称首字 —— 没有头像时的兜底 */
        initial: (f.user && f.user.name ? f.user.name[0] : '?'),
      });
    });
  },

  /* =======================================================================
   * 三、交互
   * ==================================================================== */

  /** 切换视图（推荐 / 关注的人 / 招募中）
   *  ⚠️ 事件源是 <k-seg> 组件 —— 它统一发 change，
   *     值在 e.detail.value 里（不是 e.currentTarget.dataset）。
   *     保留 dataset 兜底，方便以后改回原生 button。 */
  setView(e) {
    const key = (e.detail && e.detail.value) ||
      (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key);
    if (!key || key === this.data.view) return;
    const that = this;
    /* 「关注的人」是登录态内容；游客点它先半屏登录 */
    if (key === 'follow') {
      const authGate = require('../../utils/authGate');
      authGate.requireLogin(function () {
        that.setData({ view: key, list: [], page: 1, hasMore: true });
        that.loadList();
      });
      return;
    }
    this.setData({ view: key, list: [], page: 1, hasMore: true });
    this.loadList();
  },

  /* ---------------- 点赞 / 监督 ---------------- */

  /* ⚠️ 2026-12-07：点赞只增不减，点过不可取消、不能撤销 —— 已赞的卡片不再发请求 */
  toggleLike(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      const cur = (that.data.list || []).filter(function (x) { return x.id === id; })[0];
      if (cur && cur.myLike) {
        wx.showToast({ title: '已经点过赞了', icon: 'none', duration: 900 });
        return;
      }
      /* 先放一小蓬烟花（反馈靠特效，不再弹 toast） */
      that.playLikeBurst(e);
      api.post('/api/social/flags/' + id + '/like', {}).then(function (res) {
        if (res && res.code === 0) {
          /* 本地立刻点亮，不必整页重拉 */
          const list = (that.data.list || []).map(function (item) {
            if (item.id !== id) return item;
            return Object.assign({}, item, {
              myLike: true,
              likeCount: (Number(item.likeCount) || 0) + 1,
            });
          });
          that.setData({ list: list });
        }
      });
    });
  },

  /** 在点击位置播点赞烟花
   *  ⚠️ 必须用 clientX/Y（视口坐标）：烟花是 position:fixed。
   *     广场列表常滚动，若用 detail.x/y（页面坐标）特效会偏到屏幕外，
   *     看起来就像「没效果」。 */
  playLikeBurst(e) {
    const t = (e && e.changedTouches && e.changedTouches[0])
      || (e && e.touches && e.touches[0])
      || null;
    let x = t ? t.clientX : 0;
    let y = t ? t.clientY : 0;
    /* 兜底：部分机型 tap 只有 detail */
    if (!x && !y && e && e.detail) {
      x = Number(e.detail.x) || 0;
      y = Number(e.detail.y) || 0;
    }
    const that = this;
    this.setData({ likeBurst: { show: false, x: x, y: y } });
    setTimeout(function () {
      that.setData({ likeBurst: { show: true, x: x, y: y } });
    }, 20);
  },

  onLikeBurstDone() {
    this.setData({ 'likeBurst.show': false });
  },

  toggleSupervise(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      api.post('/api/social/flags/' + id + '/watch', {}).then(function (res) {
        if (res && res.code === 0) {
          wx.showToast({ title: res.msg || '已更新', icon: 'none', duration: 900 });
          that.loadList();
        }
      });
    });
  },

  /* ---------------- 招募报名 ---------------- */

  applyRecruit(e) {
    const rid = e.currentTarget.dataset.rid;
    if (!rid) return;
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      api.post('/api/witness/recruit/apply', { recruitId: rid }).then(function (res) {
        if (res && res.code === 0) {
          wx.showToast({ title: '报名成功', icon: 'none' });
          that.loadList();
        }
      });
    });
  },

  /* ---------------- 跳转 ---------------- */

  goFlag(e) {
    /* 围观可进目标详情；点赞/留言/监督等才要登录 */
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goCreate() {
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      wx.navigateTo({ url: '/pages/create/index' });
    });
  },

  /** 搜索用户 —— 找 ID / 昵称（浏览，不强制登录） */
  goSearch() {
    wx.navigateTo({ url: '/pages/userSearch/index' });
  },
});
