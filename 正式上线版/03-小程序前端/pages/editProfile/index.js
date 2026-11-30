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
    age: '',
    gender: '',
    province: '',
    bio: '',
    joinedAt: '',
    genders: GENDERS,
    provinces: PROVINCES,
    /* ---------------- 头像（新增）---------------- */
    /* 已经传到服务器的头像 URL（COS 上的地址） */
    avatarUrl: '',
    /* 头像预览区的大图路径（上传前是本机临时路径，上传后是服务器 URL） */
    avatarPreviewPath: '',
    /* 头像弹层是否显示 */
    showAvatarPicker: false,
    /* 头像上传中 */
    uploading: false,
  },

  onLoad() {
    this.load();
  },

  /* ---------------- 头像（新增）---------------- */

  /**
   * 打开头像选择弹层
   */
  openAvatarPicker() {
    this.setData({ showAvatarPicker: true });
  },

  /**
   * 关闭头像选择弹层
   */
  closeAvatarPicker() {
    this.setData({ showAvatarPicker: false });
  },

  /**
   * 选择图片（wx.chooseImage）
   * ---------------------------------------------------------------------------
   *   【流程】选图 → 本机预览 → 压缩 → 上传服务器 → 拿到 COS 上的 URL
   *
   *   【为什么要压缩】
   *     手机拍的照片 3~5MB，直接传太浪费 —— 头像显示出来只有几十像素。
   *     wx.compressImage 是小程序原生 API（基础库 2.26.0+），零依赖。
   *
   *   【为什么选完立刻上传，不等「保存」按钮】
   *     wx.chooseImage 给的是临时路径（wxfile://tmp_xxx），
   *     小程序退出、或者临时文件被系统清理后就失效了。
   *     立刻上传拿到永久 URL，再随「保存」提交给数据库。
   */
  chooseImage() {
    const that = this;
    /* ⚠️ 用 wx.chooseMedia + sizeType: ['compressed']，
     *   不是 wx.chooseImage —— 原因：
     *   ① chooseImage 的 sizeType: ['original'] 拿的是原图（手机 2~5MB），
     *      会被 Nginx 的 client_max_body_size 直接 413 挡掉；
     *   ② wx.compressImage 在微信开发者工具（PC 模拟器）里经常直接 fail，
     *      一 fail 就退回传原图 —— 于是又变成大文件；
     *   ③ chooseMedia 的 compressed 是微信官方压缩，真机和模拟器行为一致，
     *      而且压缩后通常只有几百 KB。
     *   —— 打卡页（pages/checkin）的拍照就是用这套写法，已验证可用。 */
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: function (res) {
        const file = res.tempFiles && res.tempFiles[0];
        const path = file && file.tempFilePath;
        if (!path) return;

        /* 先本机预览（不等上传完） */
        that.setData({
          avatarPreviewPath: path,
          showAvatarPicker: false,
          uploading: true,
        });

        that.uploadAvatarFile(path);
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || '';
        /* 用户自己点了取消 —— 不打扰 */
        if (msg.indexOf('cancel') >= 0) return;
        wx.showToast({ title: '选择图片失败', icon: 'none' });
      },
    });
  },

  /**
   * 把头像文件传到服务器
   */
  uploadAvatarFile(filePath) {
    const that = this;
    api.uploadAvatar(filePath).then(function (r) {
      that.setData({
        avatarUrl: r.url,
        avatarPreviewPath: r.url,
        uploading: false,
      });
      wx.showToast({ title: '头像已上传', icon: 'success' });
    }).catch(function () {
      that.setData({ uploading: false });
    });
  },

  /**
   * 清除已选头像
   * ---------------------------------------------------------------------------
   *   注意：这里只清「本页的引用」，
   *   真正生效要等点「保存」（保存时会把空字符串提交给后端）。
   */
  clearAvatar() {
    this.setData({
      avatarUrl: '',
      avatarPreviewPath: '',
      showAvatarPicker: false,
    });
    wx.showToast({ title: '已清除，保存后生效', icon: 'none' });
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
        age: p.age === null || p.age === undefined ? '' : String(p.age),
        gender: p.gender || '',
        province: p.province || '',
        bio: p.bio || '',
        joinedAt: p.joinedAt || '—',
        /* 头像：后端返回的 avatarUrl（COS 上的地址），没有就空字符串 */
        avatarUrl: p.avatarUrl || '',
        avatarPreviewPath: p.avatarUrl || '',
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ---------------- 表单事件 ---------------- */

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

  /* ---------------- 保存 ---------------- */

  save() {
    const that = this;
    const age = this.data.age;
    const body = {
      age: age === '' ? '' : Number(age),
      gender: this.data.gender,
      province: this.data.province,
      bio: this.data.bio,
      /* 头像 —— 已经传到服务器上的 URL */
      avatarUrl: this.data.avatarUrl,
    };

    /* 年龄兜底：demo 的 input 有 min=10 max=100 */
    if (body.age !== '' && (body.age < 10 || body.age > 100)) {
      wx.showToast({ title: '年龄要在 10 到 100 之间', icon: 'none' });
      return;
    }

    return api.put('/api/auth/profile', body).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已保存', icon: 'success' });
        setTimeout(function () { wx.navigateBack(); }, 600);
      }
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  onBack() {
    wx.navigateBack();
  },
});
