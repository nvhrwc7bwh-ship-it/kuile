/**
 * 临时脚本：给各页 onBack 接上 nav.safeBack
 * 跑完可删
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const pages = [
  ['pages/appeal/index.js', '/pages/me/index'],
  ['pages/created/index.js', ''],
  ['pages/profile/index.js', ''],
  ['pages/witness/index.js', ''],
  ['pages/witnessEarnings/index.js', ''],
  ['pages/admin/index.js', '/pages/me/index'],
  ['pages/recruitDetail/index.js', '/pages/square/index'],
  ['pages/subs/index.js', '/pages/square/index'],
  ['pages/record/index.js', ''],
  ['pages/checkinDone/index.js', ''],
  ['pages/objection/index.js', ''],
  ['pages/editProfile/index.js', '/pages/me/index'],
  ['pages/userSearch/index.js', '/pages/square/index'],
  ['pages/flagMenu/index.js', ''],
  ['pages/witnessPool/index.js', ''],
  ['pages/checkinLogItem/index.js', ''],
  ['pages/supervisorCard/index.js', ''],
  ['pages/following/index.js', '/pages/square/index'],
  ['pages/checkinLog/index.js', ''],
  ['pages/credDetail/index.js', '/pages/me/index'],
  ['pages/myFlags/index.js', '/pages/me/index'],
  ['pages/creditLogs/index.js', '/pages/me/index'],
];

function ensureNavRequire(src) {
  if (/utils\/nav/.test(src) && /require\(/.test(src.match(/.*utils\/nav.*/)[0] || '')) {
    if (/const nav = require\(/.test(src)) return src;
  }
  if (/const nav = require\(/.test(src)) return src;

  const lines = src.split('\n');
  let lastReq = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^const .+require\(/.test(lines[i])) lastReq = i;
    else if (
      lastReq >= 0 &&
      lines[i].trim() &&
      !/^const .+require\(/.test(lines[i]) &&
      !/^\s*\*/.test(lines[i]) &&
      !/^\/\*/.test(lines[i]) &&
      !/^\s*\/\//.test(lines[i])
    ) {
      break;
    }
  }
  if (lastReq < 0) throw new Error('no require found');
  lines.splice(lastReq + 1, 0, "const nav = require('../../utils/nav');");
  return lines.join('\n');
}

function patchOnBack(src, call) {
  let next = src;

  next = next.replace(
    /onBack\(\)\s*\{\s*\r?\n?\s*wx\.navigateBack\(\{\s*fail:\s*function\s*\(\)\s*\{\s*wx\.switchTab\(\{\s*url:\s*'\/pages\/me\/index'\s*\}\);\s*\}\s*\}\);\s*\r?\n?\s*\}/g,
    'onBack() {\n    ' + call + ';\n  }'
  );

  next = next.replace(
    /onBack\(\)\s*\{\s*\r?\n?\s*wx\.navigateBack\(\);\s*\r?\n?\s*\}/g,
    'onBack() {\n    ' + call + ';\n  }'
  );

  return next;
}

let ok = 0;
const fail = [];

pages.forEach(function (item) {
  const rel = item[0];
  const fb = item[1];
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) {
    fail.push(rel + ' missing');
    return;
  }
  let src = fs.readFileSync(p, 'utf8');
  try {
    src = ensureNavRequire(src);
  } catch (e) {
    fail.push(rel + ' require: ' + e.message);
    return;
  }
  const call = fb ? "nav.safeBack('" + fb + "')" : 'nav.safeBack()';
  const next = patchOnBack(src, call);
  if (next === src && src.indexOf('nav.safeBack') < 0) {
    fail.push(rel + ' onBack pattern not matched');
    return;
  }
  fs.writeFileSync(p, next);
  ok++;
  console.log('OK', rel);
});

console.log('done ok=' + ok + ' fail=' + fail.length);
fail.forEach(function (f) {
  console.log(' FAIL', f);
});
