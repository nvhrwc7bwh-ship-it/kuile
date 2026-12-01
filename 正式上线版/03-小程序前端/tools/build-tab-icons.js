'use strict';
/* ============================================================================
 * 亏了 · tabBar 图标生成器
 * ---------------------------------------------------------------------------
 * 【这个脚本干什么】
 *   把 utils/icons.js 里现成的 SVG 图标转成 PNG，输出到 images/tab/。
 *   这 8 个 PNG 是小程序【原生 tabBar】的 iconPath / selectedIconPath。
 *
 * 【为什么需要它 —— 因为原生 tabBar 只认图片文件】
 *   小程序 app.json 的 tabBar.iconPath 只支持：
 *     ✅ 本地 PNG / JPG 文件
 *     ❌ SVG
 *     ❌ base64 data URI
 *   而页面内用的那套 <k-icon>（utils/icon.js 的 iconSrc()）走的是
 *   <image src="data:image/svg+xml;base64,..."> —— 那是 <image> 的能力，
 *   原生 tabBar 用不了。
 *   —— 所以必须把 SVG【落成 PNG 文件】。
 *
 * 【图标从哪来 —— 不重新画，用 DEMO 现成的】
 *   utils/icons.js 是 tools/build-icons.js 从 demo/js/app.js 的 ICON_RAW
 *   自动提取出来的（72 枚）。四个 tab 的图标本来就在里面：
 *     首页 → home      广场 → compass
 *     通知 → bell      我的 → user
 *   和 demo/js/app.js 的 TABS 定义一一对应（见下方 TABS）。
 *
 * 【配色从哪来 —— 也用现成的】
 *   直接取 app.json 里 tabBar.color / selectedColor：
 *     未选 #B3A79A   选中 #FF6B00
 *   这两个值和 demo 的 --ink-4 / --brand 完全一致，所以跟全站视觉是同一套。
 *
 * 【怎么把 SVG 转成 PNG】
 *   用本机装的 Edge 无头模式截图：
 *     msedge --headless --screenshot=out.png --window-size=W,H file:///xxx.html
 *   ⚠️ 关键参数 --default-background-color=00000000
 *      不加的话背景是白色不透明 —— tab 栏会变成四个白底方块。
 *   实测（2026-12-01）：加了之后出来的 PNG 颜色类型 6（RGBA），
 *   真透明像素 + 半透明抗锯齿边缘，颜色精确到 #FF6B00。
 *
 * 【怎么跑】
 *   node tools/build-tab-icons.js
 *
 * 【产物】
 *   正式上线版/03-小程序前端/images/tab/*.png   （8 个：4 个图标 × 选/未选）
 * ========================================================================== */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

const icons = require('../utils/icons');

const MP_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(MP_DIR, 'images', 'tab');

/* ---------------------------------------------------------------------------
 * 一、四个 tab 的定义
 * ---------------------------------------------------------------------------
 * 顺序必须和 app.json 的 tabBar.list 一致 —— 这里只管生成文件，
 * 真正把它们连起来的是 app.json（改那边才会生效）。
 *
 * 文件名和 tab 的语义对齐（不跟图标名走），这样在文件系统里一眼能认出来：
 *   首页 → home.png / home-active.png
 *   广场 → square.png / square-active.png
 *   通知 → notifs.png / notifs-active.png
 *   我的 → me.png / me-active.png
 */
const TABS = [
  { file: 'home',   icon: 'home',    label: '首页' },
  { file: 'square', icon: 'compass', label: '广场' },
  { file: 'notifs', icon: 'bell',    label: '通知' },
  { file: 'me',     icon: 'user',    label: '我的' },
];

/* 配色 —— 和 app.json 的 tabBar.color / selectedColor 一一对应 */
const COLOR_NORMAL   = '#B3A79A';
const COLOR_SELECTED = '#FF6B00';

/* ---------------------------------------------------------------------------
 * 二、尺寸
 * ---------------------------------------------------------------------------
 * 【为什么是 81×81】
 *   demo 的 tab 图标是 23px（demo/css/app.css 的 .tab svg{width:23px;height:23px}）。
 *   小程序原生 tabBar 的图标显示尺寸大约是 27px 左右，
 *   但【必须留出余量】—— 图标文件太小会在高分屏上发虚。
 *   所以：
 *     · 画布 81×81
 *     · 图标本身 66×66（占画布约 81%）
 *   81 = 27 × 3，正好是 3 倍图 —— 高分屏（@3x）下也是 1:1 像素。
 */
const CANVAS = 81;
const ICON = 66;

/* ---------------------------------------------------------------------------
 * 三、找 Edge（或 Chrome）
 * ------------------------------------------------------------------------- */
function findBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/* ---------------------------------------------------------------------------
 * 四、生成一个 PNG
 * ------------------------------------------------------------------------- */
function renderOne(browser, svg, color, outFile) {
  /* SVG 里没有 xmlns 的话浏览器容错能渲染，但这里补上更保险 */
  let s = svg.trim();
  if (s.indexOf('xmlns=') === -1) {
    s = s.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  /* 把 currentColor 换成实际色值 */
  s = s.replace(/stroke="currentColor"/g, `stroke="${color}"`)
       .replace(/fill="currentColor"/g, `fill="${color}"`);

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;background:transparent;overflow:hidden}
  .box{width:${CANVAS}px;height:${CANVAS}px;display:flex;align-items:center;justify-content:center}
  svg{width:${ICON}px;height:${ICON}px;display:block}
</style></head><body><div class="box">${s}</div></body></html>`;

  /* 临时 HTML —— 放系统临时目录，不要污染项目 */
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabicon-'));
  const htmlFile = path.join(tmpDir, 'icon.html');
  const pngFile = path.join(tmpDir, 'icon.png');
  fs.writeFileSync(htmlFile, html, 'utf8');

  try {
    execFileSync(browser, [
      '--headless',
      '--disable-gpu',
      '--hide-scrollbars',
      /* ⚠️ 关键：透明背景。不加的话背景是白色 —— tab 栏会变成白底方块 */
      '--default-background-color=00000000',
      `--window-size=${CANVAS},${CANVAS}`,
      `--screenshot=${pngFile}`,
      'file:///' + htmlFile.replace(/\\/g, '/'),
    ], { stdio: 'ignore', timeout: 30000 });

    if (!fs.existsSync(pngFile)) {
      throw new Error('浏览器没有产出 PNG');
    }
    fs.copyFileSync(pngFile, outFile);
    return fs.statSync(outFile).size;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  }
}

/* ---------------------------------------------------------------------------
 * 五、主流程
 * ------------------------------------------------------------------------- */
function main() {
  const browser = findBrowser();
  if (!browser) {
    console.error('❌ 找不到 Edge 或 Chrome。');
    console.error('   这个脚本靠浏览器的无头模式把 SVG 转成 PNG。');
    console.error('   装一个 Edge 或 Chrome 就行（不需要装任何 npm 包）。');
    process.exit(1);
  }

  /* 先检查图标在不在 icons.js 里 —— 缺了就直接报错，
   * 不要生成一堆半成品 PNG（那样 tab 栏会部分空白，更难查） */
  const missing = TABS.filter(t => !icons[t.icon]);
  if (missing.length) {
    console.error('❌ utils/icons.js 里缺这些图标：' + missing.map(t => t.icon).join(', '));
    console.error('   图标库是 tools/build-icons.js 从 demo 自动提取的，');
    console.error('   先跑 node tools/build-icons.js 重新生成。');
    process.exit(1);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('亏了 · tabBar 图标生成');
  console.log('   浏览器：' + browser);
  console.log('   输出：  ' + path.relative(MP_DIR, OUT_DIR));
  console.log('');

  let ok = 0;
  TABS.forEach(t => {
    const pairs = [
      { suffix: '',         color: COLOR_NORMAL,   state: '未选' },
      { suffix: '-active',  color: COLOR_SELECTED, state: '选中' },
    ];
    pairs.forEach(p => {
      const outFile = path.join(OUT_DIR, t.file + p.suffix + '.png');
      try {
        const size = renderOne(browser, icons[t.icon], p.color, outFile);
        console.log(`  ✓ ${path.basename(outFile)}  (${t.label} ${p.state} ${p.color}, ${size} 字节)`);
        ok++;
      } catch (e) {
        console.error(`  ✗ ${path.basename(outFile)}  生成失败：${e.message}`);
      }
    });
  });

  console.log('');
  if (ok === TABS.length * 2) {
    console.log(`✅ 已生成 ${ok} 个图标。`);
    console.log('   下一步：确认 app.json 的 tabBar.list 里每个 tab 都填了');
    console.log('   iconPath 和 selectedIconPath。');
  } else {
    console.error(`❌ 只生成了 ${ok}/${TABS.length * 2} 个 —— 别提交，检查上面的报错。`);
    process.exit(1);
  }
}

main();
