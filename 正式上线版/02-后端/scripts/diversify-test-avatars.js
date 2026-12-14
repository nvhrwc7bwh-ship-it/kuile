/**
 * 给内测账号换一批「看起来不像批量生成」的差异化头像
 * ---------------------------------------------------------------------------
 * 人像 / 风景 / 动物 / 静物 / 抽象 混排，下载后上传 COS，再写回 user.avatar_url。
 *
 *   node scripts/diversify-test-avatars.js            # dry-run
 *   node scripts/diversify-test-avatars.js --confirm  # 真跑
 */
require('../src/config');
const https = require('https');
const http = require('http');
const db = require('../src/db');
const cos = require('../src/services/cos');

const CONFIRM = process.argv.includes('--confirm');

/* picsum 固定 id（真图：狗/风景/物/人…）+ dicebear 多风格 + jsdelivr 插画 */
function buildPool() {
  const pool = [];
  /* 挑一批观感差异大的 picsum id */
  const picIds = [
    10, 11, 15, 16, 19, 28, 29, 33, 37, 39, 48, 49, 54, 56, 57, 58, 64, 65, 76, 82,
    83, 91, 96, 101, 102, 111, 119, 120, 133, 137, 146, 157, 160, 169, 180, 183,
    193, 200, 201, 211, 219, 237, 238, 244, 259, 274, 287, 292, 306, 338,
  ];
  picIds.forEach(function (id) {
    pool.push('https://picsum.photos/id/' + id + '/400/400');
  });
  const styles = [
    'adventurer', 'lorelei', 'notionists', 'personas', 'avataaars', 'miniavs',
    'thumbs', 'shapes', 'bottts', 'fun-emoji', 'icons', 'pixel-art', 'croodles', 'micah',
  ];
  for (let i = 1; i <= 20; i++) {
    pool.push('https://api.dicebear.com/7.x/' + styles[i % styles.length] + '/png?seed=kuile' + i + '&size=400');
  }
  for (let i = 1; i <= 8; i++) {
    pool.push('https://cdn.jsdelivr.net/gh/alohe/avatars/png/memo_' + i + '.png');
  }
  return pool;
}
const POOL = buildPool();

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a;
}

function download(url) {
  return new Promise(function (resolve, reject) {
    const lib = url.indexOf('https') === 0 ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': 'kuile-admin-avatar/1.0', Accept: 'image/*' },
      timeout: 15000,
      family: 4,
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return download(res.headers.location).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        resolve(Buffer.concat(chunks));
      });
    });
    req.on('error', reject);
    req.on('timeout', function () {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

(async function () {
  const users = await db.query(
    `SELECT id, nickname, avatar_url FROM \`user\`
      WHERE user_type = 'test' ORDER BY id ASC`
  );
  console.log('内测账号', users.length, CONFIRM ? '· 真跑' : '· dry-run（加 --confirm 才写库）');

  const pool = shuffle(POOL);
  let ok = 0;
  let fail = 0;

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const src = pool[i % pool.length];
    process.stdout.write((i + 1) + '/' + users.length + ' ' + (u.nickname || u.id) + ' … ');
    try {
      const buf = await download(src);
      if (!buf || buf.length < 800) throw new Error('图太小 ' + (buf && buf.length));
      const isPng = buf[0] === 0x89 && buf[1] === 0x50;
      const ext = isPng ? 'png' : 'jpg';
      if (!CONFIRM) {
        console.log('ok dry ' + Math.round(buf.length / 1024) + 'KB ' + ext);
        ok++;
        continue;
      }
      const up = await cos.uploadAvatar(buf, ext);
      const url = up && (up.url || up.cdnUrl || up.Location);
      if (!url) throw new Error('COS 无 URL');
      await db.execute('UPDATE `user` SET avatar_url = ? WHERE id = ?', [url, u.id]);
      console.log('done ' + ext);
      ok++;
    } catch (e) {
      console.log('FAIL ' + (e && (e.stack || e.message || String(e))));
      fail++;
    }
  }

  console.log('完成 ok=' + ok + ' fail=' + fail);
  process.exit(fail && !ok ? 1 : 0);
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
