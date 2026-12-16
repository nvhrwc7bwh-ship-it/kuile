/**
 * Flag 小程序码 + 详情页「我想当见证」
 * ---------------------------------------------------------------------------
 * 不真打微信 / COS：把 wechatMp / cos 换成替身。
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..');

/* ---- 极简内存库 ---- */
function makeMemDb() {
  const tables = {
    flag: [],
    recruit: [],
    recruit_applicant: [],
    flag_witness: [],
  };
  function match(row, where, params) {
    /* 极简：只支持 id / flag_id / status / user_id / recruit_id 等值匹配 */
    let i = 0;
    const parts = String(where || '').split(/\s+AND\s+/i);
    for (const p of parts) {
      /* 字面量：status = 'accepted' */
      const lit = /^\s*(\w+)\s*=\s*'([^']*)'\s*$/i.exec(p.trim());
      if (lit) {
        if (String(row[lit[1]]) !== lit[2]) return false;
        continue;
      }
      const m = /^\s*(\w+)\s*=\s*\?\s*$/i.exec(p.trim());
      if (!m) continue;
      const col = m[1];
      const val = params[i++];
      if (String(row[col]) !== String(val)) return false;
    }
    return true;
  }
  return {
    async queryOne(sql, params) {
      const m = /FROM\s+`?(\w+)`?/i.exec(sql);
      if (!m) return null;
      const rows = tables[m[1]] || [];
      const where = /WHERE\s+(.+?)(?:\s+ORDER|\s*$)/is.exec(sql);
      const w = where ? where[1] : '';
      /* ⚠️ 2026-12-16：joinFlagAsWitness / currentTierOf 会查 COUNT(*) AS c */
      const cnt = /COUNT\(\*\)\s+AS\s+(\w+)/i.exec(sql);
      if (cnt) return { [cnt[1]]: rows.filter(r => match(r, w, params || [])).length };
      return rows.find(r => match(r, w, params || [])) || null;
    },
    async query(sql, params) {
      const m = /FROM\s+`?(\w+)`?/i.exec(sql);
      if (!m) return [];
      const rows = tables[m[1]] || [];
      const where = /WHERE\s+(.+?)(?:\s+ORDER|\s*$)/is.exec(sql);
      const w = where ? where[1] : '';
      return rows.filter(r => match(r, w, params || []));
    },
    async execute(sql, params) {
      /* ⚠️ recruit_applicant 必须先于 recruit 匹配 ——
       *   否则 /^INSERT INTO recruit/ 会把 applicant 也吃掉。 */
      if (/^INSERT INTO\s+`?recruit_applicant`?/i.test(sql)) {
        tables.recruit_applicant.push({
          id: params[0],
          recruit_id: params[1],
          user_id: params[2],
          status: 'applied',
        });
      } else if (/^INSERT INTO\s+`?recruit`?(?:\s|\()/i.test(sql)) {
        tables.recruit.push({
          id: params[0],
          flag_id: params[1],
          publisher_id: params[2],
          slots: params[3],
          deadline_at: params[4],
          status: 'open',
        });
      } else if (/^INSERT INTO\s+`?flag_witness`?/i.test(sql)) {
        /* 2026-12-08 方案 A：分享进来点同意 → 直接 accepted */
        tables.flag_witness.push({
          id: params[0],
          flag_id: params[1],
          user_id: params[2],
          status: 'accepted',
          invited_by: params[3],
        });
      } else if (/UPDATE\s+`?flag`?\s+SET\s+wxacode_url/i.test(sql)) {
        const f = tables.flag.find(x => x.id === params[1]);
        if (f) f.wxacode_url = params[0];
      } else if (/UPDATE\s+`?flag`?\s+SET\s+tier\s*=/i.test(sql)) {
        const f = tables.flag.find(x => x.id === params[1]);
        if (f) f.tier = params[0];
      }
      return { affectedRows: 1 };
    },
    _tables: tables,
  };
}

const mem = makeMemDb();
const OWNER = 'usr_owner';
const OTHER = 'usr_other';
const FL = 'flg_abc123def4567890abcd12'; /* 29 chars */

mem._tables.flag.push({
  id: FL,
  user_id: OWNER,
  status: 'prep',
  prep_end_at: new Date(Date.now() + 24 * 3600 * 1000),
  wxacode_url: '',
  like_count: 0,
});

/* 当前「小程序码版本」，测试里可切换 */
const testEnv = { v: 'trial' };

/* ---- 替身：微信 / COS ---- */
const wechatMpPath = require.resolve(path.join(root, 'src/services/wechatMp'));
const cosPath = require.resolve(path.join(root, 'src/services/cos'));
const dbPath = require.resolve(path.join(root, 'src/db'));

require.cache[wechatMpPath] = {
  id: wechatMpPath,
  filename: wechatMpPath,
  loaded: true,
  exports: {
    getWxaCodeUnlimited: async function () {
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]); /* PNG 头 */
    },
    getAccessToken: async function () { return 'tok'; },
    resolveEnvVersion: function () { return testEnv.v; },
  },
};
require.cache[cosPath] = {
  id: cosPath,
  filename: cosPath,
  loaded: true,
  exports: {
    putObject: async function (buf, key) {
      return { url: 'https://cos.example/' + key };
    },
  },
};
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: mem,
};

const svc = require(path.join(root, 'src/services/flagWxacode'));

async function run() {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log('  ✓ ' + name);
    } catch (e) {
      failed++;
      console.log('  ✗ ' + name);
      console.log('      ' + (e && e.message ? e.message : e));
    }
  }

  console.log('\nFlag 小程序码 / 我想当见证\n');

  await test('首次生成小程序码并缓存 URL', async function () {
    const r = await svc.getOrCreateWxacode(FL);
    assert.strictEqual(r.created, true);
    assert.ok(r.url.indexOf('https://') === 0);
    assert.strictEqual(mem._tables.flag[0].wxacode_url, r.url);
  });

  await test('再次取码不重复生成', async function () {
    const r = await svc.getOrCreateWxacode(FL);
    assert.strictEqual(r.created, false);
    assert.ok(r.url);
  });

  await test('切换小程序码版本后会重新生成（不复用旧版本的码）', async function () {
    testEnv.v = 'release';
    const r = await svc.getOrCreateWxacode(FL);
    assert.strictEqual(r.created, true);
    assert.ok(r.url.indexOf('/wxacode/release/') >= 0);
    const r2 = await svc.getOrCreateWxacode(FL);
    assert.strictEqual(r2.created, false);
    testEnv.v = 'trial';
  });

  await test('生成码时筹备期自动开招募', async function () {
    assert.strictEqual(mem._tables.recruit.length, 1);
    assert.strictEqual(mem._tables.recruit[0].flag_id, FL);
    assert.strictEqual(mem._tables.recruit[0].status, 'open');
  });

  await test('别人可以报名当见证席', async function () {
    const r = await svc.joinFlagAsWitness(OTHER, FL);
    assert.ok(r.recruitId);
    assert.strictEqual(mem._tables.recruit_applicant.length, 1);
    assert.strictEqual(mem._tables.recruit_applicant[0].user_id, OTHER);
  });

  await test('自己不能报名自己的局', async function () {
    let hit = false;
    try {
      await svc.joinFlagAsWitness(OWNER, FL);
    } catch (e) {
      hit = /自己/.test(e.message);
    }
    assert.ok(hit);
  });

  await test('重复报名被拒', async function () {
    let hit = false;
    try {
      await svc.joinFlagAsWitness(OTHER, FL);
    } catch (e) {
      /* 方案 A 起报名即 accepted，再点一次的提示是「你已经是这个局的见证席了」 */
      hit = /已经/.test(e.message);
    }
    assert.ok(hit);
  });

  console.log('\n  通过 ' + passed + ' · 失败 ' + failed);
  if (failed) process.exit(1);
}

run().catch(function (e) {
  console.error(e);
  process.exit(1);
});
