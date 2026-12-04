const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'images', 'qr-voucher.png');
const out = path.join(root, 'utils', 'qr-data.js');

const b64 = fs.readFileSync(src).toString('base64');

const header = [
  '/* eslint-disable */',
  '/**',
  ' * 二维码（内联 base64）',
  ' * ---------------------------------------------------------------------------',
  ' *   ⚠️【为什么把二维码内联成 base64，而不是用图片路径】',
  ' *',
  ' *      小程序 canvas 2d 的 createImage().src 加载【包内本地图片】时，',
  ' *      路径规则和 <image> 标签完全不一样，而且【失败时不报错】：',
  " *        · 绝对路径 '/images/x.png' → 部分基础库版本静默失败",
  " *        · 相对路径 'images/x.png'  → 在组件里是相对【组件自身目录】解析的",
  ' *                                   （components/voucher-poster/images/x.png）',
  ' *                                   —— 不存在 → 加载失败',
  ' *      一旦失败，海报上就【一个码都没有】，而且用户完全无感知。',
  ' *',
  ' *      data: URL 没有路径解析问题，createImage 一定能加载 ✅',
  ' *      二维码才 3KB → base64 后 4KB，对包体积毫无压力。',
  ' *',
  ' *   ⚠️【换二维码时】',
  ' *      重新生成 images/qr-voucher.png，然后重新跑 tools/gen-qr-data.js',
  ' */',
  'module.exports = {',
  '  qrVoucherDataUrl:',
  "    'data:image/png;base64," + b64 + "',",
  '};',
  '',
].join('\n');

fs.writeFileSync(out, header);
console.log('written:', out, header.length, 'chars');
