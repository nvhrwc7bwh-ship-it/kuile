/**
 * 亏了 · 正式上线版 · 打卡详情（物证）
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这一天到底打卡了没有？物证长什么样？见证席怎么判的？」
 *
 * 【结构对齐 demo: PAGES.checkinLogItem】
 *   ① 打卡照片（物证）
 *   ② 两格数据（当日体重 / 较昨日）
 *   ③ 当天的心情 / 体悟
 *   ④ 见证席最终结果（只给结论，不给人数）
 *   ⑤ AI 轻量校验
 *   ⑥ 同一局的其它打卡照片
 *   ⑦ Ta 的生活照
 *
 * 【⚠️ 「较昨日」的口径】
 *   demo 里是拿【上一张有体重的照片】做对比，不是「昨天」。
 *   —— 正式版同理：往前找最近一次【有体重】的打卡记录做基准。
 *      如果前一天断卡了，对比基准就是上一次打卡那天。
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

Page({
  data: {
    loading: true,
    flagId: '',
    day: 0,
    flag: null,
    isMiss: true,
    isMakeup: false,
    photoUrl: '',
    ownerName: '',
    dateShort: '',
    weightText: '—',
    deltaText: '—',
    deltaClass: '',
    note: '',
    randomWord: '',
    wordMatched: false,
    verdict: null,
    strip: [],
    lifePhotos: [],
  },

  onLoad(options) {
    const opts = options || {};
    this.setData({
      flagId: opts.id || '',
      day: Number(opts.day) || 0,
    });
    this.load();
  },

  load() {
    const that = this;
    const id = this.data.flagId;
    if (!id) {
      this.setData({ loading: false });
      return Promise.resolve();
    }

    /* 先拉整个 flag（要用户昵称、节点信息） */
    return api.get('/api/flags/' + id).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return null;
      }
      const flag = res.data;
      that.setData({
        flag: flag,
        ownerName: (flag.user && flag.user.name) || '',
      });

      /* 再拉打卡记录 */
      return api.get('/api/flags/' + id + '/checkins').then(function (res2) {
        if (!res2 || res2.code !== 0) {
          that.setData({ loading: false });
          return;
        }
        const list = res2.data.list || [];
        that.setData({ loading: false });
        that.apply(list, flag);
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 把打卡记录拼成这一页要展示的东西
   * ---------------------------------------------------------------------------
   *   ① 这一天打卡了没有（miss = 没打）
   *   ② 当日体重 + 较上一次有体重的打卡
   *   ③ 心情 / 体悟
   *   ④ 见证席判定（只在【节点日】有，普通打卡日没有见证审核）
   *   ⑤ 缩略图条
   *   ⑥ 生活照
   */
  apply(list, flag) {
    const day = this.data.day;
    const mine = list.find(function (c) { return c.day === day; }) || null;

    /* ---- ① 这一天的状态 ---- */
    const done = !!mine && (mine.status === 'ok' || mine.status === 'done');
    const isMiss = !done;
    const isMakeup = !!(mine && mine.isMakeup);

    /* ---- ② 当日体重 + 较上一次 ---- */
    let weightText = '—';
    let deltaText = '—';
    let deltaClass = '';
    if (mine && mine.weight !== null && mine.weight !== undefined) {
      weightText = Number(mine.weight).toFixed(1);

      /* 往前找最近一次有体重的打卡做基准 */
      const prev = list.filter(function (c) {
        return c.day < day && c.weight !== null && c.weight !== undefined;
      }).slice(-1)[0];
      if (prev) {
        const delta = Number(mine.weight) - Number(prev.weight);
        const fixed = delta.toFixed(1);
        deltaText = delta > 0 ? ('+' + fixed) : fixed;
        /* 降了体重 = 品牌橙（跟 demo 一致：delta <= 0 才标 brand） */
        deltaClass = delta <= 0 ? 'brand' : '';
      }
    }

    /* ---- ④ 见证席判定（只在节点日有） ---- */
    const verdict = this.buildVerdict(flag, day);

    /* ---- ⑤ 缩略图条 ---- */
    const strip = list.slice().reverse().map(function (c) {
      const ok = c.status === 'ok' || c.status === 'done';
      return {
        day: c.day,
        src: c.photoUrl || '',
        state: ok ? (c.isMakeup ? 'makeup' : 'done') : 'miss',
      };
    });

    /* ---- ⑥ 生活照（物证之外的另一套） ---- */
    const lifePhotos = [];
    list.forEach(function (c) {
      (c.photos || []).forEach(function (p) {
        if (p && p.url && lifePhotos.indexOf(p.url) < 0) lifePhotos.push(p.url);
      });
    });

    this.setData({
      isMiss: isMiss,
      isMakeup: isMakeup,
      photoUrl: mine ? (mine.photoUrl || '') : '',
      dateShort: mine ? shortDate(mine.date) : shortDate(addDaysTo(flag.startDate, day - 1)),
      weightText: weightText,
      deltaText: deltaText,
      deltaClass: deltaClass,
      note: mine ? (mine.note || '') : '',
      randomWord: mine ? (mine.randomWord || '') : '',
      wordMatched: !!(mine && mine.randomWord && mine.handwrite
        && String(mine.handwrite).indexOf(String(mine.randomWord)) >= 0),
      verdict: verdict,
      strip: strip,
      lifePhotos: lifePhotos,
    });
  },

  /**
   * 见证席判定（只给最终结果）
   * ---------------------------------------------------------------------------
   *   ⚠️ 用户口径（demo R2.23）：「能看到见证席的审核情况，
   *      只需要最终结果就行，不用展开审核人数、多少人通过、多少人判定。」
   *   —— 所以这里只输出一个结论：pass / fail / pending。
   *   —— 普通打卡日没有见证审核（见证只在称重节点日）→ 返回 null。
   */
  buildVerdict(flag, day) {
    const nodes = flag.nodes || [];
    const node = nodes.find(function (n) {
      return n.day === day;
    });
    if (!node) return null;

    if (node.state === 'done') {
      const note = node.note || '';
      if (note.indexOf('未达标') >= 0) {
        return {
          state: 'fail',
          cls: 'rose',
          icon: 'close',
          text: '见证席判定：未达标',
          detail: '该节点的物证经见证席审核，未通过。',
        };
      }
      return {
        state: 'pass',
        cls: 'mint',
        icon: 'checkCircle',
        text: '见证席判定：通过',
        detail: '该节点的物证经见证席审核，通过。',
      };
    }
    if (node.state === 'fail' || node.state === 'rejected') {
      return {
        state: 'fail',
        cls: 'rose',
        icon: 'close',
        text: '见证席判定：未达标',
        detail: '该节点的物证经见证席审核，未通过。',
      };
    }
    if (node.state === 'now') {
      return {
        state: 'pending',
        cls: 'amber',
        icon: 'clock',
        text: '见证席审核中',
        detail: '该节点正在等待见证席提交判定。',
      };
    }
    return null;
  },

  /* ---------------- 跳转 ---------------- */

  goItem(e) {
    const day = e.currentTarget.dataset.day;
    if (!day || day === this.data.day) return;
    wx.redirectTo({
      url: '/pages/checkinLogItem/index?id=' + this.data.flagId + '&day=' + day,
    });
  },

  onBack() {
    nav.safeBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 日期只留到月日（demo: isoAddDays(f.start, d - 1).slice(5) → 「11-14」） */
function shortDate(d) {
  if (!d) return '';
  const s = String(d);
  return s.length >= 10 ? s.slice(5, 10) : s;
}

/** 在起始日期上加 n 天 */
function addDaysTo(startDate, n) {
  if (!startDate) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(startDate).slice(0, 10));
  if (!m) return '';
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n);
  const mm = String(dt.getMonth() + 1);
  const dd = String(dt.getDate());
  return dt.getFullYear() + '-' + (mm.length < 2 ? '0' + mm : mm) + '-' + (dd.length < 2 ? '0' + dd : dd);
}
