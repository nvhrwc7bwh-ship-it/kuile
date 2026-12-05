'use strict';
/* ============================================================================
 * 亏了 · 批量注入安全区行内样式
 * ---------------------------------------------------------------------------
 * 【为什么需要这个脚本】
 *   自定义导航栏的页面，顶部要躲开两样东西：
 *     ① 屏幕顶部的状态栏（刘海 / 时间 / 信号）
 *     ② 右上角微信胶囊按钮（「··· / ◉」，盖在页面上层）
 *
 *   这两个的真实尺寸【必须用官方 API 拿】（utils/statusBar.js），
 *   因为 CSS 的 env(safe-area-inset-top) 在开发者工具里会返回 0。
 *
 *   app.js 已经全局给每个页面注入了 statusBarHeight / capsuleGap，
 *   剩下的就是在 wxml 里把它们绑上去 —— 这就是本脚本干的活。
 *
 * 【改了什么】
 *   ① <view class="status-bar"></view>
 *      → 加 style="height:{{statusBarHeight}}px"
 *         （状态栏占位的高度 = 真实状态栏高度）
 *
 *   ② <view class="navbar"></view>  /  <view class="navbar navbar-big"></view>
 *      → 加 style="top:{{statusBarHeight}}px"
 *         （sticky 停靠点 = 状态栏下沿。
 *          原来 CSS 写的是 top:0 —— 一滚动导航栏就钻进状态栏，
 *          右上角的问号被微信胶囊盖住一半。）
 *
 *   ③ <view class="navbar-action"></view>
 *      → 加 style="margin-right:{{capsuleGap}}px"
 *         （右侧按钮让开微信胶囊按钮）
 *
 * 【⚠️ 幂等】
 *   已经带 style 的不会重复加，跑多少次结果都一样。
 *
 * 【怎么用】
 *   node tools/apply-safe-area.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const PAGES_DIR = path.resolve(__dirname, '..', 'pages');

/* ---------------------------------------------------------------------------
 * 替换规则
 *
 * ⚠️ 标签可能跨行（> 换行 </view>），
 *    所以统一只匹配到【开标签】的 class 为止，
 *    在开标签后面插入 style —— 后面原有的属性（bindtap 等）全部保留。
 *
 * ⚠️【幂等是怎么做的 —— 2026-12-05 修的】
 *   以前这段脚本【不是幂等的】：
 *   它只认 class，不看已有的 style 属性，
 *   于是每跑一次就把 style="top:{{statusBarHeight}}px"
 *   【再贴一遍】，最后变成：
 *     <view class="navbar" style="top:xx" style="top:xx">
 *   —— 一堆重复的 style 属性（小程序会报属性重复的警告，
 *     HTML 预览里后一个会盖掉前一个，看起来【好像没事】，
 *     所以一直没被发现）。
 *
 *   现在改成：【只在这个开标签里【还没有】对应的 style 时才插】。
 *   用正则的负向前瞻 (?![^>]*\bstyle=) 实现 ——
 *   「从 class= 往后到 > 之前，不许再出现 style=」。
 * ------------------------------------------------------------------------- */

/** ① 状态栏占位 */
const STATUS_BAR_FROM = /<view\s+class="status-bar"(?![^>]*\bstyle=)/g;
const STATUS_BAR_TO = '<view class="status-bar" style="height:{{statusBarHeight}}px"';

/** ② 导航栏 sticky 停靠点（navbar / navbar navbar-big 等变体） */
const NAVBAR_FROM = /<view\s+class="navbar(\s[^"]*)?"(?![^>]*\bstyle=)/g;
const NAVBAR_TO = function (m, attrs) {
  return '<view class="navbar' + (attrs || '') + '" style="top:{{statusBarHeight}}px"';
};

/** ③ 右侧按钮区避让胶囊 */
const NAV_ACTION_FROM = /<view\s+class="navbar-action"(?![^>]*\bstyle=)/g;
const NAV_ACTION_TO = '<view class="navbar-action" style="margin-right:{{capsuleGap}}px"';

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------- */

function walk(dir) {
  const out = [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile() && e.name.endsWith('.wxml')) out.push(p);
  });
  return out;
}

function main() {
  const files = walk(PAGES_DIR);
  let changedFiles = 0;
  const counts = { bar: 0, nav: 0, act: 0 };

  files.forEach((file) => {
    const src = fs.readFileSync(file, 'utf8');
    let out = src;

    /* ① 状态栏 */
    out = out.replace(STATUS_BAR_FROM, function () {
      counts.bar += 1;
      return STATUS_BAR_TO;
    });

    /* ② 导航栏（必须在 ③ 之前 —— 否则 navbar-action 会被 navbar 规则先吃掉） */
    out = out.replace(NAVBAR_FROM, function (m, attrs) {
      /* navbar-action / navbar-back / navbar-brand / navbar-title 都以 navbar 开头。
       * 这里只处理【class 正好是 navbar，或者 navbar + 空格 + 其它类】的。
       *   attrs 为空            → 纯 navbar，要改
       *   attrs 以空格开头      → navbar navbar-big，要改
       *   attrs 以其它字符开头  → navbar-action 之类，跳过 */
      if (attrs && !/^\s/.test(attrs)) return m;
      /* ⚠️ 2026-12-05【例外：.sq-nav —— 广场页的「不吸顶标题栏」】
       *   广场页把「标题栏 + 标签行」合进了外层 .sq-head 容器，
       *   由外层负责 sticky（top = 状态栏高度）。
       *   里面的 .sq-nav 用 position:relative —— 如果这里再给它注入
       *   style="top:{{statusBarHeight}}px"，它就会【整体往下挪一段】，
       *   标题栏和标签行之间裂开一条缝。
       *   所以带 sq-nav 的这一行要跳过。 */
      if (/\bsq-nav\b/.test(attrs || '')) return m;
      counts.nav += 1;
      return NAVBAR_TO(m, attrs);
    });

    /* ③ 右侧按钮避让 */
    out = out.replace(NAV_ACTION_FROM, function () {
      counts.act += 1;
      return NAV_ACTION_TO;
    });

    if (out !== src) {
      fs.writeFileSync(file, out, 'utf8');
      changedFiles += 1;
      const rel = path.relative(path.resolve(__dirname, '..'), file);
      console.log('  · ' + rel);
    }
  });

  console.log('');
  console.log('✅ 已处理 ' + changedFiles + ' 个文件');
  console.log('   状态栏占位 + 高度：' + counts.bar + ' 处');
  console.log('   导航栏 sticky 停靠点：' + counts.nav + ' 处');
  console.log('   右侧按钮 + 胶囊避让：' + counts.act + ' 处');
}

main();
