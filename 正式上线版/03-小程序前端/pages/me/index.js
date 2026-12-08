/**
 * 亏了 · 正式上线版 · 我的
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我是谁、我的信用分多少、我立的局、我当见证席的情况」
 *
 * 【结构对齐 demo: PAGES.profile】
 *   ① 资料卡（.me-card）—— 与「Ta 的主页」完全同款
 *   ② 信用分面板（.credit-panel）
 *   ③ 我的记录（.list + .row）
 *   ④ 功能区（我关注的人 / 我监督的局 / 见证席面板）
 *   ⑤ 法律与安全
 *
 * 【⚠️ 关于数据来源】
 *   资料卡的数据全部来自 GET /api/auth/profile
 *   （后端 services/profileService.js 组装，与「Ta 的主页」共用一套逻辑）。
 *   —— 这里【不再自己拼】头像首字母、加入天数这些，
 *      否则两个页面的口径迟早会不一样。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');
const beta = require('../../utils/beta');
const appMeta = require('../../utils/appMeta');
const theme = require('../../utils/theme');
const creditPopUtil = require('../../utils/creditPop');

Page({
  data: {
    creditPop: creditPopUtil.emptyPop(),
    user: null,
    /* 「法律与安全」里的版本号 */
    appVersionText: appMeta.getVersionInfo().versionText,
    flags: [],
    credit: {
      score: 60,
      tierName: '普通',
      tierCls: 'lv-normal',
      atTop: false,
      gap: 0,
      nextHint: '',
      percent: 0,
      scale: [{ text: '60 普通' }, { text: '80 优秀' }, { text: '90 卓越' }],
    },
    witnessCount: 0,
    witnessPending: 0,
    followingCount: 0,
    supervisedCount: 0,
    /* ---- 我见证过的 Flag（半屏）----
     * ⚠️【数据从哪来】
     *   witnessGroups = GET /api/witness/tasks 的 data.list（原样存下来）。
     *   这一页【本来就在请求】这个接口（load() 里的 res[2]），
     *   组件再请求一次就是重复请求 + 打开半屏时先白一下再出内容。
     *   所以直接把已有的 list 传给组件，组件只负责分组渲染。 */
    witnessGroups: [],
    /* 半屏是否打开 */
    showWitnessList: false,
    /* 「法律与安全」折叠区默认收起 */
    legalOpen: false,
    /* 信用分规则半屏（表格，对齐后端 rules） */
    showCreditRule: false,
    creditTierRows: [
      { tier: '受限', score: '45–59', depositMax: '¥200', failRate: '40%', periods: '7天' },
      { tier: '普通', score: '60–69', depositMax: '¥500', failRate: '35%', periods: '7/14' },
      { tier: '良好', score: '70–79', depositMax: '¥1000', failRate: '30%', periods: '7–30' },
      { tier: '优秀', score: '80–89', depositMax: '¥2000', failRate: '25%', periods: '7–90' },
      { tier: '卓越', score: '90–100', depositMax: '¥5000', failRate: '20%', periods: '7–90' },
    ],
    creditPeriodRows: [
      { days: '7天', win: '+5', lose: '-5', deposit: '100–500' },
      { days: '14天', win: '+10', lose: '-5', deposit: '200–1000' },
      { days: '30天', win: '+15', lose: '-10', deposit: '500–2000' },
      { days: '90天', win: '+35', lose: '-20', deposit: '1000–5000' },
    ],
    /* 其他固定加减（对齐 rules.js CREDIT_EVENTS，不计见证档位浮动） */
    creditOtherRows: [
      { channel: '局内作弊', delta: '-30' },
      { channel: '满 7 天奖励', delta: '+1' },
      { channel: '见证通过', delta: '+2' },
      { channel: '见证抓到作弊', delta: '+3' },
      { channel: '见证误判', delta: '-8' },
      { channel: '见证漏判', delta: '-5' },
      { channel: '监督成立', delta: '+1' },
      { channel: '监督不成立', delta: '-8' },
    ],
    flagsShow: [],
    flagsTotal: 0,
    /* ⚠️ 2026-12-05【切换账号】按钮要不要显示（内部工具）
     *   口径：beta.SHOW_SWITCH_ACCOUNT（和登录页的 SHOW_TEST_PANEL 分开）。
     *   2026-12-07：登录页内测卡片已关，切换账号暂时保留方便自己验收。
     *   —— 这里【不再额外发一个请求去问后端】：
     *      万一后端 TEST_MODE 关了但前端开关还开着，
     *      点进去会看到「测试通道未开启」的提示页 —— 不会出错，
     *      而且省掉一个接口请求（这一页每次 onShow 都会 load）。
     *   ⚠️ 上线前删除：本字段 + beta 的 require + goSwitchAccount 方法
     *                    + pages/me/index.wxml 里那个按钮
     *                    + pages/switchAccount/ 整个目录
     *                    + app.json 里 "pages/switchAccount/index" 那一行 */
    showSwitchAccount: beta.SHOW_SWITCH_ACCOUNT,
    loading: true,
  },

  onShow() {
    this.load();
    const that = this;
    setTimeout(function () {
      creditPopUtil.maybeShowCreditPop(that);
    }, 400);
  },

  onCreditPopAck() {
    creditPopUtil.ackCreditPop(this);
  },

  load() {
    const that = this;
    Promise.all([
      api.get('/api/auth/profile'),
      api.get('/api/flags/my'),
      api.get('/api/witness/tasks'),
      api.get('/api/social/following'),
    ]).then(function (res) {
      const u = res[0] && res[0].code === 0 ? res[0].data : null;
      const f = res[1] && res[1].code === 0 ? res[1].data.list || [] : [];
      const w = res[2] && res[2].code === 0 ? res[2].data : null;
      const fo = res[3] && res[3].code === 0 ? res[3].data.list || [] : [];

      if (u) store.set('user', u);

      /* 头像首字母 —— 没有头像图片时用名字的第一个字占位。
       * ⚠️ 中文取第一个字，英文取首字母大写。 */
      const name = (u && u.name) || '';
      if (u) u.initial = name ? name.slice(0, 1).toUpperCase() : '？';

      const flags = that.decorateFlags(f);
      that.setData({
        user: u,
        flags: flags,
        /* 我的记录：最多露 2 条，更多走「全部 ›」 */
        flagsShow: flags.slice(0, 2),
        flagsTotal: flags.length,
        credit: (u && u.creditPanel) || that.data.credit,
        /* 见证席：局数 + 待判定的节点数 */
        witnessCount: w && w.summary ? w.summary.flags : 0,
        witnessPending: w && w.summary ? w.summary.pending : 0,
        /* 「我见证过」半屏的数据源（组件自己不再请求）*/
        witnessGroups: w && w.list ? w.list : [],
        followingCount: fo.length,
        loading: false,
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 给「我的记录」的每一行补上状态文案
   * ---------------------------------------------------------------------------
   * ⚠️ 口径与 demo 一致（myRecordRows）：
   *   success → 达标（mint）
   *   failed → 未达标；broken → 断卡
   *   其他 → 进行中（brand）
   *   —— 断卡（broken）也算「没做成」，不是「进行中」。
   */
  decorateFlags(list) {
    const map = {
      prep: { text: '筹备中', cls: 'tag-outline' },
      running: { text: '进行中', cls: 'tag-brand' },
      settling: { text: '结算中', cls: 'tag-amber' },
      success: { text: '达标', cls: 'tag-mint' },
      failed: { text: '未达标', cls: 'tag-gray' },
      broken: { text: '断卡', cls: 'tag-gray' },
      cancelled: { text: '已取消', cls: 'tag-gray' },
    };
    return (list || []).map(function (f) {
      /* 2026-12-07：最后一天已打卡通过 → 待结算 */
      const m = f.waitingSettle ? { text: '待结算', cls: 'tag-amber' } : (map[f.status] || map.running);
      return Object.assign({}, f, {
        statusText: f.waitingSettle ? '待结算' : (f.statusText || m.text),
        tagText: m.text,
        tagCls: m.cls,
      });
    });
  },

  /* ---------------- 跳转 ---------------- */

  /**
   * 打开「我见证过的 Flag」半屏
   * ---------------------------------------------------------------------------
   * ⚠️【只在这一页能打开】
   *   「Ta 的主页」上那一格「我见证过」是【纯数字，不可点】——
   *   原因见 components/k-witnessList/index.js 顶部的隐私说明：
   *   那一格的口径是「Ta 当过见证席的局数」，而那些局是【别人】的局，
   *   点开就会暴露「谁当了谁的见证席」这个关系。
   *
   *   数据不用重新拉 —— load() 里已经把 /api/witness/tasks 的 list
   *   存进 data.witnessGroups 了。
   */
  openWitnessList() {
    this.setData({ showWitnessList: true });
  },

  /** 关闭「我见证过的 Flag」半屏 */
  closeWitnessList() {
    this.setData({ showWitnessList: false });
  },

  goCreate() {
    wx.navigateTo({ url: '/pages/create/index' });
  },

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  /** 展开 / 收起「法律与安全」折叠区 */
  toggleLegal() {
    this.setData({ legalOpen: !this.data.legalOpen });
  },

  goAllFlags() {
    wx.navigateTo({ url: '/pages/myFlags/index' });
  },

  goWitness() {
    wx.navigateTo({ url: '/pages/witness/index' });
  },

  goFollowing() {
    wx.navigateTo({ url: '/pages/following/index' });
  },

  goSupervised() {
    wx.navigateTo({ url: '/pages/subs/index' });
  },

  /** 信用分 → 得分明细（加减分原因） */
  goCreditLogs() {
    wx.navigateTo({ url: '/pages/creditLogs/index' });
  },

  showCreditRule() {
    this.setData({ showCreditRule: true });
  },

  closeCreditRule() {
    this.setData({ showCreditRule: false });
  },

  /** 配色：品牌橙 / 暖黄（暖黄对齐青绿模板结构） */
  openThemePicker() {
    const that = this;
    const cur = theme.getId();
    wx.showActionSheet({
      itemList: ['品牌橙', '暖黄'],
      success: function (res) {
        const next = res.tapIndex === 1 ? 'yellow' : 'orange';
        if (next === cur) return;
        const t = theme.setId(next);
        theme.applyToPage(that);
        try {
          getCurrentPages().forEach(function (p) {
            if (p && p !== that) theme.applyToPage(p);
          });
        } catch (e) { /* ignore */ }
        wx.showToast({ title: '已切换：' + t.label, icon: 'none' });
      },
    });
  },

  noop() {},

  goEditProfile() {
    wx.navigateTo({ url: '/pages/editProfile/index' });
  },

  /** 点 ID → 复制 userCode（不含「ID：」前缀） */
  copyUserCode() {
    const code = this.data.user && this.data.user.userCode;
    if (!code) {
      wx.showToast({ title: '暂无 ID', icon: 'none' });
      return;
    }
    /* 成功后微信会自己弹「内容已复制」 */
    wx.setClipboardData({ data: String(code) });
  },

  /**
   * 退出当前账号 → 系统弹窗确认（不再进独立页）
   * ---------------------------------------------------------------------------
   *   顺序：先调后端删 session，再清本机；后端失败也照样清本机。
   *   reLaunch 登录页，避免返回键又回到「我的」。
   */
  goLogout() {
    const that = this;
    if (this._loggingOut) return;
    wx.showModal({
      title: '退出当前账号',
      content: '确定要退出登录吗？退出后需要重新登录。',
      confirmText: '退出登录',
      confirmColor: '#F0413E',
      cancelText: '再想想',
      success: function (res) {
        if (!res.confirm) return;
        that.doLogout();
      },
    });
  },

  doLogout() {
    if (this._loggingOut) return;
    this._loggingOut = true;
    const that = this;

    api.logout()
      .catch(function () { /* 网络失败也继续清本机 */ })
      .then(function () {
        store.remove(store.TOKEN_KEY);
        store.remove(store.USER_KEY);
        store.remove(store.TEST_USER_KEY);
        const app = getApp();
        if (app && app.globalData) {
          app.globalData.token = '';
          app.globalData.user = null;
        }
        wx.reLaunch({ url: '/pages/login/index' });
      })
      .then(function () {
        that._loggingOut = false;
      }, function () {
        that._loggingOut = false;
      });
  },

  /**
   * 切换账号（内部工具）→ 跳到独立页面
   * ---------------------------------------------------------------------------
   *   ⚠️ 上线前删掉这个方法 + pages/switchAccount/ 整个目录
   *      + app.json 里那一行 + index.wxml 里那个按钮。
   *      删完之后「我的」页所有功能照常运行，一点影响都没有。
   *
   *   【它不影响任何业务逻辑】
   *     押金、信用分、状态机、结算、鉴权 —— 一个字节都没改。
   *     它只是把本地记的「测试账号编号」换成另一个，
   *     然后调【已经存在的】POST /api/test/login 换一个登录态。
   *
   *   ⚠️【为什么这里【不判断】测试通道开没开】
   *     判断放在 showSwitchAccount（onLoad 时查一次），
   *     按钮整个 wx:if 掉 —— 通道没开就根本不显示这个入口，
   *     用户连点都点不到。
   */
  goSwitchAccount() {
    wx.navigateTo({ url: '/pages/switchAccount/index' });
  },

  /**
   * 管理后台（内部工具）
   * ---------------------------------------------------------------------------
   *   ⚠️ 上线前删掉这个方法 + pages/admin/ 整个目录 + app.json 里那一行。
   *      删完之后「我的」页所有功能照常运行，一点影响都没有。
   */
  goAdmin() {
    wx.navigateTo({ url: '/pages/admin/index' });
  },

  goAgreement() {
    wx.navigateTo({ url: '/pages/agreement/index' });
  },

  goPrivacy() {
    wx.navigateTo({ url: '/pages/privacy/index' });
  },

  goSafeStop() {
    wx.navigateTo({ url: '/pages/safeStop/index' });
  },

  goDepositAgreement() {
    wx.navigateTo({ url: '/pages/depositAgreement/index' });
  },

  goAppeal() {
    wx.navigateTo({ url: '/pages/appeal/index' });
  },
});
