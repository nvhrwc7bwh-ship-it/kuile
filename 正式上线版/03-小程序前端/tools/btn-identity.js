'use strict';
/* ============================================================================
 * 按钮「身份」归一化
 * ---------------------------------------------------------------------------
 * 【为什么需要这一层】
 *   demo 和小程序对同一个控件的 class 命名不一样：
 *     demo:  <button class="btn block">           小程序: <button class="btn btn-primary">
 *     demo:  <button class="nav-back">            小程序: <view class="navbar-back">
 *     demo:  <button class="btn ghost sm">        小程序: <button class="btn btn-ghost btn-sm">
 *
 *   直接比 class 字符串必然全部误报。
 *   所以先给每个按钮算一个【控件身份】——
 *   身份只看「它是哪一类控件」，不看具体叫法。
 *
 * 【控件身份怎么算】
 *   把 class 拆成词，然后按【语义规则】归并：
 *     · 「基础按钮」词（btn/button）→ 身份 btn
 *     · 「尺寸词」（sm/lg/xs/block）→ 不算身份，只算修饰
 *     · 「样式词」（ghost/primary/brand/outline…）→ 不算身份
 *     · 「动作词」（back/like/sup/submit…）→ 【算身份】，这是区分不同按钮的关键
 *
 *   这样一个按钮的身份 = 它的【动作词集合】。
 *   demo 的「返回」= back，小程序的「返回」= back → 匹配 ✅
 *   demo 的「取消链接」= cancel，小程序的「取消链接」= cancel → 匹配 ✅
 *   demo 的「点赞」= feed-like，小程序的「点赞」= feed-like → 匹配 ✅
 *
 * 【匹配规则】
 *   demo 身份 = {a, b}，小程序身份 = {a, b, c}
 *   → 只要小程序【包含】demo 的全部动作词，就算覆盖。
 *     （小程序可以多，demo 不能少。）
 * ========================================================================== */

/* 纯装饰词 —— 不携带任何控件语义，永远不参与身份判定 */
const DECOR_WORDS = [
  /* 尺寸 / 布局 */
  'block', 'sm', 'lg', 'xs', 'md', 'wide', 'full', 'row', 'col',
  'mt', 'mb', 'ml', 'mr', 'mt0', 'gap', 'tight', 'center', 'right', 'left',
  /* 配色 / 风格 */
  'ghost', 'primary', 'brand', 'outline', 'soft', 'plain', 'white',
  'mint', 'amber', 'rose', 'sky', 'violet', 'slate', 'gray', 'grey',
  'orange', 'green', 'red', 'blue',
  /* 状态 */
  'on', 'off', 'active', 'disabled', 'joined', 'followed', 'liked',
  'supervised', 'done', 'warn', 'error', 'ok', 'muted', 'loading',
  'empty', 'hidden', 'show', 'hide', 'selected', 'hover', 'focus',
  'first', 'last', 'only', 'has', 'is', 'no', 'not',
  /* 结构 */
  'tap', 'link', 'text', 'icon', 'icon-only', 'flat', 'card', 'in',
  'sec', 's', 'q', 'ico', 'main', 'side', 'body', 'head', 'foot',
  'top', 'bot', 'l', 'r', 'x', 'y',
  /* 容器词 —— navbar 是【导航栏容器】，不是控件本身 */
  'nav',
];

/* 明确表示「这是一个按钮」的基础词 */
const BTN_BASE_WORDS = ['btn', 'button'];

/* ---------------------------------------------------------------------------
 * 命名归一：不同侧的同义词
 * ---------------------------------------------------------------------------
 *   demo:  nav-back      小程序: navbar-back
 *   demo:  nav-btn       小程序: navbar-btn
 *   归一成 nav-back / nav-btn 之后两边就能对上。
 * ------------------------------------------------------------------------- */
const SYNONYMS = {
  'navbar-back': 'nav-back',
  'navbar-btn': 'nav-btn',
  'navbar-title': 'nav-title',
  'nav-id': 'nav-id',
  'nav-tier': 'nav-tier',
  'cal-fold-btn': 'fold-btn',
  'metric-tap': 'metric',
  'tl-tap': 'tl',
};

/* 把 class 串拆成词（去掉模板表达式残留） */
function tokenize(cls) {
  return String(cls || '')
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/* 基础词归一：btn / button / btn-primary / btnPrimary → 同一个基础词 */
function baseWord(w) {
  const m = w.match(/^(?:k-)?(btn|button)(?:[-_]?(primary|ghost|brand|outline|soft|danger|link|plain|sm|lg|xs|md|block))?$/i);
  if (m) return 'btn';
  return null;
}

/* 语义修饰词归一：把 btn-ghost / ghost / sm-btn 里的修饰词抽出来 */
function decorWords(tokens) {
  const out = [];
  tokens.forEach(function (w) {
    const b = baseWord(w);
    if (b) return;               /* btn 本身不是装饰词 */
    /* btn-ghost 这种：拆开 */
    const parts = w.split(/[-_]/);
    if (parts.length > 1 && baseWord(parts[0])) {
      parts.slice(1).forEach(function (p) { out.push(p.toLowerCase()); });
      return;
    }
    out.push(w.toLowerCase());
  });
  return out;
}

/* ---------------------------------------------------------------------------
 * 控件身份
 * ---------------------------------------------------------------------------
 *   返回一个【动作词集合】。集合为空 = 「这是个普通按钮，没有特定动作」。
 * ------------------------------------------------------------------------- */
function identityOf(cls) {
  const tokens = tokenize(cls);
  if (!tokens.length) return { key: 'btn', words: [] };

  /* 明显的非按钮（nav-back 其实是按钮，nav-title 不是） */
  const isButtonish = tokens.some(function (w) {
    return baseWord(w) || BTN_BASE_WORDS.indexOf(w.toLowerCase()) >= 0;
  });

  const words = [];
  tokens.forEach(function (w) {
    const lw = w.toLowerCase();
    if (baseWord(w)) return;
    if (DECOR_WORDS.indexOf(lw) >= 0) return;
    /* 拆掉前缀形式：feed-like → feed / like；cal-fold-btn → cal / fold / btn */
    const parts = lw.split(/[-_]/).filter(Boolean);
    parts.forEach(function (p) {
      if (!p) return;
      if (baseWord(p)) return;
      if (DECOR_WORDS.indexOf(p) >= 0) return;
      const norm = SYNONYMS[p] || p;
      if (words.indexOf(norm) < 0) words.push(norm);
    });
  });

  return { key: isButtonish ? 'btn' : words[0] || 'btn', words: words };
}

/* 身份串（用于展示和比对） */
function identityKey(cls) {
  const id = identityOf(cls);
  return id.words.length ? id.words.join('+') : 'btn';
}

/* ---------------------------------------------------------------------------
 * 覆盖判定
 * ---------------------------------------------------------------------------
 *   demo 需要 {back}，小程序有 {back, navbar} → 覆盖 ✅
 *   demo 需要 {cancel}，小程序只有 {btn} → 没覆盖 ❌
 *   demo 需要 {}（普通按钮），小程序有任何按钮 → 覆盖 ✅
 * ------------------------------------------------------------------------- */
function isCovered(demoWords, mpIdents) {
  /* demo 是普通按钮 → 小程序这一页只要有按钮就行 */
  if (!demoWords.length) return mpIdents.length > 0;

  return mpIdents.some(function (mp) {
    /* 小程序必须【包含】demo 的全部动作词 */
    return demoWords.every(function (w) {
      return mp.words.indexOf(w) >= 0 || mp.key === w;
    });
  });
}

module.exports = {
  tokenize: tokenize,
  identityOf: identityOf,
  identityKey: identityKey,
  isCovered: isCovered,
  DECOR_WORDS: DECOR_WORDS,
};
