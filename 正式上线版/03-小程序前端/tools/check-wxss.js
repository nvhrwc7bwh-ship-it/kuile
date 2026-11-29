'use strict';
/* ============================================================================
 * 亏了 · WXSS 合规体检
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   小程序的 WXSS 解析器比浏览器严格，很多写法直接编译报错。
 *   这个脚本在提交前把常见的「会报错」的地方全扫一遍，
 *   避免用户在开发者工具里一条一条试错。
 *
 * 【怎么用】
 *   node tools/check-wxss.js
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const MP_DIR = path.resolve(__dirname, '..');
const ROOTS = ['app.wxss', 'styles', 'pages', 'components'];

/* 小程序 WXSS 不支持 / 会报错的语法 */
const CHECKS = [
  {
    name: '通配选择器 *',
    re: /(^|[\s,>+~])\*\s*[{,]/m,
    hint: 'WXSS 不支持通配选择器，改成具体标签名',
  },
  {
    name: 'html / body 选择器',
    re: /(^|[\s,>+~])(html|body)([\s,>+~]|\{)/m,
    hint: '小程序没有 html/body，用 page 选择器',
  },
  {
    name: 'inset 简写',
    re: /(^|[\s;])inset\s*:/m,
    hint: '小程序不支持 inset，要拆成 top/right/bottom/left',
  },
  {
    name: 'filter 属性',
    re: /(^|[\s;])filter\s*:/m,
    hint: '小程序不支持 filter',
  },
  {
    name: 'backdrop-filter',
    re: /backdrop-filter/m,
    hint: '小程序不支持 backdrop-filter',
  },
  {
    name: '::placeholder',
    re: /::placeholder/m,
    hint: '小程序要用 placeholder-class 属性',
  },
  {
    name: '属性选择器 [xxx]',
    re: /\[a-zA-Z-]+[~^$*|]?=/m,
    hint: 'WXSS 对属性选择器支持有限',
  },
  {
    name: 'CSS 变量 var(--x)',
    re: /var\(\s*--/m,
    hint: 'WXSS 不支持 CSS 变量，要写字面值',
  },
  {
    name: 'color-mix()',
    re: /color-mix\(/m,
    hint: 'WXSS 不支持 color-mix()，要预计算成 rgb/rgba',
  },
  {
    name: 'px 单位',
    re: /(^|[\s:(])-?[\d.]+px\b/m,
    hint: '小程序用 rpx（1px = 2rpx）',
  },
  {
    name: 'svg 元素选择器',
    re: /(^|[\s,>+~])svg(\s|\{|,|:)/m,
    hint: '小程序没有 svg 标签',
  },
  {
    name: ':hover / :focus',
    re: /:(hover|focus)\b/m,
    hint: '小程序只支持 :active',
  },
  {
    name: 'aspect-ratio',
    re: /aspect-ratio\s*:/m,
    hint: '小程序不支持 aspect-ratio',
  },
  {
    name: 'float 布局',
    re: /(^|[\s;])float\s*:/m,
    hint: '小程序建议用 flex',
  },
  {
    name: '@keyframes 动画名格式',
    re: /@keyframes\s+[0-9]/m,
    hint: '@keyframes 后面必须是【动画名】，不能是百分比 —— 说明构建脚本把帧选择器（0%/from/to）当成了动画名',
  },
  {
    name: '@keyframes 缺少数组块',
    re: /@keyframes\s+([\w-]+)\s*\{[^{}]*\}/m,
    hint: '@keyframes 块里必须有帧（0%/from/to），不能是空壳',
  },
];

/* 收集所有 wxss 文件 */
const files = [];
for (const r of ROOTS) {
  const p = path.join(MP_DIR, r);
  if (!fs.existsSync(p)) continue;
  if (fs.statSync(p).isFile()) { files.push(p); continue; }
  (function walk(d) {
    for (const n of fs.readdirSync(d)) {
      const q = path.join(d, n);
      if (fs.statSync(q).isDirectory()) walk(q);
      else if (n.endsWith('.wxss')) files.push(q);
    }
  })(p);
}

/* --- 逐文件检查 --- */
let total = 0;
const report = [];

for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  // 去掉注释再查（注释里提到这些词不算错）
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '');

  /* ---- 注释闭合完整性 ----
   * 这是本项目踩过的最坑的 bug：
   * 注释头写了结束标记提前闭合，后面的说明行以星号开头裸露在 CSS 里，
   * WXSS 解析器直接报 unexpected token。
   * 所以这里单独查一遍：剥掉合法注释后，不能剩下以星号开头的行。
   *
   * ⚠️ 只查「行首是星号」的行 —— 注释里的 ::placeholder 这种词
   *    已经在上面被剥掉了，不会误报。 */
  const strayStar = body.split('\n')
    .map((l, i) => ({ l: l.trim(), n: i + 1 }))
    .filter(x => /^\*/.test(x.l));
  if (strayStar.length) {
    total += strayStar.length;
    report.push({
      file: path.relative(MP_DIR, f),
      check: '注释未闭合（裸露的星号行）',
      lines: strayStar.slice(0, 5).map(x => x.n),
      hint: '注释头尾没配对，导致说明文字裸露成 CSS',
    });
  }

  for (const c of CHECKS) {
    const re = new RegExp(c.re.source, c.re.flags.replace('m', 'gm'));
    let m;
    const hits = [];
    while ((m = re.exec(body)) !== null) {
      // 算行号
      const line = body.slice(0, m.index).split('\n').length;
      hits.push(line);
      if (hits.length >= 5) break;
    }
    if (hits.length) {
      total += hits.length;
      report.push({
        file: path.relative(MP_DIR, f),
        check: c.name,
        lines: hits,
        hint: c.hint,
      });
    }
  }
}

/* --- 动画引用 vs 定义 ---
 * ⚠️ 这是本项目踩过的另一个坑：
 *   构建脚本一度把 @keyframes 的【帧选择器】当成了动画名，
 *   于是生成了 `@keyframes 0% {...}`（WXSS 直接编译报错），
 *   同时真正该有的动画名（feedNumPop / pulse）反而没有定义，
 *   结果所有 animation 引用全部失效，而且【不报任何错】——
 *   因为「引用了一个不存在的动画」在 CSS 里是合法的。
 *   所以这里额外查一遍：引用的动画必须都有定义。
 */
const definedAnims = new Set();
const usedAnims = new Set();

for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const body = src.replace(/\/\*[\s\S]*?\*\//g, '');

  /* 定义：@keyframes 名字 { ... } */
  let dm;
  const defRe = /@keyframes\s+([\w-]+)\s*\{/g;
  while ((dm = defRe.exec(body)) !== null) {
    definedAnims.add(dm[1]);
  }

  /* 引用：animation / animation-name: 名字 */
  let um;
  const useRe = /animation(?:-name)?\s*:\s*([\w-]+)/g;
  while ((um = useRe.exec(body)) !== null) {
    usedAnims.add(um[1]);
  }
}

/* 排除关键字（不是动画名） */
const ANIM_KEYWORDS = new Set(['none', 'infinite', 'both', 'initial', 'unset']);

const undefinedAnims = [...usedAnims].filter(
  a => !ANIM_KEYWORDS.has(a) && !definedAnims.has(a)
);

console.log('检查了 ' + files.length + ' 个 WXSS 文件');
console.log('');

if (undefinedAnims.length) {
  total += undefinedAnims.length;
  report.push({
    file: '(全局)',
    check: '动画引用了但没有定义',
    lines: [],
    hint: '这些 animation 引用找不到对应的 @keyframes：' +
      undefinedAnims.join(', ') +
      '（动画不会生效，而且不报错，只能靠这个检查发现）',
  });
}

if (!report.length) {
  console.log('✅ 全部通过 —— 没发现小程序不支持的语法');
} else {
  console.log('❌ 发现 ' + total + ' 处问题：');
  console.log('');
  report.forEach(r => {
    console.log('  ' + r.file + '  【' + r.check + '】  行 ' + r.lines.join(', '));
    console.log('      → ' + r.hint);
  });
}

process.exit(total ? 1 : 0);
