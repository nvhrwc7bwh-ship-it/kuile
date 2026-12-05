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

Page({
  data: {
    user: null,
    flags: [],
    credit: {
      score: 60,
      tierName: '普通',
      tierCls: 'lv-normal',
      atTop: false,
      gap: 0,
      percent: 0,
      scale: [{ text: '60' }, { text: '80 优秀' }, { text: '90 卓越' }],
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
    /* 「更多功能」折叠区默认收起（demo: fold() 的默认状态） */
    moreOpen: false,
    loading: true,
  },

  onShow() {
    this.load();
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

      that.setData({
        user: u,
        flags: that.decorateFlags(f),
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
   *   success → 挣了（mint）
   *   failed / broken → 亏了（中性）
   *   其他 → 进行中（brand）
   *   —— 断卡（broken）也算「没做成」，不是「进行中」。
   */
  decorateFlags(list) {
    const map = {
      prep: { text: '筹备中', cls: 'tag-outline' },
      running: { text: '进行中', cls: 'tag-brand' },
      settling: { text: '结算中', cls: 'tag-amber' },
      success: { text: '挣了', cls: 'tag-mint' },
      failed: { text: '亏了', cls: 'tag-gray' },
      broken: { text: '亏了', cls: 'tag-gray' },
      cancelled: { text: '已取消', cls: 'tag-gray' },
    };
    return (list || []).map(function (f) {
      const m = map[f.status] || map.running;
      return Object.assign({}, f, {
        statusText: f.statusText || m.text,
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

  /** 展开 / 收起「更多功能」折叠区 */
  toggleMore() {
    this.setData({ moreOpen: !this.data.moreOpen });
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

  goWitnessEarnings() {
    wx.navigateTo({ url: '/pages/witnessEarnings/index' });
  },

  goSupervisorCard() {
    wx.navigateTo({ url: '/pages/supervisorCard/index' });
  },

  goEditProfile() {
    wx.navigateTo({ url: '/pages/editProfile/index' });
  },

  /**
   * 退出当前账号 → 跳到独立页面
   * ---------------------------------------------------------------------------
   *   退出逻辑（清 token / 清用户资料 / 清测试账号 / 跳登录页）
   *   全在 pages/logout/index.js 里 —— 那一页做二次确认，本页只负责跳转。
   *   ⚠️ 本页【不碰】任何登录态 —— 这样「误触列表」不会直接把用户踢下线。
   */
  goLogout() {
    wx.navigateTo({ url: '/pages/logout/index' });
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
