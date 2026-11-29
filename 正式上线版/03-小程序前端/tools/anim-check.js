/* ============================================================================
 * 动画验证页
 * ---------------------------------------------------------------------------
 * 【用途】
 *   专门验证 @keyframes 在小程序样式（app.wxss）里是否真的生效。
 *   背景：之前构建脚本把「帧选择器」当成了动画名，
 *   生成出 `@keyframes 0% {...}` —— WXSS 编译直接报错，
 *   而且即使不报错，animation 引用的动画名也不存在，动画会静默失效。
 *   这个页面把两种情况并排渲染，肉眼就能看出对错。
 *
 * 【怎么看】
 *   · 「正确」区：数字会弹一下（scale 变化）
 *   · 「错误」区：数字完全不动 —— 这就是没定义动画名的样子
 * ========================================================================== */
const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const appWxss = fs.readFileSync(path.join(MP_DIR, 'app.wxss'), 'utf8');

/* rpx → px（375pt 视口） */
const css = appWxss.replace(/(-?[\d.]+)rpx/g, (m, n) => {
  const v = parseFloat(n) / 2;
  return (Math.round(v * 100) / 100) + 'px';
}).replace(/(^|[\s>+~])(view|text|image|button)(?=[\s>+~:.]|$)/g, '$1$2');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>动画验证 · 亏了</title>
<style>
  body {
    margin: 0; padding: 32px 16px;
    background: #E9E6E1;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  }
  .wrap { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 20px; color: #1C1613; margin: 0 0 4px; }
  .sub { font-size: 13px; color: #857A6F; margin: 0 0 24px; }
  .card {
    background: #fff; border-radius: 16px; padding: 24px;
    margin-bottom: 20px; box-shadow: 0 4px 16px rgba(74,52,32,.08);
  }
  .card h2 { font-size: 16px; margin: 0 0 4px; color: #1C1613; }
  .card p { font-size: 13px; color: #857A6F; margin: 0 0 20px; line-height: 1.6; }
  .row { display: flex; align-items: center; gap: 16px; }
  .demo {
    width: 56px; height: 56px; border-radius: 50%;
    background: #FF6B00; color: #fff;
    display: flex; align-items: center; justify-content: center;
    font-size: 20px; font-weight: 700;
  }
  .tag {
    font-size: 12px; padding: 4px 10px; border-radius: 99px;
    font-weight: 600;
  }
  .tag-ok { background: #E3F9F0; color: #3F7A58; }
  .tag-bad { background: #FFECEC; color: #B03B40; }
  .pulse {
    width: 12px; height: 12px; border-radius: 50%;
    background: #0FBE7E;
  }
  /* 故意写一个不存在的动画名 —— 用来对照 */
  .broken-demo {
    width: 56px; height: 56px; border-radius: 50%;
    background: #B3A79A; color: #fff;
    display: flex; align-items: center; justify-content: center;
    font-size: 20px; font-weight: 700;
    animation: totallyMissingAnim .42s infinite;
  }
  .note {
    font-size: 12px; color: #857A6F; margin-top: 16px;
    padding: 12px; background: #FDFAF7; border-radius: 8px; line-height: 1.7;
  }
${css}
</style>
</head>
<body>
<div class="wrap">
  <h1>动画验证</h1>
  <p class="sub">检查 app.wxss 里的 @keyframes 是否结构正确、引用是否对得上</p>

  <div class="card">
    <h2>① feedNumPop <span class="tag tag-ok">应该有动画</span></h2>
    <p>点赞数字弹一下（0% → 40% 放大到 1.22 → 100% 复原）</p>
    <div class="row">
      <div class="feed-like pop">
        <text style="display:inline-block;animation:feedNumPop .42s cubic-bezier(.34,1.56,.64,1);">+1</text>
      </div>
      <div class="pulse" style="width:12px;height:12px;border-radius:50%;background:#0FBE7E;animation:pulse 2s infinite;"></div>
    </div>
    <div class="note">
      如果上面的数字在循环放大缩小 → 动画生效。<br>
      如果右边的绿点有呼吸效果 → pulse 也生效。
    </div>
  </div>

  <div class="card">
    <h2>② 故意用不存在的动画名 <span class="tag tag-bad">对照组</span></h2>
    <p>这个动画名在 app.wxss 里没有定义 —— 它会完全不动，这就是「静默失效」的样子</p>
    <div class="row">
      <div class="broken-demo">×</div>
    </div>
    <div class="note">
      CSS 里「引用一个不存在的动画」是合法的，不会报错也不会警告 ——
      只能靠 tools/check-wxss.js 的「动画引用了但没有定义」这条检查发现。
    </div>
  </div>
</div>
</body>
</html>`;

const out = path.join(MP_DIR, 'preview', 'anim-check.html');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html, 'utf8');
console.log('✅ 已生成 preview/anim-check.html');
