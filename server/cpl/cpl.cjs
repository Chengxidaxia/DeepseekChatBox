'use strict';
/**
 * CPL —— ChatBox Plugin Loader
 *
 * 职责：
 *   - 插件安装 / 卸载 / 启用 / 禁用 / 热重载（zip 或目录）
 *   - 依赖解析与加载拓扑排序（requires / loadAfter / loadBefore / conflicts）
 *   - json 方法 → hook 注册；js → vm 沙箱；py → 子进程
 *   - hook 分发（按 before/after 拓扑，可 patch 上下文）
 *   - 事件总线、KV、配置、UI 声明、日志环形缓冲
 *   - 云端模式：按用户隔离 + 只允许 json
 *
 * 安全边界（不夸大）：
 *   vm 能挡住"手滑写坏全局"，挡不住"故意逃逸"。插件是本地可信代码。
 *   真正的隔离靠：启用开关 + 权限声明 + 云端只允许 json。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
// 品牌开关（与 public/js/brand.js 同步）：决定内置插件图标走空白占位还是原素材
const { ASSET_URL_DIR } = require('../brand.cjs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { Registry } = require('./registry.cjs');
const { parsePackage } = require('./package.cjs');
const { readZip, toFileMap } = require('./zip.cjs');
const { createApiBridge } = require('./api.cjs');
const { PyWorker, probePython, ensureRuntime } = require('./pyruntime.cjs');
const { createJsCdcp, ensureJsRuntime } = require('./jsruntime.cjs');
const { transpileTs, esmToCjs, isTsPath, isTsDecl } = require('./tsruntime.cjs');
const { LangWorker, probeLang, LANGS } = require('./langs.cjs');
const { HOOK_MAP, API_MAP, HOOK_SPECS, API_SPECS, JSON_HOOKS, JSON_APIS } = require('./catalog.cjs');
const { parseId, tryParseId, tryParseRef, matchVersion, RESERVED_NS } = require('./ids.cjs');

const CPL_VERSION = globalThis.__DS_CB_VERSION__
  || (() => { try { return require('../../package.json').version; } catch { return '0.0.0'; } })();

/**
 * 唯一版本号（uniqueVersion）：unsigned long long，随应用版本单调递增。
 * 规则：MAJOR 1 位 + MINOR 3 位 + PATCH 2 位，逐段补零后拼接（主版本不补零）：
 *   1.16.3 → 1 016 03 → 101603、1.16.4 → 101604、1.17.0 → 101700、2.0.0 → 200000
 * 每段上限 MAJOR 0..9、MINOR 0..999、PATCH 0..99；
 * 依赖条件里写 `@>=1.16.3`（3 段式）或 `@>=101603`（数字）等价，比较一律走 BigInt。
 * 写进 package.json 的 `uniqueVersion` 由 scripts/gen-unique-version.mjs 生成，
 * 发版时 release.py 自动调用，运行时也用同一函数兜底，避免忘记改。
 */
function uniqueVersionOf(version) {
  return require('./ids.cjs').uniqueVersionOf(version);
}
const DEFAULT_HOOK_TIMEOUT = 5000;
const DEFAULT_SCRIPT_TIMEOUT = 10000;
const BREAKER_THRESHOLD = 5;
const BREAKER_COOLDOWN = 60000;
const LOG_LIMIT = 500;
const UI_LIMIT = 200;

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

function rrmdir(p) { if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); }

function readJsonFile(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function writeJsonFile(p, v) {
  ensureDir(path.dirname(p));
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, p);
}

function withTimeout(promise, ms, label) {
  if (!ms) return promise;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} 超时（>${ms}ms）`)), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/** args 里的 "{{a.b}}" 从 ctx 取值 */
function resolveArgs(args, ctx) {
  const one = (v) => {
    if (typeof v === 'string') {
      const m = v.match(/^\{\{\s*([\w.$]+)\s*\}\}$/);
      if (m) return m[1].split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
      return v.replace(/\{\{\s*([\w.$]+)\s*\}\}/g, (_, p) => {
        const val = p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
        return val === undefined || val === null ? '' : String(val);
      });
    }
    if (Array.isArray(v)) return v.map(one);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, vv] of Object.entries(v)) o[k] = one(vv);
      return o;
    }
    return v;
  };
  return Array.isArray(args) ? args.map(one) : one(args);
}

/**
 * @param {{
 *   dataDir: string,
 *   host?: object,
 *   log?: Function,
 *   version?: string,
 *   mode?: 'local'|'cloud',
 *   allowScripts?: boolean,
 *   scopeKey?: string,
 *   getPythonPath?: Function,   // () => string，从设置里读 Python 解释器路径（可热改）
 *   pythonPath?: string,        // 固定路径（getPythonPath 缺失时用）
 * }} opts
 */
function createCpl(opts = {}) {
  const dataDir = opts.dataDir;
  if (!dataDir) throw new Error('createCpl 需要 dataDir');
  const host = opts.host || {};
  const baseLog = opts.log || console.log;
  const mode = opts.mode || 'local';
  const allowScripts = opts.allowScripts !== false;
  const scopeKey = String(opts.scopeKey || '');
  const version = opts.version || CPL_VERSION;
  /* 唯一版本号：显式传入优先（便携版从 package.json 注入），否则由 version 派生 */
  const uniqueVersion = String(opts.uniqueVersion || uniqueVersionOf(version));

  const cplDir = path.join(dataDir, 'cpl');
  const pluginsDir = path.join(cplDir, 'plugins');
  const builtinDir = path.join(cplDir, 'builtin-state');
  ensureDir(pluginsDir);
  ensureDir(builtinDir);

  const registry = new Registry({ log: (...a) => baseLog('[cpl]', ...a) });
  const plugins = new Map();          // ns -> runtime
  const builtins = new Map();         // ns -> { modulePath, meta }
  const events = new Map();           // name -> fn[]
  const uiExt = [];                   // 声明式 UI 扩展
  const logs = [];                    // 环形日志
  const breakers = new Map();         // fullId -> { count, until }
  const kvCache = new Map();          // ns -> Map
  const cfgCache = new Map();         // ns -> Map

  const emitHooksEnabled = new Set(); // 已注册 emit 的 hookId 缓存（性能）

  function logLine(level, plugin, args) {
    const text = args.map((a) => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    const rec = { at: Date.now(), level, plugin, text: text.slice(0, 4000) };
    logs.push(rec);
    if (logs.length > LOG_LIMIT) logs.shift();
    if (level === 'error' || level === 'warn') baseLog(`[cpl:${plugin}] ${text}`);
    return rec;
  }

  /* ---------------------------- KV / 配置缓存 ---------------------------- */

  function _kvCacheFor(ns, file) {
    if (kvCache.has(ns)) return kvCache.get(ns);
    const m = new Map(Object.entries(readJsonFile(file, {})));
    kvCache.set(ns, m);
    // 延迟落盘，合并高频写
    let timer = null;
    const flush = () => {
      timer = null;
      try { writeJsonFile(file, Object.fromEntries(m)); }
      catch (e) { logLine('error', ns, ['KV 写盘失败：' + e.message]); }
    };
    const orig = m.set.bind(m);
    const origDel = m.delete.bind(m);
    m.set = (k, v) => { const r = orig(k, v); if (!timer) timer = setTimeout(flush, 300); return r; };
    m.delete = (k) => { const r = origDel(k); if (!timer) timer = setTimeout(flush, 300); return r; };
    m.flushNow = () => { if (timer) { clearTimeout(timer); flush(); } };
    return m;
  }

  function _cfgCacheFor(ns, file, schema) {
    if (cfgCache.has(ns)) return cfgCache.get(ns);
    const defaults = {};
    if (schema && typeof schema === 'object') {
      for (const [k, v] of Object.entries(schema)) {
        defaults[k] = v && typeof v === 'object' && 'default' in v ? v.default : v;
      }
    }
    const m = new Map(Object.entries({ ...defaults, ...readJsonFile(file, {}) }));
    cfgCache.set(ns, m);
    let timer = null;
    const flush = () => {
      timer = null;
      try { writeJsonFile(file, Object.fromEntries(m)); }
      catch (e) { logLine('error', ns, ['配置写盘失败：' + e.message]); }
    };
    const orig = m.set.bind(m);
    m.set = (k, v) => { const r = orig(k, v); if (!timer) timer = setTimeout(flush, 300); return r; };
    return m;
  }

  /* ------------------------------- 事件总线 ------------------------------- */

  function on(name, fn) {
    if (typeof fn !== 'function') return () => {};
    const list = events.get(name) || [];
    list.push(fn);
    events.set(name, list);
    return () => off(name, fn);
  }
  function off(name, fn) {
    const list = events.get(name) || [];
    const i = list.indexOf(fn);
    if (i !== -1) list.splice(i, 1);
    return i !== -1;
  }
  function emitEvent(name, payload) {
    const list = (events.get(name) || []).slice();
    for (const fn of list) { try { fn(payload); } catch (e) { logLine('error', name, [e.message]); } }
    // 插件自定义事件也允许 cpl:ns:name 形式被 hook 消费
    return list.length;
  }

  /* -------------------------------- hook -------------------------------- */

  function breakerOk(fullId) {
    const b = breakers.get(fullId);
    if (!b) return true;
    if (b.until && Date.now() < b.until) return false;
    if (b.until && Date.now() >= b.until) { breakers.delete(fullId); return true; }
    return true;
  }
  function breakerFail(fullId, err) {
    const b = breakers.get(fullId) || { count: 0, until: 0 };
    b.count++;
    if (b.count >= BREAKER_THRESHOLD) {
      b.until = Date.now() + BREAKER_COOLDOWN;
      b.count = 0;
      logLine('warn', fullId, [`连续失败 ${BREAKER_THRESHOLD} 次，熔断 60s：${err.message}`]);
    }
    breakers.set(fullId, b);
  }

  /**
   * 触发一个 hook。处理器按 before/after 拓扑顺序执行；
   * 可改写型 hook 的返回值会合并进 ctx（返回 {patch:{...}} 或直接返回对象）。
   *
   * 外层可以再套 mixin（target: 'hook:<id>'）：mixin 的 replace 能整段接管这个点，
   * around 能包裹「全部普通 hook 的顺序执行」，head/return 能改进出 ctx。
   * 这就是「插件自行接管流程」的入口 —— 宿主不再独占某个点的处理权。
   */
  async function emit(hookId, ctx = {}, meta = {}) {
    const spec = HOOK_MAP.get(hookId);
    const list = registry.orderedHooks(hookId);
    const chain = registry.mixinsFor(`hook:${hookId}`);
    if (!list.length && !chain.length) return ctx;

    /* 内层核心：所有普通 hook 按顺序 patch */
    const core = async (cur) => {
      let c = cur && typeof cur === 'object' ? cur : {};
      for (const h of list) {
        if (!breakerOk(h.fullId)) continue;
        try {
          const res = await withTimeout(h.handler(c), h.timeout || DEFAULT_HOOK_TIMEOUT, `${h.fullId}@${hookId}`);
          if (res && typeof res === 'object') {
            const patch = res.patch && typeof res.patch === 'object' ? res.patch : (spec?.patch ? res : null);
            if (patch) c = { ...c, ...patch };
          }
        } catch (e) {
          breakerFail(h.fullId, e);
          logLine('error', h.plugin, [`hook ${hookId} (${h.fullId}) 失败：${e.message}`]);
        }
      }
      return c;
    };

    if (!chain.length) return core(ctx);
    let fn = core;
    for (let i = chain.length - 1; i >= 0; i--) fn = wrapMixinLayer(chain[i], fn, { ...meta, hook: hookId, actualTarget: `hook:${hookId}` }, 'hook');
    const out = await fn(ctx && typeof ctx === 'object' ? ctx : {});
    return out && typeof out === 'object' && !Array.isArray(out) ? out : ctx;
  }

  function registerHookFor(ns, spec) {
    if (!spec || !spec.hook) throw new Error('hooks.register 需要 hook');
    return registry.registerHook({
      ns, id: spec.id || spec.hook,
      hook: spec.hook,
      handler: spec.handler,
      plugin: ns,
      before: spec.before, after: spec.after, order: spec.order,
    });
  }

  function unregisterHookFor(ns, hookId) {
    const list = registry.hooks.get(hookId) || [];
    const kept = list.filter((h) => h.ns !== ns);
    registry.hooks.set(hookId, kept);
    registry._dirty = true;
    return list.length - kept.length;
  }

  /* --------------------------- 工具插桩（mixin） --------------------------- */

  /**
   * 注册一条插桩（Forge / Fabric 式 mixin 的 CPL 版）。
   * target 解析成具体工具（支持 `ns:id` 与 `ns@>=1.2.0:id`），解析不到直接抛，
   * 不允许「注册成功但其实没挂上」这种静默失效。
   */
  /**
   * 注册一条插桩（Forge / Fabric 式 mixin 的 CPL 版）。
   * target 支持三类：
   *   - `hook:<hookId>`：挂在宿主的流程点上，replace 可完全接管该点的后续处理
   *   - `*`：通配，对所有工具调用与所有 hook 生效（审计 / 限流这类横切逻辑）
   *   - 其余按工具解析（`ns:id`、`ns@>=1.2.0:id`、内置工具裸名）
   * 解析不到直接抛，不允许「注册成功但其实没挂上」这种静默失效。
   */
  function registerMixinFor(ns, spec) {
    if (!spec || !spec.target) throw new Error('mixins.register 需要 target');
    const raw = String(spec.target).trim();
    let target = raw;
    let kind = 'tool';
    let hookId = null;
    if (raw === '*') {
      kind = 'all';
    } else if (raw.startsWith('hook:')) {
      hookId = raw.slice(5).trim();
      if (!HOOK_MAP.has(hookId)) throw new Error(`mixin 目标 hook 不存在：${hookId}`);
      kind = 'hook';
      target = `hook:${hookId}`;
    } else {
      const { tool, reason } = registry.resolveTool(raw, { selfNs: ns });
      if (!tool) throw new Error(`mixin 目标不存在：${raw}${reason ? `（${reason}）` : ''}`);
      target = tool.fullId;
    }
    if (typeof spec.handler !== 'function') throw new Error('mixins.register 需要 handler 函数');
    const at = String(spec.at || 'head').toLowerCase();
    const r = registry.registerMixin({
      ns,
      id: spec.id || `${hookId || target}@${at}`,
      target,
      kind,
      hookId,
      at,
      handler: spec.handler,
      plugin: ns,
      priority: spec.priority,
      order: spec.order,
      timeout: spec.timeout,
    });
    if (!r.ok) throw new Error(r.reason);
    logLine('info', ns, [`mixin ${r.fullId}@${r.at} → ${target}${kind === 'hook' ? '（流程点）' : ''}`]);
    return r;
  }

  function unregisterMixinsFor(ns, id, target) {
    return registry.unregisterMixin(ns, id, target);
  }

  /**
   * 工具入参归一：OpenAI 的 `function.arguments` 是 JSON **字符串**，
   * 而工具 handler 全都按 `args.xxx` 取字段。这里统一解析成对象，
   * 否则字符串进到 handler 里 `args.query` 恒为 undefined，
   * 表现为「参数明明传了却报缺少 xxx 参数」。
   */
  function normalizeCallArgs(a) {
    if (a && typeof a === 'object' && !Array.isArray(a)) return a;
    if (typeof a !== 'string') return {};
    const s = a.trim();
    if (!s) return {};
    try {
      let v = JSON.parse(s);
      // 模型偶尔把整个参数再包一层字符串（"\"{...}\""）：解到对象为止，最多多解一层
      if (typeof v === 'string' && v.trim().startsWith('{')) {
        try { v = JSON.parse(v); } catch { /* 保持原值 */ }
      }
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }

  /** 工具返回值归一成 {ok,text} 口径；顺手认 `{ result: ... }` 这种简写 */
  function normalizeToolOut(out) {
    if (out && typeof out === 'object' && !Array.isArray(out)) {
      if (out.result !== undefined && out.ok === undefined && out.text === undefined) return normalizeToolOut(out.result);
      return out;
    }
    return { ok: true, text: String(out ?? '') };
  }

  /**
   * 洋葱执行：priority 高的在外层，同 priority 按 order，再按注册序。
   * 每层抛错只熔断它自己并放行内层 —— 插件写坏不能把工具调用整体带崩。
   */
  async function invokeWithMixins(entry, args, meta) {
    const list = registry.mixinsFor(entry.fullId);
    const core = async (a) => withTimeout(
      entry.handler(a || {}, meta),
      entry.timeout || 120000,
      `tool:${entry.display || entry.id}`,
    );
    if (!list.length) return core(args);
    let fn = core;
    for (let i = list.length - 1; i >= 0; i--) fn = wrapMixinLayer(list[i], fn, { ...meta, actualTarget: entry.fullId });
    return fn(args);
  }

  /**
   * 包一层 mixin。mode='tool' 时结果按工具返回值归一化（可包成 {ok,text}）；
   * mode='hook' 时结果就是新的 ctx 对象，不做归一化 —— hook 的返回必须是 ctx。
   */
  /**
   * 包一层 mixin。
   *
   * 两种模式的区别只在 handler 收到的 ctx：
   *   - tool：ctx = { at, target, mixinTarget, args, meta, result?, proceed? }
   *   - hook：ctx **就是流程 ctx 本身**（引用传递，直接改字段就生效），
   *           额外信息放在 ctx.__mixin = { at, target, registered, proceed, result }
   * 这样 hook 上的 head 才能真正改掉宿主即将使用的 ctx。
   */
  function wrapMixinLayer(m, inner, callMeta, mode = 'tool') {
    const isHook = mode === 'hook';
    const realTarget = callMeta.actualTarget || m.target;
    /* 插件常写 { ...ctx } 返回，会把内部标记一起复制出来，出栈前统一摘掉 */
    const strip = (out) => {
      if (out && typeof out === 'object' && !Array.isArray(out)) delete out.__mixin;
      return out;
    };
    const norm = isHook
      ? (out) => (out && typeof out === 'object' && !Array.isArray(out) ? strip(out) : undefined)
      : (out) => strip(normalizeToolOut(out));

    const call = async (args, extra = {}) => {
      let ctx;
      if (isHook) {
        ctx = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
        ctx.__mixin = {
          at: m.at, target: realTarget, registered: m.target,
          proceed: extra.proceed, result: extra.result,
        };
      } else {
        ctx = { at: m.at, target: realTarget, mixinTarget: m.target, args, meta: callMeta, ...extra };
        ctx.__mixin = { at: m.at, target: realTarget, registered: m.target, proceed: extra.proceed, result: extra.result };
      }
      try {
        return await withTimeout(
          Promise.resolve().then(() => m.handler(ctx)),
          m.timeout || 15000,
          `mixin:${m.fullId}`,
        );
      } finally {
        if (isHook) delete ctx.__mixin;
      }
    };

    const guard = async (run, fallback) => {
      if (!breakerOk(m.fullId)) return fallback();
      try { return await run(); }
      catch (e) {
        breakerFail(m.fullId, e);
        logLine('error', m.plugin, [`mixin ${m.fullId}@${m.at} 失败，已跳过：${e.message}`]);
        return fallback();
      }
    };

    /* 工具：{args} 或直接返回对象都算新参数；hook：返回值就是新 ctx */
    const nextArgs = (args, out) => {
      if (!out || typeof out !== 'object' || Array.isArray(out)) return args;
      if (isHook) return out;
      const next = out.args && typeof out.args === 'object' && !Array.isArray(out.args) ? out.args : null;
      return next || args;
    };

    switch (m.at) {
      case 'replace':
        return async (args) => guard(async () => {
          const out = await call(args, { proceed: (a) => inner(a === undefined ? args : a) });
          return norm(out);
        }, () => inner(args));
      case 'around':
        return async (args) => guard(async () => {
          const out = await call(args, { proceed: (a) => inner(a === undefined ? args : a) });
          return out === undefined ? inner(args) : norm(out);
        }, () => inner(args));
      case 'return':
        return async (args) => {
          const result = await inner(args);
          return guard(async () => {
            const out = await call(args, { result });
            return out === undefined ? result : norm(out);
          }, () => result);
        };
      case 'args':
        return async (args) => guard(async () => {
          const out = await call(args);
          return inner(nextArgs(args, out));
        }, () => inner(args));
      case 'head':
      default:
        return async (args) => guard(async () => {
          const out = await call(args);
          if (!isHook && out && typeof out === 'object' && out.cancel) {
            return out.result !== undefined
              ? norm(out.result)
              : { ok: false, text: `mixin ${m.fullId} 取消了调用但没给 result` };
          }
          return inner(nextArgs(args, out));
        }, () => inner(args));
    }
  }

  /* ------------------------------ 工具调用 ------------------------------ */

  async function callTool(name, args, meta = {}) {
    const depth = Number(meta.depth) || 0;
    if (depth > 8) return { ok: false, text: '工具调用嵌套过深（>8 层），已中止' };
    // selfNs：插件内 `tools.call('foo')` 省略命名空间时先找自己；
    // 带版本条件的 `ns@>=13520:foo` 也在这里解析（resolveTool 内部走 ids.cjs）
    const { tool: entry, reason } = registry.resolveTool(name, { selfNs: meta.selfNs || meta.caller });
    if (!entry) return { ok: false, text: reason || `未知工具：${name}` };
    const inner = { ...meta, depth: depth + 1 };
    const plainArgs = normalizeCallArgs(args);
    const before = await emit('tool.before_call', { name, args: plainArgs, tool: entry, caller: meta.caller }, inner);
    let useArgs = before.args !== undefined ? normalizeCallArgs(before.args) : plainArgs;
    const started = Date.now();
    let out;
    try {
      out = await invokeWithMixins(entry, useArgs || {}, meta);
      if (!out || typeof out !== 'object') out = { ok: true, text: String(out ?? '') };
    } catch (e) {
      out = { ok: false, text: `工具 ${name} 执行失败：${e.message}` };
      await emit('tool.error', { name, args: useArgs, error: e }, inner);
    }
    out.elapsedMs = Date.now() - started;
    const after = await emit('tool.after_call', { name, args: useArgs, result: out, tool: entry }, inner);
    return after.result || out;
  }

  /* --------------------------- 插件加载：json --------------------------- */

  function bindJsonMethods(rt) {
    const { meta, methods } = rt;
    for (const m of methods) {
      for (const [i, act] of m.actions.entries()) {
        const handler = async (ctx) => {
          const args = resolveArgs(act.args, ctx || {});
          // 约定事件：json 插件改写上下文的出口
          if (act.event === 'ctx.set' || act.event === 'context.set') {
            const v = Array.isArray(args) ? args[0] : args;
            return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
          }
          if (act.eventKind === 'api') {
            const fn = resolveApiPath(rt.api, act.event);
            if (typeof fn !== 'function') {
              logLine('warn', meta.ns, [`event 不是可调用的 API：${act.event}`]);
              return null;
            }
            const out = await fn(...(Array.isArray(args) ? args : [args]));
            return { result: out };
          }
          if (act.eventKind === 'hook') {
            return await emit(act.event, { ...ctx, args, from: meta.ns });
          }
          emitEvent(`${meta.ns}:${act.event}`, args);
          return null;
        };
        const r = registry.registerHook({
          ns: meta.ns,
          id: `${m.id}#${i}`,
          hook: act.type,
          handler,
          plugin: meta.ns,
          before: m.before, after: m.after,
          order: Number(m.order) || 0,
        });
        if (!r.ok) logLine('warn', meta.ns, [`方法 ${m.id} 注册失败：${r.reason}`]);
      }
    }
  }

  function resolveApiPath(bridge, dotted) {
    return String(dotted).split('.').reduce((o, k) => (o == null ? undefined : o[k]), bridge);
  }

  /* ---------------------------- 插件加载：js / ts ---------------------------- */

  const SANDBOX_MODULES = ['crypto', 'path', 'url', 'querystring', 'buffer', 'util', 'zlib'];

  /**
   * 插件内的模块加载器。
   * 支持三种 spec：
   *   - 相对路径 `./lib/util`、`../shared/x.js`：只允许落在插件目录内，自动补 .ts/.js/.json
   *   - 内置白名单 `node:crypto` 等
   *   - `cdcp`：返回绑定当前插件的 cdcp 实例
   * TS 文件在这里现转译，和入口脚本走同一条路。
   */
  function createModuleLoader(rt, getCtx, getFile) {
    const root = path.resolve(rt.dir);
    const cache = rt.moduleCache || (rt.moduleCache = new Map());

    const inside = (abs) => {
      const rel = path.relative(root, abs);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    };

    const resolveSpec = (fromFile, spec) => {
      const base = path.resolve(path.dirname(fromFile), spec);
      const tries = [];
      const ext = path.extname(base).toLowerCase();
      if (ext) {
        tries.push(base);
        // TS 工程里常写 './util.js'，但源文件是 util.ts
        if (['.js', '.mjs', '.cjs'].includes(ext)) {
          const stem = base.slice(0, -ext.length);
          tries.push(stem + '.ts', stem + '.mts', stem + '.cts');
        }
      } else {
        for (const e of ['.ts', '.js', '.cjs', '.mjs', '.json']) tries.push(base + e);
        for (const e of ['.ts', '.js', '.cjs', '.mjs']) tries.push(path.join(base, 'index' + e));
      }
      for (const p of tries) {
        if (!inside(p)) continue;
        try { if (fs.statSync(p).isFile()) return p; } catch { /* 不存在就试下一个 */ }
      }
      return null;
    };

    const makeRequire = (fromFile) => (spec) => {
      const name = String(spec || '');
      if (name === 'cdcp') return rt.cdcpLib || (rt.cdcpLib = buildCdcp(rt));
      if (name.startsWith('.') || path.isAbsolute(name)) {
        const abs = resolveSpec(fromFile, name);
        if (!abs) throw new Error(`找不到模块 '${name}'（从 ${path.relative(root, fromFile)} 引用）`);
        return loadModule(abs);
      }
      const bare = name.startsWith('node:') ? name.slice(5) : name;
      if (SANDBOX_MODULES.includes(bare)) return require(bare);
      throw new Error(`插件沙箱不提供 require('${name}')，请用插件 API（cdcp.kv / cdcp.net …）`);
    };

    const loadModule = (abs) => {
      const hit = cache.get(abs);
      if (hit) return hit.exports;
      const rel = path.relative(root, abs);
      if (isTsDecl(rel)) throw new Error(`不能 require 类型声明文件：${rel}`);

      const src = fs.readFileSync(abs, 'utf8');
      const module = { exports: {}, id: abs, filename: abs, loaded: false };
      cache.set(abs, module);

      try {
        if (abs.toLowerCase().endsWith('.json')) {
          module.exports = JSON.parse(src);
          module.loaded = true;
          return module.exports;
        }
        const code = isTsPath(abs) ? transpileTs(src, rel) : src;
        const wrapped = `(function (exports, require, module, __filename, __dirname) {\n"use strict";\n${code}\n})`;
        const fn = new vm.Script(wrapped, { filename: `${rt.meta.ns}/${rel}` }).runInContext(getCtx());
        fn.call(module.exports, module.exports, makeRequire(abs), module, abs, path.dirname(abs));
        module.loaded = true;
        return module.exports;
      } catch (e) {
        cache.delete(abs);
        throw new Error(`${rel} 加载失败：${e.message}`);
      }
    };

    return makeRequire;
  }

  /** 绑定当前插件的 cdcp 实例（js / ts 共用） */
  function buildCdcp(rt) {
    const { meta } = rt;
    const bag = rt.cdcpBag || (rt.cdcpBag = { hooks: [], tools: [], apis: [], ui: [] });
    return createJsCdcp({
      api: rt.api,
      plugin: { ns: meta.ns, name: meta.name, version: meta.version, uniqueVersion: meta.uniqueVersion },
      assertVersion: (check) => {
        const p = tryParseId(String(check), { selfNs: meta.ns });
        return Boolean(p) && matchVersion(p, meta);
      },
      register: (b) => registerCdcpBag(rt, b),
    });
  }

  function makeSandbox(rt) {
    const { meta } = rt;
    const cdcp = rt.api;
    rt.cdcpBag = rt.cdcpBag || { hooks: [], tools: [], apis: [], ui: [] };

    let ctx = null;
    let currentFile = path.join(path.resolve(rt.dir), 'scripts', '__entry__.js');
    const requireFrom = createModuleLoader(rt, () => ctx, () => currentFile);

    const sandbox = {
      cdcp,
      console: {
        log: (...a) => logLine('info', meta.ns, a),
        warn: (...a) => logLine('warn', meta.ns, a),
        error: (...a) => logLine('error', meta.ns, a),
        info: (...a) => logLine('info', meta.ns, a),
        debug: (...a) => logLine('debug', meta.ns, a),
      },
      module: { exports: {} },
      exports: {},
      require: (mod) => requireFrom(currentFile)(mod),
      /* ESM default 互操作：`import x from 'm'` 转成 require 后走这里 */
      __cpl_default: (m) => (m && m.__esModule ? m.default : m),
      __cpl_import: (mod) => requireFrom(currentFile)(mod),
      setTimeout, clearTimeout, setInterval, clearInterval,
      Buffer, URL, URLSearchParams, TextEncoder, TextDecoder,
      process: { platform: process.platform, arch: process.arch, version: process.version, env: {} },
      __plugin: { ns: meta.ns, version: meta.uniqueVersion },
    };
    sandbox.globalThis = sandbox;
    ctx = vm.createContext(sandbox, { name: `cpl:${meta.ns}` });
    /* 当前执行的脚本，require('./x') 以它为基准解析 */
    rt.setScriptFile = (p) => { currentFile = path.resolve(rt.dir, p); };
    return ctx;
  }

  /** 把 cdcp 交出的注册项登记进注册表（js/ts 在进程内，handler 直接是函数）
   *  cdcp 侧按游标增量交出，所以这里不需要再去重。 */
  function registerCdcpBag(rt, incoming) {
    const { meta } = rt;
    const bag = incoming || rt.cdcpBag;
    if (!bag) return;

    for (const h of bag.hooks) {
      if (!h || !h.hook) continue;
      const hookId = h.id || h.hook;
      const r = registry.registerHook({
        ns: meta.ns, id: hookId, hook: h.hook, plugin: meta.ns,
        before: h.before, after: h.after,
        handler: async (ctx) => {
          const out = await withTimeout(
            Promise.resolve(h.fn(safeCtx(ctx))),
            DEFAULT_SCRIPT_TIMEOUT, `hook ${hookId}`,
          );
          return out && typeof out === 'object' ? out : null;
        },
      });
      if (!r || r.ok === false) logLine('warn', meta.ns, [`hook ${hookId} 注册失败：${r && r.reason}`]);
    }

    for (const t of bag.tools) {
      if (!t || !t.name) continue;
      const r = registry.registerTool({
        ns: meta.ns,
        id: t.name,
        def: {
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: t.parameters || { type: 'object', properties: {}, additionalProperties: false },
          },
        },
        handler: async (args) => asToolResult(await withTimeout(
          Promise.resolve(t.fn(args || {})), DEFAULT_SCRIPT_TIMEOUT, `工具 ${t.name}`,
        )),
        plugin: meta.ns,
        version: meta.version,
        uniqueVersion: meta.uniqueVersion,
      });
      if (!r || r.ok === false) logLine('warn', meta.ns, [`工具 ${t.name} 注册失败：${r && r.reason}`]);
    }

    for (const a of bag.apis) {
      if (!a || !a.id) continue;
      registry.registerApi({
        ns: meta.ns, id: a.id, plugin: meta.ns,
        description: a.description || '',
        version: meta.version, uniqueVersion: meta.uniqueVersion,
        fn: (...args) => a.fn(...args),
      });
    }

    for (const u of bag.ui) {
      if (!u || !u.slot) continue;
      pushUi({ ...u, plugin: meta.ns });
    }
  }

  async function runJsScripts(rt) {
    const { scripts, meta } = rt;
    try { ensureJsRuntime(dataDir, (m) => logLine('info', 'js', [m])); }
    catch (e) { logLine('warn', meta.ns, ['js 运行时落盘失败：' + e.message]); }
    const ctx = makeSandbox(rt);
    for (const s of scripts) {
      rt.setScriptFile(s.path);
      const isTs = s.lang === 'ts' || isTsPath(s.path);
      let code;
      try {
        code = isTs ? transpileTs(s.code, `${meta.ns}/${s.path}`) : String(s.code || '');
      } catch (e) {
        throw new Error(e.message);
      }

      const compile = (src) => new vm.Script(`(function(){ "use strict";\n${src}\n})()`, { filename: `${meta.ns}/${s.path}` });
      let script;
      try {
        script = compile(code);
      } catch (e) {
        /* .js 里写了 ESM 语法：不强行要求改写法，就地转一次 CJS 再编译 */
        if (!isTs && /Cannot use import statement|Unexpected token 'export/.test(e.message)) {
          code = esmToCjs(code, `${meta.ns}/${s.path}`);
          try {
            script = compile(code);
          } catch (e2) {
            throw new Error(`${s.path} 语法错误：${e2.message}`);
          }
        } else {
          throw new Error(`${s.path} 语法错误：${e.message}`);
        }
      }

      let ret;
      try {
        ret = script.runInContext(ctx, { timeout: DEFAULT_SCRIPT_TIMEOUT });
      } catch (e) {
        throw new Error(`${s.path} 执行失败：${e.message}`);
      }
      // module.exports = function(api) 形式：立即调用
      const exp = ctx.module.exports;
      if (typeof exp === 'function') {
        try { await withTimeout(exp(rt.api, rt.hostFacade), DEFAULT_SCRIPT_TIMEOUT, `${s.path} 初始化`); }
        catch (e) { throw new Error(`${s.path} 初始化失败：${e.message}`); }
      } else if (typeof ret === 'function') {
        try { await withTimeout(ret(rt.api, rt.hostFacade), DEFAULT_SCRIPT_TIMEOUT, `${s.path} 初始化`); }
        catch (e) { throw new Error(`${s.path} 初始化失败：${e.message}`); }
      }
      // 每个脚本独立 module 作用域
      ctx.module.exports = {};
      ctx.exports = ctx.module.exports;
    }
    // cdcp.run() 是推荐写法；忘了调也在这里兜一次（增量交出，不会重复登记）
    if (rt.cdcpLib) {
      try { rt.cdcpLib.run(); } catch (e) { logLine('warn', meta.ns, ['cdcp.run 兜底失败：' + e.message]); }
    }
  }

  /* ---------------------------- 插件加载：py ---------------------------- */

  const pyWorkers = new Map();   // ns -> PyWorker（长驻子进程）
  /** 脚本运行时回报的列表可能是 null / {}（Lua 空 table 编码成对象），统一成数组 */
  const arr = (v) => (Array.isArray(v) ? v : []);
  /** 脚本里有 cdcp 模块的导入语句就走 cdcp 双向协议，否则按一次性脚本处理 */
  const CDCP_IMPORT_RE = /(^|\n)[ \t]*(?:import[ \t]+cdcp\b|from[ \t]+cdcp(?:\.|[ \t]+import))/;

  function configuredPython() {
    try {
      if (typeof opts.getPythonPath === 'function') return String(opts.getPythonPath() || '').trim();
    } catch { /* 设置读失败当作没配 */ }
    return String(opts.pythonPath || '').trim();
  }

  let pyProbe = null;
  /**
   * 探测并缓存解释器。配置变了或缓存超过 60s 会重新探测：
   * 用户在设置里改了路径，不用重启服务就该生效。
   */
  function findPython(force = false) {
    const conf = configuredPython();
    const now = Date.now();
    if (!force && pyProbe && pyProbe.confirmed === conf && now - pyProbe.at < 60000) return pyProbe.info;
    const info = probePython(conf);
    const fp = info.ok ? info.path : 'ERR:' + (info.error || '');
    const changed = !pyProbe || pyProbe.fp !== fp;
    pyProbe = { at: now, confirmed: conf, info, fp };
    if (changed) {
      if (info.ok) logLine('info', 'python', [`解释器 ${info.path}（${info.version}）· ${conf ? '来自设置' : '自动探测'}`]);
      else logLine('warn', 'python', [`不可用：${info.error}${conf ? `（设置的路径：${conf}）` : ''}`]);
    }
    return info;
  }

  function bridgeValue(rt, dotted) {
    return String(dotted).split('.').reduce((o, k) => (o == null ? undefined : o[k]), rt.api);
  }

  /** 插件 API 的返回值可能含函数/循环引用，py 侧只认 JSON，这里先过一遍 */
  function jsonSafe(v) {
    if (v === undefined) return null;
    try { return JSON.parse(JSON.stringify(v)); } catch { return null; }
  }

  /** py → 宿主：按 rd 走 rt.api，权限仍由 api.cjs 校验 */
  async function bridgeCall(rt, method, args) {
    const a = Array.isArray(args) ? args : [];
    const m = String(method || '');
    if (m === '__get') return jsonSafe(bridgeValue(rt, String(a[0] || '')));
    if (m === '__require') {
      const parsed = tryParseId(String(a[0] || ''), { selfNs: rt.meta.ns });
      return Boolean(parsed) && matchVersion(parsed, rt.meta);
    }
    const fn = bridgeValue(rt, m);
    if (typeof fn !== 'function') throw new Error(`未知 API：${m}（用 cpl.catalog() 查可用列表）`);
    return jsonSafe(await fn(...a));
  }

  function asToolResult(r) {
    if (r && typeof r === 'object' && 'ok' in r) return r;
    if (r && typeof r === 'object') return { ok: true, text: JSON.stringify(r), data: r };
    return { ok: true, text: String(r ?? '') };
  }

  async function runPyScripts(rt) {
    const { scripts, meta } = rt;
    const py = scripts.filter((s) => s.lang === 'py');
    if (!py.length) return;

    const cdcpScripts = py.filter((s) => CDCP_IMPORT_RE.test(String(s.code || '')));
    const legacy = py.filter((s) => !CDCP_IMPORT_RE.test(String(s.code || '')));
    if (legacy.length) await runPyScriptsLegacy(rt, legacy);
    if (!cdcpScripts.length) return;

    const info = findPython();
    if (!info.ok) {
      throw new Error(`找不到可用的 python：${info.error || '未配置'}（在「设置 → 通用 → Python 解释器」里指定路径）`);
    }

    const worker = new PyWorker({
      bin: info.path || info.bin,
      dataDir,
      pluginDir: rt.dir,
      scripts: cdcpScripts.map((s) => s.path),
      meta,
      callBridge: (m, a) => bridgeCall(rt, m, a),
      log: (level, text) => logLine(level, meta.ns, [text]),
    });
    worker.start();

    let ready;
    try {
      ready = await worker.ready;
    } catch (e) {
      worker.kill();
      logLine('error', meta.ns, [e.message]);
      throw new Error(`python 插件初始化失败：${String(e.message).split('\n')[0]}`);
    }
    pyWorkers.set(meta.ns, worker);

    for (const spec of ready.hooks || []) {
      if (!spec || !spec.hook) continue;
      const hookId = spec.id || spec.hook;
      const r = registry.registerHook({
        ns: meta.ns, id: hookId, hook: spec.hook, plugin: meta.ns,
        before: spec.before, after: spec.after,
        handler: async (ctx) => {
          const res = await worker.request('hook', {
            name: hookId, hook: spec.hook, ctx: safeCtx(ctx),
          }, DEFAULT_HOOK_TIMEOUT);
          return res && typeof res === 'object' ? res : null;
        },
      });
      if (!r || r.ok === false) logLine('warn', meta.ns, [`hook ${hookId} 注册失败：${r && r.reason}`]);
    }

    for (const t of arr(ready.tools)) {
      if (!t || !t.name) continue;
      const r = registry.registerTool({
        ns: meta.ns, id: t.name,
        def: {
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: t.parameters || { type: 'object', properties: {}, additionalProperties: false },
          },
        },
        handler: async (args) => asToolResult(await worker.request('tool', { name: t.name, args: args || {} })),
        plugin: meta.ns,
        version: meta.version,
        uniqueVersion: meta.uniqueVersion,
      });
      if (!r || r.ok === false) logLine('warn', meta.ns, [`工具 ${t.name} 注册失败：${r && r.reason}`]);
    }

    for (const a of arr(ready.apis)) {
      if (!a || !a.id) continue;
      registry.registerApi({
        ns: meta.ns, id: a.id, plugin: meta.ns,
        description: a.description || '',
        version: meta.version, uniqueVersion: meta.uniqueVersion,
        fn: async (...args) => worker.request('api', { name: a.id, args }),
      });
    }

    for (const u of arr(ready.ui)) {
      if (!u || !u.slot) continue;
      pushUi({ ...u, plugin: meta.ns });
    }

    logLine('info', meta.ns, [
      `python 插件已就绪（${ready.hooks?.length || 0} hook / ${ready.tools?.length || 0} 工具`
      + `${ready.apis?.length ? ` / ${ready.apis.length} API` : ''}）· ${info.version}`,
    ]);
  }

  /** 老式 py 脚本：每次调用 spawn 一次，脚本自己读 stdin 一个 JSON、吐一个 JSON。 */
  async function runPyScriptsLegacy(rt, scripts) {
    const { meta } = rt;
    const info = findPython();
    if (!info.ok) {
      throw new Error(`找不到可用的 python：${info.error || '未配置'}（在「设置 → 通用 → Python 解释器」里指定路径）`);
    }
    const pyBin = info.path || info.bin;
    ensureRuntime(dataDir, (m) => logLine('info', 'python', [m]));

    for (const s of scripts) {
      const scriptPath = path.join(rt.dir, s.path);
      const payload = JSON.stringify({
        plugin: { id: meta.ns, name: meta.name, uniqueVersion: meta.uniqueVersion },
        phase: 'init',
        hooks: HOOK_SPECS.map((h) => h[0]),
        apis: API_SPECS.map((a) => a[0]),
      });
      const out = await runPythonOnce(pyBin, scriptPath, payload, rt.dir);
      if (out.error) throw new Error(`${s.path} 执行失败：${out.error}`);
      if (Array.isArray(out.hooks)) {
        for (const spec of out.hooks) {
          if (!spec || !spec.hook) continue;
          registry.registerHook({
            ns: meta.ns,
            id: spec.id || spec.hook,
            hook: spec.hook,
            plugin: meta.ns,
            before: spec.before, after: spec.after,
            handler: async (ctx) => {
              const res = await runPythonOnce(pyBin, scriptPath, JSON.stringify({
                plugin: { id: meta.ns, uniqueVersion: meta.uniqueVersion },
                phase: 'hook', hook: spec.hook, ctx: safeCtx(ctx),
              }), rt.dir);
              if (res.error) throw new Error(res.error);
              return res.patch || null;
            },
          });
        }
      }
      if (Array.isArray(out.tools)) {
        for (const t of out.tools) {
          if (!t || !t.name) continue;
          registry.registerTool({
            ns: meta.ns, id: t.name,
            def: { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {}, additionalProperties: false } } },
            handler: async (args) => {
              const res = await runPythonOnce(pyBin, scriptPath, JSON.stringify({
                plugin: { id: meta.ns, uniqueVersion: meta.uniqueVersion },
                phase: 'tool', name: t.name, args,
              }), rt.dir);
              return res.error ? { ok: false, text: res.error } : (res.result || { ok: true, text: '' });
            },
            plugin: meta.ns,
            uniqueVersion: meta.uniqueVersion,
          });
        }
      }
    }
  }

  /* ------------------------ 插件加载：lua / ruby ------------------------ */

  const langWorkers = new Map(); // ns -> Map(lang -> LangWorker)

  /** 配置里指定的解释器路径（空 = 自动探测候选命令） */
  function configuredLangPath(lang) {
    try {
      if (typeof opts.getLangPath === 'function') return String(opts.getLangPath(lang) || '').trim();
    } catch { /* 读设置失败当作没配 */ }
    return '';
  }

  /** scripts/ 根下的入口脚本；一个都没有时退化为全部（兼容老布局） */
  function entryScripts(rt, lang) {
    const all = rt.scripts.filter((s) => s.lang === lang);
    const entries = all.filter((s) => s.entry !== false);
    return entries.length ? entries : all;
  }

  async function runLangScripts(rt, lang, scripts) {
    const { meta } = rt;
    const spec = LANGS[lang];
    if (!spec) throw new Error(`未知脚本语言：${lang}`);

    const info = probeLang(lang, configuredLangPath(lang));
    if (!info.ok) {
      throw new Error(`找不到可用的 ${spec.label}：${info.error || '未安装'}（装好后加入 PATH，或在设置里指定解释器路径）`);
    }

    const worker = new LangWorker({
      lang,
      bin: info.path || info.bin,
      dataDir,
      pluginDir: rt.dir,
      scripts: scripts.map((s) => s.path),
      meta,
      callBridge: (m, a) => bridgeCall(rt, m, a),
      log: (level, text) => logLine(level, meta.ns, [text]),
    });
    worker.start();

    let ready;
    try {
      ready = await worker.ready;
    } catch (e) {
      worker.kill();
      logLine('error', meta.ns, [e.message]);
      throw new Error(`${spec.label} 插件初始化失败：${String(e.message).split('\n')[0]}`);
    }

    let byNs = langWorkers.get(meta.ns);
    if (!byNs) langWorkers.set(meta.ns, (byNs = new Map()));
    byNs.set(lang, worker);

    for (const h of arr(ready.hooks)) {
      if (!h || !h.hook) continue;
      const hookId = h.id || h.hook;
      const r = registry.registerHook({
        ns: meta.ns, id: hookId, hook: h.hook, plugin: meta.ns,
        before: h.before, after: h.after,
        handler: async (ctx) => {
          const res = await worker.request('hook', { name: hookId, hook: h.hook, ctx: safeCtx(ctx) }, DEFAULT_HOOK_TIMEOUT);
          return res && typeof res === 'object' ? res : null;
        },
      });
      if (!r || r.ok === false) logLine('warn', meta.ns, [`hook ${hookId} 注册失败：${r && r.reason}`]);
    }

    for (const t of arr(ready.tools)) {
      if (!t || !t.name) continue;
      const r = registry.registerTool({
        ns: meta.ns, id: t.name,
        def: {
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: t.parameters || { type: 'object', properties: {}, additionalProperties: false },
          },
        },
        handler: async (args) => asToolResult(await worker.request('tool', { name: t.name, args: args || {} })),
        plugin: meta.ns,
        version: meta.version,
        uniqueVersion: meta.uniqueVersion,
      });
      if (!r || r.ok === false) logLine('warn', meta.ns, [`工具 ${t.name} 注册失败：${r && r.reason}`]);
    }

    for (const a of arr(ready.apis)) {
      if (!a || !a.id) continue;
      registry.registerApi({
        ns: meta.ns, id: a.id, plugin: meta.ns,
        description: a.description || '',
        version: meta.version, uniqueVersion: meta.uniqueVersion,
        fn: async (...args) => worker.request('api', { name: a.id, args }),
      });
    }

    for (const u of arr(ready.ui)) {
      if (!u || !u.slot) continue;
      pushUi({ ...u, plugin: meta.ns });
    }

    logLine('info', meta.ns, [
      `${spec.label} 插件已就绪（${arr(ready.hooks).length} hook / ${arr(ready.tools).length} 工具`
      + `${arr(ready.apis).length ? ` / ${arr(ready.apis).length} API` : ''}）· ${info.version}`,
    ]);
  }

  function killLangWorkers(ns) {
    const byNs = langWorkers.get(ns);
    if (!byNs) return;
    for (const [, w] of byNs) { try { w.kill(); } catch { /* ignore */ } }
    langWorkers.delete(ns);
  }

  function safeCtx(ctx) {
    try { return JSON.parse(JSON.stringify(ctx, (k, v) => (typeof v === 'function' ? undefined : v))); }
    catch { return {}; }
  }

  function runPythonOnce(bin, scriptPath, payload, cwd) {
    return new Promise((resolve) => {
      const child = spawn(bin, [scriptPath], { cwd, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
      let out = '';
      let err = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ error: 'py 脚本超时' }); }, DEFAULT_SCRIPT_TIMEOUT);
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ error: e.message }); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 && !out.trim()) return resolve({ error: (err || `退出码 ${code}`).slice(0, 1000) });
        const line = out.trim().split('\n').filter(Boolean).pop() || '{}';
        try { resolve(JSON.parse(line)); }
        catch { resolve({ error: `py 输出不是 JSON：${line.slice(0, 200)}` }); }
      });
      try { child.stdin.write(payload); child.stdin.end(); } catch {}
    });
  }

  /* ------------------------------ 依赖排序 ------------------------------ */

  /** unsigned long long 比较（uniqueVersion 统一是字符串，直接相减会掉精度） */
  function cmpUll(a, b) {
    try {
      const x = BigInt(String(a ?? 0));
      const y = BigInt(String(b ?? 0));
      return x < y ? -1 : x > y ? 1 : 0;
    } catch { return String(a ?? '').localeCompare(String(b ?? '')); }
  }

  /**
   * 依赖校验 + 拓扑排序。
   *
   * @param {Array} list 全部已装插件，**必须包含被禁用的那些**：
   *   前置被禁用时要能报出「前置 X 已被禁用」，而不是当成没装（以前就是后者，提示误导）。
   *   是否真的加载由调用方按 rt.enabled 决定。
   * @returns {{order:Array, blocked:Map<string,string>, problems:string[]}}
   *   blocked: ns → 不该加载的原因；会沿 requires 传递（前置不可用，依赖它的也不可用）。
   */
  /** 版本描述：日志/错误提示里同时给出语义版本与唯一版本号 */
  function verText(meta) {
    const parts = [];
    if (meta && meta.version) parts.push(`v${meta.version}`);
    if (meta && meta.uniqueVersion) parts.push(`#${meta.uniqueVersion}`);
    return parts.join(' ') || '未标注版本';
  }

  function resolveOrder(list) {    const byNs = new Map(list.map((p) => [p.meta.ns, p]));
    const edges = new Map(list.map((p) => [p.meta.ns, new Set()]));
    const indeg = new Map(list.map((p) => [p.meta.ns, 0]));
    const problems = [];
    const blocked = new Map();

    const addEdge = (from, to) => {
      if (from === to || !edges.has(from) || !edges.has(to)) return;
      if (edges.get(from).has(to)) return;
      edges.get(from).add(to);
      indeg.set(to, indeg.get(to) + 1);
    };

    for (const p of list) {
      const me = p.meta.ns;
      for (const ref of p.meta.requires || []) {
        const r = tryParseRef(ref);
        if (!r) {
          problems.push(`${me}: requires 无法解析 ${ref}`);
          blocked.set(me, `前置声明无法解析：${ref}`);
          continue;
        }
        const dep = byNs.get(r.ns);
        if (!dep) {
          problems.push(`${me}: 缺少前置插件 ${r.ns}`);
          blocked.set(me, `缺少前置插件 ${r.ns}`);
          continue;
        }
        if (!matchVersion(r, dep.meta)) {
          problems.push(`${me}: 前置 ${r.ns} 版本不满足 ${r.range?.text}（当前 ${verText(dep.meta)}）`);
          blocked.set(me, `前置 ${r.ns} 版本不满足 ${r.range?.text}（当前 ${verText(dep.meta)}）`);
          continue;
        }
        if (!dep.enabled) {
          problems.push(`${me}: 前置 ${r.ns} 已被禁用`);
          blocked.set(me, `前置 ${r.ns} 已被禁用`);
        }
        addEdge(r.ns, me);
      }
      // loadAfter / loadBefore 只是顺序偏好：对方不在就不加边，不算错误
      for (const ref of p.meta.loadAfter || []) {
        const r = tryParseRef(ref);
        if (r && byNs.has(r.ns)) addEdge(r.ns, me);
      }
      for (const ref of p.meta.loadBefore || []) {
        const r = tryParseRef(ref);
        if (r && byNs.has(r.ns)) addEdge(me, r.ns);
      }
    }

    // conflicts 检查
    for (const p of list) {
      for (const ref of p.meta.conflicts || []) {
        const r = tryParseRef(ref);
        if (r && byNs.has(r.ns)) problems.push(`${p.meta.ns}: 与 ${r.ns} 声明冲突`);
      }
    }

    const ready = list.filter((p) => indeg.get(p.meta.ns) === 0)
      .sort((a, b) => cmpUll(a.meta.uniqueVersion, b.meta.uniqueVersion) || a.meta.ns.localeCompare(b.meta.ns));
    const out = [];
    while (ready.length) {
      const cur = ready.shift();
      out.push(cur);
      for (const to of edges.get(cur.meta.ns)) {
        indeg.set(to, indeg.get(to) - 1);
        if (indeg.get(to) === 0) {
          const node = list.find((p) => p.meta.ns === to);
          if (node) { ready.push(node); ready.sort((a, b) => a.meta.ns.localeCompare(b.meta.ns)); }
        }
      }
    }
    if (out.length !== list.length) {
      const cyc = list.filter((p) => !out.includes(p)).map((p) => p.meta.ns);
      problems.push(`循环依赖：${cyc.join(' → ')}`);
      // 环里的每一个都不许加载，否则就是在用没准备好的对方
      for (const ns of cyc) blocked.set(ns, `循环依赖：${cyc.join(' → ')}`);
      out.push(...list.filter((p) => !out.includes(p)));
    }

    // 传递阻塞：A 依赖 B，B 不可用 → A 也不可用
    let changed = true;
    while (changed) {
      changed = false;
      for (const p of list) {
        const me = p.meta.ns;
        if (blocked.has(me)) continue;
        for (const ref of p.meta.requires || []) {
          const r = tryParseRef(ref);
          if (r && blocked.has(r.ns)) {
            blocked.set(me, `前置 ${r.ns} 不可用（${blocked.get(r.ns)}）`);
            changed = true;
            break;
          }
        }
      }
    }

    return { order: out, blocked, problems };
  }

  /* ------------------------------ 插件生命周期 ------------------------------ */

  async function loadPlugin(rt) {
    const { meta } = rt;
    await emit('cpl.before_load', { plugin: meta });
    rt.api = createApiBridge({ cpl: api, plugin: rt });
    rt.hostFacade = { log: rt.api.log, util: rt.api.util };
    /* 重新加载要重放全部注册，所以实例与模块缓存都必须是新的 */
    rt.cdcpLib = null;
    rt.moduleCache = new Map();

    if (rt.methods.length) bindJsonMethods(rt);
    if (rt.scripts.length) {
      if (!allowScripts) throw new Error('当前模式不允许运行 js/ts/py 插件（云端仅支持 json 插件）');
      let js = rt.scripts.filter((s) => s.lang === 'js' || s.lang === 'ts');
      /* 只有 scripts/ 根下的是入口；一个入口都没有时才退化为全部执行（兼容老插件布局） */
      const entries = js.filter((s) => s.entry !== false);
      if (entries.length) js = entries;
      const py = rt.scripts.filter((s) => s.lang === 'py');
      if (js.length) await runJsScripts(rt);
      if (py.length) await runPyScripts(rt);
      const lua = entryScripts(rt, 'lua');
      if (lua.length) await runLangScripts(rt, 'lua', lua);
      const rb = entryScripts(rt, 'ruby');
      if (rb.length) await runLangScripts(rt, 'ruby', rb);
    }

    rt.status = 'enabled';
    rt.enabled = true;
    rt.error = null;
    rt.loadedAt = Date.now();
    /* data.json 里声明的 mixins：handler 写本插件 API 名，宿主代挂 */
    if (Array.isArray(meta.mixins) && meta.mixins.length) bindJsonMixins(rt);
    await emit('cpl.after_load', { plugin: meta });
    /* 内置插件没有 json 方法/脚本，走原来那句会显示「0 方法 / 0 脚本」，看着像没加载成功。
     * 对它们换成能说明真实状态的说法。 */
    if (meta.builtin) {
      const mine = registry.stats().byPlugin[meta.ns]?.tools || 0;
      const shown = meta.version || meta.uniqueVersion;
      logLine('info', meta.ns, [mine
        ? `内置插件已加载 v${shown}（${mine} 个工具在册）`
        : `内置插件已加载 v${shown}（运行时，不提供工具）`]);
    } else logLine('info', meta.ns, [`已加载 v${meta.version || meta.uniqueVersion}（${rt.methods.length} 方法 / ${rt.scripts.length} 脚本）`]);
  }

  /**
   * data.json 里声明的 mixins（JSON 插件没有代码，插桩体只能是本插件注册的 API）。
   * 每条：{ target, at, handler: 'apiId', id?, priority?, order?, timeout? }
   */
  function bindJsonMixins(rt) {
    const { meta } = rt;
    for (const [i, mx] of (meta.mixins || []).entries()) {
      const apiName = mx.handler || mx.api;
      if (!apiName) {
        logLine('warn', meta.ns, [`mixins[${i}] 没写 handler，跳过（JSON 插桩需要指定本插件 API）`]);
        continue;
      }
      /* 先查注册表（cdcp.apis.register 注册的都在这里），再回退 bridge 上的点路径。
         注意：bridge 上没有动态 API 属性，只查 resolveApiPath 会永远找不到 —— v1.18.4 的坑。 */
      const apiRef = String(apiName);
      const fullId = apiRef.includes(':') ? apiRef : `${meta.ns}:${apiRef}`;
      const registered = registry.apis.get(fullId);
      const fn = registered ? registered.fn : resolveApiPath(rt.api, apiRef);
      if (typeof fn !== 'function') {
        logLine('error', meta.ns, [`mixins[${i}] 的 handler 不是本插件 API：${apiName}（可用：cdcp.apis.register({ id: '${apiRef}' })）`]);
        continue;
      }
      try {
        registerMixinFor(meta.ns, {
          id: mx.id || `json-${i}`,
          target: mx.target,
          at: mx.at,
          priority: mx.priority,
          order: mx.order,
          timeout: mx.timeout,
          handler: (ctx) => fn(ctx),
        });
      } catch (e) {
        logLine('error', meta.ns, [`mixins[${i}] 注册失败：${e.message}`]);
      }
    }
  }

  function unloadPlugin(rt, opt = {}) {    const { meta } = rt;
    // python 子进程必须显式收掉：否则重载一次就多一个常驻进程
    const w = pyWorkers.get(meta.ns);
    if (w) {
      try { w.kill(); } catch { /* ignore */ }
      pyWorkers.delete(meta.ns);
    }
    killLangWorkers(meta.ns);
    registry.unregisterByPlugin(meta.ns);
    for (let i = uiExt.length - 1; i >= 0; i--) if (uiExt[i].plugin === meta.ns) uiExt.splice(i, 1);
    // keepEnabled：级联停止（前置被禁用）时用，用户并没想关掉这个插件，
    // 前置恢复后「全部重载」应该能把它自动拉回来
    if (opt.keepEnabled) return;
    rt.status = rt.enabled ? 'disabled' : 'installed';
    rt.enabled = false;
  }

  async function reloadAll() {
    // 重载前先回收所有 python 子进程，避免每次重载多一个常驻进程
    for (const [, w] of pyWorkers) { try { w.kill(); } catch { /* ignore */ } }
    pyWorkers.clear();
    for (const ns of [...langWorkers.keys()]) killLangWorkers(ns);
    // 清空用户插件注册（保留 builtin）
    for (const [k, t] of [...registry.tools]) if (!t.builtin) registry.tools.delete(k);
    for (const [k, list] of [...registry.hooks]) {
      registry.hooks.set(k, list.filter((h) => registry.tools.get(h.fullId)?.builtin || builtins.has(h.ns)));
    }
    for (const [k, a] of [...registry.apis]) if (!a.builtin) registry.apis.delete(k);
    for (const [k, u] of [...registry.ui]) if (!builtins.has(u.plugin)) registry.ui.delete(k);
    for (const [k, list] of [...registry.mixins]) {
      const kept = list.filter((m) => builtins.has(m.ns));
      if (kept.length) registry.mixins.set(k, kept);
      else registry.mixins.delete(k);
    }
    registry._sortedMixins.clear();
    registry._dirty = true;

    /* list 必须是「全部已装插件」。
     * 以前过滤成 enabledByDefault !== false || enabled 有两个后果：
     *   1) 界面上禁用的插件（enabledByDefault 默认就是 true）重启后又被加载 —— 条件恒真，
     *      等于「禁用」在重启后失效；
     *   2) 前置被禁用时 byNs 里根本找不到它，只能报「缺少前置插件」，提示误导。
     * 现在全部参与拓扑，加载与否只看 rt.enabled 和依赖是否可用。 */
    const all = [...plugins.values()];
    const { order, blocked, problems } = resolveOrder(all);
    for (const p of problems) logLine('warn', 'resolve', [p]);

    let loaded = 0;
    for (const rt of order) {
      if (!rt.enabled) { rt.status = 'disabled'; rt.error = null; continue; }
      const why = blocked.get(rt.meta.ns);
      if (why) {
        // 前置不可用就不加载：以前只 warn 一句照样 load，插件跑起来会在调前置 API 时崩
        rt.status = 'error';
        rt.error = '未加载：' + why;
        logLine('error', rt.meta.ns, [rt.error]);
        continue;
      }
      try {
        await loadPlugin(rt);
        loaded++;
      } catch (e) {
        rt.status = 'error';
        rt.error = e.message;
        /* 加载失败的堆栈对排查很关键（哪一行、哪个脚本），只记 message 等于没有信息 */
        logLine('error', rt.meta.ns, [e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : e.message]);
      }
    }
    return { loaded, blocked: blocked.size, problems };
  }

  /* -------------------------------- 安装 -------------------------------- */

  function pluginDirOf(ns) { return path.join(pluginsDir, ns); }

  function readInstalled(ns) {
    const dir = pluginDirOf(ns);
    const stateFile = path.join(dir, '_cpl-state.json');
    return readJsonFile(stateFile, null);
  }

  async function install(buffer, opt = {}) {
    if (mode === 'cloud' && !opt.allowScripts) {
      // 先解析再判断，给出明确原因
    }
    const entries = readZip(buffer);
    const fileMap = toFileMap(entries);
    const pkg = parsePackage(fileMap, { source: 'zip' });

    if (!allowScripts && pkg.scripts.length) {
      throw new Error(`云端专版只支持 json 插件：该包含有 ${pkg.scripts.length} 个 js/py 脚本`);
    }
    if (!allowScripts && opt.force !== true) {
      // json 插件仍可安装
    }

    const ns = pkg.meta.ns;
    const dir = pluginDirOf(ns);
    const prev = plugins.get(ns);

    // 升级：先卸载旧版注册
    if (prev) unloadPlugin(prev);

    rrmdir(dir);
    ensureDir(dir);
    for (const [rel, buf] of fileMap) {
      const target = path.join(dir, rel);
      const resolved = path.resolve(target);
      if (!resolved.startsWith(path.resolve(dir) + path.sep)) throw new Error(`非法路径：${rel}`);
      ensureDir(path.dirname(resolved));
      fs.writeFileSync(resolved, buf);
    }

    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const state = {
      ns,
      installedAt: Date.now(),
      updatedAt: prev ? Date.now() : null,
      hash,
      bytes: buffer.length,
      uniqueVersion: pkg.meta.uniqueVersion,
      enabled: opt.enabled !== false,
      prevVersion: prev ? prev.meta.uniqueVersion : null,
    };
    writeJsonFile(path.join(dir, '_cpl-state.json'), state);

    try { applyTraits(pkg.meta); } catch (e) { throw new Error(e.message); }
    const rt = buildRuntime(pkg, dir, state);
    plugins.set(ns, rt);

    if (state.enabled) {
      const why = unmetRequires(ns);
      if (why) {
        rt.status = 'error';
        rt.error = '未加载：' + why;
        logLine('error', ns, [rt.error]);
      } else {
        try { await loadPlugin(rt); }
        catch (e) { rt.status = 'error'; rt.error = e.message; logLine('error', ns, [e.message]); }
      }
    } else rt.status = 'disabled';

    await emit(prev ? 'cpl.upgrade' : 'cpl.install', { plugin: rt.meta, prevVersion: state.prevVersion });
    return publicPlugin(rt);
  }

  /**
   * 把 traits 声明的插件内容并进 meta（v1.18.0 起；v1.18.4 前这个功能叫 mixin）。
   * 合并的是「声明面」：permissions / requires / loadAfter / loadBefore / config。
   * 顺序要求：提供方必须已安装，且沿链递归、检测循环。
   * 注意：这是**安装期的一次性拷贝**，运行期不重算（提供方升级/禁用不会回溯）。
   */
  function applyTraits(meta) {
    const list = Array.isArray(meta.traits) ? meta.traits : [];
    if (!list.length) return meta;
    const seen = new Set([meta.ns]);
    const acc = { permissions: [], requires: [], loadAfter: [], loadBefore: [], config: {} };
    const walk = (refs) => {
      for (const ref of refs) {
        const p = tryParseRef(ref, { selfNs: meta.ns });
        if (!p) throw new Error(`traits 声明无法解析：${ref}`);
        if (seen.has(p.ns)) throw new Error(`traits 循环或重复：${p.ns}`);
        seen.add(p.ns);
        const dep = plugins.get(p.ns);
        if (!dep) throw new Error(`traits 依赖的插件未安装：${p.ns}`);
        if (p.range && !matchVersion(p, dep.meta)) throw new Error(`traits ${p.ns} 版本不满足 ${p.range.text}`);
        walk(dep.meta.traits || []);
        acc.permissions.push(...(dep.meta.permissions || []));
        acc.requires.push(...(dep.meta.requires || []));
        acc.loadAfter.push(dep.meta.ns, ...(dep.meta.loadAfter || []));
        acc.loadBefore.push(...(dep.meta.loadBefore || []));
        Object.assign(acc.config, dep.meta.config || {});
      }
    };
    walk(list);
    meta.permissions = [...new Set([...meta.permissions, ...acc.permissions])];
    meta.requires = [...new Set([...meta.requires, ...acc.requires])]
      .filter((r) => (tryParseRef(r, { selfNs: meta.ns }) || {}).ns !== meta.ns);
    meta.loadAfter = [...new Set([...meta.loadAfter, ...acc.loadAfter])]
      .filter((r) => (tryParseRef(r, { selfNs: meta.ns }) || {}).ns !== meta.ns);
    meta.loadBefore = [...new Set([...meta.loadBefore, ...acc.loadBefore])]
      .filter((r) => (tryParseRef(r, { selfNs: meta.ns }) || {}).ns !== meta.ns);
    meta.config = { ...acc.config, ...(meta.config || {}) };
    meta.traitsApplied = [...seen].filter((x) => x !== meta.ns);
    if (process.env.TRAIT_DEBUG || process.env.MIX_DEBUG) {
      console.error('TRAITDBG', meta.ns, JSON.stringify(acc.permissions), JSON.stringify(meta.permissions));
    }
    return meta;
  }

  function buildRuntime(pkg, dir, state) {
    return {
      meta: pkg.meta,
      methods: pkg.methods,
      scripts: allowScripts ? pkg.scripts : [],
      assets: pkg.assets,
      icon: pkg.icon,
      fileMap: pkg.fileMap,
      dir,
      state: state || {},
      enabled: state ? state.enabled !== false : true,
      status: 'installed',
      error: null,
      loadedAt: 0,
      stats: pkg.stats,
      api: null,
    };
  }

  /** 核心插件（宿主 cdcp / 内置工具 cdcptools / 加载器 cpl）：只能看，不能删、不能停 */
  function assertNotCore(ns, action) {
    const rt = plugins.get(ns);
    if (rt && (rt.meta.core || rt.meta.builtin)) {
      throw new Error(`核心插件 ${ns} 不能${action}（${rt.meta.name || ns}）`);
    }
    if (!rt && RESERVED_NS.has(ns)) throw new Error(`核心插件 ${ns} 不能${action}`);
  }

  function uninstall(ns) {
    assertNotCore(ns, '卸载');
    const rt = plugins.get(ns);
    if (rt) { unloadPlugin(rt); plugins.delete(ns); }
    rrmdir(pluginDirOf(ns));
    kvCache.delete(ns);
    cfgCache.delete(ns);
    return true;
  }

  /** 某个插件的 requires 是否都满足：存在 / 版本 / 处于启用态。返回 null 表示全部满足 */
  function unmetRequires(ns) {
    const rt = plugins.get(ns);
    if (!rt) return `插件不存在：${ns}`;
    for (const ref of rt.meta.requires || []) {
      const r = tryParseRef(ref);
      if (!r) return `前置声明无法解析：${ref}`;
      const dep = plugins.get(r.ns);
      if (!dep) return `缺少前置插件 ${r.ns}`;
      if (!matchVersion(r, dep.meta)) return `前置 ${r.ns} 版本不满足 ${r.range?.text}（当前 ${verText(dep.meta)}）`;
      if (!dep.enabled) return `前置 ${r.ns} 已被禁用，请先启用它`;
    }
    return null;
  }

  /** 直接或间接依赖 ns 的插件（沿 requires 传递），用于禁用时的级联停止 */
  function dependentsOf(ns) {
    const out = [];
    const seen = new Set();
    const visit = (target) => {
      for (const p of plugins.values()) {
        if (p.meta.ns === target || seen.has(p.meta.ns)) continue;
        const hit = (p.meta.requires || []).some((ref) => {
          const r = tryParseRef(ref);
          return r && r.ns === target;
        });
        if (hit) { seen.add(p.meta.ns); out.push(p); visit(p.meta.ns); }
      }
    };
    visit(ns);
    return out;
  }

  async function setEnabled(ns, on) {
    assertNotCore(ns, on ? '启用' : '禁用');
    const rt = plugins.get(ns);
    if (!rt) throw new Error(`插件不存在：${ns}`);
    // 启用前先看前置：否则会往 _cpl-state.json 写一个「已启用」但每次加载都失败的插件
    if (on) {
      const why = unmetRequires(ns);
      if (why) throw new Error(`无法启用：${why}`);
    }
    await emit(on ? 'cpl.before_enable' : 'cpl.before_disable', { plugin: rt.meta });
    const st = readInstalled(ns) || {};
    st.enabled = Boolean(on);
    writeJsonFile(path.join(pluginDirOf(ns), '_cpl-state.json'), st);
    rt.state = st;
    if (on) {
      try { await loadPlugin(rt); }
      catch (e) { rt.status = 'error'; rt.error = e.message; throw e; }
      await emit('cpl.after_enable', { plugin: rt.meta });
    } else {
      unloadPlugin(rt);
      /* 级联：依赖它的插件不能继续跑（否则调前置的 API 会报未知方法）。
       * 不改它们的启用状态，只停掉并写清原因 —— 前置重新启用后「全部重载」即可恢复。 */
      for (const dep of dependentsOf(ns)) {
        if (!dep.enabled) continue;
        unloadPlugin(dep, { keepEnabled: true });
        dep.status = 'error';
        dep.error = `前置 ${ns} 已被禁用，本插件已停止`;
        logLine('warn', dep.meta.ns, [dep.error]);
      }
      await emit('cpl.after_disable', { plugin: rt.meta });
    }
    return publicPlugin(rt);
  }

  function loadInstalled() {
    if (!fs.existsSync(pluginsDir)) return [];
    const list = [];
    for (const ns of fs.readdirSync(pluginsDir)) {
      const dir = pluginDirOf(ns);
      if (!fs.statSync(dir).isDirectory()) continue;
      const state = readInstalled(ns);
      if (!state) continue;
      try {
        const fileMap = new Map();
        const walk = (d, base) => {
          for (const d2 of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, d2.name);
            if (d2.isDirectory()) walk(full, base);
            else fileMap.set(path.relative(base, full).replace(/\\/g, '/'), fs.readFileSync(full));
          }
        };
        walk(dir, dir);
        fileMap.delete('_cpl-state.json');
        if (fileMap.has('_kv.json')) fileMap.delete('_kv.json');
        if (fileMap.has('_config.json')) fileMap.delete('_config.json');
        const pkg = parsePackage(fileMap, { source: 'zip' });
        applyTraits(pkg.meta);
        const rt = buildRuntime(pkg, dir, state);
        plugins.set(ns, rt);
        list.push(rt);
      } catch (e) {
        logLine('error', ns, ['读取已装插件失败：' + e.message]);
      }
    }
    return list;
  }

  /* ------------------------------ 内置插件 ------------------------------ */

  function makeBuiltinRuntime(spec) {
    const ns = spec.ns;
    const meta = {
      ns, name: spec.name || ns, uniqueVersion: String(spec.uniqueVersion || '1'),
      version: spec.version || '', description: spec.description || '',
      author: 'builtin', builtin: true,
      /* 权限必须是「这个插件真实调用到的 CPL 能力」，由 spec 自己声明；
       * 以前这里统一写死全部 11 项，导致 cdcp 这种空壳运行时也显示全套权限（虚标）。 */
      permissions: Array.isArray(spec.permissions) ? spec.permissions.slice() : [],
      requires: [], loadAfter: [], loadBefore: [], conflicts: [], keywords: [],
      ...(spec.meta || {}),
    };
    const rt = {
      meta, methods: [], scripts: [], assets: new Map(), icon: null, fileMap: new Map(),
      /* 内置插件没有 zip，图标由 spec.icon 指向 public/assets 下的文件；
       * 不在这里硬编码 ns→文件名映射，新增内置插件只要在 spec 里写 icon。 */
      iconUrl: spec.icon ? ASSET_URL_DIR + '/' + String(spec.icon).replace(/^\/+/, '') : null,
      dir: path.join(builtinDir, ns), enabled: true, status: 'enabled', error: null,
      loadedAt: Date.now(), stats: { methods: 0, scripts: 0, assets: 0, hooks: 0, langs: ['js'], builtin: true },
      api: null, builtin: spec.module, context: spec.context,
    };
    ensureDir(rt.dir);
    return rt;
  }

  /** 同步版：createTools() 在构造期就要把内置工具注册好，不能等 await */
  function registerBuiltinSync(spec) {
    const rt = makeBuiltinRuntime(spec);
    plugins.set(rt.meta.ns, rt);
    builtins.set(rt.meta.ns, spec);
    rt.api = createApiBridge({ cpl: api, plugin: rt });
    rt.hostFacade = { log: rt.api.log, util: rt.api.util, context: spec.context };
    try {
      const r = spec.module(rt.api, rt.hostFacade);
      if (r && typeof r.then === 'function') {
        r.catch((e) => { rt.status = 'error'; rt.error = e.message; logLine('error', rt.meta.ns, [e.message]); });
      }
    } catch (e) {
      rt.status = 'error';
      rt.error = e.message;
      logLine('error', rt.meta.ns, ['内置插件注册失败：' + e.message]);
    }
    if (rt.status === 'enabled') {
      logLine('info', rt.meta.ns, [`内置插件已注册（${rt.meta.permissions.length ? '权限：' + rt.meta.permissions.join(' / ') : '不调用扩展接口'}）`]);
    }
    return rt;
  }

  /**
   * 注册一个「虚拟插件」：用于云端无状态场景 —— 插件定义由前端每次带来，
   * 服务端不落盘、不跨请求保留。只接受 json 方法（scripts 会被忽略）。
   */
  function registerVirtualPlugin(pkg) {
    if (!pkg || !pkg.meta || !pkg.meta.ns) throw new Error('虚拟插件缺少 meta.ns');
    const meta = {
      permissions: ['kv', 'config', 'ui', 'log', 'events', 'hooks', 'store'],
      requires: [], loadAfter: [], loadBefore: [], conflicts: [], keywords: [],
      enabledByDefault: true,
      ...pkg.meta,
      builtin: false,
    };
    const rt = {
      meta,
      methods: Array.isArray(pkg.methods) ? pkg.methods : [],
      scripts: [],
      assets: new Map(),
      icon: null,
      fileMap: new Map(),
      dir: path.join(builtinDir, 'virtual-' + crypto.randomBytes(4).toString('hex')),
      enabled: true,
      status: 'enabled',
      error: null,
      loadedAt: Date.now(),
      stats: pkg.stats || { methods: (pkg.methods || []).length, scripts: 0, assets: 0, hooks: 0, langs: ['json'] },
      api: null,
    };
    ensureDir(rt.dir);
    plugins.set(meta.ns, rt);
    rt.api = createApiBridge({ cpl: api, plugin: rt });
    rt.hostFacade = { log: rt.api.log, util: rt.api.util };
    /* 重新加载要重放全部注册，所以实例与模块缓存都必须是新的 */
    rt.cdcpLib = null;
    rt.moduleCache = new Map();
    if (rt.methods.length) bindJsonMethods(rt);
    return rt;
  }

  /**
   * 注册一个内置插件。内置插件不受「只允许 json」限制，也不需要 zip。
   * @param {{ns:string, id:string, name:string, uniqueVersion:string|number, module:Function, meta?:object, context?:object}} spec
   */
  async function registerBuiltin(spec) {
    const rt = makeBuiltinRuntime(spec);
    plugins.set(rt.meta.ns, rt);
    builtins.set(rt.meta.ns, spec);
    rt.api = createApiBridge({ cpl: api, plugin: rt });
    rt.hostFacade = { log: rt.api.log, util: rt.api.util, context: spec.context };
    try {
      await spec.module(rt.api, rt.hostFacade);
      rt.status = 'enabled';
      logLine('info', rt.meta.ns, [`内置插件已注册：${registry.tools.size} 个工具`]);
    } catch (e) {
      rt.status = 'error';
      rt.error = e.message;
      logLine('error', rt.meta.ns, ['内置插件注册失败：' + e.message]);
    }
    return rt;
  }

  /* -------------------------------- 查询 -------------------------------- */

  function publicPlugin(rt) {
    return {
      id: rt.meta.ns,
      name: rt.meta.name,
      version: rt.meta.version,
      uniqueVersion: rt.meta.uniqueVersion,
      uniqueVersionDerived: Boolean(rt.meta.uniqueVersionDerived),
      description: rt.meta.description,
      author: rt.meta.author,
      homepage: rt.meta.homepage,
      license: rt.meta.license,
      keywords: rt.meta.keywords,
      permissions: rt.meta.permissions,
      requires: rt.meta.requires,
      loadAfter: rt.meta.loadAfter,
      loadBefore: rt.meta.loadBefore,
      conflicts: rt.meta.conflicts,
      config: rt.meta.config,
      /* traits：安装期抄来的声明面（v1.18.4 前叫 mixins） */
      traits: rt.meta.traits || [],
      traitsApplied: rt.meta.traitsApplied || [],
      /* mixins：本插件声明的插桩（对象数组），以及实际注册成功的条目 */
      mixins: rt.meta.mixins || [],
      mixinsRegistered: (registry.stats().byPlugin[rt.meta.ns] || {}).mixins || 0,
      builtin: Boolean(rt.meta.builtin),
      enabled: rt.enabled,
      status: rt.status,
      error: rt.error,
      loadedAt: rt.loadedAt,
      stats: rt.stats,
      /* 统一交出可直接用的图标地址：内置插件走 assets，第三方走 /api/cpl/icon/<ns>；
       * 前端不再自己判断 id 或维护映射表。 */
      iconUrl: rt.iconUrl || (rt.icon ? '/api/cpl/icon/' + encodeURIComponent(rt.meta.ns) : null),
      counts: registry.stats().byPlugin[rt.meta.ns] || { tools: 0, hooks: 0, apis: 0, ui: 0 },
    };
  }

  function listPlugins() {
    return [...plugins.values()]
      .map(publicPlugin)
      .sort((a, b) => (Number(b.builtin) - Number(a.builtin)) || a.id.localeCompare(b.id));
  }

  function getPlugin(ns) {
    const rt = plugins.get(ns);
    return rt ? publicPlugin(rt) : null;
  }

  /** 写插件配置项（UI 控件改值走这里）；有缓存就改缓存，没有直接落盘 */
  function setPluginConfig(ns, obj) {
    const rt = plugins.get(ns);
    if (!rt) return { ok: false, error: '插件不存在：' + ns };
    const pairs = Object.entries(obj || {});
    const m = cfgCache.get(ns);
    if (m) {
      for (const [k, v] of pairs) m.set(k, v);
      return { ok: true, config: Object.fromEntries(m) };
    }
    try {
      writeJsonFile(path.join(rt.dir, '_config.json'), Object.fromEntries(pairs));
      return { ok: true, config: Object.fromEntries(pairs) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /** 移除某插件注册的 UI（id 为空时清全部），返回条数 */
  function removeUi(ns, id) {
    let n = 0;
    for (let i = uiExt.length - 1; i >= 0; i--) {
      if (uiExt[i].plugin !== ns) continue;
      if (id && String(uiExt[i].id || '') !== id) continue;
      uiExt.splice(i, 1);
      n++;
    }
    return n;
  }

  function pushUi(ext) {
    uiExt.push({ ...ext, at: Date.now() });
    if (uiExt.length > UI_LIMIT) uiExt.shift();
    return ext;
  }

  function uiSnapshot() {
    return uiExt.slice();
  }

  function pluginLog(ns, level, args) { return logLine(level, ns, args); }

  function logsFor(ns, limit = 100) {
    const list = ns ? logs.filter((l) => l.plugin === ns) : logs;
    return list.slice(-limit);
  }

  function catalog() {
    return {
      hooks: HOOK_SPECS.map(([id, desc, patch, arg]) => ({ id, desc, patch, arg })),
      apis: API_SPECS.map(([id, desc, params]) => ({ id, desc, params })),
      jsonHooks: [...JSON_HOOKS],
      jsonApis: [...JSON_APIS],
      jsonLimits: { hooks: JSON_HOOKS.size, apis: JSON_APIS.size },
      fullLimits: { hooks: HOOK_SPECS.length, apis: API_SPECS.length },
    };
  }

  const api = {
    version,
    uniqueVersion,
    mode,
    scopeKey,
    dataDir,
    cplDir,
    pluginsDir,
    registry,
    host,
    allowScripts,
    // 生命周期
    loadInstalled, reloadAll, install, uninstall, setEnabled, registerBuiltin, registerBuiltinSync, registerVirtualPlugin,
    // 分发
    emit, emitEvent, on, off, registerHookFor, unregisterHookFor, callTool,
    registerMixinFor, unregisterMixinsFor,
    unmetRequires, dependentsOf,
    pushUi, uiExtensions: uiSnapshot, removeUi, setPluginConfig,
    // 查询
    listPlugins, getPlugin, uiSnapshot, pushUi, pluginLog, logsFor, catalog,
    /** 当前生效的 python 解释器（含探测结果）；设置里改了路径会重新探测 */
    pythonStatus: () => {
      const info = findPython(true);
      return { ...info, configured: configuredPython(), workers: [...pyWorkers.keys()] };
    },
    langStatus: () => {
      const workers = [];
      for (const [ns, byLang] of langWorkers) for (const [lang] of byLang) workers.push({ ns, lang });
      return { workers };
    },
    // 内部缓存访问（api.cjs 用）
    _kvCacheFor, _cfgCacheFor,
    get logs() { return logs.slice(); },
    get plugins() { return plugins; },
  };

  /* 加载器自身也作为「内置插件」出现在插件列表里：
   * 只读展示（不可禁用 / 不可卸载），命名空间 cpl 是保留的。 */
  const SELF_SPEC = {
    ns: 'cpl',
    name: 'CPL 加载器',
    uniqueVersion,
    version,
    description: '扩展加载器本体：ID 体系（namespace@版本条件:方法名）、注册表与冲突仲裁、hook 分发、js / py 沙箱、插件生命周期。',
    /* 加载器就是这 11 项能力的实现方，对它来说全量声明是真实的 */
    permissions: ['tools', 'hooks', 'kv', 'config', 'ui', 'log', 'events', 'net', 'ai', 'store', 'fs'],
    icon: 'plugin-cpl.png',
    meta: { core: true },
    module: () => {},
  };

  // 启动时把已装插件读进内存（真正加载由 loadInstalled + reloadAll 决定）
  api.boot = async () => {
    loadInstalled();
    if (!plugins.has(SELF_SPEC.ns)) {
      try { registerBuiltinSync(SELF_SPEC); }
      catch (e) { logLine('warn', SELF_SPEC.ns, ['加载器自身条目注册失败：' + e.message]); }
    }
    return reloadAll();
  };

  return api;
}

module.exports = { createCpl, CPL_VERSION, uniqueVersionOf, withTimeout, resolveArgs };
