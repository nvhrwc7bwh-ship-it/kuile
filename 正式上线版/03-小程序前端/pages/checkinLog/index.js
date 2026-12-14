/**
 * 亏了 · 正式上线版 · 打卡历史
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「这一局我到底打了哪天、哪几天断了」
 *
 * 【结构对齐 demo: PAGES.checkinLog】
 *   ① 一张卡：周期区间 + 打卡日历 + 图例
 *   ② 「最近记录」列表（点某一条 → 打卡详情）
 *   ③ 一行反作弊说明
 *
 * 【⚠️ 日历是前端算的，不是后端给的】
 *   后端给的是「哪些天打了卡」（checkin 列表），
 *   但日历要显示的是整个周期里的每一天 —— 没打的那天要占一个格子，
 *   未来的天要占一个格子。
 *   —— 所以这里是「拿后端的打卡记录 + flag 的起止日期」在 JS 里推格子，
 *      推的规则跟 demo 的 calCalendar() 完全一致（见下面 buildCalendar）。
 */
const api = require('../../utils/api');
const nav = require('../../utils/nav');

/* 星期表头（demo: ['日','一','二','三','四','五','六']） */
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/* 一周的第一天是周日 —— demo 的 getDay() 也是这个口径 */
const FIRST_DOW = 0;

Page({
  data: {
    loading: true,
    flagId: '',
    flag: null,
    weekdays: WEEKDAYS,
    calendar: [],
    logs: [],
    periodText: '',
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

    return api.get('/api/flags/' + id).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return null;
      }
      const flag = res.data;

      return api.get('/api/flags/' + id + '/checkins').then(function (res2) {
        if (!res2 || res2.code !== 0) {
          that.setData({ loading: false, flag: flag });
          return;
        }
        const list = res2.data.list || [];
        that.setData({
          loading: false,
          flag: flag,
          periodText: periodText(flag),
          calendar: that.buildCalendar(flag, list),
          logs: that.buildLogs(list),
        });
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /**
   * 造日历格子
   * ---------------------------------------------------------------------------
   * 规则跟 demo 的 calCalendar() 一模一样：
   *   ① 开头补空格，把第 1 天对齐到它所在的星期几
   *   ② 每天一个状态：
   *        done   = 打了卡
   *        miss   = 断了（打卡记录里 status 不是 ok）
   *        makeup = 补卡
   *        future = 还没到
   *   ③ 已结算的局：没打卡的那天 = **真的没打卡**（miss），
   *      不是「还没到」——
   *      留着半透明的未来格是在说假话（这一局早就结束了）
   *
   * @returns {Array<{key:string, pad:boolean, day:number, state:string, today:boolean}>}
   */
  buildCalendar(flag, checkins) {
    const total = flag.totalDays || flag.days || 0;
    const checked = flag.checkedDays || 0;
    const start = parseDate(flag.startDate);
    if (!start || !total) return [];

    /* 打卡记录按天索引一份 */
    const hist = {};
    checkins.forEach(function (c) {
      if (!c || !c.day) return;
      if (c.status === 'miss' || c.status === 'rejected') hist[c.day] = 'miss';
      else if (c.isMakeup) hist[c.day] = 'makeup';
      else hist[c.day] = 'done';
    });

    const settled = flag.status === 'success' || flag.status === 'failed'
      || flag.status === 'broken' || flag.status === 'cancelled';
    const today = todayDate();

    const cells = [];
    for (let i = 0; i < firstDowOf(start); i++) {
      cells.push({ key: 'pad' + i, pad: true, day: 0, state: '', today: false });
    }

    for (let d = 1; d <= total; d++) {
      const dt = addDays(start, d - 1);
      let st = 'future';
      if (d <= checked) st = 'done';
      if (hist[d]) st = hist[d];
      if (settled) {
        if (st === 'future') st = 'miss';
      } else if (isAfter(dt, today) && st !== 'miss' && st !== 'makeup') {
        st = 'future';
      }
      cells.push({
        key: 'd' + d,
        pad: false,
        day: d,
        state: st,
        today: !settled && isSameDay(dt, today),
      });
    }
    return cells;
  },

  /**
   * 造「最近记录」列表
   * ---------------------------------------------------------------------------
   * demo 里是 logsOf(f.id) 倒序取前 10 条。
   * —— 正式版从后端的打卡记录来，倒序（最近的在最上面），最多 10 条。
   */
  buildLogs(checkins) {
    const that = this;
    return checkins.slice().reverse().slice(0, 10).map(function (c) {
      const done = c.status === 'ok' || c.status === 'done';
      const makeup = !!c.isMakeup;
      const state = done ? 'done' : 'miss';
      return {
        day: c.day,
        date: c.date || '',
        weight: c.weight === null || c.weight === undefined ? null : Number(c.weight),
        weightText: (c.weight === null || c.weight === undefined) ? '未打卡' : (Number(c.weight) + ' kg'),
        state: state,
        makeup: makeup,
        /* 节点日标一下 —— demo: l.node */
        nodeText: c.isNodeDay ? ' · 节点日' : '',
        /* AI 判定结论 */
        verdictText: ' · ' + verdictText(c),
      };
    });
  },

  /* ---------------- 跳转 ---------------- */

  goItem(e) {
    const day = e.currentTarget.dataset.day;
    if (!day) return;
    wx.navigateTo({
      url: '/pages/checkinLogItem/index?id=' + this.data.flagId + '&day=' + day,
    });
  },

  goCheckin() {
    wx.navigateTo({
      url: '/pages/checkin/index?id=' + this.data.flagId,
    });
  },

  onBack() {
    nav.safeBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** AI 判定结论的短文案 */
function verdictText(c) {
  if (!c) return '查重通过';
  if (c.status === 'miss' || c.status === 'rejected') return '未打卡';
  if (c.aiVerdict) return c.aiVerdict;
  if (c.isMakeup) return '补卡通过';
  return '查重通过';
}

/** 周期区间文案（demo: f.start.slice(0,7) – f.end.slice(0,7)） */
function periodText(flag) {
  const s = flag.startDate ? String(flag.startDate).slice(0, 7) : '';
  const e = flag.endDate ? String(flag.endDate).slice(0, 7) : '';
  if (!s) return '';
  return s + ' – ' + e;
}

/** 解析 YYYY-MM-DD（本地时区，避免 UTC 偏移把日期挪一天） */
function parseDate(d) {
  if (!d) return null;
  const s = String(d).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** 今天（本地时区，零点） */
function todayDate() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** 加 n 天 */
function addDays(date, n) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
}

/** 星期几（0 = 周日） */
function firstDowOf(date) {
  const dow = date.getDay();
  return dow < FIRST_DOW ? dow + 7 : dow;
}

/** a 在 b 之后？ */
function isAfter(a, b) {
  return a.getTime() > b.getTime();
}

/** 同一天？ */
function isSameDay(a, b) {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}
