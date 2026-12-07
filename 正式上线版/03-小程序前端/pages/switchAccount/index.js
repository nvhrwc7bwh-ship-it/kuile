/**
 * 亏了 · 正式上线版 · 切换账号（内部工具 · 上线前删掉）
 * ===========================================================================
 * 【这个页面回答什么】
 *   「我要换个号看看效果」——
 *   选一个预置的测试账号，立刻切过去。
 *
 * 【⚠️ 上线前删掉这个页面】
 *   删除清单：
 *     ① pages/switchAccount/ 整个目录（本文件 + wxml + wxss + json）
 *     ② app.json 里那一行 "pages/switchAccount/index"
 *     ③ pages/me/index.wxml 里「切换账号」那个按钮
 *     ④ pages/me/index.js 里 goSwitchAccount 方法 + showSwitchAccount 字段
 *     ⑤ pages/me/index.js 顶部的 `const beta = require('../../utils/beta');`
 *   删完之后普通用户的所有页面和功能照常运行，一点影响都没有。
 *
 * 【为什么它【不影响任何业务逻辑】】
 *   押金、信用分、状态机、结算、鉴权 —— 一个字节都没改。
 *   这个页面【只做一件事】：把本地记的「测试账号编号」换成另一个，
 *   然后调【已经存在的】POST /api/test/login 换一个登录态。
 *   —— 跟登录页那个面板是【同一条路径】、同一套接口、同一份代码逻辑。
 *
 * 【它为什么能「立刻生效」】
 *   utils/api.js 会把本地的「测试账号编号」自动拼到【每一个】请求后面，
 *   后端的 testAuth 中间件看到这个参数，就把身份换成对应的人。
 *   —— 所以换号之后，所有页面看到的就是新那个号的数据。
 *
 * 【⚠️ 为什么这里要复制一份 decorateAccounts，没有复用登录页的那个】
 *   复用就得改登录页（把那个函数抽到 utils 里）——
 *   那样「上线前删除」要多动一个文件，删除清单更长、更容易漏。
 *   这里复制一份 12 行的纯函数，好处是：
 *     删掉 pages/switchAccount/ 目录 = 这个功能彻底消失，
 *     登录页一个字节都不用动。
 *   （代价是有一小段重复代码 —— 但这是【一次性内部工具】，
 *     重复比耦合更划算。）
 * ===========================================================================
 */
const api = require('../../utils/api');
const store = require('../../utils/store');
const beta = require('../../utils/beta');

/* ---------------------------------------------------------------------------
 * 把后端返回的账号列表整理成 picker 需要的形状
 * （跟登录页那份一样的逻辑，这里是刻意复制的 —— 见文件顶部说明）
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
    /* 正在拉账号列表 */
    loading: true,
    /* 测试通道有没有开 —— 关了就不显示面板 */
    testAvailable: false,
    /* 下拉面板的选项 */
    testAccounts: [],
    /* 当前选中的下标 */
    testIndex: 0,
    /* 当前选中的账号详情（没选时是 null） */
    testSelected: null,
    /* 正在切换中 —— 防止重复点击 */
    testLogging: false,
  },

  onLoad() {
    this.loadTestAccounts();
  },

  /* ---------------- 账号列表 ---------------- */

  /**
   * 拉取测试账号列表
   * ---------------------------------------------------------------------------
   *   后端没开测试通道（TEST_MODE=false）时会报错 ——
   *   这时【静默隐藏】整个面板，不打扰人。
   */
  loadTestAccounts() {
    /* 跟「我的」同一套展示开关；登录页的 SHOW_TEST_PANEL 已关掉，这里不受影响 */
    if (!beta.SHOW_SWITCH_ACCOUNT) {
      this.setData({ loading: false });
      return;
    }

    const that = this;
    api.testAccounts()
      .then(function (res) {
        if (!res || res.code !== 0) {
          that.setData({ loading: false });
          return;
        }
        const list = decorateAccounts(res.data);
        if (!list.length) {
          that.setData({ loading: false });
          return;
        }

        /* 恢复上次选中的那个号（存在本地） */
        const savedId = store.get(store.TEST_USER_KEY);
        let idx = 0;
        for (let i = 0; i < list.length; i++) {
          if (list[i].id === savedId) { idx = i; break; }
        }

        that.setData({
          loading: false,
          testAvailable: true,
          testAccounts: list,
          testIndex: idx,
          testSelected: list[idx],
        });
      })
      .catch(function () {
        /* 测试通道没开 —— 什么都不做，面板不显示 */
        that.setData({ loading: false });
      });
  },

  /* ---------------- 交互 ---------------- */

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
    /* 先记下来 —— 即使用户没点「切换」，刷新后也还记得选了哪个 */
    store.set(store.TEST_USER_KEY, cur.id);
  },

  /**
   * 切换到选中的账号
   * ---------------------------------------------------------------------------
   *   走的是【已经存在的】POST /api/test/login ——
   *   后端签一个真实的 session token 返回给前端，
   *   api.testLogin 内部会把它写进 store（applyLoginResult），
   *   并把「测试账号编号」记下来（后续每个请求都带上）。
   *
   *   ⚠️ 不碰押金、信用分、状态机、鉴权逻辑 ——
   *      拿到登录态之后走的路径，跟登录页那个面板【完全一样】。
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
          throw new Error((res && res.msg) || '切换失败');
        }
        wx.showToast({ title: '已切换到 ' + sel.nickname, icon: 'none', duration: 1200 });
        /* 回到首页 —— reLaunch 清掉整个页面栈，
         *   免得用户按返回键回到「我的」页看到的是旧数据。 */
        setTimeout(function () {
          wx.reLaunch({ url: '/pages/index/index' });
        }, 900);
      })
      .catch(function (err) {
        that.setData({ testLogging: false });
        wx.showToast({
          title: (err && err.message) || '切换失败，请重试',
          icon: 'none',
          duration: 2400,
        });
      });
  },

  /**
   * 返回上一页
   */
  onBack() {
    wx.navigateBack();
  },
});
