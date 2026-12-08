/* ============================================================================
 * 小程序页面预览器
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   小程序的 WXML 不能直接在浏览器里跑，但每次都要开微信开发者工具
 *   截图对比太慢。这里把 WXML 转成 HTML，再用真正的 app.wxss 渲染，
 *   就能在浏览器里直接看到小程序长什么样、和 demo 并排对比。
 *
 * 【近似的地方 —— 看的时候心里有数】
 *   ① view/text  →  div/span（视觉等价）
 *   ② rpx        →  px（按 375pt 视口，1rpx = 0.5px）
 *   ③ k-icon     →  一个带尺寸的圆点占位（真图标要靠小程序运行时渲染）
 *   ④ wx:if/elif/else → 按 mock 数据展开其中一支
 *   ⑤ {{}} 表达式 → 用 mock 数据替换，支持 || 兜底和三元
 *
 * 【用法】
 *   node tools/preview.js            # 生成全部页面的预览
 *   node tools/preview.js index      # 只生成名字里含 index 的
 *   然后浏览器打开 preview/index-prep.html
 * ========================================================================== */
const fs = require('fs');
const path = require('path');

/* 【图标渲染】预览器要画出【真图标】，不能只画灰圆点 ——
 *   否则「图标有没有、颜色对不对、大小对不对」在预览里全都看不出来，
 *   只能开开发者工具才知道 —— 而开发者工具里又看不全所有页面。
 *   这里直接复用小程序那套 iconSrc()，保证预览 = 真机。 */
const { iconSrc } = require('../utils/icon');

/* ⚠️ 2026-12-06：日期格式统一复用小程序那套 utils/date.js
 *   —— 预览器跟真机必须用【同一个】格式化函数，
 *      否则预览里显示「12-03」、真机上显示别的，验收时会对不上。 */
const dateUtil = require('../utils/date');
const fmtMdShort = dateUtil.fmtMdShort;

/* 给「YYYY-MM-DD」加天数 —— 跟后端 utils.js 的 addDays 一个口径 */
function addDaysStr(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const MP_DIR = path.resolve(__dirname, '..');
const OUT_DIR = path.join(MP_DIR, 'preview');

/* -------------------------------------------------------------------------- */
/* 一、表达式求值                                                              */
/* -------------------------------------------------------------------------- */

/** 取一个路径表达式的原始值：a / a.b / a.b.c */
function resolvePath(raw, mock) {
  const parts = raw.split('.');
  let cur = mock;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

/** 求值一个字面量或路径 */
function resolveValue(expr, mock) {
  const raw = expr.trim();
  if (raw === '') return '';
  if (raw === 'null') return null;
  if (raw === 'undefined') return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return parseFloat(raw);
  if (/^'[^']*'$/.test(raw)) return raw.slice(1, -1);
  if (/^"[^"]*"$/.test(raw)) return raw.slice(1, -1);
  return resolvePath(raw, mock);
}

/** 按分隔符切分，忽略括号内和引号内的分隔符 */
function splitTopLevel(raw, sep) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    /* ⚠️ 引号里的内容不能被切开 ——
     *    'a || b' 是一个字符串字面量，不是「或」运算。 */
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    if (depth === 0 && raw.startsWith(sep, i)) {
      parts.push(cur);
      cur = '';
      i += sep.length - 1;
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

/**
 * 剥掉【包住整个表达式】的最外层括号
 *
 * 【为什么需要】
 *   嵌套三元表达式在 WXML 里常常整体套一层括号：
 *     {{item.type === 'echo' ? 'reply' : (item.type === 'like' ? 'thumbsUp' : 'message')}}
 *   递归求值时会走到 else 分支 —— 而 else 分支是
 *     (item.type === 'like' ? 'thumbsUp' : 'message')
 *   这时 findTernary 看到的 '?' 在 depth 1（因为被括号包着），
 *   找不到三元 → 当成普通路径去解析 → 拿到 undefined → 图标名解析失败。
 *
 *   所以每次求值前先把最外层那对括号脱掉，
 *   让三元能被正确识别。
 *
 * 【注意】
 *   只脱【包住整个字符串】的那一对括号。
 *   (a || b) + c 这种不能脱 —— 它的括号只包住前半段。
 *
 * @param {string} raw
 * @returns {string}
 */
function stripOuterParens(raw) {
  let s = String(raw).trim();
  while (s.length >= 2 && s.charAt(0) === '(' && s.charAt(s.length - 1) === ')') {
    /* 确认这个开括号跟结尾那个闭括号【配对】——
       也就是括号内部没有把结尾那个 ')' 提前用掉。
       扫一遍，深度回到 0 的那一刻必须正好是倒数第二个字符。 */
    let depth = 0;
    let matchedAtEnd = false;
    for (let i = 0; i < s.length; i++) {
      const c = s.charAt(i);
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) {
          matchedAtEnd = (i === s.length - 1);
          break;
        }
      }
    }
    if (!matchedAtEnd) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** 找出最外层的三元表达式 */
function findTernary(raw) {
  let depth = 0;
  let qIndex = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === '?' && depth === 0 && qIndex < 0) qIndex = i;
    else if (c === ':' && depth === 0 && qIndex >= 0) {
      return {
        cond: raw.slice(0, qIndex),
        then: raw.slice(qIndex + 1, i),
        else: raw.slice(i + 1),
      };
    }
  }
  return null;
}

/**
 * 求值一个表达式，【返回原始值】（不转字符串）。
 * 支持：a.b / a || 0 / cond ? a : b / a + 'x' + b
 */
function evalValue(expr, mock) {
  /* ⚠️ 先剥掉包住整个表达式的最外层括号 ——
   *   否则嵌套三元（cond ? a : (cond2 ? b : c)）的 else 分支
   *   会因为 '?' 在括号内（depth > 0）而识别不出来。
   *   详见 stripOuterParens 的注释。 */
  const raw = stripOuterParens(expr.trim());

  const ternary = findTernary(raw);
  if (ternary) {
    const cond = evalCondition(ternary.cond, mock);
    return evalValue(cond ? ternary.then : ternary.else, mock);
  }

  /* ⚠️ 字符串拼接要先于 || 处理
   *   WXML 里常见：
   *     {{item.depositMin + '–' + item.depositMax + ' 元'}}
   *     {{'确认支付 ¥' + depositAmount + '.00'}}
   *   之前没有这一层，拼接表达式原样输出成
   *     "item.depositMin + '–' + item.depositMax + ' 元'"
   *   —— 预览里显示的是表达式源码，不是真正要显示的内容。 */
  const concat = splitTopLevel(raw, '+');
  if (concat.length > 1) {
    return concat.map(p => {
      const v = evalValue(p, mock);
      return v === undefined || v === null ? '' : String(v);
    }).join('');
  }

  if (raw.includes('||')) {
    const parts = splitTopLevel(raw, '||');
    for (const p of parts) {
      const v = evalValue(p, mock);
      if (v !== '' && v !== undefined && v !== null && v !== false && v !== 0) {
        return v;
      }
    }
    return evalValue(parts[parts.length - 1], mock);
  }

  return resolveValue(raw, mock);
}

/* --------------------------------------------------------------------------
 * 逻辑运算符 && / ||
 * --------------------------------------------------------------------------
 * 【为什么单独拆出来】
 *   WXML 里最常见的写法是：
 *     {{step > 1 ? 'done' : (step === 1 ? 'on' : '')}}
 *     {{depositIndex === index && !item.disabled ? 'dep-pick-on' : ''}}
 *     {{item.allowed ? 'x' : 'y'}}
 *
 *   关键：&& 和 || 的优先级【低于】比较运算符，
 *   而且 == / === 的优先级【高于】&& —— 但 == / === 之间又【高于】> / <。
 *
 *   之前把比较和逻辑混在一个正则里，于是
 *     a === b && c
 *   被解析成「a === (b && c)」——
 *   结果右边求值成布尔值 true/false，跟 b 永远不相等，
 *   条件恒为 false —— 动态类名全部不生效。
 * ------------------------------------------------------------------------ */

/** 按顶层 && 切分（括号内不算） */
function splitAnd(raw) {
  return splitTopLevel(raw, '&&');
}

/** 求值一个「布尔条件」 */
function evalCondition(expr, mock) {
  let raw = expr.trim();
  if (raw === '') return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;

  /* ① 逻辑与：所有子条件都要为真 */
  if (raw.includes('&&')) {
    const parts = splitAnd(raw);
    return parts.every(p => evalCondition(p, mock));
  }

  /* ② 逻辑或：任一子条件为真即可 */
  if (raw.includes('||')) {
    const parts = splitTopLevel(raw, '||');
    return parts.some(p => evalCondition(p, mock));
  }

  /* ③ 一元否定 */
  if (raw.startsWith('!') && !raw.startsWith('!==')) {
    return !evalCondition(raw.slice(1), mock);
  }

  /* ④ 比较运算
   * ⚠️ 顺序很重要：先试 === / !==（相等），再试 > / <（大小）。
   *   因为 a === b 里的 = 不会被 > 匹配到，但反过来的顺序会出问题：
   *   `a != b` 如果先试 `!=` 再试 `>`，会误把 `!=` 拆成 `!` + `=`。
   *   所以这里按「相等类 → 关系类」的顺序试。 */
  const eq = raw.match(/^(.+?)\s*(===|!==|==|!=)\s*(.+)$/);
  if (eq) {
    const lv = evalValue(eq[1], mock);
    const rv = evalValue(eq[3], mock);
    switch (eq[2]) {
      case '===': return lv === rv;
      case '!==': return lv !== rv;
      case '==': return String(lv) === String(rv);
      case '!=': return String(lv) !== String(rv);
    }
  }

  const rel = raw.match(/^(.+?)\s*(>=|<=|>|<)\s*(.+)$/);
  if (rel) {
    const lv = evalValue(rel[1], mock);
    const rv = evalValue(rel[3], mock);
    switch (rel[2]) {
      case '>': return lv > rv;
      case '<': return lv < rv;
      case '>=': return lv >= rv;
      case '<=': return lv <= rv;
    }
  }

  const v = evalValue(raw, mock);
  if (v === '' || v === undefined || v === null) return false;
  if (v === false || v === 0) return false;
  if (v === 'false') return false;
  return true;
}

/** 把值转成展示用的字符串 */
function toText(v) {
  if (v === undefined || v === null || v === false) return '';
  if (v === true) return 'true';
  return String(v);
}

/** 去掉 {{ }} 外壳，取出里面的表达式
 *  wx:if="{{!mainFlag}}" → "!mainFlag"
 */
function unwrapBraces(raw) {
  const s = String(raw).trim();
  if (s.startsWith('{{') && s.endsWith('}}')) {
    return s.slice(2, -2).trim();
  }
  return s;
}

/* -------------------------------------------------------------------------- */
/* 二、WXML → HTML                                                            */
/* -------------------------------------------------------------------------- */

/** WXML 标签 → HTML 标签
 *
 * ⚠️【2026-12-06】这里必须跟 HTML_TAG_MAP 保持一致。
 *   原因：CSS 选择器里的标签名是按 HTML_TAG_MAP 换算的
 *   （见 wxssSelectorToHtml）——
 *   如果【渲染出来的标签】和【选择器里写的标签】对不上，
 *   那条样式在预览里就【不生效】，
 *   看起来像「样式没写」，其实只是名字对错了。
 *   —— 这就是原来 tagToHtml 只映射了 4 个、而 HTML_TAG_MAP 也只映射 4 个
 *      却能凑合工作的原因：两边【都只认这 4 个】。
 *      现在 HTML_TAG_MAP 补全了，tagToHtml 也必须补全，
 *      否则会出现【选择器写 div、渲染出来是 scroll-view】的新错位。
 */
function tagToHtml(tag) {
  switch (tag) {
    case 'view': return 'div';
    case 'text': return 'span';
    case 'image': return 'img';
    case 'button': return 'button';
    /* scroll-view 在 HTML 里没有对应标签 —— 用 div 顶上（横滚在预览里不生效，
       但版式是对的：里面的 .wf-step 是 inline-block，会自然排成一行）。 */
    case 'scroll-view': return 'div';
    /* ⚠️ 2026-12-06：下面这些必须跟 HTML_TAG_MAP 一致 */
    case 'swiper': return 'div';
    case 'swiper-item': return 'div';
    case 'cover-view': return 'div';
    case 'cover': return 'div';
    case 'movable-area': return 'div';
    case 'movable-view': return 'div';
    case 'icon': return 'span';
    case 'progress': return 'div';
    case 'slider': return 'div';
    case 'switch': return 'div';
    case 'picker': return 'div';
    case 'picker-view': return 'div';
    case 'navigator': return 'div';
    case 'camera': return 'video';
    case 'map': return 'div';
    case 'rich-text': return 'div';
    case 'slot': return 'div';
    /* 小程序的 <block> 不产生任何节点（只挂 wx:if / wx:for）——
       预览器【本来就不渲染它】，
       但这里必须给个对应值，避免走 default 分支把 <block> 漏到 HTML 里。 */
    case 'block': return 'div';
    default: return tag;
  }
}

/** 自闭合标签（HTML 里没有结束标签） */
const VOID_TAGS = new Set([
  'image', 'input', 'icon', 'progress', 'slider', 'switch', 'br', 'hr',
]);

/**
 * 主转换。
 *
 * 【元素栈】
 *   每个元素在栈里占一帧，记录：
 *     · wxmlTag / htmlTag —— 用于配对闭合
 *     · skip              —— 祖先里有没有「条件没命中」的
 *     · chainDepth        —— 建立时的分支链深度（用于判断何时收链）
 *
 * 【分支链（wx:if / wx:elif / wx:else）】
 *   这三个是【兄弟关系】，所以链的生命周期 = 「父元素关闭为止」，
 *   而不是某个元素关闭为止 —— 否则 wx:elif 还没轮到就链没了。
 *   chainDepth = 建链时栈的深度 = 父元素的深度。
 *   栈深度一旦小于 chainDepth，说明父元素关了，收链。
 */
function wxmlToHtml(src, mock) {
  let out = '';
  let i = 0;
  const stack = [];        // 元素栈
  const chains = [];       // 分支链栈（wx:if / wx:elif / wx:else 共用一条）
  const blockScopes = [];  // block 作用域栈（每个 block 指向它用的那条链）

  /** 栈顶链 */
  const topChain = () => chains[chains.length - 1];

  while (i < src.length) {
    /* --- 注释 --- */
    if (src.startsWith('<!--', i)) {
      const e = src.indexOf('-->', i);
      i = e < 0 ? src.length : e + 3;
      continue;
    }

    /* --- {{ 表达式 --- */
    if (src.startsWith('{{', i)) {
      const e = src.indexOf('}}', i);
      if (e < 0) { i = src.length; break; }
      if (!skipping()) out += toText(evalValue(src.slice(i + 2, e), mock));
      i = e + 2;
      continue;
    }

    /* --- 标签 --- */
    if (src[i] === '<') {
      /* ⚠️ 找标签结束位置时【必须跳过引号里的内容】
       *   原因：class 属性里经常有比较运算符
       *     class="wiz-dot {{step > 1 ? 'done' : 'on'}}"
       *   这里的 `>` 在引号里面 —— 如果直接用 indexOf('>')，
       *   标签会在引号中间被截断：
       *     rawTag = 'view class="wiz-dot {{step > 1 ? ...'
       *   后面的 class 名就成了乱码，预览里出现一堆 "{{...}}"。
       *
       *   正确做法：扫描时跟踪引号状态，引号里的 > 不算标签结束。 */
      const tagEnd = findTagEnd(src, i);
      if (tagEnd < 0) { i = src.length; break; }

      /* 结束标签 */
      if (src[i + 1] === '/') {
        const closeName = src.slice(i + 2, tagEnd).trim();
        /* block 没有对应标签，直接跳过 */
        if (closeName !== 'block') closeElement(closeName);
        else blockScopes.pop();
        i = tagEnd + 1;
        continue;
      }

      /* 开始标签 */
      let rawTag = src.slice(i + 1, tagEnd).trim();
      const selfClose = rawTag.endsWith('/');
      if (selfClose) rawTag = rawTag.slice(0, -1).trim();

      const spaceIdx = rawTag.search(/\s/);
      const tagName = spaceIdx < 0 ? rawTag : rawTag.slice(0, spaceIdx);
      const attrStr = spaceIdx < 0 ? '' : rawTag.slice(spaceIdx + 1);

      /* 解析属性
       * ⚠️ wx:else 是【布尔属性】（没有 = 和值），
       *    正则只认 name="value" 会漏掉它 —— 结果 wx:else 分支永远不生效。
       */
      const attrs = {};
      const attrRe = /([\w:.-]+)\s*=\s*"([^"]*)"|([\w:.-]+)\s*=\s*'([^']*)'/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const name = am[1] || am[3];
        const value = am[2] !== undefined ? am[2] : am[4];
        attrs[name] = value;
      }
      /* 布尔属性（wx:else 这类）
       * ⚠️ attrStr 里已经不含首尾的 < 和 >，
       *    所以不能要求后面还有 [\s>] —— 那样最后一个属性就匹配不到。
       *    改成：只要整段 attrStr 就是一个裸属性名，也算命中。
       */
      const boolRe = /(?:^|\s)(wx:[\w-]+|[a-zA-Z][\w-]*)(?=\s|$)/g;
      let bm;
      while ((bm = boolRe.exec(attrStr)) !== null) {
        const name = bm[1];
        if (attrs[name] === undefined) attrs[name] = '';
      }

      /* --- 分支判断 ---
       * ⚠️ wx:if / wx:elif / wx:else 是【兄弟】关系 ——
       *    每个都是独立的 <block>…</block>，但它们【共用一条链】。
       *    所以链的生命周期不是「某个 block 关闭为止」，
       *    而是「包含它们的父元素关闭为止」。
       *
       * ⚠️ 找链不能只看「链栈顶」——
       *    因为上一个分支的内容里可能有嵌套的 wx:if，
       *    它会往链栈里压一条新链，把「兄弟链」顶到下面去，
       *    结果 wx:elif 找到的是那条嵌套链，判断就全错了。
       *    所以按【父元素深度】找：同父的链才是兄弟链。
       */
      let ownActive = true;
      let chainRef = null;
      const myParentDepth = stack.length;

      /* 找同父的链（兄弟链） */
      const findSiblingChain = () => {
        for (let k = chains.length - 1; k >= 0; k--) {
          if (chains[k].parentDepth === myParentDepth) return chains[k];
        }
        return null;
      };

      if (attrs['wx:if'] !== undefined) {
        const cond = evalCondition(unwrapBraces(attrs['wx:if']), mock);
        const chain = { taken: cond, active: cond, parentDepth: myParentDepth };
        chains.push(chain);
        chainRef = chain;
        ownActive = cond;
      } else if (attrs['wx:elif'] !== undefined) {
        const chain = findSiblingChain();
        if (chain) {
          if (chain.taken) {
            chain.active = false;
          } else {
            const cond = evalCondition(unwrapBraces(attrs['wx:elif']), mock);
            chain.active = cond;
            if (cond) chain.taken = true;
          }
          ownActive = chain.active;
          chainRef = chain;
        }
      } else if (attrs['wx:else'] !== undefined) {
        const chain = findSiblingChain();
        if (chain) {
          chain.active = !chain.taken;
          if (chain.active) chain.taken = true;
          ownActive = chain.active;
          chainRef = chain;
        }
      }

      const inheritedSkip = skipping();
      const skip = inheritedSkip || !ownActive;

      /* --- block：只做分组，不输出标签 ---
       * ⚠️ block 不占元素栈（它没有对应标签），
       *    但要记住它属于哪条链 —— 子元素的 skip 状态靠这个算。
       *    owned = 本 block 自己建了链（wx:if）→ 关闭时要把链收掉；
       *    owned = false（wx:elif / wx:else）→ 用的是上一条链，不能收。
       */
      if (tagName === 'block') {
        const owned = attrs['wx:if'] !== undefined;
        blockScopes.push({ chain: chainRef, owned });
        i = tagEnd + 1;
        continue;
      }

      /* --- 自定义组件 k-* --- */
      if (tagName.startsWith('k-')) {
        i = tagEnd + 1;
        /* ⚠️ k-check 的 slot 内容（组件里的文字）要传给渲染器，
         *    所以先把组件【内部】的 WXML 渲染成 HTML。 */
        let innerHtml = '';
        if (!selfClose) {
          const closeTag = '</' + tagName + '>';
          const ce = src.indexOf(closeTag, i);
          const innerSrc = ce < 0 ? src.slice(i) : src.slice(i, ce);
          if (innerSrc.trim()) {
            innerHtml = wxmlToHtml(innerSrc, mock);
          }
          i = ce < 0 ? src.length : ce + closeTag.length;
        }
        if (!skip) out += renderCustomComponent(tagName, attrs, mock, innerHtml);
        continue;
      }

      /* --- 普通元素 --- */
      const htmlTag = tagToHtml(tagName);
      const isVoid = selfClose || VOID_TAGS.has(tagName);

      /* --- wx:for 列表 ---
       * ⚠️ 必须【在 push 栈之前】处理 ——
       *    wx:for 的元素会重复 N 次，每次都要独立地入栈/出栈。
       *    如果先入栈再展开，栈里的配对关系就乱了。
       *    这里的做法是：把整个列表【一次性渲染成字符串】，
       *    直接拼到 out 里，不进栈（因为它的内部已经闭合了）。
       */
      if (attrs['wx:for'] !== undefined && !skip) {
        const html = renderFor(src, i, tagEnd, tagName, attrs, mock, selfClose);
        out += html;
        /* 跳过整个元素（含结束标签） */
        if (!selfClose) {
          const closeStart = findElementEnd(src, i, tagName);
          if (closeStart < 0) { i = src.length; continue; }
          const gt = findTagEnd(src, closeStart);
          i = gt + 1;
        } else {
          i = tagEnd + 1;
        }
        continue;
      }

      if (!skip) {
        const attrParts = [];
        const cls = evalClassAttr(attrs.class, mock);
        if (cls.length) attrParts.push('class="' + cls.join(' ') + '"');

        Object.keys(attrs).forEach(k => {
          if (k === 'class' || k === 'slot' || k.startsWith('wx:')) return;
          let val = attrs[k];
          /* 属性值里也可能有 {{ }} */
          val = val.replace(/\{\{([^}]*)\}\}/g, (m, ex) => toText(evalValue(ex, mock)));
          if (k === 'style') attrParts.push('style="' + val + '"');
          else if (k === 'src') attrParts.push('src="' + val + '"');
          else attrParts.push('data-' + k + '="' + val + '"');
        });

        const attrHtml = attrParts.length ? ' ' + attrParts.join(' ') : '';
        /* ⚠️ slot="footer" 之类的命名插槽
         *   小程序里 slot 是给【组件的父级】用的：
         *   <k-sheet><view slot="footer">…</view></k-sheet>
         *   这个 view 会进组件的 <slot name="footer">，
         *   渲染在【面板底部】（留言半屏的输入框就靠它固定在底部）。
         *
         *   预览器渲染成普通 HTML，没有插槽概念 ——
         *   所以这里给带 slot 的元素套一层 data-slot 标记，
         *   k-sheet 的渲染器再把它摘出来放到 footer 位置。
         *   不套的话，footer 的内容会跟正文混在一起，预览里看不出来。 */
        const slotAttr = attrs.slot ? ' data-slot="' + attrs.slot + '"' : '';
        out += '<' + htmlTag + attrHtml + slotAttr + (isVoid ? ' /' : '') + '>';
      }

      if (!isVoid) {
        stack.push({ wxmlTag: tagName, htmlTag, skip, chainDepth: chains.length });
      }

      i = tagEnd + 1;
      continue;
    }

    /* --- 普通文本（里面可能夹着 {{ }}） --- */
    const next = src.indexOf('<', i);
    const rawText = next < 0 ? src.slice(i) : src.slice(i, next);
    if (!skipping()) {
      out += rawText.replace(/\{\{([^}]*)\}\}/g, (m, ex) => toText(evalValue(ex, mock)));
    }
    i = next < 0 ? src.length : next;
  }

  /* 收尾：补上还没闭合的标签 */
  for (let k = stack.length - 1; k >= 0; k--) {
    if (stack[k].htmlTag) out += '</' + stack[k].htmlTag + '>';
  }

  return out;

  /** 当前是否处于「不渲染」状态
   *  两个来源：
   *   ① 祖先元素里有条件没命中（元素栈上的 skip 标记）
   *   ② 当前所在 block 的分支链没命中
   *      —— block 本身不在元素栈上（它没标签），
   *         所以它的分支状态必须通过 blockScopes 传给子元素。
   */
  function skipping() {
    for (const f of stack) if (f.skip) return true;
    for (const s of blockScopes) if (s && s.chain && !s.chain.active) return true;
    return false;
  }

  /** 关闭一个元素 */
  function closeElement(closeName) {
    /* 从栈顶找到配对的开始标签 */
    let idx = -1;
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].wxmlTag === closeName) { idx = k; break; }
    }
    if (idx < 0) return;

    /* 依次关闭中间的标签（HTML 要求嵌套正确） */
    for (let k = stack.length - 1; k >= idx; k--) {
      const f = stack[k];
      if (!f.skip && f.htmlTag) out += '</' + f.htmlTag + '>';
      stack.pop();
    }

    /* 父元素关了 → 收掉属于这个父元素的分支链
     * ⚠️ 判据：链是在「父元素栈深度 = N」时建的（父元素占栈的第 N-1 位）。
     *    父元素一关，栈深度变成 N-1，所以要收。
     *    写成 parentDepth > stack.length（严格大于）才对 ——
     *    写成 >= 会把「还开着的父元素」的链也误收，
     *    结果 wx:else 找不到链、错误地按 else 渲染。
     * ⚠️ wx:if 的 block 关闭时【不能】收链 ——
     *    因为 wx:elif / wx:else 是它的兄弟，还在后面等着用这条链。 */
    while (chains.length && chains[chains.length - 1].parentDepth > stack.length) {
      chains.pop();
    }  }
}

/* --------------------------------------------------------------------------
 * 找标签的结束位置（跳过引号里的 >）
 * --------------------------------------------------------------------------
 * WXML 的属性值用引号包着，值里完全可能出现 >：
 *   <view class="wiz-dot {{step > 1 ? 'done' : 'on'}}">
 * 所以扫描时必须跟踪引号状态 —— 引号里的 > 不是标签结束符。
 * ------------------------------------------------------------------------ */
function findTagEnd(src, start) {
  let quote = null;
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '>') return i;
  }
  return -1;
}

/* --------------------------------------------------------------------------
 * wx:for 支持（Phase 2 新增）
 * --------------------------------------------------------------------------
 * 【为什么必须有】
 *   列表是这个小程序的主体（押金档位、周期卡片、广场信息流…），
 *   而 wx:for 不支持的话，预览里【一条列表都看不到】——
 *   页面只剩几个标题，样式对不对完全看不出来。
 *   预览工具失去了验收能力，就只是个摆设。
 *
 * 【实现方式】
 *   1. 从 wx:for="{{list}}" 取出数组
 *   2. 从 wx:for-item / wx:for-index 取出循环变量名（默认 item / index）
 *   3. 找到这个元素【自己的】结束标签，切出内部内容
 *   4. 对每一项，用「加了循环变量的 mock」递归渲染一遍
 *
 * 【坑】
 *   ① 必须按【标签名配对】找结束位置，不能用第一个同名 </xxx> ——
 *      嵌套了同名标签时会切错范围。
 *   ② 递归时要把 wx:for / wx:for-item / wx:for-index / wx:key
 *      从开始标签里【摘掉】，否则会无限递归。
 *   ③ 循环变量只在这一层生效，退出这一层要还原 ——
 *      所以每项都基于【外层 mock】复制一份，而不是在原对象上加。
 * ------------------------------------------------------------------------ */

/** 找到与 start 处开始标签配对的结束标签位置（返回该结束标签的起始下标） */
function findElementEnd(src, start, tagName) {
  const openEnd = findTagEnd(src, start);
  if (openEnd < 0) return -1;

  /* 自闭合 —— 没有内容也没有结束标签 */
  const rawOpen = src.slice(start + 1, openEnd).trim();
  if (rawOpen.endsWith('/')) return openEnd + 1;

  let depth = 1;
  let i = openEnd + 1;

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) return -1;
    const gt = findTagEnd(src, lt);
    if (gt < 0) return -1;

    if (src[lt + 1] === '/') {
      const name = src.slice(lt + 2, gt).trim();
      if (name === tagName) {
        depth--;
        if (depth === 0) return lt;
      }
    } else {
      const raw = src.slice(lt + 1, gt).trim();
      const selfClose = raw.endsWith('/');
      const name = (raw.match(/^([\w-]+)/) || [, ''])[1];
      if (!selfClose && name === tagName) depth++;
    }
    i = gt + 1;
  }
  return -1;
}

/** 从开始标签的原始文本里摘掉 wx:for 相关属性 */
function stripForAttrs(openTag) {
  return openTag
    .replace(/\s*wx:for\s*=\s*"[^"]*"/g, '')
    .replace(/\s*wx:for-item\s*=\s*"[^"]*"/g, '')
    .replace(/\s*wx:for-index\s*=\s*"[^"]*"/g, '')
    .replace(/\s*wx:key\s*=\s*"[^"]*"/g, '');
}

/**
 * 渲染一个带 wx:for 的元素
 * @returns {string} HTML
 */
function renderFor(src, start, tagEnd, tagName, attrs, mock, selfClose) {
  const listExpr = unwrapBraces(attrs['wx:for'] || '');
  const list = evalValue(listExpr, mock);
  if (!Array.isArray(list)) return '';

  const itemName = attrs['wx:for-item'] ? unwrapBraces(attrs['wx:for-item']) : 'item';
  const indexName = attrs['wx:for-index'] ? unwrapBraces(attrs['wx:for-index']) : 'index';

  /* 自闭合元素（如 <image wx:for=... />）—— 没有内容，直接按次数输出 */
  if (selfClose) {
    const openTag = stripForAttrs(src.slice(start, tagEnd + 1));
    return list.map((item, idx) => {
      const scoped = Object.assign({}, mock);
      scoped[itemName] = item;
      scoped[indexName] = idx;
      return wxmlToHtml(openTag, scoped);
    }).join('');
  }

  const closeStart = findElementEnd(src, start, tagName);
  if (closeStart < 0) return '';

  const openTag = stripForAttrs(src.slice(start, tagEnd + 1));
  const inner = src.slice(tagEnd + 1, closeStart);
  const closeTag = '</' + tagName + '>';

  return list.map((item, idx) => {
    /* ⚠️ 每项都基于【外层 mock】复制一份 ——
     *    直接改原对象的话，最后一项的值会漏到兄弟作用域里。 */
    const scoped = Object.assign({}, mock);
    scoped[itemName] = item;
    scoped[indexName] = idx;
    return wxmlToHtml(openTag + inner + closeTag, scoped);
  }).join('');
}

/* --------------------------------------------------------------------------
 * class 属性求值（Phase 2 修复）
 * --------------------------------------------------------------------------
 * 【为什么需要】
 *   WXML 里的 class 经常是「静态类名 + 动态类名」混排：
 *     <view class="check {{agreed ? 'check-on' : ''}}">
 *     <view class="dep-pick {{item.disabled ? 'dep-pick-lock' : ''}} ...">
 *
 *   原来的实现只是 `attrs.class.split(/\s+/)`，
 *   {{...}} 整段被当成一个「类名」原样输出 —— 于是：
 *     class="check {{agreed ? 'check-on' : ''}}"
 *   渲染出来是
 *     class="check {{agreed ? 'check-on' : ''}}"
 *   结果：
 *     ① 动态状态（选中/锁定/高亮）全部【不生效】
 *     ② 预览里出现一堆 "{{...}}" 的脏字符
 *   —— 预览就失去了「肉眼验收」的意义。
 *
 * 【怎么处理】
 *   把 class 字符串按 {{ }} 切开：
 *     静态部分 → 直接当类名
 *     {{expr}} → 求值；结果是字符串就当类名；是 false/undefined/null 就跳过
 *   三元表达式返回的类名带空格时会拆成多个类 —— 这是对的
 *   （小程序里 class="{{a ? 'x y' : ''}}" 也是两个类名）。
 * ------------------------------------------------------------------------ */
function evalClassAttr(raw, mock) {
  if (!raw) return [];
  const out = [];

  /* ⚠️ 必须【按原文顺序】收集，不能「先收集动态、再收集静态」。
   *    小程序的 class 是【顺序敏感】的 —— 同样是两个类，
   *    "check check-on" 和 "check-on check" 的优先级不一样
   *    （WXSS 里同优先级按出现顺序，后写的赢）。
   *    顺序反了，预览看到的颜色和真机就可能不一样。 */
  const parts = raw.split(/(\{\{[\s\S]*?\}\})/);
  parts.forEach(part => {
    const m = part.match(/^\{\{([\s\S]*?)\}\}$/);
    if (m) {
      const v = evalValue(m[1], mock);
      if (v === undefined || v === null || v === false || v === true) return;
      String(v).split(/\s+/).filter(Boolean).forEach(c => out.push(c));
      return;
    }
    part.split(/\s+/).filter(Boolean).forEach(c => out.push(c));
  });

  return out;
}

/* 组件属性求值：把 {{...}} 表达式换成实际值
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   组件的属性写在 WXML 里时是表达式：
 *     <k-seg items="{{views}}" value="{{view}}" />
 *   不求值的话，拿到的就是字面量字符串 "{{views}}"，
 *   渲染出来会是空的。
 *
 * ⚠️【注意：数组/对象属性必须【原样保留】，不能转成字符串】
 *   k-seg 的 items、k-picker 的 range 都是数组 ——
 *   一旦用 String() 转成 "…,…,…"，数组就散了，渲染不出选项。
 *   所以这里返回【原始值】，由调用方按需再转字符串。
 * --------------------------------------------------------------------- */
function evalAttr(raw, mock) {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  /* 整串就是一个 {{...}} → 直接返回原始值（可能是数组/对象） */
  const whole = s.match(/^\{\{([\s\S]*)\}\}$/);
  if (whole) return evalValue(whole[1], mock);
  /* 混合了字面量和表达式 → 只有字符串场景才这么用 */
  return s.replace(/\{\{([^}]*)\}\}/g, function (m, ex) {
    const v = evalValue(ex, mock);
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return '';
    return toText(v);
  });
}

/* 从属性里取一个「可能带表达式」的值
 * ⚠️ 返回【原始值】—— 数组/对象保持原样，不要转字符串 */
function attrValue(attrs, name, mock) {
  if (attrs[name] === undefined) return undefined;
  return evalAttr(attrs[name], mock);
}

/* 取一个「一定是字符串」的属性值 */
function attrStr(attrs, name, mock) {
  const v = attrValue(attrs, name, mock);
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') return '';
  return String(v);
}

/**
 * HTML 转义
 * ---------------------------------------------------------------------------
 *   昵称、签名这些是用户自己输入的，可能带 < > & " ，
 *   直接塞进 HTML 会破坏结构（甚至被当成标签执行）。
 *   预览器要【原样显示】用户输入，所以必须转义。
 */
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------------------------------------------------------------------------
 * 摘出命名插槽的内容
 * ---------------------------------------------------------------------------
 *   小程序里 <view slot="footer">…</view> 作为 k-sheet 的子节点，
 *   内容会进组件的 <slot name="footer"> —— 也就是【面板底部】。
 *
 *   预览器渲染成普通 HTML，没有插槽概念。
 *   所以这里用「带 data-slot 属性的元素」当标记，
 *   把它的【整块 HTML（含子元素）】摘出来，
 *   剩下的部分才是「正文」。
 *
 *   返回：{ matched: 插槽内容, rest: 正文 }
 * ------------------------------------------------------------------------- */
function extractSlot(html, slotName) {
  const marker = 'data-slot="' + slotName + '"';
  const idx = html.indexOf(marker);
  if (idx < 0) return { matched: '', rest: html };

  /* 往前找这个元素的开始标签 */
  const start = html.lastIndexOf('<', idx);
  if (start < 0) return { matched: '', rest: html };

  /* 找配对的结束标签 —— 从 start 开始数 <div>/</div> 的平衡 */
  const tagName = (html.slice(start).match(/^<([\w-]+)/) || [])[1];
  if (!tagName) return { matched: '', rest: html };

  const openRe = new RegExp('<' + tagName + '(?=[\\s>])', 'g');
  const closeRe = new RegExp('</' + tagName + '>', 'g');
  let depth = 0;
  let end = -1;
  let pos = start;
  while (pos < html.length) {
    openRe.lastIndex = pos;
    closeRe.lastIndex = pos;
    const o = openRe.exec(html);
    const c = closeRe.exec(html);
    if (!c) break;
    if (o && o.index < c.index) {
      depth++;
      pos = o.index + o[0].length;
    } else {
      depth--;
      pos = c.index + c[0].length;
      if (depth === 0) { end = pos; break; }
    }
  }
  if (end < 0) return { matched: '', rest: html };

  const matched = html.slice(start, end);
  const rest = html.slice(0, start) + html.slice(end);
  return { matched: matched, rest: rest };
}

/** 渲染自定义组件
 * ---------------------------------------------------------------------------
 * 【为什么不能只输出一个占位】
 *   预览器的意义是「不用开开发者工具就能肉眼验收」。
 *   如果 k-picker 渲染成一行文字「k-picker」，那下拉框长什么样、
 *   勾选框勾上是什么颜色、分段控件选中态对不对 —— 全都看不到。
 *   所以这里把每个组件的【最终视觉】直接模拟出来。
 * ------------------------------------------------------------------------- */
function renderCustomComponent(tagName, attrs, mock, innerHtml) {
  /* --- k-icon：画真图标（复用小程序的 iconSrc，预览=真机）--- */
  if (tagName === 'k-icon') {
    const size = attrs.size || '32';
    const name = attrStr(attrs, 'name', mock);
    const color = attrStr(attrs, 'color', mock) || '#FF6B00';
    const src = name ? iconSrc(name, color) : '';
    if (!src) {
      return `<span class="preview-icon preview-icon-missing" style="width:${size}px;height:${size}px;"></span>`;
    }
    return `<img class="preview-icon" src="${src}" style="width:${size}px;height:${size}px;" alt="" />`;
  }

  /* --- k-sheet：底部半屏抽屉 ---
   * 【为什么现在才渲染它】
   *   以前留言区在 k-sheet 里，但预览器不解析组件内部，
   *   预览里只有一个「k-sheet」的占位文字 —— 改排版根本没地方看。
   *   现在把 k-sheet 的最终视觉模拟出来（含 badge 标题形态），
   *   留言区改完能直接在浏览器里肉眼验收。
   *
   * 【⚠️ .sheet-body 必须【嵌在 .sheet-mask 里面】——
   *   .sheet-mask 是 display:flex + align-items:flex-end，
   *   只有嵌进去才会被压到屏幕底部。
   *   写成兄弟节点的话会变成普通流式布局（预览里就飘在页面中间）。 */
  if (tagName === 'k-sheet') {
    if (attrs.visible === 'false' || attrs.visible === undefined) return '';

    const title = attrStr(attrs, 'title', mock);
    const sub = attrStr(attrs, 'sub', mock);
    const badge = attrStr(attrs, 'badge', mock);
    const badgeIcon = attrStr(attrs, 'badge-icon', mock) || 'list';
    const scrollable = attrStr(attrs, 'scrollable', mock) === '1';

    /* 标题行：badge 模式（数字 + 图标）优先于普通标题 */
    let headInner;
    if (badge !== '') {
      const icon = iconSrc(badgeIcon, '#B3A79A');
      headInner =
        '<div class="sheet-title-row">' +
          '<div class="sheet-badge-row">' +
            '<span class="sheet-badge-n">' + escapeHtml(badge) + '</span>' +
            (icon ? '<img class="preview-icon" src="' + icon + '" style="width:15px;height:15px;" alt="" />' : '') +
          '</div>' +
        '</div>';
    } else {
      headInner = '<div class="sheet-title-row"><span class="sheet-title">' + escapeHtml(title) + '</span></div>';
    }
    if (sub) headInner += '<div class="sheet-sub">' + escapeHtml(sub) + '</div>';

    /* ⚠️ 把 footer 插槽的内容【摘出来】（2026-12-05）
     *   小程序里 <view slot="footer"> 会进组件的 <slot name="footer">，
     *   渲染在【面板底部】—— 留言半屏的输入框就靠它固定在底部。
     *   预览器没有插槽概念，得手动摘出来放到对应的位置，
     *   否则 footer 内容会跟正文混在滚动区里，看不出「固定在底部」的效果。 */
    const split = extractSlot(innerHtml || '', 'footer');
    const footerInner = split.matched;
    const mainInner = split.rest;

    const bodyClass = scrollable ? 'sheet-body sheet-body-scroll' : 'sheet-body';
    const bodyInner = scrollable
      /* ⚠️ 小程序的 <scroll-view> 自带滚动能力，
       *   预览里它被映射成普通 <div> —— 普通 div 默认 overflow:visible，
       *   内容溢出去而不是滚动（scrollTop 设了也没反应）。
       *   所以这里手动补 overflow-y:auto，让预览里的滚动行为跟真机一致。 */
      ? '<div class="sheet-scroll" style="overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;">' + mainInner + '</div>'
      : mainInner;

    /* 底部固定区 —— 只有可滚动模式才有 */
    const footerBlock = (scrollable && footerInner)
      ? '<div class="sheet-footer">' + footerInner + '</div>'
      : '';

    return '<div class="sheet-mask">' +
      '<div class="' + bodyClass + '">' +
        '<div class="sheet-handle"></div>' +
        '<div class="sheet-head">' + headInner +
          '<div class="sheet-close"><span class="sheet-close-x">✕</span></div>' +
        '</div>' +
        bodyInner +
        footerBlock +
      '</div>' +
    '</div>';
  }

  /* --- k-dialog：居中弹窗 --- */
  if (tagName === 'k-dialog') {
    if (attrs.visible === 'false' || attrs.visible === undefined) return '';
    return `<div class="preview-dialog">${attrs.title || ''}</div>`;
  }

  /* --- k-picker：下拉选择（对应 demo 的 .select）--- */
  if (tagName === 'k-picker') {
    const label = attrStr(attrs, 'label', mock);
    const required = attrStr(attrs, 'required', mock) === 'true';
    const range = attrValue(attrs, 'range', mock);
    const value = attrStr(attrs, 'value', mock);
    const valueKey = attrs['value-key'] || '';
    let display = '';
    if (Array.isArray(range) && range.length) {
      const hit = range.find(function (it) {
        if (it === null || it === undefined) return false;
        const v = (typeof it === 'object') ? it[valueKey || 'label'] : it;
        return String(v) === String(value);
      });
      const pick = hit !== undefined ? hit : range[0];
      display = String((typeof pick === 'object') ? pick[valueKey || 'label'] : pick);
    }
    const labelHtml = label
      ? '<div class="field-label"><span>' + label + '</span>' +
        (required ? '<span class="req">*</span>' : '') + '</div>'
      : '';
    return '<div class="field k-picker-field">' + labelHtml +
      '<div class="select k-picker"><div class="k-picker-box">' +
      '<span class="k-picker-text' + (display ? '' : ' k-picker-ph') + '">' +
      (display || (attrs.placeholder || '请选择')) + '</span>' +
      '<span class="preview-icon" style="width:24px;height:24px;"></span>' +
      '</div></div></div>';
  }

  /* --- k-check：勾选框（对应 demo 的 label.check）--- */
  if (tagName === 'k-check') {
    const checked = attrStr(attrs, 'checked', mock) === 'true';
    const cls = evalClassAttr(attrs.cls, mock);
    const clsAttr = cls.length ? ' ' + cls.join(' ') : '';
    /* slot 内容 —— 组件内部的文字 */
    const body = innerHtml
      ? innerHtml.replace(/<div class="check-body">|<\/div>/g, '')
      : '';
    /* ⚠️ 2026-12-06：结构跟组件保持一致 ——
     *   方框外面多了一层 .k-check-box（position:relative），
     *   原生 checkbox 就靠它定位到方框上。
     *   —— 预览里虽然不能真勾选，但【结构必须一致】，
     *      不然量出来的间距/宽度跟真机对不上。 */
    return '<div class="check k-check' + (checked ? ' check-on' : '') + clsAttr + '">' +
      '<div class="k-check-box">' +
        '<div class="box">' + (checked ? ICON_CHECK : '') + '</div>' +
      '</div>' +
      '<div class="check-body">' + body + '</div></div>';
  }

  /* --- k-seg：分段控件（对应 demo 的 .seg）--- */
  if (tagName === 'k-seg') {
    const items = attrValue(attrs, 'items', mock);
    const value = attrStr(attrs, 'value', mock);
    const cls = evalClassAttr(attrs.cls, mock);
    const clsAttr = cls.length ? ' ' + cls.join(' ') : '';
    let btns = '';
    if (Array.isArray(items)) {
      items.forEach(function (it) {
        const key = (it && typeof it === 'object') ? (it.key !== undefined ? it.key : it.value) : it;
        const label = (it && typeof it === 'object') ? (it.label !== undefined ? it.label : it.name) : it;
        const on = String(key) === String(value) ? ' on' : '';
        btns += '<button class="seg-item' + on + '">' + (label === undefined ? '' : label) + '</button>';
      });
    }
    return '<div class="seg' + clsAttr + '">' + btns + '</div>';
  }

  /* --- k-wechat-profile：微信昵称头像资料卡（底部半屏）---
   * 【为什么要单独渲染】
   *   这是个【复合组件】（内部还有 k-sheet 半屏 + input + button），
   *   预览器不解析组件内部，所以这里把它的最终视觉直接模拟出来，
   *   才能在浏览器里肉眼验收「弹窗长什么样、字段排得对不对」。
   */
  if (tagName === 'k-wechat-profile') {
    if (attrs.visible === 'false' || attrs.visible === undefined) return '';
    const nick = attrStr(attrs, 'initial-nickname', mock);
    const avatar = attrStr(attrs, 'initial-avatar-url', mock);
    const required = attrStr(attrs, 'required', mock) === 'true';

    /* 头像：有图显示图，没图显示加号占位 */
    const avatarInner = avatar
      ? '<img class="wp-avatar-img" src="' + avatar + '" alt="" />'
      : '<span class="preview-icon" style="width:20px;height:20px;"></span>';

    /* 昵称：有值显示值，没值显示 placeholder */
    const nickText = nick
      ? escapeHtml(nick)
      : '<span class="wp-ph">点一下，可用微信昵称</span>';
    /* 必填模式没有「以后再说」 */
    const skipBtn = required
      ? ''
      : '<button class="btn btn-ghost wp-btn">以后再说</button>';

    return '<div class="preview-sheet-wrap">' +
      /* ⚠️ .sheet-body 必须【嵌在 .sheet-mask 里面】——
         .sheet-mask 是 display:flex + align-items:flex-end，
         只有嵌进去才会被压到屏幕底部。
         写成兄弟节点的话会变成普通流式布局（预览里就飘在页面中间）。 */
      '<div class="sheet-mask">' +
        '<div class="sheet-body">' +
          '<div class="sheet-handle"></div>' +
          '<div class="sheet-head">' +
            '<div><div class="sheet-title">完善你的资料</div>' +
            '<div class="sheet-sub">取个昵称、挑张头像，围观的人才认得出你</div></div>' +
          '</div>' +
          '<div class="wp-body">' +
            '<div class="wp-field"><div class="wp-label">昵称</div>' +
              '<div class="wp-nickname">' + nickText + '</div></div>' +
            '<div class="wp-field"><div class="wp-label">头像</div>' +
              '<div class="wp-avatar-row">' +
                '<div class="wp-avatar-btn">' + avatarInner + '</div>' +
                '<div class="wp-avatar-hint">点头像，从微信里挑一张</div>' +
              '</div></div>' +
            '<div class="wp-acts">' + skipBtn +
              '<button class="btn wp-btn' + (required ? ' wp-btn-main' : '') + '">保存</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div></div>';
  }

  /* --- k-witnessList：我见证过的 Flag（半屏）---
   * 【为什么要单独渲染】
   *   这是个【复合组件】（内部是 k-sheet 半屏 + 分组列表），
   *   预览器不解析组件内部 —— 不单独渲染的话，
   *   预览里只会出现一个「k-witnessList」的占位文字，
   *   根本看不出半屏长什么样、分组对不对。
   *
   *   数据来自 mock 的 witnessGroups（跟真实页面一样的结构）。
   */
  if (tagName === 'k-witnessList') {
    if (attrs.visible === 'false' || attrs.visible === undefined) return '';
    const groups = attrValue(attrs, 'groups', mock) || [];
    return renderWitnessList(groups);
  }

  return `<span class="preview-custom">${tagName}</span>`;
}

/* ---------------------------------------------------------------------------
 * k-witnessList 的预览渲染
 * ---------------------------------------------------------------------------
 *   复用真实组件的口径（进行中 = prep/running/settling），
 *   这样预览里看到的分组跟真机一致。
 * ------------------------------------------------------------------------- */
const WL_ACTIVE = ['prep', 'running', 'settling'];

const WL_PILL = {
  prep: 'status-pill-soon',
  running: 'status-pill-live',
  settling: 'status-pill-soon',
  success: 'status-pill-live',
  failed: 'status-pill-done',
  cancelled: 'status-pill-done',
};

function renderWitnessList(groups) {
  const active = [];
  const ended = [];
  (groups || []).forEach(function (g) {
    const owner = g.owner || {};
    const name = owner.name || '某人';
    const title = g.title || '';
    const shortTitle = title.length > 14 ? title.slice(0, 14) + '…' : title;
    const item = {
      flagId: g.flagId,
      name: name,
      initial: name ? name[0] : '?',
      avatar: owner.avatar || '',
      title: shortTitle,
      progText: (Number(g.checkedDays) || 0) + '/' + (Number(g.totalDays) || Number(g.days) || 0) + ' 天',
      statusText: g.statusText || g.status || '',
      pillCls: WL_PILL[g.status] || 'status-pill-done',
    };
    if (WL_ACTIVE.indexOf(g.status) >= 0) active.push(item);
    else ended.push(item);
  });

  function rows(list) {
    return list.map(function (it) {
      const ava = it.avatar
        ? '<img class="wl-ava" src="' + escapeHtml(it.avatar) + '" alt="" />'
        : '<div class="avatar avatar-sm">' + escapeHtml(it.initial) + '</div>';
      return '<div class="row tap">' +
        '<div class="row-ava">' + ava + '</div>' +
        '<div class="row-main">' +
          '<div class="row-title">' + escapeHtml(it.name + ' · ' + it.title) + '</div>' +
          '<div class="row-sub">' + escapeHtml(it.progText) + '</div>' +
        '</div>' +
        '<div class="status-pill ' + it.pillCls + '">' + escapeHtml(it.statusText) + '</div>' +
      '</div>';
    }).join('');
  }

  function section(title, list) {
    if (!list.length) return '';
    return '<div class="wl-sec">' +
      '<div class="section-head">' +
        '<div class="section-title">' + title + '</div>' +
        '<div class="section-sub">' + list.length + ' 个</div>' +
      '</div>' +
      '<div class="list">' + rows(list) + '</div>' +
    '</div>';
  }

  const total = active.length + ended.length;
  let body;
  if (!total) {
    body = '<div class="empty">还没见证过任何 Flag</div>';
  } else {
    body = section('进行中', active) + section('已结束', ended);
  }

  /* ⚠️ .sheet-body 必须【嵌在 .sheet-mask 里面】——
     .sheet-mask 是 display:flex + align-items:flex-end，
     只有嵌进去才会被压到屏幕底部。 */
  return '<div class="sheet-mask">' +
    '<div class="sheet-body sheet-body-scroll">' +
      '<div class="sheet-handle"></div>' +
      '<div class="sheet-head">' +
        '<div class="sheet-title">我见证过的 Flag</div>' +
        '<div class="sheet-sub">共 ' + total + ' 个</div>' +
      '</div>' +
      '<div class="sheet-scroll">' + body + '</div>' +
    '</div>' +
  '</div>';
}

/* 打勾图标（对齐 demo 的 ICON.check） */
const ICON_CHECK =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" ' +
  'stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M20 6L9 17l-5-5"/></svg>';

/* -------------------------------------------------------------------------- */
/* 三、CSS：rpx → px                                                         */
/* -------------------------------------------------------------------------- */

function rpxToPx(css) {
  /* 375pt 视口下 1rpx = 0.5px */
  return css.replace(/(-?[\d.]+)rpx/g, (m, n) => {
    const v = parseFloat(n) / 2;
    return (Math.round(v * 100) / 100) + 'px';
  });
}

/* --------------------------------------------------------------------------
 * WXSS 选择器 → HTML 选择器
 *   小程序里 <view> 是 <view>、<text> 是 <text>；
 *   预览时它们被转成了 <div> / <span>，
 *   所以 WXSS 里的 `view` / `text` 选择器要跟着换成 div / span，
 *   否则像 `.bar>view` 这种规则在预览里不生效（看着像样式没写，其实写了）。
 *
 * ⚠️【2026-12-06 修的坑：整条规则被一个标签拖垮】
 *   原来的写法是「把标签名换成 HTML_TAG_MAP[tag]」，
 *   而 HTML_TAG_MAP 只定义了 view/text/image/button 四个。
 *   别的标签（scroll-view / swiper / input / textarea / block …）
 *   一查就是 undefined —— 于是选择器被改写成：
 *       view, text, button, input, textarea, image, scroll-view, swiper, undefined
 *
 *   【为什么这是个大问题】
 *     CSS 里【任何一个选择器无效，整条规则就作废】——
 *     浏览器会把整条声明丢掉，不是只丢掉 invalid 的那一部分。
 *     而这条规则正是 app.wxss 里的【全局 box-sizing: border-box】：
 *         view, text, button, input, textarea, image, scroll-view, swiper, swiper-item {
 *           box-sizing: border-box;
 *         }
 *     —— 于是【整个预览里所有元素都退回 content-box】，
 *        凡是写了 width:100% + padding 的地方，宽度都会【比真机宽出一截】。
 *        （真机小程序里是 border-box。）
 *     预览里量出来的尺寸跟真机对不上 —— 之前几次「间距不对」的判断，
 *     有一半是被这个污染过的。
 *
 * 【修法】
 *   把所有会用到的标签都补进 HTML_TAG_MAP（见下面），
 *   并且对【真的没有对应 HTML 标签】的（block / swiper-item 等）
 *   用【同义的 HTML 标签】代替，而不是 undefined：
 *     · block      → div      （小程序里 <block> 不产生节点，只做 wx:if 分支；
 *                              预览器本来就不渲染它，见 tagToHtml 的 default 分支）
 *     · swiper-item→ div
 *     · scroll-view→ div      （预览里横滚不生效，但版式要对）
 *     · input/textarea→ 保持原样（HTML 里有同名标签）
 *   —— 宁可映射成一个「看起来差不多」的标签，也不能留 undefined。
 * ------------------------------------------------------------------------- */
function wxssSelectorToHtml(css) {
  return css.replace(/(^|[\s>+~])(view|text|image|button|scroll-view|swiper|swiper-item|cover-view|cover|movable-area|movable-view|icon|progress|slider|switch|input|textarea|form|label|picker|picker-view|navigator|video|audio|camera|canvas|map|rich-text|slot|block)(?=[\s>+~:.]|$)/g,
    (m, pre, tag) => pre + (HTML_TAG_MAP[tag] || 'div'));
}

/* 小程序标签 → HTML 标签（必须和 tagToHtml 保持一致）
 *
 * ⚠️【2026-12-06】这里必须【列全】——
 *   少了任何一个，上面的 wxssSelectorToHtml 就会把它替换成 undefined，
 *   然后【整条 CSS 规则作废】（CSS 的规则：一个选择器无效 = 整条丢弃）。
 *   —— 曾经就因为少了 scroll-view / swiper-item，
 *      app.wxss 的全局 box-sizing:border-box 整条失效，
 *      预览里所有元素退回 content-box，量出来的宽度全都不准。
 *
 *   映射原则：
 *     · 小程序里【不产生节点】的（block）→ div（只是占位，版式上等价）
 *     · HTML 里【没有同名标签】的（swiper-item / movable-area …）→ div
 *     · HTML 里【有同名标签】的（input / textarea / label …）→ 原样
 */
const HTML_TAG_MAP = {
  view: 'div',
  text: 'span',
  image: 'img',
  button: 'button',
  /* ---- 以下是 2026-12-06 补全的：原来漏掉 → undefined → 整条规则作废 ---- */
  'scroll-view': 'div',
  swiper: 'div',
  'swiper-item': 'div',
  'cover-view': 'div',
  cover: 'div',
  'movable-area': 'div',
  'movable-view': 'div',
  icon: 'span',
  progress: 'div',
  slider: 'div',
  switch: 'div',
  input: 'input',
  textarea: 'textarea',
  form: 'form',
  label: 'label',
  picker: 'div',
  'picker-view': 'div',
  navigator: 'div',
  video: 'video',
  audio: 'audio',
  camera: 'video',
  canvas: 'canvas',
  map: 'div',
  'rich-text': 'div',
  slot: 'div',
  /* ⚠️ 小程序的 <block> 不产生任何节点（只用来挂 wx:if / wx:for），
   *   预览器本来就不渲染它 —— 但【选择器里】必须有个对应，
   *   否则会退化成 undefined 把整条规则带崩。 */
  block: 'div',
};

/* -------------------------------------------------------------------------- */
/* 四、Mock 数据                                                              */
/* -------------------------------------------------------------------------- */

const MOCKS = {
  /* ==================================================================
   * 广场（Phase 2）
   * ------------------------------------------------------------------
   * 【为什么要拆成 3 个 mock】
   *   广场有三个内容视图，视觉结构完全不同：
   *     · square         —— 推荐流（双列瀑布流）
   *     · square-follow  —— 关注的人（同样是双列，但卡片上多「已关注」角标）
   *     · square-recruit —— 招募中（一列横条，不是双列卡片）
   *   只给一个 mock 的话，招募横条那个结构根本没被肉眼验收过。
   * ================================================================== */
  'square': {
    view: 'rec',
    /* ⚠️ 2026-12-05：广场页的头部（标题栏 + 标签行）现在是【吸顶】的，
       top 由 statusBarHeight 决定。
       预览里这个值是空的 → style="top:px" 是个无效值，
       浏览器就当成 top:auto，吸顶效果看不出来。
       这里给一个典型 iPhone 值（44px），好验收吸顶对不对。 */
    statusBarHeight: 44,
    views: [
      { key: 'rec', label: '推荐' },
      { key: 'follow', label: '关注的人' },
      { key: 'recruit', label: '招募中' },
    ],
    list: [
      {
        id: 'flg_a',
        title: '婚礼前瘦到能穿回那件西装',
        user: { id: 'usr_a', name: '林小满', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/1be2d1a7200567ab4e583bd4.jpg' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/1be2d1a7200567ab4e583bd4.jpg',
        startWeight: 68.4,
        curWeight: 66.1,
        targetWeight: 63.4,
        days: 30,
        totalDays: 30,
        leftDays: 18,
        status: 'running',
        statusText: '进行中',
        pillCls: 'status-pill-live',
        tier: 'T2',
        depositPaid: 500,
        deposit: 500,
        isZeroDeposit: false,
        depositText: '500 元',
        checkedDays: 12,
        prog: 40,
        barCls: 'mint',
        progText: '12/30天 · 剩18天',
        watchCount: 21,
        supervisorCount: 21,
        likeCount: 138,
        witnessCount: 3,
        cover: 'demo/assets/checkin/ck01.jpg',
        myLike: false,
        mySupervise: false,
        myFollow: false,
        myWitness: false,
        recruiting: false,
        recruitId: '',
        recruitSlots: 0,
        myApplied: false,
        remainText: '',
        remainUrgent: false,
      },
      {
        id: 'flg_b',
        title: '90 天，把体脂率压到 18% 以内',
        user: { id: 'usr_b', name: '周野', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/0825f5b894c12d939c92671b.png' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/0825f5b894c12d939c92671b.png',
        startWeight: 72.5,
        curWeight: 66.8,
        targetWeight: 63.2,
        days: 90,
        totalDays: 90,
        leftDays: 38,
        status: 'running',
        statusText: '进行中',
        pillCls: 'status-pill-live',
        tier: 'T3',
        depositPaid: 2000,
        deposit: 2000,
        isZeroDeposit: false,
        depositText: '2000 元',
        checkedDays: 52,
        prog: 58,
        barCls: 'mint',
        progText: '52/90天 · 剩38天',
        watchCount: 64,
        supervisorCount: 64,
        likeCount: 402,
        witnessCount: 5,
        cover: '',
        myLike: true,
        mySupervise: true,
        myFollow: true,
        myWitness: false,
        recruiting: false,
        recruitId: '',
        recruitSlots: 0,
        myApplied: false,
        remainText: '',
        remainUrgent: false,
      },
      {
        id: 'flg_c',
        title: '14 天，把体脂秤上的数字甩掉 2 斤',
        user: { id: 'usr_c', name: '苏晓', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/15926fd2a2c41d0cbe2d9549.webp' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/15926fd2a2c41d0cbe2d9549.webp',
        startWeight: 56.2,
        curWeight: null,
        targetWeight: 55.2,
        days: 14,
        totalDays: 14,
        leftDays: 14,
        status: 'prep',
        statusText: '筹备中',
        pillCls: 'status-pill-soon',
        tier: 'T1',
        depositPaid: 0,
        deposit: 0,
        isZeroDeposit: true,
        depositText: '首次免费',
        checkedDays: 0,
        prog: 0,
        barCls: 'mint',
        progText: '0/14天 · 剩14天',
        watchCount: 8,
        supervisorCount: 8,
        likeCount: 26,
        witnessCount: 1,
        cover: 'demo/assets/checkin/ck03.jpg',
        myLike: false,
        mySupervise: false,
        myFollow: true,
        myWitness: false,
        recruiting: true,
        recruitId: 'rct_a',
        recruitSlots: 3,
        myApplied: false,
        remainText: '5:39',
        remainUrgent: true,
      },
      {
        id: 'flg_d',
        title: '30 天，不吃夜宵，把体重拉回 60',
        user: { id: 'usr_d', name: '老陈', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/b05bed1946914d685d1ef0ec.jpg' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/b05bed1946914d685d1ef0ec.jpg',
        startWeight: 62.8,
        curWeight: 61.4,
        targetWeight: 60,
        days: 30,
        totalDays: 30,
        leftDays: 9,
        status: 'settling',
        statusText: '即将结算',
        pillCls: 'status-pill-soon',
        tier: 'T2',
        depositPaid: 800,
        deposit: 800,
        isZeroDeposit: false,
        depositText: '800 元',
        checkedDays: 21,
        prog: 70,
        barCls: 'amber',
        progText: '21/30天 · 剩9天',
        watchCount: 33,
        supervisorCount: 33,
        likeCount: 91,
        witnessCount: 4,
        cover: 'demo/assets/checkin/ck05.jpg',
        myLike: false,
        mySupervise: false,
        myFollow: false,
        myWitness: false,
        recruiting: false,
        recruitId: '',
        recruitSlots: 0,
        myApplied: false,
        remainText: '',
        remainUrgent: false,
      },
    ],
    total: 4,
    page: 1,
    loading: false,
    loadingMore: false,
    hasMore: false,
    /* ⚠️ 2026-12-05：筛选删了，showFilter / filterGroups / filter /
       filterLabel / filterCount 这几个字段连同下面那个
       「square-filter」的 mock 一起删掉。 */
    now: 0,
  },
  /* 广场 · 关注的人（卡片上有「已关注」角标） */
  'square-follow': {
    view: 'follow',
    /* ⚠️ 2026-12-05：见上面 square 的 mock —— 吸顶需要 statusBarHeight */
    statusBarHeight: 44,
    views: [
      { key: 'rec', label: '推荐' },
      { key: 'follow', label: '关注的人' },
      { key: 'recruit', label: '招募中' },
    ],
    list: [
      {
        id: 'flg_c',
        title: '14 天，把体脂秤上的数字甩掉 2 斤',
        user: { id: 'usr_c', name: '苏晓', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/15926fd2a2c41d0cbe2d9549.webp' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/15926fd2a2c41d0cbe2d9549.webp',
        startWeight: 56.2,
        targetWeight: 55.2,
        days: 14,
        totalDays: 14,
        status: 'prep',
        statusText: '筹备中',
        pillCls: 'status-pill-soon',
        tier: 'T1',
        depositPaid: 0,
        deposit: 0,
        isZeroDeposit: true,
        depositText: '首次免费',
        checkedDays: 0,
        prog: 0,
        barCls: 'mint',
        progText: '0/14天 · 剩14天',
        supervisorCount: 8,
        likeCount: 26,
        witnessCount: 1,
        cover: 'demo/assets/checkin/ck03.jpg',
        myLike: false,
        mySupervise: false,
        myFollow: true,
        remainText: '',
        remainUrgent: false,
      },
      {
        id: 'flg_b',
        title: '90 天，把体脂率压到 18% 以内',
        user: { id: 'usr_b', name: '周野', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/0825f5b894c12d939c92671b.png' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/0825f5b894c12d939c92671b.png',
        startWeight: 72.5,
        targetWeight: 63.2,
        days: 90,
        totalDays: 90,
        status: 'running',
        statusText: '进行中',
        pillCls: 'status-pill-live',
        tier: 'T3',
        depositPaid: 2000,
        deposit: 2000,
        isZeroDeposit: false,
        depositText: '2000 元',
        checkedDays: 52,
        prog: 58,
        barCls: 'mint',
        progText: '52/90天 · 剩38天',
        supervisorCount: 64,
        likeCount: 402,
        witnessCount: 5,
        cover: '',
        myLike: false,
        mySupervise: false,
        myFollow: true,
        remainText: '',
        remainUrgent: false,
      },
    ],
    total: 2,
    page: 1,
    loading: false,
    loadingMore: false,
    hasMore: false,
    /* ⚠️ 2026-12-05：筛选删了（见上面 square 的 mock） */
    now: 0,
  },
  /* 广场 · 招募中（一列横条） */
  'square-recruit': {
    view: 'recruit',
    /* ⚠️ 2026-12-05：见上面 square 的 mock —— 吸顶需要 statusBarHeight */
    statusBarHeight: 44,
    views: [
      { key: 'rec', label: '推荐' },
      { key: 'follow', label: '关注的人' },
      { key: 'recruit', label: '招募中' },
    ],
    list: [
      {
        id: 'flg_c',
        title: '14 天，把体脂秤上的数字甩掉 2 斤',
        user: { id: 'usr_c', name: '苏晓', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/15926fd2a2c41d0cbe2d9549.webp' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/15926fd2a2c41d0cbe2d9549.webp',
        days: 14,
        totalDays: 14,
        status: 'prep',
        statusText: '筹备中',
        pillCls: 'status-pill-soon',
        depositPaid: 0,
        deposit: 0,
        witnessCount: 1,
        recruitId: 'rct_a',
        recruitSlots: 3,
        myApplied: false,
        remainText: '5:39',
        remainUrgent: true,
      },
      {
        id: 'flg_e',
        title: '30 天，把体重从 78 拉到 72',
        user: { id: 'usr_e', name: '阿饼', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/4623a567a181af4ed4b4e994.png' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/4623a567a181af4ed4b4e994.png',
        days: 30,
        totalDays: 30,
        status: 'prep',
        statusText: '筹备中',
        pillCls: 'status-pill-soon',
        depositPaid: 300,
        deposit: 300,
        witnessCount: 2,
        recruitId: 'rct_b',
        recruitSlots: 5,
        myApplied: true,
        remainText: '1 天后截止',
        remainUrgent: false,
      },
    ],
    total: 2,
    page: 1,
    loading: false,
    loadingMore: false,
    hasMore: false,
    /* ⚠️ 2026-12-05：筛选删了（见上面 square 的 mock） */
    now: 0,
  },
  /* 空态 */
  index: {
    mainFlag: null,
    loading: false,
    showAbout: false,
  },
  /* 筹备期 */
  'index-prep': {
    mainFlag: {
      status: 'prep',
      title: '30 天瘦 5 公斤',
      deposit: 500,
      days: 30,
      witnessCount: 2,
    },
    appCount: 3,
    pendingCount: 1,
    slotUsed: 2,
    slotMax: 5,
    slotPercent: 40,
    prepCountdown: '23:45:12',
    loading: false,
    showAbout: false,
    /* ⚠️ 2026-12-06：召集令已发布 → 按钮走 .btn-done（浅绿）那一支。
     *   不给这个字段的话，预览里按钮一直是「发布见证席召集令」的白色态，
     *   改了底色也看不出来。 */
    recruitOn: true,
  },
  /* 进行中 */
  'index-running': {
    mainFlag: {
      status: 'running',
      title: '30 天瘦 5 公斤',
      deposit: 500,
      days: 30,
      startWeight: 78.5,
      curWeight: 76.2,
      targetWeight: 73.5,
      checkedDays: 12,
      breaks: 0,
      breakLimit: 3,
    },
    progress: 40,
    breakWarn: '',
    loading: false,
    showAbout: false,
    /* 「我见证的 Flag」区块（2026-12-05 首页改成只显示进行中的）
     * ⚠️ 这里故意【混一个已结束的】——
     *    验证首页的过滤逻辑：已结束的局【不应该】出现在这一段里。
     *    （真实页面是在 buildWitnessData 里按 status 过滤的，
     *      预览器不执行页面 JS，所以这里直接给过滤后的结果。） */
    witnessList: [
      { id: 'flg_w1', ownerName: '周予安', ownerInitial: '周', ownerAvatar: '', title: '30 天把体脂压到 15%', progText: '18/30 天', sub: '你已判定 1/3 步 · 下一个节点还没到', subPending: false, statusText: '进行中', pillCls: 'status-pill-live' },
      { id: 'flg_w2', ownerName: '苏念', ownerInitial: '苏', ownerAvatar: '', title: '14 天喝够 28 瓶水', progText: '9/14 天', sub: '待你判定 · 中期称重', subPending: true, statusText: '进行中', pillCls: 'status-pill-live' },
    ],
    witnessCount: 2,
    witnessEmpty: false,
    /* 微信资料卡（登录后弹一次）—— 预览时开着，好验收视觉 */
    showWechatProfile: true,
    wechatNickname: '林小满',
    wechatAvatarUrl: '正式上线版/03-小程序前端/images/brand-dog.png',
  },
  /* ==================================================================
   * 首页 ·【空态 + 有待判定】（2026-12-05 新增）
   * ------------------------------------------------------------------
   * 【为什么专门加这一个 mock】
   *   用户反馈：「已经有了待判定的节点，但是首页没有弹出原来待判定的窗口和按钮」。
   *
   *   根因：首页那张「N 个判定等你点」的卡，条件写成了
   *        `mainFlag && taskCount > 0`
   *   而 mainFlag = 【我自己】发起、且还在进行中的局。
   *
   *   所以这个 mock 就是那个 bug 的【现场重现】：
   *     · mainFlag = null      ← 我自己的局都结算完了（首页走空态）
   *     · taskCount = 1        ← 但我还在见证别人的局，那一局等着我判定
   *   → 修复后：空态首页【照样要显示】那张待办卡。
   *
   *   —— 没有这个 mock，就没法一眼看出「空态下那张卡在不在」。
   * ================================================================== */
  'index-empty-verdict': {
    mainFlag: null,
    loading: false,
    showAbout: false,
    /* 待办：1 个判定等着我点 */
    taskCount: 1,
    taskRemainText: '最近一个还剩 6 小时',
    /* 我见证的 Flag（进行中的那一局）*/
    witnessList: [
      { id: 'flg_w2', ownerName: '苏念', ownerInitial: '苏', ownerAvatar: '', title: '14 天喝够 28 瓶水', progText: '9/14 天', sub: '待你判定 · 中期称重', subPending: true, statusText: '进行中', pillCls: 'status-pill-live' },
    ],
    witnessCount: 1,
    witnessEmpty: false,
  },
  /* ==================================================================
   * 打卡页（Phase 2）
   * ------------------------------------------------------------------
   * 【为什么要拆成 2 个 mock】
   *   打卡页有两种模式：
   *     · checkin      —— 打今天的卡
   *     · checkin-makeup —— 补昨天（漏掉的那天）的卡
   *   两种模式的页面结构【完全一样】，唯一差别是：
   *     ① 导航栏标题 ② 顶部一行提示 ③ 底部按钮文案
   *   只给一个 mock 的话，预览看不到补卡模式长什么样 ——
   *   而「补卡复用今日打卡页」正是这一版的关键设计。
   * ================================================================== */
  'checkin': {
    flagId: 'flg_demo',
    flag: {
      id: 'flg_demo',
      title: '婚礼前瘦到能穿回那件西装',
      days: 30,
      dayNow: 12,
      status: 'running',
    },
    dayIndex: 12,
    isMakeup: false,
    targetDateText: '',
    pageTitle: '今日打卡',
    randomWord: '青柑',
    weight: '63.5',
    photoPath: '',
    note: '',
    noteLength: 0,
    noteMax: 100,
    extraPhotos: [],
    maxExtraPhotos: 3,
    guideOpen: true,
    shotReady: false,
    submitting: false,
    result: null,
  },
  'checkin-makeup': {
    flagId: 'flg_demo',
    flag: {
      id: 'flg_demo',
      title: '婚礼前瘦到能穿回那件西装',
      days: 30,
      dayNow: 12,
      status: 'running',
    },
    dayIndex: 11,
    isMakeup: true,
    targetDateText: '2026-11-28',
    pageTitle: '补昨天的卡',
    randomWord: '白芷',
    weight: '63.8',
    photoPath: '',
    note: '今天没吃夜宵',
    noteLength: 6,
    noteMax: 100,
    extraPhotos: [],
    maxExtraPhotos: 3,
    guideOpen: false,
    shotReady: false,
    submitting: false,
    result: null,
  },
  /* ==================================================================
   * 目标详情页（Phase 2）
   * ------------------------------------------------------------------
   * 【为什么要拆成 2 个 mock】
   *   目标详情页有两种视角，视觉差很大：
   *     · flag-mine    —— 本人视角（身份小标签、不显示体重数据、可打卡）
   *     · flag-other   —— 围观者视角（导航栏身份条、显示目标描述、可监督）
   *   只给一个 mock 的话，另一半的结构根本没被肉眼验收过 ——
   *   而「本人 / 围观者分屏」正是这一版最关键的设计。
   * ================================================================== */
  'flag-mine': {
    flagId: 'flg_demo',
    flag: {
      id: 'flg_demo',
      title: '婚礼前瘦到能穿回那件西装',
      user: { id: 'usr_demo', name: '林小满', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/c642fc0b2fd521404affff0b.webp' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/c642fc0b2fd521404affff0b.webp',
      days: 30,
      totalDays: 30,
      tier: 'T2',
      tierName: '标准见证',
      depositPaid: 500,
      status: 'running',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      checkedDays: 12,
      dayNow: 12,
      likeCount: 26,
      supervisorCount: 8,
      acceptedWitnessCount: 3,
      settled: false,
      isMine: true,
      isSupervising: false,
      startWeight: 68.4,
      targetWeight: 63.4,
      curWeight: 66.1,
      breaks: 0,
      breakLimit: 2,
      objection: null,
      activity: [
        { type: 'like', who: '监督席', text: '', timeText: '3 分钟前' },
        { type: 'msg', who: '监督席', text: '第 10 天的那个状态很稳，继续保持', timeText: '1 小时前' },
        { type: 'echo', who: '你', text: '谢谢，第 30 天见', timeText: '昨天' },
      ],
      /* ⚠️ 2026-12-05：shouldJudge = 已接受邀请的见证席人数（排除发起人自己）
       *   下面 witnesses 里有 3 个 accepted（u1/u2/u3）+ 1 个 invited（u4）
       *   —— invited 的还没接受，不算「应判」。 */
      nodes: [
        { index: 1, name: '起始称重', day: 1, state: 'done', note: '', verdict: { shouldJudge: 3, actualJudge: 3, pass: 3, doubt: 0, cheat: 0, none: 0, outcome: 'pass', lastAt: '2026-11-01 10:20' } },
        { index: 2, name: '中期称重', day: 10, state: 'done', note: '', verdict: { shouldJudge: 3, actualJudge: 3, pass: 2, doubt: 1, cheat: 0, none: 0, outcome: 'pass', lastAt: '2026-11-10 21:05' } },
        { index: 3, name: '中期复核', day: 20, state: 'future', note: '', verdict: { shouldJudge: 3, actualJudge: 0, pass: 0, doubt: 0, cheat: 0, none: 0, outcome: 'none', lastAt: '' } },
        { index: 4, name: '结束称重', day: 30, state: 'future', note: '', verdict: { shouldJudge: 3, actualJudge: 0, pass: 0, doubt: 0, cheat: 0, none: 0, outcome: 'none', lastAt: '' } },
      ],
      witnesses: [
        { userId: 'u1', name: '周野', status: 'accepted' },
        { userId: 'u2', name: '苏晓', status: 'accepted' },
        { userId: 'u3', name: '老陈', status: 'accepted' },
        { userId: 'u4', name: '阿饼', status: 'invited' },
      ],
      /* ⚠️ 2026-12-05：留言改成新结构（头像 + 名字 + 正文 + 日期/回复）
       *   预览数据要跟真实接口的形状一致 —— 新增 atText / initial / avatar。 */
      messages: [
        {
          id: 'm1',
          content: '第 10 天的那个状态很稳，继续保持',
          nickname: '苏晓',
          avatar: '',
          initial: '苏',
          atText: '09:30',
          reply: null,
          createdAt: '2026-12-05 09:30:00',
        },
        {
          id: 'm2',
          content: '别急，慢慢来',
          nickname: '周野',
          avatar: '',
          initial: '周',
          atText: '昨天 21:15',
          reply: {
            content: '谢谢周野哥，我会盯住的',
            isOwner: true,
            at: '2026-12-04 21:20:00',
            atText: '昨天 21:20',
            nickname: '发起人小立',
            initial: '发',
            avatar: '',
          },
          createdAt: '2026-12-04 21:15:00',
        },
        {
          id: 'm3',
          content: '押金我盯着呢，到点一起监督',
          nickname: '老陈',
          avatar: '',
          initial: '老',
          atText: '12-02 08:40',
          reply: null,
          createdAt: '2026-12-02 08:40:00',
        },
        /* ⚠️ 多加几条 —— 留言多了才能看出「滚动时标题和输入框不动」 */
        {
          id: 'm4',
          content: '今天称了，掉了 0.6kg，稳住',
          nickname: '阿饼',
          avatar: '',
          initial: '阿',
          atText: '12-01 07:55',
          reply: null,
          createdAt: '2026-12-01 07:55:00',
        },
        {
          id: 'm5',
          content: '这周节奏很稳，继续保持',
          nickname: '南风',
          avatar: '',
          initial: '南',
          atText: '11-30 19:20',
          reply: null,
          createdAt: '2026-11-30 19:20:00',
        },
        {
          id: 'm6',
          content: '照片收到了，看着精神多了',
          nickname: '林小满',
          avatar: '',
          initial: '林',
          atText: '11-28 12:05',
          reply: null,
          createdAt: '2026-11-28 12:05:00',
        },
        {
          id: 'm7',
          content: '加油，最后几天了',
          nickname: '王大锤',
          avatar: '',
          initial: '王',
          atText: '11-26 08:30',
          reply: null,
          createdAt: '2026-11-26 08:30:00',
        },
      ],
      checkins: [],
    },
    progress: 40,
    todayPhotos: [],
    todaySlots: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }],
    todayNote: '',
    photoStrip: [],
    lifePhotos: [],
    calendar: [],
    calWeekdays: ['日', '一', '二', '三', '四', '五', '六'],
    breakText: '断卡 0/2 次',
    breakDanger: false,
    breakDead: false,
    objectionText: '',
    canCancel: true,
    calOpen: true,
    messageInput: '',
    replyTo: null,
    replyText: '',
    showReplyBox: false,
    showWitnessList: false,
    showVerdict: false,
    /* ⚠️ 2026-12-05：默认打开留言半屏 —— 这次改的就是留言区，
     *   预览得能一眼看到效果（标题「数字 + 三横线」+ 新排版）。 */
    showMsg: true,
    verdictNode: null,
    loading: false,
  },
  'flag-other': {
    flagId: 'flg_demo2',
    flag: {
      id: 'flg_demo2',
      title: '婚礼前瘦到能穿回那件西装',
      user: { id: 'usr_other', name: '林小满', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/c33e86d9ee67d254a5ae5531.webp' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/c33e86d9ee67d254a5ae5531.webp',
      days: 90,
      totalDays: 90,
      tier: 'T3',
      tierName: '强见证',
      depositPaid: 2000,
      status: 'running',
      startDate: '2026-09-01',
      endDate: '2026-11-29',
      checkedDays: 52,
      dayNow: 52,
      likeCount: 138,
      supervisorCount: 21,
      acceptedWitnessCount: 5,
      settled: false,
      isMine: false,
      isSupervising: true,
      startWeight: 72.5,
      targetWeight: 63.2,
      curWeight: 66.8,
      breaks: 1,
      breakLimit: 4,
      objection: { id: 'obj1', type: 'doubt', reasonCode: 'weight_fake', status: 'pending', createdAt: '2026-11-28' },
      activity: [
        { type: 'like', who: '监督席', text: '', timeText: '3 分钟前' },
        { type: 'msg', who: '监督席', text: '这周的节奏很稳，继续', timeText: '1 小时前' },
      ],
      /* ⚠️ 2026-12-05：shouldJudge = 已接受邀请的见证席人数（排除发起人自己）
       *   下面 witnesses 里有 5 个 accepted → shouldJudge = 5 */
      nodes: [
        { index: 1, name: '起始称重', day: 1, state: 'done', note: '', verdict: { shouldJudge: 5, actualJudge: 4, pass: 4, doubt: 0, cheat: 0, none: 0, outcome: 'pass', lastAt: '2026-09-01 10:20' } },
        { index: 2, name: '中期称重', day: 30, state: 'done', note: '', verdict: { shouldJudge: 5, actualJudge: 4, pass: 3, doubt: 1, cheat: 0, none: 0, outcome: 'pass', lastAt: '2026-09-30 21:05' } },
        { index: 3, name: '中期复核', day: 60, state: 'done', note: '', verdict: { shouldJudge: 5, actualJudge: 3, pass: 3, doubt: 0, cheat: 0, none: 0, outcome: 'pass', lastAt: '2026-10-30 20:10' } },
        { index: 4, name: '结束称重', day: 90, state: 'now', note: '', verdict: { shouldJudge: 5, actualJudge: 2, pass: 2, doubt: 0, cheat: 0, none: 0, outcome: 'pass', lastAt: '2026-11-28 19:40' } },
      ],
      witnesses: [
        { userId: 'u1', name: '周野', status: 'accepted' },
        { userId: 'u2', name: '苏晓', status: 'accepted' },
        { userId: 'u3', name: '老陈', status: 'accepted' },
        { userId: 'u4', name: '阿饼', status: 'accepted' },
        { userId: 'u5', name: '南风', status: 'accepted' },
      ],
      messages: [
        {
          id: 'm1',
          content: '这周的节奏很稳，继续',
          nickname: '苏晓',
          avatar: '',
          initial: '苏',
          atText: '09:30',
          reply: null,
          createdAt: '2026-12-05 09:30:00',
        },
      ],
      checkins: [],
    },
    progress: 58,
    todayPhotos: [],
    todaySlots: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }],
    todayNote: '今天没吃夜宵',
    photoStrip: [],
    lifePhotos: [],
    calendar: [],
    calWeekdays: ['日', '一', '二', '三', '四', '五', '六'],
    breakText: '断卡 1/4 次',
    breakDanger: false,
    breakDead: false,
    objectionText: '等待更多监督席投票',
    objectionReason: '体重造假',
    canCancel: false,
    calOpen: false,
    messageInput: '',
    replyTo: null,
    replyText: '',
    showReplyBox: false,
    showWitnessList: false,
    showVerdict: false,
    showMsg: false,
    verdictNode: null,
    loading: false,
  },
  /* ==================================================================
   * 目标详情页 · 今天还没打卡（2026-12-06 新增）
   * ------------------------------------------------------------------
   * 【为什么单独造一个 mock】
   *   「Ta 今天的照片 / 我今天的照片」那块有两种状态：
   *     · 今天打卡了 → 4 格照片（todayPhotos 有值）
   *     · 今天还没打卡 → 一句「今天还没有打卡」（todayPhotos 为空）
   *   之前两个 mock 都是「今天打卡了」，
   *   所以「今天没打卡」那个分支【从来没被肉眼验收过】——
   *   而用户报的「今日没打卡卡片距离下面的卡片太近了」正是这个分支的问题。
   * ================================================================== */
  'flag-notoday': {
    flagId: 'flg_notoday',
    flag: {
      id: 'flg_notoday',
      title: '婚礼前瘦到能穿回那件西装',
      user: { id: 'usr_other', name: '林小满', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/c33e86d9ee67d254a5ae5531.webp' },
        avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/c33e86d9ee67d254a5ae5531.webp',
      days: 90,
      totalDays: 90,
      tier: 'T3',
      tierName: '强见证',
      depositPaid: 2000,
      status: 'running',
      startDate: '2026-09-01',
      endDate: '2026-11-29',
      checkedDays: 51,
      dayNow: 52,
      likeCount: 138,
      supervisorCount: 21,
      acceptedWitnessCount: 5,
      settled: false,
      isMine: false,
      isSupervising: true,
      startWeight: 72.5,
      targetWeight: 63.2,
      curWeight: 66.8,
      breaks: 1,
      breakLimit: 4,
      objection: null,
      activity: [],
      nodes: [],
      witnesses: [],
      messages: [],
      /* ⚠️ 给一条【过去的】打卡记录（不是今天）——
       *   synthesizeCheckins 看到 checkins 非空就不会再合成，
       *   所以今天（第 52 天）就【没有】打卡照 →
       *   页面走「今天还没有打卡」那一支。
       *   —— 不给的话它会自动补一条今天的，
       *      这个 mock 就又变成「今天打卡了」，看不到要验的那块。 */
      checkins: [
        { day: 1, date: '', weight: 72.5, note: '', photoUrl: '', status: 'ok', isMakeup: false, photos: [] },
      ],
    },
    progress: 58,
    /* ⚠️ 关键：今天没有照片 → 走「今天还没有打卡」那一支 */
    todayPhotos: [],
    todaySlots: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }],
    todayNote: '',
    photoStrip: [],
    lifePhotos: [],
    calendar: [],
    calWeekdays: ['日', '一', '二', '三', '四', '五', '六'],
    breakText: '断卡 1/4 次',
    breakDanger: false,
    breakDead: false,
    objectionText: '',
    objectionReason: '',
    canCancel: false,
    calOpen: false,
    messageInput: '',
    replyTo: null,
    replyText: '',
    showReplyBox: false,
    showWitnessList: false,
    showVerdict: false,
    showMsg: false,
    verdictNode: null,
    loading: false,
  },
  /* ==================================================================
   * 提出异议页（2026-12-06 新增）
   * ------------------------------------------------------------------
   * 【为什么以前没有预览】
   *   pages/objection 一直在 MOCKS 里【缺席】——
   *   预览器按「mock 名字的前缀」去找页面目录，
   *   没有 objection 这个 mock，就从来没生成过 objection.html。
   *   —— 结果这个页面的两个问题【从来没被肉眼验收过】：
   *      · 「今天的照片」和下面理由卡片贴着
   *      · 异议理由【根本点不动】
   *
   * 【mock 数据要跟 pages/objection/index.js 的结构一致】
   *   photos    —— 今天的照片（{ src, day }）
   *   emptySlots—— 空位
   *   reasons   —— 异议理由（{ code, t, d, checked }）
   * ================================================================== */
  objection: {
    loading: false,
    flagId: 'flg_demo2',
    photos: [
      { src: 'demo/assets/checkin/ck03.jpg', day: 12 },
      { src: 'demo/assets/life/lf01.jpg', day: 12 },
      { src: 'demo/assets/life/lf02.jpg', day: 12 },
    ],
    emptySlots: [{ index: 0 }],
    /* ⚠️ checked 全是 false —— 默认一条都不选，
     *   这样能看出「勾选框到底能不能点」。
     *   （用户报的问题是「异议理由目前无法点选」） */
    reasons: [
      { code: 'weight_fake', t: '体重秤读数被修改', d: '换秤 / 垫脚 / 遮挡数字', checked: false },
      { code: 'photo_fake', t: '照片与前几日不连续', d: '衣着 / 角度变化', checked: false },
      { code: 'identity_fake', t: '疑似他人代称', d: '体重与本人对不上', checked: false },
      { code: 'photo_fake', t: '修图伪造物证', d: '秤面读数被改过', checked: false },
      { code: 'photo_fake', t: '复用旧图', d: '今天的照片跟前几天是同一张', checked: false },
    ],
    note: '',
    uploads: [],
    evidenceUrl: '',
  },
  /* ==================================================================
   * 立 Flag 三步向导（Phase 2）
   * ------------------------------------------------------------------
   * 【为什么要拆成 3 个 mock】
   *   这个页面是「一步一变」的三步向导，
   *   只给一个 mock 的话，预览只能看到第 1 步，
   *   后面两步（选周期 / 押金确认）根本没法肉眼检查 ——
   *   而这两步恰恰是 Phase 2 改动最多的地方。
   * ================================================================== */
  'create-1': {
    step: 1,
    stepTitle: '① 立什么',
    title: '婚礼前瘦到能穿回那件西装',
    startWeight: '68.4',
    targetWeight: '63.4',
    config: null,
    credit: { score: 72, tier: '良好', failRate: 0.3 },
    periods: [],
    periodDays: 14,
    currentPeriod: {},
    maxPeriodDays: 30,
    depositOptions: [],
    depositAmount: 0,
    depositIndex: 0,
    isFree: false,
    lossAmount: 0,
    failRate: 30,
    agreed: false,
    submitting: false,
  },
  'create-2': {
    step: 2,
    stepTitle: '② 立多久',
    title: '婚礼前瘦到能穿回那件西装',
    startWeight: '68.4',
    targetWeight: '63.4',
    credit: { score: 72, tier: '良好', failRate: 0.3 },
    periods: [
      { days: 7, allowed: true, depositMin: 50, depositMax: 200, breakLimit: 1 },
      { days: 14, allowed: true, depositMin: 100, depositMax: 500, breakLimit: 2 },
      { days: 30, allowed: true, depositMin: 300, depositMax: 1000, breakLimit: 3 },
      { days: 90, allowed: false, depositMin: 1000, depositMax: 3000, breakLimit: 5 },
    ],
    periodDays: 30,
    currentPeriod: { days: 30, allowed: true, depositMin: 300, depositMax: 1000, breakLimit: 3 },
    maxPeriodDays: 30,
    depositOptions: [],
    depositAmount: 0,
    depositIndex: 0,
    isFree: false,
    lossAmount: 0,
    failRate: 30,
    agreed: false,
    submitting: false,
  },
  'create-3': {
    step: 3,
    stepTitle: '③ 确认并支付',
    title: '婚礼前瘦到能穿回那件西装',
    startWeight: '68.4',
    targetWeight: '63.4',
    credit: { score: 72, tier: '良好', failRate: 0.3 },
    periods: [],
    periodDays: 30,
    currentPeriod: { days: 30, allowed: true, depositMin: 300, depositMax: 1000, breakLimit: 3 },
    maxPeriodDays: 30,
    depositOptions: [
      { amount: 0, label: '免费', disabled: false },
      { amount: 300, label: '300 元', disabled: false },
      { amount: 500, label: '500 元', disabled: false },
      { amount: 1000, label: '1000 元', disabled: false },
      { amount: 2000, label: '2000 元', disabled: true },
    ],
    depositAmount: 500,
    depositIndex: 2,
    isFree: false,
    lossAmount: 150,
    failRate: 30,
    agreed: true,
    submitting: false,
  },
  /* ==================================================================
   * 见证席面板（Phase 2）
   * ------------------------------------------------------------------
   * 【为什么要拆成 2 个 mock】
   *   见证席面板有两种状态，视觉差很大：
   *     · witness      —— 有局在见证、其中一局轮到你判（聚焦点是橙色的）
   *     · witness-done —— 全部判完（聚焦点是绿色的「这一局我判完了」）
   *   只给一个 mock 的话，另一半的结构根本没被肉眼验收过。
   * ================================================================== */
  'witness': {
    mode: 'panel',
    flagId: '',
    loading: false,
    groups: [
      {
        flagId: 'flg_a',
        owner: { id: 'usr_a', name: '林小满', avatar: '' },
        title: '婚礼前瘦到能穿回那件西装',
        days: 30,
        totalDays: 30,
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        status: 'running',
        statusText: '进行中',
        tier: 'T2',
        tierName: '标准见证',
        deposit: 500,
        startWeight: 68.4,
        targetWeight: 63.4,
        checkedDays: 12,
        progress: 40,
        done: 1,
        total: 4,
        pendingId: 2,
        nodes: [
          { index: 1, day: 1, name: '起始称重', state: 'done', mine: 'pass', mark: '✓', uiState: 'wf-step-done', deadlineText: '已判定' },
          { index: 2, day: 10, name: '中期称重', state: 'now', mine: '', mark: '', uiState: 'wf-step-now', deadlineText: '还剩 6 小时' },
          { index: 3, day: 20, name: '中期复核', state: 'future', mine: '', mark: '', uiState: 'wf-step-future', deadlineText: '还剩 384 小时' },
          { index: 4, day: 30, name: '结束称重', state: 'future', mine: '', mark: '', uiState: 'wf-step-future', deadlineText: '还剩 624 小时' },
        ],
        pending: {
          index: 2,
          day: 10,
          name: '中期称重',
          deadlineText: '还剩 6 小时',
        },
        shots: [
          { day: 10, src: 'demo/assets/checkin/ck10.jpg' },
          { day: 9, src: 'demo/assets/checkin/ck09.jpg' },
          { day: 8, src: 'demo/assets/checkin/ck08.jpg' },
          { day: 7, src: 'demo/assets/checkin/ck07.jpg' },
        ],
        shotSlots: [],
      },
      {
        flagId: 'flg_b',
        owner: { id: 'usr_b', name: '周野', avatar: '' },
        title: '90 天，把体脂率压到 18% 以内',
        days: 90,
        totalDays: 90,
        startDate: '2026-09-01',
        endDate: '2026-11-29',
        status: 'running',
        statusText: '进行中',
        tier: 'T3',
        tierName: '强见证',
        deposit: 2000,
        startWeight: 72.5,
        targetWeight: 63.2,
        checkedDays: 52,
        progress: 58,
        done: 2,
        total: 4,
        pendingId: 4,
        nodes: [
          { index: 1, day: 1, name: '起始称重', state: 'done', mine: 'pass', mark: '✓', uiState: 'wf-step-done', deadlineText: '已判定' },
          { index: 2, day: 30, name: '中期称重', state: 'done', mine: 'doubt', mark: '?', uiState: 'wf-step-done', deadlineText: '已判定' },
          { index: 3, day: 60, name: '中期复核', state: 'done', mine: '', mark: '', uiState: 'wf-step-future', deadlineText: '窗口已关闭' },
          { index: 4, day: 90, name: '结束称重', state: 'now', mine: '', mark: '', uiState: 'wf-step-now', deadlineText: '还剩 44 小时' },
        ],
        pending: {
          index: 4,
          day: 90,
          name: '结束称重',
          deadlineText: '还剩 44 小时',
        },
        shots: [
          { day: 90, src: 'demo/assets/checkin/ck12.jpg' },
          { day: 89, src: 'demo/assets/checkin/ck11.jpg' },
        ],
        shotSlots: [{ index: 0 }, { index: 1 }],
      },
    ],
    summary: { flags: 2, pending: 2, done: 3 },
    showPick: false,
    pickFlagId: '',
    pickNode: 0,
    pickNodeName: '',
    pickDecision: '',
    pickReason: '',
    submitting: false,
    showApply: false,
    applyText: '',
  },
  /* 见证席面板 · 全部判完 */
  'witness-done': {
    mode: 'panel',
    flagId: '',
    loading: false,
    groups: [
      {
        flagId: 'flg_a',
        owner: { id: 'usr_a', name: '林小满', avatar: '' },
        title: '婚礼前瘦到能穿回那件西装',
        days: 30,
        totalDays: 30,
        startDate: '2026-11-01',
        endDate: '2026-11-30',
        status: 'running',
        statusText: '进行中',
        tier: 'T2',
        tierName: '标准见证',
        deposit: 500,
        startWeight: 68.4,
        targetWeight: 63.4,
        checkedDays: 12,
        progress: 40,
        done: 2,
        total: 4,
        pendingId: 0,
        nodes: [
          { index: 1, day: 1, name: '起始称重', state: 'done', mine: 'pass', mark: '✓', uiState: 'wf-step-done', deadlineText: '已判定' },
          { index: 2, day: 10, name: '中期称重', state: 'done', mine: 'pass', mark: '✓', uiState: 'wf-step-done', deadlineText: '已判定' },
          { index: 3, day: 20, name: '中期复核', state: 'future', mine: '', mark: '', uiState: 'wf-step-future', deadlineText: '还剩 384 小时' },
          { index: 4, day: 30, name: '结束称重', state: 'future', mine: '', mark: '', uiState: 'wf-step-future', deadlineText: '还剩 624 小时' },
        ],
        pending: null,
        shots: [],
        shotSlots: [],
      },
    ],
    summary: { flags: 1, pending: 0, done: 2 },
    showPick: false,
    pickFlagId: '',
    pickNode: 0,
    pickNodeName: '',
    pickDecision: '',
    pickReason: '',
    submitting: false,
    showApply: false,
    applyText: '',
  },
  /* 见证席候选池 */
  'witness-pool': {
    mode: 'pool',
    flagId: 'flg_a',
    loading: false,
    poolSort: 'relation',
    poolSorts: [
      { key: 'relation', label: '关联度', desc: '互动次数多的优先' },
      { key: 'credit', label: '信用分', desc: '信用分从高到低' },
      { key: 'rate', label: '成立率', desc: '见证席成立率从高到低' },
    ],
    poolSortDesc: '互动次数多的优先',
    poolList: [
      { userId: 'usr_c', name: '苏晓', avatar: '', creditScore: 92, witnessRate: 0.96, witnessRatePct: 96, witnessDone: 24, interactionCount: 138, inviteDisabled: false, inviteBtnText: '邀请' },
      { userId: 'usr_d', name: '老陈', avatar: '', creditScore: 78, witnessRate: 0.83, witnessRatePct: 83, witnessDone: 11, interactionCount: 64, inviteDisabled: true, inviteBtnText: '待接受' },
      { userId: 'usr_e', name: '阿饼', avatar: '', creditScore: 65, witnessRate: 0.71, witnessRatePct: 71, witnessDone: 7, interactionCount: 31, inviteDisabled: false, inviteBtnText: '邀请' },
    ],
    showPick: false,
    pickDecision: '',
    pickReason: '',
    submitting: false,
    showApply: false,
    applyText: '',
  },

  /* ==================================================================
   * 见证席候选池（独立页 pages/witnessPool）
   * ------------------------------------------------------------------
   * 【为什么要单独造】
   *   候选池有两套实现：
   *     · pages/witness  的 mode=pool 模式（从首页「找人当见证席」进）
   *     · pages/witnessPool 独立页（从见证席收益页进）
   *   两套的排序控件和「邀请」按钮长得不一样，必须分别肉眼验收。
   * ================================================================== */
  witnessPool: {
    loading: false,
    flagId: 'flg_a',
    sort: 'relation',
    sorts: [
      { key: 'relation', label: '关联度', desc: '互动次数多的优先' },
      { key: 'credit', label: '信用分', desc: '信用分从高到低' },
      { key: 'rate', label: '成立率', desc: '见证席成立率从高到低' },
    ],
    sortDesc: '互动次数多的优先',
    list: [
      { userId: 'usr_c', name: '苏晓', avatar: '', initial: '苏', creditScore: 92, rate: 96, witnessDone: 24, interactionCount: 138, relationText: '互动 138 次', relationCls: 'tag-mint', inviteDisabled: false, inviteBtnText: '邀请' },
      { userId: 'usr_d', name: '老陈', avatar: '', initial: '老', creditScore: 78, rate: 83, witnessDone: 11, interactionCount: 64, relationText: '互动 64 次', relationCls: 'tag-mint', inviteDisabled: true, inviteBtnText: '待接受' },
      { userId: 'usr_e', name: '阿饼', avatar: '', initial: '阿', creditScore: 65, rate: 71, witnessDone: 7, interactionCount: 31, relationText: '', relationCls: 'tag-mint', inviteDisabled: false, inviteBtnText: '邀请' },
    ],
    showRule: false,
  },

  /* ==================================================================
   * 我的（Phase 2 · pages/me）
   * ------------------------------------------------------------------
   * 【为什么要单独造】
   *   资料卡（.me-card）+ 信用分面板（.credit-panel）+ 我的记录 + 功能区，
   *   这四块是这一版新做的 —— 没有 mock 就没法肉眼验收。
   * ================================================================== */
  me: {
    user: {
      id: 'usr_me',
      name: '林小满',
      initial: '林',
      /* ⚠️ demo 里没有 avatar.svg —— 用小程序的柴犬图当头像占位
       * （路径是相对仓库根的，preview 的 <base> 已经指过去了） */
      avatar: '正式上线版/03-小程序前端/images/brand-dog.png',
      userCode: 'A7K3M9',
      gender: '男',
      age: 29,
      province: '浙江',
      bio: '去年立的 Flag 全黄了，这次认真一点。',
      daysInApp: 128,
      likeCount: 138,
      followerCount: 24,
      witnessCount: 7,
      flagCount: 5,
      witnessRate: 86,
      creditPanel: {
        score: 82,
        tierName: '优秀',
        tierCls: 'lv-good',
        atTop: false,
        gap: 8,
        percent: 55,
        scale: [{ text: '60 普通' }, { text: '80 优秀' }, { text: '90 卓越' }],
      },
    },
    flags: [
      { id: 'flg_a', title: '婚礼前瘦到能穿回那件西装', status: 'running', statusText: '进行中', checkedDays: 12, totalDays: 30, tagText: '进行中', tagCls: 'tag-brand' },
      { id: 'flg_b', title: '90 天，把体脂率压到 18% 以内', status: 'success', statusText: '挣了', checkedDays: 90, totalDays: 90, tagText: '挣了', tagCls: 'tag-mint' },
      { id: 'flg_c', title: '14 天，把体脂秤上的数字甩掉 2 斤', status: 'prep', statusText: '筹备中', checkedDays: 0, totalDays: 14, tagText: '筹备中', tagCls: 'tag-outline' },
      { id: 'flg_d', title: '30 天不吃夜宵', status: 'broken', statusText: '亏了', checkedDays: 21, totalDays: 30, tagText: '亏了', tagCls: 'tag-gray' },
    ],
    credit: {
      score: 82,
      tierName: '优秀',
      tierCls: 'lv-good',
      atTop: false,
      gap: 8,
      percent: 55,
      scale: [{ text: '60 普通' }, { text: '80 优秀' }, { text: '90 卓越' }],
    },
    witnessCount: 7,
    witnessPending: 2,
    followingCount: 13,
    supervisedCount: 6,
    loading: false,
    /* ⚠️ 2026-12-05【切换账号】按钮（内部工具）
     *   真实页面里它由 beta.SHOW_TEST_PANEL 决定 ——
     *   预览时直接给 true，好验收这个按钮长什么样。 */
    showSwitchAccount: true,
    /* 微信资料卡（点头像/名字会弹）—— 预览时开着，好验收视觉 */
    showWechatProfile: true,
    /* 「我见证过的 Flag」半屏（2026-12-05 新增）
     * ⚠️ 结构跟真实接口 /api/witness/tasks 的 data.list 一致：
     *    { flagId, owner:{name,avatar}, title, checkedDays, totalDays, status, statusText }
     * —— 一半在进行中、一半已结束，好验收分组。 */
    witnessGroups: [
      { flagId: 'flg_w1', owner: { name: '周予安', avatar: '' }, title: '30 天把体脂压到 15%', checkedDays: 18, totalDays: 30, status: 'running', statusText: '进行中' },
      { flagId: 'flg_w2', owner: { name: '苏念', avatar: '' }, title: '14 天喝够 28 瓶水', checkedDays: 9, totalDays: 14, status: 'running', statusText: '进行中' },
      { flagId: 'flg_w3', owner: { name: '陈屿', avatar: '' }, title: '7 天晨跑 5 公里', checkedDays: 1, totalDays: 7, status: 'prep', statusText: '筹备中' },
      { flagId: 'flg_w4', owner: { name: '林鹿', avatar: '' }, title: '21 天不吃精制糖', checkedDays: 21, totalDays: 21, status: 'success', statusText: '挣了' },
      { flagId: 'flg_w5', owner: { name: '许知远', avatar: '' }, title: '30 天每天走 1 万步', checkedDays: 12, totalDays: 30, status: 'failed', statusText: '亏了' },
    ],
    /* 半屏是否打开 —— 预览时默认打开，好验收视觉 */
    showWitnessList: true,
  },

  /* ==================================================================
   * 编辑资料（pages/editProfile）
   * ------------------------------------------------------------------
   * 【为什么要有这个预览】
   *   2026-12-04：昵称字段从登录页搬到了这里 ——
   *   登录页只剩「微信一键登录」一个按钮，
   *   昵称头像统一在「我的 → 编辑资料」里改。
   *   所以这个页面的视觉必须单独验收。
   * ================================================================== */
  editProfile: {
    loading: false,
    userCode: 'B3F8T2',
    nickname: '林小满',
    avatarUrl: 'demo/assets/avatar.svg',
    showAvatarPicker: false,
    uploadingAvatar: false,
    age: '28',
    gender: '男',
    province: '广东',
    bio: '90 天，把体重压到 65kg。',
    joinedAt: '2026-11-2',
    genders: ['男', '女', '保密'],
    provinces: ['北京', '上海', '广东'],
  },

  /* ==================================================================
   * 用户主页（Phase 2 · pages/profile）
   * ================================================================== */
  profile: {
    user: {
      id: 'usr_other',
      name: '周野',
      initial: '周',
      userCode: 'B3F8T2',
      gender: '男',
      age: 31,
      province: '广东',
      bio: '90 天体脂率实验，失败了也记录。',
      daysInApp: 210,
      likeCount: 402,
      followerCount: 61,
      witnessCount: 24,
      flagCount: 4,
      witnessRate: 96,
      isMe: false,
      isFollowing: false,
      creditPanel: {
        score: 92,
        tierName: '卓越',
        tierCls: 'lv-excellent',
        atTop: false,
        gap: 0,
        percent: 80,
        scale: [{ text: '60 普通' }, { text: '80 优秀' }, { text: '90 卓越' }],
      },
    },
    flags: [
      { id: 'flg_b', title: '90 天，把体脂率压到 18% 以内', status: 'running', totalDays: 90, checkedDays: 52, tierName: '强见证', tagText: '进行中', tagCls: 'tag-brand' },
      { id: 'flg_f', title: '60 天，把引体向上从 0 做到 12 个', status: 'success', totalDays: 60, checkedDays: 60, tierName: '标准见证', tagText: '挣了', tagCls: 'tag-mint' },
    ],
    credit: {
      score: 92,
      tierName: '卓越',
      tierCls: 'lv-excellent',
      atTop: false,
      gap: 0,
      percent: 80,
      scale: [{ text: '60 普通' }, { text: '80 优秀' }, { text: '90 卓越' }],
    },
    loading: false,
  },

  /* ==================================================================
   * 通知（Phase 2 · pages/notifs）
   * ------------------------------------------------------------------
   * 【为什么要拆成 2 个 mock】
   *   通知页有两栏，视觉完全不同：
   *     · notifs        —— 全部（含「我提的异议」区块）
   *     · notifs-action —— 判定·邀请（有动作按钮、没异议区块）
   * ================================================================== */
  notifs: {
    tab: 'all',
    tabs: [
      { key: 'all', label: '全部', n: 3 },
      { key: 'action', label: '判定·邀请', n: 2 },
    ],
    list: [
      { id: 'n1', key: 'n1', title: '周野 请你当见证席', body: '「90 天，把体脂率压到 18% 以内」还差 2 位见证席', tsText: '3 分钟前', icon: 'users', unread: true, done: false, act: 'replyInvite', actLabel: '接受', go: '', goId: '' },
      { id: 'n2', key: 'n2', title: '今天该打卡了', body: '「婚礼前瘦到能穿回那件西装」第 13 天，带物证上传', tsText: '2 小时前', icon: 'bell', unread: true, done: false, act: '', actLabel: '', go: 'flag', goId: 'flg_a' },
      { id: 'n3', key: 'n3', title: '断卡提醒', body: '「30 天不吃夜宵」已经断卡 1 次，还剩 2 次容错', tsText: '昨天', icon: 'alert', unread: true, done: false, act: '', actLabel: '', go: 'flag', goId: 'flg_d' },
      { id: 'n4', key: 'n4', title: '你当见证席的那一局判定完了', body: '第 10 天「中期称重」：4 位见证席，3 人通过', tsText: '2 天前', icon: 'checkCircle', unread: false, done: true, act: '', actLabel: '', go: '', goId: '' },
    ],
    objections: [
      { id: 'obj1', flagId: 'flg_b', flagUser: '周野', flagTitle: '90 天，把体脂率压到 18% 以内', reason: '体重造假：第 30 天和第 29 天差距过大', ts: '2026-11-28', status: 'pending', statusText: '等待投票', tagCls: 'tag-outline' },
    ],
    unreadCount: 3,
    loading: false,
  },
  'notifs-action': {
    tab: 'action',
    tabs: [
      { key: 'all', label: '全部', n: 3 },
      { key: 'action', label: '判定·邀请', n: 2 },
    ],
    list: [
      /* ⚠️ 2026-12-05 用户口径：
       *   「通知是提示有判定就行了，不需要在通知里给一个『去判定』的按钮，
       *     这个按钮应该放首页。」
       *   —— 所以这条的 act 是空的（页面上不渲染按钮），
       *     但整条通知还是可点的（go='witness'），点它照样进判定页。
       *   —— 后端 notificationService.pendingVerdictNotifs 也是这么发的。 */
      { id: 'n5', key: 'n5', title: '轮到你判定：中期称重', body: '「婚礼前瘦到能穿回那件西装」第 10 天，还剩 6 小时', tsText: '3 分钟前', icon: 'gavel', unread: true, done: false, act: '', actLabel: '', go: 'witness', goId: 'flg_a' },
      { id: 'n1', key: 'n1', title: '周野 请你当见证席', body: '「90 天，把体脂率压到 18% 以内」还差 2 位见证席', tsText: '5 分钟前', icon: 'users', unread: true, done: false, act: 'replyInvite', actLabel: '接受', go: '', goId: '' },
    ],
    objections: [],
    unreadCount: 3,
    loading: false,
  },

  /* ==================================================================
   * 记录卡（Phase 2 · pages/record）
   * ------------------------------------------------------------------
   * 【2026-12-08 文案口径】
   *   · record         —— 挣了（拽一点）
   *   · record-failed  —— 没成（励志「做到了 XX」，不写亏了 X 元）
   * ================================================================== */
  record: {
    flagId: 'flg_b',
    card: {
      id: 'rc_b',
      flagId: 'flg_b',
      outcome: 'success',
      tier: 'T2',
      tierName: '标准见证',
      showTier: true,
      badge: '记录卡',
      cardTitle: '我说到做到',
      cardSub: '周野 · 90 天 · 说到做到 · 押金全额拿回',
      result: '挣了',
      resultCls: 'mint',
      tierTagCls: 'tag-brand',
      resultTagCls: 'tag-mint',
      proud: [
        { k: '目标', v: '72.5 → 63.2 kg', d: '数字说话，我不解释' },
        { k: '打卡', v: '90/90 天', d: '一天都没缺席' },
        { k: '见证', v: '5 位见证席', d: '有人盯着，才算数' },
      ],
      cardStats: [
        { v: '90', l: '坚持天数' },
        { v: '90', l: '打卡天数' },
        { v: '9.3', l: '减重 kg' },
      ],
      quote: '下一局，继续立。',
      startWeight: 72.5,
      finalWeight: 63.2,
      targetWeight: 63.2,
      days: 90,
      checkedDays: 90,
      totalDays: 90,
      startDate: '2026-09-01',
      startDateText: '2026-09-01',
      user: { id: 'usr_b', name: '周野', avatar: 'https://kuile-prod-1250000000-1436266316.cos.ap-guangzhou.myqcloud.com/devtool/photo/2026-12-06/0825f5b894c12d939c92671b.png' },
      title: '90 天，把体脂率压到 18% 以内',
      likeCount: 402,
      msgCount: 86,
      superviseCount: 64,
      witnessCount: 5,
      depositPaid: 2000,
      depositAmount: 2000,
      depositEnabled: true,
      lostAmount: 0,
    },
    loading: false,
    showRule: false,
  },
  'record-failed': {
    flagId: 'flg_d',
    card: {
      id: 'rc_d',
      flagId: 'flg_d',
      outcome: 'failed',
      tier: 'T1',
      tierName: '轻见证',
      showTier: false,
      badge: '记录卡',
      cardTitle: '我没走到终点，但我没停',
      cardSub: '林小满 · 30 天 · 过程留下了',
      result: '差 1.4 kg',
      resultCls: 'outline',
      tierTagCls: 'tag-outline',
      resultTagCls: 'tag-outline',
      proud: [
        { k: '做到了', v: '减了 1.4 kg', d: '终点没到，体重动了' },
        { k: '留下了', v: '21 天在场', d: '没做成目标，不等于白过' },
        { k: '下一局', v: '还敢立', d: '认账，不消失' },
      ],
      cardStats: [
        { v: '21', l: '坚持天数' },
        { v: '21', l: '打卡天数' },
        { v: '1.4', l: '减重 kg' },
      ],
      quote: '差 1.4 kg。下一局，我接着来。',
      startWeight: 62.8,
      finalWeight: 61.4,
      targetWeight: 60,
      days: 30,
      checkedDays: 21,
      totalDays: 30,
      startDate: '2026-11-01',
      startDateText: '2026-11-01',
      user: { id: 'usr_me', name: '林小满', avatar: '' },
      title: '30 天不吃夜宵',
      likeCount: 91,
      msgCount: 24,
      superviseCount: 33,
      witnessCount: 4,
      depositPaid: 500,
      depositAmount: 500,
      depositEnabled: true,
      lostAmount: 150,
    },
    loading: false,
    showRule: false,
  },

  /* ==================================================================
   * 打卡成功页（2026-12-06 新增）
   * ------------------------------------------------------------------
   * 【为什么要有】
   *   用户口径：「打卡成功以后，会弹出打卡成功的页面，
   *     其中最下面的『回到首页』按钮没有页面居中，调整为居中显示。」
   *   —— 这一页之前【根本没有预览 mock】，
   *      所以这个「按钮没居中」的问题一直没被看见过。
   *      补上 mock 才能一眼看出按钮偏到哪儿去了。
   * ================================================================== */
  'checkinDone': {
    flagId: 'flg_demo',
    flag: {
      id: 'flg_demo',
      curWeight: 63.5,
      checkedDays: 12,
      totalDays: 30,
      streak: 12,
    },
    changedText: '2.4',
    milestoneText: '',
    isFinale: false,
    navTitle: '打卡成功',
    heroTitle: '打卡成功',
    heroSub: '连续打卡 12 天',
    showFireworks: false,
    finaleBursts: [],
    others: [
      { id: 'flg_x', name: '林小满', day: 8, weight: 61.2 },
      { id: 'flg_y', name: '周野', day: 5, weight: 70.4 },
    ],
    loading: false,
  },
  /* 末日打卡完成（励志文案 + 烟花预览） */
  'checkinDone-finale': {
    flagId: 'flg_finale',
    flag: {
      id: 'flg_finale',
      curWeight: 55.8,
      checkedDays: 7,
      totalDays: 7,
      streak: 7,
    },
    changedText: '4.2',
    milestoneText: '',
    isFinale: true,
    navTitle: '说到做到',
    heroTitle: '说到做到',
    heroSub: '7 天打卡全部完成。从第一天到最后一天，你没有缺席。',
    showFireworks: true,
    finaleBursts: [
      {
        i: 0, x: 50, y: 24, delay: 0,
        dots: [
          { i: 0, a: 0, c: '#FF6B00', cls: 'big' },
          { i: 1, a: 45, c: '#FF8A3D', cls: '' },
          { i: 2, a: 90, c: '#FFB347', cls: 'tiny' },
          { i: 3, a: 135, c: '#FFD4A8', cls: '' },
          { i: 4, a: 180, c: '#FF9F1A', cls: 'big' },
          { i: 5, a: 225, c: '#3F7A58', cls: '' },
          { i: 6, a: 270, c: '#FF6B00', cls: 'tiny' },
          { i: 7, a: 315, c: '#FF8A3D', cls: '' },
        ],
      },
    ],
    others: [],
    loading: false,
  },

  /* ==================================================================
   * 登录页
   * ------------------------------------------------------------------
   * 【⚠️ 2026-12-04：头像 + 昵称那一行已从登录页移走】
   *   登录页现在只剩「协议勾选 + 微信一键登录 + 一行提示」，
   *   昵称头像挪到「我的 → 编辑资料」里去改。
   *   所以 mock 里不再有 nickname / avatarUrl / uploadingAvatar。
   *
   * 【testAvailable 设成 true】
   *   为了能在浏览器预览里看到「测试账号」面板长什么样
   *   （它现在默认开着，见 utils/beta.js 的 SHOW_TEST_PANEL）。
   * ================================================================== */
  'login': {
    agreed: true,
    logging: false,
    testAvailable: true,
    testAccounts: [
      { id: 'usr_test_01', label: '01 user-01 · 信用 60', nickname: 'user-01', creditScore: 60, creditTier: '普通', isNewUser: false },
      { id: 'usr_test_02', label: '02 user-02 · 信用 60', nickname: 'user-02', creditScore: 60, creditTier: '普通', isNewUser: false },
      { id: 'usr_test_03', label: '03 user-03 · 信用 85', nickname: 'user-03', creditScore: 85, creditTier: '优秀', isNewUser: false },
    ],
    testIndex: 0,
    testSelected: {
      id: 'usr_test_03',
      label: '03 user-03 · 信用 85',
      nickname: 'user-03',
      creditScore: 85,
      creditTier: '优秀',
      isNewUser: false,
    },
    testLogging: false,
  },
  'login-filled': {
    agreed: true,
    logging: false,
    testAvailable: true,
    testAccounts: [
      { id: 'usr_test_01', label: '01 user-01 · 信用 60', nickname: 'user-01', creditScore: 60, creditTier: '普通', isNewUser: false },
      { id: 'usr_test_02', label: '02 user-02 · 信用 60', nickname: 'user-02', creditScore: 60, creditTier: '普通', isNewUser: false },
    ],
    testIndex: 0,
    testSelected: null,
    testLogging: false,
  },

  /* ==================================================================
   * 切换账号（pages/switchAccount）
   * ------------------------------------------------------------------
   * 【这是内部工具页，上线前删掉】
   *   跟登录页那个「测试账号」面板是同一套东西，
   *   只是从「我的」页也能进，不用先退出登录。
   * ================================================================== */
  'switchAccount': {
    loading: false,
    testAvailable: true,
    testAccounts: [
      { id: 'usr_test_01', label: '01 user-01 · 信用 54', nickname: 'user-01', creditScore: 54, creditTier: '普通', isNewUser: false },
      { id: 'usr_test_02', label: '02 user-02 · 信用 45', nickname: 'user-02', creditScore: 45, creditTier: '普通', isNewUser: false },
      { id: 'usr_test_03', label: '03 user-03 · 信用 57', nickname: 'user-03', creditScore: 57, creditTier: '普通', isNewUser: false },
    ],
    testIndex: 0,
    testSelected: { id: 'usr_test_01', label: '01 user-01 · 信用 54', nickname: 'user-01', creditScore: 54, creditTier: '普通', isNewUser: false },
    testLogging: false,
  },
};

/* -------------------------------------------------------------------------- */
/* 四点五、目标详情页的派生数据                                             */
/* -------------------------------------------------------------------------- */
/**
 * 给 flag 的 mock 补上「打卡记录」，让日历 / 照片条有东西可渲染
 * ---------------------------------------------------------------------------
 * 【为什么要造】
 *   目标详情页的日历、照片条、生活照全部是从【打卡记录】派生的。
 *   mock 里如果不造 checkins，预览里的日历就是一片空白，
 *   「断卡当天带小圆点」这个最关键的视觉根本没法验收。
 *
 * 【造法】
 *   · 前 checkedDays 天都是正常打卡
 *   · 挑 breaks 天作为断卡（不打卡）
 *   · 补卡（makeup）标记在断卡后面一天
 *   · 少量打卡日带照片 + 生活照
 */
function synthesizeCheckins(flag) {
  if (!flag || (flag.checkins && flag.checkins.length)) return flag;

  const total = flag.totalDays || flag.days || 0;
  const dayNow = flag.dayNow || 0;
  const breaks = flag.breaks || 0;

  /* 断卡日：分散在已过去的日子里 */
  const breakDays = [];
  if (breaks > 0) {
    for (let i = 0; i < breaks; i++) {
      breakDays.push(Math.max(1, dayNow - (breaks - i) * 2));
    }
  }

  const list = [];
  for (let d = 1; d <= Math.min(dayNow, total); d++) {
    const isBreak = breakDays.indexOf(d) >= 0;
    const isMakeup = !isBreak && breakDays.indexOf(d - 1) >= 0;
    /* ⚠️ 2026-12-06：日历左侧现在显示日期「12-03」，
     *   所以 mock 必须给出【真实的 check_date】——
     *   以前这里是空串，所以预览里那一列一直是空的，
     *   「日历显示日期」这个改动在预览里根本看不出来。
     *   —— 按生效日 + (第几天 - 1) 算，跟后端 ensureCheckin 同一个口径。 */
    const checkDate = flag.startDate
      ? dateUtil.fmtYmD(addDaysStr(flag.startDate, d - 1))
      : '';
    /* ⚠️ 2026-12-06：今天（dayNow）一定要有照片 ——
     *   「Ta 今天的照片 / 我今天的照片」那 4 格是这两个视角的核心视觉，
     *   预览里看不到就等于没验收这一块。
     *   原来靠 d % 3 === 0 撞运气（dayNow 不整除 3 就一张都没有）。
     *   现在：今天必有打卡照 + 一张生活照，其余天照旧按 d % 3 分布。 */
    const isToday = d === dayNow;
    const hasPhoto = !isBreak && (isToday || d % 3 === 0);
    list.push({
      day: d,
      date: checkDate,
      weight: 68.4 - d * 0.15,
      handwrite: '青柑',
      randomWord: '青柑',
      note: d === dayNow ? '今天没吃夜宵' : '',
      photoUrl: hasPhoto ? 'demo/assets/checkin/ck' + String((d % 12) + 1).padStart(2, '0') + '.jpg' : '',
      status: isBreak ? 'rejected' : 'ok',
      isMakeup: isMakeup,
      isNodeDay: false,
      photos: hasPhoto
        ? [
            { url: 'demo/assets/life/lf' + String((d % 12) + 1).padStart(2, '0') + '.jpg', isCover: true },
            /* ⚠️ 2026-12-06：今天多给两张生活照 ——
             *   「Ta 今天的照片」那 4 格（3 张生活照 + 1 张打卡照）要能看全，
             *   才能验收「照片和下面信息卡片之间要留间距」。 */
            ...(isToday ? [
              { url: 'demo/assets/life/lf02.jpg', isCover: false },
              { url: 'demo/assets/life/lf03.jpg', isCover: false },
            ] : []),
          ]
        : [],
    });
  }
  flag.checkins = list;
  return flag;
}

/**
 * 按页面的同一套规则派生日历
 * （与 pages/flag/index.js 的 buildCalendar 保持一致）
 */
function deriveCalendar(flag) {
  const total = flag.totalDays || flag.days || 0;
  if (!total || !flag.startDate) return [];

  const okDays = {};
  (flag.checkins || []).forEach(c => { if (c.status === 'ok') okDays[c.day] = c; });

  const cells = [];
  const firstDow = new Date(flag.startDate + 'T00:00:00Z').getUTCDay();
  for (let i = 0; i < firstDow; i++) cells.push({ key: 'pad' + i, day: '', state: 'pad' });

  const settled = !!flag.settled;
  const dayNow = flag.dayNow || 0;
  for (let d = 1; d <= total; d++) {
    let state = 'future';
    if (d <= dayNow) state = 'done';
    if (d < dayNow && !okDays[d]) state = 'brk';
    if (settled && state === 'future') state = 'brk';
    cells.push({
      key: 'd' + d,
      day: d,
      state: state === 'brk' ? 'brk' : (state === 'done' ? 'done' : 'future'),
      today: !settled && d === dayNow,
    });
  }
  return cells;
}

/** 派生照片条 / 生活照 / 今天的照片 */
function deriveFlagViews(flag) {
  const list = flag.checkins || [];
  const dayNow = flag.dayNow || 0;
  const todayCk = list.find(c => c.day === dayNow);

  const todayPhotos = [];
  if (todayCk && todayCk.photoUrl) {
    todayPhotos.push({ kind: 'checkin', src: todayCk.photoUrl, day: todayCk.day });
  }
  (todayCk && todayCk.photos || []).forEach(p => {
    if (todayPhotos.length >= 4) return;
    todayPhotos.push({ kind: 'life', src: p.url, day: todayCk.day });
  });
  const todaySlots = [];
  for (let i = todayPhotos.length; i < 4; i++) todaySlots.push({ index: i });

  const photoStrip = [];
  list.forEach(c => {
    if (!c.photoUrl) return;
    let state = 'done';
    if (c.status === 'rejected') state = 'miss';
    else if (c.isMakeup) state = 'makeup';
    photoStrip.push({ day: c.day, src: c.src || c.photoUrl, state });
  });
  photoStrip.reverse();

  const lifePhotos = [];
  list.forEach(c => {
    (c.photos || []).forEach(p => {
      if (lifePhotos.length >= 12) return;
      lifePhotos.push({ url: p.url, day: c.day });
    });
  });

  /* ⚠️ 2026-12-06【新增：按天分组的行（dayRows）】
   * 【为什么以前预览里「展开日历」是空的】
   *   折叠区展开后显示的是 .day-row —— 一天一行，
   *   数据来自 pages/flag/index.js 的 derive() 里的 dayRows。
   *   而预览器的 deriveFlagViews()【从来没派生过这个】，
   *   所以 calOpen: true 时，折叠区里【一行都没有】，
   *   整个日历卡片看起来就是「只有标题、正文空的」。
   *   —— 也就是说「展开日历」这个状态【从来没被肉眼验收过】。
   *   用户报的「日历卡片太窄」「图例文案要删」都在这一块，
   *   没有预览根本改不对。
   *
   * 【规则跟 pages/flag/index.js 的 derive() 保持一致】
   *   · 每行一天，行内 3+1（生活照优先、打卡照排最后）
   *   · 断卡判定：status='rejected' 或（status='pending' 且没照片）
   *   · 倒排（最近的在上）
   */
  const dayRows = [];
  list.forEach(c => {
    const ckPhotos = [];
    (c.photos || []).forEach(p => {
      if (ckPhotos.length >= 3) return;
      if (!p || !p.url) return;
      ckPhotos.push({ kind: 'life', src: p.url, raw: p.url });
    });
    const hasPhoto = !!c.photoUrl;
    if (hasPhoto) ckPhotos.push({ kind: 'checkin', src: c.photoUrl, raw: c.photoUrl });
    const missed = c.status === 'rejected' || (c.status === 'pending' && !hasPhoto);
    const slots = [];
    for (let i = ckPhotos.length; i < 4; i++) slots.push({ index: i });
    dayRows.push({
      day: c.day,
      date: c.date || '',
      /* ⚠️ 2026-12-06：日历左侧显示日期「12-03」（只月日，不写年）
       *   —— 口径跟 pages/flag/index.js 的 fmtMdShort 一致。
       *   预览器必须跟真机一致，否则预览里看到的是「第 N 天」，
       *   真机上是「12-03」，验收时会对不上。 */
      dateText: fmtMdShort(c.date),
      weightText: c.weight ? (Number(c.weight).toFixed(1) + 'kg') : '',
      missed: missed,
      makeup: !!c.isMakeup,
      photos: ckPhotos,
      slots: slots,
    });
  });
  dayRows.reverse();

  return {
    todayPhotos,
    todaySlots,
    todayNote: (todayCk && todayCk.note) || '',
    photoStrip,
    lifePhotos,
    dayRows: dayRows,
    /* ⚠️ 真机默认 showDays = FIRST_SHOW_DAYS = 7 */
    visibleDayRows: dayRows.slice(0, 7),
    calendar: deriveCalendar(flag),
  };
}

/* -------------------------------------------------------------------------- */
/* 五、主流程                                                                  */
/* -------------------------------------------------------------------------- */

function buildPage(pageName, mock) {
  /* ⚠️ 页面文件有两种命名方式：
   *    pages/index/index.wxml（目录名 = 文件名）
   *    pages/create/index.wxml（目录名 ≠ 文件名）
   *  两种都要支持 —— 找不到就试另一种。 */
  const candidates = [
    path.join(MP_DIR, 'pages', pageName, pageName + '.wxml'),
    path.join(MP_DIR, 'pages', pageName, 'index.wxml'),
  ];
  const wxmlPath = candidates.find(p => fs.existsSync(p));
  if (!wxmlPath) return null;

  const wxssPath = path.join(path.dirname(wxmlPath), path.basename(wxmlPath).replace(/\.wxml$/, '.wxss'));

  const wxml = fs.readFileSync(wxmlPath, 'utf8');
  const html = wxmlToHtml(wxml, mock);

  const pageWxss = fs.existsSync(wxssPath) ? fs.readFileSync(wxssPath, 'utf8') : '';

  return {
    html,
    pageCss: wxssSelectorToHtml(rpxToPx(pageWxss)),
  };
}

function main() {
  const only = process.argv[2];
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const appWxssPath = path.join(MP_DIR, 'app.wxss');
  const appCss = fs.existsSync(appWxssPath)
    ? wxssSelectorToHtml(rpxToPx(fs.readFileSync(appWxssPath, 'utf8')))
    : '';

  /* ------------------------------------------------------------------------
   * 自定义组件的样式
   * ---------------------------------------------------------------------
   * 【为什么必须单独拼进来】
   *   组件的样式写在 components/<name>/index.wxss 里，
   *   而 app.wxss 只包含 tokens + adapter —— 不含组件样式。
   *   不拼进来的话，预览里的 k-picker / k-check / k-seg 就是【没样式的裸元素】，
   *   而真机上是有样式的 —— 预览就失真了。
   *
   * 【顺序】
   *   组件样式放在 app.wxss 【之后】——
   *   组件样式里对 .seg-item / .k-picker-box 的修正
   *   （清掉小程序 button 原生边框）必须在 tokens 之后才生效。
   * --------------------------------------------------------------------- */
  const COMPONENT_STYLE_DIR = path.join(MP_DIR, 'components');
  let componentCss = '';
  try {
    fs.readdirSync(COMPONENT_STYLE_DIR).forEach(function (name) {
      const f = path.join(COMPONENT_STYLE_DIR, name, 'index.wxss');
      if (!fs.existsSync(f)) return;
      componentCss += '\n/* ==== components/' + name + ' ==== */\n' +
        wxssSelectorToHtml(rpxToPx(fs.readFileSync(f, 'utf8')));
    });
  } catch (e) { /* 没有 components 目录就跳过 */ }

  const names = Object.keys(MOCKS).filter(n => !only || n.includes(only));

  names.forEach(name => {
    const pageName = name.includes('-') ? name.split('-')[0] : name;
    const mock = MOCKS[name];
    let pageMock = mock;

    /* 目标详情页：先补打卡记录，再派生日历 / 照片 */
    if (mock && mock.flag) {
      synthesizeCheckins(mock.flag);
      const views = deriveFlagViews(mock.flag);
      pageMock = Object.assign({}, mock, views);
    }

    const built = buildPage(pageName, pageMock);
    if (!built) {
      console.log('⚠️  跳过 ' + name + '（找不到 wxml）');
      return;
    }

    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>小程序预览 · ${name}</title>
<!-- ⚠️ 资源根目录
     预览 HTML 生成在 03-小程序前端/preview/ 下，
     而 mock 里的图片路径是「demo/assets/…」（相对仓库根）。
     不指定 base 的话，浏览器会去 preview/demo/assets/ 找 —— 全是裂图。
     这里把 base 指到仓库根（../../..），路径就对上了。
     预览里除了 demo/assets 没有别的本地资源，所以这样最省事。 -->
<base href="../../../">
<style>
  html, body {
    margin: 0; padding: 0;
    background: #E9E6E1;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .preview-phone {
    width: 375px;
    margin: 24px auto;
    background: #FAF7F4;
    min-height: 100vh;
    box-shadow: 0 8px 30px rgba(0,0,0,.12);
    /* ⚠️ 2026-12-05【这里原来有 overflow:hidden —— 已删】
     *   overflow:hidden 会让【子孙元素的 position:sticky 失效】——
     *   浏览器把 overflow:hidden 的元素当成滚动容器，
     *   sticky 就变成「相对这个容器吸顶」，而不是相对视口。
     *   结果就是广场页那个吸顶的头部（标题栏 + 标签行）
     *   在预览里【根本不动】，看着像功能没生效。
     *   真机上小程序没有这个限制，所以这是【纯预览问题】。
     *   —— 删掉 overflow:hidden 后圆角会露出来，
     *      用 border-radius + overflow 移到内层 .preview-body 不划算，
     *      干脆只保留圆角不裁剪（预览是给眼睛看的，不是给产品看的）。 */
  }
  .preview-bar {
    padding: 8px 12px;
    font-size: 12px;
    color: #857A6F;
    text-align: center;
    background: #F3EDE7;
  }
  /* k-icon：真图标（src 是 base64 data URI，由 iconSrc 生成）*/
  .preview-icon {
    display: inline-block;
    flex: none;
    vertical-align: middle;
  }
  /* 图标名不存在时的占位（红色虚线框，方便一眼看出是缺图标） */
  .preview-icon-missing {
    border: 1px dashed #C4373C;
    border-radius: 50%;
    opacity: .5;
  }
  .preview-dialog {
    position: fixed;
    left: 50%; top: 50%;
    transform: translate(-50%,-50%);
    background: #fff;
    padding: 20px;
    border-radius: 16px;
    box-shadow: 0 12px 40px rgba(0,0,0,.2);
  }
  .preview-body { padding-bottom: 40px; }
${appCss}
${componentCss}
</style>
</head>
<body>
<div class="preview-bar">${name}</div>
<div class="preview-phone">
<style>
${built.pageCss}
</style>
<div class="preview-body">
${built.html}
</div>
</div>
</body>
</html>`;

    const outFile = path.join(OUT_DIR, name + '.html');
    fs.writeFileSync(outFile, html, 'utf8');
    console.log('✅ 已生成 preview/' + name + '.html');
  });
}

main();
