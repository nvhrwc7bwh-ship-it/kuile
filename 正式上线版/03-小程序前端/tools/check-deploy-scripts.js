/* ============================================================================
 * 亏了 · 部署脚本结构体检
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   部署脚本跑在服务器上，出错的代价是「线上服务起不来」。
 *   而服务器上没有编辑器，改一行要 SSH 上去重新传 —— 所以【在本地就要拦下错】。
 *
 * 【查什么】
 *   1. 关键字配对（if/fi、for/do…done、case/esac、function/}）
 *   2. 引号配对（单引号、双引号）
 *   3. 【危险操作】—— rm -rf / 变量为空的路径
 *      这是脚本类事故里最常见、后果最严重的一类：
 *      `rm -rf "$VAR/"` 里 $VAR 为空就会变成 `rm -rf /`。
 *   4. source 的公共库是否存在
 *
 * 【注意】
 *   这不是完整的 shell 语法检查器 —— 它只查「最常见、最要命」的那几类。
 *   真正的验证还是要在服务器上跑一次。
 * ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');

/* 【目录】
 *   部署脚本在 正式上线版/04-部署脚本/
 *   本检查器在 正式上线版/03-小程序前端/tools/
 *   所以要往上退两级。
 */
const DIR = path.resolve(__dirname, '..', '..', '04-部署脚本');
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter(f => f.endsWith('.sh')) : [];

let problems = 0;

/**
 * 把源码「遮罩」成等长但内容无意义的版本
 * ---------------------------------------------------------------------------
 * 【为什么需要】
 *   检查器要判断的关键字（if/fi、引号、rm -rf）如果在注释或字符串里，
 *   就会误报：
 *     · 注释里写「`rm -rf $VAR/` 有风险」→ 被当成真的删除命令
 *     · `node -e "多行\n字符串"` → 每行引号都不成对 → 误报
 *   所以先把注释和字符串内容替换成空格（保留长度和换行），
 *   这样位置对得上，但内容不会干扰判断。
 *
 * 【遮罩规则】
 *   · 单引号字符串：内部全部遮罩（不能含单引号）
 *   · 双引号字符串：内部全部遮罩（可跨行）
 *   · 反斜杠转义：下一个字符不参与判断
 *   · # 注释：到行尾全部遮罩（不在字符串里时才算注释）
 */
function mask(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;

  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) {
      if (out[k] !== '\n') out[k] = ' ';
    }
  };

  while (i < n) {
    const c = src[i];

    /* 单引号字符串 */
    if (c === "'") {
      const start = i;
      i++;
      while (i < n && src[i] !== "'") {
        if (src[i] === '\\') i++;
        i++;
      }
      if (i < n) i++;               /* 跳过收尾的引号 */
      blank(start, i);
      continue;
    }

    /* 双引号字符串（可跨行） */
    if (c === '"') {
      const start = i;
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\') i++;
        i++;
      }
      if (i < n) i++;
      blank(start, i);
      continue;
    }

    /* 注释 */
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      blank(start, i);
      continue;
    }

    i++;
  }

  return out.join('');
}

/** 关键字配对检查 */
function checkBlocks(src, file) {
  const code = mask(src);
  const lines = code.split('\n');

  const stack = [];
  let inHere = false;

  lines.forEach((line, i) => {
    const t = line.trim();
    const ln = i + 1;

    /* heredoc：<<'EOF' 到 EOF 之间的内容整段跳过 */
    if (inHere) {
      if (t === 'EOF' || t === 'EOT') inHere = false;
      return;
    }
    if (/<<\s*'?EOF'?/.test(t)) { inHere = true; return; }

    /* 开块 */
    if (/^(if|for|while|until)\b/.test(t) || /^(case)\b/.test(t)) {
      stack.push({ kw: t.split(/\s/)[0], line: ln, raw: t });
      return;
    }
    /* elif/else 不开新块 */
    if (/^(elif|else)\b/.test(t)) return;

    /* do 单独开块 */
    if (/^do\b/.test(t)) {
      stack.push({ kw: 'do', line: ln, raw: t });
      return;
    }

    /* 关块 */
    if (/^fi\b/.test(t)) {
      const top = stack.pop();
      if (!top || (top.kw !== 'if' && top.kw !== 'for' && top.kw !== 'while' && top.kw !== 'until')) {
        report(file, ln, `fi 没有配对的 if（栈顶是 ${top ? top.kw + '@' + top.line : '空'}）`);
      }
      return;
    }
    if (/^done\b/.test(t)) {
      const top = stack.pop();
      if (!top || (top.kw !== 'do' && top.kw !== 'for' && top.kw !== 'while')) {
        report(file, ln, `done 没有配对的 for/while/do（栈顶是 ${top ? top.kw + '@' + top.line : '空'}）`);
      }
      return;
    }
    if (/^esac\b/.test(t)) {
      const top = stack.pop();
      if (!top || top.kw !== 'case') {
        report(file, ln, `esac 没有配对的 case（栈顶是 ${top ? top.kw + '@' + top.line : '空'}）`);
      }
      return;
    }
    if (/^\}\s*$/.test(t)) {
      const top = stack.pop();
      if (!top || top.kw !== 'function') {
        report(file, ln, `} 没有配对的 function（栈顶是 ${top ? top.kw + '@' + top.line : '空'}）`);
      }
      return;
    }
    if (/^(function|[A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{/.test(t)) {
      stack.push({ kw: 'function', line: ln, raw: t });
      return;
    }
  });

  stack.forEach(s => {
    report(file, s.line, `${s.kw} 没有闭合`);
  });
}

/** 引号配对检查（在【遮罩后】的源码上看 —— 引号本身已被替换成空格） */
function checkQuotes(src, file) {
  const code = mask(src);
  const lines = code.split('\n');

  /* 遮罩后，字符串的引号被替换成了空格 ——
   * 那怎么判断「引号配不配对」？
   * 做法：单独再算一遍「原始引号数」，
   *   但要排除注释里的引号。
   *   最稳的办法是：先算出 mask 之后的代码，
   *   再跟原始源码逐字符比对，找出「原始是引号、mask 后不是空格」的位置 ——
   *   那些就是被正确识别并遮罩掉的引号。
   *   剩下没被遮罩的引号才可能是「落单」的。
   *
   * ⚠️ 简化实现：直接统计原始源码里、去掉注释后的引号数。
   *   注释的识别用「不在引号里的 #」——和 mask 的规则一致。 */
  let inSq = false, inDq = false;
  let sqCount = 0, dqCount = 0;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];

    if (!inSq && !inDq && c === '#') {
      /* 注释到行尾 */
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '\\') { i++; continue; }
    if (c === "'" && !inDq) { inSq = !inSq; sqCount++; continue; }
    if (c === '"' && !inSq) { inDq = !inDq; dqCount++; continue; }
  }

  if (sqCount % 2 !== 0) {
    report(file, 0, `单引号总数为奇数（${sqCount} 个）—— 很可能有引号没闭合`);
  }
  if (dqCount % 2 !== 0) {
    report(file, 0, `双引号总数为奇数（${dqCount} 个）—— 很可能有引号没闭合`);
  }

  /* 遮罩后仍然存在引号字符 = mask 没盖住的漏网之鱼 */
  const leftover = (code.match(/['"]/g) || []).length;
  if (leftover > 0) {
    lines.forEach((line, i) => {
      if (/['"]/.test(line)) {
        report(file, i + 1, `引号没被正确识别（可能是转义没配平）：${line.trim().slice(0, 60)}`);
      }
    });
  }
}

/** 危险删除检查 */
function checkDangerous(src, file) {
  const code = mask(src);
  const lines = code.split('\n');
  lines.forEach((line, i) => {
    const t = line.trim();

    /* rm -rf 后面跟着一个【未加引号】的变量 —— 变量为空就会删掉 / */
    if (/\brm\s+-[a-zA-Z]*[rf]/.test(t)) {
      const m = t.match(/\brm\s+-[a-zA-Z]*[rf]*\s+(\S+)/);
      if (m) {
        const target = m[1];
        const isVar = /^\$/.test(target);
        const isUnquotedVar = isVar && !/^["']/.test(target);
        if (isUnquotedVar) {
          report(file, i + 1, `危险：rm 的目标是未加引号的变量（${target}）—— 变量为空时会删错位置`);
        }
        if (/^\/$/.test(target) || target === '/' || target === '/*') {
          report(file, i + 1, `危险：rm 的目标是根目录（${target}）`);
        }
      }
    }

    /* find ... -delete 也要看一眼 */
    if (/find\b/.test(t) && /-delete\b/.test(t)) {
      if (/find\s+\$[A-Za-z_]/.test(t) && !/find\s+"\$/.test(t)) {
        report(file, i + 1, `危险：find 的路径是未加引号的变量`);
      }
    }
  });
}

/** source 的公共库是否存在 */
function checkSources(src, file) {
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    const m = line.match(/^source\s+"([^"]+)"/);
    if (!m) return;
    /* 里面有 $(...) 的（动态路径）—— 只检查文件名部分 */
    const name = m[1].split('/').pop();
    if (!name || name.includes('$')) return;
    if (!fs.existsSync(path.join(DIR, name))) {
      report(file, i + 1, `source 的文件不存在：${name}`);
    }
  });
}

/** 必需的安全函数是否用上了 */
function checkSafety(src, file) {
  if (!fs.existsSync(path.join(DIR, 'kuile-env.sh'))) return;

  /* 用了 rm/find -delete 的脚本，必须有安全检查 */
  const hasDelete = /\brm\s+-[a-zA-Z]*[rf]/.test(src) || /find\b.*-delete/.test(src);
  if (hasDelete && !/assert_safe_to_delete/.test(src)) {
    report(file, 0, `有删除操作但没调用 assert_safe_to_delete`);
  }
}

function report(file, line, msg) {
  problems++;
  console.log(`  [${file}${line ? ':' + line : ''}] ${msg}`);
}

console.log('=== 部署脚本结构体检 ===');
files.forEach(f => {
  const src = fs.readFileSync(path.join(DIR, f), 'utf8');
  const before = problems;
  checkBlocks(src, f);
  checkQuotes(src, f);
  checkDangerous(src, f);
  checkSources(src, f);
  checkSafety(src, f);
  const found = problems - before;
  console.log(`  ${found ? '❌' : '✅'} ${f}${found ? ' —— ' + found + ' 处问题' : ''}`);
});

console.log('');
if (problems) {
  console.log(`❌ 共发现 ${problems} 处问题`);
  process.exit(1);
} else {
  console.log('✅ 全部通过 —— 结构配对、引号、危险操作、source 依赖都没问题');
}
