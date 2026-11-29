/**
 * 亏了 · 工具 · 打印 demo 里某个页面的源码
 * ---------------------------------------------------------------------------
 * 【用法】
 *   node tools/demo-page.js flagMenu
 *   node tools/demo-page.js checkinLogItem 200
 *
 * 【为什么需要这个工具】
 *   demo 的页面函数体很长（有的上千行），
 *   一次性读进上下文会把无关内容也带进来。
 *   —— 这个工具只吐出【某一个页面函数】的源码，
 *      方便逐页对照转换。
 */
const fs = require('fs');
const path = require('path');

const DEMO_JS = path.resolve(__dirname, '../../..', 'demo/js');

function readAll() {
  const files = ['avatars.js', 'data.js', 'state.js', 'info.js', 'pages.js', 'app.js'];
  return files.map(function (f) {
    const p = path.join(DEMO_JS, f);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  }).join('\n');
}

const name = process.argv[2];
if (!name) {
  console.error('用法: node tools/demo-page.js <页面名> [长度上限]');
  process.exit(1);
}

const src = readAll();
const marker = 'PAGES.' + name + ' =';
const i = src.indexOf(marker);
if (i < 0) {
  console.error('没找到 PAGES.' + name);
  process.exit(1);
}

/* 从 marker 一直读到下一个顶层 "PAGES.xxx =" 或文件尾 */
const rest = src.slice(i);
const nextIdx = (function () {
  const m = /\nPAGES\.[A-Za-z0-9_]+\s*=/g;
  m.exec(rest);
  const n = m.exec(rest);
  return n ? n.index : rest.length;
})();

const limit = Number(process.argv[3]) || 0;
let body = rest.slice(0, nextIdx);
if (limit > 0 && body.length > limit) body = body.slice(0, limit) + '\n…（截断）';
process.stdout.write(body);
