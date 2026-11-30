/**
 * 亏了 · 正式上线版 · 见证席候选池
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我要找见证席，从这些人里挑」
 *
 * 【结构对齐 demo: PAGES.witnessPool】
 *   ① 标题 + 排序说明
 *   ② 排序分段控件（关联度 / 信用分 / 成立率）
 *   ③ 候选人列表（点头像或名字 → 用户主页；「邀请」→ 邀请他）
 *
 * 【⚠️ 排序控件是【可点的】】
 *   demo 的用户口径（2026-11-22）：
 *   「按关联度 · 信用分 · 成立率排序，点击以后，能对候选人进行排序，
 *   之前只是文字，点不了。」
 *   —— 这里用 k-seg，切一下就重新按那个维度排。
 *
 * 【数据来源】
 *   GET  /api/witness/pool?sort=xxx
 *   POST /api/witness/pool/invite
 */
const api = require('../../utils/api');

Page({
  data: {
    loading: true,
    flagId: '',
    sort: 'relation',
    sorts: [],
    sortDesc: '',
    list: [],
    showRule: false,
  },

  onLoad(options) {
    /* ⚠️【两个参数名都要读】
     *   created 页跳过来传的是 ?flagId=xxx（pages/created/index.js）
     *   而本页原来只读 options.id —— 于是拿到空串，
     *   点「邀请」时直接弹「缺少 Flag 信息」，请求都发不出去。
     *   这里两个名字都读，谁传的都能接住。 */
    this.setData({ flagId: (options && (options.flagId || options.id)) || '' });
    this.load(this.data.sort);
  },

  load(sort) {
    const that = this;
    const s = sort || this.data.sort;
    return api.get('/api/witness/pool', { sort: s }).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data;
      const list = (d.list || []).map(function (p) {
        const interactions = p.interactionCount || 0;
        return {
          userId: p.userId,
          name: p.name,
          avatar: p.avatar,
          initial: (p.name || '?').slice(0, 1),
          creditScore: p.creditScore,
          rate: Math.round((p.witnessRate || 0) * 100),
          witnessDone: p.witnessDone || 0,
          invited: !!p.invited,
          /* 「关联度」在正式版里退化成【互动次数】——
             数据库里没有好友关系表，用互动次数当近似。 */
          relationText: interactions > 0 ? ('互动 ' + interactions + ' 次') : '',
          relationCls: 'tag-mint',
        };
      });

      /* 找到当前排序维度的说明 */
      const sorts = d.sorts || [];
      const cur = sorts.find(function (x) { return x.key === d.sort; }) || sorts[0];

      that.setData({
        loading: false,
        sort: d.sort || s,
        sorts: sorts,
        sortDesc: cur ? cur.desc : '',
        list: list,
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 交互 ---------------- */

  /** 换排序维度 */
  onSortChange(e) {
    const key = e.detail.value;
    this.setData({ sort: key, loading: true });
    this.load(key);
  },

  /** 进用户主页 */
  goProfile(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/profile/index?id=' + id });
  },

  /** 邀请他当这一局的见证席 */
  invite(e) {
    const userId = e.currentTarget.dataset.id;
    const flagId = this.data.flagId;
    if (!userId || !flagId) {
      wx.showToast({ title: '缺少 Flag 信息', icon: 'none' });
      return;
    }

    const that = this;
    api.post('/api/witness/pool/invite', { flagId: flagId, userId: userId }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '邀请已发出', icon: 'success' });
        that.markInvited(userId);
      }
    }).catch(function () {});
  },

  /** 本地标记「已邀请」（后端 pool 接口目前不返回 invited 状态） */
  markInvited(userId) {
    const list = this.data.list.map(function (p) {
      if (p.userId !== userId) return p;
      return Object.assign({}, p, { invited: true });
    });
    this.setData({ list: list });
  },

  showRule() {
    this.setData({ showRule: true });
  },

  closeRule() {
    this.setData({ showRule: false });
  },

  noop() {},

  onBack() {
    wx.navigateBack();
  },
});
