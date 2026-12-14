/**
 * 亏了 · 正式上线版 · 见证席面板
 * ===========================================================================
 * 【这个页面回答什么】
 *   「我要见证的这一局，现在该我判什么」
 *
 * 【三种进入方式】
 *   · 不带参数        → 见证席面板（我所有的见证任务）
 *   · 带 flagId       → 某个局的见证席面板（从目标详情页跳过来）
 *   · 带 tab=pool     → 见证席候选池（给别人挑见证席）
 *
 * 【卡片结构（demo: witnessFlagCard）】
 *   卡头 → 进度条 → 节点条 → 聚焦点（待判那一步）
 *   一个 Flag 一张卡，节点条标出「我判到第几步」。
 *
 * 【判定只有三个选项】
 *   通过 —— 打卡照和体重读数看着没问题
 *   判作弊 —— 明显造假
 *   存疑 —— 看不清、拿不准
 *
 * 【重要】判定了不能反悔。每个节点每人只能判一次。
 * ===========================================================================
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

Page({
  data: {
    flagId: '',
    mode: 'panel',        /* panel / single / pool */
    loading: true,

    /* ---- 见证席面板 ---- */
    groups: [],           /* 一个 Flag 一张卡 */
    summary: { flags: 0, pending: 0, done: 0 },
    /* ⚠️ 2026-12-03：我有没有【申请成功】（进了见证席候选池）
     *   true  → 已经申请过了，「申请成为见证席」按钮不再显示（终身有效）
     *   false → 没申请 / 申请失败（互动不够 10 次）→ 按钮留着，用户还能再申请
     *
     * ⚠️ 判定依据是 witness_pool 表（申请成功就进池了），
     *   不是 flag_witness（那是「已经被某个局接受」，是另一个阶段）。 */
    applied: false,

    /* ---- 候选池 ---- */
    poolList: [],
    poolSort: 'relation',
    poolSorts: [],
    poolSortDesc: '',

    /* ---- 判定弹层 ---- */
    showPick: false,
    pickFlagId: '',
    pickNode: 0,
    pickNodeName: '',
    pickDecision: '',
    pickReason: '',
    submitting: false,

    /* ---- 申请成为见证席 ---- */
    showApply: false,
    applyText: '',
  },

  onLoad(options) {
    const flagId = options.flagId || '';
    const tab = options.tab || '';

    if (tab === 'pool') {
      this.setData({ mode: 'pool', flagId: flagId });
      this.loadPool();
      return;
    }

    this.setData({
      flagId: flagId,
      mode: flagId ? 'single' : 'panel',
    });
  },

  onShow() {
    if (this.data.mode === 'pool') {
      this.loadPool();
      return;
    }
    this.loadTasks();
  },

  onPullDownRefresh() {
    const that = this;
    if (this.data.mode === 'pool') {
      this.loadPool().then(function () { wx.stopPullDownRefresh(); });
      return;
    }
    this.loadTasks().then(function () { wx.stopPullDownRefresh(); });
  },

  /* =======================================================================
   * 一、见证席面板
   * ==================================================================== */
  loadTasks() {
    const that = this;
    const url = this.data.flagId
      ? '/api/witness/panel/' + this.data.flagId
      : '/api/witness/tasks';

    return api.get(url).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data || {};

      /* 带 flagId 时后端返回的是【单个局】，
       * 不带时返回的是【列表 + 摘要】—— 两种结构要归一。 */
      const groups = this.data.flagId ? [d] : (d.list || []);

      /* ⚠️ 2026-12-03【我有没有申请成功】
       *   「申请成为见证席」按钮只在【还没申请成功】时显示 ——
       *   申请成功（进了候选池）就永久消失，用户不用反复申请。
       *
       *   ⚠️ 两种响应结构都有顶层 applied：
       *     · /api/witness/tasks      → d.applied
       *     · /api/witness/panel/:id  → d.applied
       */
      const applied = !!d.applied;

      /* ⚠️ 2026-12-05【见证席面板只显示「需要判定」的局】
       * ------------------------------------------------------------------
       * 【用户口径】
       *   ① 「在见证的局 / 待你判定 / 已判定」三个统计不再这个页面显示
       *   ② 已经结束的 FLAG 不再这个页面显示
       *   ③ 也就是说：这个页面【只有需要判定的节点】才展示
       *
       * 【为什么前端过滤就够，后端不用动】
       *   后端 buildWitnessGroup 里已经做了两件事：
       *     · 局结算了（success / failed / cancelled）→ pending = null
       *     · 这一关我还没判                → pending = 那一关
       *   所以「pending 有值」= 「这个局还有一关在等我判」，
       *   两个要求一次过滤就同时满足了。
       *
       * 【为什么还要排掉 state === 'fail'】
       *   'fail' = 那一关打卡被 AI 拒了（断卡）。
       *   这种节点【没有照片可判】，见证席点进去也判不了 ——
       *   后端把 pending 指向它只是因为「走到了但我没判」，
       *   但它不属于「需要判定」，所以整张卡剔掉。
       *
       * 【押金逻辑 / 状态机 / 鉴权 / 接口 / 数据库：一律没动】
       *   这里只是前端把返回的列表「筛一下再显示」，不写库、不改协议。
       *
       * 【两种模式分开处理】
       *   panel（列表，我的全部见证任务）
       *     → 【只留「需要判定」的】：pending 有值，且不是断卡节点。
       *   single（钻进来，某个具体的局）
       *     → 保留这张卡（用户是冲着这个局来的，白屏反而莫名其妙），
       *       但【已经结束的局】照样不显示。 */
      const decorated = groups.map(function (g) { return that.decorate(g); });
      const ENDED = ['success', 'failed', 'cancelled'];
      let showGroups;
      if (this.data.flagId) {
        /* 钻进来的单局：只排掉已结束的 */
        showGroups = decorated.filter(function (g) {
          return ENDED.indexOf(g.status) < 0;
        });
      } else {
        /* 面板列表：只留「现在该我判」的 */
        showGroups = decorated.filter(function (g) {
          return !!g.pending && g.pending.state !== 'fail';
        });
      }

      that.setData({
        loading: false,
        groups: showGroups,
        applied: applied,
        summary: d.summary || {
          flags: groups.length,
          pending: groups.filter(function (g) { return !!g.pending; }).length,
          done: groups.reduce(function (n, g) { return n + (g.done || 0); }, 0),
        },
      });
    }.bind(this)).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 补上前端要用的派生字段
   * ① 节点条上的标记：✓ / ? / ! / 序号
   * ② 节点状态类名：wf-step-now（轮到你判）/ wf-step-done（我判过）/ wf-step-future
   *
   * ⚠️【为什么状态类名在 JS 里算，不在 WXML 里写三元】
   *   WXML 里写 `{{cond ? 'wf-step-now' : (cond2 ? 'wf-step-done' : 'wf-step-future')}}`
   *   是【嵌套三元】—— 预览工具解析不了，真机上虽然能跑但极难读。
   *   更重要的是：这里有【三态】，在 JS 里一次算清楚，
   *   WXML 只负责「贴上去」，跟第一阶段的教训一致（页面只显示，不做判断）。
   */
  decorate(g) {
    const pendingId = g.pendingId || 0;
    const nodes = (g.nodes || []).map(function (n) {
      let mark = '';
      if (n.mine === 'pass') mark = '✓';
      else if (n.mine === 'doubt') mark = '?';
      else if (n.mine === 'cheat') mark = '!';
      else if (n.state === 'fail') mark = '×';

      /* 状态类名 */
      let uiState = 'wf-step-future';
      if (n.index === pendingId) uiState = 'wf-step-now';
      else if (n.mine) uiState = 'wf-step-done';

      return Object.assign({}, n, { mark: mark, uiState: uiState });
    });

    return Object.assign({}, g, {
      nodes: nodes,
      shots: g.shots || [],
      shotSlots: g.shotSlots || [],
    });
  },

  /* =======================================================================
   * 二、候选池
   * ==================================================================== */
  loadPool() {
    const that = this;
    /* ⚠️ 2026-12-04：带上 flagId
     *   后端要知道「这个局」才能算出每个人在这个局的
     *   「已邀请 / 已接受 / 已报名」状态（邀请按钮置灰用）。
     *   —— 不带的话这些状态全是 false，
     *      用户就能对同一个人反复点「邀请」，
     *      第二次撞后端「这个人已经在名单里了」。 */
    return api.get('/api/witness/pool?sort=' + this.data.poolSort
      + '&flagId=' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = res.data || {};
      const list = (d.list || []).map(function (p) {
        return Object.assign({}, p, {
          witnessRatePct: Math.round((Number(p.witnessRate) || 0) * 100),
          /* ⚠️【按钮四态】跟 pages/witnessPool 一致
           *   已是见证席 / 待接受 / 已报名 / 邀请 */
          inviteDisabled: !!p.inList || !!p.applied,
          inviteBtnText: p.accepted ? '已是见证席'
            : (p.inList ? '待接受'
              : (p.applied ? '已报名' : '邀请')),
        });
      });
      const sorts = d.sorts || [];
      const cur = sorts.filter(function (s) { return s.key === (d.sort || that.data.poolSort); })[0];

      that.setData({
        loading: false,
        poolList: list,
        poolSorts: sorts,
        poolSort: d.sort || that.data.poolSort,
        poolSortDesc: cur ? cur.desc : '',
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /* ⚠️ 2026-12-05：排序控件换成 <k-seg> 之后，事件源变了
   *   <k-seg> 统一发 change，值在 e.detail.value 里。
   *   （原来是自己手写的裸 <button>，用 dataset.key 取值。）
   *   dataset.key 兜底保留，方便以后改回原生 button。 */
  onPoolSortChange(e) {
    const key = (e.detail && e.detail.value) ||
      (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.key);
    if (!key || key === this.data.poolSort) return;
    this.setData({ poolSort: key });
    this.loadPool();
  },

  /* =======================================================================
   * 三、判定
   * ==================================================================== */
  openPick(e) {
    const flagId = e.currentTarget.dataset.flag;
    const nodeIndex = Number(e.currentTarget.dataset.node);

    /* 找到这一步的名字（弹层标题要显示「第 N 天「节点名」」）*/
    let nodeName = '';
    for (let i = 0; i < this.data.groups.length; i++) {
      const g = this.data.groups[i];
      if (g.flagId !== flagId) continue;
      const n = (g.nodes || []).filter(function (x) { return x.index === nodeIndex; })[0];
      if (n) nodeName = n.name;
      break;
    }

    this.setData({
      showPick: true,
      pickFlagId: flagId,
      pickNode: nodeIndex,
      pickNodeName: nodeName,
      pickDecision: '',
      pickReason: '',
    });
  },

  closePick() {
    this.setData({
      showPick: false,
      pickFlagId: '',
      pickNode: 0,
      pickNodeName: '',
      pickDecision: '',
      pickReason: '',
    });
  },

  selectDecision(e) {
    const key = e.currentTarget.dataset.key;
    const that = this;
    /* 选「判作弊」：先说清后果再落选 */
    if (key === 'cheat') {
      wx.showModal({
        title: '确认判作弊？',
        content: '提交后转人工审核。若坐实：对方局判负、信用 -30；你本人 +3。误判会被扣分。',
        /* ⚠️ 微信 showModal 的 confirmText / cancelText 最长 4 个字 */
        confirmText: '确认',
        confirmColor: '#C9302D',
        success: function (r) {
          if (r.confirm) that.setData({ pickDecision: 'cheat' });
        },
      });
      return;
    }
    this.setData({ pickDecision: key });
  },

  onReasonInput(e) {
    this.setData({ pickReason: e.detail.value });
  },

  submitPick() {
    const { pickDecision, pickReason, pickFlagId, pickNode, submitting } = this.data;
    if (!pickDecision) {
      wx.showToast({ title: '请选择一个判定', icon: 'none' });
      return;
    }
    if (submitting) return;

    const that = this;
    wx.showModal({
      title: '提交判定？',
      content: '判定提交后不可撤销，会记入信用分。',
      confirmText: '确认提交',
      success: function (r) {
        if (!r.confirm) return;
        that.setData({ submitting: true });
        api.post('/api/witness/verdict', {
          flagId: pickFlagId,
          nodeIndex: pickNode,
          decision: pickDecision,
          reason: pickReason,
        }).then(function (res) {
          if (res && res.code === 0) {
            const hint = res.data && res.data.creditHint;
            const toast = (hint && hint.text) || res.msg || '判定已提交';
            wx.showToast({ title: toast, icon: 'none', duration: 2500 });
            that.closePick();
            that.loadTasks();
          }
          that.setData({ submitting: false });
        }).catch(function () {
          that.setData({ submitting: false });
        });
      },
    });
  },

  /* =======================================================================
   * 四、申请成为见证席
   * ==================================================================== */
  showApply() {
    this.setData({
      showApply: true,
      applyText:
        '累计完成 10 次互动（点赞或留言）即可申请成为见证席。\n\n' +
        '成为见证席后，别人 Flag 的起始 / 中期 / 结束称重会推给你判定。\n' +
        '判定通过 +2 分，判定作弊坐实 +3 分，存疑 0 分。\n' +
        '判定不可反悔，会公开并影响信用分。',
    });
  },

  closeApply() {
    this.setData({ showApply: false });
  },

  applyWitness() {
    const that = this;
    api.post('/api/witness/pool/apply').then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '已进入候选池', icon: 'success' });
        that.setData({ showApply: false });
        /* ⚠️ 2026-12-03：申请成功后要刷新面板 ——
         *   否则「申请成为见证席」按钮会留在屏幕上
         *   （applied 还是 false，要等下次进页面才变）。
         *   申请成功 = 进池 = 终身有效，第二次就不用再申请了。 */
        that.loadTasks();
      }
    }).catch(function () {});
  },

  /* =======================================================================
   * 五、其它
   * ==================================================================== */
  inviteFromPool(e) {
    const userId = e.currentTarget.dataset.uid;
    if (!this.data.flagId) {
      wx.showToast({ title: '请从筹备期的目标里邀请', icon: 'none' });
      return;
    }
    const that = this;
    api.post('/api/witness/pool/invite', {
      flagId: this.data.flagId,
      userId: userId,
    }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '邀请已发出', icon: 'success' });
        /* ⚠️ 2026-12-04：重新拉一次列表，让按钮态跟后端一致。
         *   （以前是本地标记「已邀请」——
         *    后端 GET /api/witness/pool 的状态字段当时还没实现，
         *    不本地标记的话，邀完再点一次会撞后端
         *    「这个人已经在名单里了」。
         *    现在后端返回真实状态了，重拉一次最准。） */
        that.loadPool();
      }
    }).catch(function () {});
  },

  goProfile(e) {
    const uid = e.currentTarget.dataset.uid;
    if (!uid) return;
    wx.navigateTo({ url: '/pages/profile/index?id=' + uid });
  },

  previewPhoto(e) {
    const src = e.currentTarget.dataset.src;
    if (!src) return;
    wx.previewImage({ urls: [src], current: src });
  },

  /** 返回上一页 */
  onBack() {
    nav.safeBack();
  },

  /** 空函数 —— 用于阻止弹层内点击冒泡 */
  noop() {},
});
