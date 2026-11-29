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
        age: p.age === null || p.age === undefined ? '' : String(p.age),
        gender: p.gender || '',
        province: p.province || '',
        bio: p.bio || '',
        joinedAt: p.joinedAt || '—',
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
