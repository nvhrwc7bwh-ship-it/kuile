/**
 * 亏了 · 工具 · 打印数据库表结构
 * ---------------------------------------------------------------------------
 * 【用法】
 *   node tools/show-tables.js user_stat record_card
 */
const fs = require('fs');
const path = require('path');

const SQL = path.resolve(__dirname, '../../02-后端/migrations/001_init.sql');
const src = fs.readFileSync(SQL, 'utf8');

const names = process.argv.slice(2);
if (!names.length) {
  console.error('用法: node tools/show-tables.js <表名...>');
  process.exit(1);
}

names.forEach(function (t) {
  const key = 'CREATE TABLE `' + t + '`';
  const i = src.indexOf(key);
  if (i < 0) {
    console.log('== ' + t + ' —— 没找到');
    return;
  }
  const j = src.indexOf(';', i);
  console.log('== ' + t + '\n' + src.slice(i, j) + ';\n');
});
