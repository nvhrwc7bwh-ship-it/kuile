/**
 * 亏了 · 正式上线版 · 判定详情
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这一步到底要判什么 —— 物证、体重、AI 筛查结果」
 *
 * 【结构对齐 demo: PAGES.verdictDetail】
 *   ① 局的信息卡（谁的局 + 第几天 + 节点名 + 截止时间 + 目标）
 *   ② 物证原图
 *   ③ 两格（起始 kg / 本次 kg）
 *   ④ AI 筛查结果
 *   ⑤ 底部固定「去判定」
 *
 * 【⚠️ 关键口径（2026-11-23 用户口径）】
 *   判定详情页跟着【当前待判节点】走 ——
 *   物证、体重、打卡词都要对应「我正要判的那一步」，不能写死。
 *
 * 【⚠️ demo 的三处「假东西」在这一版里的处理】
 *   ① 物证原图：demo 是一块渐变色占位块
 *      —— 这里放真实的打卡照片（没有就显示占位）。
 *   ② AI 筛查三条：demo 是写死的「OCR 置信度 0.94」
 *      —— 这里读后端的 ai_score / ai_reason / random_word。
 *   ③ 「去判定」：demo 只弹一个框
 *      —— 这里真的调 POST /api/witness/verdict 落库。
 */
const api = require('../../utils/api');

Page({
  data: {
    loading: true,
    flagId: '',
    nodeIndex: 0,
    node: null,
    ownerName: '',
    title: '',
    startWeightText: '—',
    nodeWeightText: '—',
    ocrText: '—',
    wordText: '—',
    mineText: '',
    canJudge: false,

    /* 判定弹层 */
    showPick: false,
    decision: '',
    reason: '',
    submitting: false,
  },

  onLoad(options) {
    const opts = options || {};
    this.setData({
      flagId: opts.flagId || opts.id || '',
      nodeIndex: Number(opts.node || 0),
    });
    this.load();
  },

  load() {
    const that = this;
    const flagId = this.data.flagId;
    if (!flagId) {
      this.setData({ loading: false });
      return Promise.resolve();
    }

    return api.get('/api/witness/panel/' + flagId).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const g = res.data || {};

      /* 找到「我正要判的那一步」
       * 优先用 URL 里指定的节点；没指定就用后端给的 pending。 */
      const nodes = g.nodes || [];
      let node = null;
      if (this.data.nodeIndex) {
        node = nodes.filter(function (n) { return n.index === that.data.nodeIndex; })[0] || null;
      }
      if (!node) node = g.pending || (nodes[0] || null);

      that.setData({
        loading: false,
        node: node,
        ownerName: (g.owner && g.owner.name) || '',
        title: g.title || '',
        startWeightText: fmtWeight(g.startWeight),
        nodeWeightText: node ? fmtWeight(node.weight) : '—',
        ocrText: node && node.aiScore !== null && node.aiScore !== undefined
          ? Number(node.aiScore).toFixed(2) : '—',
        wordText: (node && node.randomWord) || '—',
        mineText: node && node.mine ? verdictText(node.mine) : '',
        canJudge: !!(node && !node.mine && node.state !== 'future'),
      });
    }.bind(this)).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* =======================================================================
   * 判定
   * ==================================================================== */
  openPick() {
    if (!this.data.canJudge) {
      wx.showToast({ title: '这一步不能判', icon: 'none' });
      return;
    }
    this.setData({ showPick: true, decision: '', reason: '' });
  },

  closePick() {
    this.setData({ showPick: false, decision: '', reason: '' });
  },

  selectDecision(e) {
    const key = e.currentTarget.dataset.key;
    const that = this;
    if (key === 'cheat') {
      wx.showModal({
        title: '确认判作弊？',
        content: '提交后转人工审核。若坐实：对方局判负、信用 -30；你本人 +3。误判会被扣分。',
        /* ⚠️ 微信 showModal 的 confirmText / cancelText 最长 4 个字 */
        confirmText: '确认',
        confirmColor: '#C9302D',
        success: function (r) {
          if (r.confirm) that.setData({ decision: 'cheat' });
        },
      });
      return;
    }
    this.setData({ decision: key });
  },

  onReasonInput(e) {
    this.setData({ reason: e.detail.value });
  },

  submit() {
    const { decision, reason, flagId, node, submitting } = this.data;
    if (!decision) {
      wx.showToast({ title: '请选择一个判定', icon: 'none' });
      return;
    }
    if (!node || submitting) return;

    const that = this;
    wx.showModal({
      title: '提交判定？',
      content: '判定提交后不可撤销，会记入信用分。',
      confirmText: '确认提交',
      success: function (r) {
        if (!r.confirm) return;
        that.setData({ submitting: true });
        api.post('/api/witness/verdict', {
          flagId: flagId,
          nodeIndex: node.index,
          decision: decision,
          reason: reason,
        }).then(function (res) {
          if (res && res.code === 0) {
            wx.showToast({ title: '判定已提交', icon: 'success' });
            that.closePick();
            that.setData({ nodeIndex: 0 });
            that.load();
          }
          that.setData({ submitting: false });
        }).catch(function () {
          that.setData({ submitting: false });
        });
      },
    });
  },

  /* =======================================================================
   * 其它
   * ==================================================================== */
  previewPhoto() {
    const src = this.data.node && this.data.node.photoUrl;
    if (!src) return;
    wx.previewImage({ urls: [src], current: src });
  },

  goPanel() {
    wx.navigateBack({
      fail: function () {
        wx.navigateTo({ url: '/pages/witness/index' });
      },
    });
  },

  onBack() {
    wx.navigateBack({
      fail: function () {
        wx.redirectTo({ url: '/pages/witness/index' });
      },
    });
  },

  noop() {},
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 体重：null → '—'，否则去掉多余的 0 */
function fmtWeight(w) {
  if (w === null || w === undefined || w === '') return '—';
  const n = Number(w);
  if (isNaN(n)) return String(w);
  return String(Math.round(n * 10) / 10);
}

/** 判定代码 → 中文 */
function verdictText(d) {
  if (d === 'pass') return '通过';
  if (d === 'cheat') return '判作弊';
  if (d === 'doubt') return '存疑';
  return d || '';
}
