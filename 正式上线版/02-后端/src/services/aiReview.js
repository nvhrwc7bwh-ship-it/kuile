/**
 * 亏了 · 正式上线版 · AI 打卡判定服务（豆包 / 火山方舟）
 * ===========================================================================
 * 【小白须知】这个文件负责「让 AI 看打卡照片，把照片里的内容读出来」。
 *
 * 【它具体做什么】（2026-12-02 v2 口径）
 *   打卡照片进来后，AI 只做【如实描述】这五件事：
 *     ① 秤面读数是多少（读不到就 null）
 *     ② 照片里有没有手写的东西
 *     ③ 手写的内容看不看得清
 *     ④ 手写的内容【是什么】（如实读出来）
 *     ⑤ 照片清不清晰、是不是疑似翻拍
 *
 * 【⚠️ v2 最重要的变化：AI 不再下结论】
 *   以前 AI 自己产出 "pass / rejected / doubt" + 一句中文理由。
 *   现在 AI 【只输出结构化标签】，一句面向用户的中文都不写。
 *
 *   原因：
 *     · 「写得有点像的字算不算不一致」让模型判断 → 误判率极高
 *       （用户明明写对了被判「写错词」，白拍好几次，用户会直接弃用）
 *     · AI 自己编的理由会直接显示给用户 → 可能出现「你可能在作弊」这种
 *       冤枉人的话
 *   现在：
 *     · 比对由【服务器】做（src/domain/checkinIssues.js 的 sameWord）
 *     · 用户看到的每个字都是【我们写死的文案】（checkinIssues.js）
 *
 * 【重要】AI 的每一次判定都会完整存进 ai_review 表。
 *   这是合规要求 —— 用户投诉打卡造假时，我们要能拿出来「当时 AI 怎么判的」。
 *   ⚠️ verdict='error' 的记录还兼作「这个打卡已经失败过几次」的计数依据
 *      （见 flagService.countAiFailures）。
 * ===========================================================================
 */
const crypto = require('crypto');
const config = require('../config');
const logger = require('../logger');
const db = require('../db');

/* ---------------------------------------------------------------------------
 * 提示词
 * -------------------------------------------------------------------------
 * 【为什么要写版本号 prompt_version】
 *   以后你可能会改判定标准（比如一开始允许手写词写错别字，后来要求必须对）。
 *   改了之后，老记录还是按老标准判的 —— 留个版本号，将来复核时能说清楚
 *   「这一条是按 v1 标准判的」，不会出现「明明当时合规现在说违规」的争议。
 * ------------------------------------------------------------------------ */
/* ⚠️ 2026-12-16 v3：新增「水印/标识文字」读取项（watermark_text），
 *   并把「AI 生成 / 合成图」明确写进 photo_suspicious 的口径。
 *   起因：带「豆包 AI 生成」水印的图被判 photo_suspicious=false 放行。 */
const PROMPT_VERSION = 'v3';

const CHECKIN_PROMPT = `你是一个严谨的打卡照片审核员。用户提交了一张减肥打卡照片，你要【如实描述】照片里的内容。

请严格检查以下 7 项：
1. 秤面读数：照片里有没有体重秤？秤面显示的数字是多少（单位千克）？读不出来就填 null。
2. 手写内容是否存在：照片里有没有一张手写的纸条/卡片？有没有则填 true，没有则填 false。
3. 手写内容是否看得清：能不能看清上面写的是什么字？看不清填 false。
4. 手写内容是什么：把纸上的字【如实读出来】（比如"日出"）。读不出来填 null。
5. 照片清晰度：照片是否清晰（不模糊）？清晰则 photo_clear 填 true。
6. 照片真实性：这张图是不是【用相机在现场实拍】的？下面任何一种情况，photo_suspicious 都填 true：
   - 翻拍屏幕、翻拍照片
   - AI 生成或 AI 合成的图片（画面过于完美、光影不自然、文字或数字扭曲、带 AI 生成水印等）
   - 与打卡场景无关的图片
7. 水印/标识文字：画面里（尤其是四个角落）有没有水印、角标、平台或软件标识文字？
   有的话把这些文字【原样读出来】填到 watermark_text（比如"豆包AI生成"），没有就填 null。
   注意：手写纸条上的字【不算】水印，不要填进 watermark_text；体重秤上的品牌字样也不要填。

⚠️【绝对不要做的事】
- **不要判断手写的内容跟目标词是不是一样的** —— 你只负责"读出写的是什么"，比对由服务器做。
- **不要输出任何面向用户的解释、建议、评价文字** —— 你不写给人看的话，服务器会用固定文案回复用户。
- **不要输出 markdown 代码块、不要输出 JSON 以外的任何文字**。

只输出 JSON，格式：
{"scale_reading":数字或null,"scale_readable":true或false,"handwrite_present":true或false,"handwrite_legible":true或false,"handwrite_text":"词或null","photo_clear":true或false,"photo_suspicious":true或false,"watermark_text":"文字或null"}`;

/* ---------------------------------------------------------------------------
 * 豆包 / 火山方舟 调用
 * ------------------------------------------------------------------------ */

/**
 * AI 调用失败的【四类】
 * ---------------------------------------------------------------------------
 * 【为什么要分类】
 *   这四类的用户口径完全不同，混在一起就会出大问题：
 *
 *   timeout —— 模型太慢/超时。
 *     → 用户口径：第 1 次提示「识别有点慢，请再点一次提交」，
 *                 第 2 次就放行（不能因为模型慢就一直卡着用户）
 *
 *   auth —— API key 无效 / 没权限（401、403）。
 *     → 用户口径：【永远不通过】。这相当于「服务根本没接通」，
 *                 跟断网一样，用户要联系客服，不是在打卡页能解决的。
 *     → ⚠️ 绝不能把它算进 timeout 的计数器 ——
 *                否则第 2 次就会被放行，等于 AI 从没工作过也能打卡成功。
 *
 *   server —— 方舟自己挂了（5xx）。
 *     → 用户口径：同 auth，永远不通过，提示「服务暂时不可用，晚点再试」
 *
 *   network —— 网络不通 / DNS 解析失败等。
 *     → 用户口径：同 auth（这本质上也是「连不上」）
 * ------------------------------------------------------------------------- */
const AI_ERROR_KIND = {
  TIMEOUT: 'timeout',
  AUTH: 'auth',
  SERVER: 'server',
  NETWORK: 'network',
};

/**
 * 调用火山方舟的推理接口
 * @param {Array} messages 消息数组
 * @returns {Promise<object>} 模型返回的 JSON
 */
async function callArk(messages) {
  const url = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';

  /* 有接入点就优先用接入点（这样模型升级不用改代码） */
  const model = config.ai.endpointId || config.ai.model;

  const payload = {
    model,
    messages,
    temperature: 0.1,        // 判定类任务要稳定，不要发挥
    max_tokens: 800,
    /* ⚠️ 2026-12-15：关闭深度思考 ——
     *   豆包 Seed 系列默认会先「思考」再回答，线上实测每次生成 1000+ 推理 token，
     *   真正的 JSON 答案只有 ~50 token，判定耗时 15~19 秒，1/3 撞上 20 秒超时。
     *   读秤面数字、读手写字不需要推理，关掉后只生成答案本身。 */
    thinking: { type: 'disabled' },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.ai.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      /* ⚠️ 401/403 = key 无效或没权限 —— 必须单独归类，
         不能跟「超时」混在一起（否则会被当成超时，第 2 次就放行了）。 */
      const kind = (res.status === 401 || res.status === 403)
        ? AI_ERROR_KIND.AUTH
        : (res.status >= 500 ? AI_ERROR_KIND.SERVER : AI_ERROR_KIND.NETWORK);
      const err = new Error(`方舟接口返回 ${res.status}：${text.slice(0, 300)}`);
      err.kind = kind;
      err.httpStatus = res.status;
      throw err;
    }

    const data = await res.json();
    const content = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';

    return {
      content,
      requestId: data.id || '',
      usage: data.usage || {},
    };
  } catch (e) {
    /* 超时：AbortController 触发的 abort */
    if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
      const err = new Error(`方舟接口超时（超过 ${config.ai.timeoutMs}ms）`);
      err.kind = AI_ERROR_KIND.TIMEOUT;
      throw err;
    }
    /* fetch 自身的网络错误（DNS 失败、连不上等）*/
    if (e && e.kind) throw e;   /* 上面已经分好类的，原样抛 */
    if (e && (e.code === 'ENOTFOUND' || e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET'
      || e.code === 'EAI_AGAIN' || e.code === 'UND_ERR_CONNECT_TIMEOUT')) {
      const err = new Error(`方舟接口网络异常：${e.message}`);
      err.kind = AI_ERROR_KIND.NETWORK;
      throw err;
    }
    const err = new Error(`方舟接口调用失败：${e.message}`);
    err.kind = AI_ERROR_KIND.NETWORK;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从模型返回里抠出 JSON
 * 模型有时会返回 ```json ... ``` 这种带围栏的，需要剥掉。
 */
function parseJsonLoose(text) {
  if (!text) return null;
  let t = String(text).trim();
  /* 去掉 markdown 围栏 */
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch (e) { /* 继续尝试 */ }
  /* 找第一个 { 到最后一个 } */
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { /* 放弃 */ }
  }
  return null;
}

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------ */

/**
 * 判定一次打卡照片
 * ---------------------------------------------------------------------------
 * 【两种图片来源，二选一】
 *   photoDataUri —— "data:image/jpeg;base64,xxxx"（新路径：后端先把图转 base64，
 *                    判定【通过】之后才上传 COS —— 这样不合格的照片不会留在 COS 里，
 *                    也不用给方舟喂公网可访问的地址）
 *   photoUrl     —— 公网 URL（兼容路径：开发工具面板 / 历史数据）
 *
 * ⚠️ 方舟官方支持 data URI 传图（单图 <10MB，请求体 <64MB），
 *    所以 callArk 完全不用改 —— 它只是把 image_url.url 原样发出去。
 *
 * @param {object} p
 * @param {string} [p.photoDataUri] 打卡照的 data URI（优先）
 * @param {string} [p.photoUrl]     打卡照 URL（兼容路径）
 * @param {number} p.userWeight 用户自己填的体重
 * @param {string} p.userHandwrite 用户自己填的手写词
 * @param {string} p.checkinId  打卡 ID（用于留痕）
 * @returns {Promise<{ok:boolean, aiError:string, errorKind:string, scaleReadable:boolean,
 *                    scaleReading:number|null, handwritePresent:boolean,
 *                    handwriteLegible:boolean, handwriteText:string,
 *                    photoClear:boolean, photoSuspicious:boolean, aiEnabled:boolean}>}
 */
async function reviewCheckin({ photoUrl, photoDataUri, userWeight, userHandwrite, randomWord, checkinId, photoHash }) {
  /* 图片来源：优先 data URI（不落 COS、不暴露公网地址）*/
  const imageRef = photoDataUri || photoUrl || '';
  if (!imageRef) {
    logger.warn('AI 判定没有图片来源', { checkinId });
    return aiFailure('没有照片可供判定', checkinId);
  }

  /* AI 没开 → 直接放行（不判定，让打卡正常走通） */
  if (!config.ai.enabled) {
    logger.info('AI 判定未启用，跳过', { checkinId });
    return {
      ok: true,
      aiError: '',
      errorKind: '',
      scaleReadable: false,
      scaleReading: null,
      handwritePresent: false,
      handwriteLegible: false,
      handwriteText: '',
      photoClear: true,
      photoSuspicious: false,
      aiEnabled: false,
    };
  }

  const targetWord = String(randomWord || userHandwrite || '').trim();

  const started = Date.now();
  const messages = [
    { role: 'system', content: CHECKIN_PROMPT },
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: '这是用户提交的打卡照片。\n'
            /* ⚠️ 2026-12-02 v2：打卡页已经【删掉「体重秤读数」输入框】——
             *   体重不再由用户手填，改由 AI 直接从照片里读。
             *   所以这里不再告诉模型「用户自报体重是多少」——
             *   模型只需要如实读出秤面上的数字。
             *
             * ⚠️ 2026-12-02 v2：【不再把目标词告诉模型】
             *   之前让模型自己核对「照片里的手写词 == 目标词」，
             *   结果由模型产出 verdict —— 这是误判的最大来源
             *   （模型会把「写得有点像的字」判成「不一致」）。
             *   现在改成：模型只负责【如实读出写了什么】，
             *   比对由服务器做（src/domain/checkinIssues.js 的 sameWord）。
             *
             * ⚠️ 模型不输出任何面向用户的文字 —— 用户看到的是固定文案。 */
            + '体重以【秤面上显示的数字】为准，请如实读出你看到的读数（读不出来就是 null）。\n'
            + '请如实读出手写纸上的字，并在 handwrite_text 里填上你读到的内容。\n'
            /* ⚠️ 2026-12-16 v3：水印只让模型【读】，是不是 AI 标识由服务器判（checkinIssues.isAiWatermark） */
            + '请检查画面四个角落有没有水印或标识文字，如实读出填进 watermark_text（没有就是 null）。\n'
            + '只输出 JSON，不要任何解释文字。',
        },
        { type: 'image_url', image_url: { url: imageRef } },
      ],
    },
  ];

  let raw = null;
  let parsed = null;
  let requestId = '';
  let error = '';
  let errorKind = '';

  try {
    const out = await callArk(messages);
    raw = out;
    requestId = out.requestId;
    parsed = parseJsonLoose(out.content);
    if (!parsed) error = '模型返回内容无法解析为 JSON';
  } catch (e) {
    error = e.message;
    /* ⚠️ 记住失败的【种类】——
       timeout（可以两次提交后放行）
       vs auth/server/network（永远不通过，提示用户晚点再试） */
    errorKind = e.kind || AI_ERROR_KIND.NETWORK;
    logger.error('AI 判定调用失败', { checkinId, err: e.message, kind: errorKind });
  }

  const costMs = Date.now() - started;

  /* ---- 归一化模型输出（v2：结构化标签，没有 verdict / reason 了）----
   * ⚠️ 模型可能漏字段、可能把 true 写成 "true"、可能给字符串数字 ——
   *   这里全部做防御性归一化，任何一项读不出来都算「没读到」，
   *   而不是「当成读到了」。宁可多让用户重拍一次，也不要误判通过。 */
  const result = {
    ok: true,
    aiError: '',
    scaleReadable: false,
    scaleReading: null,
    handwritePresent: false,
    handwriteLegible: false,
    handwriteText: '',
    photoClear: true,
    photoSuspicious: false,
    watermarkText: '',
  };

  let rawVerdict = 'pass';
  let score = null;

  if (parsed) {
    /* 布尔归一化：true / "true" / 1 / "1" 都算 true */
    const asBool = (v, dflt) => {
      if (v === true || v === 1) return true;
      if (v === false || v === 0) return false;
      if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === 'true' || s === '1' || s === 'yes') return true;
        if (s === 'false' || s === '0' || s === 'no') return false;
      }
      return dflt;
    };

    /* 体重：可能是数字，也可能是字符串数字 */
    let reading = null;
    if (typeof parsed.scale_reading === 'number') {
      reading = parsed.scale_reading;
    } else if (typeof parsed.scale_reading === 'string') {
      const n = Number(parsed.scale_reading);
      if (isFinite(n)) reading = n;
    }
    if (reading !== null && isFinite(reading) && reading > 0) {
      result.scaleReading = reading;
      result.scaleReadable = true;
    }
    /* ⚠️ scale_readable 字段如果模型给了 false，即使它填了数字也不算读到 */
    if (parsed.scale_readable !== undefined) {
      result.scaleReadable = asBool(parsed.scale_readable, result.scaleReadable) && result.scaleReadable;
    }

    result.handwritePresent = asBool(parsed.handwrite_present, false);
    result.handwriteLegible = asBool(parsed.handwrite_legible, false);
    if (parsed.handwrite_text) {
      result.handwriteText = String(parsed.handwrite_text).slice(0, 100);
    }
    result.photoClear = asBool(parsed.photo_clear, true);
    result.photoSuspicious = asBool(parsed.photo_suspicious, false);
    /* 水印文字：模型可能填字符串 "null"，归一成空串 */
    if (parsed.watermark_text && String(parsed.watermark_text).trim().toLowerCase() !== 'null') {
      result.watermarkText = String(parsed.watermark_text).trim().slice(0, 100);
    }

    if (typeof parsed.confidence === 'number') {
      score = Math.max(0, Math.min(1, parsed.confidence));
    }
    rawVerdict = 'pass';
  } else {
    /* 模型挂了 → 标记失败，由上层决定降级策略
     * ⚠️ verdict 写 'error_timeout' 还是 'error_service' ———
     *   这个区分【很关键】：countAiFailures 只数 error_timeout。
     *   401（key 无效）必须算 error_service，
     *   否则它第 2 次就会被当成「超时放行」，等于 AI 从没工作过也能打卡成功。
     *
     * ⚠️ 「返回内容无法解析」归到 error_service ——
     *   模型返回了但格式不对，说明服务是通的，只是这次没给出结果，
     *   重试有意义，但也【不该】自动放行（放行了等于没判定）。 */
    const kind = errorKind || AI_ERROR_KIND.SERVER;
    const auditVerdict = kind === AI_ERROR_KIND.TIMEOUT ? 'error_timeout' : 'error_service';
    logger.error('AI 判定未完成', { checkinId, error, kind });
    await writeAudit({
      checkinId, requestId, raw, verdict: auditVerdict, score: null,
      reason: error || '模型返回内容无法解析为 JSON', costMs,
    });
    return aiFailure(error || '模型返回内容无法解析为 JSON', checkinId, kind);
  }

  /* ---- 留痕（无论成功失败都要记） ---- */
  await writeAudit({
    checkinId, requestId, raw, verdict: rawVerdict, score,
    reason: JSON.stringify({
      scaleReadable: result.scaleReadable,
      handwritePresent: result.handwritePresent,
      handwriteLegible: result.handwriteLegible,
      handwriteText: result.handwriteText,
      photoClear: result.photoClear,
      photoSuspicious: result.photoSuspicious,
      /* ⚠️ 2026-12-16：下面两项是 flagService「同一次打卡的历史判定」的依据，
       *   改字段名要同步改 flagService.loadJudgeHistory */
      watermarkText: result.watermarkText,
      photoHash: photoHash || '',
    }),
    costMs,
  });

  logger.info('AI 判定完成', {
    checkinId, costMs,
    scaleReadable: result.scaleReadable, scaleReading: result.scaleReading,
    handwritePresent: result.handwritePresent, handwriteText: result.handwriteText,
    photoClear: result.photoClear, photoSuspicious: result.photoSuspicious,
    watermarkText: result.watermarkText,
  });

  result.aiEnabled = true;
  return result;
}

/* ---------------------------------------------------------------------------
 * 辅助函数
 * ------------------------------------------------------------------------- */

/**
 * AI 判定失败的统一返回
 * ---------------------------------------------------------------------------
 *   ⚠️ 注意：这里【不判定失败】—— 只说明「AI 这次没能给出结果」。
 *     到底是「提示用户重试」还是「永不通过」，由 flagService 决定
 *     （要看 errorKind：timeout 可以两次后放行，auth/server/network 不行）。
 *
 * @param {string} err 失败原因
 * @param {string} checkinId
 * @param {string} [kind] AI_ERROR_KIND 里的四种之一
 */
function aiFailure(err, checkinId, kind) {
  return {
    ok: false,
    aiError: String(err || 'AI 判定失败'),
    errorKind: kind || AI_ERROR_KIND.NETWORK,
    scaleReadable: false,
    scaleReading: null,
    handwritePresent: false,
    handwriteLegible: false,
    handwriteText: '',
    photoClear: true,
    photoSuspicious: false,
    watermarkText: '',
    aiEnabled: true,
  };
}

/**
 * 写 AI 留痕（合规要求 —— 用户投诉打卡造假时要能拿出「当时 AI 怎么判的」）
 * ---------------------------------------------------------------------------
 *   verdict='error' 的记录同时被用作「这个打卡已经失败过几次」的计数依据
 *   （见 flagService.countAiFailures）。
 */
async function writeAudit({ checkinId, requestId, raw, verdict, score, reason, costMs }) {
  try {
    await db.execute(
      `INSERT INTO ai_review
         (id, biz_type, biz_id, model, prompt_version, request_id, raw_response, verdict, score, reason, cost_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'rev_' + crypto.randomBytes(12).toString('hex'),
        'checkin',
        checkinId || '',
        config.ai.endpointId || config.ai.model,
        PROMPT_VERSION,
        requestId || '',
        raw ? JSON.stringify(raw) : JSON.stringify({ error: reason }),
        verdict,
        score,
        String(reason || '').slice(0, 1000),
        costMs || 0,
      ]
    );
  } catch (e) {
    logger.error('AI 留痕写入失败', { checkinId, err: e.message });
  }
}

module.exports = { reviewCheckin, writeAudit, aiFailure, AI_ERROR_KIND, PROMPT_VERSION };
