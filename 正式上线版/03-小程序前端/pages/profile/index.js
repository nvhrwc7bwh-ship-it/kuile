/**
 * 亏了 · 正式上线版 · 用户主页（Ta 的主页）
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这个人是谁、他立过哪些 Flag、他的信用分怎么样」
 *
 * 【⚠️ 与「我的」页的关系】
 *   资料卡结构完全一致（后端 profileService.js 组装同一套数据），
 *   所以这里【不重复实现任何资料卡逻辑】——
 *   只是把后端返回的字段摆到同一套类名上。
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

Page({
  data: {
    userId: '',
    user: null,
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
    loading: true,
  },

  onLoad(options) {
    if (!options.id) return;
    this.setData({ userId: options.id });
  },

  onShow() {
    if (this.data.userId) this.load();
  },

  load() {
    const that = this;
    Promise.all([
      api.get('/api/users/' + this.data.userId),
      api.get('/api/users/' + this.data.userId + '/flags'),
    ]).then(function (res) {
      const u = res[0] && res[0].code === 0 ? res[0].data : null;
      const list = res[1] && res[1].code === 0 ? res[1].data.list || [] : [];
      if (u) {
        const name = u.name || '';
        u.initial = name ? name.slice(0, 1).toUpperCase() : '？';
      }
      that.setData({
        user: u,
        flags: that.decorateFlags(list, u),
        credit: (u && u.creditPanel) || that.data.credit,
        loading: false,
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 给「Ta 的 Flag」的每一行补上状态文案
   * ⚠️ 口径与 demo 一致：
   *   success → 达标（mint）
   *   failed / broken → 亏了（中性）
   *   其他 → 进行中（brand）
   */
  decorateFlags(list, user) {
    const map = {
      prep: { text: '筹备中', cls: 'tag-outline' },
      running: { text: '进行中', cls: 'tag-brand' },
      settling: { text: '结算中', cls: 'tag-amber' },
      success: { text: '达标', cls: 'tag-mint' },
      failed: { text: '未达标', cls: 'tag-gray' },
      broken: { text: '断卡', cls: 'tag-gray' },
      cancelled: { text: '已取消', cls: 'tag-gray' },
    };
    /* 头像首字：优先用这一局的发起人名字，
       拿不到就退回到【当前看的这个人】的名字（Ta 的主页里所有局都是他的）。 */
    const ownerName = (user && user.name) || '';
    return (list || []).map(function (f) {
      /* 2026-12-07：最后一天已打卡通过 → 待结算 */
      const m = f.waitingSettle ? { text: '待结算', cls: 'tag-amber' } : (map[f.status] || map.running);
      const name = (f.user && f.user.name) || ownerName;
      return Object.assign({}, f, {
        initial: name ? name.slice(0, 1).toUpperCase() : '？',
        tagText: m.text,
        tagCls: m.cls,
      });
    });
  },

  /**
   * 关注 / 取消关注
   * ⚠️ 关注的是【人】，不是某一局（demo 需求规格 R2.12）。
   */
  toggleFollow() {
    const that = this;
    const u = this.data.user;
    if (!u) return;
    if (u.isMe) {
      wx.showToast({ title: '这是你自己', icon: 'none' });
      return;
    }
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      const method = u.isFollowing ? 'del' : 'post';
      api[method]('/api/social/follow', { userId: u.id }).then(function (res) {
        if (res && res.code === 0) {
          that.setData({
            'user.isFollowing': !u.isFollowing,
            'user.followerCount': (u.followerCount || 0) + (u.isFollowing ? -1 : 1),
          });
        }
      });
    });
  },

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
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

  /** 返回上一页 */
  onBack() {
    nav.safeBack();
  },
});
