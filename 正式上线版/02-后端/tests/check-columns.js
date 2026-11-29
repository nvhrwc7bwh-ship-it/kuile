/**
 * 静态检查：代码里 SQL 用到的列，是否都存在于建表语句中。
 * 目的：抓出「查了不存在的列」这类必炸的 500 错误。
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(root, 'migrations');

/* ⚠️ 【Phase 2 修复】这里原来只读 001_init.sql 一个文件 ——
 *   第二阶段加了 002_phase2_fields.sql（ALTER TABLE 补列），
 *   新列写在 ALTER 语句里、不是 CREATE TABLE 里，
 *   只解析 001 就查不到这些列 → 会误报「引用了不存在的列」。
 *   —— 现在扫【所有】迁移文件，CREATE TABLE 和 ALTER TABLE ADD COLUMN 都算。
 */
const sqlFiles = fs.readdirSync(MIGRATIONS_DIR)
  .filter(f => f.endsWith('.sql'))
  .sort()
  .map(f => path.join(MIGRATIONS_DIR, f));

/* ---- 解析建表语句，得到 表名 -> 列名集合 ---- */
const tables = new Map();
/* 建表：CREATE TABLE `x` ( ... ) ENGINE */
const createRe = /CREATE TABLE\s+`?(\w+)`?\s*\(([\s\S]*?)\n\)\s*ENGINE/g;
/* 补列：ALTER TABLE `x` ADD COLUMN `a` ..., ADD COLUMN `b` ...;
 *   ⚠️ 一条 ALTER 里可以一次加多个列，所以先按「语句块」切，
 *      再在块里把每一个 ADD COLUMN 都找出来。
 *      （只匹配 ALTER TABLE 后面紧跟的那一个列会漏掉其余的列。） */
const alterBlockRe = /ALTER TABLE\s+`?(\w+)`?\s+([\s\S]*?);/g;
const addColRe = /ADD\s+(?:COLUMN\s+)?`?(\w+)`?\s+\w/g;

for (const f of sqlFiles) {
  const sql = fs.readFileSync(f, 'utf8');
  let m;
  while ((m = createRe.exec(sql))) {
    const table = m[1];
    const body = m[2];
    const cols = new Set();
    for (const line of body.split(/\r?\n/)) {
      const cm = /^\s*`(\w+)`\s+/.exec(line);
      if (cm) cols.add(cm[1]);
    }
    tables.set(table, cols);
  }
  /* ALTER 补的列加进同一张表 */
  let b;
  while ((b = alterBlockRe.exec(sql)) !== null) {
    const table = b[1];
    if (!tables.has(table)) tables.set(table, new Set());
    const cols = tables.get(table);
    let c;
    while ((c = addColRe.exec(b[2])) !== null) cols.add(c[1]);
  }
}

console.log(`已解析 ${tables.size} 张表：${[...tables.keys()].join(', ')}\n`);

/* ⚠️ 自检：002 补的列必须在列集合里。
 *   如果这里打不出 user_code / dismissed，说明 ALTER 的解析正则失效了 ——
 *   那会导致后面所有「查了不存在的列」的检查全部失效（假绿）。
 *   所以这一段是【必须存在】的自检，不是调试代码。 */
const ALTER_PROBE = [
  ['user', 'user_code'],
  ['user', 'gender'],
  ['user', 'age'],
  ['user', 'province'],
  ['notification', 'icon'],
  ['notification', 'cat'],
  ['notification', 'act'],
  ['notification', 'act_label'],
  ['notification', 'go_page'],
  ['notification', 'go_id'],
  ['notification', 'expired'],
  ['notification', 'dismissed'],
];
const missingAlterCols = ALTER_PROBE.filter(([t, c]) => !tables.get(t) || !tables.get(t).has(c));
if (missingAlterCols.length) {
  console.log('❌ ALTER 补的列没解析到（列检查会全部失效）：');
  missingAlterCols.forEach(([t, c]) => console.log(`     ${t}.${c}`));
  console.log('');
  process.exitCode = 1;
}

/* ---- 扫描所有 JS 里的 SQL ---- */
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '.git', 'logs'].includes(e.name)) continue;
      walk(p, out);
    } else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const files = walk(path.join(root, 'src'));
const problems = [];

for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const rel = path.relative(root, f);
  const lines = src.split(/\r?\n/);

  lines.forEach((ln, idx) => {
    // 找出 FROM/JOIN 的表别名
    const aliasMap = new Map();
    const joinRe = /\b(?:FROM|JOIN)\s+`?(\w+)`?\s*(?:AS\s+)?(\w+)?/gi;
    let j;
    while ((j = joinRe.exec(ln))) {
      const tbl = j[1];
      const alias = j[2] || tbl;
      if (tables.has(tbl)) aliasMap.set(alias.toLowerCase(), tbl);
    }
    if (!aliasMap.size) return;

    // 找出 <alias>.<column>
    const colRe = /\b(\w+)\.(\w+)\b/g;
    let c;
    while ((c = colRe.exec(ln))) {
      const alias = c[1].toLowerCase();
      const col = c[2];
      if (!aliasMap.has(alias)) continue;
      const tbl = aliasMap.get(alias);
      const known = tables.get(tbl);
      if (!known.has(col)) {
        problems.push({ file: rel, line: idx + 1, tbl, col, text: ln.trim() });
      }
    }
  });
}

if (!problems.length) {
  console.log('✅ 未发现「引用了不存在的列」的问题');
} else {
  const uniq = new Map();
  for (const p of problems) {
    const key = `${p.file}|${p.tbl}.${p.col}`;
    if (!uniq.has(key)) uniq.set(key, p);
  }
  console.log(`❌ 发现 ${uniq.size} 处「引用了不存在的列」：\n`);
  for (const p of uniq.values()) {
    console.log(`  ${p.file}:${p.line}`);
    console.log(`      表 ${p.tbl} 没有列 ${p.col}`);
    console.log(`      ${p.text}`);
  }
  process.exitCode = 1;
}
