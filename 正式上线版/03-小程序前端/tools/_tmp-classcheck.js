'use strict';
/* 临时：检查登录页用到的类名是否都有样式 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'styles', 'tokens.wxss'), 'utf8');
const ad = fs.readFileSync(path.join(ROOT, 'styles', 'adapter.wxss'), 'utf8');
const wxml = fs.readFileSync(path.join(ROOT, 'pages', 'login', 'index.wxml'), 'utf8');

const classes = new Set();
wxml.replace(/class="([^"]+)"/g, function (m, g) {
  g.split(/\s+/).forEach(function (c) { if (c) classes.add(c); });
  return m;
});

/* 动态类（{{ }} 里的表达式）单独标出来 */
const dynamic = new Set();
wxml.replace(/\{\{([^}]*)\}\}/g, function (m, g) {
  g.replace(/'([^']+)'/g, function (_m2, lit) { dynamic.add(lit); return _m2; });
  return m;
});

const missing = [];
[...classes, ...dynamic].forEach(function (c) {
  const re = new RegExp('\\.' + c.replace(/[-]/g, '\\-') + '(?![\\w-])');
  if (!re.test(css) && !re.test(ad)) missing.push(c);
});

console.log('静态类:', [...classes].join(' '));
console.log('\n动态类:', [...dynamic].join(' ') || '（无）');
console.log('\n缺样式的类:', missing.length ? missing.join(' ') : '（无）');

/* ---- 逐个确认关键类 ---- */
const KEY = [
  'login-page', 'login-deco', 'ld-arc', 'login-top', 'lh-dog', 'lh-logo',
  'login-card', 'em-b', 'login-panes', 'login-pane', 'btn', 'wx', 'block',
  'disabled', 'login-more', 'guest-link', 'login-foot', 'tap-val', 'sep',
  'btn-primary', 'btn-sm', 'btn-ghost',
  'test-box', 'test-tag', 'test-picker', 'test-select', 'test-ph',
  'test-detail', 'test-info', 'test-acts', 'test-btn', 'test-hint',
  'test-title', 'test-select-text', 'test-info-name', 'test-info-meta', 'on',
];
console.log('\n--- 关键类逐个确认 ---');
const gone = [];
KEY.forEach(function (c) {
  const re = new RegExp('\\.' + c.replace(/[-]/g, '\\-') + '(?![\\w-])');
  const inT = re.test(css);
  const inA = re.test(ad);
  if (!inT && !inA) gone.push(c);
  console.log(
    '  ' + (inT || inA ? '✓' : '✗') + ' ' + c.padEnd(18) +
    (inT ? 'tokens' : (inA ? 'adapter' : '【缺】'))
  );
});
console.log('\n结论：' + (gone.length ? '还缺 ' + gone.join(' ') : '全部齐了'));
