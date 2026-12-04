/**
 * 亏了 · 正式上线版 · 迁移脚本 007 自检
 * ---------------------------------------------------------------------------
 *   检查 migrations/007_notif_read_key.sql 的关键结构。
 *   （不连数据库 —— 只做静态检查，跑得快）
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'migrations', '007_notif_read_key.sql');
const sql = fs.readFileSync(FILE, 'utf8');

let passed = 0, failed = 0;
function assert(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + '  ' + (detail || '')); }
}

console.log('\n══════ 迁移 007 自检 ══════\n');

/* ① 引号配平 —— 字符串里的单引号必须成对 */
const quotes = (sql.match(/'/g) || []).length;
assert('① 单引号成对', quotes % 2 === 0, '实际 ' + quotes + ' 个');

/* ② 有 read_key 列 */
assert('② 有 ADD COLUMN read_key',
  sql.indexOf('ADD COLUMN') >= 0 && sql.indexOf('read_key') >= 0);

/* ③ 有索引 */
assert('③ 有 idx_notif_read_key', sql.indexOf('idx_notif_read_key') >= 0);

/* ④ 条件执行 —— 避免重复跑报错 */
assert('④ 用 information_schema 判断列是否存在（幂等）',
  sql.indexOf('information_schema.COLUMNS') >= 0);
assert('⑤ 用 information_schema 判断索引是否存在（幂等）',
  sql.indexOf('information_schema.STATISTICS') >= 0);

/* ⑥ PREPARE / EXECUTE / DEALLOCATE 配对
 *   ⚠️ 必须先去掉注释再数 ——
 *     注释里也会出现「PREPARE」这个词（说明为什么这么写），
 *     不去注释就会数出 4 个。
 *
 *   ⚠️【为什么用 \bPREPARE\s+\w+\s+FROM 而不是直接数 PREPARE】
 *   `DEALLOCATE PREPARE stmt;` 这行里也有 PREPARE ——
 *   直接数会把 2 条语句数成 4 个。
 *   只匹配「PREPARE 变量 FROM」这种【声明】形式才准。 */
const code = sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
const p = (code.match(/\bPREPARE\s+\w+\s+FROM\b/g) || []).length;
const e = (code.match(/\bEXECUTE\s+\w+\s*;/g) || []).length;
const d = (code.match(/\bDEALLOCATE\s+PREPARE\b/g) || []).length;
assert('⑥ PREPARE/EXECUTE/DEALLOCATE 各 2 次且配对',
  p === 2 && e === 2 && d === 2, 'PREPARE=' + p + ' EXECUTE=' + e + ' DEALLOCATE=' + d);

/* ⑦ 不该有裸的 ALTER（必须包在条件执行里） */
const bareAlter = (sql.match(/^\s*ALTER TABLE/gm) || []).length;
assert('⑦ 没有裸的 ALTER TABLE（全部包在条件执行里）',
  bareAlter === 0, '发现 ' + bareAlter + ' 条裸 ALTER');

console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
if (failed) process.exit(1);
console.log('✅ 迁移 007 结构正确');
