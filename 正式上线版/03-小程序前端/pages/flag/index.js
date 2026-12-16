/**
 * 亏了 · 正式上线版 · Flag 详情页
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这个人的减肥目标具体是什么、进行到哪了、有没有人看着」
 *
 * 【按身份显示不同内容】（demo: isMine 分支）
 *   · 发起人 → 看到「我今天的照片」、目标卡不显示体重数据、可取消、可打卡
 *   · 围观者 → 看到「Ta 今天的照片」、目标卡显示目标描述与体重变化、可监督、可提异议
 *
 * 【本页所有派生数据都在前端算】
 *   日历格子、照片条、进度百分比、断卡文案 —— 都是从后端返回的原始数据
 *   派生出来的展示层数据。放在 JS 里算，WXML 就只负责「显示什么」。
 */
const api = require('../../utils/api');
const store = require('../../utils/store');
const nav = require('../../utils/nav');
const { EMOJIS } = require('../../utils/emojis');
const { buildFinaleBursts, finaleDurationMs } = require('../../utils/finaleFireworks');

/** 日历表头 */
const CAL_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** 留言最长 300 字（与后端一致）；表情按 JS 字符串长度计 */
const MSG_MAX = 300;

/** 在光标处插入表情 */
function insertAtCursor(text, cursor, emoji) {
  const src = text || '';
  const pos = cursor == null ? src.length : Math.max(0, Math.min(cursor, src.length));
  const next = src.slice(0, pos) + emoji + src.slice(pos);
  if (next.length > MSG_MAX) return null;
  return { text: next, cursor: pos + emoji.length };
}

/**
 * COS 缩略图 URL
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   打卡照 + 生活照，一天最多 4 张，30 天就是 120 张。
 *   原图实测 1344×1792 / 1733KB —— 120 张就是 200MB+，
 *   页面直接卡住，COS 流量也遭不住。
 *
 * ⚠️【必须用 imageMogr2，不能用 imageView2】
 *   实测（2026-12-04，真实打卡照）：
 *     ?imageView2/thumbnail/320x              → 1733KB（完全没缩）
 *     ?imageMogr2/thumbnail/320x              →  172KB ✓
 *     ?imageMogr2/thumbnail/320x/format/webp  →    8KB ✓
 *   —— imageView2 在这个 bucket 上是无效的，别照着网上教程写。
 *
 * ⚠️【只对原生 COS 域名有效】
 *   现在 COS_CDN_URL 配的就是 bucket.cos.region.myqcloud.com（原生域名），
 *   所以参数能透传。以后换成真正的 CDN 域名会失效 —— 换完要回来测。
 *
 * ⚠️【放大必须用原图】
 *   缩略图只给 <image> 缩略展示用；
 *   wx.previewImage 要传原图 URL（见 previewPhoto 的 data-raw）。
 */
function thumb(url, w) {
  if (!url) return '';
  return url + '?imageMogr2/thumbnail/' + (w || 320) + 'x/format/webp/quality/75';
}

/** 展开折叠区时先显示几天（点「加载更多」每次 +30 天） */
const FIRST_SHOW_DAYS = 7;
const PAGE_DAYS = 30;

/**
 * 结算时间 → 「12月10日」
 * ---------------------------------------------------------------------------
 * 【为什么后端不给现成文案】
 *   后端给的是 settledAt（DATETIME，序列化成 ISO 字符串）。
 *   「12月10日」这种展示文案放在前端算 ——
 *   后端不用为一种展示格式写一堆分支，
 *   以后想改成「2026年12月10日」也只改这一处。
 */
function settledText(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

/** 「今日 MM-DD 未打卡」—— 空态占位统一口径 */
function todayMissLabel(d) {
  const x = d || new Date();
  const mm = ('0' + (x.getMonth() + 1)).slice(-2);
  const dd = ('0' + x.getDate()).slice(-2);
  return '今日' + mm + '-' + dd + '未打卡';
}

Page({
  data: {
    flagId: '',
    flag: null,
    loading: true,

    /* 派生数据 */
    progress: 0,
    todayPhotos: [],
    todayNote: '',
    todayMissText: todayMissLabel(),
    /* ⚠️【按天分组的打卡照 + 生活照】—— 折叠区展开后显示这个
     *   每项 = 一天：3+1 格式（生活照优先、打卡照排最后）+ 体重 + 断卡标记
     *   dayRows = 全量（倒排，最近在上）
     *   visibleDayRows = 按 showDays 截断后【当前该渲染的】那几行 */
    dayRows: [],
    visibleDayRows: [],
    calWeekdays: CAL_WEEKDAYS,
    breakText: '',
    breakDanger: false,
    breakDead: false,
    objectionText: '',
    objectionReason: '',
    canCancel: false,

    /* 交互状态 */
    calOpen: false,
    /* ⚠️ 折叠区已渲染的天数（倒排，最近在上）
     *   展开时先渲染最近 FIRST_SHOW_DAYS 天，
     *   点「加载更多」每次 +PAGE_DAYS 天 */
    showDays: FIRST_SHOW_DAYS,
    messageInput: '',
    messageCursor: 0,
    showMsgEmoji: false,
    emojis: EMOJIS,
    replyTo: null,
    replyText: '',
    replyCursor: 0,
    showReplyEmoji: false,
    showReplyBox: false,
    showWitnessList: false,

    /* 本人成功结算 · 胜利感（2026-12-08）
     *   押金文案不改（通知里说）；按钮不改；只改结果区 + 烟花 + 橙卡 */
    settleVictory: false,
    settleVictorySub: '',
    showVictoryFw: false,
    victoryBursts: [],
    showVerdict: false,
    showMsg: false,
    /* 点赞烟花 */
    likeBurst: { show: false, x: 0, y: 0 },
    verdictNode: null,
    /* 半屏标题：「见证席判定 · 节点名」（点开时才算出来） */
    verdictSheetTitle: '',
    /* ⚠️ 2026-12-05：留言半屏的滚动锚点
     *   留言是【倒序】的（最新的在最上面）。
     *   用户发完留言后，列表顶部多了一条新的，
     *   但他刚才一直在底部（打字的位置在底部）—— 视野里看不到自己刚发的。
     *   所以发完之后把 scroll-into-view 设成顶部那条的 id，
     *   让列表滚到最上面。
     *
     *   ⚠️【为什么要先置空再设值】
     *     小程序的 scroll-into-view：【值不变就不会重新滚动】。
     *     如果只 setData 成新 id，恰好之前已经在这个 id 上，
     *     就不会触发滚动。所以要「先置空 → 下一帧再设目标」，
     *     保证每次都是一次「变化」。 */
    msgAnchor: '',
    /* ⚠️ 2026-12-05：scroll-top 的双保险
     *   scroll-into-view 滚到「某个元素」，可能不是精确的 0；
     *   再配一个 scroll-top=0，保证一定停在【第一行】。 */
    msgScrollTop: 0,
    tickerIndex: 0,

    /* ⚠️ 2026-12-08：分享/扫码进筹备期 → 邀请落地页（直通加入）
     *   inviteLanding: 筹备期 + 非本人 → 不进普通详情
     *   inviteJoined: 已是见证席 → 成功态
     *   slotsFull: 坑位满且自己还没进 → 按钮灰掉 */
    inviteLanding: false,
    inviteJoined: false,
    slotsFull: false,
    joinStatus: '',
    joinBtnText: '接受，当见证',
    canJoinWitness: false,
    joining: false,
    /* 邀请落地页 · 筹备倒计时（HH:MM:SS） */
    invitePrepCountdown: '--:--:--',
  },

  onLoad(options) {
    /* 普通跳转带 id；扫小程序码带 scene（= flagId） */
    let id = (options && options.id) || '';
    if (!id && options && options.scene) {
      try {
        id = decodeURIComponent(options.scene);
      } catch (e) {
        id = String(options.scene);
      }
    }
    if (!id) return;
    this.setData({ flagId: id });
    this.tickerTimer = null;
  },

  onShow() {
    this.load();
  },

  onUnload() {
    if (this.tickerTimer) clearInterval(this.tickerTimer);
    if (this._victoryFwTimer) clearTimeout(this._victoryFwTimer);
    this.clearInvitePrepTimer();
  },

  load() {
    const that = this;
    /* ⚠️ 2026-12-05：返回 promise
     *   发送留言后要「等数据刷新完，再滚到顶部」——
     *   如果不等，setData 还没执行，list[0] 还是旧的，滚不到新留言。 */
    return api.get('/api/flags/' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return;
      }
      const d = that.derive(res.data);
      /* ⚠️ 分页截断在【JS 侧】做 —— 不要在 WXML 里写
       *   `wx:if="{{index < showDays}}"`：
       *   同节点上 wx:for 和 wx:if 同时存在时，wx:if 的优先级更高，
       *   那时 index 还没定义，拿不到 → 截断失效（全量都渲染）。
       *   —— visibleDayRows 是「当前该渲染的那几行」。 */
      d.visibleDayRows = (d.dayRows || []).slice(0, that.data.showDays);

      /* 本人 + 成功：结果区改励志胜利态（押金句 / 分享按钮不动）
       * 有断卡仍成功：不写「没有缺席」，改成承认断卡但走完了 */
      const f = d.flag || {};
      const settleVictory = !!(f.isMine && f.status === 'success');
      const total = Number(f.totalDays) || Number(f.days) || 0;
      const breaks = Number(f.breaks) || 0;
      d.settleVictory = settleVictory;
      d.settleVictorySub = settleVictory
        ? (breaks > 0
          ? (total + ' 天说到做到。中间断过卡，但你还是把这一局走完了。')
          : (total + ' 天打卡全部完成。从第一天到最后一天，你没有缺席。'))
        : '';

      /* 筹备期外人：先挂上邀请落地，避免闪一下普通详情 */
      const raw = res.data || {};
      d.inviteLanding = !!(raw && !raw.isMine && raw.status === 'prep');
      that.setData(Object.assign({ loading: false }, d));
      if (d.inviteLanding) that.startInvitePrepTimer(raw);
      else that.clearInvitePrepTimer();
      if (settleVictory) that.playVictoryFireworksOnce();
      return that.loadJoinState(raw);
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 本人成功结算进页播烟花 —— 同一页面实例只播一次
   * （onShow 会反复 load，不能每次都炸）
   */
  playVictoryFireworksOnce() {
    if (this._victoryFwPlayed) return;
    this._victoryFwPlayed = true;
    const that = this;
    if (this._victoryFwTimer) clearTimeout(this._victoryFwTimer);
    const opt = { short: true };
    this.setData({
      showVictoryFw: true,
      victoryBursts: buildFinaleBursts(opt),
    });
    this._victoryFwTimer = setTimeout(function () {
      that.setData({ showVictoryFw: false, victoryBursts: [] });
    }, finaleDurationMs(opt));
  },

  /**
   * 拉「我能不能当这一局的见证席」
   * ---------------------------------------------------------------------------
   *   只对【别人的筹备中局】有意义 → 进入邀请落地页。
   *   复用 GET /api/witness/recruit/:flagId 的 myStatus / slotsFull。
   */
  loadJoinState(flag) {
    const that = this;
    if (!flag || flag.isMine || flag.status !== 'prep') {
      this.setData({
        inviteLanding: false,
        inviteJoined: false,
        slotsFull: false,
        canJoinWitness: false,
        joinStatus: '',
        joinBtnText: '接受，当见证',
      });
      return Promise.resolve();
    }
    /* 游客：不打需登录接口（避免进详情就弹登录半屏）；按钮点下去再闸 */
    const authGate = require('../../utils/authGate');
    if (!authGate.isLoggedIn()) {
      this.setData({
        inviteLanding: true,
        inviteJoined: false,
        slotsFull: false,
        canJoinWitness: true,
        joinStatus: '',
        joinBtnText: '接受，当见证',
      });
      return Promise.resolve();
    }
    return api.get('/api/witness/recruit/' + this.data.flagId).then(function (res) {
      const d = (res && res.code === 0 && res.data) ? res.data : {};
      const status = d.myStatus || '';
      const joined = status === 'accepted';
      /* applied / invited 在分享链路也会被 join-flag 直通改成 accepted；
         落地页仍允许点「接受，当见证」完成直通 */
      const slotsFull = !!(d.slotsFull) && !joined;
      let btn = '接受，当见证';
      if (joined) btn = '你已是见证席';
      else if (slotsFull) btn = '见证席已满';
      that.setData({
        inviteLanding: true,
        inviteJoined: joined,
        slotsFull: slotsFull,
        joinStatus: status,
        joinBtnText: btn,
        canJoinWitness: !joined && !slotsFull,
      });
    }).catch(function () {
      that.setData({
        inviteLanding: true,
        inviteJoined: false,
        slotsFull: false,
        canJoinWitness: true,
        joinStatus: '',
        joinBtnText: '接受，当见证',
      });
    });
  },

  /** 接受当见证席（分享落地 → 立刻加入，不必等发起人） */
  joinAsWitness() {
    const that = this;
    if (!this.data.canJoinWitness || this.data.joining) return;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      that.setData({ joining: true });
      api.post('/api/witness/join-flag', { flagId: that.data.flagId }).then(function (res) {
        that.setData({ joining: false });
        if (res && res.code === 0) {
          that.setData({
            inviteJoined: true,
            canJoinWitness: false,
            joinStatus: 'accepted',
            joinBtnText: '你已是见证席',
          });
        }
      }).catch(function () {
        that.setData({ joining: false });
        /* 满员 / 冲突：刷新一次状态 */
        that.loadJoinState(that.data.flag);
      });
    });
  },

  /** 邀请落地 / 成功态：回首页（分享进来栈可能只有一页，用 reLaunch） */
  goHomeFromInvite() {
    nav.goHome();
  },

  /**
   * 邀请落地页 · 筹备倒计时
   *   截止时刻优先用 prepEndAt；走完自动刷新，落地页会退回普通详情。
   */
  startInvitePrepTimer(flag) {
    const that = this;
    this.clearInvitePrepTimer();
    if (!flag || flag.status !== 'prep') return;

    let endAt = Number(flag.prepEndAt) || 0;
    if (!endAt) {
      const remain = Number(flag.prepRemainSec || flag.prepRemain) || 0;
      if (remain > 0) endAt = Date.now() + remain * 1000;
      else endAt = Date.now() + 24 * 3600 * 1000;
    }

    const pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    const tick = function () {
      const ms = Math.max(0, endAt - Date.now());
      if (ms <= 0) {
        that.setData({ invitePrepCountdown: '即将开打' });
        that.clearInvitePrepTimer();
        that.load();
        return;
      }
      const total = Math.floor(ms / 1000);
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      that.setData({ invitePrepCountdown: pad(h) + ':' + pad(m) + ':' + pad(s) });
    };

    tick();
    this._invitePrepTimer = setInterval(tick, 1000);
  },

  clearInvitePrepTimer() {
    if (this._invitePrepTimer) {
      clearInterval(this._invitePrepTimer);
      this._invitePrepTimer = null;
    }
  },

  /* =======================================================================
   * 一、派生数据（后端给原始数据，这里算展示层）
   * ==================================================================== */
  derive(f) {
    const total = f.totalDays || f.days || 0;
    const progress = total > 0 ? Math.round((f.checkedDays || 0) / total * 100) : 0;

    /* ---- 打卡记录：按天整理 ---- */
    const checkins = f.checkins || [];
    const okDays = {};
    checkins.forEach(c => {
      if (c.status === 'ok') okDays[c.day] = c;
    });

    /* ---- 今天的照片（demo: todayRowBlock）----
     * ⚠️【2026-12-04 改成 3+1：生活照优先，打卡照排最后】
     *   产品定位是「半展示」—— 围观者想看的是生活照（内容），
     *   打卡照是物证，排最后一位。
     *   ⚠️ 「最后」是指【在已填的格子里排最后】，不是永远钉在第 4 格 ——
     *     只有 1 张生活照时是 [生活][打卡][空][空]，
     *     从左往右连续填充，右边留空。
     */
    const dayNow = f.dayNow || 0;
    const todayCk = checkins.find(c => c.day === dayNow);
    const todayPhotos = [];
    (todayCk && todayCk.photos ? todayCk.photos : []).forEach(p => {
      if (todayPhotos.length >= 3) return;   /* 生活照最多占 3 格 */
      if (!p || !p.url) return;
      todayPhotos.push({
        kind: 'life',
        src: thumb(p.url, 320),
        raw: p.url,
        day: todayCk.day,
      });
    });
    /* 打卡照（物证）排在已填格子的最后 */
    if (todayCk && todayCk.photoUrl) {
      todayPhotos.push({
        kind: 'checkin',
        src: thumb(todayCk.photoUrl, 320),
        raw: todayCk.photoUrl,
        day: todayCk.day,
      });
    }
    /* ⚠️ 2026-12-07：不再补虚线空位 —— 有几张展示几张 */

    /* ---- 能不能提异议（2026-12-07 新增）----
     * 【规则】
     *   异议是针对【今天的打卡物证】的怀疑 ——
     *   Ta 今天还没打卡（或打卡没通过）就没有物证，无凭可疑。
     *   （跟后端 POST /api/social/objections 的那道闸同一口径。）
     *
     * 【已结束的局 → 不显示异议入口】
     *   用户口径：「已结束的局，隐藏入口吧，不用判定了。」
     *
     * 【口径拆开说】
     *   · 打卡通过 = status='ok' 且有照片
     *     （status='ok' 时照片一定在 COS 上 —— 打卡流程是「先传照片 → AI 判定 → 通过」，
     *      所以照片是打卡成功的前提，见 flagService.applyVerdict 的注释）
     *   · status='pending' → 还没打卡（占位行）或照片被 AI 拒了（还没落库）
     *   · status='rejected' → 断卡
     */
    const settled = !!(f.settled);           /* success / failed / cancelled 三种终态 */
    const todayChecked = !!(todayCk && todayCk.status === 'ok' && todayCk.photoUrl);
    const canObjection = !f.isMine && !settled && todayChecked;
    /* ⚠️ 文案要跟后端一致，用户看到的解释才统一 */
    const objectionBlockedText = settled
      ? '这一局已经结束了'
      : (dayNow < 1
        ? '这一局还没开始，开始打卡后才能提出异议'
        : (todayCk && todayCk.status === 'rejected'
          ? 'Ta 今天打卡断卡了，不能提出异议'
          : 'Ta 今天还没打卡成功，打卡成功后才能提出异议'));

    /* ---- 【按天分组】打卡照 + 生活照（折叠区展开后显示）----
     * ⚠️ 审阅的单位是「天」不是「第 37 张图」——
     *   所以一天一行，行内是 3+1（跟今天那块视觉语言一致）。
     *
     * 【断卡判定】
     *   · status='ok'        → 打卡通过，正常行
     *   · status='rejected'  → 断卡（凌晨判定写的），红块行
     *   · status='pending' 且【没有照片】 → 还没打卡，也算断卡
     *     （checkin 是懒生成的，没打过的日子 status 停在 'pending'，
     *      photo_url 为空 —— 这种日子不能显示成「有 1 张打卡照」）
     *   · status='pending' 且【有照片】 → 照片在但 AI 判定还没出结果，正常行
     */
    const dayRows = [];
    checkins.forEach(c => {
      const ckPhotos = [];
      (c.photos || []).forEach(p => {
        if (ckPhotos.length >= 3) return;
        if (!p || !p.url) return;
        ckPhotos.push({ kind: 'life', src: thumb(p.url, 320), raw: p.url });
      });
      const hasPhoto = !!c.photoUrl;
      if (hasPhoto) {
        ckPhotos.push({ kind: 'checkin', src: thumb(c.photoUrl, 320), raw: c.photoUrl });
      }
      const missed = c.status === 'rejected' || (c.status === 'pending' && !hasPhoto);
      dayRows.push({
        day: c.day,
        date: c.date || '',
        /* ⚠️ 2026-12-06 用户口径：
         *   「点击『日历』现在是按第 1 天、第 2 天这样的，改成日期的，12-03，不用写年。」
         *   —— 原来显示「第 N 天」，现在显示「12-03」这种月日。
         *   dateText 是在这里算好（JS 侧），WXML 只管显示。 */
        dateText: fmtMdShort(c.date),
        /* 日历行不展示体重，改展示当日打卡留言；没有就空着 */
        noteText: (c.note && String(c.note).trim()) || '',
        missed: missed,
        makeup: !!c.isMakeup,
        photos: ckPhotos,
        slots: (function () {
          const s = [];
          for (let i = ckPhotos.length; i < 4; i++) s.push({ index: i });
          return s;
        })(),
      });
    });
    /* ⚠️ 倒排 —— 最近的在上（用户最关心今天/最近） */
    dayRows.reverse();

    /* ---- 断卡文案（折叠头右侧）----
     * ⚠️ 2026-12-04 改成紧凑格式「0/1断卡」（原来是「断卡 0/1 次」）
     *   折叠头右边只放得下一小段文字。
     *   ⚠️ breakLimit=0 的局（不能断卡）不能显示「0/0断卡」——
     *     分母为 0 时另起一个说法。 */
    const limit = f.breakLimit || 0;
    const used = f.breaks || 0;
    const breakText = limit ? `${used}/${limit}断卡` : '不能断卡';
    const breakDanger = limit > 0 && used >= limit
      && f.status !== 'success' && f.status !== 'failed';
    const breakDead = f.status === 'failed';

    /* ---- 异议状态文案 ---- */
    const objectionMap = { pending: '等待更多监督席投票', upheld: '异议成立', rejected: '异议不成立' };
    const objectionText = f.objection ? (objectionMap[f.objection.status] || f.objection.status) : '';
    /* 异议理由代码 → 中文（别把 weight_fake 这种内部代码给用户看）*/
    const reasonMap = {
      weight_fake: '体重造假',
      photo_fake: '照片造假',
      identity_fake: '身份造假',
      other: '其他',
    };
    const objectionReason = f.objection ? (reasonMap[f.objection.reasonCode] || f.objection.reasonCode) : '';

    /* ---- 能不能取消（筹备中 / 进行中的本人局；待结算不可）---- */
    const canCancel = !!f.isMine && !f.waitingSettle && (f.status === 'running' || f.status === 'prep');

    /* ---- 节点条右侧的「见证状态」徽标（2026-12-02）----
     * 【为什么要有】
     *   节点条原来只有一个圆点（深=已判定/浅=未判定），
     *   用户看不出「这个节点到底见证了没有」「几号开始」「几号判的」。
     *
     * 【三档状态】
     *   已见证（绿）—— 已经有见证席投过票了（outcome != none）。
     *                 后面跟【实际投票时间】。
     *   待见证（橙）—— 打卡了，但判定窗口里还没人表态。
     *                 后面跟【节点日】（用户能知道从哪天开始）。
     *   未开始（灰）—— 节点日还没到。后面跟【节点日】。
     *
     * 【⚠️ 为什么「已见证」可以用 outcome != none】
     *   后端的 outcome 是实时聚合的（有一票就非 none）。
     *   这跟「延迟公示」不冲突 ——
     *   延迟公示保护的是【谁投了什么票】，
     *   而「有没有人判过」这个事实本身不泄露任何人的选择。
     *   所以这里只说「判过了」，不说「判成什么」。
     */
    /* ⚠️ 2026-12-08：T0 独自打卡 —— 不挂「待见证 / 未开始 / 已见证」
     *   没有见证席，这些徽标会误导；区块副标题写一次「不需要见证」即可。 */
    const isSoloTier = f.tier === 'T0';
    f.nodes = (f.nodes || []).map(function (n) {
      return Object.assign({}, n, {
        witnessBadge: isSoloTier ? null : buildWitnessBadge(n),
      });
    });
    f.isSoloTier = isSoloTier;

    /* ⚠️ 2026-12-05：留言列表的展示层加工
     *   · atText   —— 时间格式化（今天/昨天/今年/往年）
     *   · initial  —— 没头像时的昵称首字占位
     *   · reply.atText / reply.initial —— 同上，回复那份
     *
     *   ⚠️【为什么要存快照之外还带 initial】
     *     后端返回的 nickname 是当时的快照，
     *     首字要从这个快照里取 —— 用户后来改了昵称，
     *     老留言里的名字还是老的（跟小红书一致）。
     */
    f.messages = (f.messages || []).map(function (m) {
      const nick = m.nickname || '';
      const out = Object.assign({}, m, {
        atText: fmtSmart(m.createdAt),
        initial: nick ? nick.slice(0, 1).toUpperCase() : '？',
      });
      if (m.reply) {
        const rNick = m.reply.nickname || '';
        out.reply = Object.assign({}, m.reply, {
          atText: fmtSmart(m.reply.at),
          initial: rNick ? rNick.slice(0, 1).toUpperCase() : '？',
          /* ⚠️ 迁移前的老回复，后端拿不到回复人是谁
           *   （message.reply_user_id 是 NULL）——
           *   这时显示「某人回复」+ 一个默认首字。 */
          nickname: rNick || '某人回复',
        });
      }
      return out;
    });

    return {
      flag: f,
      progress,
      todayPhotos,
      todayNote: (todayCk && todayCk.note) || '',
      todayMissText: todayMissLabel(),
      dayRows,
      breakText,
      breakDanger,
      breakDead,
      objectionText,
      objectionReason,
      canCancel,
      /* ⚠️ 2026-12-07：能不能提异议（今天没打卡就不能提）
       *   canObjection           —— 能不能进异议页 / 能不能提交
       *   objectionBlockedText   —— 不能提时给用户看的解释（跟后端文案一致） */
      canObjection,
      objectionBlockedText,
      /* ⚠️ 2026-12-04：已结束的局显示「这一局的结果」卡
       *   —— 时间 + 原因 + 打卡统计。
       *   ⚠️【必须放进 flag 对象里】
       *     WXML 里写的是 {{flag.settledAtText}}，
       *     如果只放在顶层，WXML 取不到 → 日期会空掉
       *     （页面显示成「这一局在  结束」）。
       *     —— 所以这里直接塞进 f（WXML 里的 flag 就是 f）。 */
      flag: Object.assign({}, f, { settledAtText: settledText(f.settledAt) }),
    };
  },

  /**
   * 生成日历格子
   * ---------------------------------------------------------------------------
   * 【口径】
   *   · 已打卡：素面（浅底 + 灰字）
   *   · 断卡当天：小圆点 + 红字（唯一的异常标记）
   *   · 未来：半透明
   *   · 已结算的局：没打卡的那天 = 真的没打卡（标红），不是「未来」
   * ⚠️ 2026-12-04 起【不再使用】
   *   原来的「7 列色块日历」被「按天分组的每日行」取代 ——
   *   色块格子只有 48px，放不下有意义的照片，
   *   而审阅者要的是「看得见图」+「看得出连续性」。
   *   —— 连续性改由每日行的「第 N 天」序号来表达。
   *   （函数先留着，改动面更小；确认没人引用后再删。）
   */
  buildCalendar(f, okDays, total) {
    const cells = [];
    if (!total) return cells;

    /* 起始日是星期几 —— 前面补空位 */
    const start = new Date(f.startDate + 'T00:00:00Z');
    const firstDow = start.getUTCDay();
    for (let i = 0; i < firstDow; i++) cells.push({ key: 'pad' + i, day: '', state: 'pad' });

    const settled = f.settled;
    const dayNow = f.dayNow || 0;

    for (let d = 1; d <= total; d++) {
      let state = 'future';
      if (d <= dayNow) state = 'done';

      /* 断卡：已过去的天里，没打卡的那天算断卡 */
      if (d < dayNow && !okDays[d]) state = 'brk';
      /* 已结算的局：没走到的天不再是「未来」 */
      if (settled && state === 'future') state = 'brk';

      cells.push({
        key: 'd' + d,
        day: d,
        state: state === 'brk' ? 'brk' : (state === 'done' ? 'done' : 'future'),
        today: !settled && d === dayNow,
      });
    }
    return cells;
  },

  /* =======================================================================
   * 二、交互
   * ==================================================================== */

  /**
   * 折叠区展开 / 收起
   * ---------------------------------------------------------------------------
   * ⚠️ 收起时要把 showDays 重置回 FIRST_SHOW_DAYS ——
   *   否则用户下次展开还是渲染几十天，首屏变慢。
   */
  toggleCal() {
    const open = !this.data.calOpen;
    this.setData({
      calOpen: open,
      showDays: open ? FIRST_SHOW_DAYS : this.data.showDays,
    }, this.syncVisibleRows.bind(this));
  },

  /**
   * 「加载更多」—— 每次 +PAGE_DAYS 天
   * ---------------------------------------------------------------------------
   * ⚠️ 为什么要分页（2026-12-04）
   *   90 天周期 × 每天 4 张 = 360 个 <image> 节点，
   *   加上空位节点会逼近小程序页面上限（约 1000 节点）。
   *
   * ⚠️ 但 COS 流量不用担心 —— 缩略图只有 8KB（见 thumb()），
   *   360 张也就 2.8MB。
   *   分页是为了【节点数】，不是为了省流量。
   */
  loadMoreDays() {
    this.setData({ showDays: this.data.showDays + PAGE_DAYS }, this.syncVisibleRows.bind(this));
  },

  /**
   * 按 showDays 截断 dayRows → visibleDayRows
   * ---------------------------------------------------------------------------
   * ⚠️ 为什么不在 WXML 里用 `wx:if="{{index < showDays}}"` 截断：
   *   同节点上 wx:for 和 wx:if 同时存在时，wx:if 的优先级更高，
   *   那时 index 还没定义 —— 条件恒为 false 或恒为 true（看运气），
   *   截断会静默失效。
   *   —— 所以在 JS 侧算好，WXML 只渲染 visibleDayRows。
   */
  syncVisibleRows() {
    this.setData({
      visibleDayRows: (this.data.dayRows || []).slice(0, this.data.showDays),
    });
  },

  /* ⚠️ 2026-12-07：点赞只增不减，点过不可取消、不能撤销
   *   已经点过赞 → 不再发请求，只给一句提示。
   *   （后端对重复点赞也是幂等的，这里是体验层的前置拦截。） */
  toggleLike(e) {
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      if (that.data.flag && that.data.flag.isLiked) {
        wx.showToast({ title: '已经点过赞了', icon: 'none', duration: 900 });
        return;
      }
      that.playLikeBurst(e);
      api.post('/api/social/flags/' + that.data.flagId + '/like', {}).then(function (res) {
        if (res && res.code === 0) {
          /* 本地立刻点亮；反馈靠烟花，不再弹 toast */
          const flag = Object.assign({}, that.data.flag, {
            isLiked: true,
            likeCount: (Number(that.data.flag.likeCount) || 0) + 1,
          });
          that.setData({ flag: flag });
        }
      });
    });
  },

  playLikeBurst(e) {
    const t = (e && e.changedTouches && e.changedTouches[0])
      || (e && e.touches && e.touches[0])
      || null;
    let x = t ? t.clientX : 0;
    let y = t ? t.clientY : 0;
    if (!x && !y && e && e.detail) {
      x = Number(e.detail.x) || 0;
      y = Number(e.detail.y) || 0;
    }
    const that = this;
    this.setData({ likeBurst: { show: false, x: x, y: y } });
    setTimeout(function () {
      that.setData({ likeBurst: { show: true, x: x, y: y } });
    }, 20);
  },

  onLikeBurstDone() {
    this.setData({ 'likeBurst.show': false });
  },

  toggleWatch() {
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      const f = that.data.flag || {};
      /* 首次点「监督」：先说明监督 ≠ 见证 */
      if (!f.isSupervising) {
        let seen = false;
        try { seen = !!wx.getStorageSync('superviseIntroSeen'); } catch (e) { seen = false; }
        if (!seen) {
          wx.showModal({
            title: '监督这一局',
            content: '监督席只能查看进展、接收提醒，没有判定权，也不参与押金分成。\n判定权只在见证席。',
            confirmText: '开始监督',
            success: function (r) {
              if (!r.confirm) return;
              try { wx.setStorageSync('superviseIntroSeen', 1); } catch (e) {}
              that._doWatch();
            },
          });
          return;
        }
      }
      that._doWatch();
    });
  },

  _doWatch() {
    const that = this;
    api.post('/api/social/flags/' + this.data.flagId + '/watch', {}).then(function (res) {
      if (res && res.code === 0) that.load();
    });
  },

  openWitnessList() {
    this.setData({ showWitnessList: true });
  },

  closeWitnessList() {
    this.setData({ showWitnessList: false });
  },

  openVerdictSummary(e) {
    /* T0 没有见证席，点开半屏没有可看的汇总 */
    if (this.data.flag && this.data.flag.isSoloTier) return;
    const idx = Number(e.currentTarget.dataset.index);
    const node = (this.data.flag.nodes || [])[idx];
    if (!node) return;
    /* ⚠️ 2026-12-02：判定时间要显示成「10 月 18 日」这种中文格式，
     *   后端给的是原始的 DATETIME 字符串（2026-10-18 14:23:05），
     *   直接显示会很长、也不好看。这里加工一下。 */
    const verdict = Object.assign({}, node.verdict || {}, {
      lastAtText: fmtVerdictTime(node.verdict && node.verdict.lastAt),
    });
    this.setData({
      showVerdict: true,
      /* ⚠️ 半屏标题 = 「见证席判定 · 节点名」（参考图的形态） */
      verdictSheetTitle: '见证席判定 · ' + (node.name || ''),
      verdictNode: Object.assign({}, node, { verdict: verdict }),
    });
  },

  closeVerdict() {
    this.setData({ showVerdict: false, verdictNode: null, verdictSheetTitle: '' });
  },

  openMsgSheet() {
    this.setData({ showMsg: true, showMsgEmoji: false });
  },

  closeMsg() {
    this.setData({ showMsg: false, showMsgEmoji: false });
  },

  /**
   * 点击图片 → 放大预览（同日多图可左右滑）
   * ---------------------------------------------------------------------------
   * ⚠️ 2026-12-04：用【原图 URL】放大，不用缩略图。
   * ⚠️ 2026-12-08：一天最多 4 张（生活照 + 打卡照）——
   *   点任意一张，urls 传入【当天全部原图】，微信预览里左右滑看下一张。
   *   空位虚线框不绑点击，不会进预览列表。
   */
  previewPhoto(e) {
    const raw = e.currentTarget.dataset.raw || e.currentTarget.dataset.src;
    if (!raw) return;

    const group = e.currentTarget.dataset.group;
    let urls = [];

    if (group === 'today') {
      urls = (this.data.todayPhotos || []).map(function (p) { return p.raw; }).filter(Boolean);
    } else if (group === 'day') {
      const day = e.currentTarget.dataset.day;
      const rows = this.data.dayRows || [];
      const row = rows.filter(function (r) { return String(r.day) === String(day); })[0];
      urls = ((row && row.photos) || []).map(function (p) { return p.raw; }).filter(Boolean);
    }

    if (!urls.length) urls = [raw];
    /* current 必须在 urls 里，否则部分机型左右滑异常 */
    if (urls.indexOf(raw) < 0) urls = [raw].concat(urls);

    wx.previewImage({ urls: urls, current: raw });
  },

  /* ---------------- 留言 ---------------- */

  onMessageInput(e) {
    this.setData({
      messageInput: e.detail.value,
      messageCursor: e.detail.cursor != null ? e.detail.cursor : (e.detail.value || '').length,
    });
  },

  onMessageFocus() {
    /* 切回键盘时收起表情面板（对齐微信） */
    if (this.data.showMsgEmoji) this.setData({ showMsgEmoji: false });
  },

  toggleMsgEmoji() {
    const open = !this.data.showMsgEmoji;
    this.setData({ showMsgEmoji: open });
    if (open) wx.hideKeyboard();
  },

  insertMsgEmoji(e) {
    const emoji = e.currentTarget.dataset.emoji;
    if (!emoji) return;
    const r = insertAtCursor(this.data.messageInput, this.data.messageCursor, emoji);
    if (!r) {
      wx.showToast({ title: '最多 300 字', icon: 'none' });
      return;
    }
    this.setData({ messageInput: r.text, messageCursor: r.cursor });
  },

  sendMessage() {
    const content = (this.data.messageInput || '').trim();
    if (!content) return;
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      that._doSendMessage(content);
    });
  },

  _doSendMessage(content) {
    const that = this;
    api.post('/api/social/flags/' + this.data.flagId + '/messages', {
      content: content,
      /* ⚠️ 2026-12-05：取消匿名 —— 留言一律公开昵称头像。
       *   原来写死 true（后端会把昵称换成「监督席」、头像清空），
       *   现在产品口径是「都公开」，所以传 false。 */
      anonymous: false,
    }).then(function (res) {
      if (res && res.code === 0) {
        that.setData({ messageInput: '', messageCursor: 0, showMsgEmoji: false });
        that.load().then(function () {
          /* ⚠️ 2026-12-05：滚到最上面（第一条）
           *   留言是倒序的 —— 最新的在列表【顶部】。
           *   用户发完留言，列表顶部多了一条新的，
           *   但他的视线一直在底部（刚在输入框打字）—— 看不到自己刚发的。
           *   所以发完之后滚到列表最上面。
           *
           *   ⚠️【为什么要用「先置空、再设值」两步】
           *     小程序的 scroll-into-view：值【不变】时不会重新滚动。
           *     只 setData 成新 id 不一定够 —— 万一之前已经在同一个 id，
           *     就不触发了。所以先置空，下一帧再设目标 id。
           *
           *   ⚠️【为什么同时设 scrollTop=0】
           *     scroll-into-view 滚到的是【某个元素】，
           *     如果那个元素上方还有别的内容（比如列表顶部的空隙），
           *     滚过去可能不是精确的 0。
           *     再配一个 scroll-top=0 双保险 —— 一定要滚到【第一行】。 */
          const list = (that.data.flag && that.data.flag.messages) || [];

          /* 第一步：置空 —— 触发「值变了」 */
          that.setData({ msgAnchor: '', msgScrollTop: 1 });

          /* 第二步：下一帧再设目标 —— 保证 scroll-into-view 真的会滚 */
          setTimeout(function () {
            that.setData({
              msgAnchor: list.length ? 'msg-' + list[0].id : '',
              msgScrollTop: 0,
            });
          }, 50);
        });
      }
    });
  },

  /* ---------------- 回复 ---------------- */

  openReply(e) {
    const that = this;
    const id = e.currentTarget.dataset.id;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      that.setData({
        replyTo: id,
        replyText: '',
        replyCursor: 0,
        showReplyEmoji: false,
        showReplyBox: true,
      });
    });
  },

  closeReply() {
    this.setData({
      showReplyBox: false,
      replyTo: null,
      replyText: '',
      replyCursor: 0,
      showReplyEmoji: false,
    });
  },

  onReplyInput(e) {
    this.setData({
      replyText: e.detail.value,
      replyCursor: e.detail.cursor != null ? e.detail.cursor : (e.detail.value || '').length,
    });
  },

  onReplyFocus() {
    if (this.data.showReplyEmoji) this.setData({ showReplyEmoji: false });
  },

  toggleReplyEmoji() {
    const open = !this.data.showReplyEmoji;
    this.setData({ showReplyEmoji: open });
    if (open) wx.hideKeyboard();
  },

  insertReplyEmoji(e) {
    const emoji = e.currentTarget.dataset.emoji;
    if (!emoji) return;
    const r = insertAtCursor(this.data.replyText, this.data.replyCursor, emoji);
    if (!r) {
      wx.showToast({ title: '最多 300 字', icon: 'none' });
      return;
    }
    this.setData({ replyText: r.text, replyCursor: r.cursor });
  },

  sendReply() {
    const content = (this.data.replyText || '').trim();
    if (!content || !this.data.replyTo) return;
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      that._doSendReply(content);
    });
  },

  _doSendReply(content) {
    const that = this;
    api.post('/api/social/messages/' + this.data.replyTo + '/reply', {
      content: content,
    }).then(function (res) {
      if (res && res.code === 0) {
        that.closeReply();
        that.load().then(function () {
          /* ⚠️ 2026-12-05：回复完也滚到最上面
           *   回复是挂在【某条留言】下面的，
           *   用户回复完通常还盯着那条留言 —— 滚回顶部会找不到位置。
           *   这里跟发留言一样：滚到列表顶部（最新内容都在上面），
           *   顺便让用户看到自己的回复生效了。 */
          const list = (that.data.flag && that.data.flag.messages) || [];
          that.setData({ msgAnchor: '', msgScrollTop: 1 });
          setTimeout(function () {
            that.setData({
              msgAnchor: list.length ? 'msg-' + list[0].id : '',
              msgScrollTop: 0,
            });
          }, 50);
        });
      }
    });
  },

  /* ---------------- 跳转 ---------------- */

  goCheckin() {
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      wx.navigateTo({ url: '/pages/checkin/index?flagId=' + that.data.flagId });
    });
  },

  goWitness() {
    const that = this;
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      wx.navigateTo({ url: '/pages/witness/index?flagId=' + that.data.flagId });
    });
  },

  goRecord() {
    wx.navigateTo({ url: '/pages/record/index?id=' + this.data.flagId });
  },

  goProfile(e) {
    const uid = e.currentTarget.dataset.uid;
    if (!uid) return;
    wx.navigateTo({ url: '/pages/profile/index?id=' + uid });
  },

  cancelFlag() {
    const that = this;
    const f = this.data.flag || {};
    const content = cancelLossText(f);
    wx.showModal({
      title: '取消这个 Flag',
      content: content,
      confirmText: '确定取消',
      confirmColor: '#C9302D',
      success: function (res) {
        if (!res.confirm) return;
        api.post('/api/flags/' + that.data.flagId + '/cancel', {}).then(function (r) {
          if (r && r.code === 0) {
            wx.showToast({ title: '已取消', icon: 'none' });
            that.load();
          }
        });
      },
    });
  },

  /** 断卡上限说明（日历折叠条右侧） */
  showBreakRule() {
    const f = this.data.flag || {};
    const limit = Number(f.breakLimit) || 0;
    const used = Number(f.breaks) || 0;
    const body = limit <= 0
      ? '这一局不能断卡：当天没打卡且 12 小时内没补卡，即判失败。'
      : ('这一局最多断卡 ' + limit + ' 次（已用 ' + used + ' 次）。\n断卡 = 当天没打卡，且 12 小时内没补卡。\n超过上限，Flag 提前结束。');
    wx.showModal({
      title: '断卡规则',
      content: body,
      showCancel: false,
      confirmText: '知道了',
    });
  },

  /**
   * 提出异议 → 跳到独立的异议页（demo: PAGES.objection）
   * ---------------------------------------------------------------------------
   *   【为什么改成跳页面】
   *     demo 的「提出异议」是一个【独立页面】，不是弹窗：
   *       · 今天的照片四格（先看物证，再怀疑）
   *       · 异议理由（多选，至少一条）
   *       · 补充说明（选填）
   *       · 上传物证（选填）
   *       · 提交异议
   *     原来这里用 wx.showActionSheet 弹一个菜单 ——
   *     只能选一个理由、不能写说明、不能传物证，
   *     跟 demo 的形态对不上。
   *
   *   【⚠️ 后端 / 接口 / 数据库一律不动】
   *     pages/objection/index.js 已经真的调 POST /api/social/objections，
   *     页面也已经写好、app.json 里也已注册 ——
   *     这次只是把入口接上。
   */
  reportFlag() {
    /* ⚠️ 2026-12-07：今天没打卡 → 不让进异议页
     *   异议是针对【今天的打卡物证】的怀疑 ——
     *   Ta 今天还没打卡就没有物证，无凭可疑。
     *
     *   （后端 POST /api/social/objections 也有一道同样的闸，
     *     这里是体验层的前置拦截 —— 省得用户白填一遍表单。）
     *
     *   ⚠️ 已结束的局，入口本身就不显示（见 index.wxml 的 wx:if），
     *      这里只是双保险。 */
    const that = this;
    if (!this.data.canObjection) {
      wx.showToast({
        title: this.data.objectionBlockedText || 'Ta 今天还没打卡，暂时不能提出异议',
        icon: 'none',
        duration: 2200,
      });
      return;
    }
    const authGate = require('../../utils/authGate');
    authGate.requireLogin(function () {
      wx.navigateTo({ url: '/pages/objection/index?id=' + that.data.flagId });
    });
  },

  /** 本人右上角 ••• → 立据凭证（卡 + 码 + 分享/存图） */
  goFlagMenu() {
    const id = this.data.flagId;
    if (!id) return;
    wx.navigateTo({ url: '/pages/credDetail/index?id=' + id });
  },

  onShareAppMessage() {
    return {
      title: '请你当见证：帮我看秤是否属实，认真判加你的信用',
      path: '/pages/flag/index?id=' + this.data.flagId,
    };
  },

  /** 返回：邀请落地走首页；其它退上一页（失败则回首页） */
  onBack() {
    if (this.data.inviteLanding) {
      this.goHomeFromInvite();
      return;
    }
    nav.safeBack();
  },

  /** 空函数 —— 用于阻止弹层内点击冒泡 */
  noop() {},
});

/* ---------------------------------------------------------------------------
 * 判定时间格式化
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   后端给的是数据库里的原始值（形如 "2026-10-18 14:23:05"），
 *   直接显示又长又丑。参考图的写法是「10 月 18 日」。
 *
 * 【⚠️ 2026-12-02：月、日都补零】
 *   原来写的是「12 月 6 日」—— 个位数不补零的话，
 *   并排显示时字对不齐（尤其见证席节点条那种一行几个数字的地方）。
 *   现在统一走 utils/date.js：月、日都补零 →「12 月 06 日」。
 */
const dateUtil = require('../../utils/date');

function fmtVerdictTime(raw) {
  return dateUtil.fmtDate(raw, '');
}

/**
 * 日历里的日期 —— 「12-03」（只月日，不写年）
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-06 用户口径】
 *   「点击『日历』现在是按第 1 天、第 2 天这样的，改成日期的，12-03，不用写年。」
 *   —— 日历是【按天滚动】看的，用户想知道的是「哪天」，
 *      「第 N 天」还得自己换算成日期，看的人更费劲。
 *
 * 【为什么月、日都补零】
 *   「12-03」而不是「12-3」——
 *   一列日期并排看的时候，位数不统一会歪。
 *
 * 【为什么不写年】
 *   一个周期最长 90 天，跨年概率很低，
 *   写上年份只会把每行撑长、挤掉旁边的体重数字。
 */
function fmtMdShort(raw) {
  return dateUtil.fmtMdShort(raw);
}

/**
 * 留言时间格式化（2026-12-05）
 * ---------------------------------------------------------------------------
 *   留言区要的是「离现在多久」而不是完整年月日时分秒：
 *     今天 → "09:30"
 *     昨天 → "昨天 09:30"
 *     今年 → "12-05 09:30"
 *     往年 → "2025-12-05 09:30"
 *   —— 口径统一放在 utils/date.js 的 fmtSmart 里。
 */
function fmtSmart(raw) {
  return dateUtil.fmtSmart(raw);
}

/* ---------------------------------------------------------------------------
 * 见证状态徽标
 * ---------------------------------------------------------------------------
 * 【三档】
 *   done  已见证（绿）—— 已经有见证席投过票了。
 *                 后面跟【实际投票时间】。
 *   wait  待见证（橙）—— 打卡了，但判定窗口里还没人表态。
 *                 后面跟【节点日】（用户能知道从哪天开始）。
 *   todo  未开始（灰）—— 节点日还没到。后面跟【节点日】。
 *
 * 【⚠️ 为什么不显示「判成什么」】
 *   「延迟公示」保护的是【谁投了什么票】。
 *   「有没有人判过」这个事实本身不泄露任何人的选择 ——
 *   所以徽标只说「判过了」，不说「判成什么」。
 *   想看结论得点开那个半屏（那里也有同样的口径）。
 *
 * 【state 的含义（后端给的）】
 *   future   节点日还没到
 *   now      打卡了，判定还没结论
 *   done     打卡通过了
 *   rejected 打卡被判不合格
 *   skip     这一局没走到这里（已结算的局）
 */
/**
 * 取消弹窗：写出大约会扣多少押金 + 信用
 * ---------------------------------------------------------------------------
 * 押金比例优先用局上锁定的 failRate / deposit_rate；
 * 信用按失败结算（flag_fail_N × 档位系数），与后端 cancelFlag 一致。
 */
const FAIL_CREDIT_RAW = { 7: -5, 14: -5, 30: -10, 90: -20 };
const TIER_FACTOR_UI = { T0: 0.6, T1: 0.8, T2: 1, T3: 1 };

function resolveFailRate(f) {
  let rate = Number(f && (f.failRate != null ? f.failRate : f.deposit_rate));
  if (!rate || rate <= 0) {
    const u = store.get('user') || {};
    rate = Number(u.failRate);
    if ((!rate || rate <= 0) && u.creditPanel) {
      rate = Number(u.creditPanel.failRate);
    }
  }
  if (!rate || rate <= 0) rate = 0.35;
  /* 有的接口给 35，有的给 0.35 */
  if (rate > 1) rate = rate / 100;
  return rate;
}

function resolveFailCreditDelta(f) {
  const days = Number(f.days != null ? f.days : f.periodDays) || 0;
  const raw = FAIL_CREDIT_RAW[days];
  if (!raw) return 0;
  const tier = f.tier || f.tierName || 'T0';
  const factor = TIER_FACTOR_UI[tier] != null ? TIER_FACTOR_UI[tier] : 1;
  return Math.round(raw * factor);
}

function resolveCreditScore() {
  const u = store.get('user') || {};
  let score = Number(u.creditScore != null ? u.creditScore : u.credit);
  if ((!score && score !== 0) && u.creditPanel) {
    score = Number(u.creditPanel.score);
  }
  if (!score && score !== 0) score = 60;
  return score;
}

function cancelLossText(f) {
  /* 实收优先；没有 depositPaid 字段时退回名义押金 */
  const dep = (f.depositPaid != null && f.depositPaid !== '')
    ? (Number(f.depositPaid) || 0)
    : (Number(f.deposit) || 0);

  const creditDelta = resolveFailCreditDelta(f);
  const cur = resolveCreditScore();
  const next = Math.max(45, Math.min(100, cur + creditDelta));
  const creditLine = creditDelta
    ? ('信用：约 ' + creditDelta + ' 分（' + cur + ' → ' + next + '）。')
    : '';

  if (dep <= 0) {
    return '取消即按失败结算。这一局无实收押金。' +
      (creditLine ? ('\n' + creditLine) : '') +
      '\n此操作不可撤销。';
  }
  const rate = resolveFailRate(f);
  const loss = Math.round(dep * rate);
  const pct = Math.round(rate * 100);
  return '取消即按失败结算。\n' +
    '押金：将扣约 ¥' + loss + '（¥' + dep + ' × ' + pct + '%），余额原路退回。\n' +
    (creditLine ? (creditLine + '\n') : '') +
    '此操作不可撤销。';
}

function buildWitnessBadge(node) {
  if (!node) return null;

  const v = node.verdict || {};
  const nodeDay = fmtVerdictTime(node.date);   /* 节点日：2026-10-30 → 10 月 30 日 */
  const votedAt = fmtVerdictTime(v.lastAt);     /* 实际投票时间 */

  /* ---- 已见证：有人投过票了 ---- */
  if (v.outcome && v.outcome !== 'none') {
    return {
      cls: 'tl-badge-done',
      text: '已见证',
      time: votedAt || nodeDay,
      hasTime: !!votedAt,
    };
  }

  /* ---- 这一局没走到这里 ---- */
  if (node.state === 'skip') {
    return { cls: 'tl-badge-todo', text: '未开始', time: nodeDay, hasTime: !!nodeDay };
  }

  /* ---- 打卡了但还没人判 → 待见证 ---- */
  if (node.state === 'now' || node.state === 'done') {
    return { cls: 'tl-badge-wait', text: '待见证', time: nodeDay, hasTime: !!nodeDay };
  }

  /* ---- 还没到节点日 → 未开始 ---- */
  return { cls: 'tl-badge-todo', text: '未开始', time: nodeDay, hasTime: !!nodeDay };
}
