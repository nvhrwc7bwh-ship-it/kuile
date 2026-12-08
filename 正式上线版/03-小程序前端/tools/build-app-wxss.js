'use strict';
/* ============================================================================
 * 亏了 · app.wxss 组装脚本
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   app.wxss 是小程序唯一的全局样式入口，它的内容必须是「拼出来」的，
 *   不能手写 —— 手写就会出现「改了一处、忘了另一处」的老问题。
 *   这个脚本把两份源文件按固定顺序拼起来：
 *     ① styles/tokens.wxss  —— demo 视觉（由 build-wxss.js 从 demo/css/app.css 转换）
 *     ② styles/adapter.wxss —— 小程序专属适配（安全区 / 固定底栏 / 遮罩 / 旧类名兼容）
 *
 * 【顺序为什么重要】
 *   适配层放在后面 —— 同名类以适配层为准。
 *   这样 demo 的样式能直接用，老页面的类名也不会失效。
 *
 * 【怎么用】
 *   node tools/build-app-wxss.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const SOURCES = [
  { file: 'styles/tokens.wxss', label: '设计令牌与共享组件（来自 demo/css/app.css）' },
  { file: 'styles/adapter.wxss', label: '小程序适配层（安全区 / 固定底栏 / 遮罩 / 旧类名兼容）' },
  { file: 'styles/theme-yellow.wxss', label: '暖黄主题覆盖（.theme-yellow）' },
];
const OUT = path.join(MP_DIR, 'app.wxss');

/* ⚠️ 每一段注释都必须【自成一体】——
 *    头部注释、每个源文件的小注释、尾部注释，都要各自闭合。
 *    如果头部不闭合、中间插入正文、最后才闭合，
 *    那么中间的正文会被整段卷进注释里，样式全部失效。
 * ---------------------------------------------------------------------------
 * 这里用数组而不是多行字符串，是为了保证每行都以星号加空格开头，
 * 不然 WXSS 解析器会看到裸露的星号报 unexpected token。 */
const HEAD = [
  '/* ============================================================================',
  ' * 亏了 · 全局样式',
  ' * ---------------------------------------------------------------------------',
  ' * 【自动生成，请勿手改】',
  ' *   要改样式，改下面列出的源文件，然后重新跑：',
  ' *     node tools/build-wxss.js      ← 重新生成 tokens.wxss（从 demo 转换）',
  ' *     node tools/build-app-wxss.js  ← 重新生成 app.wxss（拼接）',
  ' *   或者一次跑完：',
  ' *     npm run build:styles',
  ' *',
  ' * 【来源与顺序】',
  ' *   ① tokens  —— demo 视觉，放前面',
  ' *   ② adapter —— 小程序适配，放后面（同名类以适配层为准）',
  ' *   ③ theme-yellow —— 配色切换：暖黄覆盖层',
  ' * ============================================================================ */',
];

const TAIL = [
  '/* ============================================================================',
  ' * 【颜色速查】（来自 demo 设计系统）',
  ' *   品牌橙 #FF6B00   背景米 #FAF7F4   文字深 #1C1613   文字灰 #857A6F',
  ' *   成功绿 #0FBE7E   失败红 #F0413E   见证紫 #8B5CF6   信息蓝 #3B82F6',
  ' * ============================================================================ */',
  '',
];

function main() {
  const parts = [];
  parts.push(HEAD.join('\n'));

  SOURCES.forEach((src, i) => {
    const p = path.join(MP_DIR, src.file);
    if (!fs.existsSync(p)) {
      console.error('✗ 找不到源文件：' + src.file);
      process.exit(1);
    }
    let body = fs.readFileSync(p, 'utf8');
    // 去掉 UTF-8 BOM（PowerShell/部分编辑器会写入），否则头部注释剥离失败，
    // 中间残留 \uFEFF 会导致微信开发者工具报 WXSS 编译错误。
    if (body.charCodeAt(0) === 0xFEFF) body = body.slice(1);
    // 去掉源文件自己的文件头注释（避免双层头）
    body = body.replace(/^\/\*[\s\S]*?\*\/\s*/, '');

    parts.push('');
    parts.push('/* ============================================================================');
    parts.push(' * ' + src.label);
    parts.push(' * 来源：' + src.file);
    parts.push(' * ============================================================================ */');
    parts.push(body.trim());
    parts.push('');
  });

  parts.push(TAIL.join('\n'));

  const out = parts.join('\n');
  fs.writeFileSync(OUT, out, 'utf8');

  console.log('✅ 已生成 app.wxss');
  console.log('   拼接了 ' + SOURCES.length + ' 份源文件，' + (out.length / 1024).toFixed(1) + ' KB');
  SOURCES.forEach(s => {
    const size = (fs.statSync(path.join(MP_DIR, s.file)).size / 1024).toFixed(1);
    console.log('   · ' + s.file + '  (' + size + ' KB)');
  });
}

main();
