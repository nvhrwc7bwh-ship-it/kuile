/**
 * 亏了 · 正式上线版 · 编辑资料
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「改我自己的资料」
 *
 * 【结构对齐 demo: PAGES.editProfile】
 *   ① ID号      —— disabled，注册即固定，不给改
 *   ② 年龄      —— input
 *   ③ 性别      —— select → k-picker
 *   ④ 所在省份  —— select → k-picker
 *   ⑤ 个性签名  —— textarea（maxlength 40）
 *   ⑥ 加入时间  —— disabled，不给改
 *   ⑦ 保存
 *
 * 【⚠️ 两处 select 换成了 k-picker】
 *   小程序没有 <select>，但有原生 <picker mode="selector">。
 *   —— k-picker 是它的封装，选完通过 change 事件回传值。
 *
 * 【⚠️ ID号和加入时间为什么不给改】
 *   demo 的注释写得很清楚：
 *   「user_code（ID号）不在这里改 —— 它是注册即固定的编号。」
 *   「加入时间」是 created_at，同样不是用户能碰的字段。
 */
const api = require('../../utils/api');
const wechatUser = require('../../utils/wechatUser');
const date = require('../../utils/date');
const nav = require('../../utils/nav');

/* 性别可选值（demo: ME.genders） */
const GENDERS = ['男', '女', '保密'];

/* 省份可选值（demo: ME.provinces —— 34 个省级行政区） */
const PROVINCES = [
  '北京', '上海', '天津', '重庆', '河北', '山西', '辽宁', '吉林', '黑龙江',
  '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南',
  '广东', '广西', '海南', '四川', '贵州', '云南', '陕西', '甘肃', '青海',
  '内蒙古', '西藏', '宁夏', '新疆',
];

Page({
  data: {
    loading: true,
    userCode: '',
    /* ---------------- 昵称（新增）----------------
     * ⚠️ 用 type="nickname" —— 用户点输入框会弹出「使用微信昵称」气泡，
     *    点一下就把真实微信昵称填进来（不用自己敲）。
     *    微信 2021 年后不再允许小程序直接读昵称，这是唯一合规通道。
     *
     * 【默认值从哪来】
     *   后端返回的 p.nickname —— 新用户是「新朋友」，
     *   老用户是他自己之前设过的名字。 */
    nickname: '',
    age: '',
    gender: '',
    province: '',
    bio: '',
    joinedAt: '',
    genders: GENDERS,
    provinces: PROVINCES,
    /* ---------------- 头像（新增）---------------- */
    /* 服务器上已保存的头像地址（user.avatar_url）
     * —— 真上传：选图 → 传 COS → 存进 user 表，换设备/换人看都看得到。 */
    avatarUrl: '',
    /* 头像大图预览弹层是否显示 */
    showAvatarPicker: false,
    /* 头像上传中 —— 防止重复点 */
    uploadingAvatar: false,
  },

  onLoad() {
    this.load();
  },

  load() {
    const that = this;
    return api.get('/api/auth/profile').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const p = res.data;
      that.setData({
        loading: false,
        userCode: p.userCode || '—',
        /* 昵称 —— 后端返回的可能还是默认的「新朋友」 */
        nickname: p.nickname || '',
        age: p.age === null || p.age === undefined ? '' : String(p.age),
        gender: p.gender || '',
        province: p.province || '',
        bio: p.bio || '',
        /* 加入时间 —— 「2026-12-4」这种写法（月补零、日不补零） */
        joinedAt: date.fmtYmD(p.joinedAt) || '—',
        /* 头像（新增）—— 服务器上存的头像地址 */
        avatarUrl: p.avatar || '',
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 表单事件 ---------------- */

  /** 昵称输入 */
  onNicknameInput(e) {
    /* ⚠️ maxlength 只拦「用户自己敲的」第 8 个字；
     *   「使用微信昵称」气泡填进来的长昵称绕过它 —— 这里统一截断。 */
    this.setData({ nickname: wechatUser.cleanNickname(e.detail.value) });
  },

  /** 昵称输入框失焦 —— 清洗一下（去空白、超长截断） */
  onNicknameBlur(e) {
    this.setData({ nickname: wechatUser.cleanNickname(e.detail.value) });
  },

  onAgeInput(e) {
    this.setData({ age: e.detail.value });
  },

  onBioInput(e) {
    this.setData({ bio: e.detail.value });
  },

  onGenderChange(e) {
    this.setData({ gender: e.detail.value });
  },

  onProvinceChange(e) {
    this.setData({ province: e.detail.value });
  },

  /* ---------------- 头像（新增）---------------- */

  /**
   * 打开头像预览弹层
   * ---------------------------------------------------------------------------
   *   弹层里能看到大图，选完还能在弹层里重新选。
   */
  openAvatarPicker() {
    this.setData({ showAvatarPicker: true });
  },

  /**
   * 关闭头像预览弹层
   */
  closeAvatarPicker() {
    this.setData({ showAvatarPicker: false });
  },

  /**
   * 弹层内容区的空事件（阻止冒泡）
   * ---------------------------------------------------------------------------
   *   弹层遮罩上绑了 closeAvatarPicker（点外面关闭），
   *   但内容区不能跟着一起关 —— 所以内容区 catchtap 这个空方法，
   *   把点击「吃掉」，不让它冒泡到遮罩。
   */
  noopTap() {
    /* 什么都不做 —— 存在的意义就是阻止冒泡 */
  },

  /**
   * 选一张图当头像 → 上传到 COS → 存进 user 表
   * ---------------------------------------------------------------------------
   *   【为什么用 wx.chooseMedia 而不是 wx.chooseImage】
   *     wx.chooseImage 已被官方标记为「即将废弃」，
   *     wx.chooseMedia 是它的继任者（项目里打卡页、异议页都在用）。
   *
   *   【流程】
   *     ① 选图 → 拿到本地临时路径
   *     ② POST /api/upload/avatar 传到 COS，拿回 URL
   *     ③ PUT /api/auth/profile 把 URL 写进 user.avatar_url
   *     —— 立刻存，不等「保存」按钮，理由是：
   *        头像是一个独立动作，用户选完就期望已经生效了；
   *        如果只存在页面里，用户直接返回就白选了。
   *
   *   【后端零改动】
   *     · POST /api/upload/avatar  → src/routes/upload.js 已存在
   *     · PUT  /api/auth/profile   → 已接受 avatarUrl 字段
   *     · 读回                  → profileService.buildProfileCard 已返回 avatar
   */
  chooseAvatar() {
    if (this.data.uploadingAvatar) return;

    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: function (r) {
        const files = r.tempFiles || [];
        if (!files.length) return;
        const path = files[0].tempFilePath;
        if (!path) return;

        that.setData({ uploadingAvatar: true, showAvatarPicker: false });
        that.saveAvatarToCos(path);
      },
      fail: function () {
        /* 用户取消了选择 —— 不做任何事 */
      },
    });
  },

  /**
   * 把本地图片传到 COS，再写进 user 表
   * ---------------------------------------------------------------------------
   *   流程：
   *     ① 选图 → 拿到本地临时路径
   *     ② POST /api/upload/avatar 传到 COS，拿回 URL
   *     ③ PUT /api/auth/profile 把 URL 写进 user.avatar_url
   *     —— 立刻存，不等「保存」按钮，理由是：
   *        头像是一个独立动作，用户选完就期望已经生效了；
   *        如果只存在页面里，用户直接返回就白选了。
   *
   *   【后端零改动】
   *     · POST /api/upload/avatar  → src/routes/upload.js 已存在
   *     · PUT  /api/auth/profile   → 已接受 avatarUrl 字段
   *     · 读回                  → profileService.buildProfileCard 已返回 avatar
   */
  saveAvatarToCos(path) {
    const that = this;

    api.uploadAvatar(path)
      .then(function (res) {
        const url = res && res.url;
        if (!url) throw new Error('没拿到图片地址');

        /* 立刻存进 user 表 */
        return api.put('/api/auth/profile', { avatarUrl: url }).then(function (r2) {
          if (!r2 || r2.code !== 0) {
            throw new Error((r2 && r2.msg) || '保存头像失败');
          }
          that.setData({ avatarUrl: url });
          wx.showToast({ title: '头像已更新', icon: 'success' });
        });
      })
      .catch(function (err) {
        wx.showToast({
          title: (err && err.message) || '头像上传失败',
          icon: 'none',
          duration: 2400,
        });
      })
      .then(function () {
        that.setData({ uploadingAvatar: false });
      });
  },

  /* ---------------- 保存 ---------------- */

  save() {
    const that = this;
    const age = this.data.age;
    const body = {
      /* 昵称 —— 清洗过（去空白、截断 7 字）
       * ⚠️ 传空串表示「用户把昵称清空了」→ 后端会存空串。
       *    这种情况不如保持原来的值（后端对 undefined 才会保留原值），
       *    所以空串要转成 undefined。 */
      nickname: wechatUser.cleanNickname(this.data.nickname) || undefined,
      age: age === '' ? '' : Number(age),
      gender: this.data.gender,
      province: this.data.province,
      bio: this.data.bio,
    };

    /* 年龄兜底：demo 的 input 有 min=10 max=100 */
    if (body.age !== '' && (body.age < 10 || body.age > 100)) {
      wx.showToast({ title: '年龄要在 10 到 100 之间', icon: 'none' });
      return;
    }

    return api.put('/api/auth/profile', body).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已保存', icon: 'success' });
        setTimeout(function () { nav.safeBack('/pages/me/index'); }, 600);
      }
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  onBack() {
    nav.safeBack('/pages/me/index');
  },
});
