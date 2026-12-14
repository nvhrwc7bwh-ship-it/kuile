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
const nav = require('../../utils/nav');

/* 异议理由（demo: OBJECTION_REASONS + 后端的 reason_code）
 *
 * ⚠️【2026-12-06 加了 key 字段 —— 这是修一个真 bug】
 *   原来只有 code，而【五条理由里有三条都是 photo_fake】。
 *   后果有两处，都直接导致「异议理由无法点选」：
 *     ① WXML 里是 wx:key="code" —— 三条的 key 一样，
 *        小程序的列表 diff 会把它们当成【同一项】，
 *        勾选状态在三条之间互相串。
 *     ② onReasonToggle 里按 code 回写：
 *            this.data.reasons.map(r => r.code !== code ? r : {...r, checked})
 *        三条 code 相同 → 勾一条，【三条一起变 checked】
 *        → 看起来就是「点了没反应 / 点不动」。
 *   —— 现在每条给一个唯一的 key（id），
 *      勾选状态按 key 回写，code 只用来给后端。
 *
 * 【code 和 key 的分工】
 *   key  —— 前端唯一标识，用于 wx:key 和勾选状态回写（必须唯一）
 *   code —— 后端 reason_code（weight_fake / photo_fake / identity_fake / other）
 *           后端只认这四个（见 02-后端/src/routes/social.js 的 REASON_CODES），
 *           所以多条理由映射到同一个 code 是【允许的】。 */
const REASONS = [
  { key: 'r1', code: 'weight_fake', t: '体重秤读数被修改', d: '换秤 / 垫脚 / 遮挡数字' },
  { key: 'r2', code: 'photo_fake', t: '照片与前几日不连续', d: '衣着 / 角度变化' },
  { key: 'r3', code: 'identity_fake', t: '疑似他人代称', d: '体重与本人对不上' },
  { key: 'r4', code: 'photo_fake', t: '修图伪造物证', d: '秤面读数被改过' },
  { key: 'r5', code: 'photo_fake', t: '复用旧图', d: '今天的照片跟前几天是同一张' },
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
    /* ⚠️ 2026-12-07：今天没打卡就不让提异议
     *   canObjection —— 今天这个 day 打卡通过（status='ok' 且有照片）才有物证
     *   blockedText  —— 不能提时给用户看的解释 */
    canObjection: false,
    blockedText: 'Ta 今天还没打卡，打卡成功后才能提出异议',
  },

  onLoad(options) {
    const opts = options || {};
    this.setData({
      flagId: opts.id || '',
      reasons: REASONS.map(function (r) {
        /* ⚠️ key 必须带上（唯一标识）—— 原因见 REASONS 上面的注释 */
        return { key: r.key, code: r.code, t: r.t, d: r.d, checked: false };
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

      /* ⚠️ 2026-12-07【只取今天的照片】
       *   原来用 slice(-4) 取「最近 4 条打卡记录」——
       *   那不是今天的照片，标题写着「今天的照片」内容却是前几天的。
       *   现在按 dayNow 精确过滤。
       *
       * 【为什么用 dayNow 而不是「最后一条」】
       *   dayNow = R.dayIndexOf(period_days, start_date) —— 今天是第几天，
       *   跟后端、后端那道闸的判定口径完全一致。
       *   （补卡场景：第 3 天补了第 2 天 → 今天（第 3 天）依然算「没打卡」，
       *     跟后端 POST /api/social/objections 的行为一致。） */
      const dayNow = f.dayNow || 0;
      const todayCk = (f.checkins || []).filter(function (c) {
        return c.day === dayNow;
      })[0];

      /* 照片：生活照优先、打卡照排最后（跟详情页口径一致）
       * ⚠️ 只有 status='ok' 才算数 —— pending 是占位行/照片还没落库，
       *    rejected 是断卡。 */
      const photos = [];
      if (todayCk && todayCk.status === 'ok') {
        (todayCk.photos || []).forEach(function (p) {
          if (!p || !p.url) return;
          photos.push({ idx: 'p' + photos.length, src: p.url, day: todayCk.day });
        });
        if (todayCk.photoUrl) {
          photos.push({ idx: 'c' + photos.length, src: todayCk.photoUrl, day: todayCk.day });
        }
      }

      /* 能不能提异议 —— 跟后端同一口径 */
      const canObjection = !!(todayCk && todayCk.status === 'ok' && todayCk.photoUrl);
      let blockedText = 'Ta 今天还没打卡，打卡成功后才能提出异议';
      if (f.settled) {
        blockedText = '这一局已经结束了';
      } else if (dayNow < 1) {
        blockedText = '这一局还没开始，开始打卡后才能提出异议';
      } else if (todayCk && todayCk.status === 'rejected') {
        blockedText = 'Ta 今天打卡断卡了，不能提出异议';
      }

      that.setData({
        loading: false,
        photos: photos,
        emptySlots: buildSlots(photos.length),
        canObjection: canObjection,
        blockedText: blockedText,
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 表单 ---------------- */

  onReasonToggle(e) {
    /* ⚠️ 2026-12-06：按【key】回写，不按 code
     *   —— 五条理由里有三条都是 photo_fake，
     *      按 code 回写会一次改掉三条 → 看起来像「点了没反应」。
     *      详见 REASONS 上面的注释。 */
    const key = e.currentTarget.dataset.key;
    const checked = e.detail.checked;
    const reasons = this.data.reasons.map(function (r) {
      if (r.key !== key) return r;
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

    /* ⚠️ 2026-12-07：没打卡不能提异议
     *   这是一道【前端保险】——
     *   用户可能停在异议页期间，对方状态变了（或者用户直接改 URL 进来）。
     *   真正的那道闸在后端 POST /api/social/objections，
     *   这里只是省得用户白填一遍表单。 */
    if (!this.data.canObjection) {
      wx.showToast({
        title: this.data.blockedText || 'Ta 今天还没打卡，不能提出异议',
        icon: 'none',
        duration: 2200,
      });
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
    nav.safeBack();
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
