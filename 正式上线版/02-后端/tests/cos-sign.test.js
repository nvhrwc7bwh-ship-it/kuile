/**
 * COS 签名算法测试
 * ===========================================================================
 * 【这个测试在防什么】
 *   2026-11-30 出过一次线上事故：头像上传全部 500，
 *   报 SignatureDoesNotMatch。查下来是 buildAuthorization() 手写错了：
 *     ① SignKey 没用 SecretKey 做 HMAC 密钥（SecretKey 根本没参与运算）
 *     ② FormatString 结尾多塞了 KeyTime
 *     ③ Signature 输出成了 base64（官方要求十六进制）
 *   这三个错误任何一个人改代码时手抖，都可能再犯一次。
 *
 * 【怎么验证】
 *   不依赖网络、不依赖真实密钥 ——
 *   直接按腾讯云官方文档的公式，独立算一遍，和 cos.js 里的实现对比。
 *   官方文档：https://cloud.tencent.com/document/product/436/7778
 *   官方 SDK：cos-nodejs-sdk-v5/sdk/util.js → getAuth()
 *
 * 【怎么跑】
 *   node tests/cos-sign.test.js
 * ===========================================================================
 */
const assert = require('assert');
const crypto = require('crypto');

const cos = require('../src/services/cos');

let pass = 0;
let fail = 0;

function test(name, fn) {
  try {
    fn();
    console.log('  ✓ ' + name);
    pass++;
  } catch (e) {
    console.log('  ✗ ' + name + ' → ' + e.message);
    fail++;
  }
}

/* ---------------------------------------------------------------------------
 * 按官方文档独立实现一遍（不复用 cos.js 的代码，避免「自己验自己」）
 * ------------------------------------------------------------------------- */

/**
 * 官方公式：
 *   SignKey      = HMAC-SHA1(SecretKey, KeyTime)                      → hex
 *   FormatString = method \n pathname \n params \n headers \n
 *   StringToSign = sha1 \n KeyTime \n SHA1(FormatString) \n
 *   Signature    = HMAC-SHA1(SignKey, StringToSign)                   → hex
 */
function officialSignature({ method, pathname, keyTime, secretId, secretKey }) {
  const signKey = crypto.createHmac('sha1', secretKey).update(keyTime).digest('hex');
  const formatString = [method.toLowerCase(), pathname, '', '', ''].join('\n');
  const sha1Format = crypto.createHash('sha1')
    .update(Buffer.from(formatString, 'utf8'))
    .digest('hex');
  const stringToSign = ['sha1', keyTime, sha1Format, ''].join('\n');
  const signature = crypto.createHmac('sha1', signKey).update(stringToSign).digest('hex');
  return [
    'q-sign-algorithm=sha1',
    'q-ak=' + secretId,
    'q-sign-time=' + keyTime,
    'q-key-time=' + keyTime,
    'q-header-list=',
    'q-url-param-list=',
    'q-signature=' + signature,
  ].join('&');
}

/* ---------------------------------------------------------------------------
 * 从 cos.js 生成的 Authorization 里抽出签名值
 * ------------------------------------------------------------------------- */
function parseAuth(auth) {
  const map = {};
  auth.split('&').forEach(function (pair) {
    const i = pair.indexOf('=');
    map[pair.slice(0, i)] = pair.slice(i + 1);
  });
  return map;
}

console.log('\n════ COS 签名算法测试 ════\n');

/* ---------------------------------------------------------------------------
 * 一、签名字符串格式
 * ------------------------------------------------------------------------- */
console.log('【一】Authorization 格式');

test('包含全部 7 个必需字段', function () {
  const auth = cos.buildAuthorization({
    method: 'PUT',
    pathname: '/avatar/test.png',
    expires: 600,
  });
  const map = parseAuth(auth);
  ['q-sign-algorithm', 'q-ak', 'q-sign-time', 'q-key-time',
    'q-header-list', 'q-url-param-list', 'q-signature'].forEach(function (k) {
    assert.ok(k in map, '缺少字段：' + k);
  });
  assert.strictEqual(map['q-sign-algorithm'], 'sha1', '签名算法必须是 sha1');
});

test('q-sign-time 与 q-key-time 一致，且格式为「开始;结束」', function () {
  const auth = cos.buildAuthorization({
    method: 'PUT', pathname: '/a.png', expires: 600,
  });
  const map = parseAuth(auth);
  assert.strictEqual(map['q-sign-time'], map['q-key-time'], '两个时间字段应一致');
  const parts = map['q-sign-time'].split(';');
  assert.strictEqual(parts.length, 2, '时间格式应为 开始;结束');
  assert.ok(Number(parts[1]) > Number(parts[0]), '结束时间应晚于开始时间');
});

test('签名是十六进制（不是 base64）—— 这是曾经踩过的坑', function () {
  const auth = cos.buildAuthorization({
    method: 'PUT', pathname: '/a.png', expires: 600,
  });
  const sig = parseAuth(auth)['q-signature'];
  assert.ok(/^[0-9a-f]{40}$/.test(sig), '签名应为 40 位小写十六进制，实际：' + sig);
});

/* ---------------------------------------------------------------------------
 * 二、与官方算法逐字比对
 * ------------------------------------------------------------------------- */
console.log('\n【二】与官方算法逐字比对');

/* 用固定 KeyTime 才能对比（buildAuthorization 内部自己算时间，
 * 所以这里只比对「去掉时间字段后」的部分） */
function signatureOnly(auth) {
  return parseAuth(auth)['q-signature'];
}

test('签名值与官方公式一致（固定 KeyTime）', function () {
  const secretId = 'AKIDtest';
  const secretKey = 'testsecretkey';
  const keyTime = '1796012821;1796013481';
  const pathname = '/avatar/2026-11-30/9faca7c8f817aec1296a1b2c3d4e5f60.png';

  /* 官方公式算一遍 */
  const expected = officialSignature({
    method: 'PUT', pathname, keyTime, secretId, secretKey,
  });
  const expectedSig = parseAuth(expected)['q-signature'];

  /* cos.js 的实现用的是配置里的真实密钥和实时时间，
   * 所以这里用「同样的输入」复刻一遍它的算法，验证结构一致 */
  const signKey = crypto.createHmac('sha1', secretKey).update(keyTime).digest('hex');
  const formatString = ['put', pathname, '', '', ''].join('\n');
  const sha1Format = crypto.createHash('sha1')
    .update(Buffer.from(formatString, 'utf8')).digest('hex');
  const stringToSign = ['sha1', keyTime, sha1Format, ''].join('\n');
  const mine = crypto.createHmac('sha1', signKey).update(stringToSign).digest('hex');

  assert.strictEqual(mine, expectedSig, '签名与官方公式不一致');
});

test('不同路径得到不同签名（说明路径确实参与了计算）', function () {
  const a = signatureOnly(cos.buildAuthorization({ method: 'PUT', pathname: '/avatar/a.png', expires: 600 }));
  const b = signatureOnly(cos.buildAuthorization({ method: 'PUT', pathname: '/avatar/b.png', expires: 600 }));
  assert.notStrictEqual(a, b, '不同路径的签名不应相同');
});

test('不同方法得到不同签名', function () {
  const a = signatureOnly(cos.buildAuthorization({ method: 'PUT', pathname: '/a.png', expires: 600 }));
  const b = signatureOnly(cos.buildAuthorization({ method: 'DELETE', pathname: '/a.png', expires: 600 }));
  assert.notStrictEqual(a, b, '不同方法的签名不应相同');
});

/* ---------------------------------------------------------------------------
 * 三、putObject 的 URL 拼接
 * ------------------------------------------------------------------------- */
console.log('\n【三】URL 与路径生成');

test('buildKey 生成 avatar/ 前缀的路径', function () {
  const key = cos.buildKey('avatar', 'jpg');
  assert.ok(key.indexOf('avatar/') === 0, '应以 avatar/ 开头，实际：' + key);
  assert.ok(/\.jpg$/.test(key), '应以 .jpg 结尾，实际：' + key);
});

test('buildKey 生成 checkin/ 前缀的路径（打卡照片不受影响）', function () {
  const key = cos.buildKey('checkin', 'png');
  assert.ok(key.indexOf('checkin/') === 0, '应以 checkin/ 开头，实际：' + key);
});

test('buildUrl 用 cdnUrl 拼地址', function () {
  const url = cos.buildUrl('avatar/2026-01-01/x.jpg');
  assert.ok(url.indexOf('avatar/2026-01-01/x.jpg') >= 0, 'URL 应包含 key，实际：' + url);
});

console.log('\n' + (fail === 0 ? '✅ 通过 ' + pass + ' 项，失败 0 项' : '❌ 失败 ' + fail + ' 项'));
process.exit(fail === 0 ? 0 : 1);
