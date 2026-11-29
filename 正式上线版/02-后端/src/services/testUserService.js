/**
 * 亏了 · 正式上线版 · 测试账号服务
 * ===========================================================================
 * 【这个文件做什么】
 *   1. 探测数据库里【用户表】和它上面的【信用分列 / 累计发起数列】叫什么
 *   2. 按探测到的名字查测试用户、查信用分
 *   3. 判断一个用户是不是「测试账号」
 *
 * 【为什么要动态探测，而不是写死 user / credit_score】
 *   需求原文：「自动适配项目现有的表名、字段名，不要强行写死字段」。
 *   所以这里先去 information_schema 扫一遍，
 *   找出「同时含 id 主键列 + openid 列 + 信用分列」的那张表 —— 那就是用户表。
 *   信用分列则按语义匹配（credit_score / credit / score …）。
 *   探测失败时回落到本项目当前库结构（user / credit_score / flags_created），
 *   保证在现有数据库下必然能跑通 —— 探测是"增强"，不是"硬依赖"。
 *
 * 【隔离性】
 *   本文件只被 src/middleware/testAuth.js 与 src/routes/test.js 使用，
 *   任何既有业务代码都不会 require 它 —— 所以删掉这个文件，
 *   对原有业务零影响。
 *
 * 【上线前清理】
 *   删除本文件 + src/middleware/testAuth.js + src/routes/test.js
 *   + scripts/seed-test-users.js + scripts/cleanup-test-users.js
 *   + server.js 的一行挂载 + config.js 的 test 配置块
 *   + 前端 pages/login 的面板段 + utils/api.js 的拦截段 + utils/store.js 的常量
 *   —— 详见《上线执行清单》里的「测试代码清理」小节。
 * ===========================================================================
 */
const db = require('../db');
const logger = require('../logger');

/* ---------------------------------------------------------------------------
 * 一、探测结果缓存
 * ------------------------------------------------------------------------ */

/**
 * 探测到的结构（进程内只探测一次）
 *   {
 *     userTable: 'user',
 *     idColumn: 'id',
 *     creditColumn: 'credit_score',
 *     flagsCreatedColumn: 'flags_created',
 *     nicknameColumn: 'nickname',
 *     openidColumn: 'openid',
 *     statTable: 'user_stat',
 *   }
 */
let schemaCache = null;

/* 兜底结构 —— 与 migrations/001_init.sql 一致 */
const FALLBACK_SCHEMA = {
  userTable: 'user',
  idColumn: 'id',
  creditColumn: 'credit_score',
  flagsCreatedColumn: 'flags_created',
  nicknameColumn: 'nickname',
  openidColumn: 'openid',
  statTable: 'user_stat',
};

/* 信用分列的候选名（按优先级） */
const CREDIT_CANDIDATES = ['credit_score', 'credit', 'score', 'credit_point', 'points'];
/* 累计发起数列的候选名 */
const FLAGS_CREATED_CANDIDATES = ['flags_created', 'flag_count', 'flags_count', 'created_flags'];
/* 昵称列的候选名 */
const NICKNAME_CANDIDATES = ['nickname', 'name', 'nick', 'display_name'];
/* openid 列的候选名（用来判定「这是不是用户表」） */
const OPENID_CANDIDATES = ['openid', 'open_id', 'unionid'];

/**
 * 把候选列名里第一个真实存在的挑出来
 * @param {Set<string>} cols 表的所有列
 * @param {string[]} candidates 候选（按优先级）
 * @param {string} fallback 都没命中时的兜底
 */
function pickColumn(cols, candidates, fallback) {
  for (const c of candidates) {
    if (cols.has(c)) return c;
  }
  return fallback;
}

/**
 * 探测用户表结构
 * @returns {Promise<object>}
 */
async function detectSchema() {
  if (schemaCache) return schemaCache;

  const result = Object.assign({}, FALLBACK_SCHEMA);

  try {
    /* ① 列出库里所有表
       ⚠️ 用 SHOW TABLES 而不是查 information_schema ——
          information_schema 是 MySQL 的【系统库】，不是本项目的业务表。
          （之前查 information_schema 会被 tests/schema-check.js
            当成「代码里引用了一张没建的表」而报错。） */
    const tableRows = await db.query('SHOW TABLES');
    const tables = (tableRows || []).map(function (r) {
      /* SHOW TABLES 返回的列名是 Tables_in_<库名>，不固定，取第一个值 */
      return Object.keys(r).map(function (k) { return r[k]; })[0];
    }).filter(Boolean);

    if (!tables.length) {
      logger.warn('测试账号：库里没有查到任何表 —— 使用兜底表名', FALLBACK_SCHEMA);
      schemaCache = result;
      return result;
    }

    /* ② 逐表看列，挑出「用户表」
       判据：含 openid 类列（这是本项目的用户表独有特征） */
    let userTable = null;
    let userCols = null;

    for (const t of tables) {
      const colRows = await db.query('SHOW COLUMNS FROM `' + t + '`');
      const cols = new Set((colRows || []).map(function (r) { return r.Field; }));
      const hasOpenid = OPENID_CANDIDATES.some(function (c) { return cols.has(c); });
      if (!hasOpenid) continue;

      /* 多个候选时优先名字就叫 user 的 */
      if (!userTable || t === FALLBACK_SCHEMA.userTable) {
        userTable = t;
        userCols = cols;
      }
    }

    if (!userTable) {
      logger.warn('测试账号：没找到带 openid 的用户表 —— 使用兜底表名', FALLBACK_SCHEMA);
      schemaCache = result;
      return result;
    }

    /* ③ 用户表上挑各列 */
    result.userTable = userTable;
    result.idColumn = pickColumn(userCols, ['id', 'user_id', 'uid'], FALLBACK_SCHEMA.idColumn);
    result.creditColumn = pickColumn(userCols, CREDIT_CANDIDATES, FALLBACK_SCHEMA.creditColumn);
    result.flagsCreatedColumn = pickColumn(
      userCols, FLAGS_CREATED_CANDIDATES, FALLBACK_SCHEMA.flagsCreatedColumn
    );
    result.nicknameColumn = pickColumn(userCols, NICKNAME_CANDIDATES, FALLBACK_SCHEMA.nicknameColumn);
    result.openidColumn = pickColumn(userCols, OPENID_CANDIDATES, FALLBACK_SCHEMA.openidColumn);

    /* ④ 找统计表（存 interaction_count / witness_rate 的那张） */
    const statCandidates = ['user_stat', 'user_stats', 'user_statistic', 'user_statistics'];
    for (const c of statCandidates) {
      if (tables.indexOf(c) >= 0) {
        result.statTable = c;
        break;
      }
    }

    logger.info('测试账号：已适配数据库结构', result);
  } catch (e) {
    logger.error('测试账号：结构探测失败 —— 使用兜底表名', { err: e.message });
  }

  schemaCache = result;
  return result;
}

/* ---------------------------------------------------------------------------
 * 二、测试账号的判定
 * ------------------------------------------------------------------------ */

/** 测试用户主键前缀 */
const TEST_ID_PREFIX = 'usr_test_';
/** 测试用户 openid 前缀（假的，绝不会匹配到真实微信用户） */
const TEST_OPENID_PREFIX = 'test_openid_';

/**
 * 判断一个用户是不是我们种入的测试账号
 *
 * 【为什么用两个条件而不是只看一个】
 *   只看主键前缀 —— 万一将来有真实用户主键碰巧以 usr_test_ 开头，会被误判；
 *   只看 openid 前缀 —— 同理。
 *   两个都满足才算，这样"测试账号"这个身份是明确且可控的。
 *
 * @param {object} user 用户行
 * @returns {boolean}
 */
function isTestUser(user) {
  if (!user) return false;
  const schema = schemaCache || FALLBACK_SCHEMA;
  const id = String(user[schema.idColumn] || user.id || '');
  const openid = String(user[schema.openidColumn] || user.openid || '');
  return id.indexOf(TEST_ID_PREFIX) === 0 && openid.indexOf(TEST_OPENID_PREFIX) === 0;
}

/**
 * 判断一个用户 id 是不是测试账号格式
 *   允许两种写法（前端下拉面板传主键，也允许人手动传纯编号）：
 *     usr_test_01
 *     01
 * @param {string} raw
 * @returns {string|null} 归一化后的主键，非法则 null
 */
function normalizeTestId(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;

  /* 已是完整主键 */
  if (s.indexOf(TEST_ID_PREFIX) === 0) return s;

  /* 纯编号 01 ~ 10 → usr_test_01 */
  if (/^\d{1,2}$/.test(s)) {
    const n = Number(s);
    if (n >= 1 && n <= 99) {
      return TEST_ID_PREFIX + String(n).padStart(2, '0');
    }
  }

  /* 01号 / 第01号 之类 */
  const m = s.match(/^第?\s*(\d{1,2})\s*号?$/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 99) return TEST_ID_PREFIX + String(n).padStart(2, '0');
  }

  return null;
}

/* ---------------------------------------------------------------------------
 * 三、查询
 * ------------------------------------------------------------------------ */

/**
 * 按主键查用户（用探测到的表名/列名）
 * @param {string} userId
 * @returns {Promise<object|null>}
 */
async function findUserById(userId) {
  const s = await detectSchema();
  const sql = `SELECT * FROM \`${s.userTable}\` WHERE \`${s.idColumn}\` = ?`;
  return db.queryOne(sql, [userId]);
}

/**
 * 列出全部测试账号
 *   判据：主键前缀 + openid 前缀（与 isTestUser 同口径）
 *
 * 【为什么 SQL 过滤之后还要再在 JS 里过滤一遍】
 *   双保险。
 *   万一以后数据库层面出了什么意外（比如某个环境的 LIKE 行为异常），
 *   JS 这一层的过滤能保证【真实用户绝对不会出现在测试账号列表里】——
 *   这条列表是要送到前端的，泄漏了就是安全问题。
 *
 * @returns {Promise<Array>}
 */
async function listTestUsers() {
  const s = await detectSchema();
  const sql = `SELECT * FROM \`${s.userTable}\`
    WHERE \`${s.idColumn}\` LIKE ? AND \`${s.openidColumn}\` LIKE ?
    ORDER BY \`${s.idColumn}\` ASC`;
  const rows = await db.query(sql, [TEST_ID_PREFIX + '%', TEST_OPENID_PREFIX + '%']);
  return (rows || []).filter(isTestUser);
}

/**
 * 读信用分
 * @param {object} user 用户行
 * @returns {number}
 */
function creditOf(user) {
  const s = schemaCache || FALLBACK_SCHEMA;
  const raw = user[s.creditColumn];
  const n = Number(raw);
  return Number.isNaN(n) ? 0 : n;
}

/**
 * 读累计发起 Flag 数（新人保护判据）
 * @param {object} user 用户行
 * @returns {number}
 */
function flagsCreatedOf(user) {
  const s = schemaCache || FALLBACK_SCHEMA;
  const n = Number(user[s.flagsCreatedColumn]);
  return Number.isNaN(n) ? 0 : n;
}

/**
 * 把用户行整理成前端要的形状
 * @param {object} user 用户行
 * @returns {object}
 */
function toAccount(user) {
  const s = schemaCache || FALLBACK_SCHEMA;
  const id = String(user[s.idColumn] || '');
  const nick = String(user[s.nicknameColumn] || '');
  const num = id.replace(TEST_ID_PREFIX, '');
  return {
    id: id,
    /* 编号 —— 前端下拉面板显示用（01号 ~ 10号） */
    code: num ? num + '号' : id,
    nickname: nick || ('测试' + (num || '')),
    creditScore: creditOf(user),
    flagsCreated: flagsCreatedOf(user),
    avatarUrl: String(user.avatar_url || ''),
    isTest: true,
  };
}

module.exports = {
  detectSchema,
  findUserById,
  listTestUsers,
  creditOf,
  flagsCreatedOf,
  toAccount,
  isTestUser,
  normalizeTestId,
  TEST_ID_PREFIX,
  TEST_OPENID_PREFIX,
  FALLBACK_SCHEMA,
};
