'use strict';
/* ============================================================================
 * 本地预览服务器（开发用）：node tools/serve.js [port]
 * ---------------------------------------------------------------------------
 * 【⚠️ 2026-12-05 修复：预览里的图片全是裂图】
 * ---------------------------------------------------------------------------
 * 【症状】
 *   预览页（preview/*.html）里所有图片都不显示 —— 比如见证席面板的
 *   物证照片行，只能看到四个虚线空位，看不到照片。
 *
 * 【根因：两边的根目录对不上】
 *   · serve.js 的静态根 = 03-小程序前端（= __dirname/..）
 *   · 但 preview.js 生成的 HTML 里写了 <base href="../../../">
 *     —— 指向的是【仓库根】（正式上线版/03-小程序前端 → 上三级）
 *   · 而 mock 里的图片路径是 'demo/assets/…' —— 那是【仓库根】下的相对路径
 *
 *   于是浏览器拿着 <base> 去解析 'demo/assets/checkin/ck10.jpg'，
 *   请求的是 /demo/assets/… ，但服务器的静态根是 03-小程序前端，
 *   底下根本没有 demo/ 目录 → 404 → 裂图。
 *
 *   —— 注意：这条跟「照片看不见」那个 bug 是【两回事】：
 *      见证席面板照片看不见，根因是 .tr-cell 没有高度（aspect-ratio 被删了）；
 *      这里修的是「连图都加载不出来」。
 *      两个都修了，才能真正看到照片。
 *
 * 【解法】
 *   静态根往上抬一级 —— 改成【仓库根】（正式上线版的上一级）。
 *   这样：
 *     · /preview/witness.html        → 03-小程序前端/preview/…  ✅
 *     · /demo/assets/checkin/ck10.jpg → 仓库根/demo/assets/…      ✅
 *   —— 两个都在新根下面，路径自然就对上了。
 *
 *   ⚠️ 同时保留「向上找 03-小程序前端」的能力：
 *      万一有人把仓库结构调了，这里会先试新根、再试老根。
 * ========================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');

/* 仓库根 = 正式上线版 的上一级
   （正式上线版/03-小程序前端 → 正式上线版 → 仓库根） */
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
/* 老根（兜底） */
const OLD_ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.argv[2]) || 8913;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/* 依次尝试这些根，谁先命中用谁 */
const ROOTS = [REPO_ROOT, OLD_ROOT];

http.createServer(function (req, res) {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/preview/square.html';

  /* 依次尝试各个根 */
  let i = 0;
  function tryNext() {
    if (i >= ROOTS.length) {
      res.writeHead(404);
      res.end('Not found: ' + p);
      return;
    }
    const root = ROOTS[i++];
    const file = path.join(root, p);
    fs.readFile(file, function (err, data) {
      if (err) return tryNext();
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  }
  tryNext();
}).listen(PORT, function () {
  console.log('预览服务器已启动: http://localhost:' + PORT);
  console.log('静态根: ' + REPO_ROOT);
});
