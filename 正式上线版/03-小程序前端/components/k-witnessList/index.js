/**
 * 亏了 · 我见证过的 Flag（半屏列表）
 * ===========================================================================
 * 【这个组件回答什么】
 *   「我当过见证席的那些局，现在还有哪些在进行中、哪些已经结束了」
 *
 * 【入口】
 *   「我的」页资料卡的第三格「我见证过」（点这 4 个字打开）
 *
 * 【⚠️ 隐私边界 —— 为什么【别人的主页】不给点开】
 *   「Ta 的主页」上那一格「我见证过」是【纯数字，不可点】。
 *   原因：那一格的口径是「Ta 当过见证席的局数」，
 *   而这些局是【别人】的局 —— 点开就会暴露
 *   「谁当了谁的见证席」这个关系。
 *   （判定名单本来就是不公开的，见 flagService 的判定说明。）
 *   所以这里【只服务「我的」页】—— 看自己的，没问题。
 *
 * 【数据结构 —— 不自己发请求】
 *   数据由页面传进来（property: groups）。
 *   ⚠️ 为什么这么做：
 *     「我的」页本来就已经在请求 GET /api/witness/tasks 了
 *     （pages/me/index.js 的 res[2]），组件再请求一次就是
 *     【重复请求 + 打开半屏时白一下再出内容】。
 *     页面把已有的 list 传进来，组件只负责【分组 + 渲染】。
 *
 * 【分组口径】
 *   flag.status 的 ENUM（见 migrations/001_init.sql）：
 *     prep / running / settling       → 进行中
 *     success / failed / cancelled    → 已结束
 *
 * 【样式说明】
 *   .row / .list / .section-head / .section-title / .status-pill / .avatar
 *   全部来自 styles/tokens.wxss（全局），本页不重复定义。
 *   只有「头像图片填满圆形」这一条是 demo 里没有的，放在 index.wxss。
 * ===========================================================================
 */

/* ---------------------------------------------------------------------------
 * 状态徽标配色（跟首页 / 广场页同一套口径）
 * ------------------------------------------------------------------------- */
const PILL_CLS = {
  prep: 'status-pill-soon',
  running: 'status-pill-live',
  settling: 'status-pill-soon',
  success: 'status-pill-live',
  failed: 'status-pill-done',
  cancelled: 'status-pill-done',
};

/* ⚠️【哪些算「进行中」】
 *   flag.status 的 ENUM 只有这 6 个值。
 *   —— 前三个算进行中，后三个算已结束。
 *   注意：'broken'（断卡）不是 flag.status 的枚举值，
 *        断卡是算在 failed 里的（broken 是见证席侧的显示文案）。 */
const ACTIVE_STATUS = ['prep', 'running', 'settling'];

Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  properties: {
    /* 是否显示 */
    visible: { type: Boolean, value: false },
    /* 见证局列表（由页面传入，来源 GET /api/witness/tasks 的 data.list）*/
    groups: { type: Array, value: [] },
  },

  data: {
    /* 分组后的两堆 */
    activeList: [],
    endedList: [],
    /* 总数（= 进行中 + 已结束）*/
    total: 0,
  },

  observers: {
    /* groups 变了 → 重新分组。
     * ⚠️ 用 observer 而不是 created：
     *   页面是先 setData(visible=true) 再 setData(groups=...),
     *   或者反过来 —— 两种顺序都要能正确渲染。 */
    'groups': function () {
      this.regroup();
    },
  },

  methods: {
    /**
     * 把见证局分成「进行中 / 已结束」两堆
     * ---------------------------------------------------------------------------
     * @param {Array} groups  /api/witness/tasks 的 list
     */
    regroup() {
      const activeList = [];
      const endedList = [];

      (this.data.groups || []).forEach(function (g) {
        const owner = g.owner || {};
        const name = owner.name || '某人';
        const title = g.title || '';

        /* 标题截断 —— 跟首页「我见证的 Flag」一致（slice(0,14) + 省略号）*/
        const shortTitle = title.length > 14 ? title.slice(0, 14) + '…' : title;

        const checked = Number(g.checkedDays) || 0;
        const totalDays = Number(g.totalDays) || Number(g.days) || 0;

        const item = {
          flagId: g.flagId,
          ownerName: name,
          ownerInitial: name ? name[0] : '?',
          ownerAvatar: owner.avatar || '',
          title: shortTitle,
          /* 「X/Y 天」*/
          progText: checked + '/' + totalDays + ' 天',
          statusText: g.statusText || g.status || '',
          pillCls: PILL_CLS[g.status] || 'status-pill-done',
        };

        if (ACTIVE_STATUS.indexOf(g.status) >= 0) {
          activeList.push(item);
        } else {
          endedList.push(item);
        }
      });

      this.setData({
        activeList: activeList,
        endedList: endedList,
        total: activeList.length + endedList.length,
      });
    },

    /* 关闭半屏 */
    onClose() {
      this.triggerEvent('close');
    },

    /**
     * 点一行 → 去看那个 Flag 的详情
     * ---------------------------------------------------------------------------
     * ⚠️ /pages/flag/index?id=xxx 是 optionalAuth —— 不用额外带参数，
     *    登录态在 api.js 里自动加。
     */
    goFlag(e) {
      const id = e.currentTarget.dataset.id;
      if (id) {
        wx.navigateTo({ url: '/pages/flag/index?id=' + id });
      }
    },
  },
});
