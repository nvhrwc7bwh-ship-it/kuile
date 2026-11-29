'use strict';
/* 临时：对比各页面根 class */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

['splash', 'square', 'me', 'index', 'notifs', 'login', 'profile', 'flag'].forEach(function (f) {
  const p = path.join(ROOT, 'pages', f, 'index.wxml');
  if (!fs.existsSync(p)) { console.log(f.padEnd(10), '→ (无)'); return; }
  const w = fs.readFileSync(p, 'utf8');
  const m = w.match(/<view class="([^"]+)"/);
  console.log(f.padEnd(10), '→', m ? m[1] : '?');
});
