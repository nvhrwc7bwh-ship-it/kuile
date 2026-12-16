/**
 * 亏了 · 正式上线版 · 打卡成功
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「刚才那张卡打卡成功了，我现在的数据是哪些」
 *
 * 【普通日】
 *   大圆勾 + 打卡成功 + 连续天数 + 三格 + 回到首页
 *
 * 【末日 · 打卡天数走完 · 2026-12-14】
 *   按结算结果分三态（烟花 / 文案 / 按钮不同）：
 *     · success —— 恭喜你，说到做到 · 押金退还说明 · 查看这一局
 *     · fail    —— 再接再厉 · 扣/退说明 · 查看这一局（无烟花）
 *     · waiting —— 打卡全部打完了 · 还要等结算 · 等待结算（有烟花）
 *
 * 【⚠️ 数据来源】
 *   打卡提交后重新拉 GET /api/flags/:id —— 拿整局最新状态。
 *   无见证局末日可能刚结算完；若仍 running，短延迟再拉一次。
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
    /* 末日完成态 */
    isFinale: false,
    finaleMode: '', /* success | fail | waiting | '' */
    navTitle: '打卡成功',
    heroTitle: '打卡成功',
    heroLines: [],
    heroIcon: 'check',
    heroIconColor: '#3F7A58',
    ctaText: '回到首页',
    ctaAction: 'home', /* home | flag | wait */
    showFireworks: false,
    finaleBursts: [],
  },

  onLoad(options) {
    this.setData({ flagId: options.id || '' });
    this.load();
  },

  onUnload() {
    if (this._fwTimer) clearTimeout(this._fwTimer);
    if (this._retryTimer) clearTimeout(this._retryTimer);
  },

  load(isRetry) {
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
      const view = that.buildView(f);

      that.setData(Object.assign({ loading: false, flag: f }, view));

      /* 末日刚打完、结算可能晚半拍 → 再拉一次 */
      if (view.isFinale && view.finaleMode === 'waiting' && !isRetry) {
        that._retryTimer = setTimeout(function () {
          that.load(true);
        }, 800);
        return;
      }

      if (view.isFinale && (view.finaleMode === 'success' || view.finaleMode === 'waiting')) {
        that.playFinaleFireworks();
      } else if (!view.isFinale) {
        that.loadOthers();
      }
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 根据局状态拼英雄区 / CTA
   */
  buildView(f) {
    const start = Number(f.startWeight) || 0;
    const cur = Number(f.curWeight) || 0;
    const target = Number(f.targetWeight) || 0;
    const changed = (start - cur).toFixed(1);
    const checked = Number(f.checkedDays) || 0;
    const total = Number(f.totalDays) || 0;
    const streak = Number(f.streak) || checked;
    const isFinale = total > 0 && checked >= total;

    if (!isFinale) {
      return {
        changedText: changed,
        isFinale: false,
        finaleMode: '',
        navTitle: '打卡成功',
        heroTitle: '打卡成功',
        heroLines: ['连续打卡 ' + streak + ' 天'],
        heroIcon: 'check',
        heroIconColor: '#3F7A58',
        ctaText: '回到首页',
        ctaAction: 'home',
      };
    }

    const status = f.status || '';
    let finaleMode = 'waiting';
    if (status === 'success') finaleMode = 'success';
    else if (status === 'failed' || status === 'cancelled') finaleMode = 'fail';
    else if (f.waitingSettle || status === 'settling' || status === 'running') {
      finaleMode = 'waiting';
    }

    const weightLine = (cur > 0 && target > 0)
      ? ('最终 ' + cur + ' kg · 目标 ' + target + ' kg')
      : '';

    /* 押金句：只写真收过钱的局（free / 未付不作废展示） */
    const isFree = f.depositStatus === 'free' || f.depositStatus === 'none';
    const paid = isFree ? 0 : (Number(f.depositPaid) || 0);
    const lost = Number(f.lostAmount) || 0;
    const refund = Math.max(0, Math.round((paid - lost) * 100) / 100);

    let navTitle = '打卡已走完';
    let heroTitle = '打卡全部打完了';
    let heroLines = [];
    let heroIcon = 'check';
    let heroIconColor = '#FF6B00';
    let ctaText = '等待结算';
    let ctaAction = 'wait';

    if (finaleMode === 'success') {
      navTitle = '恭喜你，说到做到';
      heroTitle = '恭喜你，说到做到';
      heroLines = [];
      if (weightLine) heroLines.push(weightLine);
      heroLines.push('目标达成');
      if (paid > 0) {
        heroLines.push('押金 ' + paid + ' 元预计 1 个工作日内原路退还');
      }
      ctaText = '查看这一局';
      ctaAction = 'flag';
    } else if (finaleMode === 'fail') {
      navTitle = '再接再厉';
      heroTitle = '再接再厉';
      heroIcon = 'alert';
      heroIconColor = '#9A3236';
      heroLines = [];
      heroLines.push(f.outcomeText || '这一局没做成');
      if (weightLine) heroLines.push(weightLine);
      if (paid > 0) {
        heroLines.push(
          '已扣除 ' + lost + ' 元，剩余 ' + refund + ' 元预计 1 个工作日内原路退还'
        );
      }
      ctaText = '查看这一局';
      ctaAction = 'flag';
    } else {
      /* waiting */
      navTitle = '打卡已走完';
      heroTitle = '打卡全部打完了';
      heroLines = [
        '这一局还在结算中',
        '见证人判定或审核结束后会出最终结果',
      ];
      if (weightLine) heroLines.unshift(weightLine);
      ctaText = '等待结算';
      ctaAction = 'wait';
    }

    return {
      changedText: changed,
      isFinale: true,
      finaleMode: finaleMode,
      navTitle: navTitle,
      heroTitle: heroTitle,
      heroLines: heroLines,
      heroIcon: heroIcon,
      heroIconColor: heroIconColor,
      ctaText: ctaText,
      ctaAction: ctaAction,
    };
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

  loadOthers() {
    const that = this;
    return api.get('/api/flags?view=latest&limit=10').then(function (res) {
      if (!res || res.code !== 0) return;
      const list = (res.data.list || []).filter(function (f) {
        return f.id !== that.data.flagId;
      });

      const others = list.slice(0, 3).map(function (f) {
        const name = (f.user && f.user.name) || '有人';
        return {
          id: f.id,
          name: name,
          initial: name ? name[0] : '?',
          /* 用对方真实头像；没有再退回首字 */
          avatar: (f.user && f.user.avatar) || '',
          day: f.checkedDays || 1,
          weight: f.curWeight || '',
        };
      });
      that.setData({ others: others });
    }).catch(function () { /* 静默 */ });
  },

  goFlag(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: '/pages/flag/index?id=' + id });
  },

  onCta() {
    const action = this.data.ctaAction;
    if (action === 'flag' || action === 'wait') {
      const id = this.data.flagId;
      if (id) {
        wx.redirectTo({ url: '/pages/flag/index?id=' + id });
        return;
      }
    }
    nav.goHome();
  },

  goHome() {
    nav.goHome();
  },

  onBack() {
    nav.safeBack();
  },
});
