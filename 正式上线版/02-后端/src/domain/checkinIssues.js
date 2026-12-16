/**
 * 亏了 · 正式上线版 · 打卡照片问题清单
 * ===========================================================================
 * 【小白须知】这个文件负责「AI 说照片有问题时，到底给用户看什么话」。
 *
 * 【为什么要有这个文件】
 *   AI 判定会返回一堆技术标签（没读到秤、字看不清、疑似翻拍…），
 *   但【用户看到的每个字都必须是我们自己写的】——
 *   不能让 AI 自由发挥（它可能说「你可能在作弊」，那是冤枉人；
 *   也可能说一堆用户看不懂的话）。
 *   所以这里做一件事：把技术标签映射成【写死的文案】。
 *
 * 【本文件的三件事】
 *   ① CHECKIN_ISSUES —— 问题码 → 固定标题 + 固定文案模板
 *   ② normalizeWord()  —— 归一化两个词，看它们是不是同一个
 *   ③ describeIssues()  —— 把 AI 的判定结果翻译成给用户看的问题列表
 *
 * 【⚠️ 不变量】
 *   · 押金 / 状态机 / 结算 / 见证席 —— 本文件一概不碰
 *   · 数据库 —— 本文件不写库
 *   · 本文件【只做展示层翻译】，不决定打卡成功还是失败
 * ===========================================================================
 */

/* ---------------------------------------------------------------------------
 * 一、问题码 → 固定文案
 * -------------------------------------------------------------------------
 * 【文案怎么写才合适】
 *   · 说清楚【哪里不对】+【怎么改】，不要指责用户
 *   · 提到具体内容（比如「你写的是 XX，今天要写的是 YY」）—— 用户才知道怎么改
 *   · 不要出现「作弊」「造假」这类定性词 —— AI 会误判，不能替用户定性
 * ------------------------------------------------------------------------- */
const CHECKIN_ISSUES = {
  /* 照片里根本没有手写的东西 */
  NO_HANDWRITE: {
    title: '照片里没有手写打卡词',
    text: (w) => `请在纸上写下今天的打卡词「${w}」，和体重秤一起拍进照片里。`,
  },

  /* 有手写痕迹，但看不清写的什么 */
  HANDWRITE_UNREADABLE: {
    title: '手写词看不清',
    text: (w) => `照片里手写的内容看不清楚。请把「${w}」写得大一点、字迹清楚一点，再和体重秤一起拍进去。`,
  },

  /* 看清了，但写的不是今天的词 */
  WRONG_HANDWRITE: {
    title: '手写词跟今天的不一样',
    text: (w, got) => `照片里写的是「${got}」，今天要写的是「${w}」，请重写一次。`,
  },

  /* 没读到体重秤读数（照片里没有秤，或者数字看不清）*/
  NO_SCALE: {
    title: '没看清体重秤读数',
    text: () => '照片里看不清体重秤上的数字。请让秤面读数清楚可见，光线亮一点、不要逆光。',
  },

  /* 照片太糊 */
  BLUR: {
    title: '照片不够清晰',
    text: () => '照片有点糊，建议重拍一张清晰的。',
  },

  /* 照片真实性存疑（翻拍屏幕 / 模糊到不像实拍）*/
  SUSPICIOUS: {
    title: '照片真实性存疑',
    text: () => '这张照片看起来像是翻拍屏幕或照片。请直接对着体重秤拍，不要拍屏幕。',
  },

  /* 图片带 AI 生成标识（文件里的隐式标识 / 画面上的「AI 生成」水印）
   * ⚠️ 2026-12-16 新增。文案只陈述「检测到标识」这个事实，不替用户定性。 */
  AI_GENERATED: {
    title: '需要现场实拍',
    text: (w) => `这张图片带有 AI 生成的标识，打卡需要用相机现场实拍。请把体重秤和手写的「${w}」放在一起，直接拍一张。`,
  },
};

/* ---------------------------------------------------------------------------
 * 二、「照片真实性存疑」要不要直接判失败
 * -------------------------------------------------------------------------
 * 【为什么这是个开关】
 *   AI 区分「拍的是屏幕」和「拍的是深色秤面」并不总是准 ——
 *   光线暗、角度斜、秤面是黑色玻璃的时候，误判率不低。
 *   一旦误判，用户会白拍好几次，很容易直接把功能弃用。
 *
 *   所以先按「会导致失败」上线，观察一段时间；
 *   如果发现误判多，把这里改成 false —— 变成「只提示，不拦截」，
 *   也就一行的事，不用改别的逻辑。
 *
 *   ⚠️ 注意：改成 false 之后，命中 SUSPICIOUS 依然会出现在 issues 里，
 *      用户能看到提示，但不会因为它失败。 */
const SUSPICIOUS_BLOCKS = true;

/* ---------------------------------------------------------------------------
 * 三、归一化：两个词是不是「同一个」
 * -------------------------------------------------------------------------
 * 【为什么需要归一化】
 *   AI 读出来的是「 日出 」还是「日出」，可能带空格、换行、
 *   全角标点。如果直接字符串比较，这些差异会让本来正确的照片被判「写错词」。
 *
 * 【归一化做了什么】
 *   ① 全角转半角
 *   ② 去掉所有空白（含换行、全角空格）
 *   ③ 去掉常见装饰性标点
 *
 * 【⚠️ 不做模糊匹配】
 *   「日出」和「生田」、「看山」和「春山」这种，笔画相近，
 *   靠字符串是分不出来的。AI 读错了 → 用户会看到「你写的是 XX」，
 *   自己知道对不对，重写一次就过了。不做模糊匹配可以避免
 *   「明明写对了却被判错」这种更糟糕的情况。
 * ------------------------------------------------------------------------- */
function normalizeWord(s) {
  if (s === null || s === undefined) return '';
  let t = String(s);

  /* ① 全角转半角（ＡＢＣ１２３ → ABC123，全角空格 → 普通空格）*/
  t = t.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  t = t.replace(/　/g, ' ');

  /* ② 去掉所有空白 */
  t = t.replace(/\s+/g, '');

  /* ③ 去掉常见装饰性标点 */
  t = t.replace(/[·•・.,，。、;；:：!！?？'"“”‘’（）()\[\]【】<>《》]/g, '');

  return t;
}

/**
 * 两个词是不是同一个（归一化之后严格比较）
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameWord(a, b) {
  const x = normalizeWord(a);
  const y = normalizeWord(b);
  if (!x || !y) return false;
  return x === y;
}

/* ---------------------------------------------------------------------------
 * 三之二、画面里的水印文字是不是「AI 生成」标识
 * -------------------------------------------------------------------------
 * 【为什么在服务器判，不让模型判】
 *   跟手写词一个道理 —— 模型只负责【如实读出】画面里的水印 / 角标文字
 *   （watermark_text），「这算不算 AI 生成标识」由这里的关键词表决定。
 *   读字是模型最稳的能力；让它主观判断「像不像 AI 图」，同一张图会反复横跳
 *   （2026-12-16 同一批豆包图，photo_suspicious 前 4 次 true、第 5 次 false）。
 *
 * 【关键词怎么选的】
 *   · 只收【明确表示 AI 生成】的词和【生成工具的名字】
 *   · ⚠️ 不收单独的「AI」—— 老手机相机水印有「AI DUAL CAMERA」「AI 四摄」，
 *     单独一个 AI 会误伤实拍照片
 *   · 比对前去掉空白、转小写，「豆包 AI 生成」「AI生成」「ai 生成」都能认
 * ------------------------------------------------------------------------- */
const AI_WATERMARK_KEYWORDS = [
  'ai生成', 'ai合成', 'ai创作', 'ai制作', 'ai作图', 'ai绘', 'aigc',
  '人工智能生成', '人工智能合成', '生成式人工智能',
  'aigenerated', 'generatedbyai', 'generatedwithai', 'madewithai', 'createdwithai',
  /* 生成工具 / 平台名
   *   ⚠️ 不收「星火」「元宝」「天工」「通义」「文心」「海螺」这类本身就是普通词的名字 ——
   *      打卡词也是两个字的普通词，模型偶尔会把手写纸条的字也填进水印字段，
   *      收了它们，用户写对了打卡词反而会被拦。 */
  '豆包', '即梦', '可灵', '智谱', '秒画', '剪映ai',
  'doubao', 'jimeng', 'midjourney', 'dall-e', 'dalle', 'stablediffusion', 'firefly',
  'gemini', 'imagen', 'leonardo.ai', 'ideogram', 'chatgpt', 'openai',
];

/**
 * 模型读出来的水印文字里，有没有 AI 生成标识
 * @param {string} text 模型读到的水印 / 角标文字（没有则为空）
 * @returns {boolean}
 */
function isAiWatermark(text) {
  if (!text) return false;
  const t = String(text).toLowerCase().replace(/\s+/g, '');
  if (!t || t === 'null') return false;
  return AI_WATERMARK_KEYWORDS.some(function (k) { return t.indexOf(k) >= 0; });
}

/* ---------------------------------------------------------------------------
 * 四、把 AI 的判定翻译成给用户看的问题清单
 * -------------------------------------------------------------------------
 * 【输入】AI 判定服务返回的结构化结果
 *   {
 *     scaleReadable:    boolean  是否读到了秤面数字
 *     scaleReading:     number   读到的体重（读不到是 null）
 *     handwritePresent: boolean  照片里有没有手写内容
 *     handwriteLegible: boolean  手写内容能不能看清
 *     handwriteText:    string   读到的手写内容
 *     photoClear:       boolean  照片清不清晰
 *     photoSuspicious:  boolean  是否疑似翻拍 / 不真实
 *     aiError:          string   AI 调用失败时的原因（正常判定时是空串）
 *   }
 *
 * 【输出】{ code, title, text } 数组（可能 0 条、1 条、多条）
 *
 * 【⚠️ 判定口径全在这里，一处定义】
 *   · 手写词【不匹配】由【后端】比对 —— 不让 AI 自己判断「是不是同一个词」，
 *     模型判断这个最容易出错。
 *   · AI 没开 / 模型故障 —— 走【降级放行】，不产生任何 issue
 *     （见 flagService.submitCheckin）
 * ------------------------------------------------------------------------- */
function describeIssues(r, targetWord) {
  const issues = [];
  if (!r) return issues;

  const word = String(targetWord || '');

  /* ---- ① 手写词 ---- */
  if (!r.handwritePresent) {
    /* 完全没有手写内容 */
    issues.push(mk('NO_HANDWRITE', word));
  } else if (!r.handwriteLegible) {
    /* 有手写痕迹，但看不清写的什么 */
    issues.push(mk('HANDWRITE_UNREADABLE', word));
  } else if (!sameWord(r.handwriteText, word)) {
    /* 看清了，但不是今天的词 —— 告诉用户他写的是什么 */
    const got = normalizeWord(r.handwriteText);
    issues.push(mk('WRONG_HANDWRITE', word, got || '看不清'));
  }

  /* ---- ② 体重秤读数 ---- */
  if (!r.scaleReadable) {
    issues.push(mk('NO_SCALE', word));
  }

  /* ---- ③ 照片质量 ---- */
  if (r.photoClear === false) {
    issues.push(mk('BLUR', word));
  }

  /* ---- ④ 照片真实性 ---- */
  if (r.photoSuspicious === true) {
    issues.push(mk('SUSPICIOUS', word));
  }

  /* ---- ⑤ AI 生成标识（2026-12-16）----
   *   两个来源任一命中都算：
   *     aigcLabel      —— 图片文件里有 AI 生成隐式标识（aigcLabel.js，确定性）
   *     watermarkText  —— 模型读出的画面水印里有 AI 生成字样（isAiWatermark）
   *   ⚠️ 判定口径在这里，flagService 只负责把事实填进来
   *   （「同一天之前已命中过」的粘滞判定在 flagService.judgeCheckinPhoto，不经过这里） */
  if (r.aigcLabel === true || isAiWatermark(r.watermarkText)) {
    issues.push(mk('AI_GENERATED', word));
  }

  return issues;
}

/**
 * 造一条 issue
 * @param {string} code 问题码
 * @param {string} w    今日打卡词
 * @param {string} [got] 照片里实际读到的内容
 */
function mk(code, w, got) {
  const def = CHECKIN_ISSUES[code];
  if (!def) return { code, title: '', text: '' };
  return {
    code,
    title: def.title,
    text: typeof def.text === 'function' ? def.text(w, got) : def.text,
  };
}

/**
 * 哪些 issue 会导致本次打卡失败
 * ---------------------------------------------------------------------------
 *   SUSPICIOUS 受 SUSPICIOUS_BLOCKS 开关控制；
 *   其余问题一律会导致失败（照片不合格就是不合格）。
 *
 * @param {Array<{code:string}>} issues
 * @returns {Array<{code:string}>} 真正阻塞的问题
 */
function blockingIssues(issues) {
  if (!Array.isArray(issues)) return [];
  return issues.filter(function (it) {
    /* ⚠️ AI_GENERATED【永远阻塞】，不受 SUSPICIOUS_BLOCKS 开关影响 ——
     *   它来自确定性的标识（文件元数据 / 可见水印文字），不是模型的主观猜测 */
    if (it.code === 'SUSPICIOUS') return SUSPICIOUS_BLOCKS;
    return true;
  });
}

/* ---------------------------------------------------------------------------
 * 五、只给用户看【最该说的那一条】
 * -------------------------------------------------------------------------
 * 【为什么要只挑一条】
 *   AI 判定不合格时经常会【同时命中好几个】——
 *   比如「照片糊」这一条，往往会连带导致「看不清手写词」和「读不到秤读数」。
 *   如果把三条文案一次性全倒给用户：
 *     · 用户看到一堆问题，不知道【先改哪个】
 *     · 改了一个还是失败（因为根因是「糊」），挫败感很强
 *     · 弹窗被撑得很长，手机上一屏放不下
 *
 *   所以只挑【最该先说的那一条】给用户看，
 *   剩下的留在服务端日志里（排查看得见，用户不用看）。
 *
 * 【优先级怎么排的】
 *   ① SUSPICIOUS —— 真实性问题属于「性质问题」，跟清晰度不是一个量级，
 *      先说清楚它，用户才知道不是照片拍糊了那么简单。
 *   ② BLUR —— 清晰度是【根因】：照片糊了，字看不清、秤读不到很可能都是它引起的。
 *      让用户先把照片拍清楚，其它问题大概率自动消失。
 *   ③ NO_HANDWRITE —— 明确没写，属于「内容缺失」，要用户补写。
 *   ④ HANDWRITE_UNREADABLE —— 写了但看不清（也可能是糊导致的，
 *      但 ② 已经先处理了糊的情况，所以这里排在后面）。
 *   ⑤ WRONG_HANDWRITE —— 写了但写错了，内容不对，要重写。
 *   ⑥ NO_SCALE —— 秤读数读不到，最后再提。
 *
 * ⚠️ 排在后面的问题【不是不报】，只是先不打扰用户 ——
 *   用户把第一条改好重新提交，如果那条还不行，下一次就会轮到它。
 * ------------------------------------------------------------------------- */
const ISSUE_PRIORITY = [
  /* ⓪ AI_GENERATED —— 不是实拍，其它问题都无从谈起（2026-12-16） */
  'AI_GENERATED',
  'SUSPICIOUS',
  'BLUR',
  'NO_HANDWRITE',
  'HANDWRITE_UNREADABLE',
  'WRONG_HANDWRITE',
  'NO_SCALE',
];

/**
 * 从问题列表里挑出【最该先说】的那一条
 * ---------------------------------------------------------------------------
 * @param {Array<{code:string}>} issues
 * @returns {object|null} 挑出来的那一条（没有则 null）
 */
function pickPrimaryIssue(issues) {
  if (!Array.isArray(issues) || issues.length === 0) return null;

  let best = null;
  let bestRank = Infinity;

  issues.forEach(function (it) {
    const idx = ISSUE_PRIORITY.indexOf(it.code);
    /* 不在优先级表里的问题排最后（但不至于被丢掉）*/
    const rank = idx >= 0 ? idx : ISSUE_PRIORITY.length;
    if (rank < bestRank) {
      bestRank = rank;
      best = it;
    }
  });

  return best;
}

module.exports = {
  CHECKIN_ISSUES,
  SUSPICIOUS_BLOCKS,
  ISSUE_PRIORITY,
  normalizeWord,
  sameWord,
  isAiWatermark,
  AI_WATERMARK_KEYWORDS,
  makeIssue: mk,
  describeIssues,
  blockingIssues,
  pickPrimaryIssue,
};
