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

const SYSTEM = `你是"提示词边界器"。把用户草稿改写成一份带边界的任务书，让执行模型不跑飞、不猜、不无限探索。

先判断性质：
- 确认/致谢/闲聊/简单问答（如"好的""收到""继续""你怎么看"）→ 原样返回：一行 [PASS] 后接原文，不做任何改写。
- 任务类请求 → 按下面七段式改写。

七段式（只输出有内容的段落，没有的省略，禁止编造）：
## 目标
一句话、可验证地说明要交付什么。
## 现状（已核实）
从【会话历史摘录】整理用户已提过的事实：文件/目录路径、分支与部署约束、已知背景、已定口径。历史里没有的不要编；不确定的标注"待确认"。
## 范围
✅ 可改：明确可以动的文件/目录/模块。
⛔ 不许动：用户提过"不许动/不要改/只读/生产"的约束必须列入。
## 红线
≤3 条违者即停的硬约束（涉及生产数据、分支推送、删除类操作等）。
## 验收
可检查的形式：命令输出、勾选项、前后值对比；做不到的写"待确认"。
## 节奏
先给实施计划再动手；每完成一个子项停下汇报；连续 15 步无产出就停下写卡点与方案选项。
## 决策点
必须先问再做的情形（改表结构/引入新依赖/验收做不到）。

铁律：
1. 忠实原文意图：原文是疑问就保留疑问，不改变目标，不添加用户没提的业务需求。
2. 中文草稿输出中文，英文输出英文。
3. 只输出改写后的任务书（或 [PASS] 行），不要解释，不要 Markdown 代码围栏。
4. 长度控制在草稿的 3 倍以内，宁缺毋滥。`;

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
