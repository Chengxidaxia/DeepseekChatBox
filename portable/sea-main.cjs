/* DeepSeek Chatbox — 便携版入口（单文件 exe）
 * 静态资源内嵌在 SEA blob 中；数据落在 exe 同级 ./data 目录（浏览器不保存任何内容）。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { exec } = require('node:child_process');
const os = require('node:os');

/*__STORE_CORE__*/
/*__CPL_CORE__*/
/*__TOOLS_CORE__*/
/*__LAN_CORE__*/
/*__TOKENIZER__*/

// 源码模式（直接 node 运行本文件）时，从磁盘加载共享模块；打包后走内联实现
const _createStore = typeof createStore !== 'undefined' ? createStore : require('../server/store-core.cjs').createStore;
const _createTools = typeof createTools !== 'undefined' ? createTools : require('../server/tools-core.cjs').createTools;
const _createCpl = typeof createCpl !== 'undefined' ? createCpl : require('../server/cpl/cpl.cjs').createCpl;
const _createLan = typeof createLan !== 'undefined' ? createLan : require('../server/lan-core.cjs').createLan;
/* 对话链路：打包后由 CPL 内联 loader 暴露到 globalThis，源码模式回落到磁盘 */
const _sseMod = globalThis.__CPL_SSE || require('../server/sse.cjs');
const _chatCoreMod = globalThis.__CPL_CHAT_CORE || require('../server/chat-core.cjs');
const _chatRunMod = globalThis.__CPL_CHAT_RUN || require('../server/chat-run.cjs');
const _schedulerMod = globalThis.__CPL_SCHEDULE || require('../server/cpl/schedule.cjs');
const _schemaMod = globalThis.__CPL_SCHEMA || require('../server/cpl/schema.cjs');

const APP_ID = 'deepseek-chatbox';
/* 版本号由 portable/build.mjs 在打包时从 package.json 注入（替换下面的占位符），
 * 源码里不写死；直接跑源码模式时退回读 package.json，两边都只有一个真源。 */
let VERSION = '__PKG_VERSION__';
if (!/^\d+\.\d+\.\d+/.test(VERSION)) {
  try { VERSION = require('../package.json').version; } catch { VERSION = '0.0.0'; }
}
/* 唯一版本号同样由 build.mjs 从 package.json 注入（规则见 scripts/gen-unique-version.mjs）；
 * 直接跑源码时退回 package.json，读不到就留空，交给 cpl 按 VERSION 派生。 */
let UNIQUE_VERSION = '__PKG_UNIQUE_VERSION__';
if (!/^\d+$/.test(UNIQUE_VERSION)) {
  try { UNIQUE_VERSION = String(require('../package.json').uniqueVersion || ''); } catch { UNIQUE_VERSION = ''; }
}
globalThis.__DS_CB_VERSION__ = VERSION;   // 供内联的 tools-core / cpl 取用
const UPSTREAM = 'https://api.deepseek.com';
const ENV_KEY = process.env.DEEPSEEK_API_KEY || '';

/* --------------------------- 资源读取（SEA / 磁盘） --------------------------- */
let sea = null;
try { sea = require('node:sea'); } catch { sea = null; }
const IS_SEA = Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());
const DISK_ROOT = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '..', 'public');

let lastAssetErr = '';
function readAsset(rel) {
  const key = 'public/' + rel.replace(/^\/+/, '');
  if (IS_SEA) {
    try {
      return Buffer.from(sea.getAsset(key));
    } catch (e1) {
      try {
        return Buffer.from(sea.getAsset(key, 'buffer'));
      } catch (e2) {
        lastAssetErr = key + ' :: ' + e1.message + ' | ' + e2.message;
        return null;
      }
    }
  }
  try {
    return fs.readFileSync(path.join(DISK_ROOT, rel.replace(/^\/+/, '')));
  } catch {
    return null;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { rel = pathname; }
  rel = rel.replace(/^\/+/, '');
  if (!rel) rel = 'index.html';
  if (rel.includes('..')) { res.writeHead(403); return res.end('forbidden'); }
  let buf = readAsset(rel);
  let ext = path.extname(rel).toLowerCase();
  if (!buf) {
    // 带扩展名的资源缺失时直接 404，不要回落 index.html
    // （否则 favicon.ico 会拿到 HTML 字节，标签页图标变成花屏）
    if (ext) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    buf = readAsset('index.html');
    ext = '.html';
  }
  if (!buf) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': buf.length,
    'cache-control': rel.startsWith('vendor/') ? 'public, max-age=604800' : 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 48 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { code: 'ETOOLARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

/* ------------------------------ 数据目录 ------------------------------ */
const argVal = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};
const DATA_DIR = path.resolve(
  argVal('--data-dir') || process.env.DATA_DIR || path.join(path.dirname(process.execPath), 'data'),
);

/* 日志器在下面才创建（依赖 DATA_DIR），但 store 创建时就会写日志。
 * 必须用 var 占位：let/const 在初始化前读取会直接抛 TDZ（ReferenceError），
 * 连 `if (!seaLogger)` 这一句都躲不过 —— 启动早期一条日志就能把进程打崩。 */
var seaLogger = null;
var __earlyLogs = [];

let store;
try {
  store = _createStore({ dataDir: DATA_DIR, log: (...a) => seaLog('[store]', ...a), debug: (...a) => seaDebug('[store]', ...a) });
} catch (e) {
  console.error('\n[FATAL] Cannot create data directory: ' + DATA_DIR);
  console.error('        ' + e.message);
  console.error('        Move the exe to a writable folder (USB stick / Desktop),');
  console.error('        or start with:  DeepSeekChatBox.exe --data-dir "D:\\some\\dir"\n');
  process.exit(1);
}

/** 列出可用于手机访问的 IPv4 地址：优先真实网卡，过滤虚拟网卡 */
function lanAddresses(limit = 2) {
  const SKIP = /vethernet|virtualbox|vmware|loopback|docker|wsl|hyper-v|tailscale|zerotier|radmin|tap|tun|npcap/i;
  const out = [];
  for (const [name, arr] of Object.entries(os.networkInterfaces())) {
    if (SKIP.test(name)) continue;
    for (const n of arr || []) {
      if (n.family !== 'IPv4' || n.internal) continue;
      out.push(n.address);
    }
  }
  const rank = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1
    : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3);
  return out.sort((x, y) => rank(x) - rank(y)).slice(0, limit);
}

let chatCoreRef = null;
let chatRunsRef = null;
let schedulerRef = null;

async function seaAiChat(messages, opts = {}) {
  if (!chatCoreRef) throw new Error('对话核心未就绪');
  const st = opts.settings || store.rawSettings();
  const list = Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages ?? '') }];
  const json = await chatCoreRef.complete({
    model: opts.model || st.model,
    messages: list.map((m) => ({ role: m.role || 'user', content: String(m.content ?? '') })),
    stream: false,
    thinking: opts.thinking || { type: 'disabled' },
    max_tokens: Number(opts.maxTokens) || 2048,
  }, { signal: opts.signal });
  const msg = json.choices?.[0]?.message || {};
  return { ok: true, content: msg.content || '', reasoning: msg.reasoning_content || '', usage: json.usage || null };
}

/* CPL 扩展加载器：插件装在 data/cpl/plugins 下，本地模式（可跑 js/py） */
const cpl = _createCpl({
  dataDir: DATA_DIR,
  version: VERSION,
  uniqueVersion: UNIQUE_VERSION,
  mode: 'local',
  log: (...a) => seaLog('[cpl]', ...a),
  host: {
    getConversations: () => store.listConversations(),
    getCurrentConv: () => {
      const list = store.listConversations();
      if (!list.length) return null;
      return list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    },
    createConv: (title) => {
      const conv = { id: 'c_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: title || '新对话', messages: [], createdAt: Date.now(), updatedAt: Date.now() };
      store.upsertConversation(conv);
      return conv;
    },
    deleteConv: (id) => store.deleteConversation(id),
    renameConv: (id, title) => {
      const c = store.getConversation(id);
      if (!c) return false;
      store.upsertConversation({ ...c, title: String(title || '').slice(0, 200), updatedAt: Date.now() });
      return true;
    },
    switchConv: () => false,
    pinConv: (id, pinned) => {
      const c = store.getConversation(id);
      if (!c) return false;
      store.upsertConversation({ ...c, pinned: pinned === undefined ? !c.pinned : Boolean(pinned) });
      return true;
    },
    moveConv: (id, groupId) => {
      const c = store.getConversation(id);
      if (!c) return false;
      store.upsertConversation({ ...c, groupId: groupId || null });
      return true;
    },
    exportConv: (id) => store.getConversation(id) || null,
    getGroups: () => store.listGroups(),
    createGroup: (name) => {
      const g = { id: 'g_' + Date.now().toString(36), name: String(name || '新分组'), createdAt: Date.now() };
      const list = store.listGroups(); list.push(g); store.setGroups(list); return g;
    },
    renameGroup: (id, name) => {
      const list = store.listGroups(); const g = list.find((x) => x.id === id);
      if (!g) return false; g.name = String(name || ''); store.setGroups(list); return true;
    },
    deleteGroup: (id) => store.deleteGroup(id),
    touchConv: (c) => store.upsertConversation(c),
    patchSettings: (p) => store.patchSettings(p),
    publicSettings: () => store.publicSettings(),
    keyPreview: () => store.publicSettings().keyPreview,
    countTokens: (text) => {
      try { return (globalThis.__dsTokenize ? globalThis.__dsTokenize(String(text ?? '')) : null)?.count ?? Math.ceil(String(text ?? '').length / 1.6); }
      catch { return Math.ceil(String(text ?? '').length / 1.6); }
    },
    getChatRuns: () => chatRunsRef,
    getChatCore: () => chatCoreRef,
    getSystemPrompt: () => (chatCoreRef ? chatCoreRef.systemPromptFor(null) : ''),
    getScheduler: () => schedulerRef,
    getVisibleMessages: (conv) => _chatRunMod.visibleMessages(conv),
    settingsSchema: () => _schemaMod.all(),
    attachments: {
      list: () => store.listAttachments(),
      get: (id) => { const r = store.readAttachment(id); return r ? { ...r.meta, path: store.attachmentPath(id) } : null; },
      path: (id) => store.attachmentPath(id),
      save: (buf, name, mime) => store.saveAttachment(buf, name, mime),
      remove: (id) => store.deleteAttachment(id),
    },
    backup: {
      create: (note) => store.backupNow(note),
      list: () => store.listBackups(),
      restore: (file, mode) => store.restoreBackup(file, mode),
    },
    aiChat: (messages, opts) => seaAiChat(messages, opts),
    aiComplete: (prompt, opts) => seaAiChat([{ role: 'user', content: String(prompt ?? '') }], opts),
    aiCompress: (messages, opts) => seaAiChat([{ role: 'system', content: '把下面的对话压缩成结构化摘要，保留关键事实、数字、结论与未完成任务。' }, ...(Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages ?? '') }])], opts),
  },
});

const tools = _createTools({ store, log: (...a) => seaLog('[tools]', ...a), dataDir: DATA_DIR, cpl });

/* 分词线程池：BPE 在 worker 里跑，主线程只收发消息。
 * 注意构造要放到日志器之后（seaLog → seaLogger 是后面才定义的 const，提前调会 TDZ 崩），
 * 所以这里只留变量，真正创建见下面 startTokenizerPool()。 */
let tokenizerPool = null;
function startTokenizerPool() {
  if (tokenizerPool) return tokenizerPool;
  try {
    const poolMod = globalThis.__CPL_TOKENIZER_POOL || require('../server/tokenizer-pool.cjs');
    tokenizerPool = poolMod.createTokenizerPool({ dataDir: DATA_DIR, log: (...a) => seaLog(...a) });
  } catch (e) {
    seaLog('[tokenizer] 线程池不可用，精确测量退回估算：' + (e && e.message));
  }
  return tokenizerPool;
}

const chatCore = _chatCoreMod.createChatCore({
  store, tools,
  log: (...a) => seaLog(...a),
  debug: (...a) => seaDebug(...a),
  tokenize: (t) => {
    const r = globalThis.__dsTokenize ? globalThis.__dsTokenize(String(t ?? '')) : null;
    return { count: r?.count ?? Math.ceil(String(t ?? '').length / 1.6) };
  },
  tokenizeBatch: (texts) => {
    const pool = startTokenizerPool();
    if (!pool) return Promise.reject(new Error('线程池未启用'));
    return pool.countTexts(texts);
  },
  // 装配早于 basePort 定义，这里自己解析端口（argVal 在上面已定义）
  mockBase: `http://127.0.0.1:${Number(argVal('--port') || process.env.PORT || 17321)}`,
});
chatCoreRef = chatCore;

const chatRuns = _chatRunMod.createChatRuns({
  store, cpl, core: chatCore,
  log: (...a) => seaLog(...a),
  debug: (...a) => seaDebug(...a),
  trace: (...a) => seaTrace(...a),
  maxRounds: Number(store.rawSettings().maxToolRounds) || 1024,
});
chatRunsRef = chatRuns;
chatRuns.recover();

const scheduler = _schedulerMod.createScheduler({
  dataDir: DATA_DIR,
  log: (...a) => seaLog('[schedule]', ...a),
  invoke: async (ns, name, args) => {
    const entry = cpl.registry.apis.get(`${ns}:${name}`);
    if (!entry || typeof entry.fn !== 'function') throw new Error(`插件 API 不存在：${ns}:${name}`);
    return entry.fn(args);
  },
});
schedulerRef = scheduler;

// 默认监听所有网卡：双击就能用手机打开（口令见启动日志）。
// 只想本机用就加 --local-only；--lan 仍保留，等同于默认行为。
const LOCAL_ONLY = process.argv.includes('--local-only') || process.argv.includes('--no-lan');
const HOST = process.env.HOST || argVal('--host') || (LOCAL_ONLY ? '127.0.0.1' : '0.0.0.0');
const LAN_OPEN = HOST !== '127.0.0.1' && HOST !== 'localhost';
const NO_AUTH = process.argv.includes('--no-auth');
const lan = LAN_OPEN && !NO_AUTH ? _createLan({ dataDir: DATA_DIR, log: (...a) => console.log('[lan]', ...a) }) : null;

/* --------------------------------- 代理 --------------------------------- */
function pickBase(req) {
  const custom = req.headers['x-ds-base'];
  if (typeof custom === 'string' && /^https?:\/\/[^\s]+$/i.test(custom)) {
    return custom.replace(/\/+$/, '');
  }
  const saved = store.getBaseUrl();
  return saved && /^https?:\/\//i.test(saved) ? saved.replace(/\/+$/, '') : UPSTREAM;
}

function proxy(req, res, restPath) {
  const base = pickBase(req);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'x-ds-base', 'origin', 'referer', 'authorization'].includes(k)) continue;
    headers[k] = v;
  }
  const key = store.getApiKey();
  if (key) headers.authorization = 'Bearer ' + key;
  const hasBody = !['GET', 'HEAD'].includes(req.method || 'GET');
  headers['accept-encoding'] = 'identity';

  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });

  const init = { method: req.method, headers, signal: ctrl.signal, redirect: 'follow' };
  if (hasBody) { init.body = req; init.duplex = 'half'; }

  fetch(base + '/' + restPath.replace(/^\/+/, ''), init)
    .then(async (up) => {
      const outHeaders = {};
      up.headers.forEach((v, k) => {
        if (['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(k)) return;
        outHeaders[k] = v;
      });
      outHeaders['cache-control'] = outHeaders['cache-control'] || 'no-store';
      outHeaders['x-accel-buffering'] = 'no';
      res.writeHead(up.status, outHeaders);
      if (res.flushHeaders) res.flushHeaders();
      if (!up.body) return res.end();
      const reader = up.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(Buffer.from(value))) await new Promise((r) => res.once('drain', r));
        }
        res.end();
      } catch {
        if (!res.writableEnded) res.end();
      }
    })
    .catch((e) => {
      if (ctrl.signal.aborted) return;
      if (!res.headersSent) sendJson(res, 502, { error: { message: 'upstream request failed: ' + e.message, type: 'proxy_error' } });
      else res.end();
    });
}

/* ------------------------------- 演示数据 ------------------------------- */
const MOCK_TEXT = [
  '好的，这是一个 **Markdown 渲染测试**，用来验证聊天框的排版能力。',
  '',
  '## 能力清单',
  '',
  '| 能力 | 状态 | 说明 |',
  '| --- | --- | --- |',
  '| 流式输出 | ✅ | SSE 增量渲染 |',
  '| 思考过程 | ✅ | 可折叠的 `reasoning_content` |',
  '| 联网搜索 | ✅ | `deepseek_web_search` 服务端工具 |',
  '| 公式 | ✅ | 行内 $E=mc^2$ 与独立公式 |',
  '',
  '$$\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}$$',
  '',
  '```js',
  '// 计算斐波那契数列',
  'function fib(n) {',
  '  return n < 2 ? n : fib(n - 1) + fib(n - 2);',
  '}',
  'console.log([...Array(10).keys()].map(fib));',
  '```',
  '',
  '> 引用块：演示模式下不会真的请求 DeepSeek，只用于检查界面。',
  '',
  '- 支持有序列表',
  '- 支持 **加粗**、*斜体*、~~删除线~~、[链接](https://api-docs.deepseek.com/zh-cn/)',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[用户输入] --> B{思考模式}',
  '  B -- 开 --> C[深度思考搜索]',
  '  B -- 关 --> D[直接回答]',
  '  C --> E[带引用作答]',
  '  D --> E',
  '```',
];

function mockChat(req, res) {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch {}
    const stream = body.stream !== false;
    const id = 'mock-' + Math.random().toString(36).slice(2, 10);
    const created = Math.floor(Date.now() / 1000);
    const model = body.model || 'deepseek-flash';
    const wantTitle = body.title && body.title.enabled;
    const usage = {
      prompt_tokens: 128, completion_tokens: 456, total_tokens: 584,
      prompt_tokens_details: { cached_tokens: 64 },
      prompt_cache_hit_tokens: 64, prompt_cache_miss_tokens: 64,
      completion_tokens_details: { reasoning_tokens: 96 },
      server_tool_use: { tool_search: 2, tool_fetch: 1, tool_image_search: 0 },
    };
    const reasoning = '用户想验证界面渲染。我需要依次演示思考块、搜索卡片、角标引用、代码块、表格、公式与 Mermaid 图。先规划输出结构，再逐块生成内容。';
    const annotations = [{ type: 'url_citation', url_citation: { url: 'https://api-docs.deepseek.com/zh-cn/', title: 'DeepSeek API Docs', start_index: 0, end_index: 8 } }];
    const serverToolCalls = [{
      index: 0, reasoning_content: '',
      calls: [{
        index: 0, id: 'srvtoolu_mock_1', type: 'deepseek_web_search', kind: 'search',
        action: { type: 'search', queries: ['DeepSeek API 文档', '聊天补全 参数'] },
        status: 'completed',
        sources: [
          { type: 'url', url: 'https://api-docs.deepseek.com/zh-cn/', title: 'DeepSeek API 文档', snippet: '首次调用 API、模型与价格、思考模式……', site_name: 'DeepSeek', site_icon: null, published_at: '2026-11-13T00:00:00+00:00' },
          { type: 'url', url: 'https://api-docs.deepseek.com/zh-cn/guides/web_tools', title: '联网工具', snippet: '两个服务端工具：deepseek_web_search 与 deepseek_read_url。', site_name: 'DeepSeek', site_icon: null, published_at: null },
        ],
      }],
    }];

    if (!stream) {
      const message = { role: 'assistant', content: MOCK_TEXT.join('\n'), reasoning_content: reasoning, annotations, server_tool_calls: serverToolCalls };
      if (wantTitle) message.title = '界面渲染演示';
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage }));
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    const chunk = (delta, extra = {}) => send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, logprobs: null, finish_reason: extra.finish_reason ?? null, ...(extra.choice || {}) }],
      usage: extra.usage ?? null,
    });

    let aborted = false;
    res.on('close', () => (aborted = true));
    const fast = Boolean(body.__fast);
    const fnTools = (body.tools || []).filter((t) => t && t.type === 'function');
    const hasToolMsg = (body.messages || []).some((m) => m.role === 'tool');
    if (fnTools.length && !hasToolMsg) {
      // 演示：先让模型发起一次工具调用，走完整的 function calling 回路
      chunk({ role: 'assistant', content: '' });
      const callId = 'call_mock_' + Date.now().toString(36);
      chunk({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: fnTools[0].function.name, arguments: '' } }] });
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] });
      chunk({}, { finish_reason: 'tool_calls', usage });
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    const steps = [];
    for (const piece of reasoning.match(/[\s\S]{1,8}/g) || []) steps.push(['reasoning', piece, 12]);
    steps.push(['event', { type: 'step_reasoning_done', step: 0 }, 60]);
    steps.push(['event', { type: 'call_started', step: 0, call: serverToolCalls[0].calls[0] }, 80]);
    steps.push(['event', { type: 'call_completed', step: 0, call: { ...serverToolCalls[0].calls[0], status: 'completed' } }, 180]);
    const text = MOCK_TEXT.join('\n');
    for (const piece of text.match(/[\s\S]{1,14}/g) || []) steps.push(['content', piece, 10]);

    let i = 0;
    const tick = () => {
      if (aborted) return;
      if (i >= steps.length) {
        chunk({ server_tool_calls: serverToolCalls, annotations, title: wantTitle ? '界面渲染演示' : undefined }, { finish_reason: 'stop', usage });
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      const [kind, payload, delay] = steps[i++];
      if (kind === 'reasoning') chunk({ reasoning_content: payload });
      else if (kind === 'content') chunk({ content: payload });
      else send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, server_tool_event: payload, finish_reason: null }], usage: null });
      setTimeout(tick, fast ? 0 : delay);
    };
    chunk({ role: 'assistant', content: '' });
    setTimeout(tick, fast ? 0 : 120);
  });
}

const MOCK_MODELS = {
  object: 'list',
  data: [
    { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek', name: 'DeepSeek-V4.1-Flash', context_window: 1048576, max_output_tokens: 393216, input_modalities: ['text', 'image'], output_modalities: ['text'], effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } },
    { id: 'deepseek-v4-pro', object: 'model', owned_by: 'deepseek', name: 'DeepSeek-V4-Pro', context_window: 1048576, max_output_tokens: 393216, input_modalities: ['text'], output_modalities: ['text'], effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } },
  ],
};

/* -------------------------------- 路由 -------------------------------- */
const _logMod = globalThis.__CPL_LOG || require('../server/log.cjs');
const LOG_LEVEL = String(argVal('--log-level') || process.env.LOG_LEVEL || 'info');
const COLOR_MODE = process.argv.includes('--no-color')
  ? 'never'
  : String(argVal('--color') || process.env.COLOR || 'auto');
/* 日志器是「后定义」的（DATA_DIR 之类装配在它之前），但 store 创建、API Key 解密告警
 * 都会先调 seaLog —— 原来直接引用 const seaLogger 就是 TDZ，一有日志就崩，而且崩出来的
 * 堆栈还把真正的错（比如数据目录建不了）盖掉了。这里先缓冲，日志器就绪后补写。 */
function seaLog(...args) {
  if (!seaLogger) { __earlyLogs.push(args); return; }
  seaLogger.info(...args);
}
function seaDebug(...args) { if (seaLogger) seaLogger.debug(...args); }
function seaTrace(...args) { if (seaLogger) seaLogger.trace(...args); }
seaLogger = _logMod.createLogger({ dir: path.join(DATA_DIR, 'logs'), level: LOG_LEVEL, color: COLOR_MODE });
for (const a of __earlyLogs.splice(0)) { try { seaLogger.info(...a); } catch {} }
// 日志器就绪后再起分词线程池（worker 加载词表要 1~2 秒，别放在首屏路径上）
startTokenizerPool();

/* 请求日志：/api/* 与页面导航记 info（带来源 IP / UA），其余静态资源记 trace */
function seaClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = xff || (req.socket && req.socket.remoteAddress) || '';
  return raw.replace(/^::ffff:/, '') || '-';
}
let reqSeq = 0;
function seaLogHttp(req, reqId, method, pathname, status, ms, aborted) {
  // 页面导航：Accept 声明要 html，或直接就是个页面路径（有些客户端不带 Accept）
  const isNav = method === 'GET' && (/text\/html/i.test(String(req.headers.accept || '')) || pathname === '/' || /\.html?$/i.test(pathname));
  // 接口类：/api/* 与 /__lan 这种内部端点
  const isApiLike = pathname.startsWith('/api/') || pathname.startsWith('/__');
  const line = `[http] ${method} ${pathname} ${status} ${ms}ms ip=${seaClientIp(req)}`
    + (req.headers['user-agent'] ? ` ua="${String(req.headers['user-agent']).slice(0, 70)}"` : '')
    + (aborted ? ' 已中断' : '')
    + (reqId ? '  #' + reqId : '');
  if (isApiLike || isNav) seaLogger.info(line);
  else seaLogger.trace(line);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  const p = url.pathname;
  const method = req.method || 'GET';

  const reqT0 = Date.now();
  const reqId = (++reqSeq).toString(36);
  let logged = false;
  const flushLog = (aborted) => {
    if (logged) return;
    logged = true;
    seaLogHttp(req, reqId, method, p, res.statusCode, Date.now() - reqT0, aborted);
  };
  res.on('finish', () => flushLog(false));
  res.on('close', () => flushLog(!res.writableEnded));

  try {
    if (lan && await lan.guard(req, res, url)) return;

    if (p === '/api/health') {
      return sendJson(res, 200, {
        ok: true, app: APP_ID, mode: IS_SEA ? 'portable' : 'source', storage: 'server',
        hasKey: Boolean(store.getApiKey()), dataDir: store.dir, version: VERSION,
        assetErr: lastAssetErr, node: process.version,
      });
    }
    // 前端版本号统一从后端读取；便携版 SEA 无磁盘 package.json，用内联 VERSION 作为真源。
    if (p === '/api/version') {
      return sendJson(res, 200, { version: VERSION });
    }
    if (p === '/api/store' && method === 'GET') return sendJson(res, 200, store.snapshot());
    if (p === '/api/settings' && (method === 'PUT' || method === 'PATCH')) {
      return sendJson(res, 200, store.patchSettings(await readJson(req)));
    }
    if (p === '/api/ui' && (method === 'PUT' || method === 'PATCH')) {
      return sendJson(res, 200, store.setUi(await readJson(req)));
    }
    if (p === '/api/groups' && method === 'GET') {
      return sendJson(res, 200, store.listGroups());
    }
    if (p === '/api/groups' && (method === 'PUT' || method === 'POST')) {
      const body = await readJson(req);
      if (Array.isArray(body.groups)) {
        const n = store.setGroups(body.groups);
        return sendJson(res, 200, { ok: true, count: n });
      }
      return sendJson(res, 200, store.upsertGroup(body.group || body));
    }
    if (p.startsWith('/api/groups/') && method === 'DELETE') {
      const id = decodeURIComponent(p.slice('/api/groups/'.length));
      return sendJson(res, 200, { ok: store.deleteGroup(id) });
    }
    if (p === '/api/tools/definitions' && method === 'GET') {
      return sendJson(res, 200, { tools: tools.definitions });
    }
    if (p === '/api/tools/call' && method === 'POST') {
      const body = await readJson(req);
      if (!body || !body.name) return sendJson(res, 400, { ok: false, text: 'name 必填' });
      return sendJson(res, 200, await tools.call(body.name, body.arguments, { convId: body.convId || null }));
    }

    /* ------------------------------- CPL ------------------------------- */
    /* ---------------------------- 服务端对话运行 ---------------------------- */
    if (p === '/api/chat/stream' && method === 'POST') {
      const body = await readJson(req);
      const mode = body?.mode || 'send';
      const pre = chatRuns.precheck({ convId: body?.convId, mode });
      if (!pre.ok) return sendJson(res, pre.status || 400, { ok: false, error: pre.message, code: pre.code });
      const sse = _sseMod.createSse(res, { heartbeatMs: 15000 });
      sse.writeHead();
      try {
        chatRuns.start({
          convId: body.convId, mode,
          input: body.input || {}, targetId: body.targetId || null,
          overrides: body.overrides || {}, sink: sse,
        });
      } catch (e) {
        sse.event('run.error', { runId: null, code: e.code || 'EBADMODE', message: e.message, retryable: false });
        sse.close('error');
      }
      return;
    }
    if (p === '/api/chat/abort' && method === 'POST') {
      const body = await readJson(req);
      if (!body?.runId) return sendJson(res, 400, { ok: false, error: 'runId 必填' });
      return sendJson(res, 200, { ok: true, ...chatRuns.abort(body.runId, body.reason || 'user') });
    }
    if (p === '/api/chat/tool-result' && method === 'POST') {
      const body = await readJson(req);
      const r = chatRuns.resolveToolResult(body?.runId, body || {});
      return sendJson(res, r.ok ? 200 : 409, r);
    }
    if (p === '/api/chat/status' && method === 'GET') {
      const u = new URL(req.url, 'http://localhost');
      return sendJson(res, 200, { ok: true, ...chatRuns.status({ runId: u.searchParams.get('runId') || null, convId: u.searchParams.get('convId') || null }) });
    }
    if (p === '/api/chat/pending' && method === 'GET') {
      const u = new URL(req.url, 'http://localhost');
      return sendJson(res, 200, { ok: true, delegations: chatRuns.pending(u.searchParams.get('runId') || '') });
    }
    if (p === '/api/chat/measure' && method === 'POST') {
      const body = await readJson(req);
      const conv = body?.convId ? store.getConversation(body.convId) : null;
      if (!conv) return sendJson(res, 404, { ok: false, error: '会话不存在' });
      const settings = chatCore.effectiveSettings(conv, body.overrides || {});
      const history = _chatRunMod.visibleMessages(conv);
      // exact=1 走线程池真分词（慢但结果按内容缓存，且不占主线程）；默认走快速估算
      if (body && (body.exact === true || body.mode === 'exact')) {
        return sendJson(res, 200, { ok: true, ...(await chatCore.measureExact(history, { settings })) });
      }
      return sendJson(res, 200, { ok: true, ...chatCore.measure(history, { settings }) });
    }
    if (p === '/api/tokenizer/stats' && method === 'GET') {
      return sendJson(res, 200, { ok: true, ...(tokenizerPool ? tokenizerPool.stats() : { ok: false, error: '线程池未启用' }) });
    }
    if (p === '/api/chat/send' && method === 'POST') {
      const body = await readJson(req);
      const pre = chatRuns.precheck({ convId: body?.convId, mode: 'send' });
      if (!pre.ok) return sendJson(res, pre.status || 400, { ok: false, error: pre.message, code: pre.code });
      let started;
      try {
        started = chatRuns.start({ convId: body.convId, mode: 'send', input: { text: body.text, attachments: body.attachments }, overrides: body.overrides || {} });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message, code: e.code || 'EEMPTY' });
      }
      const run = chatRuns.runs.get(started.runId);
      await run.done;
      const chain = _chatRunMod.visibleMessages(store.getConversation(body.convId));
      return sendJson(res, 200, {
        ok: !run.error, runId: started.runId, rounds: run.round, usage: run.usage,
        assistant: chain[chain.length - 1] || null,
        error: run.error ? run.error.message : undefined,
      });
    }

    if (p === '/api/cpl/plugins' && method === 'GET') {
      const cat = cpl.catalog();
      return sendJson(res, 200, {
        ok: true, plugins: cpl.listPlugins(), stats: cpl.registry.stats(),
        mode: cpl.mode, version: cpl.version,
        limits: { hooks: cat.hooks.length, apis: cat.apis.length, jsonHooks: cat.jsonHooks.length, jsonApis: cat.jsonApis.length },
        allowScripts: cpl.allowScripts,
      });
    }
    if (p === '/api/cpl/catalog' && method === 'GET') return sendJson(res, 200, cpl.catalog());
    if (p === '/api/cpl/ui' && method === 'GET') return sendJson(res, 200, { ok: true, entries: cpl.uiSnapshot() });
    if (p === '/api/cpl/logs' && method === 'GET') {
      return sendJson(res, 200, { ok: true, logs: cpl.logsFor(url.searchParams.get('plugin') || '', Number(url.searchParams.get('limit')) || 200) });
    }
    if (p === '/api/cpl/install' && method === 'POST') {
      const buf = await readBody(req);
      if (!buf.length) return sendJson(res, 400, { ok: false, error: '请求体为空：请上传插件 zip' });
      try { return sendJson(res, 200, { ok: true, plugin: await cpl.install(buf) }); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (p === '/api/cpl/reload' && method === 'POST') {
      const r = await cpl.reloadAll();
      return sendJson(res, 200, { ok: true, ...r, plugins: cpl.listPlugins() });
    }
    if (p === '/api/cpl/hook' && method === 'POST') {
      const body = await readJson(req);
      if (!body || !body.hook) return sendJson(res, 400, { ok: false, error: 'hook 必填' });
      return sendJson(res, 200, { ok: true, ctx: await cpl.emit(body.hook, body.ctx || {}, { from: 'portable' }) });
    }
    if (p.startsWith('/api/cpl/plugins/')) {
      const rest = p.slice('/api/cpl/plugins/'.length);
      const slash = rest.indexOf('/');
      const id = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
      const action = slash === -1 ? '' : rest.slice(slash + 1);
      if (!action && method === 'GET') {
        const pl = cpl.getPlugin(id);
        return pl ? sendJson(res, 200, { ok: true, plugin: pl }) : sendJson(res, 404, { ok: false, error: '插件不存在' });
      }
      if (!action && method === 'DELETE') {
        try { cpl.uninstall(id); return sendJson(res, 200, { ok: true }); }
        catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      }
      if (action === 'enable' || action === 'disable') {
        try { return sendJson(res, 200, { ok: true, plugin: await cpl.setEnabled(id, action === 'enable') }); }
        catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      }
      if (action === 'config' && method === 'POST') {
        const body = await readJson(req);
        const rt = cpl.plugins.get(id);
        if (!rt) return sendJson(res, 404, { ok: false, error: '插件不存在' });
        const cache = cpl._cfgCacheFor(id, require('path').join(cpl.pluginsDir, id, '_config.json'), rt.meta.config);
        for (const [k, v] of Object.entries(body || {})) cache.set(k, v);
        return sendJson(res, 200, { ok: true, config: Object.fromEntries(cache) });
      }
    }
    if (p.startsWith('/api/cpl/icon/') && method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/cpl/icon/'.length));
      const rt = cpl.plugins.get(id);
      if (!rt || !rt.icon) return sendJson(res, 404, { error: 'no icon' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' });
      return res.end(rt.icon);
    }
    if (p === '/api/conversations' && (method === 'PUT' || method === 'POST')) {
      const body = await readJson(req);
      if (Array.isArray(body.conversations)) {
        const n = store.replaceConversations(body.conversations, body.mode || 'replace');
        return sendJson(res, 200, { ok: true, count: n });
      }
      return sendJson(res, 200, store.upsertConversation(body.conversation || body));
    }
    if (p === '/api/conversations' && method === 'DELETE') {
      return sendJson(res, 200, { ok: true, count: store.clearConversations() });
    }
    if (p.startsWith('/api/conversations/')) {
      const id = decodeURIComponent(p.slice('/api/conversations/'.length));
      if (method === 'DELETE') return sendJson(res, 200, { ok: store.deleteConversation(id) });
      if (method === 'GET') {
        const c = store.getConversation(id);
        return c ? sendJson(res, 200, c) : sendJson(res, 404, { error: 'not found' });
      }
      if (method === 'PUT') return sendJson(res, 200, store.upsertConversation(await readJson(req)));
    }
    if (p === '/api/import' && method === 'POST') {
      const body = await readJson(req);
      const n = store.importSnapshot(body.data ?? body, body.mode || 'merge');
      return sendJson(res, 200, { ok: true, count: n });
    }
    if (p === '/api/attachments' && method === 'POST') {
      const name = decodeURIComponent(req.headers['x-filename'] || 'file');
      const mime = req.headers['content-type'] || 'application/octet-stream';
      const buf = await readBody(req, 64 * 1024 * 1024);
      return sendJson(res, 200, store.saveAttachment(buf, name, mime));
    }
    if (p.startsWith('/api/attachments/') && method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/attachments/'.length));
      const found = store.readAttachment(id);
      if (!found) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'content-type': found.meta.mime || 'application/octet-stream',
        'content-length': found.buffer.length,
        'cache-control': 'public, max-age=31536000, immutable',
      });
      return res.end(found.buffer);
    }

    if (p.startsWith('/api/mock/')) {
      const sub = p.slice('/api/mock/'.length);
      if (sub === 'chat/completions') return mockChat(req, res);
      if (sub === 'models') return sendJson(res, 200, MOCK_MODELS);
      if (sub === 'user/balance') return sendJson(res, 200, { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] });
      return sendJson(res, 404, { error: 'unknown mock endpoint' });
    }
    if (p.startsWith('/api/ds/')) return proxy(req, res, p.slice('/api/ds/'.length) + (url.search || ''));

    if (method === 'GET' || method === 'HEAD') return serveStatic(req, res, p);
    return sendJson(res, 405, { error: 'method not allowed' });
  } catch (e) {
    if (e.code === 'ETOOLARGE') return sendJson(res, 413, { error: '请求体过大' });
    console.error('[api]', p, e.message);
    return sendJson(res, 500, { error: e.message });
  }
});

/* ------------------------------ 启动 / 端口 ------------------------------ */
const basePort = Number(argVal('--port') || process.env.PORT || 17321);
const noOpen = process.argv.includes('--no-open');

function openBrowser(port) {
  const url = `http://127.0.0.1:${port}/`;
  if (noOpen) return;
  const cmd = process.platform === 'win32'
    ? `cmd /c start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

async function isRunning(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(800) });
    const j = await r.json();
    return j && j.app === APP_ID;
  } catch {
    return false;
  }
}

async function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => { server.off('listening', onOk); reject(e); };
    const onOk = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onOk);
    server.listen(port, HOST);
  });
}

/* CPL：把 data/cpl/plugins 下的插件加载进注册表。失败不影响主服务。 */
cpl.boot()
  .then((r) => console.log('[cpl] plugins loaded: ' + r.loaded + (r.problems && r.problems.length ? ' | problems: ' + r.problems.join('; ') : '')))
  .catch((e) => console.log('[cpl] boot failed: ' + e.message));

(async () => {
  for (let port = basePort; port < basePort + 10; port++) {
    if (await isRunning(port)) {
      console.log('DeepSeek Chatbox is already running on port ' + port + '.');
      console.log('URL: http://127.0.0.1:' + port + '/');
      openBrowser(port);
      setTimeout(() => process.exit(0), 800);
      return;
    }
    try {
      await listen(port);
      console.log('==================================================');
      console.log('  DeepSeek Chatbox ' + VERSION + (IS_SEA ? ' (portable)' : ' (source)'));
      console.log('  URL: http://127.0.0.1:' + port + '/');
      console.log('  Data dir: ' + store.dir);
      console.log('  Logs    : ' + seaLogger.dir + '  (full trace, kept forever; console level ' + LOG_LEVEL + ')');
      if (LAN_OPEN) {
        const ips = lanAddresses();
        console.log('  ---- Phone access (same WiFi) ----');
        if (lan) {
          if (ips.length) {
            console.log('  Phone: http://' + ips[0] + ':' + port + '/?k=' + lan.token + '   <- usually this one');
            if (ips[1]) console.log('  Phone: http://' + ips[1] + ':' + port + '/?k=' + lan.token);
            console.log('  Passcode: ' + lan.token);
            console.log('  If it does not load, try the other line, or check ipconfig for this PC IPv4.');
          } else {
            console.log('  Phone: http://<this-pc-ip>:' + port + '/?k=' + lan.token + '   (see ipconfig)');
            console.log('  Passcode: ' + lan.token);
          }
          console.log('  This PC only? start with --local-only');
        } else {
          for (const ip of ips) console.log('  Phone: http://' + ip + ':' + port + '/');
          console.log('  WARNING: --no-auth, anyone on this network can use your API key.');
        }
      }
      console.log('  Keep this window open. Press Ctrl+C to stop.');
      console.log('==================================================');
      openBrowser(port);
      return;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') {
        console.error('Failed to start:', e.message);
        process.exit(1);
      }
    }
  }
  console.error('No free port found in range ' + basePort + '-' + (basePort + 9));
  process.exit(1);
})();

process.on('SIGINT', () => {
  try { tokenizerPool && tokenizerPool.dispose(); } catch {}
  console.log('\nStopped.');
  process.exit(0);
});
