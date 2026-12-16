/**
 * 亏了 · 正式上线版 · 我的见证信用
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我当见证席能得到什么」（信用 / 匹配 / 荣誉，不是分钱）
 *
 * 【结构】
 *   ① 顶部三格（已见证 / 成立率 / 误报扣分）
 *   ② 见证能得到什么（信用分 / 优先匹配 / 荣誉展示）
 *   ③ 判定记录
 *   ④ 见证席资格
 *
 * 【⚠️ demo 的顶格数字是写死的】
 *   demo 里「96%」「12 个」是假数据。
 *   —— 这里全部从后端 GET /api/me/witness-earnings 读真实值。
 */
const api = require('../../utils/api');
/* ⚠️ 2026-12-05：日期口径统一走 utils/date.js */
const dateUtil = require('../../utils/date');
const nav = require('../../utils/nav');

Page({
  data: {
    loading: true,
    summary: null,
    records: [],
    creditTotal: 0,
    creditText: '—',
    honorCount: 0,
  },

  onLoad() {
    this.load();
  },

  load() {
    const that = this;
    api.get('/api/me/witness-earnings').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data || {};
      const summary = d.summary || {};
      const records = (d.records || []).map(function (r) {
        return {
          id: r.id,
          flagTitle: r.flagTitle || 'Flag',
          node: r.node || '',
          decisionText: r.decision === 'pass' ? '通过' : '不通过',
          decidedText: formatTime(r.decidedAt),
          deltaText: (r.delta > 0 ? '+' : '') + (r.delta || 0),
          deltaCls: r.delta > 0 ? 'brand' : 'muted',
        };
      });

      /* 信用分：demo 的 B1 是「本周 +24」 */
      const credits = d.credits || [];
      const total = credits.reduce(function (s, c) { return s + (c.delta || 0); }, 0);
      const week = credits.filter(function (c) {
        return isThisWeek(c.createdAt);
      }).reduce(function (s, c) { return s + (c.delta || 0); }, 0);

      that.setData({
        loading: false,
        summary: summary,
        records: records,
        creditTotal: total > 0 ? '+' + total : (total || 0),
        creditText: week > 0 ? '+' + week : '0',
        honorCount: records.filter(function (r) { return r.delta > 0; }).length,
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  goWitness() {
    wx.switchTab({
      url: '/pages/witnessPanel/witnessPanel',
      fail: function () {
        wx.navigateTo({ url: '/pages/witnessPool/witnessPool' });
      },
    });
  },

  onBack() {
    nav.safeBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 时间 → 'YYYY-MM-DD HH:mm'
 *  ⚠️ 2026-12-05：改用 utils/date.js 的 fmtSmart 统一口径。
 *    原来固定输出 "2026-11-05 10:00"（年份月日全带，很占地方）。
 *    现在按留言区的同一套口径：
 *      今天 → "10:00"   昨天 → "昨天 10:00"
 *      今年 → "11-05 10:00"   往年 → "2025-11-05 10:00"
 */
function formatTime(t) {
  if (!t) return '';
  return dateUtil.fmtSmart(t);
}

/** 是不是本周（周一为一周之始）
 *  ⚠️ 2026-12-16：后端时间都是 UTC ISO 串，parseServerTime 会转成正确时刻；
 *    老写法把「T07:10:51Z」截成 07:10 直接当本地时间 → 早 8 小时。 */
function isThisWeek(t) {
  if (!t) return false;
  const d = dateUtil.parseServerTime(t);
  if (!d) return false;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const wd = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - wd);
  return d.getTime() >= start.getTime();
}
