/**
 * 亏了 · 正式上线版 · AI 生成图拦截专项测试（2026-12-16）
 * ===========================================================================
 * 起因：带「豆包 AI 生成」水印 + TC260 AIGC 隐式标识的图，同一天提交 5 次，
 *       模型前 4 次判存疑、第 5 次判不存疑 → 放行了。
 *
 * 盯住三层防线：
 *   ✓ ① 文件里有 AI 生成隐式标识 → 不调模型直接拒（AI_GENERATED）
 *   ✓ ② 模型读出的水印文字带 AI 生成字样 → 拒，且不受 SUSPICIOUS_BLOCKS 开关影响
 *   ✓ ③ 同一天之前命中过 AI 生成 → 换图也继续拒；同一张图判过存疑 → 再提交仍存疑
 *   ✓ 不误伤：实拍照片 / 手机相机水印 / 每日打卡词都不会被当成 AI 标识
 *   ✓ 存疑只按【同一张图】粘滞 —— 重拍新照片可以正常通过
 *
 * 【怎么跑】 node tests/aigc-guard.test.js
 * ===========================================================================
 */
'use strict';
const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const { makeMemDb } = require('./_memdb');

const root = path.resolve(__dirname, '..');
let passed = 0; let failed = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; failures.push(name); console.log('  ✗ ' + name + '\n      ' + e.message); }
}

/* ---- 注入内存库 ---- */
const memDb = makeMemDb();
const dbPath = require.resolve(path.join(root, 'src', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: memDb };

/* ---- mock AI：每次调用返回 nextAi，并像真的 aiReview 一样写一条 ai_review ---- */
let aiCalls = 0;
let nextAi = {};
async function writeAudit({ checkinId, verdict, reason }) {
  await memDb.execute(
    `INSERT INTO ai_review (id, biz_type, biz_id, model, prompt_version, request_id, raw_response, verdict, score, reason, cost_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['rev_' + crypto.randomBytes(6).toString('hex'), 'checkin', checkinId, 'mock', 'v3', '', '{}', verdict, null, reason, 0]
  );
}
const aiPath = require.resolve(path.join(root, 'src', 'services', 'aiReview'));
require.cache[aiPath] = {
  id: aiPath, filename: aiPath, loaded: true,
  exports: {
    reviewCheckin: async function (p) {
      aiCalls++;
      const r = Object.assign({
        ok: true, aiError: '', errorKind: '',
        scaleReadable: true, scaleReading: 60.5,
        handwritePresent: true, handwriteLegible: true, handwriteText: p.randomWord,
        photoClear: true, photoSuspicious: false, watermarkText: '', aiEnabled: true,
      }, nextAi);
      await writeAudit({
        checkinId: p.checkinId, verdict: 'pass',
        reason: JSON.stringify({ photoSuspicious: r.photoSuspicious, watermarkText: r.watermarkText, photoHash: p.photoHash || '' }),
      });
      return r;
    },
    writeAudit,
    AI_ERROR_KIND: { TIMEOUT: 'timeout', AUTH: 'auth', SERVER: 'server', NETWORK: 'network' },
    PROMPT_VERSION: 'v3',
  },
};

const { detectAigcLabel } = require(path.join(root, 'src', 'domain', 'aigcLabel'));
const checkinIssues = require(path.join(root, 'src', 'domain', 'checkinIssues'));
const flagService = require(path.join(root, 'src', 'services', 'flagService'));
const { DAILY_WORDS } = require(path.join(root, 'src', 'domain', 'dailyWords'));

/* ---- 造图：按豆包实际产出的结构拼一个 PNG（签名 + iTXt(XMP) + 随机 IDAT）---- */
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}
function fakePng({ xmp } = {}) {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', Buffer.alloc(13))];
  if (xmp) parts.push(pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), Buffer.from(xmp, 'utf8')])));
  parts.push(pngChunk('IDAT', crypto.randomBytes(400 * 1024)));
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
const DOUBAO_XMP = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description xmlns:TC260="http://www.tc260.org.cn/ns/AIGC/1.0/">'
  + '<TC260:AIGC>{&quot;Label&quot;:&quot;1&quot;,&quot;ContentProducer&quot;:&quot;doubao&quot;,&quot;ProduceID&quot;:&quot;fcb1c2264fb0417b&quot;}</TC260:AIGC>'
  + '</rdf:Description></rdf:RDF></x:xmpmeta>';

let seq = 0;
function judge(photoBuffer, checkinId) {
  return flagService.judgeCheckinPhoto({
    photoBuffer, photoUrl: '', photoExt: 'jpg', targetWord: '向明',
    checkinId: checkinId || ('cki_t' + (++seq)), userWeight: null, handwrite: '向明',
  });
}
function codes(j) { return (j.issues || []).map(function (x) { return x.code; }); }

(async function main() {
  console.log('\n【① 文件隐式标识】');

  await test('豆包 PNG 的 TC260 AIGC 标识能认出来，并读出 ContentProducer', async () => {
    const r = detectAigcLabel(fakePng({ xmp: DOUBAO_XMP }));
    assert.strictEqual(r.found, true);
    assert.strictEqual(r.producer, 'doubao');
  });

  await test('标识在文件尾部（IDAT 之后）也能认出来', async () => {
    const buf = Buffer.concat([fakePng(), Buffer.from(DOUBAO_XMP, 'utf8')]);
    assert.strictEqual(detectAigcLabel(buf).found, true);
  });

  await test('IPTC trainedAlgorithmicMedia 声明能认出来', async () => {
    const xmp = '<Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType>';
    assert.strictEqual(detectAigcLabel(fakePng({ xmp })).found, true);
  });

  await test('不误伤：普通照片 / 只有 C2PA 凭证（实拍签名）不算', async () => {
    assert.strictEqual(detectAigcLabel(fakePng()).found, false);
    const c2paOnly = '<c2pa:manifest>urn:c2pa:claim digitalSourceType=digitalCapture</c2pa:manifest>';
    assert.strictEqual(detectAigcLabel(fakePng({ xmp: c2paOnly })).found, false);
    assert.strictEqual(detectAigcLabel(Buffer.alloc(0)).found, false);
    assert.strictEqual(detectAigcLabel(null).found, false);
  });

  await test('带标识的图：不调模型、直接 AI_GENERATED、留痕 reject_aigc', async () => {
    const before = aiCalls;
    const j = await judge(fakePng({ xmp: DOUBAO_XMP }), 'cki_label');
    assert.strictEqual(aiCalls, before, '不应调用模型');
    assert.strictEqual(j.ok, true);
    assert.deepStrictEqual(codes(j), ['AI_GENERATED']);
    const rows = await memDb.query("SELECT verdict FROM ai_review WHERE biz_id = 'cki_label'");
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].verdict, 'reject_aigc');
  });

  console.log('\n【② 可见水印文字】');

  await test('isAiWatermark：各种写法的 AI 生成水印都能认', async () => {
    ['豆包AI生成', '豆包 AI 生成', 'AI 生成', 'aigc', 'Made with AI', '即梦AI', 'Generated by AI'].forEach(function (t) {
      assert.strictEqual(checkinIssues.isAiWatermark(t), true, t);
    });
  });

  await test('isAiWatermark 不误伤：手机相机水印 / 空值 / "null"', async () => {
    ['AI DUAL CAMERA', 'Shot on iPhone', 'XIAOMI 14 | LEICA', 'AI 四摄', '', null, 'null', 'NULL'].forEach(function (t) {
      assert.strictEqual(checkinIssues.isAiWatermark(t), false, String(t));
    });
  });

  await test('isAiWatermark 不误伤：词库里的每一个每日打卡词都不会被当成 AI 标识', async () => {
    const hit = DAILY_WORDS.filter(function (w) { return checkinIssues.isAiWatermark(w); });
    assert.deepStrictEqual(hit, []);
  });

  await test('模型读出 AI 水印 → AI_GENERATED，且排在最前面、必阻塞', async () => {
    nextAi = { watermarkText: '豆包AI生成', photoSuspicious: false };
    const j = await judge(fakePng(), 'cki_wm');
    assert.deepStrictEqual(codes(j), ['AI_GENERATED']);
    assert.ok(j.allIssues.indexOf('AI_GENERATED') >= 0);
    nextAi = {};
  });

  console.log('\n【③ 防「多试几次抽中 pass」】');

  await test('同一天命中过 AI 水印 → 换一张（裁掉水印的）图也继续拒，且不再调模型', async () => {
    nextAi = { watermarkText: '豆包AI生成' };
    await judge(fakePng(), 'cki_sticky');
    nextAi = {};   /* 第二次：模型说一切正常 */
    const before = aiCalls;
    const j = await judge(fakePng(), 'cki_sticky');
    assert.strictEqual(aiCalls, before, '已命中过就不该再调模型');
    assert.deepStrictEqual(codes(j), ['AI_GENERATED']);
  });

  await test('同一张图判过存疑 → 再交同一张，模型这次说不存疑也照样拦', async () => {
    const photo = fakePng();
    nextAi = { photoSuspicious: true };
    const j1 = await judge(photo, 'cki_same');
    assert.deepStrictEqual(codes(j1), ['SUSPICIOUS']);
    nextAi = { photoSuspicious: false };
    const j2 = await judge(photo, 'cki_same');
    assert.deepStrictEqual(codes(j2), ['SUSPICIOUS']);
    nextAi = {};
  });

  await test('不误伤：被误判存疑后【重拍一张新照片】可以正常通过', async () => {
    nextAi = { photoSuspicious: true };
    await judge(fakePng(), 'cki_retake');
    nextAi = { photoSuspicious: false };
    const j = await judge(fakePng(), 'cki_retake');
    assert.strictEqual(j.ok, true);
    assert.deepStrictEqual(codes(j), []);
    nextAi = {};
  });

  await test('正常实拍：一次通过，不受任何新规则影响', async () => {
    const j = await judge(fakePng(), 'cki_ok');
    assert.strictEqual(j.ok, true);
    assert.deepStrictEqual(codes(j), []);
    assert.strictEqual(j.scaleReading, 60.5);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { console.log('失败：' + failures.join(' / ')); process.exit(1); }
})().catch(function (e) { console.error(e); process.exit(1); });
