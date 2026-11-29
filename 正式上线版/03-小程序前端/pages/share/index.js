/**
 * 亏了 · 正式上线版 · 分享
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「怎么把这一局分享出去」
 *
 * 【结构对齐 demo: PAGES.share】
 *   ① 带码版（微信朋友圈 / 群）
 *   ② 无码版（小红书 / 微博等站外）
 *   ③ 三条传播铁律
 *
 * 【⚠️ 两个按钮都是真能用的】
 *   · 「分享到微信」用 open-type="share" 拉起微信分享面板
 *   · 「复制话术」用 wx.setClipboardData 真复制，
 *     复制的内容是【这一局的真实数据】，不是写死的一段话。
 */
const api = require('../../utils/api');

Page({
  data: {
    loading: true,
    flagId: '',
    flag: null,
    voucherNo: '',
    ownerName: '',
    goalText: '',
    witnessText: '',
    quoteTitle: '',
    quoteBody: '',
  },

  onLoad(options) {
    this.setData({ flagId: (options && options.id) || '' });
    this.load();
  },

  load() {
    const that = this;
    const id = this.data.flagId;
    if (!id) {
      this.setData({ loading: false });
      return Promise.resolve();
    }

    return api.get('/api/flags/' + id + '/voucher').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return null;
      }
      const v = res.data;
      that.setData({
        loading: false,
        voucherNo: v.no,
        ownerName: v.owner.name,
        goalText: v.goal.startWeight + 'kg → ' + v.goal.targetWeight + 'kg / ' + v.goal.days + ' 天',
        witnessText: v.witnesses && v.witnesses.length
          ? v.witnesses.map(function (w) { return '@' + w.name; }).join(' ')
          : '暂无',
      });
      return api.get('/api/flags/' + id).then(function (res2) {
        if (!res2 || res2.code !== 0) return;
        const f = res2.data;
        that.setData({ flag: f });
        that.setData({
          quoteTitle: quoteTitle(f),
          quoteBody: quoteBody(f),
        });
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 复制话术
   * ---------------------------------------------------------------------------
   *   demo 的按钮只弹了个 toast（data-toast="已复制话术"），
   *   什么都没复制 —— 那是个假按钮。
   *   —— 正式版用 wx.setClipboardData 真复制。
   */
  copyQuote() {
    const text = this.data.quoteTitle + '\n' + this.data.quoteBody;
    if (!text) {
      wx.showToast({ title: '还没有可分享的内容', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: text,
      success: function () {
        wx.showToast({ title: '话术已复制', icon: 'success' });
      },
    });
  },

  /* ---------------- 微信分享 ---------------- */

  onShareAppMessage() {
    const f = this.data.flag;
    return {
      title: (f && f.user && f.user.name ? f.user.name + ' ' : '') + (f ? f.title : '我在「亏了」立了一个 Flag'),
      path: '/pages/flag/index?id=' + this.data.flagId,
    };
  },

  onShareTimeline() {
    const f = this.data.flag;
    return {
      title: (f && f.user && f.user.name ? f.user.name + ' ' : '') + (f ? f.title : '我在「亏了」立了一个 Flag'),
      query: 'id=' + this.data.flagId,
    };
  },

  onBack() {
    wx.navigateBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 无码版的话术标题（demo: 「30 天，我挣回了 500 块」） */
function quoteTitle(f) {
  const days = (f && (f.totalDays || f.days)) || 0;
  if (f && f.status === 'success') {
    const refund = Number(f.depositPaid !== undefined ? f.depositPaid : f.deposit) || 0;
    return days + ' 天，我' + (refund > 0 ? '挣回了 ' + refund + ' 块' : '说到做到');
  }
  if (f && f.status === 'failed') {
    const lost = Number(f.lostAmount) || 0;
    return days + ' 天，我' + (lost > 0 ? '亏了 ' + lost + ' 块' : '没做成');
  }
  return days + ' 天，我在认真记录体重';
}

/** 无码版的话术正文（demo: 「起始 68.4 → 最后一天 64.6kg ｜ 打卡 26/30 天 ｜ 见证席 4 位」） */
function quoteBody(f) {
  if (!f) return '';
  const start = Number(f.startWeight);
  const end = f.curWeight === null || f.curWeight === undefined ? start : Number(f.curWeight);
  const checked = f.checkedDays || 0;
  const total = f.totalDays || f.days || 0;
  const wit = (f.witnesses || []).length;
  return '起始 ' + start + ' → 最后一天 ' + end + 'kg ｜ 打卡 ' + checked + '/' + total + ' 天 ｜ 见证席 ' + wit + ' 位';
}
