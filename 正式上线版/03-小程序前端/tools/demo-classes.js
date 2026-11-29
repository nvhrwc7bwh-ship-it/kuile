const fs = require('fs');
const path = require('path');
const repo = path.resolve(__dirname, '../../..');
const s = fs.readFileSync(path.join(repo, 'demo/js/pages.js'), 'utf8');

const targets = ['homeEmpty(', 'homePrep(', 'PAGES.home'];
targets.forEach(t => {
  const i = s.indexOf(t);
  if (i < 0) { console.log('【' + t + '】未找到\n'); return; }
  const seg = s.slice(i, i + 4000);
  const set = new Set();
  const re = /class="([^"]*)"/g;
  let m;
  while ((m = re.exec(seg)) !== null) {
    m[1].split(/\s+/).forEach(c => {
      c = c.trim();
      if (!c || c.includes('{') || c.includes('}')) return;
      set.add(c);
    });
  }
  console.log('=== ' + t + ' 用到的类 (' + set.size + ') ===');
  console.log([...set].join(' '));
  console.log('');
});
