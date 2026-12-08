/**
 * 亏了 · 正式上线版 · 得分明细
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我的信用分为什么加 / 为什么扣」
 *
 * 【口径 · 2026-12-08】
 *   字少、不杂：一行标题 + 可选局名 + 右侧加减分 + 日期。
 *   数据：GET /api/me/credit-logs
 */
const api = require('../../utils/api');

/* 后端未更新时的兜底文案（与 /api/me/credit-logs 对齐） */
const EVENT_LABEL = {
  flag_success_7: '完成 7 天 Flag',
  flag_success_14: '完成 14 天 Flag',
  flag_success_30: '完成 30 天 Flag',
  flag_success_90: '完成 90 天 Flag',
  flag_fail_7: '7 天 Flag 没成',
  flag_fail_14: '14 天 Flag 没成',
  flag_fail_30: '30 天 Flag 没成',
  flag_fail_90: '90 天 Flag 没成',
  flag_cheat: '局内作弊',
  flag_post_review: '事后补扣',
  milestone_7day: '满 7 天奖励',
  witness_pass: '见证通过',
  witness_cheat: '见证抓到作弊',
  witness_false: '见证误判',
  witness_missed: '见证漏判',
  witness_doubt: '见证存疑',
  witness_norespond: '见证未响应',
  supervisor_upheld: '监督成立',
  supervisor_reject: '监督不成立',
};

Page({
  data: {
    loading: true,
    list: [],
  },

  onShow() {
    this.load();
  },

  load() {
    const that = this;
    return api.get('/api/me/credit-logs').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false, list: [] });
        return;
      }
      const list = (res.data.list || []).map(function (row) {
        const d = Number(row.delta) || 0;
        return {
          id: row.id,
          title: row.title || EVENT_LABEL[row.event] || '信用变动',
          sub: row.sub || '',
          deltaText: d > 0 ? ('+' + d) : String(d),
          deltaCls: d > 0 ? 'up' : (d < 0 ? 'down' : 'zero'),
          dateText: formatDate(row.createdAt),
        };
      });
      that.setData({ loading: false, list: list });
    }).catch(function () {
      that.setData({ loading: false, list: [] });
    });
  },

  onBack() {
    wx.navigateBack({ fail: function () { wx.switchTab({ url: '/pages/me/index' }); } });
  },
});

/** 只要月-日，够辨认、不占行 */
function formatDate(t) {
  if (!t) return '';
  const s = String(t).replace('T', ' ');
  if (s.length >= 10) return s.slice(5, 10);
  return s;
}
