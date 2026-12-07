/**
 * 把 50 个测试账号改成「看起来像真人」
 * ---------------------------------------------------------------------------
 * · 昵称：约 7 成网名 + 3 成真名，风格拉开（短/长/英文混/口语/文艺…）
 * · 头像：每人一张【不重复】—— 下载公开肖像 → 上传本项目 COS → 写回 avatar_url
 * · 签名 / 性别 / 年龄 / 省份：一起写
 *
 * 用法：
 *   node scripts/humanize-test-users.js
 *   node scripts/humanize-test-users.js --dry          # 不写库、不上传
 *   node scripts/humanize-test-users.js --skip-avatar  # 只改文案，不动头像
 */
require('../src/config');
const https = require('https');
const http = require('http');
const db = require('../src/db');
const cos = require('../src/services/cos');

const DRY = process.argv.indexOf('--dry') >= 0;
const SKIP_AVATAR = process.argv.indexOf('--skip-avatar') >= 0;

/* 50 份资料：15 真名 + 35 网名；签名各说各话 */
const PROFILES = [
  { nickname: '晚风不归', gender: '女', age: 26, province: '上海', bio: '先把自己过明白' },
  { nickname: '老K', gender: '男', age: 34, province: '广东', bio: '别问，问就是下周开始' },
  { nickname: '小满吃吃', gender: '女', age: 24, province: '浙江', bio: '今天也想吃火锅，但忍了' },
  { nickname: '林晚', gender: '女', age: 28, province: '江苏', bio: '做饭的人运气不会太差' },
  { nickname: '夜跑怪', gender: '男', age: 27, province: '北京', bio: '夜跑的人有自己的夜' },
  { nickname: 'Mia酱', gender: '女', age: 23, province: '四川', bio: '1000 个，少一个都不行' },
  { nickname: '就五斤', gender: '女', age: 29, province: '湖北', bio: '目标不大，就五斤' },
  { nickname: '陈一凡', gender: '男', age: 31, province: '福建', bio: '训练日不谈感觉，谈组数' },
  { nickname: '青菜自由', gender: '女', age: 25, province: '湖南', bio: '沙拉真的可以很好吃啊' },
  { nickname: '车轱辘', gender: '男', age: 30, province: '山东', bio: '车比人勤快' },
  { nickname: '举铁的猫', gender: '男', age: 22, province: '河南', bio: '室友睡着了我还在举' },
  { nickname: '衣柜幽灵', gender: '女', age: 27, province: '陕西', bio: '那条裙子还在衣柜等我' },
  { nickname: '李想', gender: '男', age: 33, province: '重庆', bio: '少吃一串，多活一年（大概）' },
  { nickname: '甜而不腻', gender: '女', age: 21, province: '安徽', bio: '甜品自由，但要低卡版' },
  { nickname: '稳住', gender: '女', age: 32, province: '辽宁', bio: '不求暴瘦，只求别反弹' },
  { nickname: 'Day12', gender: '男', age: 28, province: '天津', bio: '第 12 天，手还是会抖一下' },
  { nickname: '顾青青', gender: '女', age: 26, province: '江西', bio: '睡够了，什么都好说' },
  { nickname: '六点半见', gender: '男', age: 35, province: '河北', bio: '六点半的公园，我们见' },
  { nickname: '菜比肉香', gender: '女', age: 24, province: '云南', bio: '菜比肉香的时候就对了' },
  { nickname: '苏晓', gender: '女', age: 29, province: '广西', bio: '偶尔认真生活一下' },
  { nickname: '不急', gender: '女', age: 23, province: '贵州', bio: '急什么，又不是比赛' },
  { nickname: '冯晓白', gender: '男', age: 27, province: '山西', bio: '路过的风都比我轻' },
  { nickname: '体检单党', gender: '男', age: 36, province: '吉林', bio: '体检单比朋友圈实在' },
  { nickname: '腿先瘦', gender: '女', age: 30, province: '黑龙江', bio: '腿好了，人生就好一半' },
  { nickname: '海风吹吹', gender: '女', age: 25, province: '海南', bio: '海风吹一吹，心态就稳了' },
  { nickname: '老陈', gender: '男', age: 29, province: '甘肃', bio: '话不多，打卡挺勤' },
  { nickname: '谢晚星', gender: '女', age: 22, province: '内蒙古', bio: '在练习对自己诚实' },
  { nickname: '看一眼就好', gender: '女', age: 28, province: '新疆', bio: '蛋糕看一眼就够了（理论）' },
  { nickname: '合身就行', gender: '男', age: 26, province: '宁夏', bio: '衣服合身比什么都高兴' },
  { nickname: '慢即是快', gender: '女', age: 31, province: '青海', bio: '慢就是快，真的' },
  { nickname: '高原选手', gender: '女', age: 27, province: '西藏', bio: '高原氧气不够，步子放慢' },
  { nickname: '夏未央', gender: '女', age: 24, province: '上海', bio: '喜欢安静地变好' },
  { nickname: '找回自己', gender: '女', age: 33, province: '广东', bio: '找回生孩子前的自己' },
  { nickname: '秦川', gender: '男', age: 38, province: '浙江', bio: '山还在，人得跟上' },
  { nickname: '闭馆快乐', gender: '女', age: 20, province: '江苏', bio: '图书馆闭馆后的快乐' },
  { nickname: '鸽局绝缘体', gender: '女', age: 26, province: '北京', bio: '能不去局就不去局' },
  { nickname: '火锅叛徒', gender: '女', age: 28, province: '四川', bio: '我对火锅说不（有时）' },
  { nickname: '严晚晚', gender: '女', age: 25, province: '湖北', bio: '记账第三个月，账本比我瘦' },
  { nickname: '十一点睡', gender: '女', age: 34, province: '福建', bio: '十一点前睡觉是信仰' },
  { nickname: '这次真的', gender: '女', age: 23, province: '湖南', bio: '鸽了三次，这次真不鸽' },
  { nickname: '魏小川', gender: '男', age: 32, province: '山东', bio: '球打完再谈晚饭' },
  { nickname: '先瘦肚子', gender: '女', age: 27, province: '河南', bio: '肚子先瘦，其他再说' },
  { nickname: '城墙一圈', gender: '女', age: 29, province: '陕西', bio: '城墙走一圈，心情就回来了' },
  { nickname: '空抽屉', gender: '女', age: 21, province: '重庆', bio: '抽屉清空了，人还在挣扎' },
  { nickname: '柏安安', gender: '女', age: 30, province: '安徽', bio: '情绪稳了，体重才稳' },
  { nickname: '一周一称', gender: '女', age: 26, province: '辽宁', bio: '一周只称一次，心情好很多' },
  { nickname: '章一凡', gender: '男', age: 24, province: '天津', bio: '健身房比食堂近，幸运' },
  { nickname: '明年夏天', gender: '女', age: 28, province: '河北', bio: '那条裙子明年夏天见' },
  { nickname: '旁观也认真', gender: '女', age: 22, province: '江西', bio: '别人的局我也认真看' },
  { nickname: '温晓川', gender: '男', age: 35, province: '广西', bio: '油盐少一点，日子长一点' },
];

function assertProfiles() {
  if (PROFILES.length !== 50) {
    throw new Error('PROFILES 必须正好 50 条，现在是 ' + PROFILES.length);
  }
  const seen = Object.create(null);
  PROFILES.forEach(function (p, i) {
    if (String(p.nickname).length > 7) {
      throw new Error('昵称超长：' + p.nickname + '（' + p.nickname.length + '）@' + i);
    }
    if (seen[p.nickname]) throw new Error('昵称重复：' + p.nickname);
    seen[p.nickname] = 1;
  });
}

/** 下载二进制 */
function download(url) {
  return new Promise(function (resolve, reject) {
    const lib = url.indexOf('https:') === 0 ? https : http;
    const req = lib.get(url, { timeout: 20000 }, function (res) {
      /* 跟随一次跳转 */
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        download(res.headers.location).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error('下载失败 ' + res.statusCode + ' ' + url));
        return;
      }
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
    });
    req.on('error', reject);
    req.on('timeout', function () {
      req.destroy();
      reject(new Error('下载超时 ' + url));
    });
  });
}

/**
 * 给第 i 个人挑一张【唯一】肖像源
 * randomuser 肖像：女 0-99 / 男 0-99，足够 50 人不撞车
 */
function portraitUrl(profile, index) {
  const isMale = profile.gender === '男';
  /* 女用偶数段、男用奇数段错开，避免男女共用同一张 */
  const n = isMale ? (40 + index) % 100 : index % 100;
  const folder = isMale ? 'men' : 'women';
  return 'https://randomuser.me/api/portraits/' + folder + '/' + n + '.jpg';
}

(async function main() {
  assertProfiles();

  const users = await db.query(
    `SELECT u.id, u.nickname, u.avatar_url, ta.id AS ta_id
       FROM \`user\` u
       LEFT JOIN test_account ta ON ta.user_id = u.id
      WHERE u.id LIKE 'usr_test_%'
      ORDER BY CAST(SUBSTRING(u.id, 10) AS UNSIGNED), u.id`
  );
  if (users.length !== 50) {
    throw new Error('期望 50 个测试用户，实际 ' + users.length);
  }

  const usedAvatars = Object.create(null);

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const p = PROFILES[i];
    let avatarUrl = u.avatar_url || '';

    if (!SKIP_AVATAR) {
      const src = portraitUrl(p, i);
      if (DRY) {
        avatarUrl = '[dry] ' + src;
      } else {
        process.stdout.write((i + 1) + '/50 下载并上传头像 ' + p.nickname + ' … ');
        const buf = await download(src);
        if (!buf || buf.length < 500) {
          throw new Error('头像文件太小，可能下载失败：' + src);
        }
        const up = await cos.uploadAvatar(buf, 'jpg');
        avatarUrl = up.url;
        if (usedAvatars[avatarUrl]) {
          throw new Error('COS 返回了重复 URL：' + avatarUrl);
        }
        usedAvatars[avatarUrl] = 1;
        console.log('ok');
      }
    }

    console.log(
      String(i + 1).padStart(2, '0') +
        ' ' + u.id +
        ' → ' + p.nickname +
        ' / ' + p.gender + p.age +
        ' / ' + p.province +
        ' / ' + p.bio
    );

    if (DRY) continue;

    if (SKIP_AVATAR) {
      await db.execute(
        `UPDATE \`user\`
            SET nickname = ?, bio = ?, gender = ?, age = ?, province = ?
          WHERE id = ?`,
        [p.nickname, p.bio, p.gender, p.age, p.province, u.id]
      );
    } else {
      await db.execute(
        `UPDATE \`user\`
            SET nickname = ?, avatar_url = ?, bio = ?,
                gender = ?, age = ?, province = ?
          WHERE id = ?`,
        [p.nickname, avatarUrl, p.bio, p.gender, p.age, p.province, u.id]
      );
    }

    if (u.ta_id) {
      await db.execute(
        `UPDATE test_account SET nickname = ?, bio = ? WHERE id = ?`,
        [p.nickname, p.bio, u.ta_id]
      );
    }
  }

  if (!DRY && !SKIP_AVATAR) {
    const uniq = await db.query(
      `SELECT COUNT(DISTINCT avatar_url) AS c FROM \`user\`
        WHERE id LIKE 'usr_test_%' AND CHAR_LENGTH(IFNULL(avatar_url,'')) > 0`
    );
    console.log('不重复头像数：' + uniq[0].c + ' / 50');
    if (Number(uniq[0].c) < 50) {
      throw new Error('头像仍有重复，请检查');
    }
  }

  console.log(DRY ? 'dry-run 完成（未写库）' : '已更新 50 个测试账号');
  process.exit(0);
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
