/*
 * js 插件运行时：cdcp 库
 *
 * 和 py / lua / ruby 对齐 —— 插件脚本先 `const cdcp = require('cdcp')`，
 * 再用 cdcp.hook / cdcp.tool / cdcp.api_route 注册，最后 cdcp.run()。
 * 旧的 `module.exports = function (api) {}` 写法继续可用，不破坏已装插件。
 *
 * 库文件会落到 <dataDir>/cpl/jsruntime/cdcp/index.js，用户可以直接打开看实现；
 * 宿主加载时用同一份源码编译，不依赖 NODE_PATH。
 */

const fs = require('fs');
const path = require('path');

const RUNTIME_REV = '5';

/** cdcp/index.js 的源码。导出的是工厂：createCdcp(__ctx) → 绑定当前插件的实例。 */
const CDCP_JS_SOURCE = `'use strict';
/*
 * cdcp —— DeepSeek ChatBox 插件运行时（JavaScript）
 * 由宿主生成，请勿手改；规范见 docs/cpl-js.md。
 *
 *   const cdcp = require('cdcp');
 *   cdcp.hook('message.before_send', (ctx) => ({ content: String(ctx.content || '').trim() }));
 *   cdcp.tool('word_count', { description: '统计词数' }, (args) => ({ ok: true, text: '3' }));
 *   cdcp.run();
 */
module.exports = function createCdcp(__ctx) {
  var ctx = __ctx || {};
  var api = ctx.api || {};
  var plugin = ctx.plugin || {};
  var bag = { hooks: [], tools: [], apis: [], ui: [] };
  /* 已交出的条数。一个插件可以有多个脚本共用同一个 cdcp 实例，
   * 每个脚本末尾都会 run()，所以这里是「增量交出」而不是一次性锁死。 */
  var sent = { hooks: 0, tools: 0, apis: 0, ui: 0 };

  function flush() {
    if (typeof ctx.register !== 'function') return;
    var out = { hooks: [], tools: [], apis: [], ui: [] };
    var any = false;
    for (var k in sent) {
      var list = bag[k] || [];
      if (list.length > sent[k]) {
        out[k] = list.slice(sent[k]);
        sent[k] = list.length;
        any = true;
      }
    }
    if (any) ctx.register(out);
  }

  /* ------------------------------- 注册 ------------------------------- */

  function hook(name, fn, opts) {
    var o = opts || {};
    bag.hooks.push({ hook: name, id: o.id || name, before: o.before, after: o.after, fn: fn });
    return fn;
  }

  function tool(a, b, c) {
    var spec;
    if (a && typeof a === 'object') {
      spec = { name: a.name, description: a.description || '', parameters: a.parameters || null, fn: a.fn || a.handler || b };
    } else if (typeof b === 'function') {
      spec = { name: a, description: '', parameters: null, fn: b };
    } else if (b && typeof b === 'object') {
      /* cdcp.tool('name', { description, parameters }, fn) —— ts 里最常写的形态 */
      spec = {
        name: a,
        description: b.description || '',
        parameters: b.parameters || null,
        fn: typeof c === 'function' ? c : (c && c.fn),
      };
    } else {
      spec = { name: a, description: b || '', parameters: c && c.parameters || null, fn: c && c.fn || c };
    }
    if (!spec.name) throw new Error('cdcp.tool 需要 name');
    if (typeof spec.fn !== 'function') throw new Error('cdcp.tool 需要处理函数：' + spec.name);
    bag.tools.push(spec);
    return spec.fn;
  }

  function api_route(id, fn, description) {
    if (typeof id === 'object') {
      var o = id;
      id = o.id;
      fn = o.fn || o.handler;
      description = o.description;
    }
    if (!id) throw new Error('cdcp.api_route 需要 id');
    if (typeof fn !== 'function') throw new Error('cdcp.api_route 需要处理函数：' + id);
    bag.apis.push({ id: id, fn: fn, description: description || '' });
    return fn;
  }

  function ui(slot, id, opts) {
    var item = { slot: slot, id: id };
    if (opts && typeof opts === 'object') for (var k in opts) item[k] = opts[k];
    bag.ui.push(item);
    return item;
  }

  /* ---------------------------- 能力命名空间 ---------------------------- */

  var nsCache = Object.create(null);
  function ns(name) {
    if (nsCache[name]) return nsCache[name];
    var target = api[name] || {};
    nsCache[name] = new Proxy(target, {
      get: function (t, key) {
        var v = t[key];
        if (typeof v === 'function') return function () { return v.apply(t, arguments); };
        return v;
      },
    });
    return nsCache[name];
  }

  function call(method) {
    var args = Array.prototype.slice.call(arguments, 1);
    var parts = String(method).split('.');
    var fn = parts.reduce(function (o, k) { return o == null ? undefined : o[k]; }, api);
    if (typeof fn !== 'function') throw new Error('未知 API：' + method + '（用 cdcp.namespaces() 看可用清单）');
    return fn.apply(null, args);
  }

  function get(dotted, dflt) {
    var v = String(dotted).split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, api);
    return v === undefined ? dflt : v;
  }

  function assertVersion(check) {
    if (typeof ctx.assertVersion === 'function' && !ctx.assertVersion(String(check))) {
      throw new Error('版本条件不满足：' + check);
    }
    return true;
  }

  var cdcp = {
    PROTOCOL: 'cdcp-js-1',
    plugin: {
      id: plugin.ns, ns: plugin.ns, name: plugin.name,
      version: plugin.version, uniqueVersion: plugin.uniqueVersion,
    },
    /* 注册 */
    hook: hook,
    tool: tool,
    api_route: api_route,
    ui: ui,
    run: flush,
    flush: flush,
    /* 调用 */
    call: call,
    get: get,
    require: assertVersion,
    /* 日志：走宿主日志面板 */
    log: {
      info: function () { return api.log && api.log.info.apply(api.log, arguments); },
      warn: function () { return api.log && api.log.warn.apply(api.log, arguments); },
      error: function () { return api.log && api.log.error.apply(api.log, arguments); },
      debug: function () { return api.log && api.log.debug && api.log.debug.apply(api.log, arguments); },
    },
    /* 原始宿主桥（需要动态取方法时用） */
    host: api,
    ns: ns,
  };

  /* 常用命名空间直接挂上，写起来短一点 */
  ['kv', 'config', 'net', 'fs', 'util', 'ai', 'ctx', 'store', 'messages', 'convs', 'groups',
    'cache', 'platform', 'tools', 'hooks', 'events', 'cpl', 'pluginApi',
    'chat', 'runs', 'tokens', 'prompts', 'models', 'plugins', 'settings', 'attachments', 'backup', 'schedule'].forEach(function (name) {
    if (!api[name]) return;
    Object.defineProperty(cdcp, name === 'pluginApi' ? 'plugin_box' : name, {
      get: function () { return ns(name); },
      enumerable: true,
    });
  });

  return cdcp;
};
`;

/**
 * cdcp 的类型声明，供 .ts 插件与编辑器使用。
 * 落盘位置 <dataDir>/cpl/jsruntime/cdcp/index.d.ts，package.json 里用 "types" 指过去。
 */
const CDCP_JS_DTS = [
  '/* cdcp 类型声明（宿主生成，勿手改）',
  ' *',
  ' *   import cdcp from "cdcp";               // 需要 esModuleInterop: true',
  ' *   import type { Cdcp, HookCtx } from "cdcp";',
  ' *   const cdcp: Cdcp = require("cdcp");    // 不想用 import 时',
  ' */',
  'declare namespace cdcp {',
  '  interface PluginInfo { id: string; ns: string; name: string; version: string; uniqueVersion: string }',
  '  type Dict<T = any> = Record<string, T>;',
  '  interface HookCtx extends Dict { content?: string; systemPrompt?: string }',
  '  interface HookOpts { id?: string; before?: string | string[]; after?: string | string[] }',
  '  type HookHandler = (ctx: HookCtx) => any | Promise<any>;',
  '  interface ToolOptions { description?: string; parameters?: Dict }',
  '  type ToolHandler = (args: Dict) => any | Promise<any>;',
  '  interface ToolSpec extends ToolOptions { name: string; fn?: ToolHandler; handler?: ToolHandler }',
  '  interface ApiSpec { id: string; description?: string; fn?: Function; handler?: Function }',
  '  interface Logger {',
  '    info(...a: any[]): void;',
  '    warn(...a: any[]): void;',
  '    error(...a: any[]): void;',
  '    debug(...a: any[]): void;',
  '  }',
  '  interface Cdcp {',
  '    readonly PROTOCOL: string;',
  '    readonly plugin: PluginInfo;',
  '    readonly host: any;',
  '    hook(name: string, fn: HookHandler, opts?: HookOpts): HookHandler;',
  '    tool(name: string, fn: ToolHandler): ToolHandler;',
  '    tool(name: string, description: string, fn: ToolHandler): ToolHandler;',
  '    tool(name: string, options: ToolOptions, fn: ToolHandler): ToolHandler;',
  '    tool(spec: ToolSpec): ToolHandler;',
  '    api_route(id: string, fn: (...args: any[]) => any, description?: string): (...args: any[]) => any;',
  '    api_route(spec: ApiSpec): Function;',
  '    ui(slot: string, id: string, opts?: Dict): any;',
  '    run(): void;',
  '    flush(): void;',
  '    call(method: string, ...args: any[]): any;',
  '    get<T = any>(dotted: string, dflt?: T): T;',
  '    require(check: string): true;',
  '    ns(name: string): any;',
  '    readonly log: Logger;',
  '    readonly kv: any;',
  '    readonly config: any;',
  '    readonly net: any;',
  '    readonly fs: any;',
  '    readonly util: any;',
  '    readonly ai: any;',
  '    readonly ctx: any;',
  '    readonly store: any;',
  '    readonly messages: any;',
  '    readonly convs: any;',
  '    readonly groups: any;',
  '    readonly cache: any;',
  '    readonly platform: any;',
  '    readonly tools: any;',
  '    readonly hooks: any;',
  '    readonly events: any;',
  '    readonly cpl: any;',
  '    readonly plugin_box: any;',
  '    readonly chat: any;',
  '    readonly runs: any;',
  '    readonly tokens: any;',
  '    readonly prompts: any;',
  '    readonly models: any;',
  '    readonly plugins: any;',
  '    readonly settings: any;',
  '    readonly attachments: any;',
  '    readonly backup: any;',
  '    readonly schedule: any;',
  '  }',
  '}',
  'declare const cdcp: cdcp.Cdcp;',
  'export = cdcp;',
  '',
].join('\n');

/** 把运行时写到 <dataDir>/cpl/jsruntime/，内容没变不动盘 */
function ensureJsRuntime(dataDir, log) {
  const dir = path.join(dataDir, 'cpl', 'jsruntime');
  const files = new Map([
    ['cdcp/package.json', JSON.stringify({ name: 'cdcp', version: '1.17.0', main: 'index.js', types: 'index.d.ts', private: true }, null, 2) + '\n'],
    ['cdcp/index.js', CDCP_JS_SOURCE],
    ['cdcp/index.d.ts', CDCP_JS_DTS],
    ['README.md', '# cdcp（js / ts）\n\n宿主生成的插件运行时。插件里写 `const cdcp = require(\'cdcp\')` 或 `import cdcp from \'cdcp\'` 即可，不要直接引用这里的路径。\n\n写 .ts 插件时，把 `cdcp/index.d.ts` 加进 tsconfig 的 `paths`，或直接 `/// <reference path="..." />`，编辑器就有补全。\n'],
  ]);
  const stamp = path.join(dir, 'VERSION');
  const fingerprint = RUNTIME_REV + '|' + [...files].map(([rel, src]) => rel + ':' + src.length).sort().join(',');
  let now = '';
  try { now = fs.readFileSync(stamp, 'utf8').trim(); } catch { /* 首次 */ }
  if (now !== fingerprint) {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, src] of files) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, src, 'utf8');
    }
    fs.writeFileSync(stamp, fingerprint, 'utf8');
    if (log) log('js 运行时已更新（cdcp ' + RUNTIME_REV + '）');
  }
  return { dir, entry: path.join(dir, 'cdcp', 'index.js') };
}

/**
 * 编译 cdcp 工厂并绑定当前插件。
 * 直接用源码字符串编译，避免 sandbox 里再绕一次文件系统；
 * 文件版本只是给用户看/读的。
 */
function createJsCdcp(ctx) {
  const m = { exports: {} };
  const fn = new Function('module', 'exports', 'require', CDCP_JS_SOURCE);
  fn(m, m.exports, (name) => {
    throw new Error(`cdcp 内部不该 require('${name}')`);
  });
  return m.exports(ctx);
}

module.exports = { ensureJsRuntime, createJsCdcp, CDCP_JS_SOURCE, CDCP_JS_DTS, RUNTIME_REV };
