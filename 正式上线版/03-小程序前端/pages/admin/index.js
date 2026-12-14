/**
 * 亏了 · 正式上线版 · 管理后台（内部工具）
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「有哪些筹备中的 Flag 可以立刻结束」「全部 Flag 现在什么状态」
 *
 * 【⚠️ 上线前删掉这个页面】
 *   删除清单：
 *     ① pages/admin/ 整个目录（本文件 + wxml + wxss + json）
 *     ② app.json 里那一行 "pages/admin/index"
 *     ③ pages/me/index.wxml 里管理后台那个按钮
 *     ④ pages/me/index.js 里 goAdmin 方法
 *     ⑤ pages/me/index.wxss 里 .navbar-action-multi
 *   删完之后普通用户的所有页面和功能照常运行，一点影响都没有。
 *
 * 【它不依赖任何业务接口】
 *   只用 /api/admin/* 这三个新接口。
 *   后端对应的 src/routes/admin.js 也是独立的，删掉即可。
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

/* 状态 → { 文案, 徽标类 }（跟 myFlags 页保持同一套口径） */
const STATUS_MAP = {
  prep: { text: '筹备中', cls: 'tag-outline' },
  running: { text: '进行中', cls: 'tag-brand' },
  settling: { text: '结算中', cls: 'tag-amber' },
  success: { text: '达标', cls: 'tag-mint' },
  failed: { text: '未达标', cls: 'tag-gray' },
  broken: { text: '断卡', cls: 'tag-gray' },
  cancelled: { text: '已取消', cls: 'tag-gray' },
};

Page({
  data: {
    loading: true,
    /* 筹备中的 Flag（可操作的） */
    prepList: [],
    /* 全部 Flag（只看的） */
    allList: [],
    /* 正在处理的 Flag ID —— 防止重复点击 */
    workingId: '',
  },

  onShow() {
    this.load();
  },

  /**
   * 拉数据
   * ---------------------------------------------------------------------------
   * 两个接口一起拉，任一失败都不影响另一个显示。
   */
  load() {
    const that = this;

    api.get('/api/admin/prep-flags')
      .then(function (res) {
        const list = (res && res.code === 0 && res.data && res.data.list) || [];
        that.setData({ prepList: that.decoratePrep(list) });
      })
      .catch(function () {
        /* 错误提示 api.js 已统一弹了，这里不用再弹 */
      });

    api.get('/api/admin/flags')
      .then(function (res) {
        const list = (res && res.code === 0 && res.data && res.data.list) || [];
        that.setData({ allList: that.decorateAll(list), loading: false });
      })
      .catch(function () {
        that.setData({ loading: false });
      });
  },

  /**
   * 给筹备中的 Flag 补上「还剩多久」文案
   * ---------------------------------------------------------------------------
   * 后端给了 prepRemainSec（服务器算好的剩余秒数），
   * 前端只需要把它翻译成「23 小时 12 分」这种。
   */
  decoratePrep(list) {
    return (list || []).map(function (f) {
      const sec = Number(f.prepRemainSec) || 0;
      return Object.assign({}, f, {
        remainText: f.prepRemainSec > 0 ? ('还剩 ' + humanSec(sec)) : '已到期（等定时任务接手）',
      });
    });
  },

  /** 给全部 Flag 补上状态徽标 */
  decorateAll(list) {
    return (list || []).map(function (f) {
      const m = STATUS_MAP[f.status] || STATUS_MAP.running;
      return Object.assign({}, f, {
        tagText: m.text,
        tagCls: m.cls,
      });
    });
  },

  /**
   * 点「立刻结束」→ 二次确认 → 调接口
   * ---------------------------------------------------------------------------
   * ⚠️ 为什么要二次确认
   *   这个操作会【冻结见证席名单】并且【改掉这一局的生效日】——
   *   做完之后不能再邀请见证席了，属于不可逆操作。
   */
  skipPrep(e) {
    const id = e.currentTarget.dataset.id;
    const title = e.currentTarget.dataset.title;
    if (!id || this.data.workingId) return;

    const that = this;

    wx.showModal({
      title: '结束筹备期',
      content: '「' + title + '」将立即进入打卡阶段，见证席名单会同时冻结。确定吗？',
      confirmText: '立刻开始',
      confirmColor: '#FF6B00',
      cancelText: '再等等',
      success: function (res) {
        if (!res.confirm) return;
        that.setData({ workingId: id });

        api.post('/api/admin/flags/' + id + '/skip-prep', {})
          .then(function (r) {
            if (r && r.code === 0) {
              wx.showToast({ title: '已开始，可以打卡了', icon: 'none' });
            }
            that.load();
          })
          .catch(function () {
            /* 错误提示 api.js 已统一弹了 */
            that.setData({ workingId: '' });
          });
      },
    });
  },

  onBack() {
    nav.safeBack('/pages/me/index');
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 秒 → 「23 小时 12 分」 */
function humanSec(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return h + ' 小时 ' + m + ' 分';
  if (m > 0) return m + ' 分';
  return s + ' 秒';
}
