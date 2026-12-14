/**
 * 亏了 · 正式上线版 · 我监督的局
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我盯着哪些局」
 *
 * 【结构对齐 demo: PAGES.subs】
 *   ① 「进行中」：筹备中 / 进行中 / 结算中（按监督时间新→旧）
 *   ② 「已结束」：挣了 / 亏了 / 已取消（按结束时间新→旧，沉底）
 *   ③ 空态
 *
 * 【⚠️ 「取消监督」必须二次确认】
 *   demo 的用户口径：「把右边的按钮改为『取消监督』，
 *   用户点击后，小窗二次确认。」
 *
 * 【数据来源】
 *   GET /api/social/subscribed
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

/* 状态 → { 文案, 徽标类, 进度条类 }（demo 的 statusPill） */
const STATUS_MAP = {
  prep: { text: '筹备中', cls: 'tag-outline', bar: 'amber' },
  running: { text: '进行中', cls: 'tag-brand', bar: 'mint' },
  settling: { text: '结算中', cls: 'tag-amber', bar: 'amber' },
  success: { text: '达标', cls: 'tag-mint', bar: '' },
  failed: { text: '未达标', cls: 'tag-gray', bar: 'rose' },
  cancelled: { text: '已取消', cls: 'tag-gray', bar: '' },
};

/* 进行中组内：筹备 → 进行 → 结算 */
const ACTIVE_RANK = { prep: 0, running: 1, settling: 2 };

Page({
  data: {
    loading: true,
    active: [],
    done: [],
    total: 0,
  },

  onLoad() {
    this.load();
  },

  onShow() {
    /* 从广场监督完回来，列表要刷新 */
    if (!this.data.loading) this.load();
  },

  load() {
    const that = this;
    return api.get('/api/social/subscribed').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      that.applyList(res.data.list || []);
      that.setData({ loading: false });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  reload() {
    const that = this;
    return api.get('/api/social/subscribed').then(function (res) {
      if (!res || res.code !== 0) return;
      that.applyList(res.data.list || []);
    }).catch(function () {});
  },

  /**
   * 拆成「进行中 / 已结束」两组并排序
   * ---------------------------------------------------------------------------
   * · 进行中：prep / running / settling —— 先按状态档，同档按监督时间新→旧
   * · 已结束：success / failed / cancelled —— 按结束时间新→旧沉底
   */
  applyList(raw) {
    const that = this;
    const active = [];
    const done = [];

    (raw || []).forEach(function (f) {
      const row = that.decorate(f);
      if (row.settled || row.status === 'success' || row.status === 'failed' || row.status === 'cancelled') {
        done.push(row);
      } else {
        active.push(row);
      }
    });

    active.sort(function (a, b) {
      const ra = ACTIVE_RANK[a.status] != null ? ACTIVE_RANK[a.status] : 9;
      const rb = ACTIVE_RANK[b.status] != null ? ACTIVE_RANK[b.status] : 9;
      if (ra !== rb) return ra - rb;
      return ts(b.watchedAt) - ts(a.watchedAt);
    });

    done.sort(function (a, b) {
      const ta = ts(a.settledAt) || ts(a.endDate) || ts(a.watchedAt);
      const tb = ts(b.settledAt) || ts(b.endDate) || ts(b.watchedAt);
      return tb - ta;
    });

    this.setData({
      active: active,
      done: done,
      total: active.length + done.length,
    });
  },

  /** 给一行补上派生字段 */
  decorate(f) {
    const m = STATUS_MAP[f.status] || STATUS_MAP.running;
    const total = f.totalDays || 1;
    const settled = !!(f.settled) || f.status === 'success' || f.status === 'failed' || f.status === 'cancelled';
    return Object.assign({}, f, {
      settled: settled,
      statusText: m.text,
      pillCls: m.cls,
      barCls: m.bar,
      initial: (f.name || '?').slice(0, 1),
      /* 「12/30 天 · 剩 8 天」 */
      progressText: f.checkedDays + '/' + total + ' 天' + (settled ? '' : ' · 剩 ' + f.leftDays + ' 天'),
    });
  },

  /* ---------------- 跳转 ---------------- */

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goSquare() {
    wx.switchTab({ url: '/pages/square/index' });
  },

  /* ---------------- 取消监督 ---------------- */

  doUnsubscribe(e) {
    const that = this;
    const id = e.currentTarget.dataset.id;
    if (!id) return;

    wx.showModal({
      title: '取消监督',
      content: '取消之后，这一局的断卡和结局不再推给你。确定取消？',
      confirmText: '确定取消',
      confirmColor: '#C9302D',
      success: function (r) {
        if (!r.confirm) return;
        api.post('/api/social/flags/' + id + '/watch', { off: true }).then(function () {
          wx.showToast({ title: '已取消监督', icon: 'success' });
          that.reload();
        }).catch(function () {});
      },
    });
  },

  onBack() {
    nav.safeBack('/pages/square/index');
  },
});

/** 时间字段 → 毫秒；拿不到就 0 */
function ts(v) {
  if (!v) return 0;
  const n = new Date(v).getTime();
  return isNaN(n) ? 0 : n;
}
