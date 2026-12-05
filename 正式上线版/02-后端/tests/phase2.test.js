/**
 * 亏了 · 正式上线版 · 第二阶段回归测试（广场页 + 样式转换层）
 * ===========================================================================
 * 【这个脚本防的是什么】
 *   把「第二阶段改动里、曾经会静默出错的地方」写成断言。
 *   以后谁（或哪个 AI）把代码改回去，这里立刻红。
 *
 *   覆盖的坑：
 *     1. tokens.wxss 里残留 display:grid —— 小程序不支持 grid，
 *        双列瀑布流会变成「竖着一列」（第一阶段就漏了这个）
 *     2. 前缀家族写成 `fml-*` —— 匹配器只认 `fml*`，带尾巴的永远匹配不上
 *     3. 广场页 WXML 里出现嵌套三元 —— 预览器的表达式求值不支持
 *     4. WXML 用到的类在样式里没有定义 —— 页面「看着不对」但不报错
 *     5. 广场的三个视图 / 三组筛选条件被漏掉
 *
 * 【怎么跑】
 *   node tests/phase2.test.js
 * ===========================================================================
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const frontRoot = path.resolve(root, '..', '03-小程序前端');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e) => {
      failed++;
      failures.push({ name, message: e.message });
      console.log(`  ✗ ${name}\n      ${e.message}`);
    });
}

function readFile(p) {
  return fs.readFileSync(p, 'utf8');
}

const SQUARE_DIR = path.join(frontRoot, 'pages', 'square');
const squareWxml = readFile(path.join(SQUARE_DIR, 'index.wxml'));
const squareJs = readFile(path.join(SQUARE_DIR, 'index.js'));
const squareWxss = readFile(path.join(SQUARE_DIR, 'index.wxss'));
const tokens = readFile(path.join(frontRoot, 'styles', 'tokens.wxss'));
const adapter = readFile(path.join(frontRoot, 'styles', 'adapter.wxss'));
const buildWxss = readFile(path.join(frontRoot, 'tools', 'build-wxss.js'));

async function main() {
  console.log('══════ 亏了 · 第二阶段回归测试 ══════\n');

  /* ============================================================
     一、样式转换层（第一阶段漏掉的地方）
     ============================================================ */
  console.log('【样式转换层】');

  await test('tokens.wxss 里不残留 display:grid（小程序不支持 Grid）', () => {
    const m = tokens.match(/display\s*:\s*grid/g);
    assert.ok(!m,
      `tokens.wxss 里有 ${m ? m.length : 0} 处 display:grid —— `
      + '小程序不支持 Grid，容器会退化成块级流式布局（「一行 N 格」变「N 行 1 格」）');
  });

  await test('tokens.wxss 里不残留 grid-template / grid-column / grid-row', () => {
    const m = tokens.match(/grid-(template|column|row|area|auto-flow)/g);
    assert.ok(!m,
      `tokens.wxss 里有残留的 Grid 属性：${(m || []).join(', ')}`);
  });

  await test('build-wxss.js 里有声明层面的 Grid 处理（不只是整条声明串级别）', () => {
    assert.ok(/function fixGridDecl/.test(buildWxss),
      'build-wxss.js 缺少 fixGridDecl —— 声明已经被 splitDecls 拆开了，'
      + '整条声明串级别的 gridToFlex 匹配不到 "grid" 这个值');
    assert.ok(/fixGridDecl\(prop, value\)/.test(buildWxss),
      'build-wxss.js 没有在 cleanDecl 里调用 fixGridDecl');
  });

  await test('白名单里的前缀家族不写成 `xxx-*`（匹配器只认 `xxx*`）', () => {
    /* makeMatcher 的规则：'btn*' 匹配 .btn / .btn-xxx；
     * 写成 'btn-*' 的话，base = 'btn-'，.btn 匹配不上、.btn-xxx 也匹配不上
     *（因为它要求 cls === 'btn-' 或 cls.startsWith('btn--')）。 */
    const m = /const FAMILIES = \[([\s\S]*?)\n\];/.exec(buildWxss);
    assert.ok(m, '找不到 FAMILIES 数组');
    const bad = [];
    const re = /'([\w-]+)-\*'/g;
    let x;
    while ((x = re.exec(m[1])) !== null) bad.push(x[1]);
    assert.ok(bad.length === 0,
      `白名单里有写成 'xxx-*' 的前缀：${bad.join(', ')} —— 应该写成 'xxx*'`);
  });

  await test('广场卡片要用到的 demo 类都在 tokens 里有定义', () => {
    const need = [
      'feed-card', 'feed-cover', 'feed-cover-top', 'feed-cover-fb',
      'feed-cover-n', 'feed-body', 'feed-title', 'feed-meta-line',
      'fml-w', 'fml-arrow', 'feed-prog', 'feed-prog-l', 'feed-actions',
      'feed-like', 'feed-sup', 'fcv-name', 'feed-followed',
      'feed-grid', 'recruit-strip', 'rs-ava', 'rs-main', 'rs-title',
      'rs-sub', 'rs-clock',
      'seg', 'sq-seg', 'sq-filterbar', 'sq-filterbar-x',
      'chip', 'chips', 'filter-panel', 'fp-sec', 'fp-t', 'fp-foot',
      'fp-clear', 'fp-cta',
    ];
    const missing = need.filter(c => {
      const re = new RegExp('\\.' + c.replace(/[-]/g, '\\-') + '[\\s,{]');
      return !re.test(tokens);
    });
    assert.ok(missing.length === 0,
      `tokens.wxss 里缺这些类：${missing.join(', ')} —— 卡片就没有对应的样式`);
  });

  await test('tokens 和 adapter 没有重复定义的类（避免两边打架）', () => {
    function classesOf(src) {
      const body = src.replace(/\/\*[\s\S]*?\*\//g, '');
      const set = new Set();
      const re = /(^|[},])\s*\.([a-zA-Z][\w-]*)\s*(?=[,{:]|\s*[,{])/gm;
      let m;
      while ((m = re.exec(body)) !== null) set.add(m[2]);
      return set;
    }
    const dup = [...classesOf(adapter)].filter(c => classesOf(tokens).has(c));
    assert.ok(dup.length === 0,
      `tokens 和 adapter 都定义了：${dup.join(', ')} —— 同一份样式有两个出处，早晚走形`);
  });

  /* ------------------------------------------------------------------
   * 2026-11-30 补的断言
   *
   * 背景：.login-page / .login-card 原来【同时】在 tokens 和 adapter 里定义。
   *   tokens   → .login-card { height: 412rpx; }
   *   adapter  → .login-card { height: 280rpx; }
   * 两个都生效（adapter 在后、赢），但读代码的人只看到 tokens 的 412rpx，
   * 改的时候很容易改错地方 —— 这就是「同一个类两个出处」的真实危害。
   *
   * 已修：adapter 里那两条挪到了 pages/login/index.wxss
   *      （页面级 wxss 优先级高于 app.wxss，效果一样且只影响登录页）。
   *
   * ⚠️ 2026-12-05：卡片高度 380rpx → 280rpx
   *   登录卡片里新增的「微信头像 + 昵称」那一行又被移走了
   *   （改到「我的 → 编辑资料」里去改，用户自己进「我的」再改）。
   *   现在卡片里只剩「协议勾选 + 微信登录按钮」，
   *   380rpx 装不满会在底部留一大片空白 —— 改回 280rpx。
   *   下面这两条断言的期望值跟着改了。
   * ------------------------------------------------------------------ */

  await test('登录页的紧凑化覆盖在页面级 wxss 里（不在 adapter 里）', () => {
    const loginWxss = readFile(path.join(frontRoot, 'pages', 'login', 'index.wxss'));

    /* ① 页面级 wxss 存在，且含这两条覆盖 */
    assert.ok(/\.login-page\s*\{[^}]*padding-top\s*:\s*200rpx/.test(loginWxss),
      'pages/login/index.wxss 里缺 .login-page { padding-top: 200rpx }');
    assert.ok(/\.login-card\s*\{[^}]*height\s*:\s*280rpx/.test(loginWxss),
      'pages/login/index.wxss 里缺 .login-card { height: 280rpx }');

    /* ② adapter 里【不能】再定义这两个类 */
    function bareDefs(src) {
      const body = src.replace(/\/\*[\s\S]*?\*\//g, '');
      const set = new Set();
      const re = /(^|[},])\s*\.([a-zA-Z][\w-]*)\s*(?=[,{:]|\s*[,{])/gm;
      let m;
      while ((m = re.exec(body)) !== null) set.add(m[2]);
      return set;
    }
    const adapterBare = bareDefs(adapter);
    ['login-page', 'login-card'].forEach(c => {
      assert.ok(!adapterBare.has(c),
        `adapter.wxss 又定义了 .${c} —— 它是 demo 的类（tokens 里已有），`
        + '在本层重复定义就是「两个出处」；页面级覆盖请写在 pages/login/index.wxss');
    });
  });

  await test('登录页覆盖的数值跟 tokens 原值对得上（别改错了目标）', () => {
    /* ⚠️ 必须先去掉注释再匹配 ——
     *   pages/login/index.wxss 的说明注释里举了
     *   「.login-card { height: 412rpx; }」这个【反例】，
     *   不去注释的话会先匹到注释里那行，拿到 412rpx。 */
    const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '');
    const loginWxss = strip(readFile(path.join(frontRoot, 'pages', 'login', 'index.wxss')));
    const tokensBody = strip(tokens);

    /* tokens 里 .login-card 的高度是 412rpx，页面级要覆盖成 280rpx */
    const tokensCard = tokensBody.match(/\.login-card\s*\{([^}]*)\}/);
    assert.ok(tokensCard, 'tokens.wxss 里找不到 .login-card');
    assert.ok(/height\s*:\s*412rpx/.test(tokensCard[1]),
      'tokens.wxss 里 .login-card 的 height 不是 412rpx —— '
      + 'demo 的卡片高度改了，页面级的 280rpx 覆盖值可能已经不对了');

    const pageCard = loginWxss.match(/\.login-card\s*\{([^}]*)\}/);
    assert.ok(pageCard && /height\s*:\s*280rpx/.test(pageCard[1]),
      'pages/login/index.wxss 里 .login-card 的 height 不是 280rpx');

    /* .login-page 只覆盖 padding-top，左右和底部必须保持 tokens 原值 */
    const pagePage = loginWxss.match(/\.login-page\s*\{([^}]*)\}/);
    assert.ok(pagePage, 'pages/login/index.wxss 里找不到 .login-page');
    assert.ok(/padding-top\s*:\s*200rpx/.test(pagePage[1]),
      'pages/login/index.wxss 里 .login-page 缺 padding-top: 200rpx');
    assert.ok(!/padding\s*:/.test(pagePage[1]),
      'pages/login/index.wxss 里 .login-page 写了 padding 简写 —— '
      + '会把 tokens 的左右 / 底部留白一起覆盖掉（应该只覆盖 padding-top）');
  });

  /* ============================================================
     二、广场页结构
     ============================================================ */
  console.log('\n【广场页】');

  await test('广场 WXML 没有嵌套三元（预览器的表达式求值不支持）', () => {
    /* 嵌套三元的特征：一个 {{ }} 里出现两个以上的顶层 '?' */
    const exps = squareWxml.match(/\{\{[\s\S]*?\}\}/g) || [];
    const bad = exps.filter(e => {
      /* 粗略判断：去掉字符串字面量后，顶层 '?' 超过 1 个 */
      const stripped = e.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
      let depth = 0;
      let q = 0;
      for (const c of stripped) {
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        else if (c === '?' && depth === 0) q++;
      }
      return q > 1;
    });
    assert.ok(bad.length === 0,
      `这些表达式里有嵌套三元：${bad.slice(0, 3).join(' ')} —— `
      + '应该改成在 JS 里预计算好状态，WXML 直接用');
  });

  await test('广场页的三个视图都在（推荐 / 关注的人 / 招募中）', () => {
    assert.ok(/key:\s*'rec'/.test(squareJs), '缺少「推荐」视图');
    assert.ok(/key:\s*'follow'/.test(squareJs), '缺少「关注的人」视图');
    assert.ok(/key:\s*'recruit'/.test(squareJs), '缺少「招募中」视图');
  });

  /* ⚠️ 2026-12-05 口径反转：广场的【筛选功能已下线】（用户口径）
   *   「广场上的筛选功能，不需要了，删了吧，只保留搜索功能。」
   *
   *   所以这里【反过来断言】：
   *     ① 三个视图（推荐 / 关注的人 / 招募中）必须还在
   *     ② 三组筛选（状态 / 周期 / 见证席强度）必须【已经不在】了
   *     ③ 搜索入口必须还在
   *
   *   【为什么后端不用改】
   *   GET /api/flags 的 status / days / tier 参数【全都还在】——
   *   它们是后端本来就有的，不是为了这个筛选功能新加的。
   *   前端不再传 = 后端走它默认的「不过滤」分支。
   */
  await test('广场页的筛选功能已下线（不再有三组筛选，但搜索还在）', () => {
    assert.ok(!/key:\s*'status'/.test(squareJs), '「状态」筛选还没删掉');
    assert.ok(!/key:\s*'days'/.test(squareJs), '「周期」筛选还没删掉');
    assert.ok(!/key:\s*'tier'/.test(squareJs), '「见证席强度」筛选还没删掉');
    assert.ok(/goSearch/.test(squareJs), '搜索入口被误删了');
  });

  await test('双列瀑布流用 flex 实现（小程序不支持 Grid）', () => {
    assert.ok(/\.feed-grid\s*\{[^}]*display\s*:\s*flex/.test(squareWxss),
      '广场页的 .feed-grid 没有用 flex —— 双列会变成竖着一列');
    assert.ok(/flex-wrap\s*:\s*wrap/.test(squareWxss),
      '.feed-grid 少了 flex-wrap:wrap —— 第 3 张卡不会换行');
  });

  await test('封面 3:4 用 padding-top 撑（小程序不支持 aspect-ratio）', () => {
    assert.ok(/padding-top\s*:\s*133/.test(squareWxss),
      '.feed-cover 没有用 padding-top 撑出 3:4 比例 —— 封面会塌成一条');
  });

  await test('WXML 用到的类在样式里都有定义（不允许「看着不对」但不报错）', () => {
    const used = new Set();
    const re = /class\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(squareWxml)) !== null) {
      m[1].split(/\s+/).forEach(c => {
        if (c && /^[a-zA-Z][\w-]*$/.test(c)) used.add(c);
      });
    }
    /* 三元里的字面量类名也算 */
    const lits = squareWxml.match(/'(on|off|brand|status-pill-[a-z]+)'/g) || [];
    lits.forEach(l => used.add(l.replace(/'/g, '')));

    const all = tokens + adapter + squareWxss;
    const missing = [...used].filter(c => {
      const re2 = new RegExp('\\.' + c.replace(/[-]/g, '\\-') + '[\\s,{]');
      return !re2.test(all);
    });
    assert.ok(missing.length === 0,
      `广场 WXML 用到但样式里没有的类：${missing.join(', ')}`);
  });

  await test('广场页 JSON 声明了 k-icon 组件', () => {
    const json = JSON.parse(readFile(path.join(SQUARE_DIR, 'index.json')));
    assert.ok(json.usingComponents && json.usingComponents['k-icon'],
      '广场页用了 <k-icon> 但 index.json 里没声明组件');
  });

  /* ============================================================
     三、后端广场接口
     ============================================================ */
  console.log('\n【后端广场接口】');

  const flagsRoute = readFile(path.join(root, 'src', 'routes', 'flags.js'));

  await test('广场接口支持 view / days / tier 参数', () => {
    assert.ok(/view/.test(flagsRoute), 'flags.js 里没有 view 参数');
    assert.ok(/req\.query\.days/.test(flagsRoute), 'flags.js 里没有 days 筛选');
    assert.ok(/req\.query\.tier/.test(flagsRoute), 'flags.js 里没有 tier 筛选');
  });

  await test('「关注的人」按发起人过滤（关注是人级关系）', () => {
    assert.ok(/FROM follow WHERE from_user = \?/.test(flagsRoute),
      'flags.js 的 follow 视图没有按 from_user 查关注关系');
    assert.ok(/f\.user_id IN \(/.test(flagsRoute),
      'flags.js 的 follow 视图没有按发起人过滤');
  });

  await test('广场列表返回封面 / 关系状态 / 招募信息', () => {
    ['cover:', 'myLike:', 'mySupervise:', 'myFollow:', 'recruiting:', 'recruitId:']
      .forEach(k => {
        assert.ok(flagsRoute.includes(k), `广场列表少了 ${k} 字段`);
      });
  });

  await test('广场列表带 statusText（中文状态，前端直接显示）', () => {
    assert.ok(/statusText:/.test(flagsRoute), '广场列表少了 statusText');
    assert.ok(/筹备中/.test(flagsRoute), 'statusText 没有做中英文映射');
  });

  /* ---- 汇总 ---- */
  console.log('\n════════════════════════════════════');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed) {
    console.log('\n失败明细：');
    failures.forEach((f) => console.log(`  · ${f.name}\n      ${f.message}`));
    process.exit(1);
  }
  console.log('✅ 第二阶段回归测试全部通过');
}

main().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
