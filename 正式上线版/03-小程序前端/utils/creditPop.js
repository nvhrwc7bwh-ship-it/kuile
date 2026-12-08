/**
 * 进 App 拉取并展示见证信用到账卡
 * ---------------------------------------------------------------------------
 * 首页 / 我的 onShow 调用 maybeShowCreditPop(page)。
 * 页面需有 data.creditPop 与方法 onCreditPopAck（或由本工具写好的处理器）。
 */
const api = require('./api');

function emptyPop() {
  return {
    visible: false,
    id: '',
    title: '',
    subtitle: '',
    delta: 0,
    deltaText: '',
  };
}

/**
 * @param {WechatMiniprogram.Page.Instance} page
 * @param {{busyKey?: string}} [opt] 若页面正在显示其它弹层，可跳过
 */
function maybeShowCreditPop(page, opt) {
  if (!page || page._creditPopLoading) return;
  if (page.data && page.data.creditPop && page.data.creditPop.visible) return;
  if (opt && opt.skip) return;

  page._creditPopLoading = true;
  /* quiet：线上未部署该接口时不弹「接口不存在」——到账卡是增强项，可静默跳过 */
  api.get('/api/me/credit-pop', null, { quiet: true }).then(function (res) {
    page._creditPopLoading = false;
    if (!res || res.code !== 0 || !res.data || !res.data.pop) return;
    /* 若页面已有其它强弹层，让出优先权（下次 onShow 再试） */
    if (opt && typeof opt.blocked === 'function' && opt.blocked()) return;
    const p = res.data.pop;
    page.setData({
      creditPop: {
        visible: true,
        id: p.id,
        title: p.title || '见证信用已到账',
        subtitle: p.subtitle || '',
        delta: Number(p.delta) || 0,
        deltaText: p.deltaText || ((Number(p.delta) > 0 ? '+' : '') + p.delta),
      },
    });
  }).catch(function () {
    page._creditPopLoading = false;
  });
}

function ackCreditPop(page) {
  const pop = page.data && page.data.creditPop;
  const id = pop && pop.id;
  page.setData({ creditPop: emptyPop() });
  if (!id) return;
  api.post('/api/me/credit-pop/ack', { id: id }, { quiet: true }).catch(function () {});
}

module.exports = {
  emptyPop: emptyPop,
  maybeShowCreditPop: maybeShowCreditPop,
  ackCreditPop: ackCreditPop,
};
