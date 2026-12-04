/**
 * 亏了 · 正式上线版 · 招募详情
 * ---------------------------------------------------------------------------
 * 【这个页面回答什么】
 *   「Ta 在招见证席，我该不该去」
 *
 * 【结构对齐 demo: PAGES.recruitDetail】
 *   ① 发起人
 *   ② 他立的 Flag 是什么
 *   ③ 招募状态
 *   ④ 已经报名的人
 *   ⑤ 「我想参加」
 *
 * 【⚠️ 见证席上限统一 10 人】
 *   demo 的用户口径（2026-11-24 Part 五①）：
 *   「已有见证席人数上限固定为 10 人，不区分目标或个人。」
 *   —— 所以这里不再按周期算坑位，一律 10。
 *
 * 【数据来源】
 *   GET  /api/witness/recruit/:flagId   招募状态 + 报名名单
 *   GET  /api/flags/:id                  这一局本身（标题 / 体重 / 押金）
 */
const api = require('../../utils/api');
const store = require('../../utils/store');

/* 见证席上限（用户口径：统一 10 人，跟后端 R.WITNESS_MAX 一致） */
const WITNESS_MAX = store.WITNESS_MAX;

Page({
  data: {
    loading: true,
    flagId: '',
    recruitId: '',
    recruit: { open: false, applicants: [] },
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

    /* ① 这一局本身 */
    return api.get('/api/flags/' + id).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ loading: false });
        return null;
      }
      const f = res.data;
      that.setData({ flag: f });

      /* ② 招募状态 */
      return api.get('/api/witness/recruit/' + id).then(function (res2) {
        if (!res2 || res2.code !== 0) {
          that.setData({ loading: false });
          return;
        }
        const r = res2.data;
        if (!r.open) {
          that.setData({ loading: false, recruit: { open: false, applicants: [] } });
          return;
        }
        that.setData({ recruitId: r.id, loading: false, recruit: that.build(f, r) });
      });
    }).catch(function () {
      that.setData({ loading: false });
    });
  },

  /** 把招募数据拼成这一页要的样子 */
  build(f, r) {
    /* ⚠️【过滤掉已接受 / 已拒绝的人】
     *   GET /api/witness/recruit/:flagId 现在会多返回 status 字段
     *   （applied / accepted / declined），因为发起人的报名情况半屏
     *   需要看到「已接受」「已拒绝」标签。
     *   —— 但【这一页】是「别人看我的招募」，它的口径是
     *      「还在报名中的人」+「坑位占用」，
     *      如果不过滤，已接受的人会被重复算进「已报名」和「坑位占用」。
     *   —— 所以这里按 status 过滤掉，【这一页的行为跟改动前完全一致，零变化】。 */
    const applicants = (r.applicants || []).filter(function (a) {
      return (a.status || 'applied') === 'applied';
    }).map(function (a) {
      return {
        userId: a.userId,
        name: a.name,
        avatar: a.avatar,
        initial: (a.name || '?').slice(0, 1),
        creditScore: a.creditScore,
        subText: tierName(a.creditScore),
        accepted: false,
      };
    });

    /* ⚠️【「已有见证席」只算【已接受】的人】
     *   后端 getFlag 返回的 f.witnesses 里含 status='invited'（已发出邀请但对方还没回应）。
     *   坑位的口径是「已接受人数」（2026-12-01 统一）——
     *   发出邀请只是意向，没回应就不算一个真的在盯的人。
     *   —— 之前这里用 f.witnesses.length（把 invited 也算进去了），
     *      显示的「已有见证席 N/10」会比实际高，页面会误报「已招满」。 */
    const acceptedCount = (f.witnesses || []).filter(function (w) {
      return w.status === 'accepted';
    }).length;
    const filled = acceptedCount + applicants.length;

    return {
      open: true,
      owner: {
        id: f.user && f.user.id,
        name: (f.user && f.user.name) || '有人',
        avatar: (f.user && f.user.avatar) || '',
        initial: ((f.user && f.user.name) || '?').slice(0, 1),
        userCode: '',
        subText: '',
      },
      goal: {
        title: f.title,
        startWeight: f.startWeight,
        targetWeight: f.targetWeight,
        days: f.totalDays || f.days,
        deposit: Number(f.depositPaid !== undefined ? f.depositPaid : f.deposit) || 0,
      },
      witnessCount: (f.witnesses || []).length,
      slots: WITNESS_MAX,
      filled: filled,
      applicantCount: applicants.length,
      acceptedCount: acceptedCount,
      applicants: applicants,
      remainText: remainText(r.deadlineAt),
      /* ⚠️【我在这个局的状态】（2026-12-04）
       *   数据源：GET /api/witness/recruit/:flagId 新返回的 myStatus 字段
       *     'applied'  —— 我报名了，等对方接受   → 按钮「待通过」
       *     'invited'  —— 我被邀请了，等我回应   → 按钮「待回应」
       *     'accepted' —— 我已经是见证席         → 按钮「你已是见证席」
       *     ''         —— 都没参与               → 按钮「我想参加」（可点）
       *
       *   ⚠️ 以前这里是写死的 joined: false，
       *      导致按钮永远可点、永远显示「我想参加」——
       *      用户点了才被后端守卫拒（「你已经报名过了」）。
       *      现在后端把状态告诉前端，按钮态就准了。 */
      myStatus: r.myStatus || '',
      joined: (r.myStatus || '') !== '',
      /* ⚠️ 按钮文案（报名者视角）
       *   待通过 = 我报名了，等对方接受
       *   待回应 = 对方邀请我了，等我点头 */
      joinBtnText: ({
        applied: '待通过',
        invited: '待回应',
        accepted: '你已是见证席',
      })[r.myStatus] || '我想参加',
      /* ⚠️【自己不能报名自己发布的召集令】
       *   后端 GET /api/witness/recruit/:flagId 现在会多返回 isMine ——
       *   「这局是不是我发布的」。
       *   —— 发起人自己也可能点进「招募详情」页（从广场点自己发的局），
       *      但他不能报名自己的召集令
       *      （demo 的规则：state.js 的 recruitingFlags 排除自己的局）。
       *   —— 所以「我想参加」那个按钮换成一句说明，
       *      位置不变、样式跟着 sticky-cta。 */
      isMine: !!r.isMine,
      statusText: statusText(f.status),
      statusCls: statusPillCls(f.status),
    };
  },

  /* ---------------- 交互 ---------------- */

  goOwner() {
    const id = this.data.recruit.owner && this.data.recruit.owner.id;
    if (id) wx.navigateTo({ url: '/pages/profile/index?id=' + id });
  },

  /** 报名参加 */
  apply() {
    const that = this;
    const recruitId = this.data.recruitId;
    if (!recruitId) {
      wx.showToast({ title: '招募已经结束了', icon: 'none' });
      return;
    }
    api.post('/api/witness/recruit/apply', { recruitId: recruitId }).then(function (res) {
      if (res && res.code === 0) {
        wx.showToast({ title: '报名成功', icon: 'success' });
        that.load();
      }
    }).catch(function () {});
  },

  onBack() {
    wx.navigateBack();
  },
});

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 截止倒计时文案（demo: fmtRecruitRemain） */
function remainText(deadlineAt) {
  if (!deadlineAt) return '已截止';
  const end = new Date(deadlineAt).getTime();
  if (!isFinite(end)) return '—';
  const diff = end - Date.now();
  if (diff <= 0) return '已截止';
  const hours = Math.floor(diff / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);
  if (hours >= 24) {
    return '还有 ' + Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时';
  }
  if (hours >= 1) return '还有 ' + hours + ' 小时 ' + minutes + ' 分';
  return '还有 ' + minutes + ' 分钟';
}

/** 状态 → 文案 */
function statusText(s) {
  if (s === 'prep') return '筹备中';
  if (s === 'running') return '进行中';
  if (s === 'settling') return '结算中';
  if (s === 'success') return '挣了';
  if (s === 'failed') return '亏了';
  if (s === 'cancelled') return '已取消';
  return '进行中';
}

/** 状态 → 徽标类 */
function statusPillCls(s) {
  if (s === 'prep') return 'tag-outline';
  if (s === 'running') return 'tag-brand';
  if (s === 'settling') return 'tag-amber';
  if (s === 'success') return 'tag-mint';
  return 'tag-gray';
}

/** 信用分 → 档位名 */
function tierName(score) {
  const s = Number(score) || 0;
  if (s >= 90) return '卓越';
  if (s >= 80) return '优秀';
  if (s >= 70) return '良好';
  if (s >= 60) return '普通';
  return '受限';
}
