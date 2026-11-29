/**
 * 亏了 · 正式上线版 · 提出异议
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我看完了今天的照片，我怀疑什么」
 *
 * 【结构对齐 demo: PAGES.objection】
 *   ① 今天的照片（四格）
 *   ② 异议理由（多选）
 *   ③ 补充说明
 *   ④ 上传物证
 *   ⑤ 提交异议
 *
 * 【⚠️ demo 的三个「假东西」在这一版里的处理】
 *   ① 理由列表：demo 用的是 <div class="switch">（一个点不动的假开关）
 *      —— 这里换成 <k-check>（真能勾）。
 *   ② 「上传截图 / 对比图」：demo 里只有样式没有动作
 *      —— 这里接上真的 wx.chooseMedia + uploadPhoto。
 *   ③ 「提交异议」：demo 的按钮只有 data-toast，异议根本没进库
 *      —— 这里真的调 POST /api/social/objections。
 *
 * 【⚠️ 理由怎么映射到后端】
 *   后端只认四个 reason_code：weight_fake / photo_fake / identity_fake / other。
 *   demo 有五条理由文案 —— 这里给每条配一个 code，
 *   两条「照片类」的都落到 photo_fake。
 */
const api = require('../../utils/api');

/* 异议理由（demo: OBJECTION_REASONS + 后端的 reason_code） */
const REASONS = [
  { code: 'weight_fake', t: '体重秤读数被修改', d: '换秤 / 垫脚 / 遮挡数字' },
  { code: 'photo_fake', t: '照片与前几日不连续', d: '衣着 / 角度变化' },
  { code: 'identity_fake', t: '疑似他人代称', d: '体重与本人对不上' },
  { code: 'photo_fake', t: '修图伪造物证', d: '秤面读数被改过' },
  { code: 'photo_fake', t: '复用旧图', d: '今天的照片跟前几天是同一张' },
];

/* 照片格数（demo: SLOTS = 4） */
const SLOTS = 4;

Page({
  data: {
    loading: true,
    flagId: '',
    photos: [],
    emptySlots: [],
    reasons: [],
    note: '',
    uploads: [],
    evidenceUrl: '',
  },

  onLoad(options) {
    const opts = options || {};
    this.setData({
      flagId: opts.id || '',
      reasons: REASONS.map(function (r) {
        return { code: r.code, t: r.t, d: r.d, checked: false };
      }),
    });
    this.load();
  },

  load() {
    const that = this;
    const id = this.data.flagId;
    if (!id) {
      this.setData({ loading: false, emptySlots: buildSlots(0) });
      return Promise.resolve();
    }
    return api.get('/api/flags/' + id).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const f = res.data;
      const photos = (f.checkins || []).slice(-SLOTS).map(function (c, i) {
        return {
          idx: c.day + '_' + i,
          src: c.photoUrl || '',
          day: c.day,
        };
      }).filter(function (p) { return !!p.src; });

      that.setData({
        loading: false,
        photos: photos,
        emptySlots: buildSlots(photos.length),
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 表单 ---------------- */

  onReasonToggle(e) {
    const code = e.currentTarget.dataset.code;
    const checked = e.detail.checked;
    const reasons = this.data.reasons.map(function (r) {
      if (r.code !== code) return r;
      return Object.assign({}, r, { checked: checked });
    });
    this.setData({ reasons: reasons });
  },

  onNoteInput(e) {
    this.setData({ note: e.detail.value });
  },

  /* ---------------- 照片 ---------------- */

  preview(e) {
    const src = e.currentTarget.dataset.src;
    if (!src) return;
    wx.previewImage({
      current: src,
      urls: this.data.photos.map(function (p) { return p.src; }),
    });
  },

  /** 选图上传（真的能上传，不是假按钮） */
  chooseEvidence() {
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: function (r) {
        const file = r.tempFiles && r.tempFiles[0];
        if (!file) return;
        api.uploadPhoto(file.tempFilePath).then(function (res) {
          if (!res || !res.url) return;
          that.setData({
            uploads: that.data.uploads.concat([res.url]),
            evidenceUrl: res.url,
          });
        }).catch(function () {});
      },
    });
  },

  /* ---------------- 提交 ---------------- */

  submit() {
    const that = this;
    const flagId = this.data.flagId;
    if (!flagId) {
      wx.showToast({ title: '缺少 Flag 信息', icon: 'none' });
      return;
    }

    /* 至少选一条理由 */
    const picked = this.data.reasons.filter(function (r) { return r.checked; });
    if (!picked.length) {
      wx.showToast({ title: '至少选一条异议理由', icon: 'none' });
      return;
    }

    /* 理由代码去重（后端只认一个 code） */
    const code = picked[0].code;

    api.post('/api/social/objections', {
      flagId: flagId,
      type: 'doubt',
      reasonCode: code,
      content: this.data.note,
      evidenceUrl: this.data.evidenceUrl,
    }).then(function (res) {
      if (res && res.code === 0) {
        wx.showModal({
          title: '异议已提交',
          content: '我们会尽快核实。异议成立 +1 信用分，不成立 -8。',
          showCancel: false,
          confirmText: '知道了',
        });
        that.setData({ note: '', uploads: [], evidenceUrl: '' });
      }
    }).catch(function () {});
  },

  onBack() {
    wx.navigateBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 补空格子（demo: 固定 4 格，不够补空位） */
function buildSlots(filled) {
  const n = Math.max(0, SLOTS - filled);
  const out = [];
  for (let i = 0; i < n; i++) out.push('es' + i);
  return out;
}
