/**
 * 亏了 · 正式上线版 · 见证席候选池填充脚本的逻辑测试
 * ===========================================================================
 * 【这个文件做什么】
 *   验证 scripts/seed-witness-pool.js 的【判断逻辑】是对的：
 *     · 没在候选池里的测试号 → 新增
 *     · 已经在候选池且 status=open → 不动
 *     · 在候选池但 status=invited/closed → 改回 open
 *     · 跑第二遍不会重复插入（幂等）
 *     · 真人用户绝不会被碰
 *
 * 【为什么用自己写的假数据库，而不用 tests/_memdb.js】
 *   _memdb.js 不支持 LIKE —— 而本脚本和 testUserService 都依赖 LIKE
 *   （`WHERE id LIKE 'usr_test_%'`）。所以这里写一个【只支持本脚本
 *   用到的那几种 SQL】的轻量替身，专测决策逻辑。
 *
 * 【怎么用】
 *   node tests/seed-witness-pool.test.js
 * ===========================================================================
 */
'use strict';

const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

/* ---------------------------------------------------------------------------
 * 一、假数据库
 * ------------------------------------------------------------------------ */

/**
 * 只支持本脚本用到的那几种 SQL 的替身
 */
function makeFakeDb(seed) {
  const tables = {
    user: seed.users.slice(),
    witness_pool: seed.pool.slice(),
  };
  const log = { inserts: [], updates: [] };

  function like(v, pat) {
    const re = new RegExp('^' + pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$');
    return re.test(String(v));
  }

  function rowsOf(t) {
    if (!tables[t]) tables[t] = [];
    return tables[t];
  }

  const db = {
    log: log,
    tables: tables,

    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (/^SHOW\s+TABLES/i.test(s)) {
        return Object.keys(tables).map(function (t) {
          const o = {};
          o['Tables_in_db'] = t;
          return o;
        });
      }

      if (/^SHOW\s+COLUMNS\s+FROM/i.test(s)) {
        const cm = s.match(/^SHOW\s+COLUMNS\s+FROM\s+`?(\w+)`?/i);
        const rows = rowsOf(cm[1]);
        if (!rows.length) return [];
        return Object.keys(rows[0]).map(function (c) {
          const o = {};
          o.Field = c;
          o.Type = 'varchar(255)';
          return o;
        });
      }

      /* SELECT * FROM `user` WHERE `id` LIKE ? AND `openid` LIKE ? */
      if (/^SELECT \* FROM/i.test(s)) {
        const cm = s.match(/FROM\s+`?(\w+)`?/i);
        const rows = rowsOf(cm[1]).slice();
        /* 收集 WHERE 里的 LIKE 条件 */
        const likeM = s.match(/`?(\w+)`?\s+LIKE\s+\?/gi) || [];
        let p = 0;
        const likeCols = [];
        likeM.forEach(function (m) {
          likeCols.push({ col: m.match(/`?(\w+)`?\s+LIKE/)[1], pat: params[p++] });
        });
        return rows.filter(function (r) {
          return likeCols.every(function (lc) { return like(r[lc.col], lc.pat); });
        });
      }

      /* SELECT COUNT(*) AS c FROM witness_pool WHERE ... */
      if (/^SELECT COUNT/i.test(s)) {
        const cm = s.match(/FROM\s+`?(\w+)`?/i);
        let rows = rowsOf(cm[1]).slice();
        const whereM = s.match(/WHERE\s+(.*)$/i);
        if (whereM) {
          const w = whereM[1];
          /* NOT LIKE 'xxx' —— 模式是【字面量】写在 SQL 里的，不是 ? */
          const notLike = w.match(/`?(\w+)`?\s+NOT\s+LIKE\s+'([^']*)'/i);
          if (notLike) {
            rows = rows.filter(function (r) { return !like(r[notLike[1]], notLike[2]); });
          }
          /* = 'open' */
          const eq = w.match(/`?(\w+)`?\s*=\s*'(\w+)'/i);
          if (eq) {
            rows = rows.filter(function (r) { return String(r[eq[1]]) === eq[2]; });
          }
        }
        return [{ c: rows.length }];
      }

      /* SELECT id, user_id, status, interaction_count FROM witness_pool */
      if (/^SELECT\s+id,\s*user_id/i.test(s)) {
        const cm = s.match(/FROM\s+`?(\w+)`?/i);
        return rowsOf(cm[1]).map(function (r) {
          return {
            id: r.id,
            user_id: r.user_id,
            status: r.status,
            interaction_count: r.interaction_count,
          };
        });
      }

      throw new Error('假数据库不认识的 SELECT：' + s);
    },

    async execute(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (/^INSERT INTO/i.test(s)) {
        const cm = s.match(/INSERT INTO\s+`?(\w+)`?/i);
        const table = cm[1];
        const rows = rowsOf(table);
        const colsM = s.match(/\(([^)]*)\)\s*VALUES/i);
        const cols = colsM[1].split(',').map(function (c) { return c.trim().replace(/`/g, ''); });
        /* 值里有字面量 'open'，也有 ? */
        const valsPart = s.match(/VALUES\s*\(([^)]*)\)/i)[1];
        const parts = valsPart.split(',').map(function (p) { return p.trim(); });
        const obj = {};
        let pi = 0;
        cols.forEach(function (c, i) {
          const raw = parts[i];
          if (raw === '?') { obj[c] = params[pi++]; }
          else { obj[c] = raw.replace(/^'|'$/g, ''); }
        });
        rows.push(obj);
        log.inserts.push(obj);
        return { affectedRows: 1 };
      }

      if (/^UPDATE/i.test(s)) {
        const cm = s.match(/UPDATE\s+`?(\w+)`?/i);
        const rows = rowsOf(cm[1]);
        const setPart = s.match(/SET\s+(.*?)\s+WHERE/i)[1];
        const setCols = setPart.split(',').map(function (c) { return c.trim().split('=')[0].trim().replace(/`/g, ''); });
        const setOps = setPart.split(',').map(function (c) { return c.trim().split('=').slice(1).join('=').trim(); });
        const p = params.slice();
        const setValues = setOps.map(function (op) {
          if (op === '?') return p.shift();
          return op.replace(/^'|'$/g, '');
        });
        const whereM = s.match(/WHERE\s+`?(\w+)`?\s*=\s*\?/i);
        const target = p.shift();
        let n = 0;
        rows.forEach(function (r) {
          if (String(r[whereM[1]]) !== String(target)) return;
          setCols.forEach(function (c, i) { r[c] = setValues[i]; });
          n++;
        });
        log.updates.push({ table: cm[1], setCols: setCols, setValues: setValues, target: target });
        return { affectedRows: n };
      }

      throw new Error('假数据库不认识的写语句：' + s);
    },

    async close() {},
  };

  return db;
}

/* ---------------------------------------------------------------------------
 * 二、跑脚本
 * ------------------------------------------------------------------------ */

/**
 * 用假数据库跑一遍 seed-witness-pool.js
 * @param {object} seed 种子数据
 * @returns {Promise<object>} 跑完后的状态
 */
function runScript(seed, args) {
  const db = makeFakeDb(seed);

  /* 把 db 模块换掉 */
  const dbPath = require.resolve(path.join(ROOT, 'src', 'db'));
  const realDb = require.cache[dbPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };

  /* 备份 process.argv / process.exit / console.log / console.error */
  const realArgv = process.argv;
  const realExit = process.exit;
  const realLog = console.log;
  const realErr = console.error;
  let exitCode = null;
  process.argv = ['node', 'seed-witness-pool.js'].concat(args || []);
  /* ⚠️ --prod 时脚本会 process.exit(1) —— 这里【抛出去】而不是真退出，
   *   否则脚本会继续往下跑（真退出就不会），测试就测不到「拒绝」这个行为了。
   *   用 throw 保证后面的代码真的不执行。
   *
   * ⚠️ 但这个 throw 会被脚本自己的 .catch 接住 → 它又调 process.exit(1) →
   *   再 throw → 变成【未处理的 Promise 拒绝】。
   *   所以要用 unhandledRejection / uncaughtException 兜住，
   *   把这个特殊的错误静默吃掉。 */
  process.exit = function (code) {
    exitCode = code;
    const err = new Error('__EXIT__');
    err.__exit = true;
    throw err;
  };
  /* 脚本输出挺吵 —— 测试期间静音 */
  console.log = function () {};
  console.error = function () {};

  const onRejection = function (e) {
    if (e && e.__exit) return;
    throw e;
  };
  const onException = function (e) {
    if (e && e.__exit) return;
    throw e;
  };
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);

  /* 加载脚本（它会自己跑 main()） */
  const scriptPath = require.resolve(path.join(ROOT, 'scripts', 'seed-witness-pool.js'));
  delete require.cache[scriptPath];
  try {
    require(scriptPath);
  } catch (e) {
    if (!e || !e.__exit) throw e;
  }

  /* 脚本是异步的 —— 等它把事件循环排空 */
  return new Promise(function (resolve) {
    setTimeout(function () {
      process.argv = realArgv;
      process.exit = realExit;
      console.log = realLog;
      console.error = realErr;
      process.removeListener('unhandledRejection', onRejection);
      process.removeListener('uncaughtException', onException);
      if (realDb) require.cache[dbPath] = realDb;
      resolve({
        db: db,
        log: db.log,
        pool: db.tables.witness_pool,
        exitCode: exitCode,
      });
    }, 60);
  });
}

/* ---------------------------------------------------------------------------
 * 三、测试
 * ------------------------------------------------------------------------ */

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(function () { passed++; console.log('  ✓ ' + name); })
    .catch(function (e) {
      failed++;
      failures.push({ name: name, message: e.message });
      console.log('  ✗ ' + name + '\n      ' + e.message);
    });
}

/* 三个测试账号 + 一个真人（用来验证真人不会被碰） */
function baseSeed() {
  return {
    users: [
      { id: 'usr_test_01', openid: 'test_openid_01', nickname: '测试01号', credit_score: 60, flags_created: 0 },
      { id: 'usr_test_02', openid: 'test_openid_02', nickname: '测试02号', credit_score: 60, flags_created: 0 },
      { id: 'usr_test_03', openid: 'test_openid_03', nickname: '测试03号', credit_score: 60, flags_created: 0 },
      { id: 'usr_real_99', openid: 'ox_real_99', nickname: '真实用户', credit_score: 60, flags_created: 0 },
    ],
    pool: [],
  };
}

async function main() {
  console.log('\n══════ 亏了 · 候选池填充脚本测试 ══════\n');

  await test('① 没在候选池的测试号 → 全部新增，status=open', async function () {
    const r = await runScript(baseSeed());
    assert.strictEqual(r.log.inserts.length, 3, '应该新增 3 个，实际 ' + r.log.inserts.length);
    r.log.inserts.forEach(function (i) {
      assert.strictEqual(i.status, 'open', 'status 应该是 open');
      assert.strictEqual(i.interaction_count, 10, 'interaction_count 应该是 10');
      /* ⚠️ 要查的是【被写进去的账号】(user_id)，不是记录自身的 id */
      assert.ok(i.user_id.indexOf('usr_test_') === 0, '只准写测试号，实际 ' + i.user_id);
    });
  });

  await test('② 真人用户绝不会被写进候选池', async function () {
    const r = await runScript(baseSeed());
    r.log.inserts.forEach(function (i) {
      assert.ok(i.user_id.indexOf('usr_test_') === 0, '不该写真人，实际 ' + i.user_id);
    });
    const real = r.pool.filter(function (p) { return p.user_id === 'usr_real_99'; });
    assert.strictEqual(real.length, 0, '真人被写进去了');
  });

  await test('③ 已经在候选池且 open 的号 → 不动', async function () {
    const seed = baseSeed();
    seed.pool = [{
      id: 'wp_existing_01', user_id: 'usr_test_01', status: 'open', interaction_count: 10,
    }];
    const r = await runScript(seed);
    /* 只应新增 2 个（02 / 03），01 不该动 */
    assert.strictEqual(r.log.inserts.length, 2, '应该新增 2 个，实际 ' + r.log.inserts.length);
    assert.strictEqual(r.log.updates.length, 0, '不该有 update，实际 ' + r.log.updates.length);
    const ids = r.log.inserts.map(function (i) { return i.user_id; });
    assert.ok(ids.indexOf('usr_test_01') < 0, '不该重复插入 01');
  });

  await test('④ 在候选池但 status=invited/closed 的号 → 改回 open', async function () {
    const seed = baseSeed();
    seed.pool = [
      { id: 'wp_a', user_id: 'usr_test_01', status: 'invited', interaction_count: 10 },
      { id: 'wp_b', user_id: 'usr_test_02', status: 'closed', interaction_count: 10 },
    ];
    const r = await runScript(seed);
    assert.strictEqual(r.log.updates.length, 2, '应该 update 2 个，实际 ' + r.log.updates.length);
    r.log.updates.forEach(function (u) {
      assert.strictEqual(u.setCols.indexOf('status') >= 0, true, '应该改 status');
      assert.strictEqual(u.setValues[u.setCols.indexOf('status')], 'open', '应该改成 open');
    });
    assert.strictEqual(r.log.inserts.length, 1, '只该新增 03，实际 ' + r.log.inserts.length);
  });

  await test('⑤ 幂等：跑第二遍不会重复插入', async function () {
    const seed = baseSeed();
    const first = await runScript(seed);
    assert.strictEqual(first.log.inserts.length, 3, '第一遍新增 3 个');

    /* 用第一遍的结果当种子，再跑一遍 */
    const seed2 = baseSeed();
    seed2.pool = first.pool.slice();
    const second = await runScript(seed2);
    assert.strictEqual(second.log.inserts.length, 0, '第二遍不该再插入，实际 ' + second.log.inserts.length);
    assert.strictEqual(second.log.updates.length, 0, '第二遍不该有 update');
  });

  await test('⑥ --dry-run 不写任何东西', async function () {
    const r = await runScript(baseSeed(), ['--dry-run']);
    assert.strictEqual(r.log.inserts.length, 0, 'dry-run 不该插入');
    assert.strictEqual(r.log.updates.length, 0, 'dry-run 不该更新');
    assert.strictEqual(r.pool.length, 0, 'dry-run 候选池应该还是空的');
  });

  await test('⑦ --prod 直接拒绝执行', async function () {
    const r = await runScript(baseSeed(), ['--prod']);
    assert.strictEqual(r.log.inserts.length, 0, '--prod 不该插入');
    assert.strictEqual(r.pool.length, 0, '--prod 候选池应该还是空的');
    assert.strictEqual(r.exitCode, 1, '--prod 应该以退出码 1 结束，实际 ' + r.exitCode);
  });

  console.log('\n════════════════════════════════════');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');

  if (failed) {
    console.log('\n失败明细：');
    failures.forEach(function (f) {
      console.log('  · ' + f.name + '\n      ' + f.message);
    });
    console.log('\n❌ 候选池填充脚本测试未通过');
    process.exit(1);
  }
  console.log('\n✅ 候选池填充脚本测试全部通过');
}

main().catch(function (e) {
  console.error('\n❌ 测试脚本本身出错：', e);
  process.exit(1);
});
