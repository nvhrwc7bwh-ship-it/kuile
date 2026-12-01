/**
 * 亏了 · 正式上线版 · 发起成功
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我刚立下的这个 Flag 长什么样、接下来 24 小时我要干什么」
 *
 * 【结构对齐 demo: PAGES.created】
 *   ① 立据（voucher）—— 承诺本身
 *   ② 「分享出去」按钮
 *   ③ 筹备期倒计时（真实的钟，逐秒递减）
 *   ④ 见证席进度 + 两个招人动作
 *   ⑤ 「进入首页」
 *
 * 【⚠️ 关键约束：筹备期里这一局还不能打卡】
 *   目标、周期、押金在提交那一刻就锁定了，
 *   这 24 小时唯一能做的事是【找见证人】——
 *   所以这个页面从头到尾没有「今日打卡」按钮。
 *
 * 【倒计时为什么放在 JS 里而不是服务端】
 *   倒计时要【逐秒递减】，服务端只能给一个截止时刻。
 *   截止时刻是 prepEndAt（毫秒时间戳），
 *   剩下的是前端每秒重算 —— 这是纯展示逻辑，不涉及任何状态变更。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');

/* 见证席坑位上限（跟后端 R.WITNESS_MAX 一致，见 utils/store.js） */
const WITNESS_MAX = store.WITNESS_MAX;

/* 档位 → 展示名 */
const TIER_NAME = { T0: '独自打卡', T1: '轻见证', T2: '标准见证', T3: '强见证' };

Page({
  data: {
    flagId: '',
    flag: null,
    loading: true,

    /* ---- 立据卡上的派生文案 ---- */
    voucherNo: '——',
    voucherTime: '——',
    depositText: '',
    depositLine: '',
    depositShort: '',

    /* ---- 见证席 ---- */
    tier: '',
    accepted: 0,
    pending: 0,
    slots: 0,
    slotPercent: 0,
    witnessMax: WITNESS_MAX,   /* 坑位总数（wxml 里显示「已占 N/10」）*/

    /* ---- 召集令 ---- */
    recruitOn: false,
    /* ⚠️ 2026-12-01：按钮上不再显示「N 人报名」，
     *   所以 appCount 这个字段在这一页没有用了（原来一直是 0，没赋值过）——
     *   删掉，免得以后有人以为这里能拿到报名人数。
     *   报名人数在首页的「收到申请」格和报名情况半屏里能看到。 */

    /* ---- 倒计时 ---- */
    remainText: '--:--:--',
    remainMs: 0,
  },

  onLoad(options) {
    this.setData({ flagId: options.id || '' });
    this.load();
  },

  onUnload() {
    this.clearTimer();
  },

  onHide() {
    this.clearTimer();
  },

  onShow() {
    /* 从后台回到前台，倒计时要接着走 —— 用截止时刻重算，不靠累加 */
    if (this.data.remainMs > 0) this.tick();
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
      const witnesses = f.witnesses || [];
      const accepted = witnesses.filter(function (w) {
        return w.status === 'accepted';
      }).length;
      const pending = witnesses.filter(function (w) {
        return w.status === 'invited' || w.status === 'pending';
      }).length;

      const deposit = Number(f.depositPaid !== undefined ? f.depositPaid : f.deposit) || 0;
      const zero = deposit === 0;

      that.setData({
        loading: false,
        flag: f,
        /* ⚠️ makeVoucherNo 是【模块级函数】，不是页面方法 ——
         *   写成 that.makeVoucherNo(...) 会抛
         *   "that.makeVoucherNo is not a function"，整页加载失败。
         *   这里直接调用模块级函数。 */
        voucherNo: makeVoucherNo(f.id),
        voucherTime: formatStamp(f.createdAt),
        depositText: zero ? '首次免费 · 押金 0 元' : '押金 ' + deposit + ' 元已交',
        depositLine: zero ? '0 元（首次免费）' : deposit + ' 元（已支付）',
        depositShort: zero ? '押金 0 元' : '押金 ' + deposit + ' 元',
        tier: TIER_NAME[f.tier] || f.tier || '',
        accepted: accepted,
        pending: pending,
        slots: accepted + pending,
        slotPercent: Math.min(100, Math.round((accepted / WITNESS_MAX) * 100)),
      });

      that.startTimer(f.prepEndAt);
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 倒计时 ---------------- */

  startTimer(prepEndAt) {
    this.clearTimer();
    if (!prepEndAt) return;
    this.setData({ remainMs: Math.max(0, prepEndAt - Date.now()) });
    this.tick();
    /* 每秒重算一次 —— 不用累加，避免页面被挂起后时间对不上 */
    this._timer = setInterval(function () {
      this.setData({ remainMs: Math.max(0, prepEndAt - Date.now()) });
      this.tick();
    }.bind(this), 1000);
  },

  clearTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  },

  tick() {
    const ms = this.data.remainMs;
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    this.setData({
      remainText: pad2(h) + ':' + pad2(m) + ':' + pad2(s),
    });
  },

  /* ---------------- 交互 ---------------- */

  /**
   * 「分享出去」→ 真的跳到分享页
   * ⚠️ 分享页（pages/share）用的是已有的 GET /api/flags/:id/voucher 接口，
   *    后端不用动。
   */
  share() {
    if (!this.data.flagId) return;
    wx.navigateTo({ url: '/pages/share/index?id=' + this.data.flagId });
  },

  /** 召集令：点一下就地发布，再点看报名情况 */
  toggleRecruit() {
    const that = this;
    if (this.data.recruitOn) {
      wx.showToast({ title: '报名情况见下方', icon: 'none' });
      return;
    }
    api.post('/api/witness/recruit', { flagId: this.data.flagId }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '召集令已发布', icon: 'success' });
        that.setData({ recruitOn: true });
      }
    }).catch(function () {});
  },

  goWitnessPool() {
    wx.navigateTo({ url: '/pages/witnessPool/index?flagId=' + this.data.flagId });
  },

  goHome() {
    wx.switchTab({ url: '/pages/index/index' });
  },

  onBack() {
    wx.navigateBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 两位补零 */
function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

/**
 * 立据编号（demo 里写死「A7K3M9」）
 * ---------------------------------------------------------------------------
 *   正式版要【每局一个稳定编号】——
 *   用户会拿这个号去举报、去对账，必须唯一且长期不变。
 *   这里从 flag id 生成一个 6 位大写字母数字串。
 */
function makeVoucherNo(flagId) {
  const s = String(flagId || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0;
  }
  const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += CHARS[h % CHARS.length];
    h = Math.floor(h / CHARS.length) + 7919;
  }
  return out;
}

/** 时间戳 → 「2026-11-29 19:47」 */
function formatStamp(t) {
  if (!t) return '——';
  const d = new Date(t);
  if (isNaN(d.getTime())) return String(t);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
