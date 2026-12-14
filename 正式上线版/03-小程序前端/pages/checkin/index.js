/**
 * 亏了 · 正式上线版 · 打卡页
 * ===========================================================================
 * 【这个页面回答什么】
 *   「今天怎么打卡」——
 *     ① 拍一张【物证】照片（体重秤读数 + 手写今天的打卡词）
 *     ② 写一句心情 / 体悟（可选，最多 15 字）
 *     ③ 传几张生活照（可选，最多 3 张，第 1 张即封面）
 *     ④ 提交 → 服务器交给豆包 AI 判定 → 告诉你通过还是需要重拍
 *
 * 【⚠️ 2026-12-02：删掉了「体重秤读数」输入框】
 *   体重不再由用户手填 —— 改由 AI 直接从打卡照片里的秤面读数识别，
 *   后端判定时读出来并回写进打卡记录（打卡历史、首页「当前 kg」都显示它）。
 *   —— demo 的打卡页本来就没有这个输入框：
 *      体重是【照片的一部分】（打卡照必须拍到秤），用户不该手填两遍。
 *   ⚠️ 「打卡说明」里仍然写着「体重秤 · 拍到秤上的读数」——
 *      那是在说【照片里要拍到什么】，不是让用户填数字。
 *
 * 【跟 demo 对齐的三处】
 *   ① 打卡词由【服务端下发】（demo 的「今日随机词 / 补卡随机词」）
 *      —— 词写进 checkin.random_word，同一天稳定、不同天不同，
 *         旧照片没法复用。
 *      ⚠️ 2026-12-02：服务端已改成【366 个词按顺序循环】——
 *         所有人当天拿到的是同一个词（不再是随机抽），
 *         所以页面上的文案也从「随机词」改成了「打卡词」。
 *   ② 打卡照是【必填】：没拍就不能提交（补充照不能替代它）。
 *   ③ 补卡复用本页：只是顶部多一行提示 + 标题/按钮文案不同，
 *      内容跟今日打卡【完全一致】。
 * ===========================================================================
 */
const api = require('../../utils/api');

/* 心情 / 体悟字数上限
 * ⚠️ 2026-12-02：从 15 字改成 100 字（产品要求）。
 *   后端 R.CHECKIN_NOTE_MAX 也是 100，两边必须一致。 */
const NOTE_MAX = 100;
/* 补充照片上限（需求规格 R2.6） */
const MAX_EXTRA = 3;

Page({
  data: {
    flagId: '',
    flag: null,

    /* 打卡对象 */
    dayIndex: 0,
    isMakeup: false,
    targetDateText: '',
    pageTitle: '今日打卡',

    /* 物证 */
    randomWord: '',
    photoPath: '',

    /* 内容 */
    note: '',
    noteLength: 0,
    noteMax: NOTE_MAX,
    extraPhotos: [],
    maxExtraPhotos: MAX_EXTRA,

    /* UI */
    guideOpen: false,
    shotReady: false,
    submitting: false,
    result: null,      // 判定结果
  },

  onLoad(options) {
    const flagId = options.flagId || options.id;
    if (!flagId) {
      wx.showToast({ title: '缺少 Flag 参数', icon: 'none' });
      return;
    }
    this.setData({ flagId: flagId });
    this.loadFlag();
  },

  loadFlag() {
    const that = this;
    api.get('/api/flags/' + this.data.flagId).then(function (res) {
      if (!res || res.code !== 0) return;
      const f = res.data;

      /* 找到今天该打的那一天：
         · 有 pending 的记录 → 打那一��（可能是补卡）
         · 没有 → 打今天 */
      const today = f.dayNow || 1;
      const pending = (f.checkins || []).filter(function (c) {
        return c.status === 'pending';
      })[0];
      const target = pending ? pending.day : today;
      const isMakeup = pending ? !!pending.isMakeup : false;

      /* ⚠️ 2026-12-02：打卡词的取值顺序（逐级兜底）
       *   ① 有 pending 记录 → 用记录里的词
       *      （补卡时，那才是「那一天该写的词」——最权威）
       *   ② GET /api/flags/:id 自带的 todayWord
       *   ③ 全局 config 的 todayWord
       *      （App 启动 / 每次 onShow 都会拉一次 /api/flags/config 并缓存到本地，
       *        所以「每天只拿一次」这个需求天然满足，不用额外发请求）
       *   ④ 都没有 → 空（页面上会显示空白）
       *
       *   ⚠️ 这个词只是【显示用】——
       *      真正用于 AI 比对的词由服务端自己算（落库在 checkin.random_word），
       *      前端传什么都不影响判定。 */
      const app = getApp();
      const globalWord = app && app.globalData && app.globalData.config
        ? (app.globalData.config.todayWord || '') : '';
      const word = (pending && pending.randomWord) || f.todayWord || globalWord || '';

      that.setData({
        flag: f,
        dayIndex: target,
        isMakeup: isMakeup,
        pageTitle: isMakeup ? '补昨天的卡' : '今日打卡',
        targetDateText: pending && pending.date ? pending.date : '',
        randomWord: word,
        note: pending ? (pending.note || '') : '',
        noteLength: pending && pending.note ? pending.note.length : 0,
        extraPhotos: pending ? (pending.photos || []) : [],
      });
    }).catch(function () { /* 错误提示由 api 层统一处理 */ });
  },

  /* ---------------- 拍照（物证）---------------- */

  takePhoto() {
    const that = this;
    /* 物证只允许现场拍照，禁止从相册选（防翻旧图） */
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera'],
      sizeType: ['compressed'],
      success: function (res) {
        const p = res.tempFiles[0].tempFilePath;
        that.setData({ photoPath: p, result: null, shotReady: true });
      },
      fail: function () { /* 用户取消 */ },
    });
  },

  /* ---------------- 表单 ---------------- */

  onNoteInput(e) {
    const v = e.detail.value;
    /* ⚠️ 硬上限 100 字 —— 超了直接截断，不让用户提交超限内容 */
    const clipped = v.length > NOTE_MAX ? v.slice(0, NOTE_MAX) : v;
    this.setData({ note: clipped, noteLength: clipped.length });
  },

  /* ---------------- 打卡说明折叠 ---------------- */

  toggleGuide() {
    this.setData({ guideOpen: !this.data.guideOpen });
  },

  /* ---------------- 生活照 ---------------- */

  addExtra() {
    const that = this;
    if (this.data.extraPhotos.length >= MAX_EXTRA) {
      wx.showToast({ title: '最多 ' + MAX_EXTRA + ' 张', icon: 'none' });
      return;
    }
    /* 生活照同样只允许拍照，禁止相册 */
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera'],
      sizeType: ['compressed'],
      success: function (res) {
        const p = res.tempFiles[0].tempFilePath;
        that.setData({ extraPhotos: that.data.extraPhotos.concat([{ url: p }]) });
      },
      fail: function () { /* 用户取消 */ },
    });
  },

  removeExtra(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const list = this.data.extraPhotos.slice();
    list.splice(idx, 1);
    this.setData({ extraPhotos: list });
  },

  setCover(e) {
    const idx = Number(e.currentTarget.dataset.index);
    if (idx <= 0) return;
    const list = this.data.extraPhotos.slice();
    const it = list.splice(idx, 1)[0];
    list.unshift(it);
    this.setData({ extraPhotos: list });
  },

  /* ---------------- 提交 ---------------- */

  submit() {
    const { flagId, dayIndex, note, photoPath, extraPhotos } = this.data;

    /* ⚠️ 打卡照是必填 —— 补充照再多也不能替代它 */
    if (!photoPath) {
      wx.showToast({ title: '先拍一张打卡照', icon: 'none' });
      return;
    }

    const that = this;
    this.setData({ submitting: true, result: null });

    /* 第 1 步：生活照先传（可失败 —— 失败不影响打卡）
     * ⚠️ 打卡照【不走这一步】——
     *   它要连同表单字段一次性传给 /checkin，
     *   让服务器【先判 AI、通过了才上传 COS】。 */
    const local = extraPhotos.map(function (p) { return p.url; });
    const uploadExtra = local.length
      ? Promise.all(local.map(function (p) {
          return api.uploadPhoto(p).then(function (r) { return r.url; })
            .catch(function () { return ''; });
        })).then(function (list) { return list.filter(Boolean); })
      : Promise.resolve([]);

    uploadExtra
      .then(function (extraUrls) {
        /* 第 2 步：打卡照 + 表单字段一次性直传
         * ⚠️ 2026-12-02：不再提交 weight ——
         *   体重改由 AI 从打卡照片里的秤面读数识别（后端回写）。
         *   用户不用再手填一遍体重。
         * ⚠️ 这个请求【包含一次 AI 判定】，可能要走 20 秒，
         *   所以按钮文案是「正在识别照片…」。 */
        return api.uploadCheckin(flagId, photoPath, {
          dayIndex: String(dayIndex),
          note: note,
          photos: JSON.stringify(extraUrls),
        });
      })
      .then(function (res) {
        const d = (res && res.data) || {};

        /* ---- 打卡成功 ---- */
        if (d.ok) {
          that.setData({
            submitting: false,
            shotReady: false,
            result: {
              ok: true,
              issues: [],
              weightText: d.weight ? Number(d.weight).toFixed(1) + ' kg' : '',
            },
          });
          wx.showToast({ title: '打卡成功', icon: 'success', duration: 1800 });
          /* ⚠️ 打卡成功 → 跳到「打卡成功」页（那页有完整的庆祝和数据）
           *   延迟一点，让 toast 先出来。 */
          setTimeout(function () {
            wx.redirectTo({
              url: '/pages/checkinDone/index?id=' + flagId,
            });
          }, 1200);
          return;
        }

        /* ---- AI 超时：提示重试，【照片保留】 ----
         * ⚠️ 口径（2026-12-02）：超时第 1 次让用户再点一次提交，
         *   第 2 次后端会放行。照片不用重拍。 */
        if (d.code === 'AI_TIMEOUT') {
          that.setData({
            submitting: false,
            result: {
              ok: false,
              issues: [],
              timeout: true,
            },
          });
          wx.showModal({
            title: '识别有点慢',
            content: '照片识别服务暂时没响应，直接再点一次「提交打卡」就行。',
            showCancel: false,
            confirmText: '知道了',
          });
          return;
        }

        /* ---- AI 服务不可用（401 / 5xx / 网络不通）：【永远不通过】 ----
         * ⚠️ 口径（2026-12-02）：这类失败【无论重试多少次都不会放行】——
         *   相当于「服务没接通」，用户要晚点再试或者联系客服。
         *   ⚠️ 这里【绝对不能清 photoPath】——
         *   照片是好的，只是服务连不上，清了等于逼用户白重拍一次。 */
        if (d.code === 'AI_UNAVAILABLE') {
          that.setData({
            submitting: false,
            result: {
              ok: false,
              issues: [],
              unavailable: true,
            },
          });
          wx.showModal({
            title: '网络异常',
            content: '识别服务暂时不可用，晚点再试。',
            showCancel: false,
            confirmText: '知道了',
          });
          return;
        }

        /* ---- 照片不合格：清空照片，强制重拍 ----
         * ⚠️ 这里【必须清掉 photoPath】——
         *   用户要重拍一张新的，不能拿同一张再提交。
         *   后端失败时【什么都没写进数据库】，
         *   所以重拍多少次都不会多扣一次断卡。
         * ⚠️ 只有这一种失败才清照片 ——
         *   超时和服务不可用都要保留照片。 */
        const issues = d.issues || [];
        that.setData({
          submitting: false,
          photoPath: '',
          shotReady: false,
          result: {
            ok: false,
            issues: issues,
          },
        });

        /* ⚠️ 后端【只给一条】问题（挑了最该先说的那条）——
         *   一次只让用户改一件事，改好就能过。
         *   弹窗标题直接用问题的标题，不用再套一层「这张照片还差一点」。 */
        const first = issues[0];
        wx.showModal({
          title: first ? first.title : '这张照片还差一点',
          content: first
            ? first.text
            : '照片里看不清体重秤读数，也没有看到手写打卡词。请重拍一张。',
          showCancel: false,
          confirmText: '重拍一张',
        });
      })
      .catch(function (err) {
        /* ⚠️⚠️ 网络层面的失败（请求超时 / 断网 / 5xx）——
         *   【绝对不能清照片】！
         *   照片是好的，只是这次没送到或没收到回应。
         *   清了等于逼用户白重拍一次。
         *
         *   ⚠️ 只有「后端明确说照片不合格」（PHOTO_REJECTED）才清照片。
         *   其它一切失败都保留照片、保留重试机会。
         *
         *   提示口径跟「服务不可用」一致 —— 都是「晚点再试」。 */
        that.setData({
          submitting: false,
          result: {
            ok: false,
            issues: [],
            unavailable: true,
          },
        });
        wx.showToast({
          title: '网络异常，晚点再试',
          icon: 'none',
          duration: 2500,
        });
      });
  },

  /** 重拍 */
  retake() {
    this.setData({ result: null, photoPath: '', shotReady: false });
  },

  goFlag() {
    wx.redirectTo({ url: '/pages/flag/index?id=' + this.data.flagId });
  },
});
