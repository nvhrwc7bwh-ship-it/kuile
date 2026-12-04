/**
 * 亏了 · 正式上线版 · 登录
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「怎么进来」—— 两件事：
 *     ① 正常用户：点一下微信登录
 *     ② 内测人员：展开测试账号面板，选一个号进入
 *
 * 【⚠️【A 方案】只做微信登录，不做手机号验证码】
 *   demo 有两种登录方式：微信一键登录 + 手机号+验证码。
 *   小程序端只做微信这一种，原因：
 *     ① 小程序拿不到短信验证码能力 —— 需要腾讯云短信服务 +
 *        号码认证，提审还要额外资质
 *     ② demo 里手机号表单是写死的假数据（13800006688 / 886611）
 *     ③ 后端 POST /api/auth/login 本来就是 wx.login 换 token ——
 *        【静默登录，用户无感】，根本不需要一个「登录页」
 *   所以手机号那一栏改成「更多登录方式」说明文案，不做表单。
 *
 * 【协议勾选是强制的】
 *   demo 的两个登录按钮都被协议勾选 gate 住 —— 没勾就是灰的、点不动。
 *   这是合规要求（首次使用需明示同意隐私政策），必须保留。
 *
 * 【结构对齐 demo: PAGES.login】
 *   装饰弧线 / 柴犬头像 + 大字「亏了」/ 登录方式分段 / 登录卡片 / 先吃瓜围观 / 底部协议链接
 *
 * 【测试账号面板（内测用）】
 *   小程序还没接微信登录，所以预先在库里建了 50 个测试账号。
 *   选中之后，utils/api.js 会给【所有】后端请求自动拼上
 *   ?测试账号编号=<选中的值>，后端据此换成对应的登录态。
 *   —— 这 50 个号在业务上【就是普通用户】：没有免支付、没有特殊拦截。
 *   上线前删掉本文件里的「测试账号」那一段 + index.wxml 的对应块。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');
const wechatUser = require('../../utils/wechatUser');
const beta = require('../../utils/beta');

/* ---------------------------------------------------------------------------
 * 模块级纯函数
 * ---------------------------------------------------------------------------
 * 【为什么不能写成 this.xxx()】
 *   Page 的配置对象是在【文件被 require 的那一刻】被求值的，
 *   那时 this 还是模块上下文，不是页面实例 ——
 *   在 data 里写 this.decorateXXX() 会直接抛
 *   "this.decorateXXX is not a function"，页面注册阶段就崩掉（白屏）。
 *   所以这些逻辑提成模块级纯函数，data 里直接调用。
 * ------------------------------------------------------------------------- */

/**
 * 把后端返回的账号列表整理成 picker 需要的形状
 * @param {Array} list 后端返回的账号数组
 * @returns {Array} [{ id, label, nickname, creditScore, creditTier, isNewUser }]
 */
function decorateAccounts(list) {
  return (list || []).map(function (a) {
    return {
      id: a.id,
      /* label 是 picker 显示的那一行 —— 编号 + 昵称 + 信用分，一眼看全 */
      label: a.code + ' ' + a.nickname + ' · 信用 ' + a.creditScore,
      nickname: a.nickname,
      creditScore: a.creditScore,
      creditTier: a.creditTier || '',
      isNewUser: !!a.isNewUser,
    };
  });
}

Page({
  data: {
    /* 协议是否已勾选 —— 决定登录按钮能不能点 */
    agreed: false,
    /* 正在登录中 —— 防止重复点击 */
    logging: false,

    /* ---------------- 微信头像昵称 ----------------
     * ⚠️ 微信 2021 年后不再允许直接读取昵称头像，
     *    必须用户主动点按钮触发（open-type="chooseAvatar" / type="nickname"）。
     *    这两个都是【可选】的 —— 不填也能登录，
     *    后端会给默认昵称「新朋友」+ 首字头像占位。 */
    nickname: '',
    /* 选好的头像临时路径（登录时一起传上去） */
    avatarUrl: '',
    /* 头像上传中 —— 防止重复点 */
    uploadingAvatar: false,

    /* ---------------- 测试账号（内测用）---------------- */
    /* 后端测试通道没开时置 false，整个面板不显示 */
    testAvailable: false,
    /* 下拉面板的选项 */
    testAccounts: [],
    /* 当前选中的下标 */
    testIndex: 0,
    /* 当前选中的账号详情（没选时是 null） */
    testSelected: null,
    /* 测试登录中 */
    testLogging: false,
  },

  onLoad() {
    /* 已经登录过就不用再登一次 */
    const token = store.get('token');
    if (token && token.length) {
      wx.reLaunch({ url: '/pages/index/index' });
      return;
    }
    this.loadTestAccounts();
  },

  /* ---------------- 协议勾选 ---------------- */

  toggleAgree(e) {
    this.setData({ agreed: !!e.detail.checked });
  },

  /** 点协议链接 → 跳协议页（回来后勾选状态不变） */
  goAgreement() {
    wx.navigateTo({ url: '/pages/agreement/index' });
  },

  goPrivacy() {
    wx.navigateTo({ url: '/pages/privacy/index' });
  },

  /* ---------------- 微信头像昵称 ---------------- */

  /**
   * 选了微信头像
   * ---------------------------------------------------------------------------
   *   open-type="chooseAvatar" 的回调。
   *   拿到的是【临时路径】，这里先存着 —— 等点「微信一键登录」时
   *   一起上传到 COS 拿永久 URL，再连同昵称一起发给后端。
   */
  onChooseAvatar(e) {
    const path = (e.detail && e.detail.avatarUrl) || '';
    if (!path) return;
    this.setData({ avatarUrl: path });
  },

  /** 昵称输入 */
  onNicknameInput(e) {
    this.setData({ nickname: e.detail.value || '' });
  },

  /** 昵称输入框失焦 —— 清洗一下（去空白、超长截断） */
  onNicknameBlur(e) {
    const clean = wechatUser.cleanNickname(e.detail.value);
    this.setData({ nickname: clean });
  },

  /* ---------------- 微信登录 ---------------- */

  /**
   * 微信一键登录
   *   → api.login() 内部调 wx.login 拿 code → 发给服务器换 token
   *   → 如果用户选了头像，顺手先传到 COS 拿永久 URL
   *   → 成功后进首页（reLaunch，清掉登录页）
   */
  onLogin() {
    if (!this.data.agreed) {
      wx.showToast({ title: '请先阅读并同意协议', icon: 'none' });
      return;
    }
    if (this.data.logging) return;
    this.setData({ logging: true });

    const that = this;

    /* ① 先把头像传上 COS —— 拿到永久 URL
     * ⚠️ 选中的头像是【临时路径】，小程序退出就没了，
     *    直接发给后端等于没存。 */
    this.uploadAvatarIfNeeded()
      .then(function (avatarUrl) {
        /* ② 带着昵称头像去登录 */
        const profile = {};
        const nickname = wechatUser.cleanNickname(that.data.nickname);
        if (nickname) profile.nickname = nickname;
        if (avatarUrl) profile.avatarUrl = avatarUrl;
        return api.login(profile);
      })
      .then(function (res) {
        if (!res || res.code !== 0) {
          throw new Error((res && res.msg) || '登录失败');
        }
        wx.reLaunch({ url: '/pages/index/index' });
      })
      .catch(function (err) {
        that.setData({ logging: false });
        wx.showToast({
          title: (err && err.message) || '登录失败，请重试',
          icon: 'none',
          duration: 2200,
        });
      });
  },

  /**
   * 把选好的头像传到 COS，换永久 URL
   * ---------------------------------------------------------------------------
   *   没选头像 → 直接 resolve(null)，不阻塞登录。
   *   选了但上传失败 → 也 resolve(null)（不因为头像传不上去就登不了录），
   *   只是这次登录的头像是默认的。
   *
   * @returns {Promise<string|null>} COS 上的头像 URL
   */
  uploadAvatarIfNeeded() {
    const path = this.data.avatarUrl;
    if (!path) return Promise.resolve(null);

    const that = this;
    this.setData({ uploadingAvatar: true });

    return api.uploadAvatar(path)
      .then(function (res) {
        return (res && res.url) || null;
      })
      .catch(function () {
        /* 头像传不上去不算登录失败 —— 继续登录，用默认头像 */
        return null;
      })
      .then(function (url) {
        that.setData({ uploadingAvatar: false });
        return url;
      });
  },

  /**
   * 「先吃瓜围观」
   *   不登录也能看广场 —— 这是拉新入口，不能挡着。
   *   游客态：后端所有接口都是 optionalAuth，不带 token 也能读公开数据。
   */
  goGuest() {
    wx.reLaunch({ url: '/pages/square/index' });
  },

  /* ================= 测试账号（内测用）================= */

  /**
   * 拉取测试账号列表
   *   后端没开测试通道（TEST_MODE=false）时会报错 ——
   *   这时【静默隐藏】整个面板，不打扰正常用户。
   *
   * ⚠️【前端开关先拦一道】
   *   utils/beta.js 里的 SHOW_TEST_PANEL 是【展示开关】——
   *   关掉它就不发这个请求了，连后端的测试通道都不用碰。
   *   （后端 TEST_MODE 是【能力开关】，内测期间要留着，
   *     不然就没法随时切号测流程了。）
   */
  loadTestAccounts() {
    if (!beta.SHOW_TEST_PANEL) return;

    const that = this;
    api.testAccounts()
      .then(function (res) {
        if (!res || res.code !== 0) return;
        const list = decorateAccounts(res.data);
        if (!list.length) return;

        /* 恢复上次选中的那个号（存在本地） */
        const savedId = store.get(store.TEST_USER_KEY);
        let idx = 0;
        for (let i = 0; i < list.length; i++) {
          if (list[i].id === savedId) { idx = i; break; }
        }

        that.setData({
          testAvailable: true,
          testAccounts: list,
          testIndex: idx,
          testSelected: list[idx],
        });
      })
      .catch(function () {
        /* 测试通道没开 —— 什么都不做，面板不显示 */
      });
  },

  /**
   * 选中某个测试账号
   * @param {object} e picker 的 change 事件
   */
  onTestAccountChange(e) {
    const idx = Number(e.detail.value) || 0;
    const list = this.data.testAccounts;
    const cur = list[idx];
    if (!cur) return;

    this.setData({ testIndex: idx, testSelected: cur });
    /* 先记下来 —— 即使用户没点「进入」，刷新后也还记得选了哪个 */
    store.set(store.TEST_USER_KEY, cur.id);
  },

  /**
   * 用选中的测试账号进入
   */
  onTestLogin() {
    const sel = this.data.testSelected;
    if (!sel) {
      wx.showToast({ title: '先选一个测试账号', icon: 'none' });
      return;
    }
    if (this.data.testLogging) return;
    this.setData({ testLogging: true });

    const that = this;
    api.testLogin(sel.id)
      .then(function (res) {
        if (!res || res.code !== 0) {
          throw new Error((res && res.msg) || '测试登录失败');
        }
        wx.reLaunch({ url: '/pages/index/index' });
      })
      .catch(function (err) {
        that.setData({ testLogging: false });
        wx.showToast({
          title: (err && err.message) || '测试登录失败',
          icon: 'none',
          duration: 2400,
        });
      });
  },

  /**
   * 清除测试账号
   *   删掉本地记的编号 + 登出，这样后续请求就不再带测试参数了。
   */
  onClearTest() {
    store.remove(store.TEST_USER_KEY);
    store.remove('token');
    store.remove('user');

    const app = getApp();
    if (app) {
      app.globalData.token = '';
      app.globalData.user = null;
    }

    this.setData({
      testSelected: null,
      testIndex: 0,
      testLogging: false,
    });
    wx.showToast({ title: '已清除测试账号', icon: 'none' });
  },
});
