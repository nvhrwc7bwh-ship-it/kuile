/**
 * 亏了 · 正式上线版 · 发起成功
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「我刚立下的这个 Flag 长什么样」+「怎么把它分享出去」
 *
 * 【结构对齐 demo: PAGES.created】
 *   ① 立据（voucher）—— 承诺本身
 *   ② 两个出口按钮：
 *       · 「保存立据图」—— 存进相册，用户自己拿去发朋友圈 / 小红书 / 微博
 *       · 「分享」       —— 微信分享面板（好友 / 群 / 朋友圈）
 *
 * 【⚠️ 2026-12-04 精简】
 *   原本还有三块，都删了：
 *     · 筹备期倒计时（重复 —— 首页筹备期主卡里已有更大的那个）
 *     · 「见证席」卡片（重复 —— 招人入口在首页筹备期区块里已有一套）
 *     · 底部吸底「进入首页」按钮（左上角有返回键，不必再占半个屏）
 *   所以这一页的 JS 里也一并删掉了倒计时的定时器和见证席的派生数据。
 *
 * 【⚠️ 2026-12-04 分享改造】
 *   原来「分享出去」是跳到 pages/share 那个页面（中间多了一层，没用）——
 *   现在直接：
 *     · 「分享」→ open-type="share" → 微信分享面板（不跳页）
 *     · 「保存立据图」→ canvas 画一张立据海报 → 存相册
 *
 * 【⚠️ 关键约束：筹备期里这一局还不能打卡】
 *   目标、周期、押金在提交那一刻就锁定了，
 *   这 24 小时唯一能做的事是【找见证人】——
 *   所以这个页面从头到尾没有「今日打卡」按钮。
 */
const api = require('../../utils/api');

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

    /* ---- 保存立据图 ---- */
    showSaveSheet: false,
    saving: false,
  },

  onLoad(options) {
    this.setData({ flagId: options.id || '' });
    /* ⚠️ 右上角菜单里要出现「分享到朋友圈」，两件事都得做：
     *   ① 页面定义了 onShareTimeline（下面有）
     *   ② 调用 wx.showShareMenu —— 只做 ① 的话菜单里只有「发送给朋友」。
     *   ⚠️ 老基础库没有这个 API，所以先判断存在再用。 */
    if (wx.showShareMenu) {
      wx.showShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    }
    this.load();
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
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 交互 ---------------- */

  /* ---------------- 保存立据图 ---------------- */

  /** 打开「选版本」半屏 */
  openSave() {
    this.setData({ showSaveSheet: true });
  },

  closeSave() {
    this.setData({ showSaveSheet: false });
  },

  /** 带码版 → 微信内发（朋友圈 / 群） */
  saveWithQr() {
    this.doSave(true);
  },

  /** 无码版 → 小红书 / 微博（站外合规版，底部印 ID 号） */
  saveWithoutQr() {
    this.doSave(false);
  },

  /**
   * 生成海报 → 存相册
   * ---------------------------------------------------------------------------
   *   ⚠️ 存相册需要「添加到相册」的授权（scope.writePhotosAlbum）。
   *      用户拒绝过的话 saveImageToPhotosAlbum 会失败，
   *      这时引导他到设置里手动打开。
   */
  doSave(withQr) {
    const that = this;
    const f = this.data.flag;
    if (!f || this.data.saving) return;

    this.setData({ showSaveSheet: false, saving: true });
    wx.showLoading({ title: '正在生成…' });

    const poster = this.selectComponent('#poster');
    if (!poster) {
      wx.hideLoading();
      this.setData({ saving: false });
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
      return;
    }

    const deposit = Number(f.depositPaid !== undefined ? f.depositPaid : f.deposit) || 0;

    poster.render({
      name: (f.user && f.user.name) || '',
      /* ID 号 —— 别人看到无码版海报能搜到这个人 */
      userCode: (f.user && f.user.userCode) || '',
      /* 立据编号 —— 印在海报右上角（跟 App 内的立据卡是同一个号） */
      voucherNo: this.data.voucherNo,
      title: f.title,
      days: f.days,
      startWeight: f.startWeight,
      targetWeight: f.targetWeight,
      deposit: this.data.depositLine,
      depositAmount: deposit,
      timeText: this.data.voucherTime,
      withQr: withQr,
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
          wx.hideLoading();
          const msg = (err && err.errMsg) || '';
          /* 用户拒绝过相册权限 → 引导去设置里开 */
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
      /* ⚠️【不能一律报「生成失败」】
       *   二维码加载失败是独立的一种错（多半是图片资源没打进包），
       *   提示要更具体，否则用户会一直重试却永远失败。 */
      const msg = (err && err.message) || '';
      if (msg.indexOf('二维码') >= 0) {
        wx.showModal({
          title: '二维码加载失败',
          content: '带码版的二维码没能加载出来，请重试一次。若仍然失败，可能是小程序包里的图片资源没更新。',
          showCancel: false,
          confirmText: '知道了',
        });
      } else {
        wx.showToast({ title: '生成失败，请重试', icon: 'none' });
      }
    });
  },

  /* ---------------- 微信分享 ---------------- */

  /**
   * 转发给好友 / 群
   * ⚠️ path 指向【目标详情页】——
   *   本页是「发起成功」的临时场景，落到别人手机上没意义。
   * ⚠️ open-type="share" 的按钮要求页面定义这个方法，
   *    不定义的话点了会报「该页面暂未定义分享」。
   */
  onShareAppMessage() {
    const f = this.data.flag;
    return {
      title: (f && f.title) || '我立了个减肥 Flag，押了押金，来见证我',
      path: '/pages/flag/index?id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
  },

  /** 分享到朋友圈 */
  onShareTimeline() {
    const f = this.data.flag;
    return {
      title: (f && f.title) || '我立了个减肥 Flag，押了押金',
      query: 'id=' + this.data.flagId,
      imageUrl: '/images/brand-dog.png',
    };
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
 * ------------------------------------------------------------------------- */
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
