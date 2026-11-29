/**
 * 亏了 · 正式上线版 · 打卡页
 * ===========================================================================
 * 【这个页面回答什么】
 *   「今天怎么打卡」——
 *     ① 拍一张【物证】照片（体重秤读数 + 手写今天的随机词）
 *     ② 填今天称的体重
 *     ③ 写一句心情 / 体悟（可选，最多 15 字）
 *     ④ 传几张生活照（可选，最多 3 张，第 1 张即封面）
 *     ⑤ 提交 → 服务器交给豆包 AI 判定 → 告诉你通过还是需要重拍
 *
 * 【跟 demo 对齐的三处】
 *   ① 随机词由【服务端下发】（demo 的「今日随机词 / 补卡随机词」）
 *      —— 词写进 checkin.random_word，同一天稳定、不同天不同，
 *         旧照片没法复用。
 *   ② 打卡照是【必填】：没拍就不能提交（补充照不能替代它）。
 *   ③ 补卡复用本页：只是顶部多一行提示 + 标题/按钮文案不同，
 *      内容跟今日打卡【完全一致】。
 * ===========================================================================
 */
const api = require('../../utils/api');

/* 心情 / 体悟字数上限（需求规格 R2.11） */
const NOTE_MAX = 15;
/* 补充照片上限（需求规格 R2.6） */
const MAX_EXTRA = 3;

Page({
  data: {
    flagId: '',
    flag: null,

    /* 打卡对象 */
    dayIndex: 0,
    isMakeup: false,
    targetDateText: '',
    pageTitle: '今日打卡',

    /* 物证 */
    randomWord: '',
    weight: '',
    photoPath: '',

    /* 内容 */
    note: '',
    noteLength: 0,
    noteMax: NOTE_MAX,
    extraPhotos: [],
    maxExtraPhotos: MAX_EXTRA,

    /* UI */
    guideOpen: false,
    shotReady: false,
    submitting: false,
    result: null,      // 判定结果
  },

  onLoad(options) {
    const flagId = options.flagId || options.id;
    if (!flagId) {
      wx.showToast({ title: '缺少 Flag 参数', icon: 'none' });
      return;
    }
    this.setData({ flagId: flagId });
    this.loadFlag();
  },

  loadFlag() {
    const that = this;
    api.get('/api/flags/' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) return;
      const f = res.data;

      /* 找到今天该打的那一天：
         · 有 pending 的记录 → 打那一��（可能是补卡）
         · 没有 → 打今天 */
      const today = f.dayNow || 1;
      const pending = (f.checkins || []).filter(function (c) {
        return c.status === 'pending';
      })[0];
      const target = pending ? pending.day : today;
      const isMakeup = pending ? !!pending.isMakeup : false;

      that.setData({
        flag: f,
        dayIndex: target,
        isMakeup: isMakeup,
        pageTitle: isMakeup ? '补昨天的卡' : '今日打卡',
        targetDateText: pending && pending.date ? pending.date : '',
        randomWord: pending ? (pending.randomWord || '') : '',
        weight: pending && pending.weight ? String(pending.weight) : '',
        note: pending ? (pending.note || '') : '',
        noteLength: pending && pending.note ? pending.note.length : 0,
        extraPhotos: pending ? (pending.photos || []) : [],
      });
    }).catch(function () { /* 错误提示由 api 层统一处理 */ });
  },

  /* ---------------- 拍照（物证）---------------- */

  takePhoto() {
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: function (res) {
        const p = res.tempFiles[0].tempFilePath;
        that.setData({ photoPath: p, result: null, shotReady: true });
      },
      fail: function () { /* 用户取消 */ },
    });
  },

  /* ---------------- 表单 ---------------- */

  onWeightInput(e) {
    this.setData({ weight: e.detail.value });
  },

  onNoteInput(e) {
    const v = e.detail.value;
    /* ⚠️ 硬上限 15 字 —— 超了直接截断，不让用户提交超限内容 */
    const clipped = v.length > NOTE_MAX ? v.slice(0, NOTE_MAX) : v;
    this.setData({ note: clipped, noteLength: clipped.length });
  },

  /* ---------------- 打卡说明折叠 ---------------- */

  toggleGuide() {
    this.setData({ guideOpen: !this.data.guideOpen });
  },

  /* ---------------- 生活照 ---------------- */

  addExtra() {
    const that = this;
    if (this.data.extraPhotos.length >= MAX_EXTRA) {
      wx.showToast({ title: '最多 ' + MAX_EXTRA + ' 张', icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: function (res) {
        const p = res.tempFiles[0].tempFilePath;
        that.setData({ extraPhotos: that.data.extraPhotos.concat([{ url: p }]) });
      },
      fail: function () { /* 用户取消 */ },
    });
  },

  removeExtra(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const list = this.data.extraPhotos.slice();
    list.splice(idx, 1);
    this.setData({ extraPhotos: list });
  },

  setCover(e) {
    const idx = Number(e.currentTarget.dataset.index);
    if (idx <= 0) return;
    const list = this.data.extraPhotos.slice();
    const it = list.splice(idx, 1)[0];
    list.unshift(it);
    this.setData({ extraPhotos: list });
  },

  /* ---------------- 提交 ---------------- */

  submit() {
    const { flagId, dayIndex, weight, note, photoPath, extraPhotos } = this.data;

    /* ⚠️ 打卡照是必填 —— 补充照再多也不能替代它 */
    if (!photoPath) {
      wx.showToast({ title: '先拍一张打卡照', icon: 'none' });
      return;
    }
    const w = Number(weight);
    if (!(w > 0)) {
      wx.showToast({ title: '请填写体重秤读数', icon: 'none' });
      return;
    }

    const that = this;
    this.setData({ submitting: true });

    /* 第 1 步：上传物证照片 + 生活照 */
    api.uploadPhoto(photoPath)
      .then(function (up) {
        /* 第 2 步：上传生活照（可失败 —— 失败不影响打卡） */
        const local = extraPhotos.map(function (p) { return p.url; });
        if (!local.length) return { shot: up.url, extra: [] };
        return Promise.all(local.map(function (p) {
          return api.uploadPhoto(p).then(function (r) { return r.url; })
            .catch(function () { return ''; });
        })).then(function (list) {
          return { shot: up.url, extra: list.filter(Boolean) };
        });
      })
      .then(function (up) {
        /* 第 3 步：提交打卡 */
        return api.post('/api/flags/' + flagId + '/checkin', {
          dayIndex: dayIndex,
          weight: w,
          photoUrl: up.shot,
          note: note,
          photos: up.extra,
        });
      })
      .then(function () {
        wx.showToast({ title: '已提交，正在判定', icon: 'none' });
        /* 第 4 步：轮询判定结果 */
        that.pollVerdict(0);
      })
      .catch(function () {
        that.setData({ submitting: false });
      });
  },

  /**
   * 轮询 AI 判定结果
   * AI 判定要几秒到几十秒，所以每隔 2 秒查一次，最多查 15 次
   */
  pollVerdict(times) {
    const that = this;
    if (times > 15) {
      that.setData({ submitting: false });
      wx.showToast({ title: '判定较慢，稍后到打卡历史查看', icon: 'none' });
      return;
    }
    api.get('/api/flags/' + this.data.flagId + '/checkins').then(function (res) {
      if (!res || res.code !== 0) return;
      const list = res.data.list || [];
      const ck = list.filter(function (c) { return c.day === that.data.dayIndex; })[0];
      if (!ck) {
        setTimeout(function () { that.pollVerdict(times + 1); }, 2000);
        return;
      }
      if (ck.status === 'pending') {
        setTimeout(function () { that.pollVerdict(times + 1); }, 2000);
        return;
      }
      /* 有结果了 */
      that.setData({
        submitting: false,
        result: {
          ok: ck.status === 'ok',
          verdict: ck.aiVerdict || '',
          status: ck.status,
        },
      });
      if (ck.status === 'ok') {
        wx.showToast({ title: '打卡通过', icon: 'success' });
      } else {
        wx.showModal({
          title: '这张照片没通过',
          content: ck.aiVerdict || '请重拍一张：照片里要能清楚看到体重秤读数，并写上手写随机词。',
          showCancel: false,
        });
      }
    }).catch(function () {
      setTimeout(function () { that.pollVerdict(times + 1); }, 2000);
    });
  },

  /** 重拍 */
  retake() {
    this.setData({ result: null, photoPath: '', shotReady: false });
  },

  goFlag() {
    wx.redirectTo({ url: '/pages/flag/index?id=' + this.data.flagId });
  },
});
