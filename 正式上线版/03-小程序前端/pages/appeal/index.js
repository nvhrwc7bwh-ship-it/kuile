/**
 * 亏了 · 正式上线版 · 客服 / 申诉
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我提的东西现在到哪一步了」
 *
 * 【结构对齐 demo: PAGES.appeal】
 *   ① 正在进行的申诉（状态 + 进度步骤条）
 *   ② 我提的异议
 *   ③ 已结案
 *   ④ 「我要申诉」五个入口
 *   ⑤ 受理时限
 *
 * 【⚠️ 为什么这一页的数据来自两个接口】
 *   demo 里「申诉」和「异议」是两套 STATE（f.appeal / STATE.objections），
 *   但在正式版它们共用一张 objection 表 —— 区别只在 type。
 *   —— 所以这里拉一次 /api/me/appeals，按状态分成三组：
 *      审核中 / 异议 / 已结案。
 *
 * 【⚠️ 五个入口都是真能点的】
 *   demo 里那五行是 <div class="row tap">（没有 data-act / data-go）——
 *   点了什么都不发生，是死链。
 *   —— 正式版每一行都跳到对应的地方：
 *      · 「被判负 / 判负有异议」→ 异议页
 *      · 「押金扣收有异议」   → 异议页
 *      · 「打卡被判定无效」   → 异议页
 *      · 「信用分申诉」       → 异议页
 *      · 「异议 / 留言处理」 → 异议页
 *   —— 全部落到 /pages/objection（那儿能真填理由、真提交）。
 */
const api = require('../../utils/api');
/* ⚠️ 2026-12-05：日期口径统一走 utils/date.js */
const dateUtil = require('../../utils/date');

/* 五个申诉入口（demo 里是静态的五个 row tap） */
const ENTRIES = [
  { key: 'verdict', title: '被判负 / 判负有异议' },
  { key: 'deposit', title: '押金扣收有异议' },
  { key: 'checkin', title: '打卡被判定无效', sub: '24 小时补交视频通道' },
  { key: 'credit', title: '信用分申诉' },
  { key: 'message', title: '异议 / 留言处理' },
];

Page({
  data: {
    loading: true,
    reviewing: [],
    objections: [],
    closed: [],
    entries: ENTRIES,
  },

  onLoad() {
    this.load();
  },

  onShow() {
    if (!this.data.loading) this.load();
  },

  load() {
    const that = this;
    return api.get('/api/me/appeals').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const list = (res.data.list || []).map(function (a) {
        return {
          id: a.id,
          flagTitle: a.flagTitle,
          typeText: typeText(a.type),
          statusText: a.statusText,
          statusCls: a.statusCls,
          reasonText: reasonText(a.reasonCode),
          content: a.content,
          createdText: formatDate(a.createdAt),
          submittedText: formatDate(a.createdAt),
          /* pending = 还在流程里 */
          open: a.status === 'pending',
        };
      });

      that.setData({
        loading: false,
        /* 审核中 —— 步骤条推到「人工复核」 */
        reviewing: list.filter(function (a) { return a.open; }),
        /* 我提的异议 —— type='doubt' 的那些 */
        objections: list.filter(function (a) { return a.type === 'doubt'; }),
        /* 已结案 —— 其余的 */
        closed: list.filter(function (a) { return !a.open && a.type !== 'doubt'; }),
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 交互 ---------------- */

  goEntry() {
    /* 五个入口都落到异议页 —— 那里能真填理由、真提交 */
    wx.navigateTo({ url: '/pages/objection/index' });
  },

  onBack() {
    wx.navigateBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 异议类型 → 文案 */
function typeText(type) {
  if (type === 'doubt') return '质疑';
  return '举报';
}

/** 理由代码 → 文案（跟 demo 的 OBJECTION_REASONS 一致） */
function reasonText(code) {
  const map = {
    weight_fake: '体重造假',
    photo_fake: '照片造假',
    identity_fake: '身份不符',
    other: '其它理由',
  };
  return map[code] || '其它理由';
}

/** 日期 → 「11-15」
 *  ⚠️ 2026-12-05：改用 utils/date.js 的 fmtSmart 统一口径。
 *    原来这里只是把 "2026-11-15 09:30:00" 切前 10 位再切掉年份，
 *    给出 "11-15" —— 看不出是今年的还是去年的。
 *    现在按留言区的同一套口径：
 *      今天 → "09:30"   昨天 → "昨天 09:30"
 *      今年 → "11-15 09:30"   往年 → "2025-11-15 09:30"
 */
function formatDate(t) {
  if (!t) return '—';
  return dateUtil.fmtSmart(t);
}
