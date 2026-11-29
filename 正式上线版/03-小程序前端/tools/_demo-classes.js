'use strict';
/* 从 demo 页面源码里抽出真实用到的 class 名（用于校对白名单） */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const css = fs.readFileSync(path.join(ROOT, 'demo/css/app.css'), 'utf8');
const pages = fs.readFileSync(path.join(ROOT, 'demo/js/pages.js'), 'utf8');
const state = fs.readFileSync(path.join(ROOT, 'demo/js/state.js'), 'utf8');

/* demo CSS 里出现过的所有类名 */
const cssClasses = new Set();
const re = /\.([a-zA-Z][\w-]*)/g;
let m;
while ((m = re.exec(css)) !== null) cssClasses.add(m[1]);

/* 目标页面名 */
const PAGES = process.argv.slice(2);
if (!PAGES.length) {
  console.error('用法: node tools/_demo-classes.js <pageName...>');
  process.exit(1);
}

PAGES.forEach(function (name) {
  const i = pages.indexOf('PAGES.' + name + ' =');
  if (i < 0) { console.log('== ' + name + ': 找不到'); return; }
  /* 取到下一个 PAGES.xxx 为止 */
  const j = pages.indexOf('\nPAGES.', i + 1);
  const body = pages.slice(i, j < 0 ? pages.length : j);

  /* 抽出所有 class="..." */
  const used = new Set();
  const cre = /class="([^"]*)"/g;
  let k;
  while ((k = cre.exec(body)) !== null) {
    k[1].split(/\s+/).filter(Boolean).forEach(function (c) {
      /* 去掉模板表达式 */
      const cc = c.replace(/\$\{[^}]*\}/g, '').replace(/^\$/, '').trim();
      if (!cc || /[{}]/.test(cc)) return;
      used.add(cc);
    });
  }

  const known = [...used].filter(c => cssClasses.has(c)).sort();
  const unknown = [...used].filter(c => !cssClasses.has(c)).sort();

  console.log('');
  console.log('== ' + name + ' (' + used.size + ' 个类)');
  console.log('  ✅ demo CSS 里有 (' + known.length + '): ' + known.join(' '));
  if (unknown.length) {
    console.log('  ❌ demo CSS 里没有 (' + unknown.length + '): ' + unknown.join(' '));
  }
});
