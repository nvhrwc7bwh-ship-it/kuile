#!/usr/bin/env node
/* ---------------------------------------------------------------------------
 * 方舟 API Key 自检脚本
 * ---------------------------------------------------------------------------
 * 【什么时候用】
 *   换新的 ARK_API_KEY 之后，先跑这个脚本确认 key 是通的，
 *   再去小程序里试打卡 —— 否则分不清是 key 的问题还是代码的问题。
 *
 * 【怎么用】
 *   cd 正式上线版/02-后端
 *   node tools/ark-probe.js
 *
 *   如果 key 不是从 .env 读的，可以临时指定：
 *   （Windows PowerShell）
 *     $env:ARK_API_KEY = "你的新key"; node tools/ark-probe.js
 *   （macOS / Linux）
 *     ARK_API_KEY=xxx node tools/ark-probe.js
 *
 * 【看什么】
 *   退出码 0 = key 正常，且当前配置的模型能返回结果
 *   退出码 1 = 有问题（错误信息里写清楚是哪一类）
 *
 * ⚠️ 这个脚本【不写数据库】、不调用打卡逻辑 —— 它只测「能不能连上方舟」。
 * ------------------------------------------------------------------------- */

/* ⚠️ require('../src/config') 本身就会读 .env（config.js 里手动解析的，
 *   没引 dotenv 依赖）—— 所以这里【不需要】再单独加载 dotenv。 */
const config = require('../src/config');

/* 极简的 ANSI 着色（Windows Terminal / PowerShell 都能正常显示） */
const C = {
  ok: '\x1b[32m',
  bad: '\x1b[31m',
  warn: '\x1b[33m',
  dim: '\x1b[90m',
  reset: '\x1b[0m',
  bold: '\x1b[1m',
};

function line(s = '') { console.log(s); }
function ok(s) { console.log(`${C.ok}✔${C.reset} ${s}`); }
function bad(s) { console.log(`${C.bad}✘${C.reset} ${s}`); }
function warn(s) { console.log(`${C.warn}!${C.reset} ${s}`); }
function hint(s) { console.log(`${C.dim}  → ${s}${C.reset}`); }
function head(s) { console.log(`${C.bold}${s}${C.reset}`); }

const BASE = 'https://ark.cn-beijing.volces.com/api/v3';

/* 1x1 像素的纯白 PNG —— 只为确认「能带图请求」 */
const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function parseErr(body) {
  try {
    const j = JSON.parse(body);
    const e = j.error || {};
    return { code: e.code || '', message: e.message || '', type: e.type || '' };
  } catch (e) {
    return { code: '', message: String(body || '').slice(0, 300), type: '' };
  }
}

/* ---------------------------------------------------------------------------
 * ① 鉴权自检 —— 只测 key 本身，不涉及任何模型
 * ---------------------------------------------------------------------------
 * 【为什么要单独测这一下】
 *   GET /models 只校验「这个 key 是不是真的」，
 *   不校验「这个 key 能不能调某个模型」。
 *
 *   所以它能帮我们把两种错误彻底分开：
 *     · 这里就 401  → key 本身是错的（贴错了 / 格式不对 / 过期了）
 *     · 这里 200 但后面调模型 403 → key 是对的，【只是这个模型没开通/没授权】
 *
 *   这两种错误在「聊天接口」上都表现为 4xx，很容易混在一起搞不清。
 * ------------------------------------------------------------------------- */
async function checkAuth(key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${BASE}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const body = await res.text();
    if (res.status === 200) {
      let ids = [];
      try { ids = (JSON.parse(body).data || []).map((m) => m.id); } catch (e) { /* ignore */ }
      return { ok: true, models: ids };
    }
    const err = parseErr(body);
    return { ok: false, status: res.status, code: err.code, message: err.message };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: -1, code: 'NETWORK', message: e.message };
  }
}

/* ---------------------------------------------------------------------------
 * ② 用某个模型跑一次真实请求（带图）
 * ------------------------------------------------------------------------- */
async function callModel(key, model) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: '只输出 JSON，不要任何解释文字。' },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '这是一张纯色图。请如实回答看到了什么。输出 JSON：'
                  + '{"scale_reading":null,"scale_readable":false,"handwrite_present":false,'
                  + '"handwrite_legible":false,"handwrite_text":"","photo_clear":true,'
                  + '"photo_suspicious":false,"confidence":0.9}',
              },
              { type: 'image_url', image_url: { url: PNG_1x1 } },
            ],
          },
        ],
        temperature: 0.1,
        max_tokens: 300,
      }),
      signal: controller.signal,
    });
    const body = await res.text();
    clearTimeout(timer);
    return { status: res.status, body, cost: Date.now() - started, ok: res.ok };
  } catch (e) {
    clearTimeout(timer);
    const cost = Date.now() - started;
    if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
      return { status: -1, body: '', cost, ok: false, timeout: true };
    }
    return { status: -1, body: e.message, cost, ok: false };
  }
}

async function main() {
  line();
  head('方舟 API Key 自检');
  line(`${C.dim}${'─'.repeat(46)}${C.reset}`);

  const key = (config.ai.apiKey || '').trim();
  const model = config.ai.endpointId || config.ai.model;

  /* ---- ① 配置检查 ---- */
  if (!key) {
    bad('没有读到 ARK_API_KEY');
    hint('检查 .env 里有没有 ARK_API_KEY=xxx 这一行');
    hint('或者临时指定：$env:ARK_API_KEY="xxx"; node tools/ark-probe.js');
    line();
    process.exit(1);
  }

  ok(`已读到 API Key（长度 ${key.length}）`);

  if (key.length < 32) {
    warn(`Key 长度只有 ${key.length} 位，看起来不完整`);
    hint('火山方舟的 Key 通常是一百多位，太短多半是复制时漏了字符');
  }

  if (!model) {
    bad('没有配置模型（ARK_ENDPOINT_ID 或 ARK_MODEL 都没读到）');
    line();
    process.exit(1);
  }
  ok(`配置的模型：${model}`);

  if (!config.ai.enabled) {
    warn('AI_VERIFY_ENABLED 还没打开（当前=false）');
    hint('key 自测通过后记得把它改成 true，否则打卡不会走 AI 判定');
  }

  line(`${C.dim}${'─'.repeat(46)}${C.reset}`);

  /* ---- ② 鉴权自检（只测 key 本身） ---- */
  head('① 鉴权检查（只测 key 本身）');
  const auth = await checkAuth(key);

  if (!auth.ok) {
    if (auth.status === 401) {
      bad('401 —— Key 无效');
      hint('key 贴错了 / 格式不对 / 已失效');
      hint('⚠️ 2026-09-17 之后创建的 key 是【新明文格式】：');
      hint('   控制台会显示【API Key ID】和【API Key Secret】两栏，');
      hint('   【只有 API Key Secret 那一栏的完整明文】才是要填的');
      hint('   （API Key ID 只是编号，不要拼进去）');
    } else if (auth.status === 403) {
      bad('403 —— Key 存在但没有这个项目的权限');
      hint('确认这个 key 属于你要用的那个【项目空间】');
      hint('API Key 不能跨项目访问');
    } else if (auth.status === -1) {
      bad(`网络不通：${auth.message}`);
      hint('检查网络能不能访问 ark.cn-beijing.volces.com');
    } else {
      bad(`返回 ${auth.status}：${auth.code} ${auth.message}`);
    }
    line();
    process.exit(1);
  }

  ok('Key 本身有效（鉴权通过）');
  hint(`该 key 可见 ${auth.models.length} 个模型`);

  line(`${C.dim}${'─'.repeat(46)}${C.reset}`);

  /* ---- ③ 用配置的模型跑一次真实请求 ---- */
  head('② 模型调用检查（用 .env 里配的模型）');
  const r = await callModel(key, model);

  if (r.ok) {
    let content = '';
    try {
      const data = JSON.parse(r.body);
      content = (data.choices && data.choices[0] && data.choices[0].message)
        ? data.choices[0].message.content
        : '';
    } catch (e) { /* ignore */ }
    ok(`调用成功（耗时 ${r.cost}ms）`);
    line();
    head('模型返回：');
    line(`${C.dim}${String(content || r.body).slice(0, 600)}${C.reset}`);
    line();
    ok('Key 可用，模型能正常响应 —— 可以去小程序里试打卡了');
    line();
    process.exit(0);
  }

  /* ---- 失败：按状态码分情况 ---- */
  line();
  const err = parseErr(r.body);

  if (r.timeout) {
    bad(`请求超时（超过 ${config.ai.timeoutMs}ms，实际 ${r.cost}ms）`);
    hint('网络不通，或者模型太慢。可以调大 .env 里的 AI_TIMEOUT_MS');
    line();
    process.exit(1);
  }

  if (r.status === 403) {
    bad(`403 —— 模型【${model}】没开通 / 这个 key 没被授权调它`);
    hint('这是【模型权限】问题，不是 key 的问题（key 刚才已经验过了）');
    hint('');
    hint('要改的地方（二选一）：');
    hint('  ① 去方舟控制台「开通管理」里开通这个模型，');
    hint('     或者把 .env 的 ARK_ENDPOINT_ID 改成你【已开通】的接入点 ID；');
    hint('  ② 在控制台「API Key 管理」里给这个 key 加上该模型的权限。');
    line();

    /* ---- 顺手帮他找找哪些模型能调 ---- */
    hint('正在逐个测试这个 key 能调哪些模型（最多测 48 个，请稍等）…');
    const usable = [];
    for (const id of auth.models) {
      const t = await callModel(key, id);
      if (t.ok) usable.push(id);
      if (usable.length >= 3) break;
    }
    line();
    if (usable.length) {
      ok('这个 key 实际能调通的模型：');
      usable.forEach((m) => console.log(`    ${C.ok}${m}${C.reset}`));
      hint('把其中一个填到 .env 的 ARK_ENDPOINT_ID 或 ARK_MODEL 就能用了');
      hint('（打卡需要【能看图】的视觉模型，优先选名字里带 vision 的）');
    } else {
      warn('这个 key 一个模型都调不通');
      hint('→ 大概率是【账号没有开通任何模型】，或者【欠费停用】');
      hint('→ 去方舟控制台「开通管理」里开通一个模型（打卡要用视觉模型）');
    }
    line();
    process.exit(1);
  }

  if (r.status === 404) {
    bad(`404 —— 模型【${model}】不存在`);
    hint('ARK_ENDPOINT_ID 要填【推理接入点 ID】，不是模型名');
    hint('或者换成下面这些这个 key 能调通的模型');
    line();
    const usable = [];
    for (const id of auth.models) {
      const t = await callModel(key, id);
      if (t.ok) usable.push(id);
      if (usable.length >= 3) break;
    }
    if (usable.length) {
      ok('这个 key 实际能调通的模型：');
      usable.forEach((m) => console.log(`    ${C.ok}${m}${C.reset}`));
    } else {
      warn('这个 key 一个模型都调不通');
      hint('→ 去方舟控制台「开通管理」里开通一个模型');
    }
    line();
    process.exit(1);
  }

  if (r.status === 429) {
    bad('429 —— 被限流了');
    hint('降低并发，或检查账号配额');
    line();
    process.exit(1);
  }

  if (r.status >= 500) {
    bad(`方舟服务端故障（${r.status}）—— 这类情况【永远不会自动放行打卡】`);
    hint('等方舟恢复，用户会看到「识别服务暂时不可用，晚点再试」');
    line();
    process.exit(1);
  }

  bad(`返回 ${r.status}：${err.code} ${err.message}`);
  line();
  process.exit(1);
}

main().catch((e) => {
  bad(`脚本异常：${e.message}`);
  process.exit(1);
});
