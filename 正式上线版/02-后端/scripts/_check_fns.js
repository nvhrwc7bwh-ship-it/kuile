/**
 * 检查 webadmin/index.html 里所有被调用但未定义的函数
 * （防止再出现 loadStats is not defined 这类问题）
 */
const fs = require('fs');
const path = require('path');
const s = fs.readFileSync(path.join(__dirname, '..', 'webadmin', 'index.html'), 'utf8');

const m = s.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.log('❌ 没找到 script 块'); process.exit(1); }
const js = m[1];

/* 已定义的函数名 */
const defined = new Set();
let d;
const reDef = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
while ((d = reDef.exec(js))) defined.add(d[1]);
/* var xxx = function(...) */
const reVar = /var\s+([A-Za-z_$][\w$]*)\s*=\s*function/g;
while ((d = reVar.exec(js))) defined.add(d[1]);
/* 顶层 var 声明 */
const reVar2 = /var\s+([A-Za-z_$][\w$]*)\s*=/g;
while ((d = reVar2.exec(js))) defined.add(d[1]);
/* 浏览器全局 */
const globals = new Set([
  'window', 'document', 'fetch', 'console', 'setTimeout', 'clearTimeout', 'setInterval',
  'FormData', 'File', 'Blob', 'URL', 'confirm', 'alert', 'prompt', 'JSON', 'Object', 'Array',
  'String', 'Number', 'Boolean', 'Date', 'Math', 'Error', 'Promise', 'RegExp', 'parseInt',
  'parseFloat', 'isNaN', 'encodeURIComponent', 'decodeURIComponent', 'location', 'navigator',
  'sessionStorage', 'localStorage', 'Image', 'Map', 'Set', 'Symbol', 'NaN', 'Infinity',
  'var', 'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'function',
  'do', 'else', 'try', 'throw', 'case', 'void', 'delete', 'in', 'of', 'await', 'yield',
  'class', 'super', 'this', 'import', 'export', 'default', 'instanceof',
]);

/* 挂在 window 上的函数（window.xxx = function）*/
const reWin = /window\.([A-Za-z_$][\w$]*)\s*=\s*function/g;
while ((d = reWin.exec(js))) defined.add(d[1]);

/* 被调用的函数名 */
const called = new Map();
let c;
const reCall = /([A-Za-z_$][\w$]*)\s*\(/g;
while ((c = reCall.exec(js))) {
  const name = c[1];
  /* 排除：关键字、控制流、对象方法名、属性访问 */
  if (/^(if|for|while|switch|catch|return|typeof|new|function|do|else|try|throw|case|void|delete|in|of|await|yield|class|super|this|import|export|default|instanceof)$/.test(name)) continue;
  called.set(name, (called.get(name) || 0) + 1);
}

/* 排除：明显是方法调用的（前面是 . ） */
const reMethod = /\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
const methodNames = new Set();
while ((d = reMethod.exec(js))) methodNames.add(d[1]);

const missing = [];
for (const [name, cnt] of called) {
  if (defined.has(name) || globals.has(name) || methodNames.has(name)) continue;
  /* 排除出现在注释里的 */
  const inComment = js.split('\n').some(function (line) {
    return line.indexOf('/*') >= 0 && line.indexOf(name + '(') >= 0 && line.indexOf('//') < 0;
  });
  if (inComment) continue;
  missing.push(name + '(' + cnt + ')');
}

console.log('定义的函数数:', defined.size);
console.log(missing.length ? '❌ 疑似未定义: ' + missing.join(', ') : '✅ 没有未定义的函数调用');
