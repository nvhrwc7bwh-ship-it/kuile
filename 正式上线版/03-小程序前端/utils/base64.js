/**
 * 亏了 · 纯 JS Base64 编码
 * ===========================================================================
 * 【为什么需要这个文件】
 *   小程序的 <image> 想显示 SVG，只能走 data URI。
 *   而 data URI 有两种写法，小程序只认得其中一种：
 *
 *     ❌ data:image/svg+xml,%3Csvg%20...        （百分号编码）
 *        —— 小程序的图片解码器走的是原生解析器，
 *           对 URL-encoded 的 SVG 支持很差，经常整块白屏 / 什么都不显示。
 *
 *     ✅ data:image/svg+xml;base64,PHN2Zy...      （base64）
 *        —— 这是小程序唯一稳定支持的 SVG data URI 写法。
 *
 *   问题是：小程序运行时【没有 Buffer】（那是 Node 的东西），
 *   也没有 atob/btoa（那是浏览器的）。
 *   所以只能自己实现一份 —— 纯 JS，不依赖任何宿主环境。
 *
 * 【为什么不用 wx.arrayBufferToBase64】
 *   它只能处理 ArrayBuffer，而我们要先把 JS 字符串编码成 UTF-8 字节，
 *   还得再写一遍 TextEncoder 的手工版 —— 绕了一圈，
 *   还多绑一个 wx API（这个文件是纯工具，不该依赖 wx）。
 *   直接手写 UTF-8 + Base64 更直白，也能在 Node 下跑（方便测试）。
 *
 * 【参考】
 *   Base64 规范：RFC 4648
 *   UTF-8 编码：RFC 3629
 * ===========================================================================
 */

/* ---------------------------------------------------------------------------
 * Base64 字母表
 * ------------------------------------------------------------------------- */
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/* 查表用：字符 → 6 位数值 */
const B64_LOOKUP = (function () {
  const map = {};
  for (let i = 0; i < B64_CHARS.length; i++) map[B64_CHARS.charAt(i)] = i;
  return map;
})();

/* ---------------------------------------------------------------------------
 * 一、字符串 → UTF-8 字节数组
 * ------------------------------------------------------------------------- */

/**
 * 把 JS 字符串（UTF-16）编码成 UTF-8 字节数组
 *
 * 【为什么不能用 charCodeAt 直接取】
 *   charCodeAt 返回的是 UTF-16 码元，中文/emoji 会超出 0~127，
 *   直接当字节用就是乱码。必须按 UTF-8 规则拆成 1~4 个字节。
 *
 * @param {string} str
 * @returns {number[]} 每项 0~255
 */
function utf8Bytes(str) {
  const bytes = [];
  const s = String(str);

  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i);

    /* ---- 代理对：把两个 UTF-16 码元合成一个码点 ---- */
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }

    /* ---- 按码点落成 UTF-8 字节 ---- */
    if (code < 0x80) {
      /* 0xxxxxxx —— 1 字节（ASCII） */
      bytes.push(code);
    } else if (code < 0x800) {
      /* 110xxxxx 10xxxxxx —— 2 字节 */
      bytes.push(0xc0 | (code >> 6));
      bytes.push(0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      /* 1110xxxx 10xxxxxx 10xxxxxx —— 3 字节 */
      bytes.push(0xe0 | (code >> 12));
      bytes.push(0x80 | ((code >> 6) & 0x3f));
      bytes.push(0x80 | (code & 0x3f));
    } else {
      /* 11110xxx 10xxxxxx 10xxxxxx 10xxxxxx —— 4 字节 */
      bytes.push(0xf0 | (code >> 18));
      bytes.push(0x80 | ((code >> 12) & 0x3f));
      bytes.push(0x80 | ((code >> 6) & 0x3f));
      bytes.push(0x80 | (code & 0x3f));
    }
  }

  return bytes;
}

/* ---------------------------------------------------------------------------
 * 二、字节数组 → Base64 字符串
 * ------------------------------------------------------------------------- */

/**
 * 把字节数组编码成 Base64
 * @param {number[]} bytes
 * @returns {string}
 */
function bytesToBase64(bytes) {
  let out = '';
  const len = bytes.length;

  for (let i = 0; i < len; i += 3) {
    /* 拼 3 个字节成一个 24 位整数 */
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;

    const n = (b0 << 16) | (b1 << 8) | b2;

    out += B64_CHARS.charAt((n >> 18) & 63);
    out += B64_CHARS.charAt((n >> 12) & 63);
    /* 末尾不满 3 字节时，用 '=' 补齐 */
    out += i + 1 < len ? B64_CHARS.charAt((n >> 6) & 63) : '=';
    out += i + 2 < len ? B64_CHARS.charAt(n & 63) : '=';
  }

  return out;
}

/* ---------------------------------------------------------------------------
 * 对外接口
 * ------------------------------------------------------------------------- */

/**
 * 字符串 → Base64
 * @param {string} str
 * @returns {string}
 */
function encodeBase64(str) {
  return bytesToBase64(utf8Bytes(str));
}

/**
 * Base64 → 字符串（UTF-8）
 *   —— 主要是给测试用：验证编码/解码能对上，
 *      以及在 Node 下跟 Buffer 的结果比对。
 *
 * @param {string} b64
 * @returns {string}
 */
function decodeBase64(b64) {
  const clean = String(b64).replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = [];

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charAt(i)];
    const c1 = B64_LOOKUP[clean.charAt(i + 1)];
    const c2 = B64_LOOKUP[clean.charAt(i + 2)];
    const c3 = B64_LOOKUP[clean.charAt(i + 3)];

    bytes.push((c0 << 2) | ((c1 >> 4) & 0x3f));
    if (clean.charAt(i + 2) !== undefined && clean.charAt(i + 2) !== '') {
      bytes.push(((c1 & 0x0f) << 4) | ((c2 >> 2) & 0x3f));
    }
    if (clean.charAt(i + 3) !== undefined && clean.charAt(i + 3) !== '') {
      bytes.push(((c2 & 0x03) << 6) | (c3 & 0x3f));
    }
  }

  /* UTF-8 字节 → 字符串 */
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if (b >= 0xc0 && b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (b >= 0xe0 && b < 0xf0) {
      out += String.fromCharCode(
        ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f)
      );
      i += 3;
    } else {
      /* 四字节（emoji）：转成代理对 */
      const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
      i += 4;
    }
  }
  return out;
}

module.exports = { encodeBase64, decodeBase64, utf8Bytes, bytesToBase64 };
