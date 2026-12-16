/**
 * 亏了 · 正式上线版 · AI 生成图片的「隐式标识」检测
 * ===========================================================================
 * 【小白须知】这个文件负责「不靠 AI，直接从图片文件里认出 AI 生成图」。
 *
 * 【为什么能这样认】
 *   国内的 AI 生成工具（豆包、即梦、通义、文心……）按《人工智能生成合成内容标识办法》
 *   和 GB 45438-2025 的要求，会在生成的图片文件里写一段【隐式标识】：
 *     <TC260:AIGC>{"Label":"1","ContentProducer":"doubao",...}</TC260:AIGC>
 *   它放在 PNG 的 iTXt 块、JPEG 的 XMP 段里，肉眼看不见，但文件里实打实存在。
 *   海外工具（Google、Midjourney、Adobe 等）则写 IPTC 的
 *     DigitalSourceType = trainedAlgorithmicMedia
 *
 *   2026-12-16 线上实际抓到的那张豆包图（1344×1792 PNG）就带着这段标识，
 *   模型却判了 photo_suspicious=false 放行了。
 *
 * 【为什么这一层要放在 AI 之前】
 *   · 确定性：命中就是命中，不会像模型那样同一张图这次 true 下次 false
 *   · 零成本：不调模型、不花钱、几毫秒
 *   · 不误伤：小程序打卡页只允许相机现场拍（sourceType: ['camera']），
 *     相机拍出来的照片里不可能有 AI 生成标识
 *
 * 【它挡不住什么】
 *   截图、重新压缩、编辑软件另存都会把元数据抹掉 —— 那种情况交给
 *   第二层（模型读可见水印，见 checkinIssues.isAiWatermark）。
 *
 * 【⚠️ 不变量】
 *   · 本文件是纯函数：不写库、不发请求
 *   · 只认【足够长的特征串】—— 图片压缩数据是随机字节，短串（比如 "AIGC" 四个字母）
 *     在 2MB 的文件里有可观的概率碰巧出现；10 个字符以上的串碰巧出现的概率可以忽略
 *   · C2PA「内容凭证」本身【不算】AI 标识 —— 部分手机相机给所有实拍照片都签 C2PA，
 *     只有里面声明了 trainedAlgorithmicMedia 才算
 * ===========================================================================
 */

/* ---------------------------------------------------------------------------
 * 特征串（全部按小写比对）
 * ------------------------------------------------------------------------- */
const AIGC_MARKERS = [
  /* GB 45438-2025 / TC260 隐式标识（国内生成工具） */
  { key: 'tc260:aigc', source: 'TC260 AIGC 标识' },
  { key: 'tc260.org.cn/ns/aigc', source: 'TC260 AIGC 标识' },
  /* IPTC DigitalSourceType（海外生成工具，也会出现在 C2PA 清单里）
   *   trainedAlgorithmicMedia                 = 纯 AI 生成
   *   compositeWithTrainedAlgorithmicMedia    = 含 AI 生成内容的合成图
   *   两者都包含下面这个子串 */
  { key: 'trainedalgorithmicmedia', source: 'IPTC AI 生成声明' },
];

/* 只扫文件头尾 —— 元数据都在这两段里，不用把整张图转成字符串
 *   PNG 的 iTXt 可能在 IDAT 前也可能在 IDAT 后（豆包的图在前面），
 *   所以头尾各扫一段。 */
const SCAN_HEAD_BYTES = 256 * 1024;
const SCAN_TAIL_BYTES = 64 * 1024;

/**
 * 检测图片文件里有没有 AI 生成的隐式标识
 * ---------------------------------------------------------------------------
 * @param {Buffer} buf 图片原始二进制
 * @returns {{ found: boolean, source: string, producer: string }}
 *   found    —— 是否命中
 *   source   —— 命中的是哪种标识（写进留痕，便于排查）
 *   producer —— TC260 标识里的 ContentProducer（比如 "doubao"），读不到是空串
 */
function detectAigcLabel(buf) {
  const none = { found: false, source: '', producer: '' };
  if (!Buffer.isBuffer(buf) || buf.length === 0) return none;

  /* latin1 一字节对一字符，不会因为非法 UTF-8 把特征串打断 */
  let text;
  if (buf.length <= SCAN_HEAD_BYTES + SCAN_TAIL_BYTES) {
    text = buf.toString('latin1');
  } else {
    text = buf.subarray(0, SCAN_HEAD_BYTES).toString('latin1')
      + '\n'
      + buf.subarray(buf.length - SCAN_TAIL_BYTES).toString('latin1');
  }
  const lower = text.toLowerCase();

  for (const m of AIGC_MARKERS) {
    const idx = lower.indexOf(m.key);
    if (idx >= 0) {
      return { found: true, source: m.source, producer: readProducer(text, idx) };
    }
  }
  return none;
}

/**
 * 从命中位置附近读出 ContentProducer（只用于留痕，读不到不影响判定）
 *   XMP 里的引号是 &quot; 转义过的，两种写法都认
 */
function readProducer(text, from) {
  const seg = text.slice(from, from + 600).replace(/&quot;/g, '"');
  const m = seg.match(/"ContentProducer"\s*:\s*"([^"]{0,64})"/);
  return m ? m[1] : '';
}

module.exports = { detectAigcLabel, AIGC_MARKERS };
