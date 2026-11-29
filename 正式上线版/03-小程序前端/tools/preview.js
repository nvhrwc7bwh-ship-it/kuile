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

/** 按分隔符切分，忽略括号内的分隔符 */
function splitTopLevel(raw, sep) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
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
 * 支持：a.b / a || 0 / cond ? a : b
 */
function evalValue(expr, mock) {
  const raw = expr.trim();

  const ternary = findTernary(raw);
  if (ternary) {
    const cond = evalCondition(ternary.cond, mock);
    return evalValue(cond ? ternary.then : ternary.else, mock);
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

/** 求值一个「布尔条件」 */
function evalCondition(expr, mock) {
  const raw = expr.trim();
  if (raw === '') return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;

  const cmp = raw.match(/^(.+?)\s*(===|!==|==|!=)\s*(.+)$/);
  if (cmp) {
    const lv = evalValue(cmp[1], mock);
    const rv = evalValue(cmp[3], mock);
    switch (cmp[2]) {
      case '===': return lv === rv;
      case '!==': return lv !== rv;
      case '==': return String(lv) === String(rv);
      case '!=': return String(lv) !== String(rv);
    }
  }

  if (raw.startsWith('!')) return !evalCondition(raw.slice(1), mock);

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

/** WXML 标签 → HTML 标签 */
function tagToHtml(tag) {
  switch (tag) {
    case 'view': return 'div';
    case 'text': return 'span';
    case 'image': return 'img';
    case 'button': return 'button';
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
      const tagEnd = src.indexOf('>', i);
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
        if (!skip) out += renderCustomComponent(tagName, attrs);
        i = tagEnd + 1;
        if (!selfClose) {
          const closeTag = '</' + tagName + '>';
          const ce = src.indexOf(closeTag, i);
          i = ce < 0 ? src.length : ce + closeTag.length;
        }
        continue;
      }

      /* --- 普通元素 --- */
      const htmlTag = tagToHtml(tagName);
      const isVoid = selfClose || VOID_TAGS.has(tagName);

      if (!skip) {
        const attrParts = [];
        const cls = attrs.class ? attrs.class.split(/\s+/).filter(Boolean) : [];
        if (cls.length) attrParts.push('class="' + cls.join(' ') + '"');

        Object.keys(attrs).forEach(k => {
          if (k === 'class' || k.startsWith('wx:')) return;
          let val = attrs[k];
          /* 属性值里也可能有 {{ }} */
          val = val.replace(/\{\{([^}]*)\}\}/g, (m, ex) => toText(evalValue(ex, mock)));
          if (k === 'style') attrParts.push('style="' + val + '"');
          else if (k === 'src') attrParts.push('src="' + val + '"');
          else attrParts.push('data-' + k + '="' + val + '"');
        });

        const attrHtml = attrParts.length ? ' ' + attrParts.join(' ') : '';
        out += '<' + htmlTag + attrHtml + (isVoid ? ' /' : '') + '>';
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

/** 渲染自定义组件 */
function renderCustomComponent(tagName, attrs) {
  if (tagName === 'k-icon') {
    const size = attrs.size || '32';
    return `<span class="preview-icon" style="width:${size}px;height:${size}px;"></span>`;
  }
  if (tagName === 'k-dialog') {
    if (attrs.visible === 'false' || attrs.visible === undefined) return '';
    return `<div class="preview-dialog">${attrs.title || ''}</div>`;
  }
  return `<span class="preview-custom">${tagName}</span>`;
}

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
 * ------------------------------------------------------------------------- */
function wxssSelectorToHtml(css) {
  return css.replace(/(^|[\s>+~])(view|text|image|button|scroll-view|swiper|swiper-item|cover-view|cover|movable-area|movable-view|icon|progress|slider|switch|input|textarea|form|label|picker|picker-view|navigator|video|audio|camera|canvas|map|rich-text|slot|block)(?=[\s>+~:.]|$)/g,
    (m, pre, tag) => pre + HTML_TAG_MAP[tag]);
}

/* 小程序标签 → HTML 标签（必须和 tagToHtml 保持一致） */
const HTML_TAG_MAP = {
  view: 'div',
  text: 'span',
  image: 'img',
  button: 'button',
};

/* -------------------------------------------------------------------------- */
/* 四、Mock 数据                                                              */
/* -------------------------------------------------------------------------- */

const MOCKS = {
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
  },
};

/* -------------------------------------------------------------------------- */
/* 五、主流程                                                                  */
/* -------------------------------------------------------------------------- */

function buildPage(pageName, mock) {
  const wxmlPath = path.join(MP_DIR, 'pages', pageName, pageName + '.wxml');
  const wxssPath = path.join(MP_DIR, 'pages', pageName, pageName + '.wxss');

  if (!fs.existsSync(wxmlPath)) return null;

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

  const names = Object.keys(MOCKS).filter(n => !only || n.includes(only));

  names.forEach(name => {
    const pageName = name.includes('-') ? name.split('-')[0] : name;
    const mock = MOCKS[name];
    const built = buildPage(pageName, mock);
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
    overflow: hidden;
  }
  .preview-bar {
    padding: 8px 12px;
    font-size: 12px;
    color: #857A6F;
    text-align: center;
    background: #F3EDE7;
  }
  /* k-icon 的占位 */
  .preview-icon {
    display: inline-block;
    border-radius: 50%;
    background: currentColor;
    opacity: .55;
    flex: none;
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
