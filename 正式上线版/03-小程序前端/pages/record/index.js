/**
 * 亏了 · 正式上线版 · 记录卡
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这一局的结果是什么」—— 结局产物，可以分享出去。
 *
 * 【结构对齐 demo: PAGES.recordCard】
 *   页面本身就是一张「可分享的图」（.rc-poster），
 *   底下只有一个「分享这张记录卡」的固定按钮。
 *
 * 【⚠️ 口径要点（别改错）】
 *   ① 押金按【实收】口径 —— 内测阶段实收 0，卡片写「未收押金」，
 *      不能写成「已全退」（虚假告知）。后端 notifications.js 已经算好了。
 *   ② T1 档（轻见证）不显示档位标签 —— 后端给 showTier，前端照着渲染。
 *   ③ 4 个互动计数（点赞/留言/监督/见证席）必须留在 .rc-poster 里 ——
 *      用户要「连同这 4 个数字一起截图分享」。
 */
const api = require('../../utils/api');

Page({
  data: {
    flagId: '',
    card: null,
    loading: true,
    showRule: false,
  },

  onLoad(options) {
    if (!options.id) {
      this.setData({ loading: false });
      return;
    }
    this.setData({ flagId: options.id });
  },

  onShow() {
    if (this.data.flagId) this.load();
  },

  load() {
    const that = this;
    api.get('/api/record-cards/' + this.data.flagId).then(function (res) {
      if (res && res.code === 0 && res.data) {
        that.setData({
          card: that.decorate(res.data),
          loading: false,
        });
      } else {
        that.setData({ loading: false });
      }
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 把后端返回的记录卡整理成页面要用的形状
   * ---------------------------------------------------------------------------
   * ⚠️ 标签配色的口径（和 demo 一致）：
   *   档位   T0 → outline（重见证·描边）  T2 → brand（深见证·橙）
   *   结果   挣了 → mint（绿）            没成 → outline（中性描边）
   *   —— 失败不做红色大字（demo 明确要求），只用一个中性标签。
   */
  decorate(card) {
    const tierMap = { T0: 'tag-outline', T2: 'tag-brand', T3: 'tag-violet' };
    const resultMap = { mint: 'tag-mint', outline: 'tag-outline' };

    return Object.assign({}, card, {
      tierTagCls: tierMap[card.tier] || 'tag-outline',
      resultTagCls: resultMap[card.resultCls] || 'tag-outline',
      startDateText: (card.startDate || '').slice(0, 10),
    });
  },

  /* ---------------- 交互 ---------------- */

  showRule() {
    this.setData({ showRule: true });
  },

  closeRule() {
    this.setData({ showRule: false });
  },

  noop() {},

  /** 返回上一页 */
  onBack() {
    wx.navigateBack();
  },

  onShareAppMessage() {
    const c = this.data.card;
    if (!c) {
      return { title: '亏了 · 公开立目标，熟人见证', path: '/pages/index/index' };
    }
    return {
      title: c.outcome === 'success'
        ? c.user.name + ' 减肥成功了：' + c.title
        : c.user.name + ' 这次没成：' + c.title,
      path: '/pages/record/index?id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
  },
});
