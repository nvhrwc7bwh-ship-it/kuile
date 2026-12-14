/**
 * 亏了 · 正式上线版 · 客服 / 申诉
 * ---------------------------------------------------------------------------
 * 极简：上方进行中/已结案客诉；下方一个提交表单（类型 + 说明 + 截图 + 可选关联局）。
 * 后台可回复 / 结案 / 补退；不改局节点。
 */
const api = require('../../utils/api');
const dateUtil = require('../../utils/date');
const nav = require('../../utils/nav');

const CATEGORIES = [
  { key: 'verdict', title: '判负异议' },
  { key: 'deposit', title: '押金扣收' },
  { key: 'checkin', title: '打卡判定' },
  { key: 'credit', title: '信用分' },
  { key: 'other', title: '其他' },
];

Page({
  data: {
    loading: true,
    submitting: false,
    openList: [],
    closedList: [],
    categories: CATEGORIES,
    category: 'other',
    content: '',
    photos: [],
    flagOptions: [{ id: '', title: '不关联局' }],
    flagIndex: 0,
    flagId: '',
    statusBarHeight: 20,
    pageBg: '#F7F3EE',
    themeClass: '',
  },

  onLoad() {
    try {
      const sys = wx.getSystemInfoSync();
      this.setData({ statusBarHeight: sys.statusBarHeight || 20 });
    } catch (e) {}
    this.load();
  },

  onShow() {
    if (!this.data.loading) this.load();
  },

  load() {
    const that = this;
    return Promise.all([
      api.get('/api/me/tickets'),
      api.get('/api/flags/my').catch(function () { return null; }),
    ]).then(function (pair) {
      const res = pair[0];
      const flagsRes = pair[1];
      const list = (res && res.code === 0 && res.data && res.data.list) || [];
      const mapped = list.map(function (a) {
        return {
          id: a.id,
          categoryText: a.categoryText,
          flagTitle: a.flagTitle || '',
          content: a.content || '',
          statusText: a.statusText,
          statusCls: a.statusCls || '',
          reply: a.reply || '',
          refundAmount: a.refundAmount || 0,
          createdText: formatDate(a.createdAt),
          open: a.status !== 'closed',
        };
      });

      const flagOptions = [{ id: '', title: '不关联局' }];
      const flags = (flagsRes && flagsRes.code === 0 && flagsRes.data
        && (flagsRes.data.list || flagsRes.data.items || flagsRes.data)) || [];
      (Array.isArray(flags) ? flags : []).slice(0, 20).forEach(function (f) {
        const id = f.id || f.flagId;
        const title = f.title || '';
        if (id) flagOptions.push({ id: id, title: title || id });
      });

      that.setData({
        loading: false,
        openList: mapped.filter(function (a) { return a.open; }),
        closedList: mapped.filter(function (a) { return !a.open; }),
        flagOptions: flagOptions,
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  onCategory(e) {
    const key = e.currentTarget.dataset.key;
    if (key) this.setData({ category: key });
  },

  onContent(e) {
    this.setData({ content: e.detail.value || '' });
  },

  onFlagChange(e) {
    const idx = Number(e.detail.value) || 0;
    const opt = this.data.flagOptions[idx] || { id: '' };
    this.setData({ flagIndex: idx, flagId: opt.id || '' });
  },

  choosePhoto() {
    const that = this;
    const left = 3 - (this.data.photos || []).length;
    if (left <= 0) {
      wx.showToast({ title: '最多 3 张', icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: left,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: function (r) {
        const files = r.tempFiles || [];
        let chain = Promise.resolve();
        files.forEach(function (file) {
          chain = chain.then(function () {
            return api.uploadPhoto(file.tempFilePath).then(function (res) {
              if (!res || !res.url) return;
              that.setData({ photos: that.data.photos.concat([res.url]) });
            });
          });
        });
        chain.catch(function () {});
      },
    });
  },

  removePhoto(e) {
    const i = Number(e.currentTarget.dataset.i);
    const photos = (this.data.photos || []).slice();
    if (i >= 0 && i < photos.length) {
      photos.splice(i, 1);
      this.setData({ photos: photos });
    }
  },

  previewPhoto(e) {
    const src = e.currentTarget.dataset.src;
    wx.previewImage({ current: src, urls: this.data.photos });
  },

  submit() {
    const that = this;
    if (this.data.submitting) return;
    const content = String(this.data.content || '').trim();
    if (!content) {
      wx.showToast({ title: '请填写说明', icon: 'none' });
      return;
    }
    this.setData({ submitting: true });
    api.post('/api/me/tickets', {
      category: this.data.category,
      content: content,
      flagId: this.data.flagId || '',
      photos: this.data.photos || [],
    }).then(function (res) {
      that.setData({ submitting: false });
      if (!res || res.code !== 0) {
        wx.showToast({ title: (res && res.msg) || '提交失败', icon: 'none' });
        return;
      }
      wx.showToast({ title: '已提交', icon: 'success' });
      that.setData({ content: '', photos: [], category: 'other', flagIndex: 0, flagId: '' });
      that.load();
    }).catch(function () {
      that.setData({ submitting: false });
    });
  },

  onBack() {
    nav.safeBack('/pages/me/index');
  },
});

function formatDate(v) {
  if (!v) return '';
  if (dateUtil && dateUtil.fmtSmart) return dateUtil.fmtSmart(v);
  return String(v);
}
