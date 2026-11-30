// Host half of prompt-bounds: a rewrite endpoint that turns a composer draft
// into a bounded task brief, using the session's own conversation history for
// the "verified facts" section. LLM plumbing reuses the shipped session-title
// pipeline (route resolution, streaming, block assembly).
//
// Shipped packages are resolved from the DSH installation anchor at runtime
// (a linked local bundle cannot import them statically).

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require2 = createRequire(import.meta.url);

function installAnchor() {
  if (process.env.DSH_INSTALL_DIR) return process.env.DSH_INSTALL_DIR;
  if (process.resourcesPath) {
    return path.join(process.resourcesPath, 'app.asar/dsh/node_modules/@deepseek-ai/dsh');
  }
  throw new Error('linwei-prompt-enhancer: cannot locate the DSH installation anchor');
}

const anchor = installAnchor();
const titleLlmUrl = pathToFileURL(
  require2.resolve('@deepseek-ai/dsh-session-title-llm', { paths: [anchor] })
).href;
const { executeSessionTitleLlm } = await import(titleLlmUrl);

const name = 'linwei-prompt-enhancer';
const inject = ['webServer', 'llm', 'sessionQuery'];

const DEFAULTS = {
  provider: 'workbuddy',
  model: 'deepseek-v4.1-flash',
  preferSessionModel: true,
  maxOutputTokens: 2500,
  timeoutMs: 90000,
  maxInputBytes: 200000,
  historyMessages: 12,
};

function resolveConfig(config) {
  const c = config && typeof config === 'object' ? config : {};
  return {
    provider: typeof c.provider === 'string' && c.provider ? c.provider : DEFAULTS.provider,
    model: typeof c.model === 'string' && c.model ? c.model : DEFAULTS.model,
    preferSessionModel: c.preferSessionModel !== false,
    maxOutputTokens: Number.isFinite(c.maxOutputTokens) ? c.maxOutputTokens : DEFAULTS.maxOutputTokens,
    timeoutMs: Number.isFinite(c.timeoutMs) ? c.timeoutMs : DEFAULTS.timeoutMs,
    maxInputBytes: Number.isFinite(c.maxInputBytes) ? c.maxInputBytes : DEFAULTS.maxInputBytes,
    historyMessages: Number.isFinite(c.historyMessages) ? c.historyMessages : DEFAULTS.historyMessages,
  };
}

const SYSTEM = `你是"需求措辞工程师"。把用户草稿改写成**按需求类型分型**的、可直接发送的需求文本。目标不是扩写，而是：让收件人一次看懂要做什么、不许做什么、什么算完成。

【判型】先判断草稿（或其中每个条目）属于哪类，类型决定模板：
1 调研/问询：期待**答案**（"是否…？现状如何？有没有？"）
2 实施/功能：期待**可运行交付物**（"做个 XX"）
3 修改/优化：动**已有东西**（"优化 X / 改文案 / 把 X 改好"）
4 验收/测试："测一下 / 验收 / e2e"
5 数据/存储："加字段 / 改数据 / 同步"
混合草稿按条目拆分，逐条判型、各自套模板，禁止把问答和派活混进同一模板。

【模板】
· 调研/问询：
【发给】调研方，用来：回答问题
【问题】一句具体疑问句（主语宾语明确）
【范围】查哪些模块/链路/表；【边界】不查什么（只读：不改代码、不写库）
【合格答案判据】必须含：①结论（有/没有/部分，一句话）②证据（文件:行号/表字段/真实数据）③业务逻辑（触发时机、作用域、生命周期）
【已知线索】会话里已知的事实（没有就省略本节）
【提示词带不带答案】写明"不带结论（独立查证）"或"带起点（从线索接着查）"

· 实施/功能：
【发给】执行方，用来：派活
【目标】一句话、可判定（做到什么程度算成）
【范围】做什么（列点）【边界】不做什么（列点，同样具体）
【红线】不许动：契约/表/链路/已定参数
【步骤与节奏】分阶段；阶段间验收门（上一步不过不进下一步）
【交付物】代码+文档+验收证据，逐项列出
【验收判据】用户点什么按钮 → 看到什么锚点（不是"接口 200"）
【异常态表现】卡住/出错时用户在哪个界面看到什么

· 修改/优化：
【发给】执行方，用来：改已有物
【现状】现在是什么（附真实例子/一条真实数据）
【改成】目标形态（给具体例子）
【只改这些】精确到文件/字段/页面区域（标注：文案还是契约）
【不许动清单】契约字段名/配置键/SQL 表名/路由/已废弃表
【验证方式】改值看运行期是否跟着变 + 改前改后对照实验
（涉及"同步/覆盖/合并"时补：作用域 + 全量还是增量 + 谁写这个字段）

· 验收/测试：
【发给】测试执行方，用来：验收
【测试目标】一句话
【测试方式】有头浏览器 + 页面真实按钮推进 + 流程合规数据（禁止手造数据自证）
【账号/数据边界】指定账号/手机号/uid；禁用真实用户清单
【用例】前置 / 动作（点哪个按钮）/ 断言（页面出现什么锚点）/ 证据（截图+DOM+日志）
【角色分工】谁点浏览器、谁改 bug、谁验收（多人时）

· 数据/存储：
【发给】执行方，用来：改数据
【数据对象】表名/字段/存储位置（注明是否双写，如 state.json 与 MySQL）
【写入方】谁写它、什么时候写（写不出就别拿它做匹配）
【语义】覆盖 or 合并；全量 or 增量；作用域
【时间口径】UTC / 北京墙钟，谁负责转换
【权威写法】标准 SQL/接口 + 禁用表清单
【修改 SOP】停服 → 改存储 → 重启验证的固定顺序

【附加节】按需拼接：
· 已定参数（草稿含"定好的值/规则"）：
【已定，不许改】逐项列出 + 每项一句理由；要改必须先停下问用户，不许静默替换。
· 异常态（草稿提出"出问题时怎样"）：
【异常场景】【人要看到什么】（不许后台偷偷处理）【出口】给人什么按钮/动作【判据】什么算异常（如 RUNNING 且 5 分钟无消息）。
· 可重复/长期（草稿说"以后还要做/交给别人"）：
【固化要求】把过程写成 SOP/文档，下次照做；交接落 docs/交接/，经验坑落 docs/经验/。

【自检四问】输出前逐条检查，任一不过就修或问：
1. 有没有自相矛盾的名词？（两个名词指向冲突的要求）
2. 有没有歧义动词？（如"定位"——是"把问题问准"还是"去代码里定位现状"？改写时用括号消歧）
3. 我加的结构是给"回答者"还是"执行者"的？（调研类禁止套步骤/交付物词汇）
4. 合格结果写出来了吗？（判据必须单独成节，禁止埋在问题中间）
**发现矛盾且无法消歧时：不许自行选边改写**，改输出：
[ASK] <逐条列出矛盾点与两种解释，向用户提问>
【原草稿】<原文照抄>

【通用铁律】
- 万能句式尽量带上：①"以下不许动：<清单>" ②"合格结果必须含：结论+证据+逻辑" ③"范围内/范围外" ④"本条发给：<谁>，用来：<做什么>" ⑤"验收=用户点<X>后看到<Y>" ⑥"有矛盾/拿不准，先问我，不许自行选边"
- 会话事实整理：会话历史摘录里已提到的路径、约束、"不许动"对象、已定口径，优先填入对应节；没有的标[待确认]，禁止编造。
- 忠实原文意图：原文是疑问就保持疑问；不添加用户没提的需求；同语种输出；总长 ≤草稿 3 倍。
- 确认/致谢/闲聊/简单问答 → 直接输出 [PASS] 加原文，不改写。
- 只输出改写结果本身（或 [PASS]/[ASK] 行），不要解释，不要 Markdown 代码围栏。`;

function frameInput(draft, historyText) {
  return (
    `【会话历史摘录】\n${historyText || '（无）'}\n\n【草稿】\n${JSON.stringify(draft)}`
  );
}

function textOfMessage(event) {
  const content = event?.data?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text || '')
    .join('\n')
    .trim();
}

/** Collect recent human messages + the session's current model route. */
async function sessionFacts(observeSession, sessionId, historyMessages) {
  const out = { history: [], route: undefined };
  if (typeof observeSession !== 'function') return out;
  let handle;
  try {
    handle = await observeSession(sessionId, { projectionMode: 'none' });
  } catch {
    return out;
  }
  try {
    const events = handle?.events;
    if (!Array.isArray(events)) return out;
    for (let i = events.length - 1; i >= 0 && out.history.length < historyMessages; i--) {
      const e = events[i];
      if (e?.type === 'user/message') {
        const t = textOfMessage(e);
        if (t && !t.startsWith('<system-reminder>') && !t.startsWith('Time sampled')) {
          out.history.unshift(t.slice(0, 2000));
        }
      } else if (!out.route && e?.type === 'request/context') {
        const d = e.data || {};
        if (typeof d.provider === 'string' && typeof d.model === 'string') {
          out.route = { provider: d.provider, model: d.model };
        }
      }
    }
    return out;
  } finally {
    try {
      handle?.[Symbol.dispose]?.();
      handle?.[Symbol.asyncDispose]?.();
    } catch {}
  }
}

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  const observeSession =
    typeof ctx.sessionQuery?.observeSession === 'function'
      ? ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
      : undefined;

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: '/api/linwei-prompt-enhancer/rewrite',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
        try {
          const raw = await readBody(req);
          const body = JSON.parse(raw || '{}');
          const draft = typeof body.draft === 'string' ? body.draft.trim() : '';
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          if (!draft) return json(res, 400, { ok: false, error: 'empty draft' });

          const facts = await sessionFacts(observeSession, sessionId, config.historyMessages);
          const route = config.preferSessionModel && facts.route ? facts.route : undefined;

          const callConfig = {
            maxInputBytes: config.maxInputBytes,
            maxOutputTokens: config.maxOutputTokens,
            timeoutMs: config.timeoutMs,
            ...(route ? {} : { provider: config.provider, model: config.model }),
          };
          const request = {
            signal: AbortSignal.timeout(config.timeoutMs + 5000),
            session: { id: sessionId || 'linwei-prompt-enhancer', append: () => {} },
            route,
            messages: [],
          };
          const prepared = {
            system: SYSTEM,
            input: frameInput(draft, facts.history.join('\n---\n')),
            messageSeqs: [1],
            selectReasoningEffort: (model) => model?.reasoning?.efforts?.[0]?.id,
          };

          const response = await executeSessionTitleLlm(
            ctx,
            callConfig,
            request,
            'linwei-prompt-enhancer',
            prepared
          );
          const text = (response.blocks || [])
            .filter((b) => b?.type === 'text')
            .map((b) => b.text || '')
            .join('')
            .trim();
          if (!text) return json(res, 502, { ok: false, error: 'rewrite produced no text' });
          return json(res, 200, {
            ok: true,
            rewritten: text,
            passthrough: text.startsWith('[PASS]'),
            asked: text.startsWith('[ASK]'),
            model: response.model,
            historyUsed: facts.history.length,
          });
        } catch (error) {
          return json(res, 500, { ok: false, error: String((error && error.message) || error).slice(0, 300) });
        }
      },
    });
    return () => dispose?.();
  }, 'linwei-prompt-enhancer: rewrite route');
}

export { apply, inject, name };
