'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const from = 'style="top:{{statusBarHeight}}px"';
const to = 'style="top:{{statusBarHeight}}px;height:{{navBarHeight}}px"';

function walk(dir, out) {
  out = out || [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith('.wxml')) out.push(p);
  }
  return out;
}

let total = 0;
for (const f of walk(root)) {
  let s = fs.readFileSync(f, 'utf8');
  if (!s.includes(from)) continue;
  const c = s.split(from).length - 1;
  s = s.split(from).join(to);
  fs.writeFileSync(f, s);
  total += c;
  console.log(c, path.relative(root, f));
}
console.log('total replacements:', total);
