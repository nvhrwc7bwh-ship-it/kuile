/**
 * 亏了 · 正式上线版 · 腾讯云 COS 对象存储
 * ===========================================================================
 * 【小白须知】这个文件负责「把照片存到云上，并把网址给前端」。
 *
 * 【为什么要存云上】
 *   打卡照片不能存在手机里（手机会删文件），
 *   也不能存在后端服务器本地（服务器重装就丢了）。
 *   腾讯云 COS（对象存储）就是专门存图片文件的服务。
 *
 * 【关键概念】
 *   · bucket（存储桶）—— 相当于一个文件夹
 *   · region（地域）    —— 服务器放在哪，选离用户近的
 *   · SecretId / SecretKey —— 访问密钥，等于账号密码
 *   · CDN URL          —— 图片的访问网址
 *
 * 【安全提醒】
 *   打卡照片是**公开**的（这是产品设计：大家要能看到打卡证据）。
 *   所以图片链接是公开可访问的，不要传身份证等隐私图。
 * ===========================================================================
 */
const crypto = require('crypto');
const https = require('https');
const config = require('../config');
const logger = require('../logger');

/**
 * 生成 COS 上传签名
 * ---------------------------------------------------------------------------
 *   【算法来源】
 *     腾讯云官方文档：https://cloud.tencent.com/document/product/436/7778
 *     官方 Node SDK 实现：cos-nodejs-sdk-v5/sdk/util.js → getAuth()
 *     （本函数与官方 SDK 的 getAuth 保持一致，改动时请对照）
 *
 *   【四步流程】
 *     ① SignKey     = HMAC-SHA1(SecretKey, KeyTime)                        → 十六进制
 *     ② FormatString= method \n pathname \n 参数 \n 头 \n                   → 再取 SHA1
 *     ③ StringToSign= sha1 \n KeyTime \n SHA1(FormatString) \n
 *     ④ Signature   = HMAC-SHA1(SignKey, StringToSign)                    → 十六进制
 *
 *   【⚠️ 三个曾经写错的地方（别改回去）】
 *     ① SignKey 必须用 SecretKey 做 HMAC 的密钥 —— 之前误写成把
 *        'qcs::cam::uin/...' 字符串当密钥，导致 SecretKey 完全没参与运算，
 *        COS 一律回 SignatureDoesNotMatch。
 *     ② FormatString 结尾不能塞 KeyTime —— 官方格式固定是
 *        [method, pathname, params, headers, ''].join('\n')，
 *        最后那个 '' 带来的换行必须保留（空字段也要占位）。
 *     ③ Signature 输出【十六进制】不是 base64 —— 官方 SDK 用 digest('hex')。
 *
 *   【关于 header-list】
 *     这里没把 Host / Content-Type / Content-Length 放进签名（q-header-list 为空），
 *     所以请求头里即便带了这些头，COS 也不会校验它们 ——
 *     少了 header-list 反而更不容易踩「头变了签名就失效」的坑。
 *     代价是请求头没有防篡改保护，但密钥本身只在这台服务器上，可接受。
 */
function buildAuthorization({ method, pathname, expires }) {
  const secretId = config.cos.secretId;
  const secretKey = config.cos.secretKey;

  /* 签名有效时间 —— 往前留 60 秒余量，防止服务器时钟偏差 */
  const now = Math.floor(Date.now() / 1000);
  const keyTime = `${now - 60};${now + expires}`;

  /* ① SignKey —— HMAC-SHA1(SecretKey, KeyTime) */
  const signKey = crypto.createHmac('sha1', secretKey).update(keyTime).digest('hex');

  /* ② FormatString —— 末尾那个 '' 产生的换行要保留 */
  const formatString = [method.toLowerCase(), pathname, '', '', ''].join('\n');
  const sha1Format = crypto.createHash('sha1').update(Buffer.from(formatString, 'utf8')).digest('hex');

  /* ③ StringToSign */
  const stringToSign = ['sha1', keyTime, sha1Format, ''].join('\n');

  /* ④ Signature —— 十六进制，不是 base64 */
  const signature = crypto.createHmac('sha1', signKey).update(stringToSign).digest('hex');

  return [
    'q-sign-algorithm=sha1',
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    'q-header-list=',
    'q-url-param-list=',
    `q-signature=${signature}`,
  ].join('&');
}

/**
 * 把二进制数据直传到 COS
 * @param {Buffer} buffer 文件内容
 * @param {string} key    文件名（含路径）
 * @param {string} mime   文件类型
 */
function putObject(buffer, key, mime) {
  const bucket = config.cos.bucket;
  const region = config.cos.region;
  const hostname = `${bucket}.cos.${region}.myqcloud.com`;
  const pathname = `/${key}`;

  const auth = buildAuthorization({
    method: 'PUT',
    pathname,
    expires: 600,
  });

  return new Promise((resolve, reject) => {
    const req = https.request({
      method: 'PUT',
      hostname,
      path: pathname,
      headers: {
        Host: hostname,
        Authorization: auth,
        'Content-Type': mime || 'image/jpeg',
        'Content-Length': buffer.length,
      },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ url: buildUrl(key) });
        } else {
          reject(new Error(`COS 上传失败 ${res.statusCode}：${data.slice(0, 300)}`));
        }
      });
    });
    req.on('error', reject);
    req.write(buffer);
    req.end();
  });
}

/**
 * 拼出可访问的 URL
 */
function buildUrl(key) {
  if (config.cos.cdnUrl) {
    return `${config.cos.cdnUrl.replace(/\/$/, '')}/${key}`;
  }
  return `https://${config.cos.bucket}.cos.${config.cos.region}.myqcloud.com/${key}`;
}

/**
 * 生成存储路径：checkin/2026-11-26/xxx.jpg
 */
function buildKey(prefix, ext) {
  const day = new Date().toISOString().slice(0, 10);
  const rand = crypto.randomBytes(12).toString('hex');
  const e = (ext || 'jpg').replace(/[^a-zA-Z0-9]/g, '') || 'jpg';
  return `${prefix}/${day}/${rand}.${e}`;
}

/**
 * 上传打卡照片
 * @param {Buffer} buffer
 * @param {string} ext 文件扩展名
 */
async function uploadCheckinPhoto(buffer, ext) {
  const key = buildKey('checkin', ext);
  const r = await putObject(buffer, key, 'image/jpeg');
  logger.info('照片已上传 COS', { key, size: buffer.length });
  return r;
}

/**
 * 上传头像
 * ---------------------------------------------------------------------------
 *   跟打卡照片一样存 COS，只是目录不同（avatar/ 而不是 checkin/）。
 *   —— 分开存，以后清理过期文件、好统计用量都好区分。
 * @param {Buffer} buffer
 * @param {string} ext 文件扩展名
 */
async function uploadAvatar(buffer, ext) {
  const key = buildKey('avatar', ext);
  const e = (ext || 'jpg').toLowerCase();
  const mime = e === 'png' ? 'image/png' : (e === 'webp' ? 'image/webp' : 'image/jpeg');
  const r = await putObject(buffer, key, mime);
  logger.info('头像已上传 COS', { key, size: buffer.length });
  return r;
}

module.exports = { uploadCheckinPhoto, uploadAvatar, putObject, buildKey, buildUrl, buildAuthorization };
