/**
 * 亏了 · 正式上线版 · 打卡成功
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「刚才那张卡打卡成功了，我现在的数据是哪些」
 *
 * 【结构对齐 demo: PAGES.checkinDone】
 *   ① 一个大圆勾 + 「打卡成功」+ 连续天数
 *   ② 三格数据（今日体重 / 累计变化 / 打卡天数）
 *   ③ 「刚刚也发了的人」（普通日；末日完成页不显示，避免抢戏）
 *   ④ 「回到首页」
 *
 * 【⚠️ 2026-12-08 · 最后一天】
 *   checkedDays === totalDays → 当成「这一局打卡走完了」：
 *     · 文案改成励志恭喜（说到做到）
 *     · 播一两波全屏轻量烟花
 *     · 不挂「刚刚也发了的人」
 *
 * 【⚠️ 数据来源】
 *   打卡提交后重新拉 GET /api/flags/:id —— 拿整局最新状态。
 */
const api = require('../../utils/api');
const { buildFinaleBursts, finaleDurationMs } = require('../../utils/finaleFireworks');
const nav = require('../../utils/nav');

Page({
  data: {
    flagId: '',
    flag: null,
    loading: true,
    changedText: '0.0',
    milestoneText: '',
    others: [],
    /* 最后一天完成态 */
    isFinale: false,
    navTitle: '打卡成功',
    heroTitle: '打卡成功',
    heroSub: '',
    showFireworks: false,
    finaleBursts: [],
  },

  onLoad(options) {
    this.setData({ flagId: options.id || '' });
    this.load();
  },

  onUnload() {
    if (this._fwTimer) clearTimeout(this._fwTimer);
  },

  load() {
    const that = this;
    if (!this.data.flagId) {
      this.setData({ loading: false });
      return;
    }
    return api.get('/api/flags/' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const f = res.data;

      /* 累计变化 = 起始体重 - 当前体重 */
      const start = Number(f.startWeight) || 0;
      const cur = Number(f.curWeight) || 0;
      const changed = (start - cur).toFixed(1);

      const checked = Number(f.checkedDays) || 0;
      const total = Number(f.totalDays) || 0;
      const isFinale = total > 0 && checked >= total;
      const streak = Number(f.streak) || checked;

      that.setData({
        loading: false,
        flag: f,
        changedText: changed,
        isFinale: isFinale,
        navTitle: isFinale ? '说到做到' : '打卡成功',
        heroTitle: isFinale ? '说到做到' : '打卡成功',
        heroSub: isFinale
          ? (total + ' 天打卡全部完成。从第一天到最后一天，你没有缺席。')
          : ('连续打卡 ' + streak + ' 天'),
      });

      if (isFinale) {
        that.playFinaleFireworks();
      } else {
        that.loadOthers();
      }
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /** 末日烟花：两波绽放，约 5 秒后收掉 */
  playFinaleFireworks() {
    const that = this;
    if (this._fwTimer) clearTimeout(this._fwTimer);
    this.setData({
      showFireworks: true,
      finaleBursts: buildFinaleBursts(),
    });
    this._fwTimer = setTimeout(function () {
      that.setData({ showFireworks: false, finaleBursts: [] });
    }, finaleDurationMs());
  },

  /**
   * 「刚刚也发了的人」—— 仅普通打卡日
   */
  loadOthers() {
    const that = this;
    return api.get('/api/flags?view=latest&limit=10').then(function (res) {
      if (!res || res.code !== 0) return;
      const list = (res.data.list || []).filter(function (f) {
        return f.id !== that.data.flagId;
      });

      const others = list.slice(0, 3).map(function (f) {
        return {
          id: f.id,
          name: (f.user && f.user.name) || '有人',
          day: f.checkedDays || 1,
          weight: f.curWeight || '',
        };
      });
      that.setData({ others: others });
    }).catch(function () {
      /* 这一块失败不影响主流程 —— 静默跳过 */
    });
  },

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  goHome() {
    nav.goHome();
  },

  onBack() {
    nav.safeBack();
  },
});
