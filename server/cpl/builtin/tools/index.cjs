/* DeepSeek Chatbox — 内置工具集（cdcptools 插件本体）
 *
 * 只做组合：schema 在 defs.cjs，按领域的实现在 impl/*.cjs，
 * 网络/HTML/二维码/子智能体等底层能力在 lib/*.cjs。
 *
 * 服务端执行，密钥不出本机；供模型 function calling 使用，客户端只拿定义与结果。
 * 联网部分（web_search / fetch_url）由本机直接发起请求，不依赖 DeepSeek 官方
 * 的 deepseek_web_search 服务端工具 —— 官方工具与本机 function 在接口上互斥，
 * 自己实现后就能和余额、时间等本地工具同时给模型用。
 */
'use strict';

const definitions = require('./defs.cjs');
const accountImpl = require('./impl/account.cjs');
const netImpl = require('./impl/web.cjs');
const textImpl = require('./impl/text.cjs');
const codecImpl = require('./impl/codec.cjs');
const calcImpl = require('./impl/numeric.cjs');
const systemImpl = require('./impl/system.cjs');
const pluginsImpl = require('./impl/plugins.cjs');
const tooldocImpl = require('./impl/tooldoc.cjs');
const { htmlToText, decodeBuf, sniffCharset, dropNoiseBlocks, pickMainHtml } = require('./lib/html.cjs');
const { qrMatrix, qrCapacity, QR_MAX_VERSION } = require('./lib/qr.cjs');
const { shortDate } = require('./lib/search.cjs');
const { searchToolDefs } = require('./lib/toolindex.cjs');

/**
 * 构造内置工具集本体：返回 { definitions, impl, call, names }。
 * 这是 cdcptools 插件的**实现**，由 tools.plugin.cjs 引入并注册；
 * server/tools-core.cjs 只是兼容壳，不再持有实现。
 */
function createToolset({ store, upstream = 'https://api.deepseek.com', log = console.log, dataDir = '', cpl = null }) {
  function authHeaders() {
    const key = store.getApiKey();
    return key ? { authorization: 'Bearer ' + key, accept: 'application/json' } : { accept: 'application/json' };
  }

  async function upstreamJson(pathname) {
    const base = (store.getBaseUrl() || upstream).replace(/\/+$/, '');
    const r = await fetch(base + pathname, { headers: authHeaders() });
    const text = await r.text();
    if (!r.ok) {
      let msg = text;
      try { msg = JSON.parse(text).error?.message || text; } catch {}
      throw new Error(`HTTP ${r.status}：${String(msg).slice(0, 200)}`);
    }
    return JSON.parse(text);
  }

  function fmtMoney(n) {
    const v = Number(n);
    return isFinite(v) ? v.toFixed(2) : String(n);
  }

  const ctx = {
    store, log, dataDir, cpl, definitions, upstreamJson, fmtMoney,
    call: (name, args, callCtx) => call(name, args, callCtx),   // 延迟绑定，call 在下方定义
  };

  const impl = Object.assign(
    {},
    accountImpl(ctx),
    netImpl(ctx),
    textImpl(ctx),
    codecImpl(ctx),
    calcImpl(ctx),
    systemImpl(ctx),
    pluginsImpl(ctx),
    tooldocImpl(ctx),
  );

  // 旧名兼容（v1.18.0 起 cmd_run → cmd），直调与注册表两条路径都要认
  const TOOL_ALIASES = { cmd_run: 'cmd' };

  async function call(rawName, args, callCtx = {}) {
    const name = TOOL_ALIASES[String(rawName)] || rawName;
    // eval 只在浏览器主线程执行，服务端没有也不应有实现；拦截绕过前端的直接调用
    if (name === 'eval') return { ok: false, text: 'eval 只能在浏览器中执行，不支持服务端调用。' };
    const fn = impl[name];
    if (!fn) return { ok: false, text: `未知工具：${name}` };
    const started = Date.now();
    try {
      let parsed = args;
      if (typeof args === 'string') {
        try { parsed = args.trim() ? JSON.parse(args) : {}; } catch { parsed = {}; }
      }
      const res = await fn(parsed || {}, callCtx || {});
      return { ...res, elapsedMs: Date.now() - started };
    } catch (e) {
      log('[tool] ' + name + ' 失败: ' + e.message);
      return { ok: false, text: `工具 ${name} 执行失败：${e.message}`, elapsedMs: Date.now() - started };
    }
  }

  return { definitions, impl, call, names: Object.keys(impl) };
}

module.exports = {
  createToolset,
  _internals: { shortDate, htmlToText, decodeBuf, sniffCharset, dropNoiseBlocks, pickMainHtml, qrMatrix, qrCapacity, QR_MAX_VERSION, searchToolDefs },
};
