/**
 * 亏了 · 图标渲染工具
 * ===========================================================================
 * 【这个脚本干什么】
 *   把 utils/icons.js 里的 SVG 字符串转成小程序 <image> 能用的 data URI。
 *
 * 【为什么不能直接用 SVG】
 *   1. 小程序 WXML 里不能写 <svg> 标签 —— 微信不支持。
 *   2. <image> 的 src 支持 SVG data URI，但 SVG 里不能用 currentColor
 *      （那是网页里的说法，小程序不认识）—— 必须换成具体的颜色值。
 *
 * 【怎么用】
 *   const icon = require('../../utils/icon');
 *
 *   // WXML 里：
 *   // <image class="ico" src="{{icoHome}}" />
 *   // JS 里：
 *   // data: { icoHome: icon.iconSrc('home', '#FF6B00') }
 *
 * 【⚠️ 三个必须做的事 —— 少一件图标就不显示】
 *   ① 加 xmlns
 *      icons.js 里的 SVG 是从 demo 抄来的，源头没有 xmlns 属性。
 *      浏览器容错，但小程序的图片解码器不容错 ——
 *      没有 xmlns 的 SVG 在小程序里会整块白屏。
 *      所以这里统一补上 http://www.w3.org/2000/svg。
 *
 *   ② 用 base64 而不是百分号编码
 *      data URI 有两种写法：
 *        data:image/svg+xml,%3Csvg%20...      ← 百分号编码，小程序解不出来
 *        data:image/svg+xml;base64,PHN2Zy...   ← base64，小程序唯一支持的
 *      实测（2026-11-29）：改成百分号编码的版本在开发者工具里【全部不显示】，
 *      而 base64 版本正常。
 *
 *   ③ <image> 的 mode 用 aspectFit，不能用 widthFix
 *      widthFix 会忽略 style 里写的 height，改用图片原始比例撑开；
 *      而小程序对 SVG data URI 拿不到 intrinsic ratio，
 *      结果高度被算成 0 —— 图标被压成一条线，等于没显示。
 *      aspectFit 是「保持宽高比、完整显示、可能留白」，正方形图标用它最稳。
 *
 * 【性能】
 *   同一个图标 + 同一个颜色只会转一次（结果缓存在内存里），
 *   所以列表里反复用同一个图标不会卡。
 * ===========================================================================
 */
const icons = require('./icons');
const { encodeBase64 } = require('./base64');

/* ---------------------------------------------------------------------------
 * 缓存 —— key 是「图标名+颜色」，避免重复转换
 * ------------------------------------------------------------------------- */
const cache = {};

/** SVG 命名空间 —— 小程序的图片解码器要求必须有 */
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * 把 SVG 里的 currentColor 换成实际颜色
 * @param {string} svg   SVG 字符串
 * @param {string} color 颜色，如 '#FF6B00'
 */
function applyColor(svg, color) {
  return svg
    /* stroke="currentColor" → stroke="#FF6B00" */
    .replace(/stroke="currentColor"/g, 'stroke="' + color + '"')
    /* fill="currentColor" → fill="#FF6B00" */
    .replace(/fill="currentColor"/g, 'fill="' + color + '"');
}

/**
 * 给 SVG 补齐小程序解码器需要的属性
 *
 * 【做了三件事】
 *   ① 补 xmlns —— 没有它小程序直接白屏
 *   ② 补 width / height —— 让 SVG 有明确的默认尺寸，
 *      配合 <image> 的 aspectFit 更稳
 *   ③ 已有 xmlns 就不重复加（幂等）
 *
 * @param {string} svg
 * @returns {string}
 */
function normalizeSvg(svg) {
  let out = svg;

  /* ① xmlns —— 只在开头没有的情况下补 */
  if (out.indexOf('xmlns=') < 0) {
    out = out.replace(/<svg\b/, '<svg xmlns="' + SVG_NS + '"');
  }

  /* ② width / height —— 只在 svg 标签上没有的情况下补 */
  if (!/<svg[^>]*\bwidth=/.test(out)) {
    out = out.replace(/<svg\b/, '<svg width="24" height="24"');
  }

  return out;
}

/**
 * 取图标的 data URI
 * @param {string} name  图标名（见 icons.js）
 * @param {string} color 颜色，默认继承品牌橙
 * @returns {string} data URI（base64），可直接给 <image src>
 */
function iconSrc(name, color) {
  const c = color || '#FF6B00';
  const key = name + '|' + c;
  if (cache[key]) return cache[key];

  const svg = icons[name];
  if (!svg) {
    /* 图标不存在时给一个空图，避免报错但页面不崩 */
    console.warn('[icons] 找不到图标：' + name);
    return '';
  }

  const colored = applyColor(svg, c);
  const normalized = normalizeSvg(colored);

  /* base64 —— 小程序唯一稳定支持的 SVG data URI 写法 */
  const uri = 'data:image/svg+xml;base64,' + encodeBase64(normalized);
  cache[key] = uri;
  return uri;
}

/**
 * 批量取一组图标（页面里一次准备完，setData 一次）
 * @param {string[]} names 图标名数组
 * @param {string} color  颜色
 * @returns {object} { name: dataUri, ... }
 */
function iconSet(names, color) {
  const out = {};
  names.forEach(n => {
    out[n] = iconSrc(n, color);
  });
  return out;
}

module.exports = { iconSrc, iconSet, applyColor, normalizeSvg, icons };
