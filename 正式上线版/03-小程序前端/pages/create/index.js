/**
 * 亏了 · 正式上线版 · 立一个 Flag
 * ===========================================================================
 * 【这个页面回答什么】
 *   「我要立什么 Flag、押多少、怎么开始」
 *
 * 【分三步 · 2026-12-14 调序】
 *   ① 立多久    —— 7 / 14 / 30 / 90 天（受信用分限制）
 *   ② 立什么    —— 一句话目标 + 起始/目标体重
 *   ③ 确认并支付 —— 押金档位 → 「失败你会损失」卡 → 支付方式 → 打钩确认
 *   先定天数再定目标：信用分先框住能立多久，再填承诺内容。
 *
 * 【重要】所有规则（哪些周期能选、押金能押多少、失败扣多少）都从服务器拉，
 *   前端不写死。信用分变了，前端自动跟着变。
 *
 * 【押金总开关 · DEPOSIT_ENABLED=false 时应急免收】
 *   · 押金档位照常显示、照常选
 *   · 点「确认并支付」不调微信支付，弹「当前暂不收取押金」
 *   · 点「知道了」后 Flag 照样立成功（正式环境开关应为 true）
 * ===========================================================================
 */
const api = require('../../utils/api');
const store = require('../../utils/store');
const nav = require('../../utils/nav');

Page({
  data: {
    step: 1,             // 1 / 2 / 3
    stepTitle: '① 立多久',
    config: null,
    periods: [],
    credit: null,

    /* 第一步：周期 */
    periodDays: 14,
    currentPeriod: {},      // 当前选中周期的完整信息（断卡次数等）
    maxPeriodDays: 7,       // 当前信用分能立的最长周期

    /* 第二步：目标 */
    title: '',
    startWeight: '',
    targetWeight: '',
    /* 体重下方「难度参考」—— 结合已选天数 + 起/目标，给稳妥区间与稀有度 */
    weightHint: {
      show: false,
      tier: '',
      tierLabel: '',
      lines: [],
    },

    /* 第三步 */
    depositOptions: [],
    depositAmount: 0,
    depositIndex: 0,
    /* isFree = 【当前选中的是不是 0 元档】
     * ⚠️ 2026-12-06 语义修正：
     *   以前它被当成「这局是不是新人保护的免费局」，
     *   但用户可以选 200 元 —— 那时界面会显示「押金 0 元」，
     *   跟库里实际记的金额对不上。
     *   现在它只回答「当前选中的档位是不是 0 元」。 */
    isFree: false,
    /* isNewbie = 第一个 Flag 且周期允许 0 元选项（后端 p.free）
     *   仅影响档位列表是否含 0 元；选付费仍真收钱。 */
    isNewbie: false,
    lossAmount: 0,          // 失败实际会损失多少
    failRate: 0,            // 失败扣收比例（%）
    agreed: false,          // 打钩确认（不可逆后果必须读到才有效）

    /* 服务器是否开启真实收押金（false = 内测阶段暂不收取押金）
     * ⚠️ 仅作参考显示用，【不要用它做分支判断】——
     *    它可能来自本地缓存（会过期）。
     *    「收不收钱」的判断权在服务器 /api/pay/create，看它返回的 beta 标记。 */
    depositEnabled: true,

    submitting: false,
  },

  onLoad() {
    this.loadConfig();
  },

  loadConfig() {
    const that = this;
    const cached = store.get('config');
    if (cached) this.applyConfig(cached);

    api.get('/api/flags/config').then(function (res) {
      if (res && res.code === 0) {
        store.set('config', res.data);
        that.applyConfig(res.data);
      }
    }).catch(function () {
      if (!cached) {
        wx.showToast({ title: '加载失败，请检查网络', icon: 'none' });
      }
    });
  },

  applyConfig(cfg) {
    const periods = (cfg.periods || []).map(function (p) {
      return Object.assign({}, p, {
        label: p.days + ' 天',
        sub: p.judgeCount + ' 次见证判定 · 可断卡 ' + p.breakLimit + ' 次',
      });
    });

    /* 默认选中第一个能选的周期 */
    const allowed = periods.filter(function (p) { return p.allowed; });
    const firstOk = allowed[0];
    const periodDays = firstOk ? firstOk.days : 14;

    /* 当前信用分能立的最长周期 */
    const maxPeriodDays = allowed.length
      ? allowed.map(function (p) { return p.days; }).sort(function (a, b) { return b - a; })[0]
      : 7;

    this.setData({
      config: cfg,
      periods: periods,
      credit: cfg.credit || { score: 60, tier: '普通', failRate: 35 },
      periodDays: periodDays,
      maxPeriodDays: maxPeriodDays,
      failRate: Math.round(((cfg.credit && cfg.credit.failRate) || 0.35) * 100),
      /* 内测阶段标记（服务器没给就按正式收押金处理，避免误判） */
      depositEnabled: cfg.depositEnabled === undefined ? true : !!cfg.depositEnabled,
    });
    this.refreshDepositOptions();
  },

  /**
   * 根据当前周期刷新押金档位 + 失败损失
   * ---------------------------------------------------------------------------
   * 【⚠️ 2026-12-06 口径修正（用户口径）】
   *   「立 FLAG 的时候，第一次会有一个 0 元的选项，
   *     但是同时，其他金额也是要有的，目前第一次只有 0 元，这个不对哦」
   *
   * 【原来的 bug】
   *   这里有一段 if (p.free) 的早退分支 —— 只要是新人保护（第一个 Flag），
   *   就只塞一个「0 元」档位进去，其它档位全被丢掉。
   *   所以第 1 个 Flag 的用户只看得见「0 元」。
   *
   * 【修法】
   *   档位列表【完全用后端下发的 p.amountOptions】——
   *   后端 rules.js 的 depositOptionsFor() 已经算好了：
   *     · 新人保护（flags_created === 0 且 7/14 天）→ 0 元 + 其它档位【并存】
   *     · 第 2 个 Flag 起 → 只有付费档位，0 元直接不出现
   *   前端不再自己判断 flags_created（它拿不到可靠的实时值），
   *   也不再自己拼档位。
   */
  refreshDepositOptions() {
    const that = this;
    const p = (this.data.periods || []).filter(function (x) {
      return x.days === that.data.periodDays;
    })[0];
    if (!p) return;

    this.setData({
      currentPeriod: p,
      /* isNewbie = 这一局是不是新人保护（第一个 Flag）
       * ⚠️ 后端 p.free 就是这个意思（按 flags_created 算的，前端算不了）。 */
      isNewbie: !!p.free,
    });

    /* ⚠️【档位列表的来源】
     *   优先用后端下发的 amountOptions（含 0 元与否、哪些因信用分不够被禁用）；
     *   万一后端没给（老版本接口），再退回自己按周期配置拼付费档位。 */
    const serverOptions = Array.isArray(p.amountOptions) ? p.amountOptions : null;

    let options;
    if (serverOptions && serverOptions.length) {
      options = serverOptions.map(function (o) {
        const amt = Number(o.amount) || 0;
        return {
          amount: amt,
          label: amt + ' 元',
          disabled: !!o.disabled,
          disabledReason: o.disabledReason || '',
          /* 管理员 1 元测支付回调档 */
          microTest: !!o.microTest || amt === 1,
        };
      });
    } else {
      /* 兜底：没有后端档位时，只给付费档位（保守，不能给 0 元）*/
      const creditMax = this.data.credit ? this.data.credit.depositMax : p.depositMax;
      const cap = Math.min(p.depositMax, creditMax);
      options = (p.depositOptions || []).map(function (a) {
        return {
          amount: a,
          label: a + ' 元',
          disabled: a > cap,
          disabledReason: a > cap ? '信用分不够' : '',
        };
      });
    }

    /* 默认选中第一个能选的档位 */
    const firstOk = options.filter(function (o) { return !o.disabled; })[0];
    const depositIndex = firstOk ? options.indexOf(firstOk) : 0;
    const depositAmount = firstOk ? firstOk.amount : (p.depositMin || 0);

    this.setData({
      depositOptions: options,
      depositAmount: depositAmount,
      depositIndex: depositIndex,
      /* ⚠️ isFree = 【当前选中的是不是 0 元档】——
       *   不再表示「这局是不是新人保护的免费局」。
       *   否则用户选了 200 元，界面还写着「押金 0 元」，
       *   跟库里实际记的金额对不上。 */
      isFree: depositAmount === 0,
    });
    this.refreshLoss();
  },

  /** 刷新「失败你会损失」的金额 */
  refreshLoss() {
    const rate = this.data.failRate || 0;
    const loss = Math.round((this.data.depositAmount || 0) * rate / 100);
    this.setData({ lossAmount: loss });
  },

  /* ---------------- 第一步：选周期 ---------------- */

  selectPeriod(e) {
    const days = Number(e.currentTarget.dataset.days);
    const p = (this.data.periods || []).filter(function (x) { return x.days === days; })[0];
    if (!p) return;
    if (!p.allowed) {
      wx.showToast({ title: p.disabledReason || '这个周期不能选', icon: 'none' });
      return;
    }
    this.setData({ periodDays: days });
    this.refreshDepositOptions();
    this.refreshWeightHint();
  },

  nextFromStep1() {
    const days = Number(this.data.periodDays);
    const p = (this.data.periods || []).filter(function (x) { return x.days === days; })[0];
    if (!p || !p.allowed) {
      wx.showToast({ title: (p && p.disabledReason) || '请先选一个可用周期', icon: 'none' });
      return;
    }
    this.refreshDepositOptions();
    this.setData({ step: 2, stepTitle: '② 立什么', agreed: false });
    this.refreshWeightHint();
  },

  /* ---------------- 第二步：目标 + 体重 ---------------- */

  onTitle(e) {
    // 一句话目标只做视觉折行，不保留用户敲的回车
    const title = String(e.detail.value || '').replace(/\n/g, '');
    this.setData({ title });
  },
  onStartWeight(e) {
    this.setData({ startWeight: e.detail.value });
    this.scheduleWeightHint();
  },
  onTargetWeight(e) {
    this.setData({ targetWeight: e.detail.value });
    this.scheduleWeightHint();
  },

  /** 输入防抖：少抖一下再算难度参考 */
  scheduleWeightHint() {
    const that = this;
    if (this._weightHintTimer) clearTimeout(this._weightHintTimer);
    this._weightHintTimer = setTimeout(function () {
      that.refreshWeightHint();
    }, 180);
  },

  /**
   * 体重难度参考（不展示公式）
   * ---------------------------------------------------------------------------
   * 周速分档（医学/体能共识）：
   *   CDC/NIH 可持续约 0.5～1 kg/周（≈1～2 lb）→ 稳妥
   *   1～1.25：偏紧但仍常见；1.25～1.75：挑战；1.75～2.25：极限；>2.25：劝退
   *   （一个月约 6 kg ≈ 1.4 kg/周 → 挑战，不再误标适中）
   * 稀有度（押金产品体感，非整条真实统计）：
   *   stickK 有裁判≈47%、全力≈61%；无押金≈15%；减重目标整体≈25%
   *   本产品「结算压到目标体重」比自评打卡更严，故稳妥不写到六七成
   *   曲线：稳妥 45～55 → 适中 30～40 → 挑战 18～25 → 极限 8～12 → 劝退定性
   */
  refreshWeightHint() {
    const startKg = Number(this.data.startWeight);
    const targetKg = Number(this.data.targetWeight);
    const days = Number(this.data.periodDays) || 0;
    const empty = { show: false, tier: '', tierLabel: '', lines: [] };

    if (!(startKg > 0) || !(days > 0)) {
      this.setData({ weightHint: empty });
      return;
    }

    const weeks = days / 7;
    /* 按周累加；不跟体重百分比，避免轻体重/短周期把正常目标判难 */
    const safeLow = 0.5 * weeks;
    const safeHigh = 1.0 * weeks;    /* 7 天 1 kg = 稳妥上限（CDC/NIH 上沿） */
    const modHigh = 1.25 * weeks;    /* 适中：30 天约到 5.4 kg；再上进挑战 */
    const hardHigh = 1.75 * weeks;   /* 挑战：30 天约到 7.5 kg */
    const extremeHigh = 2.25 * weeks; /* 极限；再上劝退 */

    function fmtKg(n) {
      if (!(n > 0)) return '0.5';
      const r = Math.round(n * 10) / 10;
      return (Math.abs(r - Math.round(r)) < 0.05) ? String(Math.round(r)) : String(r);
    }

    const refLine = '按你选的 ' + days + ' 天，稳妥大约减 '
      + fmtKg(safeLow) + '～' + fmtKg(safeHigh) + ' kg';

    /* 仅起始：只给参照 */
    if (!(targetKg > 0) || !(targetKg < startKg)) {
      this.setData({
        weightHint: {
          show: true,
          tier: '',
          tierLabel: '',
          lines: [refLine, '仅供参考，因人而异'],
        },
      });
      return;
    }

    const dropKg = startKg - targetKg;
    let tier = 'safe';
    let tierLabel = '稳妥';
    /* 有押金能抬完成率，但结算要压到目标体重，稳妥也不写六七成 */
    let rareLine = '你现在这个目标，大约 45%～55% 的人能走到';
    let closeLine = '';

    if (dropKg > extremeHigh) {
      tier = 'discourage';
      tierLabel = '劝退';
      rareLine = '这个幅度很少有人能稳走到终点';
      closeLine = '宁可选一个能交卷的目标，比立太大中途崩掉更有赚头';
    } else if (dropKg > hardHigh) {
      tier = 'extreme';
      tierLabel = '极限';
      rareLine = '你现在这个目标，大约只有 8%～12% 的人能走到；走到了很能打';
      closeLine = '敢立没问题；失败会扣押金，量力而行更有赚头';
    } else if (dropKg > modHigh) {
      tier = 'challenge';
      tierLabel = '挑战';
      rareLine = '你现在这个目标，大约 18%～25% 的人能走到；走到了算扎实';
      closeLine = '敢立没问题；失败会扣押金，量力而行更有赚头';
    } else if (dropKg > safeHigh) {
      tier = 'moderate';
      tierLabel = '适中';
      rareLine = '你现在这个目标，大约 30%～40% 的人能走到';
    }

    const lines = [refLine, rareLine];
    if (closeLine) lines.push(closeLine);
    lines.push('仅供参考，因人而异');

    this.setData({
      weightHint: {
        show: true,
        tier: tier,
        tierLabel: tierLabel,
        lines: lines,
      },
    });
  },

  nextFromStep2() {
    const { title, startWeight, targetWeight } = this.data;
    if (!title.trim()) {
      wx.showToast({ title: '写一个标题吧', icon: 'none' });
      return;
    }
    if (title.trim().length > 30) {
      wx.showToast({ title: '目标最多 30 字', icon: 'none' });
      return;
    }
    const sw = Number(startWeight);
    const tw = Number(targetWeight);
    if (!(sw > 0) || !(tw > 0)) {
      wx.showToast({ title: '请填写起始体重和目标体重', icon: 'none' });
      return;
    }
    if (tw >= sw) {
      wx.showToast({ title: '目标体重要小于起始体重', icon: 'none' });
      return;
    }
    this.refreshDepositOptions();
    this.setData({ step: 3, stepTitle: '③ 确认并支付', agreed: false });
  },

  /* ---------------- 第三步：选押金 + 打钩 ---------------- */

  selectDeposit(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const opt = this.data.depositOptions[idx];
    if (!opt) return;
    if (opt.disabled) {
      wx.showToast({ title: opt.disabledReason || '这个档位选不了', icon: 'none' });
      return;
    }
    /* ⚠️ isFree 现在表示【当前选中的是不是 0 元档】，
     *   不再表示「这局是不是新人保护的免费局」——
     *   否则用户选了 200 元，界面还写着「押金 0 元」，跟实际记录对不上。 */
    this.setData({
      depositIndex: idx,
      depositAmount: opt.amount,
      isFree: opt.amount === 0,
    });
    this.refreshLoss();
  },

  toggleAgree() {
    this.setData({ agreed: !this.data.agreed });
  },

  /* ---------------- 提交 ---------------- */

  /**
   * 点「确认支付」
   *
   * 【重要】这里【不判断】是不是内测阶段 —— 判断权交给服务器。
   *   原因：前端把参数存在本地缓存里，如果服务器把开关从 true 改成 false
   *   （或者反过来），缓存没过期时前端会用旧值走错分支。
   *   最严重的情况是：缓存说「内测」而服务器说「正式」——
   *   前端会直接跳过支付，用户的押金就永远收不到钱了。
   *   所以：本地只负责【提交】，【收不收钱】一律听 /api/pay/create 的。
   */
  submit() {
    const {
      title, startWeight, targetWeight, periodDays, depositAmount, agreed,
    } = this.data;

    /* 合规：不可逆后果必须「读到才有效」—— 没打钩就不让提交 */
    if (!agreed) {
      wx.showToast({ title: '请先勾选确认', icon: 'none' });
      return;
    }

    const that = this;
    this.setData({ submitting: true });

    api.post('/api/flags', {
      title: title.trim(),
      startWeight: Number(startWeight),
      targetWeight: Number(targetWeight),
      periodDays: periodDays,
      depositAmount: depositAmount,
    }).then(function (res) {
      if (!res || res.code !== 0) {
        that.setData({ submitting: false });
        return;
      }
      /* 押金 → 交给服务器决定是「内测免收」还是「调起微信支付」 */
      that.payDeposit(res.data.id);
    }).catch(function () {
      that.setData({ submitting: false });
    });
  },

  /**
   * 押金总开关关闭时的提示（DEPOSIT_ENABLED=false）
   * 点「知道了」→ Flag 照样立成功，正常进入目标详情页
   */
  showBetaNotice(flagId) {
    const that = this;
    wx.showModal({
      title: '提示',
      content: '当前暂不收取押金',
      showCancel: false,
      confirmText: '知道了',
      success: function (res) {
        if (res.confirm) {
          that.onFlagCreated(flagId);
        } else {
          that.setData({ submitting: false });
        }
      },
      fail: function () {
        that.onFlagCreated(flagId);
      },
    });
  },

  /**
   * 立成功后的统一出口
   * ---------------------------------------------------------------------------
   * ⚠️ 2026-12-06【跳转目标改了：跳首页，不是目标详情页】
   *   用户口径：「flag 立完，应该跳转到首页，而不是目标详情页。」
   *
   * 【为什么用 switchTab 而不是 redirectTo】
   *   首页 pages/index/index 是【tabBar 页面】——
   *   tabBar 页面只能用 wx.switchTab 跳，
   *   用 redirectTo / navigateTo 会跳不过去（小程序直接报错）。
   *
   * 【为什么不会留下「立 Flag」这一页】
   *   wx.switchTab 的定义就是：
   *   「跳转到 tabBar 页面，并关闭其他所有非 tabBar 页面」
   *   —— 立 Flag 页是非 tabBar 页，会被自动关掉。
   *   所以用户回到首页后再点返回，不会退回已经提交过的立 Flag 页。
   */
  onFlagCreated(flagId) {
    this.setData({ submitting: false });
    wx.showToast({ title: '立好了', icon: 'success' });
    setTimeout(function () {
      nav.goHome();
    }, 500);
  },

  /**
   * 调起微信支付
   *
   * 【内测阶段】服务器会返回 beta:true —— 这时【不调微信支付】，
   *   只弹一句「内测阶段，暂不收取押金」。
   *   服务器同时已经把这局标记成「押金已支付（内测免收）」，状态不会脏。
   */
  /**
   * 支付失败 / 取消 → 通知后端软作废未付局，避免空进筹备期
   */
  abortUnpaid(flagId, stage, errMsg) {
    return api.post('/api/pay/abort', {
      flagId: flagId,
      stage: stage || 'requestPayment',
      errMsg: errMsg || '支付未完成',
    }, { quiet: true }).catch(function () { return null; });
  },

  /**
   * 支付失败 / 取消：局已作废（无筹备、无待支付），提示后回首页。
   * 表单不保留 —— 下次立 Flag 重新填。
   */
  exitAfterPayFail(toastTitle) {
    this.setData({ submitting: false });
    wx.showToast({
      title: toastTitle || '未支付，已取消',
      icon: 'none',
      duration: 1500,
    });
    setTimeout(function () {
      nav.goHome();
    }, 800);
  },

  /**
   * 支付成功后核对订单（2026-12-16）
   *   最多查 3 次、间隔 1.5 秒；任何一次 tradeState=SUCCESS 就结束。
   *   ⚠️ 永远 resolve —— 这一步只是「尽量让首页一回来就是已付状态」，
   *      查不到不代表没付（用户已经在微信里付完了），不能把用户卡在这里。
   */
  confirmPaid(orderId) {
    if (!orderId) return Promise.resolve(false);
    let left = 3;
    function once() {
      return api.get('/api/pay/order/' + orderId, null, { quiet: true })
        .then(function (res) {
          return !!(res && res.data && res.data.tradeState === 'SUCCESS');
        })
        .catch(function () { return false; })
        .then(function (paid) {
          left -= 1;
          if (paid || left <= 0) return paid;
          return new Promise(function (r) { setTimeout(r, 1500); }).then(once);
        });
    }
    return once();
  },

  payDeposit(flagId) {
    const that = this;
    api.post('/api/pay/create', { flagId: flagId }).then(function (res) {
      if (!res || res.code !== 0) {
        /* 服务端下单失败时通常已自动作废；这里再兜底一次 */
        that.abortUnpaid(flagId, 'create', (res && res.msg) || '下单失败').then(function () {
          that.exitAfterPayFail('支付失败，已取消');
        });
        return;
      }
      const d = res.data;

      /* 押金总开关关闭：服务器直接免收 → 弹中性提示，不调微信支付 */
      if (d.beta) {
        that.showBetaNotice(flagId);
        return;
      }

      /* 0 元档：无需支付 → 直接成功 */
      if (d.free) {
        that.onFlagCreated(flagId);
        return;
      }

      wx.requestPayment({
        timeStamp: d.payParams.timeStamp,
        nonceStr: d.payParams.nonceStr,
        package: d.payParams.package,
        signType: d.payParams.signType,
        paySign: d.payParams.paySign,
        success: function () {
          /* ⚠️ 2026-12-16：requestPayment 的 success 只代表「用户付了」，
           *   服务端入账要等微信回调。回调慢 / 丢了的时候，直接回首页会看到「未付款」。
           *   所以先查一次单（/api/pay/order 查不到成功会主动问微信并补入账），
           *   再回首页。查单失败也照样回首页 —— 钱已付，后端对账任务会补上。 */
          wx.showLoading({ title: '确认支付结果', mask: true });
          that.confirmPaid(d.orderId).then(function () {
            wx.hideLoading();
            that.setData({ submitting: false });
            wx.showToast({ title: '支付成功', icon: 'success' });
            setTimeout(function () {
              /* 支付后 switchTab 常静默失败 → reLaunch 回首页 */
              nav.goHome();
            }, 500);
          });
        },
        fail: function (err) {
          const msg = (err && (err.errMsg || err.message)) || '支付未完成';
          const cancelled = /cancel/i.test(msg);
          that.abortUnpaid(flagId, 'requestPayment', msg).then(function (r) {
            /* ⚠️ 2026-12-16：后端作废前会先问微信 —— 钱其实已经扣了
             *   （回调先到 / 前端误报失败）时返回 paid:true，这局没有被作废。
             *   这时不能再说「支付失败，已取消」，要按支付成功走。 */
            if (r && r.code === 0 && r.data && r.data.paid) {
              that.setData({ submitting: false });
              wx.showToast({ title: '支付成功', icon: 'success' });
              setTimeout(function () { nav.goHome(); }, 500);
              return;
            }
            that.exitAfterPayFail(cancelled ? '已取消支付' : '支付失败，已取消');
          });
        },
      });
    }).catch(function (err) {
      const msg = (err && err.msg) || '';
      that.abortUnpaid(flagId, 'create', msg || '支付暂时失败').then(function () {
        that.exitAfterPayFail('支付失败，已取消');
      });
    });
  },

  onBack() {
    if (this.data.step === 1) {
      nav.safeBack();
      return;
    }
    const step = this.data.step - 1;
    this.setData({
      step: step,
      stepTitle: step === 1 ? '① 立多久' : '② 立什么',
      agreed: false,
    });
  },
});
