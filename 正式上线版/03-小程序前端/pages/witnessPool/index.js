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
const nav = require('../../utils/nav');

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
    /* ⚠️ 2026-12-04：带上 flagId
     *   后端要知道「这个局」才能算出每个人在这个局的
     *   「已邀请 / 已报名」状态（按钮置灰用）。 */
    return api.get('/api/witness/pool', { sort: s, flagId: this.data.flagId }).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data;
      const list = (d.list || []).map(function (p) {
        const interactions = p.interactionCount || 0;
        const inList = !!p.inList;
        const accepted = !!p.accepted;
        const invited = !!p.invited;
        const applied = !!p.applied;
        return {
          userId: p.userId,
          name: p.name,
          avatar: p.avatar,
          initial: (p.name || '?').slice(0, 1),
          creditScore: p.creditScore,
          rate: Math.round((p.witnessRate || 0) * 100),
          witnessDone: p.witnessDone || 0,
          invited: invited,
          applied: applied,
          inList: inList,
          accepted: accepted,
          /* ⚠️【按钮四态】（2026-12-04）
           *   已是见证席 —— 他已接受，是我的见证席了
           *   待接受   —— 我发了邀请，他还没回应
           *   已报名   —— 他报名了我的召集令，我还没处理
           *   邀请     —— 什么都没参与，可以点
           *
           * ⚠️ 置灰的判断是 inList || applied ——
           *   inList 覆盖了「这个人在这个局已有见证席记录（任何状态）」，
           *   包括 accepted（他已经是见证席了）。
           *   —— 跟后端 /pool/invite 的守卫口径一致：
           *      它查到 flag_witness 有这个人的记录就报错，
           *      所以前端也必须把这些人置灰，
           *      否则用户点了就是撞那句「这个人已经在名单里了」。 */
          inviteDisabled: inList || applied,
          inviteBtnText: accepted ? '已是见证席'
            : (inList ? '待接受'
              : (applied ? '已报名' : '邀请')),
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

    /* ⚠️ 2026-12-04：前端也拦一道
     *   按钮已经置灰了，正常点不到这里。
     *   但万一状态变了（比如刚被别人抢走），别让用户撞后端报错。 */
    const target = this.data.list.find(function (p) { return p.userId === userId; });
    if (target && target.inviteDisabled) {
      wx.showToast({ title: target.inviteBtnText, icon: 'none' });
      return;
    }

    const that = this;
    api.post('/api/witness/pool/invite', { flagId: flagId, userId: userId }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '邀请已发出', icon: 'success' });
        /* ⚠️ 重新拉一次列表，让按钮态跟后端一致。
         *   （以前是本地 markInvited() 直接改内存 ——
         *    刷新页面标记就丢了，用户能对同一个人反复点「邀请」。）*/
        that.load(that.data.sort);
      }
    }).catch(function () {});
  },

  showRule() {
    this.setData({ showRule: true });
  },

  closeRule() {
    this.setData({ showRule: false });
  },

  noop() {},

  onBack() {
    nav.safeBack();
  },
});
