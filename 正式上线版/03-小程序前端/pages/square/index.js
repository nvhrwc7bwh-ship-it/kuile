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
 */
const api = require('../../utils/api');

/** 视图定义（demo: views 数组） */
const VIEWS = [
  { key: 'rec', label: '推荐' },
  { key: 'follow', label: '关注的人' },
  { key: 'recruit', label: '招募中' },
];

/** 筛选条件（demo: filterPanel 里的三组 chips） */
const FILTER_GROUPS = [
  {
    key: 'status',
    title: '状态',
    options: [
      { val: 'all', label: '全部' },
      { val: 'running', label: '进行中' },
      { val: 'ending', label: '即将结算' },
      { val: 'broken', label: '已断卡' },
      { val: 'ended', label: '已结束' },
    ],
  },
  {
    key: 'days',
    title: '周期',
    options: [
      { val: 'all', label: '全部' },
      { val: '7', label: '7 天' },
      { val: '14', label: '14 天' },
      { val: '30', label: '30 天' },
      { val: '90', label: '90 天' },
    ],
  },
  {
    key: 'tier',
    title: '见证席强度',
    options: [
      { val: 'all', label: '全部' },
      { val: 'T0', label: 'T0' },
      { val: 'T1', label: 'T1' },
      { val: 'T2', label: 'T2' },
      { val: 'T3', label: 'T3' },
    ],
  },
];

/** demo 的状态映射 → 数据库 status 枚举 */
const STATUS_MAP = {
  all: '',
  running: 'running,prep,settling',
  ending: 'settling',
  broken: 'failed',
  ended: 'success,failed',
};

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
  success: '挣了',
  failed: '亏了',
  cancelled: '已取消',
};

/**
 * 给每个 chip 预计算「选中没选中」
 * ---------------------------------------------------------------------------
 * 【为什么不直接写 filter[grp.key] === opt.val】
 *   ① WXML 里 `filter[grp.key]` 这种「对象动态取值」在预览器的表达式
 *      求值器里不支持，嵌套下标会被当成 undefined —— 预览里 chip 全是灰的。
 *   ② 就算预览支持，动态下标在小程序里也是每次渲染都要重新求值。
 *   所以在 JS 里算好 `on: true/false`，WXML 直接用。
 *
 * ⚠️【为什么这个函数必须在模块顶层，不能写成 Page 的方法】
 *   Page({ data: {...} }) 里的 data 是在【文件被 require 的那一刻】求值的。
 *   那时 `this` 还是 CommonJS 的模块上下文，**不是页面实例** ——
 *   页面方法要等 Page() 内部构造完实例后才挂上去。
 *   所以在 data 里写 `this.decorateFilterGroups(...)` 会直接抛
 *   「this.decorateFilterGroups is not a function」，
 *   页面在【注册阶段】就崩了 —— 白屏，连 onLoad 都进不去。
 *
 *   同理，模块级函数里也不能用 this.data（页面还不存在），
 *   所以它必须是【纯函数】：只吃 filter、只吐结果。
 */
function decorateFilterGroups(filter) {
  return FILTER_GROUPS.map(grp => ({
    key: grp.key,
    title: grp.title,
    options: grp.options.map(opt => ({
      val: opt.val,
      label: opt.label,
      on: filter[grp.key] === opt.val,
    })),
  }));
}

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

    /* ---- 筛选 ---- */
    showFilter: false,
    filterGroups: decorateFilterGroups({ status: 'all', days: 'all', tier: 'all' }),
    filter: { status: 'all', days: 'all', tier: 'all' },
    filterLabel: '',
    filterCount: 0,
    /* ---- 招募倒计时 ---- */
    now: 0,
  },

  onLoad() {
    this.setData({ now: Date.now() });
    this.timer = setInterval(() => {
      this.setData({ now: Date.now() });
    }, 1000);
  },

  onUnload() {
    if (this.timer) clearInterval(this.timer);
  },

  onShow() {
    this.loadList();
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

    const f = this.data.filter;

    /* ---- 组装查询参数 ----
     * ⚠️【为什么不能直接写 `status: STATUS_MAP[f.status] || undefined`】
     *   wx.request 序列化 GET 参数时用的是
     *     encodeURIComponent(key) + '=' + encodeURIComponent(value)
     *   而 encodeURIComponent(undefined) 的结果是字符串 'undefined'（不是空）——
     *   后端于是收到 ?status=undefined，
     *   再拿它去拼 WHERE f.status IN ('undefined') —— 永远 0 行，
     *   广场于是永远是空的（实测症状，跟 Flag 数量无关）。
     *
     *   所以这里【只往 params 里塞真正要传的键】：
     *   不传 → 后端走它本来就设计好的默认分支（不加任何过滤条件）。
     *   接口契约（路径 / 参数名 / 响应结构）一个字都没变。
     */
    const params = {
      view: this.data.view,
      page: page,
      size: 20,
    };
    const st = STATUS_MAP[f.status];
    if (st) params.status = st;
    if (f.days !== 'all') params.days = f.days;
    if (f.tier !== 'all') params.tier = f.tier;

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
      else if (f.status === 'settling') barCls = 'amber';
      else if (f.status === 'success') barCls = '';

      /* 押金角标文案 */
      const depositText = f.isZeroDeposit ? '首次免费' : (f.depositPaid || f.deposit) + ' 元';

      /* 剩余天数文案 */
      const left = Math.max(0, (f.totalDays || f.days || 0) - (f.checkedDays || 0));
      const progText = (f.status === 'success' || f.status === 'failed')
        ? (f.checkedDays || 0) + '/' + (f.totalDays || f.days) + '天'
        : (f.checkedDays || 0) + '/' + (f.totalDays || f.days) + '天 · 剩' + left + '天';

      return Object.assign({}, f, {
        prog: prog,
        barCls: barCls,
        pillCls: STATUS_PILL[f.status] || 'status-pill-done',
        statusText: STATUS_TEXT[f.status] || f.statusText || f.status,
        depositText: depositText,
        progText: progText,
        /* 头像首字（demo 的 ava() 是渐变头像，这里退化成首字圆） */
        initial: (f.user && f.user.name ? f.user.name[0] : '?'),
        /* 招募倒计时文案 */
        remainText: this.remainText(f.recruitDeadline),
        remainUrgent: this.remainUrgent(f.recruitDeadline),
      });
    });
  },

  /** 招募剩余时间文案（demo: fmtRecruitRemain） */
  remainText(deadline) {
    if (!deadline) return '';
    const ms = new Date(deadline).getTime() - (this.data.now || Date.now());
    if (ms <= 0) return '已截止';
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    if (h >= 24) return Math.floor(h / 24) + ' 天后截止';
    if (h > 0) return h + ':' + String(m).padStart(2, '0');
    return m + ' 分钟后截止';
  },

  /** 剩余不足 24 小时 → 标红（demo 里倒计时是品牌橙，紧迫时更醒目） */
  remainUrgent(deadline) {
    if (!deadline) return false;
    const ms = new Date(deadline).getTime() - (this.data.now || Date.now());
    return ms > 0 && ms < 24 * 3600 * 1000;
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
    this.setData({ view: key, list: [], page: 1, hasMore: true });
    this.loadList();
  },

  /** 打开筛选抽屉 */
  openFilter() {
    this.setData({ showFilter: true });
  },

  closeFilter() {
    this.setData({ showFilter: false });
  },

  /** 选一个筛选条件（点了就生效，不用等「确定」） */
  pickFilter(e) {
    const key = e.currentTarget.dataset.key;
    const val = e.currentTarget.dataset.val;
    if (!key) return;
    const filter = Object.assign({}, this.data.filter);
    filter[key] = val;
    this.setData({ filter: filter, filterGroups: decorateFilterGroups(filter) });
    this.applyFilter();
  },

  /** 清除条件 */
  clearFilter() {
    const filter = { status: 'all', days: 'all', tier: 'all' };
    this.setData({ filter: filter, filterGroups: decorateFilterGroups(filter) });
    this.applyFilter();
  },

  /** 应用筛选（重新拉列表 + 刷新条件标签） */
  applyFilter() {
    this.setData({
      filterLabel: this.buildFilterLabel(),
      filterCount: this.countFilter(),
      list: [],
      page: 1,
      hasMore: true,
    });
    this.loadList();
  },

  /** 条件可读描述（demo: squareFilterLabel） */
  buildFilterLabel() {
    const f = this.data.filter;
    const bits = [];
    const stMap = {
      running: '进行中', ending: '即将结算',
      broken: '已断卡', ended: '已结束',
    };
    if (f.status !== 'all') bits.push(stMap[f.status] || f.status);
    if (f.days !== 'all') bits.push(f.days + ' 天');
    if (f.tier !== 'all') bits.push(f.tier);
    return bits.join(' · ');
  },

  /** 生效中的条件条数（导航栏图标上的小角标） */
  countFilter() {
    const f = this.data.filter;
    let n = 0;
    if (f.status !== 'all') n++;
    if (f.days !== 'all') n++;
    if (f.tier !== 'all') n++;
    return n;
  },

  /* ---------------- 点赞 / 监督 ---------------- */

  toggleLike(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const that = this;
    api.post('/api/social/flags/' + id + '/like', {}).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: res.msg || '已更新', icon: 'none', duration: 900 });
        that.loadList();
      }
    });
  },

  toggleSupervise(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const that = this;
    api.post('/api/social/flags/' + id + '/watch', {}).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: res.msg || '已更新', icon: 'none', duration: 900 });
        that.loadList();
      }
    });
  },

  /* ---------------- 招募报名 ---------------- */

  applyRecruit(e) {
    const rid = e.currentTarget.dataset.rid;
    if (!rid) return;
    const that = this;
    api.post('/api/witness/recruit/apply', { recruitId: rid }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '报名成功', icon: 'none' });
        that.loadList();
      }
    });
  },

  /* ---------------- 跳转 ---------------- */

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goCreate() {
    wx.navigateTo({ url: '/pages/create/index' });
  },

  /** 搜索用户 —— 找 ID / 昵称（海报上印的 ID 就是靠这个入口找到人的） */
  goSearch() {
    wx.navigateTo({ url: '/pages/userSearch/index' });
  },

  /** 空函数 —— 阻止弹层内点击冒泡 */
  noop() {},
});
