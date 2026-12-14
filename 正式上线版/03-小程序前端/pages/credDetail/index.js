/**
 * 亏了 · 正式上线版 · 「立据」凭证（进行中）
 * ---------------------------------------------------------------------------
 * 详情右上角 ••• 直进本页：凭证卡 + 小程序码 + 分享 / 存图。
 * 不要「邀请见证」文案 —— 名单已冻结，码的口径是「扫码查看这一局」。
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');
const store = require('../../utils/store');

Page({
  data: {
    loading: true,
    flagId: '',
    voucher: null,
    /* 海报用的原始字段 */
    poster: null,
    userCode: '',
    wxacodeUrl: '',
    showSaveSheet: false,
    saving: false,
  },

  onLoad(options) {
    this.setData({ flagId: (options && options.id) || '' });
    if (wx.showShareMenu) {
      wx.showShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    }
    this.load();
  },

  load() {
    const that = this;
    const id = this.data.flagId;
    if (!id) {
      this.setData({ loading: false });
      return Promise.resolve();
    }
    /* voucher 管凭证字段；flag 管打卡天数 / 我的 ID */
    return Promise.all([
      api.get('/api/flags/' + id + '/voucher'),
      api.get('/api/flags/' + id),
    ]).then(function (pair) {
      const vRes = pair[0];
      const fRes = pair[1];
      if (!vRes || vRes.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const v = vRes.data;
      const f = (fRes && fRes.code === 0 && fRes.data) ? fRes.data : null;
      const deposit = Number(v.deposit) || 0;
      const depositLine = deposit + ' 元';
      const totalDays = Number((f && (f.totalDays || f.days)) || (v.goal && v.goal.days) || 0);
      const checkedDays = Number((f && f.checkedDays) || 0);
      const userCode = (f && f.user && f.user.userCode)
        || that.readUserCode()
        || '';

      that.setData({
        loading: false,
        userCode: userCode || '—',
        poster: {
          name: (v.owner && v.owner.name) || '',
          title: (v.goal && v.goal.title) || '',
          days: v.goal && v.goal.days,
          startWeight: v.goal && v.goal.startWeight,
          targetWeight: v.goal && v.goal.targetWeight,
          deposit: deposit,
          depositLine: depositLine,
          timeText: formatTime(v.lockedAt),
        },
        voucher: {
          owner: v.owner,
          goalText: v.goal.startWeight + 'kg → ' + v.goal.targetWeight + 'kg / ' + v.goal.days + ' 天',
          witnessText: v.witnesses && v.witnesses.length
            ? v.witnesses.map(function (w) { return '@' + w.name; }).join(' ')
            : '暂无',
          supervisorCount: v.supervisorCount,
          depositText: depositLine,
          checkinDaysText: totalDays > 0
            ? (checkedDays + '/' + totalDays + ' 天')
            : (checkedDays + ' 天'),
          lockedText: formatTime(v.lockedAt),
          outcome: v.outcome,
        },
      });
      that.ensureWxacode();
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  readUserCode() {
    try {
      const me = store.get(store.USER_KEY) || {};
      if (me && me.userCode) return String(me.userCode);
    } catch (e) { /* ignore */ }
    return '';
  },

  ensureWxacode() {
    const that = this;
    const id = this.data.flagId;
    if (!id) return Promise.resolve('');
    if (this.data.wxacodeUrl) return Promise.resolve(this.data.wxacodeUrl);
    return api.get('/api/flags/' + id + '/wxacode').then(function (res) {
      const url = res && res.code === 0 && res.data ? (res.data.url || '') : '';
      if (url) that.setData({ wxacodeUrl: url });
      return url;
    }).catch(function () {
      return '';
    });
  },

  openSave() {
    this.setData({ showSaveSheet: true });
  },

  closeSave() {
    this.setData({ showSaveSheet: false });
  },

  saveWithQr() {
    this.doSave(true);
  },

  saveWithoutQr() {
    this.doSave(false);
  },

  doSave(withQr) {
    const that = this;
    const p = this.data.poster;
    if (!p || this.data.saving) return;

    this.setData({ showSaveSheet: false, saving: true });
    wx.showLoading({ title: '正在生成…' });

    const poster = this.selectComponent('#poster');
    if (!poster) {
      wx.hideLoading();
      this.setData({ saving: false });
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
      return;
    }

    const ready = withQr
      ? this.ensureWxacode().then(function (url) {
          if (!url) throw new Error('二维码加载失败');
          return url;
        })
      : Promise.resolve('');

    ready.then(function (qrUrl) {
      const code = that.data.userCode || '';
      return poster.render({
        name: p.name,
        userCode: code,
        voucherNo: code || '',
        title: p.title,
        days: p.days,
        startWeight: p.startWeight,
        targetWeight: p.targetWeight,
        deposit: p.depositLine,
        depositAmount: p.deposit,
        timeText: p.timeText,
        withQr: withQr,
        qrUrl: qrUrl,
      });
    }).then(function (filePath) {
      wx.hideLoading();
      wx.saveImageToPhotosAlbum({
        filePath: filePath,
        success: function () {
          that.setData({ saving: false });
          wx.showToast({
            title: withQr ? '已保存，去朋友圈发' : '已保存，去小红书发',
            icon: 'none',
          });
        },
        fail: function (err) {
          that.setData({ saving: false });
          const msg = (err && err.errMsg) || '';
          if (msg.indexOf('auth deny') >= 0 || msg.indexOf('authorize') >= 0) {
            wx.showModal({
              title: '需要相册权限',
              content: '保存立据图要往相册里存一张，去设置里打开「添加到相册」？',
              confirmText: '去设置',
              success: function (res) {
                if (res.confirm) wx.openSetting();
              },
            });
          } else {
            wx.showToast({ title: '保存失败，请重试', icon: 'none' });
          }
        },
      });
    }).catch(function (err) {
      wx.hideLoading();
      that.setData({ saving: false });
      const msg = (err && err.message) || '';
      if (msg.indexOf('二维码') >= 0) {
        wx.showModal({
          title: '二维码加载失败',
          content: '这一局的小程序码没能生成或下载失败，请检查网络后重试。',
          showCancel: false,
          confirmText: '知道了',
        });
      } else {
        wx.showToast({ title: '生成失败，请重试', icon: 'none' });
      }
    });
  },

  onShareAppMessage() {
    return {
      title: '我立了个减肥 Flag，押了押金，来看看',
      path: '/pages/flag/index?id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
  },

  onShareTimeline() {
    return {
      title: '我立了个减肥 Flag，押了押金，来看看',
      query: 'id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
  },

  onBack() {
    nav.safeBack();
  },
});

function formatTime(t) {
  if (!t) return '—';
  const s = String(t).replace('T', ' ');
  return s.length >= 19 ? s.slice(0, 19) : s;
}
