/**
 * 亏了 · 正式上线版 · 「立据」凭证
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这一局的承诺是什么、锁死了什么」
 *
 * 【结构对齐 demo: PAGES.credDetail】
 *   ① 一张橙色凭证卡
 *   ② 一条说明
 *
 * 【数据来源】
 *   GET /api/flags/:id/voucher —— 后端拼好的一张凭证。
 *   —— 页面不自己算，改成「拿到什么贴什么」。
 */
const api = require('../../utils/api');

Page({
  data: {
    loading: true,
    flagId: '',
    voucher: null,
  },

  onLoad(options) {
    this.setData({ flagId: (options && options.id) || '' });
    this.load();
  },

  load() {
    const that = this;
    const id = this.data.flagId;
    if (!id) {
      this.setData({ loading: false });
      return Promise.resolve();
    }
    return api.get('/api/flags/' + id + '/voucher').then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const v = res.data;
      that.setData({
        loading: false,
        voucher: {
          no: v.no,
          owner: v.owner,
          /* 「68.4kg → 63.4kg / 30 天」 */
          goalText: v.goal.startWeight + 'kg → ' + v.goal.targetWeight + 'kg / ' + v.goal.days + ' 天',
          /* 「@小李 @阿May @大壮 @小美」 */
          witnessText: v.witnesses && v.witnesses.length
            ? v.witnesses.map(function (w) { return '@' + w.name; }).join(' ')
            : '暂无',
          supervisorCount: v.supervisorCount,
          /* 「500 元（30 天 · 区间 500–2000）」 */
          depositText: v.deposit + ' 元（' + v.goal.days + ' 天 · 区间 ' + v.depositRange + '）',
          randomWord: v.randomWord,
          lockedText: formatTime(v.lockedAt),
          outcome: v.outcome,
        },
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 保存凭证图
   * ---------------------------------------------------------------------------
   * ⚠️ 小程序没有「一键截图」，能做的只有两件事：
   *   ① 把这张凭证画成图片（用 canvas）→ 存到相册
   *   ② 让用户自己截图（提示语）
   *   —— 这里做的是【提示用户截图】+【打开相册权限引导】，
   *      不假装能自动截图（自动截图在微信里是做不到的）。
   */
  saveVoucher() {
    wx.showModal({
      title: '保存凭证图',
      content: '微信不支持自动截图。请点右上角「···」→「保存到相册」或直接用系统截图，把这张凭证存下来。',
      showCancel: false,
      confirmText: '知道了',
    });
  },

  onBack() {
    wx.navigateBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 时间戳 → 「2026-09-08 09:41:07」 */
function formatTime(t) {
  if (!t) return '—';
  const s = String(t).replace('T', ' ');
  return s.length >= 19 ? s.slice(0, 19) : s;
}
