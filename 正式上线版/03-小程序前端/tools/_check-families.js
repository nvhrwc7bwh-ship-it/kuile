'use strict';
/* 校验 build-wxss.js 的 FAMILIES 白名单里每个类名在 demo CSS 里都有对应规则 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const css = fs.readFileSync(path.join(ROOT, 'demo/css/app.css'), 'utf8');
const b = fs.readFileSync(path.join(__dirname, 'build-wxss.js'), 'utf8');

const m = b.match(/const FAMILIES = \[([\s\S]*?)\n\];/);
if (!m) { console.error('找不到 FAMILIES'); process.exit(1); }

const names = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
const missing = [];
names.forEach(function (n) {
  const base = n.replace(/\*$/, '');
  /* 只看【选择器位置】出现过的类名 */
  const re = new RegExp('\\.' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])');
  if (!re.test(css)) missing.push(n);
});

console.log('家族总数: ' + names.length);
console.log('demo CSS 里找不到对应规则的: ' + missing.length);
missing.forEach(function (x) { console.log('  MISS ' + x); });
