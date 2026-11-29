/* 内置工具库：subagent（由 tools/index.cjs 组合，不属于插件 API） */
'use strict';

const { spawn } = require('node:child_process');
const { htmlToText } = require('./html.cjs');
const { assertPublicUrl } = require('./net.cjs');

// 配置项刻意做得多：模型、采样、上下文、自动启服务、工具轮数、超时等，
// 都能通过设置面板或 sub_agent({target:'local',action:'config'}) 修改。
const SUB_AGENT_DEFAULTS = {
  enabled: true,
  system: '',
  // cloud
  cloudModel: '',
  cloudMaxTurns: 6,
  cloudTimeoutMs: 120000,
  cloudTemperature: null,
  // local：Ollama 原生协议，或任意 OpenAI 兼容接口
  protocol: 'ollama',          // 'ollama' | 'openai'
  ollamaUrl: 'http://127.0.0.1:11434',
  apiBase: '',                 // OpenAI 兼容接口地址（完整 chat/completions 或 base）
  apiKey: '',
  customProtocol: false,       // true=直接用填写的地址，不再自动补 /chat/completions
  autoStart: true,
  autoStartCmd: 'ollama serve',
  defaultModel: '',
  // 能力声明（让模型/前端知道这个本地模型能做什么）
  capImage: false,             // 图片输入
  thinkingOnly: false,         // 仅思考模式
  nonThinkingOnly: false,      // 仅非思考模式
  thinkingMode: true,          // 思考模式（可选开关）
  defaultEffort: '',           // 默认思考强度：''=自动，low/medium/high/xhigh/max
  effortLevels: [],            // 支持的思考强度：['low','medium','high','xhigh','max']
  contextIn: 0,                // 输入上下文：0=使用提供商默认值
  contextOut: 0,               // 输出上下文：0=使用提供商默认值
  temperature: 0.7,
  topP: 0.9,
  topK: 40,
  numCtx: 8192,
  numPredict: 2048,
  repeatPenalty: 1.1,
  seed: 0,
  stop: '',
  keepAlive: '5m',
  think: false,
  toolsEnabled: true,
  maxTurns: 4,
  timeoutMs: 180000,
  stream: false,
  format: '',
};

function subAgentConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...SUB_AGENT_DEFAULTS };
  for (const k of Object.keys(SUB_AGENT_DEFAULTS)) {
    if (src[k] === undefined || src[k] === null) continue;
    const d = SUB_AGENT_DEFAULTS[k];
    if (typeof d === 'boolean') out[k] = Boolean(src[k]);
    else if (typeof d === 'number') {
      const n = Number(src[k]);
      if (Number.isFinite(n)) out[k] = n;
    } else if (k === 'stop') out[k] = Array.isArray(src[k]) ? src[k].join('\n') : String(src[k]);
    else if (k === 'effortLevels') out[k] = Array.isArray(src[k]) ? src[k].map(String).filter(Boolean) : [];
    else out[k] = String(src[k]);
  }
  return out;
}

function sanitizeSubAgentPatch(patch) {
  const out = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in SUB_AGENT_DEFAULTS)) continue;
    const d = SUB_AGENT_DEFAULTS[k];
    if (typeof d === 'boolean') out[k] = Boolean(v);
    else if (typeof d === 'number') {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
    } else if (k === 'stop') out[k] = Array.isArray(v) ? v.join('\n') : String(v);
    else if (k === 'effortLevels') out[k] = Array.isArray(v) ? v.map(String).filter(Boolean) : [];
    else out[k] = String(v);
  }
  return out;
}

function ollamaRoot(url) {
  let s = String(url || SUB_AGENT_DEFAULTS.ollamaUrl).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s.replace(/\/api\/(chat|tags|generate)$/i, '');
}

async function ollamaAlive(root, timeoutMs = 2500) {
  try {
    const r = await fetch(root + '/api/tags', { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
}

/** 探活；本机地址且开启 autoStart 时自动拉起 ollama serve，最多等 8 秒 */
async function ensureOllama(cfg, log) {
  const root = ollamaRoot(cfg.ollamaUrl);
  if (await ollamaAlive(root)) return { ok: true, root, started: false };
  if (!cfg.autoStart) {
    return { ok: false, root, text: `Ollama 未运行（${root}）。请先启动 ollama serve，或在设置里改服务地址。` };
  }
  const isLocal = /\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(root);
  if (!isLocal) {
    return { ok: false, root, text: `无法连接 Ollama（${root}）：远程地址不会自动启动，请先手动启动服务。` };
  }
  const cmd = cfg.autoStartCmd || 'ollama serve';
  try {
    const child = spawn(cmd, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    log('[sub_agent] 已尝试启动 Ollama：' + cmd);
  } catch (e) {
    return { ok: false, root, text: `自动启动 Ollama 失败：${e.message}` };
  }
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await ollamaAlive(root)) return { ok: true, root, started: true };
  }
  return { ok: false, root, text: `已尝试启动 Ollama（${cmd}）但仍无法连接，请确认已安装并在 PATH 中。` };
}

async function ollamaModels(root) {
  try {
    const r = await fetch(root + '/api/tags', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.models || []).map((m) => m.name).filter(Boolean);
  } catch { return []; }
}

/* ---- local 的 OpenAI 兼容分支 -------------------------------------------- */
function openAIChatUrl(cfg) {
  let s = String(cfg.apiBase || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  if (cfg.customProtocol) return s;                       // 用户勾选「自定义协议」：原样使用
  return s.replace(/\/+$/, '').replace(/\/chat\/completions\/?$/i, '') + '/chat/completions';
}

/** 设置面板的「测试连接」按钮走这里（sub_agent action=test），不真正跑任务 */
async function testLocalSubAgent(cfg) {
  if (cfg.protocol !== 'openai') {
    const root = ollamaRoot(cfg.ollamaUrl);
    const alive = await ollamaAlive(root, 3000);
    if (!alive) return { ok: false, text: `无法连接 Ollama（${root}）。请启动 ollama serve 或改服务地址。` };
    const models = await ollamaModels(root);
    return { ok: true, text: `Ollama 连接成功（${root}）${models.length ? '，可用模型：' + models.slice(0, 12).join('、') : '，暂无模型，请先 ollama pull'}。`, data: { root, models } };
  }
  const url = openAIChatUrl(cfg);
  if (!url) return { ok: false, text: '请先填写接口地址（OpenAI 兼容 chat/completions）。' };
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
  const payload = {
    model: String(cfg.defaultModel || 'test'),
    messages: [{ role: 'user', content: 'ping' }],
    stream: false,
    max_tokens: 1,
  };
  if (cfg.defaultEffort && cfg.effortLevels.includes(cfg.defaultEffort) && !cfg.nonThinkingOnly) {
    payload.reasoning_effort = cfg.defaultEffort;
  }
  const t0 = Date.now();
  let r, text = '';
  try {
    r = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(5000, Math.min(20000, cfg.timeoutMs || 12000))),
    });
    text = await r.text();
  } catch (e) {
    return { ok: false, text: `连接失败：${e.message}（${url}）` };
  }
  const ms = Date.now() - t0;
  if (!r.ok) return { ok: false, text: `HTTP ${r.status}：${text.slice(0, 300)}（${url}，${ms}ms）` };
  return { ok: true, text: `连接成功（HTTP ${r.status}，${ms}ms，${url}）。服务端已响应，模型名填 ${cfg.defaultModel || 'test'}。`, data: { url, status: r.status, ms } };
}

async function runOpenAILocalSubAgent({ args, cfg, definitions, call, log }) {
  const url = openAIChatUrl(cfg);
  if (!url) return { ok: false, text: 'local 使用 OpenAI 兼容接口，但设置里没填接口地址。请到 设置 → 子智能体 填写。' };
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
  const model = String(args.model || cfg.defaultModel || '').trim();
  if (!model) return { ok: false, text: 'local 使用 OpenAI 兼容接口，但没填模型名称。请到 设置 → 子智能体 填写，或在调用时传 model。' };
  const sys = [
    '你是一个专注于完成子任务的智能体。只做被交代的事，完成后直接给出结论，不要反问。',
    args.system || cfg.system || '',
  ].filter(Boolean).join('\n\n');
  let userContent = String(args.task);
  const images = Array.isArray(args.images) ? args.images : (args.image ? [args.image] : []);
  if (cfg.capImage && images.length) {
    userContent = [
      { type: 'text', text: String(args.task) },
      ...images.filter((x) => typeof x === 'string' && x.trim()).map((x) => ({ type: 'image_url', image_url: { url: x.trim() } })),
    ];
  }
  const messages = [{ role: 'system', content: sys }, { role: 'user', content: userContent }];
  const tools = cfg.toolsEnabled ? toolsForSubAgent(definitions) : [];
  const maxTurns = Math.max(1, Math.min(12, Number(cfg.maxTurns) || 4));
  const trace = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const payload = { model, messages, stream: false };
    if (cfg.temperature !== null && cfg.temperature !== '') payload.temperature = Number(cfg.temperature);
    if (Number(cfg.contextOut) > 0) payload.max_tokens = Number(cfg.contextOut);
    // contextIn 在 Ollama 分支映射 num_ctx；OpenAI 兼容接口没有统一字段，不塞非标准参数。
    if (tools.length) payload.tools = tools;
    const effort = cfg.nonThinkingOnly ? '' : (args.effort || cfg.defaultEffort || '');
    if (effort && cfg.effortLevels.includes(String(effort))) payload.reasoning_effort = String(effort);
    let r;
    try {
      r = await fetch(url, {
        method: 'POST', headers, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.max(10000, cfg.timeoutMs)),
      });
    } catch (e) {
      return { ok: false, text: `local 子智能体请求失败：${e.message}（${url}）` };
    }
    const raw = await r.text();
    let j = null;
    try { j = JSON.parse(raw); } catch {}
    if (!r.ok || !j) return { ok: false, text: `local 子智能体请求失败：HTTP ${r.status} ${raw.slice(0, 300)}` };
    const msg = j.choices?.[0]?.message || {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const entry = { role: 'assistant', content: msg.content || '' };
    if (calls.length) entry.tool_calls = calls;
    messages.push(entry);
    if (!calls.length) {
      return {
        ok: true,
        text: msg.content || '（子智能体没有返回内容）',
        data: { target: 'local', protocol: 'openai', model, url, turns: turn + 1, tools: trace },
      };
    }
    for (const tc of calls) {
      const name = tc.function?.name;
      let a = {};
      try { a = JSON.parse(tc.function?.arguments || '{}'); } catch {}
      let out;
      try { out = await call(name, a); } catch (e) { out = { ok: false, text: e.message }; }
      trace.push({ name, ok: out.ok !== false });
      messages.push({ role: 'tool', tool_call_id: tc.id, content: String(out.text || JSON.stringify(out)).slice(0, 20000) });
    }
  }
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.content);
  return { ok: true, text: last?.content || '（子智能体达到最大轮数仍未给出结论）', data: { target: 'local', protocol: 'openai', model, url, turns: maxTurns, tools: trace, limitHit: true } };
}

/** 子智能体的工具链：与主智能体同一套定义，但剔除 sub_agent 自身（防递归）与浏览器端 eval */
function toolsForSubAgent(definitions) {
  return definitions
    .filter((d) => d.function.name !== 'sub_agent')
    .filter((d) => !d.meta?.browser)
    .map((d) => ({ type: 'function', function: d.function }));
}

async function runCloudSubAgent({ args, cfg, definitions, store, call }) {
  const key = store.getApiKey();
  if (!key) return { ok: false, text: '本机未配置 API Key，cloud 子智能体不可用。' };
  const s = store.rawSettings ? store.rawSettings() : {};
  const base = String(s.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const model = String(args.model || cfg.cloudModel || s.model || 'deepseek-chat');
  const sys = [
    '你是一个专注于完成子任务的智能体。只做被交代的事，完成后直接给出结论，不要反问。',
    args.system || cfg.system || '',
  ].filter(Boolean).join('\n\n');
  const tools = cfg.toolsEnabled ? toolsForSubAgent(definitions) : [];
  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: String(args.task) },
  ];
  const maxTurns = Math.max(1, Math.min(12, Number(cfg.cloudMaxTurns) || 6));
  const trace = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const payload = { model, messages, stream: false };
    if (tools.length) payload.tools = tools;
    if (cfg.cloudTemperature !== null && cfg.cloudTemperature !== '') payload.temperature = Number(cfg.cloudTemperature);
    let r;
    try {
      r = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.max(10000, cfg.cloudTimeoutMs)),
      });
    } catch (e) {
      return { ok: false, text: `cloud 子智能体请求失败：${e.message}` };
    }
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    if (!r.ok || !j) return { ok: false, text: `cloud 子智能体请求失败：HTTP ${r.status} ${text.slice(0, 200)}` };
    const msg = j.choices?.[0]?.message || {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const entry = { role: 'assistant', content: msg.content || '' };
    if (calls.length) entry.tool_calls = calls;
    messages.push(entry);
    if (!calls.length) {
      return {
        ok: true,
        text: msg.content || '（子智能体没有返回内容）',
        data: { target: 'cloud', model, turns: turn + 1, tools: trace },
      };
    }
    for (const tc of calls) {
      const name = tc.function?.name;
      let a = {};
      try { a = JSON.parse(tc.function?.arguments || '{}'); } catch {}
      let out;
      try { out = await call(name, a); } catch (e) { out = { ok: false, text: e.message }; }
      trace.push({ name, ok: out.ok !== false });
      messages.push({ role: 'tool', tool_call_id: tc.id, content: String(out.text || JSON.stringify(out)).slice(0, 20000) });
    }
  }
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.content);
  return { ok: true, text: last?.content || '（子智能体达到最大轮数仍未给出结论）', data: { target: 'cloud', model, turns: maxTurns, tools: trace, limitHit: true } };
}

async function runLocalSubAgent({ args, cfg, definitions, call, log }) {
  if (cfg.protocol === 'openai') return runOpenAILocalSubAgent({ args, cfg, definitions, call, log });
  const up = await ensureOllama(cfg, log);
  if (!up.ok) return { ok: false, text: up.text };
  const root = up.root;
  let model = String(args.model || cfg.defaultModel || '');
  if (!model) {
    const list = await ollamaModels(root);
    model = list[0] || '';
  }
  if (!model) return { ok: false, text: `Ollama 已连接（${root}）但没有任何模型，请先执行 ollama pull 拉一个模型。` };
  const sys = [
    '你是一个专注于完成子任务的智能体。只做被交代的事，完成后直接给出结论。',
    args.system || cfg.system || '',
  ].filter(Boolean).join('\n\n');
  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: String(args.task) },
  ];
  const tools = cfg.toolsEnabled ? toolsForSubAgent(definitions) : [];
  const maxTurns = Math.max(1, Math.min(12, Number(cfg.maxTurns) || 4));
  const options = {
    temperature: cfg.temperature,
    top_p: cfg.topP,
    top_k: cfg.topK,
    num_ctx: cfg.numCtx,
    num_predict: cfg.numPredict,
    repeat_penalty: cfg.repeatPenalty,
  };
  if (cfg.seed) options.seed = cfg.seed;
  if (cfg.stop) options.stop = cfg.stop.split('\n').map((x) => x.trim()).filter(Boolean);
  const trace = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const payload = {
      model, messages, stream: false, options,
      keep_alive: cfg.keepAlive, think: Boolean(cfg.think),
    };
    if (tools.length) payload.tools = tools;
    if (cfg.format === 'json') payload.format = 'json';
    let r;
    try {
      r = await fetch(root + '/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.max(10000, cfg.timeoutMs)),
      });
    } catch (e) {
      return { ok: false, text: `local 子智能体请求失败：${e.message}（地址 ${root}）` };
    }
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    if (!r.ok || !j) return { ok: false, text: `local 子智能体请求失败：HTTP ${r.status} ${text.slice(0, 200)}` };
    const msg = j.message || {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const entry = { role: 'assistant', content: msg.content || '' };
    if (calls.length) entry.tool_calls = calls;
    messages.push(entry);
    if (!calls.length) {
      return {
        ok: true,
        text: msg.content || '（子智能体没有返回内容）',
        data: { target: 'local', model, root, turns: turn + 1, tools: trace, started: up.started },
      };
    }
    for (const tc of calls) {
      const name = tc.function?.name;
      const rawArgs = tc.function?.arguments;
      const a = rawArgs && typeof rawArgs === 'object' ? rawArgs : (() => {
        try { return JSON.parse(rawArgs || '{}'); } catch { return {}; }
      })();
      let out;
      try { out = await call(name, a); } catch (e) { out = { ok: false, text: e.message }; }
      trace.push({ name, ok: out.ok !== false });
      messages.push({ role: 'tool', content: String(out.text || JSON.stringify(out)).slice(0, 20000) });
    }
  }
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.content);
  return { ok: true, text: last?.content || '（子智能体达到最大轮数仍未给出结论）', data: { target: 'local', model, root, turns: maxTurns, tools: trace, limitHit: true } };
}

/**
 * 构造内置工具集本体：返回 { definitions, impl, call, names }。
 * 这是 cdcptools 插件的**实现**，由 tools.plugin.cjs 引入并注册；
 * server/tools-core.cjs 只是兼容壳，不再持有实现。
 */

module.exports = { SUB_AGENT_DEFAULTS, subAgentConfig, runLocalSubAgent };
