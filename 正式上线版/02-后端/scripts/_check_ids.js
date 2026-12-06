const fs = require('fs');
const s = fs.readFileSync('webadmin/index.html', 'utf8');

const ids = new Set();
let m;
const re = /\sid="([^"]+)"/g;
while ((m = re.exec(s))) ids.add(m[1]);

const used = new Set();
const re2 = /\$\('([^']+)'\)/g;
while ((m = re2.exec(s))) used.add(m[1]);

const missing = [...used].filter((i) => !ids.has(i));
console.log('HTML 定义的 id 数:', ids.size);
console.log('JS 引用的 id 数:', used.size);
console.log(missing.length ? '❌ 缺失: ' + missing.join(', ') : '✅ 所有 id 都存在');
