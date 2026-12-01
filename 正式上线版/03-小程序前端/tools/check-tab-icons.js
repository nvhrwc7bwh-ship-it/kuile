'use strict';
/* ============================================================================
 * 亏了 · tabBar 图标体检
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   app.json 的 tabBar.iconPath 指向 images/tab/ 下的 PNG 文件。
 *   这类【靠路径引用图片】的配置有个隐蔽的坑：
 *   文件被误删 / 被改名 / 提交时漏了 —— app.json 里的路径还在，
 *   但小程序找不到文件，【tab 栏会静默变成空白】（不报错，只是没图标）。
 *   而 app.json 本身是合法的 JSON，语法检查根本发现不了。
 *
 * 【查什么】
 *   1. app.json 的 tabBar.list 每个 tab 都填了 iconPath / selectedIconPath
 *   2. 这些路径指向的文件【真的存在】
 *   3. 文件是有效的 PNG（魔数 + IHDR 能解出来，尺寸 > 0）
 *   4. app.json 里的 tabBar.color / selectedColor 和生成脚本里的一致
 *      （防止有人改了配色却没重新生成 PNG —— 那就会出现「文字橙、图标灰」）
 *
 * 【怎么跑】
 *   node tools/check-tab-icons.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const APP_JSON = path.join(MP_DIR, 'app.json');
const TAB_DIR = path.join(MP_DIR, 'images', 'tab');

/* 配色口径 —— 必须和 tools/build-tab-icons.js 里的常量一致 */
const EXPECT_COLOR = '#B3A79A';
const EXPECT_SELECTED_COLOR = '#FF6B00';

let problems = 0;
function fail(msg) {
  console.log('  ✗ ' + msg);
  problems++;
}

/* ---------------------------------------------------------------------------
 * 一、PNG 有效性 —— 只看魔数 + IHDR，够用且不引依赖
 * ------------------------------------------------------------------------- */
function inspectPng(file) {
  const buf = fs.readFileSync(file);

  /* PNG 魔数：89 50 4E 47 0D 0A 1A 0A */
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return { ok: false, reason: '不是 PNG 文件（魔数不对）' };
  }

  /* IHDR 块：宽度(4) 高度(4) 位深(1) 颜色类型(1) ... */
  if (buf.length < 33) return { ok: false, reason: '文件太短，不像完整 PNG' };
  if (buf.toString('ascii', 12, 16) !== 'IHDR') {
    return { ok: false, reason: '缺少 IHDR 块' };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];

  if (!width || !height) return { ok: false, reason: '尺寸为 0' };

  /* 颜色类型：6 = RGBA（带透明通道），2 = RGB（不带） */
  return { ok: true, width, height, colorType, hasAlpha: colorType === 6 };
}

/* ---------------------------------------------------------------------------
 * 二、主流程
 * ------------------------------------------------------------------------- */
console.log('亏了 · tabBar 图标体检');
console.log('');

/* ---- app.json 存在吗 ---- */
if (!fs.existsSync(APP_JSON)) {
  console.log('  ✗ 找不到 app.json');
  process.exit(1);
}

/* ---- app.json 是合法 JSON 吗 ---- */
let app;
try {
  app = JSON.parse(fs.readFileSync(APP_JSON, 'utf8'));
} catch (e) {
  console.log('  ✗ app.json 解析失败：' + e.message);
  process.exit(1);
}

/* ---- tabBar 结构 ---- */
const tabBar = app.tabBar;
if (!tabBar || !Array.isArray(tabBar.list) || !tabBar.list.length) {
  console.log('  ✗ app.json 里没有 tabBar.list');
  process.exit(1);
}

/* ---- 配色口径 ---- */
if (tabBar.color !== EXPECT_COLOR) {
  fail(`tabBar.color 应该是 ${EXPECT_COLOR}，实际是 ${tabBar.color}`);
}
if (tabBar.selectedColor !== EXPECT_SELECTED_COLOR) {
  fail(`tabBar.selectedColor 应该是 ${EXPECT_SELECTED_COLOR}，实际是 ${tabBar.selectedColor}`);
}

/* ---- 每个 tab ---- */
console.log('  检查每个 tab 的图标：');
tabBar.list.forEach((item) => {
  const label = item.text || item.pagePath;

  if (!item.iconPath) {
    fail(`${label} —— 缺 iconPath（tab 栏会没图标）`);
    return;
  }
  if (!item.selectedIconPath) {
    fail(`${label} —— 缺 selectedIconPath（选中态没图标）`);
    return;
  }

  [item.iconPath, item.selectedIconPath].forEach((rel) => {
    const file = path.join(MP_DIR, rel);
    if (!fs.existsSync(file)) {
      fail(`${label} —— 文件不存在：${rel}`);
      return;
    }
    const info = inspectPng(file);
    if (!info.ok) {
      fail(`${label} —— ${rel} 不是有效 PNG：${info.reason}`);
      return;
    }
    if (!info.hasAlpha) {
      fail(`${label} —— ${rel} 没有透明通道（颜色类型 ${info.colorType}），`
        + 'tab 栏会显示成白底方块。重新跑 node tools/build-tab-icons.js');
      return;
    }
    console.log(`    ✓ ${rel}  (${info.width}×${info.height}, RGBA)`);
  });
});

/* ---- 有没有多余的图标文件（改了 tab 列表但旧文件还留着）---- */
if (fs.existsSync(TAB_DIR)) {
  const used = new Set();
  tabBar.list.forEach((item) => {
    if (item.iconPath) used.add(path.basename(item.iconPath));
    if (item.selectedIconPath) used.add(path.basename(item.selectedIconPath));
  });
  const orphan = fs.readdirSync(TAB_DIR).filter(f => f.endsWith('.png') && !used.has(f));
  if (orphan.length) {
    console.log('');
    console.log('  ⚠ 这些图标文件没被 app.json 引用（可以删掉）：');
    orphan.forEach(f => console.log('    · ' + f));
  }
}

console.log('');
if (problems) {
  console.log(`✗ 发现 ${problems} 个问题。`);
  process.exit(1);
} else {
  console.log('✅ tabBar 图标全部正常。');
}
