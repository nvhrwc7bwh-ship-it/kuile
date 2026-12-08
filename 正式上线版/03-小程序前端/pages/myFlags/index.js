/**
 * 亏了 · 正式上线版 · 我的记录
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我立过哪些 Flag、现在什么状态、还剩多少天」
 *
 * 【结构 · 2026-12-08】
 *   ① 普通导航：返回 + 「我的记录」
 *   ② 进行中 / 已结束 / 其它 三组记录卡
 *   ③ 本页不放「立 Flag」入口
 *
 * 【⚠️ 关于派生字段】
 *   卡片上的「距目标」「还剩几天」「进度百分比」这些，
 *   全部在 JS 里一次算好，WXML 只负责贴上去 ——
 *   这跟第一阶段踩的坑一致（页面只显示，不做判断）。
 *   原因：WXML 里写嵌套三元会非常难读，
 *   而且「还剩几天」这种要算的逻辑放在视图层容易算错一次到处错。
 */
const api = require('../../utils/api');

/* 档位 → 展示名（demo 的 TIER_META） */
const TIER_NAME = { T0: '独自打卡', T1: '轻见证', T2: '标准见证', T3: '强见证' };

/* 状态 → { 文案, 徽标类 }（demo 的 statusPill） */
const STATUS_MAP = {
  prep: { text: '筹备中', cls: 'tag-outline' },
  running: { text: '进行中', cls: 'tag-brand' },
  settling: { text: '结算中', cls: 'tag-amber' },
  success: { text: '达标', cls: 'tag-mint' },
  failed: { text: '未达标', cls: 'tag-gray' },
  broken: { text: '断卡', cls: 'tag-gray' },
  cancelled: { text: '已取消', cls: 'tag-gray' },
};

Page({
  data: {
    loading: true,
    total: 0,
    active: [],
    done: [],
    other: [],
  },

  onShow() {
    this.load();
  },

  onPullDownRefresh() {
    const that = this;
    this.load().then(function () { wx.stopPullDownRefresh(); });
  },

  load() {
    const that = this;
    return api.get('/api/flags/my').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const list = res.data.list || [];
      that.setData({
        loading: false,
        total: list.length,
        active: that.pick(list, ['running', 'settling']),
        done: that.pick(list, ['success', 'failed', 'cancelled']),
        other: that.pick(list, ['broken']),
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* 按状态挑出某一组 */
  pick(list, statuses) {
    const that = this;
    return list.filter(function (f) {
      return statuses.indexOf(f.status) >= 0;
    }).map(function (f) { return that.decorate(f); });
  },

  /**
   * 给一张记录卡补上派生字段
   * ---------------------------------------------------------------------------
   * ⚠️ 为什么全在这里算
   *   「还剩几天」要按【结束日 - 今天】算，
   *   「进度」要按 checkedDays / totalDays 算，
   *   「距目标」要按 curWeight - targetWeight 算。
   *   这三个都是【纯计算】，没有一次请求，
   *   在 JS 里算一次、WXML 里贴，比在 WXML 里写表达式稳得多。
   */
  decorate(f) {
    /* 2026-12-07：最后一天已打卡通过 → 待结算（后端算好 waitingSettle） */
    const m = f.waitingSettle
      ? { text: '待结算', cls: 'tag-amber' }
      : (STATUS_MAP[f.status] || STATUS_MAP.running);

    const totalDays = f.totalDays || f.days || 1;
    const checked = f.checkedDays || 0;
    const progress = Math.round((checked / totalDays) * 100);

    /* 还剩几天 —— 按结束日算，结束日当天算第 0 天 */
    const leftDays = daysBetweenToday(f.endDate);

    /* 距目标还差多少 kg */
    const cur = Number(f.curWeight);
    const target = Number(f.targetWeight);
    const need = (cur > 0 && target > 0) ? (cur - target).toFixed(1) : '—';

    const success = f.status === 'success';
    const done = success || f.status === 'failed' || f.status === 'cancelled';

    /* 押金文案：0 元是「首次免费」 */
    const deposit = Number(f.depositPaid !== undefined ? f.depositPaid : f.deposit) || 0;
    const depositText = deposit === 0 ? '押金 ¥0' : '押金 ¥' + deposit;

    return Object.assign({}, f, {
      tagText: m.text,
      tagCls: m.cls,
      tierName: TIER_NAME[f.tier] || f.tier || '',
      progress: Math.max(0, Math.min(100, progress)),
      leftDays: leftDays,
      needText: success ? '挣回了' : (need + ' kg'),
      success: success,
      depositText: depositText,
      /* 起始日只显示到月日（demo: f.start.slice(5)） */
      startText: shortDate(f.startDate),
      watchText: (f.watchCount || 0) + ' 人监督',
      /* 筹备中 / 进行中可取消；待结算不可（跟后端 cancelFlag 对齐） */
      canCancel: (f.status === 'running' || f.status === 'prep') && !f.waitingSettle,
    });
  },

  /* ---------------- 跳转 ---------------- */

  onBack() {
    wx.navigateBack({ fail: function () { wx.switchTab({ url: '/pages/me/index' }); } });
  },

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  /* ---------------- 取消 Flag ---------------- */

  doCancel(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;

    const that = this;
    const all = [].concat(this.data.active || [], this.data.done || [], this.data.other || []);
    let hit = null;
    for (let i = 0; i < all.length; i++) {
      if (all[i].id === id) { hit = all[i]; break; }
    }
    const deposit = (hit && hit.depositPaid != null && hit.depositPaid !== '')
      ? (Number(hit.depositPaid) || 0)
      : (Number(hit && hit.deposit) || 0);
    let rate = Number(hit && hit.failRate) || 0;
    if (!rate || rate <= 0) {
      try {
        const store = require('../../utils/store');
        const u = store.get('user') || {};
        rate = Number(u.failRate) || 0;
      } catch (e) { rate = 0; }
    }
    if (!rate || rate <= 0) rate = 0.35;
    if (rate > 1) rate = rate / 100;

    let content = '取消即视为失败，押金将按约定比例扣除。确定吗？';
    if (deposit <= 0) {
      content = '取消即视为失败，这一局无实收押金。确定取消吗？';
    } else {
      content = '取消即视为失败。将扣约 ¥' + Math.round(deposit * rate)
        + '（押金 ¥' + deposit + ' × ' + Math.round(rate * 100) + '%），余额原路退回。确定吗？';
    }

    wx.showModal({
      title: '取消这个 Flag',
      content: content,
      confirmText: '确定取消',
      confirmColor: '#C9302D',
      success: function (r) {
        if (!r.confirm) return;
        api.post('/api/flags/' + id + '/cancel').then(function (res) {
          if (res && res.code === 0) {
            wx.showToast({ title: '已取消', icon: 'success' });
            that.load();
          }
        }).catch(function () {});
      },
    });
  },

  /** 空函数 —— 阻止卡片内点击冒泡到卡片本身的跳转 */
  noop() {},
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 距今天还有几天（结束日当天算 0 天） */
function daysBetweenToday(endDate) {
  if (!endDate) return 0;
  const end = new Date(endDate + 'T00:00:00');
  if (isNaN(end.getTime())) return 0;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((end - today) / 86400000);
  return diff > 0 ? diff : 0;
}

/** 日期只留到月日（demo: f.start.slice(5) → 「11-14」） */
function shortDate(d) {
  if (!d) return '';
  const s = String(d);
  return s.length >= 10 ? s.slice(5, 10) : s;
}
