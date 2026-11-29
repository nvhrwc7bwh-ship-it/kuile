'use strict';
/* ============================================================================
 * 亏了 · demo CSS → 小程序 WXSS 转换器
 * ---------------------------------------------------------------------------
 * 【为什么需要这个脚本】
 *   demo/css/app.css 是给【浏览器】写的，里面有一堆小程序不支持的语法：
 *     · `*{...}`            通配选择器 —— WXSS 直接报 unexpected token '*'
 *     · `html,body{...}`    小程序没有 html/body 标签
 *     · `inset:0`           小程序不支持 inset 简写
 *     · `filter:`           小程序不支持 filter
 *     · `::placeholder`     小程序要用 placeholder-class
 *     · `[disabled]`        属性选择器小程序支持有限
 *     · `:hover` / `:focus` 小程序只支持 :active
 *     · `svg` 元素选择器    小程序没有 svg 标签
 *     · `color-mix()`       小程序不支持
 *     · `var(--xxx)`        小程序不支持 CSS 变量
 *   所以不能直接搬，必须逐条转换。
 *
 * 【转换步骤】
 *   1. 解析 CSS（支持 @media / @keyframes 嵌套）
 *   2. 从 :root 抽出所有 CSS 变量，递归展开成字面值
 *   3. 预计算 color-mix()
 *   4. px → rpx（1px = 2rpx）
 *   5. 删掉小程序不支持的声明与选择器
 *   6. 按「组件家族」白名单筛选（只留小程序真正要用的组件）
 *   7. 输出 styles/tokens.wxss
 *
 * 【怎么用】
 *   node tools/build-wxss.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const REPO_DIR = path.resolve(__dirname, '../../..');
const DEMO_CSS = path.join(REPO_DIR, 'demo/css/app.css');
const DEMO_JS_DIR = path.join(REPO_DIR, 'demo/js');
const OUT_FILE = path.join(MP_DIR, 'styles/tokens.wxss');

/* ============================================================================
 * 一之二、块级 / 行级 语义对齐（第二阶段新增）
 * ---------------------------------------------------------------------------
 * 【问题】
 *   demo 的 HTML 里，「标题」和「副标题」是两个 <div>：
 *     <div class="row-main">
 *       <div class="row-title">苏晓</div>
 *       <div class="row-sub">信用 92 · 成立率 96%</div>
 *     </div>
 *   两个 div 是【块级】—— 各占一行，上下排列。
 *
 *   小程序里我们写的是 <text>：
 *     <view class="row-main">
 *       <text class="row-title">苏晓</text>
 *       <text class="row-sub">信用 92 · 成立率 96%</text>
 *     </view>
 *   <text> 是【行内】的 —— 于是两行文字挤在同一行上，
 *   看起来像「文字重叠」。
 *
 *   而且这类问题【不报错】、【不影响功能】，只是「看着不对」——
 *   是最难自己发现的一类 bug。
 *
 * 【解法】
 *   扫描 demo 的 JS 源码，看每个类名是用在 <div> 上还是 <span> 上：
 *     · 用在 <div> 上  → 块级 → 小程序里必须 display:block
 *     · 用在 <span> 上 → 行内 → 保持不动
 *     · 两边都用       → 按行内处理（块级更安全，行级更贴合原意）
 *   然后给「demo 里是 div、且 CSS 里没显式写 display」的类补一条 display:block。
 *
 *   为什么不用 WXML 里改标签？
 *   因为 <text> 和 <view> 的语义差别不只是排版：
 *   <text> 可以嵌在 <text> 里、可以在里面放 <image>（配合 inline）…
 *   改标签会牵连一堆别的地方。
 *   而在样式层补 display:block，只影响「这一个类是不是块级」，
 *   跟 demo 的语义完全一致 —— 这才是「demo CSS 是唯一真相来源」的正确做法。
 *
 * ⚠️ 为什么 Flex 子项不受影响？
 *   Flex 容器的子项会被【blockify】（不管自己写的 display 是什么，
 *   计算值都会变成 block）。所以父级是 flex 的那些类
 *   （比如 .section-head 里的 .section-title）补不补 display:block 都一样，
 *   补了也不会出事。
 * ========================================================================== */
function scanDemoTagUsage() {
  const blockClasses = new Set();
  const inlineClasses = new Set();

  let files = [];
  try {
    files = fs.readdirSync(DEMO_JS_DIR).filter(f => f.endsWith('.js'));
  } catch (e) {
    console.log('⚠️  找不到 demo/js 目录 —— 跳过「块级语义对齐」');
    return { blockClasses, inlineClasses };
  }

  files.forEach(function (f) {
    const src = fs.readFileSync(path.join(DEMO_JS_DIR, f), 'utf8');
    /* 只抓【静态 class】—— 含 {{ }} 的是动态拼接，跳过 */
    const re = /<(div|span|p|b|strong|em|i)\s+class="([^"]*)"/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const tag = m[1];
      const isBlock = (tag === 'div' || tag === 'p');
      m[2].split(/\s+/).forEach(function (c) {
        if (!c || c.indexOf('{') >= 0) return;
        if (isBlock) blockClasses.add(c);
        else inlineClasses.add(c);
      });
    }
  });

  return { blockClasses, inlineClasses };
}

/* ============================================================================
 * 一、组件家族白名单
 * ---------------------------------------------------------------------------
 * 【匹配规则】
 *   一条规则里，只要【某个复合选择器的第一个类名】命中下面的家族，
 *   这条规则就保留。
 *   例：家族里有 `row`，那么 `.row`、`.row .row-main` 全部保留；
 *       而 `.row-acts` 也保留 —— 见下面的「前缀族」。
 *
 * 【前缀族】
 *   带 * 结尾的家族按【前缀】匹配，用于把 demo 的一整套子组件一次带走：
 *     row*     → .row .row-main .row-sub .row-title .row-icon .row-arrow ...
 *     section* → .section .section-head .section-title .section-sub
 *
 * 【两遍扫描】
 *   第一遍：家族命中，收集「后代位置」的类名
 *   第二遍：把第一遍收集到的后代类名也纳入
 *   例：`.tile .t-v` 里的 `.t-v` 是 `.tile` 的子元素，靠第二遍带进来。
 * ========================================================================== */
const FAMILIES = [
  /* ---- 空态 ---- */
  'empty-hero', 'empty-ico', 'empty-t', 'empty-s', 'empty-hint',
  /* ---- 卡片 / 列表 / 区块（含子组件） ---- */
  'card', 'list', 'section*',
  /* ---- 按钮 / 标签 ---- */
  'btn*', 'tag*',
  /* ---- 头像 ---- */
  'avatar*', 'stack',
  /* ---- 列表行（含子组件） ---- */
  'row*',
  /* ---- 表单 ---- */
  'field*', 'input', 'textarea', 'select', 'note-input', 'note-foot', 'note-count',
  /* ---- 分段 / 选项 / 开关 / 勾选 ---- */
  'seg*', 'opt-grid', 'opt-card', 'switch*', 'check*',
  /* ---- 进度 ---- */
  'bar*', 'ring*', 'tiles*', 'tile*',
  /* ---- 说明点 ---- */
  'info-dot*',
  /* ---- 主视觉 ---- */
  'hero*', 'status-pill*',
  /* ---- 浮层 ---- */
  'sheet*', 'dialog*', 'toast',
  /* ---- 内容卡（demo 的信息流卡片） ---- */
  'feed-card', 'feed-head', 'feed-title', 'feed-body', 'feed-meta*',
  'feed-actions', 'feed-cover*', 'feed-foot', 'feed-prog*', 'feed-strip',
  'feed-like', 'feed-join', 'feed-weight', 'feed-name', 'feed-rc',
  /* ---- 第二阶段新增：广场信息流的补充类 ----
   * ⚠️ 这些类在 demo/css/app.css 里是【独立定义】的（不是某个家族的后代），
   *    白名单不列出来就整组丢失 —— 卡片就没有作者名、押金角标、起始→目标体重。
   *    · fcv-name       封面左上角作者名
   *    · feed-followed  「已关注」角标
   *    · fml-*          起始体重 → 目标体重那一行
   *    · feed-sup       监督按钮（眼睛图标 + 数字）
   *    · feed-msg       留言按钮（当前 demo 已从广场卡移除，保留以防回滚）
   *    · feed-grid      双列瀑布流容器
   *    · recruit-strip / rs-*  「招募中」视图的横条
   */
  'feed-grid', 'fcv-name', 'feed-followed', 'fml*',
  'feed-sup', 'feed-msg',
  'recruit-strip', 'rs*',
  /* ---- 首页 · 筹备期 ---- */
  'prep-hero*', 'prep-clock-block', 'prep-recruit*', 'prep-timer*',
  'prep-badge', 'prep-act-h', 'prep-bar-row', 'prep-bar-note',
  /* ---- 小程序与 demo 同名的零散类（状态修饰 / 状态色） ---- */
  'block', 'ghost', 'on', 'off', 'ok', 'pass', 'bad', 'cheat', 'doubt',
  'unread', 'empty', 'step', 'k', 'v', 'msg*', 'quorum', 'nav-btn*',
  'notif-dot', 'notif-list', 'notif-title',

  /* ==================================================================
   * 第二阶段新增（Phase 2）—— 其余页面对齐 demo
   * ==================================================================
   * 【原则】
   *   这些类【全部】来自 demo/css/app.css，本文件只做「转换」，
   *   不重新发明样式。demo CSS 是唯一真相来源。
   *   如果这里出现了一个 demo 里没有的类名，那就是抄错了 ——
   *   check-styles.js 会把「WXML 用了但没有样式」的类报出来。
   *
   * 【前缀族的安全规则】
   *   家族条目 `foo*` 只匹配 `.foo` 和 `.foo-xxx`，
   *   【不】匹配 `.foobar`（否则 .tags 会把 .tag 家族拖下水）。
   *   改匹配规则见 makeMatcher()。
   * ================================================================== */

  /* ---- 立 Flag 分步向导（wiz-*） ---- */
  'wiz-steps', 'wiz-step', 'wiz-dot', 'wiz-bar',
  'wiz-lead', 'wiz-lead-1line', 'wl-t', 'wl-1line',
  'wiz-2col', 'wiz-cta',
  /* ---- 押金档位（dep-*）---- */
  'dep-grid', 'dep-pick', 'dep-v', 'dep-s', 'dep-radio',
  /* ---- 「失败你会损失」卡（vault / v-系列）---- */
  'vault', 'vault-center', 'zero-vault',
  'v-amount', 'v-sub', 'v-no', 'v-line', 'v-kv', 'v-k', 'v-v',
  'v-invite', 'v-invite-t', 'v-invite-d', 'v-qr', 'v-qr-img', 'v-qr-cap', 'v-foot',
  /* ---- 打卡页（ci-*）---- */
  'ci-hero', 'ci-hero-tag', 'ci-hero-word',
  'ci-shot*',
  'ci-guide', 'ci-guide-row', 'ci-guide-ico', 'ci-guide-t', 'ci-guide-s',
  /* ---- 补充照片 / 生活照（ex-*）---- */
  'ex-grid', 'ex-cell', 'ex-badge', 'ex-del', 'ex-set', 'ex-add',
  /* ---- 打卡日历（cal-*）---- */
  'cal', 'cal-h', 'cal-d', 'cal-legend', 'cal-fold-btn', 'cal-brk',
  'cal-lite', 'cal-dot-mark',
  /* ---- 见证席判定（wf-*）---- */
  'wf-head', 'wf-goal', 'wf-steps', 'wf-step', 'wf-step-dot',
  'wf-step-name', 'wf-step-day', 'wf-step-flag',
  'wf-act', 'wf-act-head', 'wf-act-t', 'wf-act-s', 'wf-act-timer',
  'wf-shots', 'wf-summary', 'wf-sum', 'wf-sum-v', 'wf-sum-l',
  /* ---- 判定三选一（verdict-*）---- */
  'verdict-list', 'verdict-opt', 'verdict-ico', 'verdict-t', 'verdict-d',
  /* ---- 目标详情（fd / st / tl / act / mr / brk / today 系列）---- */
  'fd-title', 'fd-mine-id', 'fd-cancel', 'fd-cancel-hint', 'fd-sup', 'fd-sup-n',
  'st-banner', 'st-ico', 'st-main', 'st-t', 'st-d', 'st-r',
  'tl', 'tl-dot', 'tl-body', 'tl-t', 'tl-d', 'tl-tap', 'timeline',
  'act', 'act-ico', 'act-q', 'act-row', 'act-txt', 'act-time',
  'mr-tag', 'mr-text', 'mr-time',
  'brk-card', 'brk-msg',
  'today-row',
  /* ---- 目标详情 · 照片行（tr-*）与照片条（ps-*）----
   * ⚠️ 这两组是 demo 里【独立定义】的组件（不是某个家族的后代），
   *    白名单不列出来就整组丢失 —— 头像/缩略图全都没有尺寸。 */
  'tr-cell', 'tr-d', 'tr-empty',
  'ev-note',
  'photo-strip', 'ps-cell', 'ps-d', 'fs-badge',
  'ex-gallery', 'eg-cell', 'eg-badge',
  'prep-back', 'prep-back-t', 'prep-back-d',
  /* ---- 折叠区（fold-*）---- */
  'fold', 'fold-btn', 'fold-body', 'fold-inner',
  /* ---- 广场筛选（fp / sq / chips / chip / filter-panel）---- */
  'filter-panel', 'fp-sec', 'fp-t', 'fp-sub', 'fp-foot', 'fp-clear', 'fp-cta',
  'fp-badge', 'sq-seg', 'sq-filterbar', 'sq-filterbar-x', 'recruit-list',
  'chips', 'chip',
  /* ---- 「我的」/「Ta 的主页」（me / credit 系列）---- */
  'me-card', 'me-top', 'me-ava', 'me-ava-cam', 'me-info', 'me-name',
  'me-id', 'me-sub', 'me-bio', 'me-stats', 'me-stat', 'me-stat-l',
  /* ⚠️ .me-stat-v 之前漏了 —— demo 里它是 .me-stat 的【子元素】样式，
   *   但 demo 写的是独立规则 `.me-stat-v{...}`（不是后代选择器），
   *   所以「靠第一遍家族命中带出后代类名」这条路走不通，必须单独列出来。
   *   漏了的表现是：三个大数字没有字号，挤成一行小字。 */
  'me-stat-v',
  'me-follow',
  'credit-panel', 'credit-v', 'credit-v-tier', 'credit-lv', 'credit-scale',
  /* ---- 通知（notif-*）---- */
  'notif-seg', 'notif-row', 'notif-ico', 'notif-main', 'notif-line',
  'notif-body', 'notif-ts', 'notif-acts', 'notif-act',
  /* ---- 记录卡（rc-*）---- */
  'rc-poster', 'rc-badge', 'rc-kicker', 'rc-title', 'rc-sub',
  'rc-proud', 'rc-proud-row', 'rc-counts', 'rc-count', 'rc-brand',
  /* ⚠️ 【Phase 2 修复】receipt-* 这一族之前【漏了】——
   *   记录卡的海报主体（.receipt）虽然在白名单里，
   *   但它的子元素（.receipt-head / .receipt-body / .receipt-weight /
   *   .receipt-stat / .receipt-foot / .receipt-quote）不是任何家族的后代，
   *   没列出来就整组丢失 —— 表现是「记录卡只有一张白底板，什么都没有」。
   *   —— 现在把这一族全部补齐（demo 里是独立定义的组件）。 */
  'receipt', 'receipt-head', 'receipt-body', 'receipt-weight',
  'receipt-stats', 'receipt-stat', 'receipt-foot', 'receipt-quote',
  'w-from', 'w-arrow', 'w-to', 'w-unit',
  'rs-v', 'rs-l',
  'rpp-k', 'rpp-v', 'rpp-d',
  'rcb-dog', 'rcb-word', 'rcb-name', 'rcb-sep', 'rcb-slogan',
  'rcc-ico', 'rcc-v', 'rcc-l',
  /* ---- 左滑删除（swipe-*）----
   * ⚠️ 通知条目要支持左滑删除（demo: R2.30⑥）。
   *   结构：.swipe（定位容器，裁掉滑出去的部分）
   *         .swipe-del（底层删除按钮，红色，靠右）
   *         .swipe-content（上层内容，可以左右拖）
   *   小程序没有「按住拖动」的原生手势，用 touch 事件自己实现，
   *   所以这三个类必须进白名单，否则通知行的位移没有依据。 */
  'swipe', 'swipe-del', 'swipe-content',
  /* ---- 主力数字（lead / metric 系列）---- */
  'lead', 'lead-range', 'lead-sub', 'l-v', 'l-u', 'l-arrow',
  'metric', 'metrics', 'metric-tap', 'm-v', 'm-l',
  /* ---- 留言轮播（mt-*）---- */
  'mt-track', 'mt-item', 'mt-ico', 'mt-name', 'mt-text', 'mt-count',
  /* ---- 导航栏（nav 系列）---- */
  'nav', 'nav-row', 'nav-back', 'nav-title', 'nav-actions',
  'nav-id', 'nav-id-slot', 'nav-id-name', 'nav-id-sep',
  'nav-tier', 'nav-tier-slot', 'nav-tier-dep', 'nav-tier-t',
  /* ---- 底部固定操作条（sticky-cta）---- */
  'sticky-cta',
  /* ---- 通用小工具类 ---- */
  'muted', 'tiny', 'center', 'mt', 'sm', 'xs', 'lg', 'big',
  'flat', 'sparse', 'tap', 'box', 'req',
  /* ---- demo 的 <b> / <strong> / <em> 统一映射成 .em-b ---- */
  'em-b',
  'brand', 'sky', 'rose', 'mint', 'amber', 'coral', 'violet',
  'loss', 'gain', 'good', 'bad', 'warn', 'danger', 'dead', 'done', 'now',
  'c2', 'c4', 'cols3', 'divider', 'mini',
  'screen-scroll', 'icon-only',
  'cancel-link', 'guest-link',

  /* ==================================================================
   * 第三阶段新增（Phase 3）—— 入口页（启动页 / 登录页）
   * ==================================================================
   * 【为什么现在才加】
   *   启动页和登录页是 demo 的第 1、2 页，一直没被列进白名单 ——
   *   所以 tokens.wxss 里根本没有 .splash / .sp-* / .login-* 这些类，
   *   页面即使写出来也是「无样式的裸元素」。
   *
   * 【登录页为什么不能用 .seg 复用】
   *   demo 的 .login-tabs 是【药丸分段控件】：
   *     · 圆角 999px（不是 .seg 的 12px）
   *     · 选中态是【品牌橙底白字】（.seg 是白底黑字）
   *     · 有个 .seg-thumb 指示块靠 transform 定位
   *   跟 .seg 差别太大，所以单独成一族。
   * ================================================================== */
  /* ---- 启动页（splash / sp-*）---- */
  'splash', 'sp-logo', 'sp-q', 'sp-s', 'sp-btn', 'sp-foot',
  /* ---- 登录页（login-* / lh-* / ld-*）---- */
  'login-page', 'login-deco', 'ld-arc',
  'login-top', 'lh-dog', 'lh-logo',
  'login-tabs', 'seg-thumb',
  'login-card', 'login-panes', 'login-pane',
  'login-check', 'code-row', 'code-btn',
  'login-foot', 'login-sheet',
  /* ---- 可点击的文字（demo 的 .tap-val：虚线下划线）----
   * ⚠️ demo 里到处都在用（协议链接、ID号、数字…），
   *    但它一直是【独立定义】的规则，不属于任何家族 ——
   *    白名单不列出来就整组丢失，那些文字就没有虚线下划线了。 */
  'tap-val',

  /* ==================================================================
   * 第四阶段新增（Phase 4）—— Flag 生命周期 / 详情 / 治理三类页面
   * ==================================================================
   * 【原则】
   *   仍然是「demo CSS 是唯一真相来源」——
   *   这里列出来的每一个类名，都能在 demo/css/app.css 里找到对应规则。
   *   如果这里出现了一个 demo 里没有的类名，check-styles.js 会报出来。
   * ================================================================== */

  /* ---- 记录卡（feed-weight / fw 系列）----
   * demo 的 .feed-weight 里那三个格子：
   *   .fw-cur / .fw-v / .fw-u  当前体重
   *   .fw-side / .fw-l / .fw-d  距目标
   *   .fw-prog / .fw-prog-l    进度条 + 天数
   * 这组在 demo 里是独立定义的，必须单列。 */
  'fw-cur', 'fw-v', 'fw-u', 'fw-side', 'fw-l', 'fw-d', 'fw-prog', 'fw-prog-l',
  'ff-l', 'ff-r', 'feed-cancel',

  /* ---- 打卡详情（chk / ev / wa-req 系列）----
   * .chk      打卡详情页的「物证齐全」清单行
   * .ev-*    打卡物证区（照片 / 体重读数 / 判定标记）
   * .wa-req-* 体重秤要求的清单（demo 的「体重秤」那块） */
  'chk',
  'ev-badge', 'ev-miss', 'ev-photo', 'ev-verdict-ico', 'ev-wm',
  'wa-req', 'wa-req-bar', 'wa-req-count', 'wa-req-foot', 'wa-req-no',
  'wa-req-sub', 'wa-req-tag', 'wa-req-title', 'wa-req-top', 'wa-req-yes',

  /* ---- 申诉进度（ap-step 系列）----
   * demo 的申诉审核进度条：.ap-steps / .ap-step
   * ⚠️ 注意：demo 里 .ap-* 只有 steps/step 这一族是真的，
   *    「客服 / 申诉」页本身用的是别的一套类名。 */
  'ap-steps', 'ap-step',

  /* ---- 立据凭证（voucher）----
   * ⚠️ voucher 这一族在 demo 里是【嵌套写法】：
   *     .voucher .v-no{...}   ← 父选择器带后代
   *     .voucher .v-kv{...}
   *   demo 里子规则写成了后代选择器，所以「靠家族带出后代类名」这条路走不通，
   *   必须把 v-no / v-line / v-kv / v-k / v-v / v-invite / v-qr / v-foot
   *   全部单独列出来。 */
  'voucher', 'v-no', 'v-line', 'v-kv', 'v-k', 'v-v',
  'v-invite', 'v-invite-t', 'v-invite-d',
  'v-qr', 'v-qr-img', 'v-qr-cap', 'v-foot',
  'created-hero', 'created-hero-t', 'created-hero-s',
];

/* 小程序 WXML 里直接用的 <view> 类名，demo 没有 → 由 adapter.wxss 手写 */
/* （这里只是记录，避免误以为漏了样式） */

/* ============================================================================
 * 二、语法白名单
 * ========================================================================== */

/* ---------------------------------------------------------------------------
 * 兜底变量
 * ---------------------------------------------------------------------------
 * demo 的 :root 里漏定义了这两个，但代码里在用：
 *   --r-md   圆角（介于 --r-sm 12px 和 --r 16px 之间）
 *   --bg-2   比 --bg 略深的背景色
 * 在浏览器里 var() 找不到就整条声明失效（回退成初始值），
 * 视觉上不报错但效果不对。转换到小程序时我们补上明确的兜底值，
 * 这样效果比 demo 更稳。
 * ------------------------------------------------------------------------- */
const FALLBACK_VARS = {
  '--r-md': '14px',
  '--bg-2': '#F3EDE7',
};

/* 元素选择器：小程序 WXML 的标签名 */
const ALLOWED_ELEMENTS = new Set([
  'view', 'text', 'image', 'button', 'input', 'textarea', 'scroll-view',
  'swiper', 'swiper-item', 'page', 'navigator', 'icon', 'progress', 'slider',
  'switch', 'label', 'form', 'checkbox', 'radio', 'picker', 'picker-view',
  'camera', 'canvas', 'map', 'video', 'audio', 'rich-text', 'block', 'slot',
  'cover', 'cover-view', 'movable-area', 'movable-view',
]);

/* --------------------------------------------------------------------------
 * 标签别名：demo 用的是浏览器标签，小程序没有 —— 但【语义上是同一个东西】
 *   i    → view   （demo 的进度条填充块，小程序里就是 <view>）
 *   span → text   （行内文字）
 *   b    → text   （加粗文字）
 *   div  → view
 *   em/strong → text
 * 不做这层映射的后果（踩过的坑）：
 *   demo 的 `.bar>i{height:100%;background:var(--brand)}` 会被当成
 *   「未知元素 i」整条丢掉，导致小程序进度条永远是一条灰槽、没有填充色。
 * ------------------------------------------------------------------------- */
const TAG_ALIAS = {
  i: 'view',
  div: 'view',
  span: 'text',
  /* ⚠️ 第二阶段修复：b / strong / em 【不】再映射成 text。
   *   原因：demo 里 <b> 是「行内加粗」，
   *   而小程序里 <text> 是所有行内文字的通用标签。
   *   如果把 b 映射成 text，那么
   *     .wiz-lead b { font-weight:750 }
   *   就变成
   *     .wiz-lead text { font-weight:750 }
   *   —— 整个引导条里的每一段字都变成粗体，和 demo 完全不一样。
   *
   *   正确做法：把 <b> 映射成一个【类】 .em-b，
   *   小程序里写 <text class="em-b">…</text>，
   *   只有该加粗的那几个字才加粗。 */
  b: '.em-b',
  strong: '.em-b',
  em: '.em-b',
  small: 'text',
  h3: 'view',
  /* ⚠️ 第二阶段新增：img → image
   *   demo 的日历格 / 记录卡用 <img>，小程序对应的是 <image>。
   *   原来没有这层映射，`img.avatar`、`.tr-cell img` 这类规则
   *   会因为「未知元素 img」被整条丢掉 —— 头像和缩略图就没有尺寸了。 */
  img: 'image',
};

/* 浏览器有、小程序没有的元素 —— 命中就整条规则丢弃 */
const BANNED_ELEMENTS = new Set([
  'html', 'body', 'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h4', 'h5', 'h6',
  'p', 'svg', 'select', 'thead', 'tbody', 'tr', 'td', 'th', 'option',
]);

/* 小程序只支持这些伪类 */
const ALLOWED_PSEUDO = new Set([
  'active', 'first-child', 'last-child', 'only-child',
  'first-of-type', 'last-of-type', 'only-of-type',
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type',
  'before', 'after', 'not',
]);

/* 小程序不支持的声明 —— 直接删掉这一条声明 */
const BANNED_DECLS = [
  'filter', '-webkit-filter', 'backdrop-filter', '-webkit-backdrop-filter',
  'appearance', '-webkit-appearance', 'cursor', 'text-rendering',
  '-webkit-font-smoothing', '-moz-osx-font-smoothing',
  'font-variant-numeric', '-webkit-overflow-scrolling',
  '::-webkit-scrollbar', 'scrollbar-width', 'aspect-ratio',
  'pointer-events', 'user-select', '-webkit-user-select',
  'mix-blend-mode', 'isolation', 'clip-path', 'mask-image',
];

/* ============================================================================
 * 三、CSS 解析
 * ========================================================================== */

/**
 * 解析一段 CSS，返回节点数组。
 * 节点类型：
 *   { type:'rule', sel, body }
 *   { type:'at', name, params, children }
 *   { type:'keyframes', params, body }
 */
function parseBlocks(src, start, end) {
  const nodes = [];
  let i = start;

  while (i < end) {
    while (i < end && /\s/.test(src[i])) i++;
    if (src.startsWith('/*', i)) {
      const e = src.indexOf('*/', i);
      i = e < 0 ? end : e + 2;
      continue;
    }
    if (i >= end) break;

    let j = i;
    while (j < end && src[j] !== '{' && src[j] !== '}') j++;
    const prelude = src.slice(i, j).trim();

    if (src[j] === '}') { i = j + 1; continue; }
    if (src[j] !== '{') { i = j + 1; continue; }

    // 找到配对的右括号
    let depth = 1;
    let k = j + 1;
    while (k < end && depth > 0) {
      if (src.startsWith('/*', k)) {
        const e = src.indexOf('*/', k);
        k = e < 0 ? end : e + 2;
        continue;
      }
      const c = src[k];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      k++;
    }
    const body = src.slice(j + 1, k - 1);

    if (prelude.startsWith('@')) {
      const name = (prelude.match(/^@([\w-]+)/) || [, ''])[1].toLowerCase();
      if (name === 'keyframes') {
        nodes.push({ type: 'keyframes', params: prelude, body });
      } else if (name === 'media' || name === 'supports') {
        nodes.push({
          type: 'at', name, params: prelude,
          children: parseBlocks(body, 0, body.length),
        });
      } else {
        nodes.push({ type: 'at', name, params: prelude, children: [] });
      }
    } else {
      nodes.push({ type: 'rule', sel: prelude, body });
    }
    i = k;
  }
  return nodes;
}

/* ============================================================================
 * 四、CSS 变量
 * ========================================================================== */

/** 从 :root 规则里抽出变量表 */
function extractVars(nodes) {
  const vars = {};
  for (const n of nodes) {
    if (n.type !== 'rule') continue;
    if (!/(^|,)\s*:root\s*(,|$)/.test(n.sel)) continue;
    const decls = splitDecls(n.body);
    for (const d of decls) {
      const m = d.match(/^(--[\w-]+)\s*:\s*([\s\S]+)$/);
      if (m) vars[m[1]] = m[2].trim();
    }
  }
  return vars;
}

/** 把声明串拆成一条条 `prop:value` */
function splitDecls(body) {
  // ⚠️ 必须先剥掉注释 ——
  //    demo 的 :root 里每组变量上面都带 /* ... */ 说明文字，
  //    不剥的话「注释 + 变量」会被当成一条声明，第一个变量就被吞掉了。
  const clean = body.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  let depth = 0;
  let buf = '';
  let quote = null;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (quote) {
      buf += c;
      if (c === quote && clean[i - 1] !== '\\') quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; buf += c; continue; }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ';' && depth === 0) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += c;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/** 递归展开 var(--x) */
function resolveVars(text, vars, depth) {
  depth = depth || 0;
  if (depth > 8 || text.indexOf('var(') === -1) return text;
  const next = text.replace(
    /var\(\s*(--[\w-]+)\s*(?:,\s*([\s\S]*?))?\)/g,
    (m, name, fallback) => {
      if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
      if (fallback !== undefined) return fallback.trim();
      return '\u0000UNDEFINED_VAR\u0000';
    }
  );
  if (next === text) return next;
  return resolveVars(next, vars, depth + 1);
}

/* ============================================================================
 * 五、color-mix() 预计算
 * ========================================================================== */

/** #RRGGBB → [r,g,b] */
function hexToRgb(hex) {
  let h = hex.trim();
  if (h[0] === '#') h = h.slice(1);
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 支持 color-mix(in srgb, <color> <pct>%, <color> <pct>%)
 * 只处理「一个百分比 + 另一个颜色」，第二个按补足 100% 处理。
 *
 * ⚠️【第二个颜色的百分比是可选的】（第二阶段修复）
 *   demo 的导航栏写了
 *     color-mix(in srgb, var(--bg) 82%, transparent)
 *   —— transparent 后面【没有百分比】。
 *   原来的正则要求第二个颜色也带 %，于是这条【原样漏过去】，
 *   tokens 里就留下了 color-mix() —— WXSS 直接编译报错。
 */
function precomputeColorMix(text) {
  const re = /color-mix\(\s*in\s+srgb\s*,\s*([^,()]+?)\s+([\d.]+)%\s*,\s*([^,()]+?)(?:\s+([\d.]+)%)?\s*\)/gi;
  return text.replace(re, (m, c1, p1, c2, p2) => {
    const a1 = parseFloat(p1);
    const a2 = p2 ? parseFloat(p2) : 100 - a1;
    const total = a1 + a2 || 100;
    const w1 = a1 / total;
    const w2 = a2 / total;

    const parse = (c) => {
      c = c.trim();
      if (/^transparent$/i.test(c)) return [0, 0, 0, 0];
      if (c[0] === '#') {
        const rgb = hexToRgb(c);
        return [rgb[0], rgb[1], rgb[2], 1];
      }
      const m2 = c.match(/rgba?\(([^)]+)\)/i);
      if (m2) {
        const p = m2[1].split(',').map(x => parseFloat(x));
        return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
      }
      return null;
    };

    const A = parse(c1);
    const B = parse(c2);
    if (!A || !B) return m;

    // 预乘 alpha 再混合（与 CSS 规范一致）
    const r = A[0] * A[3] * w1 + B[0] * B[3] * w2;
    const g = A[1] * A[3] * w1 + B[1] * B[3] * w2;
    const b = A[2] * A[3] * w1 + B[2] * B[3] * w2;
    const alpha = A[3] * w1 + B[3] * w2;

    if (alpha === 0) return 'rgba(0,0,0,0)';
    const R = Math.round(r / alpha);
    const G = Math.round(g / alpha);
    const Bc = Math.round(b / alpha);
    const Aa = Math.round(alpha * 1000) / 1000;
    return Aa >= 1
      ? `rgb(${R},${G},${Bc})`
      : `rgba(${R},${G},${Bc},${Aa})`;
  });
}

/* ============================================================================
 * 六、声明清洗
 * ========================================================================== */

/** px → rpx（1px = 2rpx） */
function pxToRpx(text) {
  return text.replace(/(-?\d*\.?\d+)px\b/g, (m, n) => {
    const v = parseFloat(n) * 2;
    return (Math.round(v * 100) / 100) + 'rpx';
  });
}

/**
 * CSS Grid → Flex
 * ---------------------------------------------------------------------------
 * 【为什么必须转】
 *   小程序 WXSS 【不支持 CSS Grid】 —— display:grid 会被忽略，
 *   元素就变成普通的块级流式排列（一个接一个往下堆），
 *   完全不是设计稿里的「一行 N 格」。
 *   这类问题在小程序里【不报错】，只是「看起来不对」，极难排查。
 *
 * 【转换规则】
 *   display:grid                          → display:flex
 *   grid-template-columns: repeat(N,1fr)  → 删掉（列数改由 flex:1 表达）
 *   grid-template-columns: repeat(N,minmax(0,1fr)) → 删掉
 *   grid-template-rows: 0fr / 1fr         → 删掉（折叠区改用 max-height）
 *   grid-column / grid-row               → 删掉
 *
 * 【配套：子项要能平分】
 *   Grid 的 repeat(N,1fr) 会自动把宽度平分；
 *   换成 flex 之后必须让每个子项 flex:1 才会等宽。
 *   —— 这一步由 build-wxss.js 的 GRID_CHILD_FLEX 规则处理，
 *      给对应的容器类补一条「子项 flex:1」的后代规则。
 *
 * ⚠️ flex-wrap 的坑：
 *   Grid 不会换行，Flex 默认会（flex-wrap:wrap 是默认值）。
 *   所以从 Grid 转过来的容器必须显式加 flex-wrap:nowrap，
 *   否则格子数量一多就换行 —— 那是「多列」变成「多行」，版式全乱。
 * ========================================================================== */
function gridToFlex(text) {
  if (!/display\s*:\s*grid/.test(text)) return text;

  let out = text.replace(/display\s*:\s*grid/g, 'display:flex');
  // Grid 的列/行定义在 Flex 里没有意义
  out = out.replace(/grid-template-(columns|rows)\s*:[^;}]+/g, '');
  out = out.replace(/grid-(column|row|gap|area|auto-flow)\s*:[^;}]+/g, '');
  out = out.replace(/gap\s*:/g, 'gap:');
  return out;
}

/**
 * 【第二阶段修复】单条声明层面的 Grid 处理
 * ---------------------------------------------------------------------------
 * 【原来错在哪 —— 这是第一阶段漏掉的一个真 bug】
 *   gridToFlex() 是【整条声明串】级别的转换，但 splitDecls() 早就把
 *   一条规则拆成了「一条一声明」。于是 cleanDecl() 里拿到的是
 *   prop='display', value='grid' —— 再调用 gridToFlex('grid') 时，
 *   正则 /display\s*:\s*grid/ 匹配不到（值里没有 'display:'），
 *   转换【静默失效】。
 *
 *   后果：tokens.wxss 里到处残留 display:grid，
 *   而小程序【不支持 grid】 —— 那条声明直接被忽略，
 *   容器退化成块级流式布局，「一行 N 格」变成「N 行 1 格」。
 *   同时 GRID_CHILD_FLEX 给子元素加的 flex:1 也因为父级不是
 *   flex 容器而完全无效 —— 两边一起错，
 *   页面看起来就是「竖着一列」（.feed-grid 双列瀑布流、.cal 七列日历…）。
 *
 * 【正确做法】
 *   在声明层面判断：
 *     prop === 'display' && value 含 grid → 改成 flex
 *     prop 以 grid- 开头                → 整条丢掉
 * ========================================================================== */
function fixGridDecl(prop, value) {
  const p = prop.toLowerCase();

  /* ① display:grid / inline-grid → flex */
  if (p === 'display') {
    const v = value.toLowerCase();
    if (v.indexOf('grid') >= 0) return 'display:flex';
    return null;
  }

  /* ② grid-* 的布局属性在 Flex 里没有意义 → 整条丢掉 */
  if (p.indexOf('grid-') === 0) return null;

  return null;
}

/** 清理单条声明 */
function cleanDecl(decl, warnings) {
  const idx = decl.indexOf(':');
  if (idx === -1) return null;
  const prop = decl.slice(0, idx).trim();
  let value = decl.slice(idx + 1).trim();
  if (!prop || !value) return null;

  // 浏览器私有/不支持的属性
  if (BANNED_DECLS.indexOf(prop) !== -1) return null;
  if (prop.startsWith('::-webkit-')) return null;

  // ① 展开 CSS 变量（必须在 color-mix 之前，因为 color-mix 里也可能有 var）
  value = resolveVars(value, warnings.vars);

  // ② 预计算 color-mix()
  value = precomputeColorMix(value);

  // ③ 变量没定义 → 整条丢掉
  if (value.indexOf('\u0000UNDEFINED_VAR\u0000') !== -1) {
    warnings.list.push('变量未定义，已丢弃：' + prop + ':' +
      value.replace(/\u0000UNDEFINED_VAR\u0000/g, '??').slice(0, 60));
    return null;
  }

  // ④ px → rpx
  value = pxToRpx(value);

  // ⑤ inset:0 → top/right/bottom/left
  if (prop === 'inset') {
    const parts = value.split(/\s+/).map(p => p);
    const [t, r = t, b = t, l = r] = parts;
    return `top:${t};right:${r};bottom:${b};left:${l}`;
  }

  // ⑥ font-family 里带引号的字体名在 WXSS 里容易出问题，换成无引号写法
  value = value.replace(/"([^"]+)"/g, '$1');

  /* ⑦ CSS Grid → Flex（小程序不支持 grid）
   * ⚠️ 必须【在这一层】做 —— 声明已经被 splitDecls 拆开了，
   *    值里只有 'grid'，整条声明串级别的 gridToFlex() 匹配不到。
   *    （第二阶段修复，见 fixGridDecl 的注释） */
  const gridFix = fixGridDecl(prop, value);
  if (gridFix) return gridFix;

  /* ⑦之二 grid-* 的布局属性在 Flex 里没有意义 → 整条丢掉 */
  if (prop.toLowerCase().indexOf('grid-') === 0) return null;

  /* ⑦之三 transition 里引用了 grid-template-rows
   * ⚠️ demo 的 .fold-body 用 grid-template-rows:0fr/1fr 做展开动画，
   *    小程序不支持 grid —— 声明被丢掉了，但 transition 里还留着
   *    `transition:grid-template-rows .3s ...`，
   *    那是一条【引用了不存在的属性】的过渡，不报错但没有意义。
   *    这里把 transition 值里提到的 grid-* 属性名一并去掉。 */
  if (prop.toLowerCase() === 'transition' || prop.toLowerCase() === 'transition-property') {
    value = value.replace(/grid-(template|column|row|area|auto-flow)[a-z-]*/gi, 'max-height');
  }

  return prop + ':' + value;
}

/* ============================================================================
 * 七、选择器清洗
 * ========================================================================== */

/** 把一个复合选择器拆开检查，返回 {ok, reason} */
function checkCompound(compound) {
  const c = compound.trim();
  if (!c) return { ok: false, reason: '空' };

  // 属性选择器 —— 小程序支持有限，整条丢弃
  if (/\[[^\]]*\]/.test(c)) return { ok: false, reason: '属性选择器' };

  // 元素名（伪类之外、且不是 .class 开头的那部分）
  // ⚠️ 必须按【空白 + 组合符(> + ~)】一起切分 ——
  //    否则 '.bar>view' 会被当成一个叫 '>view' 的元素，整条丢掉。
  const stripped = c.replace(/\.[\w-]+/g, '').replace(/::?[\w-]+(\([^)]*\))?/g, '');
  const elements = stripped.split(/[\s>+~]+/).filter(Boolean);
  for (const el of elements) {
    if (BANNED_ELEMENTS.has(el.toLowerCase())) {
      return { ok: false, reason: '不支持的元素 ' + el };
    }
    if (!ALLOWED_ELEMENTS.has(el.toLowerCase())) {
      return { ok: false, reason: '未知元素 ' + el };
    }
  }
  // 伪类
  const pseudos = [...c.matchAll(/::?([\w-]+)/g)].map(m => m[1].toLowerCase());
  for (const p of pseudos) {
    if (!ALLOWED_PSEUDO.has(p)) return { ok: false, reason: '不支持的伪类 :' + p };
  }

  // 伪元素 before/after 必须有 content
  if (/::?(before|after)/i.test(c) && !/content\s*:/.test('')) {
    // 占位，真正的 content 检查在声明层做
  }

  return { ok: true };
}

/** 取复合选择器里的所有类名 */
function classesOf(compound) {
  return [...compound.matchAll(/\.([\w-]+)/g)].map(m => m[1]);
}

/** 复合选择器的「第一个类名」 */
function firstClassOf(compound) {
  const m = compound.match(/\.([\w-]+)/);
  return m ? m[1] : null;
}

/* --------------------------------------------------------------------------
 * 把 demo 的浏览器标签替换成小程序标签
 *   .bar>i   → .bar>view
 *   .note b  → .note text
 * 只替换【独立成词的元素名】，不会碰到类名（.bar-i / .mint 里的字母）。
 * ------------------------------------------------------------------------- */
function applyTagAlias(compound) {
  return compound.replace(
    /(^|[\s>+~])(i|div|span|b|strong|em|small|h3|img)(?=[\s>+~:.]|$)/g,
    (m, pre, tag) => pre + TAG_ALIAS[tag]
  );
}

/* ============================================================================
 * 八、主流程
 * ========================================================================== */

/* ============================================================================
 * 八、白名单匹配
 * ========================================================================== */
/**
 * 判断一个类名是否命中白名单。
 * 家族条目支持两种形式：
 *   'btn'      精确匹配 .btn
 *   'btn*'     前缀匹配 .btn / .btn-ghost / .btn-lg / .btn-primary ...
 *
 * ⚠️【前缀必须是「完整词」的前缀】（第二阶段修复）
 *   原来的判断是 `cls.startsWith(p)` —— 那会把 .tags 也算成 .tag 家族，
 *   把 .tags 的样式（demo 的标签组）连同 .tag 一起带进 tokens。
 *   虽然暂时没炸，但这是「静默的样式污染」：哪天 demo 改��� .tags
 *   的样式，小程序这边会跟着变，而源码里根本看不出关联。
 *
 *   正确规则：前缀只匹配【自己】和【自己 + 连字符】的类。
 *     p = 'tag'  →  .tag  .tag-brand  .tag-lg   ✅
 *                   .tags  .tagline  .tagx       ❌
 */
function makeMatcher(families) {
  const exact = new Set();
  const prefixes = [];
  families.forEach(f => {
    if (f.endsWith('*')) prefixes.push(f.slice(0, -1));
    else exact.add(f);
  });
  return function (cls) {
    if (!cls) return false;
    if (exact.has(cls)) return true;
    for (const p of prefixes) {
      if (cls === p || cls.startsWith(p + '-')) return true;
    }
    return false;
  };
}

/* ============================================================================
 * 七点五、别名展开 + 排除列表
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   demo 写「修饰类」的方式是 `.btn.ghost`（两个类名连用）；
 *   小程序的 WXML 里写的是 `.btn-ghost`（一个连字符类名）。
 *   两者视觉必须一致，所以这里自动把 demo 的修饰类【复制一份】成
 *   连字符写法，两种写法都会生成对应的规则。
 *
 *   例：`.btn.ghost { ... }`  → 额外生成 `.btn-ghost { ... }`
 *       `.tag.brand { ... }`  → 额外生成 `.tag-brand { ... }`
 *
 * 【排除列表】
 *   有些类小程序有自己的实现（见 styles/adapter.wxss），
 *   demo 的版本是为浏览器外壳写的，搬过来会打架 —— 比如 .sheet
 *   在 demo 里是 position:absolute + translateY 藏在页面底部，
 *   小程序里要的是「遮罩 + 底部对齐」的 flex 布局。
 *   所以这些类由 adapter 负责，tokens 不生成。
 * ========================================================================== */
const ALIAS_ROOTS = [
  'btn', 'tag', 'card', 'avatar', 'status-pill', 'empty-hero', 'empty-ico',
  'seg', 'opt-card', 'check', 'switch', 'bar', 'tile', 'row', 'section',
  'info-dot', 'list', 'field', 'input', 'textarea', 'hero', 'feed-card',
  /* ---- 第二阶段新增：这些组件也有「根类 + 修饰类」的写法 ---- */
  'dep-pick', 'wiz-dot', 'wiz-bar', 'vault', 'note', 'fold', 'tile',
  'chip', 'st-banner', 'cal', 'ci-hero', 'ci-shot', 'wf-step', 'sq-seg', 'notif-row',
  'me-card', 'rc-poster', 'opt-grid', 'wiz-step', 'feed-card', 'brand',
  'ex-cell',
  /* ---- 第二阶段新增：广场卡片的状态修饰类（.feed-like.on / .feed-sup.on / .recruit-strip.joined）---- */
  'feed-like', 'feed-sup', 'feed-msg', 'recruit-strip',
];

/* 这些类由 adapter.wxss 负责，tokens 不生成（避免两边打架） */
const EXCLUDE_CLASSES = new Set([
  'sheet', 'sheet-handle',
]);

/* --------------------------------------------------------------------------
 * 筹备期首页的样式由 pages/index/index.wxss 单独维护。
 * 原因：demo 用的类名是 .pcb-label / .pcb-clock / .pr-v，
 * 而小程序这边为了语义清晰用的是 .prep-clock-label / .prep-clock-value。
 * 两套命名同时存在会让同一个组件有两份真值，后面改起来必然打架。
 * 所以 tokens 里【不】再生成筹备期这一组，页面的 wxss 是唯一出处。
 * ------------------------------------------------------------------------- */
const EXCLUDE_CLASSES_PAGE = new Set([
  'prep-hero', 'prep-badge', 'prep-clock-block',
  'prep-recruit', 'prep-bar-row', 'prep-bar-note',
]);

/* ----------------------------------------------------------------------------
 * 反向映射：demo 的修饰类 → 小程序实际用的类名
 * --------------------------------------------------------------------------
 * demo 里叫 `.btn.primary`，小程序里叫 `.btn-primary`；
 * demo 里叫 `.btn.ghost`，小程序里叫 `.btn-ghost`。
 * 这一层把它们对上，避免每加一个变体都要手写一遍。
 * ------------------------------------------------------------------------ */
const ALIAS_MAP = {
  primary: 'primary', ghost: 'ghost', plain: 'plain', hover: 'hover',
  danger: 'danger', soft: 'soft', warn: 'warn', dark: 'dark', sm: 'sm',
  lg: 'lg', xs: 'xs', block: 'block',
  brand: 'brand', coral: 'coral', amber: 'amber', sky: 'sky', violet: 'violet',
  rose: 'rose', mint: 'mint', green: 'green', orange: 'orange', red: 'red',
  gray: 'gray', grey: 'gray',
};

/* ----------------------------------------------------------------------------
 * 「根类 → 额外别名」映射
 * --------------------------------------------------------------------------
 * 有些根类自己就代表一种外观，小程序需要单独的类名来表达它。
 *   .btn       demo 里就是品牌橙主按钮 → 小程序还叫它 .btn-primary
 *   .tag      demo 里默认是中性灰    → 小程序还叫它 .tag-gray
 * ------------------------------------------------------------------------ */
const ROOT_EXTRA_ALIAS = {
  btn: ['primary'],
  tag: ['gray'],
};

/**
 * 把「连用修饰类」展开成独立的连字符类。
 *
 *   demo:  .btn.primary   →  额外产出 .btn-primary
 *   demo:  .btn.ghost     →  额外产出 .btn-ghost
 *
 * 【为什么要拆成独立规则】
 *   小程序的 WXML 里，`<button class="btn btn-primary">` 是两个类名，
 *   CSS 选择器要写 `.btn-primary`（不能写 `.btn.primary`，
 *   因为那要求同一个元素同时有这两个类 —— 实际上倒也对得上，
 *   但 WXML 里的类名是 `btn-primary`，根本没有 `primary` 这个类）。
 *   所以必须生成一条【只含连字符类名】的规则。
 */
function expandAlias(comp, isRoot) {
  const parts = comp.split(/\s+/);
  const out = [];

  parts.forEach(part => {
    const m = part.match(/^((?:\.[\w-]+)*)\.([\w-]+)$/);
    if (!m) { out.push(part); return; }

    const base = m[1];                 // ".btn"
    const mod = m[2];                  // "ghost"
    const baseName = base.replace(/^\./, '');

    if (!isRoot(baseName)) { out.push(part); return; }

    out.push(part);                    // 保留原写法
    out.push(base + '-' + mod);        // 追加连字符写法
  });

  return out.join(' ');
}

function main() {
  const css = fs.readFileSync(DEMO_CSS, 'utf8');
  const nodes = parseBlocks(css, 0, css.length);
  const vars = extractVars(nodes);
  // 补上 demo 漏定义的变量兜底
  Object.keys(FALLBACK_VARS).forEach(k => {
    if (!vars[k]) vars[k] = FALLBACK_VARS[k];
  });
  const warnings = { list: [], vars };

  console.log('【1】解析 demo CSS：' + nodes.length + ' 个顶层节点');
  console.log('【2】CSS 变量：' + Object.keys(vars).length + ' 个');

  // --- 收集所有规则（把 @media 里的规则也提上来；小程序不支持媒体查询，条件一律去掉） ---
  const allRules = [];
  const keyframes = [];

  (function collect(list) {
    for (const n of list) {
      if (n.type === 'rule') allRules.push(n);
      else if (n.type === 'at' && n.children) collect(n.children);
      else if (n.type === 'keyframes') keyframes.push(n);
    }
  })(nodes);

  console.log('【3】规则总数：' + allRules.length + ' 条（已展开 @media）');

  // --- 白名单匹配 ---
  const matches = makeMatcher(FAMILIES);
  const pass1 = [];
  const pass2 = [];

  // 第一遍：家族命中
  for (const rule of allRules) {
    const compounds = rule.sel.split(',').map(s => s.trim()).filter(Boolean);
    const valid = [];
    for (const comp of compounds) {
      const aliased = applyTagAlias(comp);
      const chk = checkCompound(aliased);
      if (!chk.ok) continue;
      const fc = firstClassOf(aliased);
      if (matches(fc)) valid.push(aliased);
    }
    if (valid.length) pass1.push({ rule, compounds: valid });
  }

  // 第二遍：把第一遍规则里出现的后代类名也纳入
  const childClasses = new Set();
  for (const p of pass1) {
    for (const comp of p.compounds) {
      // 只取「后代位置」的类名（不是第一个）
      const parts = comp.split(/[\s>+~]+/);
      if (parts.length < 2) continue;
      for (const part of parts.slice(1)) {
        classesOf(part).forEach(c => childClasses.add(c));
      }
    }
  }

  const matches2 = makeMatcher([...FAMILIES, ...childClasses]);
  for (const rule of allRules) {
    const compounds = rule.sel.split(',').map(s => s.trim()).filter(Boolean);
    const valid = [];
    for (const comp of compounds) {
      // ⚠️ 先做标签别名（i → view / span → text），再做元素合法性检查 ——
      //    顺序反了的话 `.bar>i` 会被当成「未知元素 i」整条丢掉，
      //    进度条就永远没有填充色。
      const aliased = applyTagAlias(comp);
      const chk = checkCompound(aliased);
      if (!chk.ok) continue;
      const fc = firstClassOf(aliased);
      if (!matches2(fc)) continue;

      // 排除列表：这个类由 adapter.wxss 负责，tokens 不生成
      if (EXCLUDE_CLASSES.has(fc)) continue;
      if (EXCLUDE_CLASSES_PAGE.has(fc)) continue;

      // 后代位置的类如果被排除，整条也不要
      const parts = aliased.split(/[\s>+~]+/);
      if (parts.length > 1) {
        const childHit = parts.slice(1).some(p =>
          classesOf(p).some(c => EXCLUDE_CLASSES.has(c))
        );
        if (childHit) continue;
      }

      valid.push(aliased);
    }
    if (valid.length) pass2.push({ rule, compounds: valid });
  }

  const chosen = pass2;
  console.log('【4】白名单命中：' + chosen.length + ' 条规则');

  // --- 转换声明 ---
  const out = [];
  const usedKeyframes = new Set();

  for (const { rule, compounds } of chosen) {
    const decls = splitDecls(rule.body);
    const cleaned = [];

    for (const d of decls) {
      // 先查 content（伪元素必须有 content）
      const ci = d.indexOf(':');
      if (ci > -1 && d.slice(0, ci).trim() === 'content') {
        // 保留
      }
      const r = cleanDecl(d, warnings);
      if (!r) continue;
      cleaned.push(r);
    }
    if (!cleaned.length) continue;

    // 伪元素规则必须有 content，否则小程序不渲染
    const needContent = compounds.some(c => /::?(before|after)/i.test(c));
    if (needContent && !cleaned.some(d => d.startsWith('content:'))) continue;

    // 记录用到的 keyframes
    cleaned.forEach(d => {
      const m = d.match(/animation(?:-name)?\s*:\s*([\w-]+)/);
      if (m) usedKeyframes.add(m[1]);
    });

    out.push({
      sel: compounds.join(','),
      decls: cleaned,
    });
  }

  // --- 别名展开：.btn.ghost → 同时产出 .btn-ghost ---
  // ⚠️ 这里还要把【根类的样式】一起带过去 ——
  //    小程序写的是 class="btn btn-primary"，两个类名并存，
  //    但 CSS 里的 .btn-primary 是独立规则，不会自动继承 .btn 的样式。
  //    所以每条别名规则都要把根类的声明合并进来。
  const aliasRootSet = new Set(ALIAS_ROOTS);
  let aliasCount = 0;
  const finalOut = [];

  // 先建立「根类 → 声明」索引
  // ⚠️ r.sel 只是选择器、不含花括号，所以正则不能带 \{
  const baseDecls = {};
  for (const r of out) {
    const m = r.sel.match(/^\.([\w-]+)$/);
    if (!m) continue;
    if (!baseDecls[m[1]]) baseDecls[m[1]] = r.decls;
  }

  for (const r of out) {
    const sels = [];
    const aliasRules = [];

    r.sel.split(',').forEach(comp => {
      const s = comp.trim();
      if (!s) return;
      sels.push(s);

      /* --------------------------------------------------------------
       * 【第二阶段修复】别名展开要覆盖「任意位置」的修饰类，
       *   不只是【最前面那两个类名连用】的情况。
       *
       *   demo 的写法：
       *     .check.on .box        ← 修饰类在中间
       *     .opt-card.on .o-t     ← 修饰类在中间
       *     .dep-pick.on .dep-radio
       *
       *   小程序的写法：class="check check-on"，<view class="box"> 是子节点
       *   —— 于是需要生成 .check-on .box 这样的规则，
       *      否则「勾选框变橙」这个状态在小程序里根本不生效。
       *
       *   处理方式：把选择器里每一段里的「A.B」拆开，
       *   段内的修饰类换成连字符别名，段与段之间保持原有关系。
       *   例：.check.on .box  →  .check-on .box  +  .check.on .box
       * ---------------------------------------------------------------- */
      const parts = s.split(/\s+/).map(part => {
        const m = part.match(/^((?:\.[\w-]+)+)\.([\w-]+)$/);
        if (!m) return part;
        const base = m[1];
        const mod = m[2];
        const baseName = base.replace(/^\./, '').split('.').pop();
        if (!aliasRootSet.has(baseName)) return part;
        /* 修饰类名本身就是「根类 + 连字符」的情况（如 .vault.vault-center）
         * 不用再转 —— 转出来是 .vault-vault-center 这种没人会写的类名。 */
        if (mod === baseName || mod.startsWith(baseName + '-')) return part;
        // .check.on → .check-on
        return '.' + baseName + '-' + mod;
      });

      const aliasSel = parts.join(' ');
      if (aliasSel !== s) {
        if (!sels.includes(aliasSel)) {
          sels.push(aliasSel);
          aliasCount++;
        }
        /* 独立规则：别名选择器 { 声明 }
         * ⚠️ 只有【单段】选择器才合并根类的声明。
         *    多段（如 .check.on .box）合并根类声明会把
         *    display:flex / gap 这些「布局声明」塞到 .box 上 —— 反而搞坏布局。 */
        const rootName = s.match(/^\.([\w-]+)/)[1];
        const merged = parts.length === 1
          ? [...(baseDecls[rootName] || []), ...r.decls]
          : r.decls;
        aliasRules.push({ sel: aliasSel, decls: merged });
      }
    });

    // 根类自身的额外别名：
    //   .btn  → .btn-primary（demo 的 .btn 本身就是品牌橙主按钮）
    //   .tag  → .tag-gray（demo 的 .tag  默认就是中性灰）
    const rootM = r.sel.match(/^\.([\w-]+)$/);
    if (rootM) {
      const rootName = rootM[1];
      const extras = ROOT_EXTRA_ALIAS[rootName] || [];
      extras.forEach(ex => {
        const sel = '.' + rootName + '-' + ex;
        if (!sels.includes(sel)) {
          sels.push(sel);
          aliasCount++;
        }
        // 独立规则：样式直接复制根类的
        aliasRules.push({ sel, decls: r.decls });
      });
    }

    finalOut.push({ sel: [...new Set(sels)].join(','), decls: r.decls });
    aliasRules.forEach(a => finalOut.push(a));
  }

  console.log('【5】转换后规则：' + finalOut.length + ' 条（别名展开 ' + aliasCount + ' 处）');

  /* ========================================================================
   * 五之二、块级语义对齐（第二阶段新增）
   * ---------------------------------------------------------------------
   * 见文件头「一之二」的详细说明 —— 一句话：
   *   demo 里 <div>（块级）→ 小程序 <text>（行内）→ 需要补 display:block。
   * ======================================================================== */
  const tagUsage = scanDemoTagUsage();
  /* 只处理「demo 里只当块级用」的类 —— 两边都用的按行内处理（更贴合原意） */
  const blockOnly = [...tagUsage.blockClasses].filter(function (c) {
    return !tagUsage.inlineClasses.has(c);
  });

  /* ========================================================================
   * 【收集每个类自己声明过的 display】
   * ---------------------------------------------------------------------
   * ⚠️⚠️ 这里曾经埋着一个【全站排版错乱】的根因，必须记住：
   *
   *   原来的写法是：
   *     finalOut.forEach(function (r) {
   *       if (r.sel.indexOf(',') >= 0) return;   // ← BUG
   *       const m = r.sel.match(/^\.([\w-]+)$/);
   *       ...
   *     });
   *
   *   它遇到【逗号选择器】就整条跳过。问题在于别名展开会把
   *   .btn 的声明复制给 .btn-primary，于是原始规则变成：
   *     .btn,.btn-primary { display:inline-flex; ... }
   *   —— 这条规则带逗号，被上面那行 return 跳过了，
   *      于是 .btn 被当成「没有显式 display」。
   *
   *   接下来「块级语义对齐」就给 .btn 追加了一条 display:block，
   *   追加在文件【末尾】—— 同优先级、源码在后，所以它赢。
   *   结果 .btn 的 inline-flex 被改成了 block：
   *     · 按钮里的图标和文字不再居中（align-items/justify-content 失效）
   *     · 按钮变成整行块级，看起来「按键缺失」
   *   全站所有按钮都这样。
   *
   * 【正确做法】
   *   按逗号【切分】选择器，逐段取类名 —— 一个逗号都不放过。
   * ======================================================================== */
  const selfDisplay = new Map();   /* 类名 -> display 值 */

  function recordDisplay(sel, decls) {
    const d = decls.find(function (x) { return /^display\s*:/.test(x); });
    if (!d) return;
    const val = d.replace(/^display\s*:\s*/, '').replace(/;.*$/, '').trim();
    /* 逗号切分 —— 逐段处理，.btn,.btn-primary 各自记录 */
    sel.split(',').forEach(function (part) {
      const s = part.trim();
      const m = s.match(/^\.([\w-]+)$/);
      if (!m) return;
      const cls = m[1];
      /* 同优先级：后面的规则赢（与 CSS 源码顺序一致） */
      selfDisplay.set(cls, val);
    });
  }

  finalOut.forEach(function (r) {
    recordDisplay(r.sel, r.decls);
  });

  /* 【显式声明过 display 的类】—— 值的集合 */
  const hasExplicitDisplay = new Set(selfDisplay.keys());

  /* ========================================================================
   * 【破坏性拦截：哪些类【绝对不能】被降级成 block】
   * ---------------------------------------------------------------------
   * 上面的 bug 只暴露了 .btn 一个类，但根因是通用的 ——
   * 任何「自身已声明 display 且值不是 block」的类，
   * 被追加 display:block 都会覆盖掉原本的布局。
   *
   * 典型受害者：
   *   .btn / .btn-*   inline-flex → 按钮图标文字不居中
   *   .chip           inline-flex → 筛选胶囊撑满整行、竖着堆
   *   .seg / .sq-seg  flex        → 分段控件塌成竖排
   *   .tag / .tag-*   inline-flex → 标签变形
   *   .status-pill    inline-flex → 状态标签变形
   *   .info-dot       inline-flex → 小圆点变形
   *
   * 【还要拦一种：与 flex 类【同元素】共用的修饰类】
   *   demo 里大量用「类名组合」做变体：
   *     <div class="seg sq-seg">       → .sq-seg 会覆盖 .seg 的 flex
   *     <div class="cal cal-lite">     → .cal-lite 会覆盖 .cal 的 flex
   *     <div class="wiz-lead wiz-lead-1line">
   *     <div class="lead lead-range">
   *     <button class="btn block">     → .block 会覆盖 .btn 的 inline-flex
   *     <button class="btn mt">
   *   这些修饰类在 demo 里【本来就没有自己的 display】，
   *   它只是加一点间距/字号，追加 display:block 会把父容器的 flex 布局毁掉。
   * ======================================================================== */
  const FLEX_DISPLAY_VALUES = ['flex', 'inline-flex'];

  /* 收集「有 flex / inline-flex 的类」 */
  const flexClasses = new Set();
  selfDisplay.forEach(function (val, cls) {
    if (FLEX_DISPLAY_VALUES.indexOf(val) >= 0) flexClasses.add(cls);
  });

  /* 扫描 demo 与小程序 WXML，找出「与 flex 类同元素」的修饰类 —— 这些不能被降级 */
  const coClassedWithFlex = new Set();
  function scanCoClasses(source) {
    const re = /class="([^"{]*)"/g;
    let m;
    while ((m = re.exec(source)) !== null) {
      const cls = m[1].split(/\s+/).filter(function (c) {
        return c && c.indexOf('{') < 0;
      });
      cls.forEach(function (a) {
        if (!flexClasses.has(a)) return;
        cls.forEach(function (b) {
          if (a !== b) coClassedWithFlex.add(b);
        });
      });
    }
  }
  /* demo/js */
  try {
    fs.readdirSync(DEMO_JS_DIR).filter(function (f) {
      return f.endsWith('.js');
    }).forEach(function (f) {
      scanCoClasses(fs.readFileSync(path.join(DEMO_JS_DIR, f), 'utf8'));
    });
  } catch (e) { /* 找不到 demo/js 就跳过，不影响构建 */ }
  /* 小程序 pages/ */
  (function walkPages(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    names.forEach(function (n) {
      const p = path.join(dir, n);
      let st;
      try { st = fs.statSync(p); } catch (e) { return; }
      if (st.isDirectory()) { walkPages(p); return; }
      if (!n.endsWith('.wxml')) return;
      scanCoClasses(fs.readFileSync(p, 'utf8'));
    });
  })(path.join(MP_DIR, 'pages'));

  const blockRules = [];
  const skipped = { explicit: 0, flexSibling: 0 };

  blockOnly.forEach(function (c) {
    /* ① 自身已显式声明 display —— 一律不补（demo 说了就算） */
    if (hasExplicitDisplay.has(c)) {
      skipped.explicit++;
      return;
    }
    /* ② 与 flex 类同元素 —— 补 block 会毁掉父容器的 flex 布局 */
    if (coClassedWithFlex.has(c)) {
      skipped.flexSibling++;
      return;
    }
    /* 只补「真的会被用到的」类 —— 也就是【已经进了 finalOut】的。
     * ⚠️ 判断条件是「这个类名在【任何一条选择器】里出现过」，
     *    而不是「有一条选择器【正好等于】.类名」。
     *    因为 demo 的很多样式是后代选择器：
     *      .opt-card .o-t { ... }
     *    类名 o-t 出现在这条规则里，但它【没有】独立的一条 .o-t 规则。
     *    如果只认「正好等于」，o-t 就补不上 display:block，
     *    「30 天」和下面那行说明文字又会挤在一行上。 */
    const exists = finalOut.some(function (r) {
      return r.sel.split(',').some(function (s) {
        return classesOf(s).indexOf(c) >= 0;
      });
    });
    if (!exists) return;
    blockRules.push({ sel: '.' + c, decls: ['display:block'] });
  });

  console.log('【5.2】块级语义对齐：补 display:block ' + blockRules.length + ' 个类' +
    '（跳过：已有 display ' + skipped.explicit + ' 个，与 flex 同元素 ' + skipped.flexSibling + ' 个）');

  // --- keyframes ---
  /* ⚠️ 结构要点（踩过的坑）：
   *   demo 的写法是
   *     @keyframes feedNumPop{ 0%{...} 40%{...} 100%{...} }
   *   —— 一个动画一块，里面是【多个帧选择器】。
   *
   *   但这里收集的时候，把每一帧当成一条独立记录存了下来，
   *   输出时又拿「帧选择器」当动画名去拼 @keyframes，
   *   于是生成了这种东西：
   *     @keyframes 0% { transform:scale(1); }
   *     @keyframes 40% { transform:scale(1.22); }
   *   —— WXSS 解析器读到 `@keyframes 0%` 直接报
   *     unexpected token（它把 0 当成动画名，遇到 % 就炸）。
   *
   *   所以这里必须【按动画分组】：一个动画一条记录，
   *   里面装 frames 数组，输出时一个 @keyframes 块里写多帧。 */
  const kfOut = [];
  for (const kf of keyframes) {
    const name = (kf.params.match(/@keyframes\s+([\w-]+)/) || [, ''])[1];
    if (!name || !usedKeyframes.has(name)) continue;

    const inner = parseBlocks(kf.body, 0, kf.body.length);
    const frames = [];
    for (const n of inner) {
      if (n.type !== 'rule') continue;
      const decls = splitDecls(n.body).map(d => cleanDecl(d, warnings)).filter(Boolean);
      if (!decls.length) continue;
      frames.push({ sel: n.sel.trim(), decls });
    }
    if (frames.length) kfOut.push({ name, frames });
  }
  console.log('【6】@keyframes：' + kfOut.length + ' 个动画（引用了 ' + usedKeyframes.size + ' 个）');
  if (usedKeyframes.size) {
    const missing = [...usedKeyframes].filter(n => !kfOut.some(k => k.name === n));
    if (missing.length) {
      console.log('⚠️  引用了但没找到定义的动画：' + missing.join(', '));
    }
  }

  /* ========================================================================
   * 七、生成输出
   * ====================================================================== */
  const L = [];
  L.push('/* ============================================================================');
  L.push(' * 亏了 · 设计令牌与共享组件（由 tools/build-wxss.js 自动生成，请勿手改）');
  L.push(' * ---------------------------------------------------------------------------');
  L.push(' * 来源：demo/css/app.css');
  L.push(' * 转换：CSS 变量展开 · color-mix 预计算 · px→rpx · 删除浏览器专属语法');
  L.push(' *');
  L.push(' * 【为什么有这一层】');
  L.push(' *   demo 的 CSS 是给浏览器写的，通配选择器、inset、filter、::placeholder');
  L.push(' *   这些小程序都不支持，直接搬会编译报错。所以这一层是「转换后的产物」。');
  L.push(' *');
  L.push(' * 【颜色速查】（来自 demo 设计系统）');
  L.push(' *   品牌橙 #FF6B00   背景米 #FAF7F4   文字深 #1C1613   文字灰 #857A6F');
  L.push(' *   成功绿 #0FBE7E   失败红 #F0413E   见证紫 #8B5CF6   信息蓝 #3B82F6');
  L.push(' * ========================================================================== */');
  L.push('');

  // 变量速查表（注释形式，方便查阅）
  // ⚠️ 注意：注释必须【到最后一行才闭合】——
  //    中途闭合的话，后面那些以 * 开头的行会裸露在 CSS 里，
  //    WXSS 解析器看到就报 unexpected token '*'。
  L.push('/* ---------------------------------------------------------------------------');
  L.push(' * 设计令牌速查（对应 demo/css/app.css 的 :root）');
  L.push(' * ---------------------------------------------------------------------------');
  const tokenOrder = [
    '--brand', '--brand-600', '--brand-400', '--brand-tint', '--brand-tint-2',
    '--brand-deep', '--brand-lite', '--coral', '--amber', '--sky', '--violet',
    '--rose', '--mint', '--bg', '--surface', '--surface-2', '--surface-3',
    '--line', '--line-2', '--ink', '--ink-2', '--ink-3', '--ink-4',
    '--r-xs', '--r-sm', '--r-md', '--r', '--r-lg', '--r-xl', '--r-full',
    '--sh-1', '--sh-2', '--sh-3', '--sh-4',
    '--sh-brand', '--sh-brand-sm', '--sh-brand-md', '--sh-brand-lg', '--sh-brand-ring',
    '--sh-lift', '--sh-lift-sm', '--sh-lift-lg',
  ];
  tokenOrder.forEach(k => {
    if (vars[k]) L.push(' *   ' + k.padEnd(16) + vars[k]);
  });
  L.push(' * --------------------------------------------------------------------------- */');
  L.push('');

  // 页面根节点（小程序没有 body，用 page）
  const fontStack = '-apple-system,BlinkMacSystemFont,PingFang SC,HarmonyOS Sans SC,Microsoft YaHei,Noto Sans CJK SC,system-ui,sans-serif';
  L.push('page {');
  L.push('  background: ' + (vars['--bg'] || '#FAF7F4') + ';');
  L.push('  color: ' + (vars['--ink'] || '#1C1613') + ';');
  L.push('  font-size: 30rpx;');
  L.push('  line-height: 1.5;');
  L.push('  font-family: ' + fontStack + ';');
  L.push('}');
  L.push('');

  // 规则
  for (const r of finalOut) {
    L.push(r.sel + ' {');
    r.decls.forEach(d => L.push('  ' + d + ';'));
    L.push('}');
    L.push('');
  }

  /* ========================================================================
   * 块级语义对齐（display:block）
   * ---------------------------------------------------------------------
   * ⚠️ 必须放在【所有规则之后】——
   *    这样同优先级下它赢，前面那条规则里如果没写 display，就由它兜底。
   * ======================================================================== */
  if (blockRules.length) {
    L.push('/* ---------------------------------------------------------------------------');
    L.push(' * 块级语义对齐（自动生成，请勿手改）');
    L.push(' * ---------------------------------------------------------------------------');
    L.push(' * demo 里这些类是 <div>（块级，各占一行）；');
    L.push(' * 小程序里对应的是 <text>（行内），不补 display:block 的话，');
    L.push(' * 「标题」和「副标题」会挤在同一行上，看起来像文字重叠。');
    L.push(' * --------------------------------------------------------------------------- */');
    blockRules.forEach(function (r) {
      L.push(r.sel + ' {');
      r.decls.forEach(function (d) { L.push('  ' + d + ';'); });
      L.push('}');
    });
    L.push('');
  }

  /* ========================================================================
   * Grid → Flex 的配套规则
   * ---------------------------------------------------------------------
   * 【为什么要单独加】
   *   CSS Grid 的 repeat(N,1fr) 会自动把 N 列平分宽度。
   *   换成 flex 之后，容器只是「排成一行」，但子项宽度还是内容宽度 ——
   *   3 个格子不会等宽，会挤在左边、右边空一大块。
   *   所以必须显式告诉子项「flex:1，各占一份」。
   *
   * 【怎么选子元素】
   *   表格里写的是「这个容器里的直接子元素叫什么」。
   *   子元素在 WXML 里是 <view> / <text>，在 WXSS 里选择器就是
   *   .容器 > view —— 小程序支持子元素选择器。
   * ======================================================================== */
  const GRID_CHILD_FLEX = [
    /* 广场信息流：双列瀑布流 */
    ['.feed-grid', '> view', 'flex:1;min-width:0;'],
    /* 打卡日历：7 列 */
    ['.cal', '> view', 'flex:1;min-width:0;'],
    /* 广场卡片里的 4 格互动计数 */
    ['.rc-counts', '> view', 'flex:1;min-width:0;'],
    /* 记录卡的 3 格统计 */
    ['.receipt-stats', '> view', 'flex:1;min-width:0;'],
    /* 「我的」/「Ta 的主页」的三格社交数据 */
    ['.me-stats', '> view', 'flex:1;min-width:0;'],
    /* 数据磁贴 */
    ['.tiles', '> view', 'flex:1;min-width:0;'],
    /* 分享渠道 4 格 */
    ['.share-channels', '> view', 'flex:1;min-width:0;'],
    /* ⚠️ 【Phase 2 新增】以下是 demo 里用 grid 实现、这一阶段才用上的容器。
     *   不补 flex:1 的话，子项宽度还是内容宽度 —— N 个格子会挤在左边，
     *   右边空一大块（这是第一阶段在 .feed-grid 上踩过的同一个坑）。 */
    /* 押金档位：4~5 列 */
    ['.dep-grid', '> view', 'flex:1;min-width:0;'],
    /* 立 Flag 的两列布局 */
    ['.wiz-2col', '> view', 'flex:1;min-width:0;'],
    /* 补充照片网格 */
    ['.ex-grid', '> view', 'flex:1;min-width:0;'],
    /* 候选头像网格 */
    ['.ava-pick-grid', '> view', 'flex:1;min-width:0;'],
  ];
  L.push('/* ---------------------------------------------------------------------------');
  L.push(' * Grid → Flex 配套规则（小程序不支持 CSS Grid，列宽要靠 flex:1 平分）');
  L.push(' * --------------------------------------------------------------------------- */');
  GRID_CHILD_FLEX.forEach(([container, child, decls]) => {
    L.push(container + ' ' + child + ' {');
    L.push('  ' + decls);
    L.push('}');
    L.push('');
  });

  /* 折叠区（fold-body）在 demo 里用 grid-template-rows:0fr/1fr 做动画，
     小程序不支持 grid，改成 max-height 过渡 —— 展开/收起效果一致。 */
  L.push('.fold-body {');
  L.push('  max-height:0;overflow:hidden;opacity:0;');
  L.push('  transition:max-height .3s cubic-bezier(.32,.72,0,1),opacity .3s;');
  L.push('}');
  L.push('');
  L.push('.fold.open .fold-body {');
  L.push('  max-height:2400rpx;opacity:1;');
  L.push('}');
  L.push('');

  /* keyframes 放最后
  /* 一个动画 = 一个 @keyframes 块，里面写多个帧
   * ⚠️ 不能把帧选择器（0% / 40% / from / to）当动画名 ——
   *    那样生成 `@keyframes 0% {...}`，WXSS 直接编译报错。 */
  for (const r of kfOut) {
    L.push('@keyframes ' + r.name + ' {');
    for (const fr of r.frames) {
      L.push('  ' + fr.sel + ' {');
      fr.decls.forEach(d => L.push('    ' + d + ';'));
      L.push('  }');
    }
    L.push('}');
    L.push('');
  }

  fs.writeFileSync(OUT_FILE, L.join('\n'), 'utf8');
  console.log('');
  console.log('✅ 已生成 ' + path.relative(MP_DIR, OUT_FILE) + '（' + (L.join('\n').length / 1024).toFixed(1) + ' KB）');

  if (warnings.list.length) {
    console.log('');
    console.log('⚠️ 警告 ' + warnings.list.length + ' 条：');
    [...new Set(warnings.list)].slice(0, 20).forEach(w => console.log('   ' + w));
  }
}

main();
