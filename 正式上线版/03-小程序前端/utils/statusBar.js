/**
 * 亏了 · 正式上线版 · 状态栏 / 胶囊按钮
 * ===========================================================================
 * 【小白须知】这个文件回答两个问题：
 *   ① 屏幕最上面那条「状态栏」有多高？（刘海 / 时间 / 信号）
 *   ② 右上角那个「胶囊按钮」（··· 和 ◉）在哪儿？我们的按钮该让到哪儿？
 *
 * ---------------------------------------------------------------------------
 * 【为什么不能只用 CSS 的 env(safe-area-inset-top)】
 *   小程序里大家习惯用 env(safe-area-inset-top) 给状态栏留白。
 *   但【微信开发者工具】里这个值经常返回 0 ——
 *   页面就会顶到屏幕最上面，标题被刘海压住。
 *   —— 真机上它是好的，所以「开发者工具看着不对、真机没事」，
 *      是这个问题的典型症状。
 *
 *   所以这里改用【微信官方 API 的真实数值】，全平台都准。
 *
 * ---------------------------------------------------------------------------
 * 【胶囊按钮是什么】
 *   微信右上角那个半透明的胶囊，里面有「···」（更多）和「◉」（关闭）。
 *   它【盖在页面上层】，小程序自己的按钮画在它下面就会被挡住。
 *   —— 这不是 bug，是微信的设计，任何自定义导航栏都得自己让开。
 *
 *   各机型胶囊大约在「屏幕右起 7px ~ 94px」这一带，
 *   但精确位置要问官方 API（wx.getMenuButtonBoundingClientRect）。
 *
 * ---------------------------------------------------------------------------
 * 【⚠️ 不变量】
 *   1. 这个文件【不能抛异常】—— 它在 App 启动时就跑，挂了整个小程序起不来。
 *   2. 所有取值都有兜底，永远返回一个「能看」的数。
 *   3. 单位统一用【px】（不是 rpx）—— 因为官方 API 返回的就是 px，
 *      转 rpx 反而会引入机型缩放的误差。
 * =========================================================================== */

/* ---------------------------------------------------------------------------
 * 一、状态栏高度
 * ------------------------------------------------------------------------- */

/**
 * 取状态栏高度（px）
 * @returns {number} 状态栏高度，单位 px
 */
function getStatusBarHeight() {
  let h = 0;

  /* ① 新接口（基础库 2.20.1+）—— 最准 */
  try {
    if (typeof wx.getWindowInfo === 'function') {
      const info = wx.getWindowInfo();
      h = Number(info && info.statusBarHeight) || 0;
    }
  } catch (e) {
    /* 忽略 —— 继续往下试 */
  }

  /* ② 旧接口 —— 老基础库用这个 */
  if (!h) {
    try {
      const info = wx.getSystemInfoSync();
      h = Number(info && info.statusBarHeight) || 0;
    } catch (e) {
      /* 忽略 —— 继续往下试 */
    }
  }

  /* ③ 兜底 —— iPhone 刘海的经验值 44px（88rpx） */
  if (!h) h = 44;

  /* ④ 下限 —— 再小也要留一点，不然内容贴到屏幕边缘 */
  if (h < 20) h = 20;

  return h;
}

/* ---------------------------------------------------------------------------
 * 二、胶囊按钮
 * ------------------------------------------------------------------------- */

/**
 * 取胶囊按钮的位置
 * @returns {{left:number,right:number,top:number,bottom:number,width:number,height:number}|null}
 *          拿不到返回 null
 */
function getMenuRect() {
  try {
    if (typeof wx.getMenuButtonBoundingClientRect !== 'function') return null;
    const r = wx.getMenuButtonBoundingClientRect();
    if (!r || typeof r.left !== 'number') return null;
    return r;
  } catch (e) {
    return null;
  }
}

/**
 * 右侧按钮要让开多少（px）
 *
 * ⚠️【口径】这里算的是【胶囊左边缘到屏幕右边缘】的距离。
 *   我们的右侧按钮（比如问号）应该放在这个距离的【左边】，
 *   也就是 margin-right 要等于这个值。
 *
 *   —— 拿不到胶囊信息时返回 0，
 *      意思是「不用让」：那说明这台机器本来就没有胶囊
 *      （比如开发者工具的老版本），让了反而右边会空一块。
 *
 * @param {number} windowWidth 屏幕宽度（px），不传就自己取
 * @returns {number} 需要让开的距离（px）
 */
function getCapsuleGap(windowWidth) {
  const rect = getMenuRect();
  if (!rect) return 0;

  let w = Number(windowWidth) || 0;
  if (!w) {
    try {
      if (typeof wx.getWindowInfo === 'function') {
        w = Number(wx.getWindowInfo().windowWidth) || 0;
      } else if (typeof wx.getSystemInfoSync === 'function') {
        w = Number(wx.getSystemInfoSync().windowWidth) || 0;
      }
    } catch (e) {
      w = 0;
    }
  }
  if (!w) return 0;

  /* 胶囊右边到屏幕右边 = 屏幕宽 - 胶囊右边
   * 胶囊左边到屏幕右边 = 屏幕宽 - 胶囊左边
   * —— 后者才是我们要让开的距离。 */
  const gap = w - Number(rect.left);
  if (!isFinite(gap) || gap <= 0) return 0;

  return Math.round(gap);
}

/* ---------------------------------------------------------------------------
 * 三、给页面用的合并结果
 * ------------------------------------------------------------------------- */

/**
 * 自定义导航栏高度（px）—— 与微信胶囊垂直居中对齐
 * ---------------------------------------------------------------------------
 *   官方推荐：
 *     navBarHeight = capsule.height + (capsule.top - statusBarHeight) * 2
 *   这样返回键 / 右侧按钮的中线，正好对齐胶囊中线。
 *
 * @param {number} statusBarHeight
 * @returns {number}
 */
function getNavBarHeight(statusBarHeight) {
  const sb = Number(statusBarHeight) || getStatusBarHeight();
  const rect = getMenuRect();
  if (rect && rect.height > 0) {
    const gap = Math.max(0, Number(rect.top) - sb);
    const h = Number(rect.height) + gap * 2;
    if (isFinite(h) && h >= 32) return Math.round(h);
  }
  /* 兜底：常见机型约 44px */
  return 44;
}

/**
 * 一次拿全页面要用的布局数据
 *
 * ⚠️ 这个函数在【App 启动时】会被调用一次，之后所有页面共用这一份值。
 *   —— 因为状态栏高度和胶囊位置在一个 App 生命周期里是不变的，
 *      每页各算一次纯属浪费。
 *
 * @returns {{statusBarHeight:number, capsuleGap:number, navBarHeight:number}}
 */
function getLayout() {
  const statusBarHeight = getStatusBarHeight();
  const capsuleGap = getCapsuleGap();
  const navBarHeight = getNavBarHeight(statusBarHeight);
  return { statusBarHeight, capsuleGap, navBarHeight };
}

module.exports = {
  getStatusBarHeight,
  getMenuRect,
  getCapsuleGap,
  getNavBarHeight,
  getLayout,
};
