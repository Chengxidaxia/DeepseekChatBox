'use strict';
/**
 * CPL 能力桥：把 117 个 API 真正实现出来
 *
 * 所有能力都通过 ctx 拿到宿主：store / registry / kv / 插件目录 / AI 通道。
 * 宿主没有的能力一律显式报错，不返回假成功。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { tryParseId } = require('./ids.cjs');
const { TOOL_NAME_SEP } = require('./registry.cjs');
const { HOOK_SPECS, API_SPECS } = require('./catalog.cjs');

const HOOK_INDEX = HOOK_SPECS.map(([id, desc]) => ({ id, desc }));
const API_INDEX = API_SPECS.map(([id, desc, params]) => ({ id, desc, params }));

/* 插件可用的插槽。加插槽要同步前端渲染点 */
const UI_SLOTS = [
  'settings.general', 'settings.model', 'settings.gen', 'settings.data', 'settings.about',
  'chat.welcome',
];
const ITEM_TYPES = ['text', 'textarea', 'number', 'switch', 'select', 'button', 'color'];

function normalizeSettingItem(spec) {
  const key = String(spec.key || '').trim();
  if (!key || !/^[a-z0-9_.-]{1,64}$/i.test(key)) throw new Error('key 必须是 1-64 位字母数字/_.-');
  const type = String(spec.type || 'text');
  if (!ITEM_TYPES.includes(type)) throw new Error(`未知控件类型：${type}（可用：${ITEM_TYPES.join(', ')}）`);
  const section = String(spec.section || 'settings.general');
  if (!UI_SLOTS.includes(section)) throw new Error(`未知设置分区：${section}`);
  const label = String(spec.label || key).slice(0, 80);
  const out = { key, type, section, label, hint: String(spec.hint || '').slice(0, 300) };
  if (type === 'select') {
    const opts = Array.isArray(spec.options) ? spec.options : [];
    if (!opts.length) throw new Error('select 需要 options');
    out.options = opts.slice(0, 30).map((o) => (typeof o === 'string'
      ? { value: o, label: o }
      : { value: String(o.value), label: String(o.label ?? o.value) }));
  }
  if (type === 'number') {
    if (spec.min !== undefined) out.min = Number(spec.min);
    if (spec.max !== undefined) out.max = Number(spec.max);
    if (spec.step !== undefined) out.step = Number(spec.step);
  }
  if (spec.default !== undefined) out.default = spec.default;
  if (type === 'button') {
    out.action = String(spec.action || '');
    if (!out.action) throw new Error('button 需要 action（本插件注册的 API 名）');
  }
  return out;
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n) || 0;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtDate(ts, f = 'YYYY-MM-DD HH:mm:ss') {
  const d = ts instanceof Date ? ts : new Date(Number(ts) || Date.now());
  const p = (n, l = 2) => String(n).padStart(l, '0');
  const map = {
    YYYY: d.getFullYear(), MM: p(d.getMonth() + 1), DD: p(d.getDate()),
    HH: p(d.getHours()), mm: p(d.getMinutes()), ss: p(d.getSeconds()),
    SSS: p(d.getMilliseconds(), 3),
  };
  return f.replace(/YYYY|MM|DD|HH|mm|ss|SSS/g, (k) => map[k]);
}

function truncate(text, max, tail = '…') {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, Math.max(0, max - tail.length)) + tail;
}

/**
 * @param {{ cpl: object, plugin: object }} arg
 */
function createApiBridge({ cpl, plugin }) {
  const ns = plugin.meta.ns;
  const dataDir = path.join(cpl.pluginsDir, ns);
  const kvFile = path.join(dataDir, '_kv.json');
  const cfgFile = path.join(dataDir, '_config.json');

  const kvCache = cpl._kvCacheFor(ns, kvFile);
  const cfgCache = cpl._cfgCacheFor(ns, cfgFile, plugin.meta.config);

  const deny = (what) => { throw new Error(`权限不足：插件 ${ns} 未声明 ${what} 权限`); };
  const need = (perm) => {
    if (!plugin.meta.permissions.includes(perm)) deny(perm);
  };

  /* 对话 run / 核心能力由宿主注入；云端专版没有这些（host 为空）→ 明确报错 */
  const currentConvId = () => cpl.host.getCurrentConv?.()?.id || null;
  const hostRuns = () => {
    const r = cpl.host.getChatRuns?.();
    if (!r) throw new Error('宿主未提供对话运行能力（仅本地版可用）');
    return r;
  };
  const hostCore = () => {
    const c = cpl.host.getChatCore?.();
    if (!c) throw new Error('宿主未提供对话核心（仅本地版可用）');
    return c;
  };
  const dependentsOf = (id) => (cpl.dependentsOf ? cpl.dependentsOf(String(id)) : [])
    .map((p) => ({ id: p.meta?.ns, name: p.meta?.name || '', enabled: Boolean(p.enabled), status: p.status || '' }));
  const unmetOf = (id) => {
    const why = cpl.unmetRequires ? cpl.unmetRequires(String(id)) : null;
    return why ? [{ id: String(id), reason: why }] : [];
  };

  const safeRel = (rel) => {
    const p = path.resolve(dataDir, String(rel || '').replace(/\\/g, '/'));
    if (!p.startsWith(path.resolve(dataDir) + path.sep) && p !== path.resolve(dataDir)) {
      throw new Error(`路径越界（只允许插件自己的目录）：${rel}`);
    }
    return p;
  };

  const hostConv = () => cpl.host.getCurrentConv?.() || null;
  const hostConvs = () => cpl.host.getConversations?.() || [];

  const findConv = (id) => (id ? hostConvs().find((c) => c.id === id) : hostConv());

  /* 插件内调工具的写法解析（口径：一律冒号）：
   *   foo              → 先找自己 demo:foo，再找内置裸名 foo，都不找别的插件
   *   demo:foo / demo@>=1:foo → 完整 ID，原样交出去
   *   demo__foo        → 模型侧写法（function.name 只能用 __），兼容
   */
  const toolKey = (name) => {
    const raw = String(name || '');
    if (!raw) return raw;
    if (raw.includes(':') || raw.includes('@')) return raw;
    const own = `${ns}:${raw}`;
    if (cpl.registry.getTool(own)) return own;
    const legacy = `${ns}${TOOL_NAME_SEP}${raw}`;   // 模型回传的 function.name
    if (cpl.registry.getTool(legacy)) return legacy;
    return raw;
  };

  const bridge = {
    /* ------------------------------ messages ------------------------------ */
    messages: {
      list(convId) {
        const c = findConv(convId);
        return c ? (c.messages || []).slice() : [];
      },
      get(convId, msgId) {
        if (msgId === undefined) { msgId = convId; convId = undefined; }
        const c = findConv(convId);
        return (c?.messages || []).find((m) => m.id === msgId) || null;
      },
      find(convId, predicate) {
        if (typeof predicate !== 'function') return [];
        const c = findConv(convId);
        return (c?.messages || []).filter(predicate);
      },
      append(convId, message) {
        if (message === undefined) { message = convId; convId = undefined; }
        const c = findConv(convId);
        if (!c) throw new Error('没有活动会话');
        const m = { id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, role: 'assistant', content: '', ...message };
        c.messages.push(m);
        cpl.host.touchConv?.(c);
        return m;
      },
      update(convId, msgId, patch) {
        if (patch === undefined) { patch = msgId; msgId = convId; convId = undefined; }
        const c = findConv(convId);
        const m = (c?.messages || []).find((x) => x.id === msgId);
        if (!m) return null;
        Object.assign(m, patch);
        cpl.host.touchConv?.(c);
        return m;
      },
      remove(convId, msgId) {
        if (msgId === undefined) { msgId = convId; convId = undefined; }
        const c = findConv(convId);
        if (!c) return false;
        const i = (c.messages || []).findIndex((x) => x.id === msgId);
        if (i === -1) return false;
        c.messages.splice(i, 1);
        cpl.host.touchConv?.(c);
        return true;
      },
      clear(convId) {
        const c = findConv(convId);
        if (!c) return false;
        c.messages = [];
        cpl.host.touchConv?.(c);
        return true;
      },
      count(convId) { return (findConv(convId)?.messages || []).length; },
      last(convId, role) {
        if (role === undefined && typeof convId === 'string' && ['user', 'assistant', 'system', 'tool'].includes(convId)) {
          role = convId; convId = undefined;
        }
        const list = findConv(convId)?.messages || [];
        for (let i = list.length - 1; i >= 0; i--) if (!role || list[i].role === role) return list[i];
        return null;
      },
      search(convId, keyword, opts = {}) {
        // 两种调用：(convId, keyword) 或 (keyword, opts)
        if (typeof convId === 'string' && keyword !== undefined && typeof keyword === 'object') {
          opts = keyword; keyword = convId; convId = undefined;
        }
        const kw = String(keyword ?? '').trim();
        if (!kw) return [];
        const limit = Math.max(1, Math.min(200, Number(opts.limit) || 20));
        const hit = [];
        for (const c of hostConvs()) {
          if (convId && c.id !== convId) continue;
          for (const m of c.messages || []) {
            const text = String(m.content || '');
            const i = text.toLowerCase().indexOf(kw.toLowerCase());
            if (i === -1) continue;
            hit.push({ convId: c.id, convTitle: c.title, msgId: m.id, role: m.role, index: i, snippet: text.slice(Math.max(0, i - 40), i + kw.length + 40) });
            if (hit.length >= limit) return hit;
          }
        }
        return hit;
      },
    },

    /* -------------------------------- convs ------------------------------- */
    convs: {
      list() { return hostConvs().map((c) => ({ id: c.id, title: c.title, groupId: c.groupId, pinned: c.pinned, updatedAt: c.updatedAt })); },
      get(id) { return findConv(id) || null; },
      current() { return hostConv(); },
      create(title) { return cpl.host.createConv?.(title) || null; },
      delete(id) { return Boolean(cpl.host.deleteConv?.(id)); },
      rename(id, title) { return Boolean(cpl.host.renameConv?.(id, title)); },
      switch(id) { return Boolean(cpl.host.switchConv?.(id)); },
      pin(id, pinned) { return Boolean(cpl.host.pinConv?.(id, pinned)); },
      move(id, groupId) { return Boolean(cpl.host.moveConv?.(id, groupId)); },
      export(id) { return cpl.host.exportConv?.(id) ?? null; },
      import(payload) { return cpl.host.importConv?.(payload) ?? null; },
      count(groupId) {
        const all = hostConvs();
        return groupId === undefined ? all.length : all.filter((c) => c.groupId === groupId).length;
      },
    },

    /* -------------------------------- groups ------------------------------ */
    groups: {
      list() { return cpl.host.getGroups?.() || []; },
      create(name) { return cpl.host.createGroup?.(name) || null; },
      rename(id, name) { return Boolean(cpl.host.renameGroup?.(id, name)); },
      delete(id) { return Boolean(cpl.host.deleteGroup?.(id)); },
      move(id, index) { return Boolean(cpl.host.moveGroup?.(id, index)); },
    },

    /* -------------------------------- tools ------------------------------- */
    tools: {
      register(tool) {
        need('tools');
        if (!tool || !tool.name) throw new Error('tools.register 需要 name');
        // 模型侧 function name 只允许 [A-Za-z0-9_-]，且总长 ≤64（含 `ns__` 前缀，见 TOOL_NAME_SEP）。
        // 不校验的话会注册成功、等到对话请求时才被上游 400，整条对话直接失败。
        const tname = String(tool.name);
        if (!/^[A-Za-z0-9_-]{1,48}$/.test(tname)) {
          throw new Error(`工具名不合法：${tname}（只允许字母、数字、下划线、连字符，长度 1-48）`);
        }
        if (`${ns}${TOOL_NAME_SEP}${tname}`.length > 64) {
          throw new Error(`工具名过长：${ns}:${tname}（含命名空间前缀不能超过 64 字符）`);
        }
        const r = cpl.registry.registerTool({
          ns, id: tool.name,
          def: {
            // meta 是给宿主/前端看的标记（web:'search'|'fetch'、subagent、browser、cmd）。
            // 以前这里重建 def 时把它丢了，导致 buildPayload 里 def?.meta?.web 恒为 undefined，
            // webSystemPrompt 从来没被注入过、联网工具也从没进常驻段。
            ...(tool.meta && typeof tool.meta === 'object' ? { meta: tool.meta } : {}),
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description || '',
              parameters: tool.parameters || { type: 'object', properties: {}, additionalProperties: false },
            },
          },
          handler: typeof tool.handler === 'function' ? tool.handler : (async () => ({ ok: false, text: '插件工具没有实现' })),
          plugin: ns,
          order: tool.order,
          builtin: Boolean(plugin.meta.builtin),
          version: plugin.meta.version,
          uniqueVersion: plugin.meta.uniqueVersion,
        });
        if (!r.ok) throw new Error(r.reason);
        return r.fullId;
      },
      unregister(name) {
        const raw = String(name || '');
        // 两种前缀都认：内部写法 ns:id，以及模型侧回传的 ns__id
        const bare = raw.startsWith(`${ns}:`) ? raw.slice(ns.length + 1)
          : raw.startsWith(`${ns}${TOOL_NAME_SEP}`) ? raw.slice(ns.length + TOOL_NAME_SEP.length)
          : raw;
        return cpl.registry.unregisterTool(ns, bare);
      },
      list() { return cpl.registry.toolDefinitions(); },
      get(name) { const t = cpl.registry.getTool(toolKey(name)); return t ? t.def : null; },
      async call(name, args) { return cpl.callTool(toolKey(name), args, { caller: ns, selfNs: ns }); },
      names() { return cpl.registry.toolNames(); },
    },

    /* -------------------------------- hooks ------------------------------- */
    hooks: {
      register(spec) { return cpl.registerHookFor(ns, spec); },
      unregister(hookId) { return cpl.unregisterHookFor(ns, hookId); },
      list(hookId) {
        if (hookId) return (cpl.registry.hooks.get(hookId) || []).map((h) => h.fullId);
        return [...cpl.registry.hooks.keys()];
      },
      async emit(hookId, ctx) { return cpl.emit(hookId, ctx || {}, { from: ns }); },
    },

    /* ------------------------------- mixins ------------------------------- */
    /* 插桩：往「别人的工具调用」里插一段自己的逻辑（Forge / Fabric 式）。
     * 需要 tools 权限 —— 能读到目标工具的参数与结果。 */
    mixins: {
      register(spec) {
        need('tools');
        return cpl.registerMixinFor(ns, spec);
      },
      unregister(id, target) {
        need('tools');
        return cpl.unregisterMixinsFor(ns, id, target === undefined ? undefined : String(target));
      },
      list() {
        const out = [];
        for (const [target, list] of cpl.registry.mixins) {
          for (const m of list) {
            if (m.plugin !== ns) continue;
            out.push({ id: m.id, fullId: m.fullId, target, kind: m.kind || 'tool', at: m.at, priority: m.priority, order: m.order });
          }
        }
        return out;
      },
      targets() {
        return [...cpl.registry.mixins.keys()].map((target) => ({
          target,
          count: (cpl.registry.mixins.get(target) || []).length,
        }));
      },
    },

    /* -------------------------------- apis -------------------------------- */
    /* 插件自己的 API：别的插件写 'myplug:check' 或 'myplug@>=1.0.0:check' 调 */
    apis: {
      register(spec) {
        if (!spec || !spec.id) throw new Error('apis.register 需要 id');
        return cpl.registry.registerApi({
          ns,
          id: String(spec.id),
          fn: typeof spec.fn === 'function' ? spec.fn : (async () => null),
          plugin: ns,
          description: spec.description || '',
          version: plugin.meta.version,
          uniqueVersion: plugin.meta.uniqueVersion,
        });
      },
      unregister(id) {
        const full = String(id || '').includes(':') ? String(id) : `${ns}:${id}`;
        const had = cpl.registry.apis.has(full);
        cpl.registry.apis.delete(full);
        return had;
      },
      list(only) {
        const target = only ? String(only) : ns;
        return [...cpl.registry.apis.values()]
          .filter((a) => a.ns === target)
          .map((a) => ({ id: a.id, fullId: a.fullId, description: a.description, version: a.version, uniqueVersion: a.uniqueVersion }));
      },
    },

    /* -------------------------------- events ------------------------------ */
    events: {
      on(name, fn) { cpl.on(`${ns}:${name}`, fn); return () => cpl.off(`${ns}:${name}`, fn); },
      once(name, fn) {
        const wrap = (...a) => { cpl.off(`${ns}:${name}`, wrap); fn(...a); };
        cpl.on(`${ns}:${name}`, wrap);
        return () => cpl.off(`${ns}:${name}`, wrap);
      },
      off(name, fn) { return cpl.off(`${ns}:${name}`, fn); },
      emit(name, payload) { return cpl.emitEvent(`${ns}:${name}`, payload); },
    },

    /* ---------------------------------- kv -------------------------------- */
    kv: {
      get(key, fallback = null) { const v = kvCache.get(String(key)); return v === undefined ? fallback : v; },
      set(key, value) { kvCache.set(String(key), value); return true; },
      delete(key) { return kvCache.delete(String(key)); },
      keys(prefix = '') { return [...kvCache.keys()].filter((k) => k.startsWith(prefix)); },
      clear() { kvCache.clear(); return true; },
      incr(key, delta = 1) {
        const n = Number(kvCache.get(String(key)) || 0) + Number(delta || 0);
        kvCache.set(String(key), n);
        return n;
      },
      has(key) { return kvCache.has(String(key)); },
      mget(keys) {
        const out = {};
        for (const k of Array.isArray(keys) ? keys : []) out[k] = kvCache.get(String(k)) ?? null;
        return out;
      },
      mset(obj) {
        for (const [k, v] of Object.entries(obj || {})) kvCache.set(String(k), v);
        return Object.keys(obj || {}).length;
      },
    },

    /* -------------------------------- config ------------------------------ */
    config: {
      get(key, fallback = null) { const v = cfgCache.get(String(key)); return v === undefined ? fallback : v; },
      set(key, value) { cfgCache.set(String(key), value); return true; },
      all() { return Object.fromEntries(cfgCache); },
      schema() { return plugin.meta.config || null; },
      has(key) { return cfgCache.has(String(key)); },
      reset(key) {
        const schema = plugin.meta.config || {};
        const defOf = (k) => (schema[k] && typeof schema[k] === 'object' ? schema[k].default : undefined);
        if (key === undefined) {
          let n = 0;
          for (const k of Object.keys(schema)) {
            const d = defOf(k);
            if (d === undefined) cfgCache.delete(k); else { cfgCache.set(k, d); n++; }
          }
          return n;
        }
        const d = defOf(String(key));
        if (d === undefined) { cfgCache.delete(String(key)); return true; }
        cfgCache.set(String(key), d);
        return true;
      },
    },

    /* -------------------------------- cache ------------------------------- */
    cache: (() => {
      // 进程内 TTL 缓存：按插件隔离，不落盘，重启即失效
      const mem = new Map();   // key -> { v, exp }
      const alive = (e) => e && (e.exp === 0 || e.exp > Date.now());
      return {
        get(key, fallback = null) {
          const e = mem.get(String(key));
          if (!alive(e)) { if (e) mem.delete(String(key)); return fallback; }
          return e.v;
        },
        set(key, value, ttl = 0) {
          const ms = Math.max(0, Number(ttl) || 0);
          mem.set(String(key), { v: value, exp: ms ? Date.now() + ms : 0 });
          return true;
        },
        delete(key) { return mem.delete(String(key)); },
        clear() { const n = mem.size; mem.clear(); return n; },
      };
    })(),

    /* --------------------------------- net -------------------------------- */
    net: {
      async fetch(url, opts = {}) {
        need('net');
        const u = String(url || '');
        if (!/^https?:\/\//i.test(u)) throw new Error('只允许 http/https');
        const r = await fetch(u, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body: opts.body,
          signal: AbortSignal.timeout(Math.min(60000, Math.max(1000, Number(opts.timeout) || 20000))),
          redirect: 'follow',
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const ct = r.headers.get('content-type') || '';
        const text = buf.toString('utf8');
        const maxChars = Math.min(200000, Math.max(200, Number(opts.maxChars) || 20000));
        return {
          ok: r.ok, status: r.status, statusText: r.statusText, url: r.url,
          headers: Object.fromEntries(r.headers.entries()),
          contentType: ct,
          text: text.slice(0, maxChars),
          truncated: text.length > maxChars,
          bytes: buf.length,
        };
      },
      async get(url, opts = {}) { const r = await bridge.net.fetch(url, { ...opts, method: 'GET' }); return r.text; },
      async post(url, body, opts = {}) {
        const r = await bridge.net.fetch(url, { ...opts, method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
        return r.text;
      },
      async head(url) {
        need('net');
        const r = await fetch(String(url), { method: 'HEAD', signal: AbortSignal.timeout(15000) });
        return { ok: r.ok, status: r.status, headers: Object.fromEntries(r.headers.entries()) };
      },
      /**
       * 流式请求：逐块回调，不一次性塞进内存。
       * spec: { url, method, headers, body, timeoutMs, onChunk(text), maxBytes }
       * 返回 { ok, status, headers, text（累计，最多 maxBytes）, bytes, truncated }
       */
      async stream(spec = {}) {
        need('net');
        const url = String(spec.url || '');
        if (!url) throw new Error('net.stream 需要 url');
        const timeoutMs = Math.max(1000, Number(spec.timeoutMs) || 60000);
        const maxBytes = Math.max(1024, Number(spec.maxBytes) || 64 * 1024 * 1024);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const r = await fetch(url, {
            method: String(spec.method || 'GET').toUpperCase(),
            headers: spec.headers || {},
            body: spec.body === undefined ? undefined : (typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body)),
            signal: ctrl.signal,
          });
          if (!r.body) return { ok: r.ok, status: r.status, headers: Object.fromEntries(r.headers), text: '', bytes: 0, truncated: false };
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let text = '';
          let bytes = 0;
          let truncated = false;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length;
            if (bytes > maxBytes) {
              truncated = true;
              try { await reader.cancel(); } catch { /* 已断 */ }
              break;
            }
            const chunk = dec.decode(value, { stream: true });
            text += chunk;
            if (typeof spec.onChunk === 'function') {
              try { spec.onChunk(chunk); } catch (e) { log.error('net.stream onChunk 抛错：' + e.message); }
            }
          }
          return { ok: r.ok, status: r.status, headers: Object.fromEntries(r.headers), text, bytes, truncated };
        } catch (e) {
          if (e.name === 'AbortError') return { ok: false, status: 0, error: `超过 ${timeoutMs}ms 没有读完，已中止`, text: '', bytes: 0 };
          throw e;
        } finally {
          clearTimeout(timer);
        }
      },

      async download(url, opts = {}) {
        need('net');
        const r = await fetch(String(url), { signal: AbortSignal.timeout(30000) });
        const buf = Buffer.from(await r.arrayBuffer());
        const max = Number(opts.maxBytes) || 16 * 1024 * 1024;
        if (buf.length > max) throw new Error(`下载超过 ${fmtBytes(max)}`);
        return buf;
      },
      async json(url, opts = {}) {
        const r = await bridge.net.fetch(url, opts);
        if (!r.ok) throw new Error(`HTTP ${r.status}：${String(r.text).slice(0, 200)}`);
        try { return JSON.parse(r.text); } catch (e) { throw new Error('响应不是合法 JSON：' + e.message); }
      },
    },

    /* ---------------------------------- fs -------------------------------- */
    fs: {
      read(relPath, encoding = 'utf8') {
        need('fs');
        const p = safeRel(relPath);
        const buf = fs.readFileSync(p);
        return encoding === 'buffer' ? buf : buf.toString(encoding === 'base64' ? 'base64' : 'utf8');
      },
      write(relPath, data) {
        need('fs');
        const p = safeRel(relPath);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, Buffer.isBuffer(data) ? data : String(data));
        return true;
      },
      exists(relPath) { return fs.existsSync(safeRel(relPath)); },
      list(relDir = '.') {
        const p = safeRel(relDir);
        if (!fs.existsSync(p)) return [];
        return fs.readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() }));
      },
      remove(relPath) {
        need('fs');
        const p = safeRel(relPath);
        if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
        return true;
      },
      mkdir(relDir) { need('fs'); fs.mkdirSync(safeRel(relDir), { recursive: true }); return true; },
      stat(relPath) {
        const p = safeRel(relPath);
        if (!fs.existsSync(p)) return null;
        const st = fs.statSync(p);
        return { name: path.basename(p), dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs };
      },
      append(relPath, data) {
        need('fs');
        const p = safeRel(relPath);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.appendFileSync(p, Buffer.isBuffer(data) ? data : String(data));
        return true;
      },
      copy(from, to) {
        need('fs');
        const a = safeRel(from), b = safeRel(to);
        fs.mkdirSync(path.dirname(b), { recursive: true });
        fs.copyFileSync(a, b);
        return true;
      },
    },

    /* ---------------------------------- ui -------------------------------- */
    ui: {
      toast(text, level = 'info') { return cpl.pushUi({ kind: 'toast', plugin: ns, text: String(text), level }); },
      notify(text, opts = {}) { return cpl.pushUi({ kind: 'notify', plugin: ns, text: String(text), ...opts }); },
      dialog(html, opts = {}) { return cpl.pushUi({ kind: 'dialog', plugin: ns, html: String(html), ...opts }); },
      confirm(text) { return cpl.pushUi({ kind: 'confirm', plugin: ns, text: String(text) }); },
      addComposerButton(spec) { return cpl.pushUi({ kind: 'composerButton', plugin: ns, ...spec }); },
      addSettingsSection(spec) { return cpl.pushUi({ kind: 'settingsSection', plugin: ns, ...spec }); },

      /* 声明式片段：往固定插槽塞 HTML + 可选 CSS。宿主只负责插进去，交互交给 data-ui 约定 */
      addPanel(spec = {}) {
        need('ui');
        const slot = String(spec.slot || '');
        if (!UI_SLOTS.includes(slot)) throw new Error(`未知插槽：${slot}（可用：${UI_SLOTS.join(', ')}）`);
        const html = String(spec.html || '');
        if (!html.trim()) throw new Error('addPanel 需要 html');
        if (html.length > 20000) throw new Error('html 超过 20000 字符');
        return cpl.pushUi({
          kind: 'panel', plugin: ns, slot,
          id: String(spec.id || ''), html, css: String(spec.css || '').slice(0, 20000),
        });
      },

      /* 设置项控件：值存在插件自己的 config 里，按钮交给插件 API 处理 */
      addSettingItem(spec = {}) {
        need('ui');
        const item = normalizeSettingItem(spec);
        return cpl.pushUi({ kind: 'settingItem', plugin: ns, ...item });
      },

      removeUi(id) {
        need('ui');
        return { ok: cpl.removeUi(ns, String(id || '')) };
      },
      addMessageAction(spec) { return cpl.pushUi({ kind: 'messageAction', plugin: ns, ...spec }); },
      addSidebarItem(spec) { return cpl.pushUi({ kind: 'sidebarItem', plugin: ns, ...spec }); },
      addCommand(spec) { return cpl.pushUi({ kind: 'command', plugin: ns, ...spec }); },
      addSlashCommand(spec) { return cpl.pushUi({ kind: 'slashCommand', plugin: ns, ...spec }); },
      setThemeToken(name, value) { return cpl.pushUi({ kind: 'themeToken', plugin: ns, name: String(name), value: String(value) }); },
      openUrl(url) { return cpl.pushUi({ kind: 'openUrl', plugin: ns, url: String(url) }); },
    },

    /* ---------------------------------- log ------------------------------- */
    log: {
      debug: (...a) => cpl.pluginLog(ns, 'debug', a),
      info: (...a) => cpl.pluginLog(ns, 'info', a),
      warn: (...a) => cpl.pluginLog(ns, 'warn', a),
      error: (...a) => cpl.pluginLog(ns, 'error', a),
    },

    /* --------------------------------- util ------------------------------- */
    util: {
      uuid() { return crypto.randomUUID(); },
      hash(text, alg = 'sha256') {
        const a = String(alg).toLowerCase();
        const ok = ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha3-224', 'sha3-256', 'sha3-384', 'sha3-512'];
        if (!ok.includes(a)) throw new Error(`不支持的算法：${alg}`);
        return crypto.createHash(a).update(String(text)).digest('hex');
      },
      base64: {
        encode: (text) => Buffer.from(String(text), 'utf8').toString('base64'),
        decode: (text) => Buffer.from(String(text), 'base64').toString('utf8'),
      },
      json: {
        parse(text, fallback = null) { try { return JSON.parse(String(text)); } catch { return fallback; } },
        stringify(value, pretty = false) { return JSON.stringify(value, null, pretty ? 2 : 0); },
      },
      sleep(ms) { return new Promise((r) => setTimeout(r, Math.min(30000, Math.max(0, Number(ms) || 0)))); },
      clamp(v, min, max) { return Math.min(max, Math.max(min, Number(v))); },
      format(tpl, vars = {}) { return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)); },
      slug(text) {
        return String(text).trim().toLowerCase()
          .replace(/[^\w\u4e00-\u9fff\s-]/g, '')
          .replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'item';
      },
      random(min = 0, max = 1) {
        if (arguments.length === 0) return Math.random();
        if (arguments.length === 1 && Array.isArray(min)) return min[Math.floor(Math.random() * min.length)];
        return Number(min) + Math.random() * (Number(max) - Number(min));
      },
      now() { return Date.now(); },
      date: {
        format: (ts, fmt) => fmtDate(ts, fmt),
        diff(a, b, unit = 'ms') {
          const d = Math.abs(new Date(b).getTime() - new Date(a).getTime());
          const div = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit] || 1;
          return Math.floor(d / div);
        },
      },
      bytes: fmtBytes,
      truncate,
      deepMerge(a, b) {
        const out = Array.isArray(a) ? a.slice() : { ...(a || {}) };
        for (const [k, v] of Object.entries(b || {})) {
          out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object'
            ? bridge.util.deepMerge(out[k], v) : v;
        }
        return out;
      },
      template(tpl, vars) { return bridge.util.format(tpl, vars); },
      stripTags(html) {
        return String(html ?? '')
          .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
          .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      },
      escapeHtml(text) {
        return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      },
      hmac(text, key, alg = 'sha256') {
        const a = String(alg).toLowerCase();
        if (!['md5', 'sha1', 'sha256', 'sha512'].includes(a)) throw new Error(`不支持的 HMAC 算法：${alg}`);
        return crypto.createHmac(a, String(key ?? '')).update(String(text ?? '')).digest('hex');
      },
      parseBytes(text) {
        const m = String(text ?? '').trim().match(/^([\d.]+)\s*(b|kb|k|mb|m|gb|g|tb|t)?$/i);
        if (!m) throw new Error(`无法解析容量：${text}`);
        const unit = (m[2] || 'b').toLowerCase()[0];
        const mul = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[unit] || 1;
        return Math.round(Number(m[1]) * mul);
      },
      mask(text, keep = 4) {
        const s = String(text ?? '');
        const n = Math.max(0, Number(keep) || 0);
        if (s.length <= n * 2) return '*'.repeat(s.length);
        return s.slice(0, n) + '*'.repeat(s.length - n * 2) + s.slice(-n);
      },
      get(obj, dotted, fallback = null) {
        const parts = String(dotted ?? '').split('.').filter(Boolean);
        let cur = obj;
        for (const p of parts) { if (cur === null || cur === undefined) return fallback; cur = cur[p]; }
        return cur === undefined ? fallback : cur;
      },
      set(obj, dotted, value) {
        const parts = String(dotted ?? '').split('.').filter(Boolean);
        if (!parts.length) return obj;
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i++) {
          if (cur[parts[i]] === null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = value;
        return obj;
      },
    },

    /* ----------------------------------- ai ------------------------------- */
    ai: {
      async complete(prompt, opts = {}) { return cpl.host.aiComplete?.(String(prompt), opts) ?? (() => { throw new Error('宿主未提供 AI 通道'); })(); },
      async chat(messages, opts = {}) { return cpl.host.aiChat?.(messages, opts) ?? (() => { throw new Error('宿主未提供 AI 通道'); })(); },
      async summarize(text, opts = {}) {
        const prompt = `请把下面的内容压缩成简洁摘要，保留关键事实、数字与结论：\n\n${text}`;
        return bridge.ai.complete(prompt, opts);
      },
      async compressHistory(messages, opts = {}) { return cpl.host.aiCompress?.(messages, opts) ?? (() => { throw new Error('宿主未提供压缩通道'); })(); },
    },

    /* ---------------------------------- ctx ------------------------------- */
    ctx: {
      countTokens(text) { return cpl.host.countTokens?.(String(text)) ?? Math.ceil(String(text).length / 1.6); },
      truncate(text, maxTokens) {
        const t = String(text);
        const per = Math.max(1, cpl.host.countTokens?.('测') || 1);
        const maxChars = Math.floor(Number(maxTokens) * per);
        return t.length <= maxChars ? t : t.slice(0, maxChars);
      },
      systemPrompt() { return cpl.host.getSystemPrompt?.() || ''; },
      messages(convId) { return bridge.messages.list(convId); },
      estimate(messages) {
        const list = Array.isArray(messages) ? messages : [messages];
        let total = 0;
        for (const m of list) {
          const text = typeof m === 'string' ? m : (m && m.content) || '';
          total += bridge.ctx.countTokens(text);
        }
        return total;
      },
    },

    /* -------------------------------- plugin ------------------------------ */
    plugin: {
      info() { return { ...plugin.meta, status: plugin.status, stats: plugin.stats }; },
      self() { return ns; },
      version() { return plugin.meta.uniqueVersion; },
      dataDir() { return dataDir; },
      config() { return bridge.config.all(); },
      pkg() {
        return {
          id: plugin.meta.ns, name: plugin.meta.name, version: plugin.meta.version,
          uniqueVersion: plugin.meta.uniqueVersion, author: plugin.meta.author || '',
          description: plugin.meta.description || '', permissions: plugin.meta.permissions || [],
          requires: plugin.meta.requires || [], loadAfter: plugin.meta.loadAfter || [],
          loadBefore: plugin.meta.loadBefore || [], installedAt: plugin.meta.installedAt || null,
          builtin: Boolean(plugin.meta.builtin), dir: dataDir,
        };
      },
    },

    /* -------------------------------- chat ------------------------------- */
    chat: {
      async send(spec = {}) {
        need('chat');
        const runs = hostRuns();
        const convId = spec.convId || currentConvId();
        if (!convId) throw new Error('chat.send 需要会话：传 convId，或在对话中调用');
        const text = String(spec.text ?? '');
        if (!text.trim()) throw new Error('chat.send 的 text 不能为空');
        const { runId } = runs.start({
          convId, mode: 'send',
          input: { text, attachments: spec.attachments },
          overrides: spec.opts || {},
        });
        const run = runs.runs.get(runId);
        if (run?.done) await run.done;
        const conv = findConv(convId);
        return {
          ok: !run?.error, runId, convId,
          rounds: run?.round || 0, usage: run?.usage || null,
          assistant: (conv?.messages || []).find((m) => m.id === run?.assistantId) || null,
        };
      },
      start(spec = {}) {
        need('chat');
        const runs = hostRuns();
        const convId = spec.convId || currentConvId();
        if (!convId) throw new Error('chat.start 需要会话：传 convId，或在对话中调用');
        return runs.start({
          convId, mode: spec.mode || 'send',
          input: { text: spec.text, attachments: spec.attachments },
          targetId: spec.targetId || null,
          overrides: spec.opts || {},
        });
      },
      abort(runId) {
        need('chat');
        return hostRuns().abort(String(runId), 'plugin');
      },
      status(spec = {}) {
        need('chat');
        return hostRuns().status({ runId: spec.runId || null, convId: spec.convId || null });
      },
      history(spec = {}) {
        need('chat');
        const conv = spec.convId ? findConv(spec.convId) : cpl.host.getCurrentConv?.();
        if (!conv) throw new Error('找不到会话');
        const chain = cpl.host.getVisibleMessages ? cpl.host.getVisibleMessages(conv) : (conv.messages || []);
        const limit = Math.max(1, Number(spec.limit) || 50);
        const list = spec.chainOnly === false ? (conv.messages || []) : chain;
        return {
          convId: conv.id,
          messages: list.slice(-limit).map((m) => ({
            id: m.id, role: m.role, content: m.content || '',
            reasoning: m.reasoning || '', toolCalls: m.toolCalls || [],
            tool_call_id: m.tool_call_id || null, createdAt: m.createdAt || null,
            usage: m.usage || null,
          })),
        };
      },
      enqueue(spec = {}) {
        need('chat');
        const convId = spec.convId || currentConvId();
        if (!convId) throw new Error('chat.enqueue 需要会话');
        return hostRuns().enqueue({ convId, text: String(spec.text ?? ''), overrides: spec.opts || {} });
      },
      pending(spec = {}) {
        need('chat');
        const runs = hostRuns();
        const runId = spec.runId || null;
        if (runId) return { delegations: runs.pending(runId) };
        const st = runs.status({ convId: spec.convId || null });
        return { delegations: st.runs.flatMap((r) => r.delegations || []) };
      },
      toolResult(spec = {}) {
        need('chat');
        return hostRuns().resolveToolResult(String(spec.runId || ''), spec || {});
      },
    },

    /* -------------------------------- runs ------------------------------- */
    runs: {
      list(filter = {}) {
        need('chat');
        const st = hostRuns().status({ convId: filter?.convId || null });
        const limit = Math.max(1, Number(filter?.limit) || 20);
        return st.runs
          .filter((r) => !filter?.state || r.state === filter.state)
          .slice(0, limit);
      },
      get(runId) {
        need('chat');
        const runs = hostRuns();
        const r = runs.runs.get(String(runId));
        if (!r) return null;
        const st = runs.status({ runId: String(runId) }).runs[0] || null;
        return {
          ...st,
          rounds: r.round,
          usage: r.usage || null,
          model: r.overrides?.model || null,
          error: r.error ? String(r.error.message || r.error) : null,
          delegations: [...(r.delegations || new Map()).keys()],
        };
      },
      events(spec = {}) {
        need('chat');
        const r = hostRuns().runs.get(String(spec.runId || ''));
        if (!r) return [];
        const since = Number(spec.since) || 0;
        return (r.eventLog || []).filter((e) => e.seq > since);
      },
      async wait(runId, opts = {}) {
        need('chat');
        const r = hostRuns().runs.get(String(runId || ''));
        if (!r) throw new Error('运行不存在：' + runId);
        const timeoutMs = Math.max(1000, Number(opts?.timeoutMs) || 120000);
        let timer;
        const timeout = new Promise((res) => { timer = setTimeout(() => res('timeout'), timeoutMs); });
        const done = (r.done || Promise.resolve()).then(() => 'done');
        const which = await Promise.race([done, timeout]);
        clearTimeout(timer);
        if (which === 'timeout') return { timeout: true, state: r.state };
        return { ok: !r.error, reason: r.state, rounds: r.round, usage: r.usage || null };
      },
      abortAll(spec = {}) {
        need('chat');
        const runs = hostRuns();
        const st = runs.status({ convId: spec?.convId || null });
        let n = 0;
        for (const r of st.runs) {
          if (r.state === 'running' || r.state === 'delegating' || r.state === 'queued') {
            if (runs.abort(r.runId, 'plugin').ok) n++;
          }
        }
        return { aborted: n };
      },
      stats(filter = {}) {
        need('chat');
        const runs = hostRuns();
        const convId = filter?.convId || null;
        const all = [...runs.runs.values()].filter((r) => !convId || r.convId === convId);
        const byTool = new Map();
        let rounds = 0, tokensIn = 0, tokensOut = 0, toolCalls = 0;
        for (const r of all) {
          rounds += r.round || 0;
          const u = r.usage || {};
          tokensIn += Number(u.prompt_tokens || 0);
          tokensOut += Number(u.completion_tokens || 0);
          for (const rec of r.toolResults || []) {
            toolCalls++;
            const cur = byTool.get(rec.name) || { name: rec.name, count: 0, totalMs: 0 };
            cur.count++; cur.totalMs += Number(rec.ms) || 0;
            byTool.set(rec.name, cur);
          }
        }
        const slowest = [...byTool.values()]
          .map((x) => ({ name: x.name, count: x.count, avgMs: Math.round(x.totalMs / Math.max(1, x.count)) }))
          .sort((a, b) => b.avgMs - a.avgMs)
          .slice(0, 10);
        return { runs: all.length, rounds, toolCalls, tokensIn, tokensOut, slowestTools: slowest };
      },
    },

    /* ------------------------------- tokens ------------------------------ */
    tokens: {
      count(text) {
        const core = hostCore();
        return { count: core.estimateTokens(String(text ?? '')), model: cpl.host.publicSettings?.().model || '' };
      },
      countMessages(messages) {
        const core = hostCore();
        const list = Array.isArray(messages) ? messages : [];
        const perMessage = list.map((m) => (typeof m === 'string' ? core.estimateTokens(m) : core.apiMsgTokens({
          role: m.role, content: m.content,
          tool_calls: m.tool_calls || m.toolCalls,
        })));
        return { count: perMessage.reduce((a, b) => a + b, 0), perMessage };
      },
      budget(spec = {}) {
        const core = hostCore();
        const conv = spec?.convId ? findConv(spec.convId) : cpl.host.getCurrentConv?.();
        if (!conv) throw new Error('找不到会话');
        const settings = core.effectiveSettings(conv, spec?.overrides || null);
        const chain = cpl.host.getVisibleMessages ? cpl.host.getVisibleMessages(conv) : (conv.messages || []);
        const m = core.measure(chain, { settings });
        const limit = Number(settings.contextLimit) || 0;
        const cap = limit > 0 ? limit : 1048576;
        return {
          limit: cap, used: m.total, remaining: Math.max(0, cap - m.total),
          willTrim: limit > 0 && m.total > limit,
          dropRounds: limit > 0 && m.total > limit ? 1 : 0,
        };
      },
      cost(usage, model) {
        return hostCore().cost(usage, model);
      },
    },

    /* ------------------------------- prompts ----------------------------- */
    prompts: {
      system(spec = {}) {
        const conv = spec?.convId ? findConv(spec.convId) : cpl.host.getCurrentConv?.();
        const core = hostCore();
        const settings = core.effectiveSettings(conv);
        const global = cpl.host.publicSettings?.().systemPrompt || '';
        const convOwn = conv?.settings?.systemPrompt;
        const group = conv && conv.groupId
          ? (cpl.host.getGroups?.() || []).find((g) => g.id === conv.groupId)?.settings?.systemPrompt
          : undefined;
        const source = convOwn !== undefined ? 'conv' : (group !== undefined ? 'group' : 'global');
        return { text: settings.systemPrompt || '', source, inherited: source !== 'conv', global };
      },
      setSystem(spec = {}) {
        need('store');
        const text = String(spec?.text ?? '');
        if (spec?.convId) {
          const conv = findConv(spec.convId);
          if (!conv) throw new Error('会话不存在：' + spec.convId);
          conv.settings = { ...(conv.settings || {}), systemPrompt: text, systemPromptSource: 'conv', custom: true };
          conv.updatedAt = Date.now();
          cpl.host.touchConv?.(conv);
          return { ok: true, text, scope: 'conv' };
        }
        cpl.host.patchSettings?.({ systemPrompt: text });
        return { ok: true, text, scope: 'global' };
      },
      reminder() {
        const r = cpl.host.publicSettings?.().reminder || {};
        return {
          enabled: r.enabled !== false, location: r.location || '',
          language: r.language || '中文', platform: 'Web',
          content: hostCore().buildReminder(r)?.content || '',
        };
      },
      setReminder(patch = {}) {
        need('store');
        const cur = cpl.host.publicSettings?.().reminder || {};
        const next = { ...cur, ...(patch || {}) };
        cpl.host.patchSettings?.({ reminder: next });
        return { ok: true, reminder: next };
      },
      effective(spec = {}) {
        const core = hostCore();
        const conv = spec?.convId ? findConv(spec.convId) : cpl.host.getCurrentConv?.();
        const s = core.effectiveSettings(conv, spec?.overrides || null);
        return {
          systemPrompt: s.systemPrompt || '', reminder: s.reminder || {},
          model: s.model, thinking: s.thinking !== false, effort: s.effort || '',
          search: Boolean(s.search), readUrl: Boolean(s.readUrl),
          localTools: s.localTools !== false, toolTopK: Number(s.toolTopK) || 8,
          contextLimit: Number(s.contextLimit) || 0, maxTokens: Number(s.maxTokens) || 0,
        };
      },
    },

    /* -------------------------------- models ----------------------------- */
    models: {
      async list(opts = {}) {
        return hostCore().listModels({ refresh: Boolean(opts?.refresh) });
      },
      current(spec = {}) {
        const core = hostCore();
        const conv = spec?.convId ? findConv(spec.convId) : cpl.host.getCurrentConv?.();
        const s = core.effectiveSettings(conv);
        return {
          global: cpl.host.publicSettings?.().model || '',
          conv: conv?.settings?.model || null,
          effective: s.model,
        };
      },
      set(spec = {}) {
        need('store');
        const id = String(spec?.id || '').trim();
        if (!id) throw new Error('models.set 需要 id');
        if (spec?.convId) {
          const conv = findConv(spec.convId);
          if (!conv) throw new Error('会话不存在：' + spec.convId);
          conv.settings = { ...(conv.settings || {}), model: id, custom: true };
          conv.updatedAt = Date.now();
          cpl.host.touchConv?.(conv);
          return { ok: true, model: id, scope: 'conv' };
        }
        cpl.host.patchSettings?.({ model: id });
        return { ok: true, model: id, scope: 'global' };
      },
      async info(id) {
        const list = await hostCore().listModels();
        return list.find((m) => m.id === id) || null;
      },
      async balance() {
        return hostCore().balance();
      },
    },

    /* ------------------------------- plugins ----------------------------- */
    plugins: {
      list(opts = {}) {
        need('plugins');
        const list = cpl.listPlugins() || [];
        const rows = list.map((p) => ({
          id: p.meta?.ns || p.id, name: p.meta?.name || '',
          version: p.meta?.version || '', uniqueVersion: p.meta?.uniqueVersion || '',
          enabled: Boolean(p.enabled), status: p.status || 'loaded',
          toolCount: Number(p.stats?.tools?.count ?? p.stats?.counts?.tools ?? 0),
          builtin: Boolean(p.meta?.builtin),
        }));
        return opts?.enabledOnly ? rows.filter((r) => r.enabled) : rows;
      },
      get(id) {
        need('plugins');
        const p = cpl.getPlugin(String(id));
        if (!p) return null;
        return {
          id: p.meta?.ns || id, meta: p.meta || {}, enabled: Boolean(p.enabled),
          status: p.status || 'loaded', stats: p.stats || {},
          requires: p.meta?.requires || [], loadAfter: p.meta?.loadAfter || [],
          dependents: dependentsOf(String(id)),
          unmet: unmetOf(String(id)),
        };
      },
      async enable(id) {
        need('plugins');
        const unmet = unmetOf(String(id));
        if (unmet.length) throw new Error('前置条件未满足：' + unmet.map((x) => `${x.id}（${x.reason}）`).join('、'));
        const p = await cpl.setEnabled(String(id), true);
        return { ok: true, plugin: p ? { id: p.meta?.ns, name: p.meta?.name, enabled: p.enabled } : null };
      },
      async disable(id) {
        need('plugins');
        const stopping = dependentsOf(String(id)).filter((x) => x.enabled);
        const p = await cpl.setEnabled(String(id), false);
        return { ok: true, stopped: stopping.map((x) => x.id), plugin: p ? { id: p.meta?.ns, enabled: p.enabled } : null };
      },
      async reload(opts = {}) {
        need('plugins');
        if (opts?.id) {
          const r = await cpl.reloadAll();
          return { ok: true, ...r };
        }
        const r = await cpl.reloadAll();
        return { ok: true, ...r };
      },
      dependents(id) {
        need('plugins');
        return dependentsOf(String(id));
      },
      unmet(id) {
        need('plugins');
        return unmetOf(String(id));
      },
      logs(id, opts = {}) {
        need('plugins');
        const limit = Math.max(1, Math.min(1000, Number(opts?.limit) || 200));
        const rows = cpl.logsFor(String(id), limit) || [];
        return rows.map((l) => ({ at: l.at || l.time || null, level: l.level || 'info', text: l.text || l.message || '' }));
      },
    },

    /* ------------------------------- settings ---------------------------- */
    settings: {
      all() {
        return cpl.host.publicSettings?.() || {};
      },
      get(key) {
        const k = String(key || '');
        if (!k) throw new Error('settings.get 需要 key');
        const obj = cpl.host.publicSettings?.() || {};
        let cur = obj;
        for (const part of k.split('.')) {
          if (cur === null || cur === undefined) return null;
          cur = cur[part];
        }
        return cur === undefined ? null : cur;
      },
      set(key, value) {
        need('store');
        const schema = require('./schema.cjs');
        const r = schema.coerce(String(key || ''), value);
        if (!r.ok) throw new Error(r.error);
        if (String(key).includes('.')) {
          // 嵌套项（reminder.* / prices.*）走对象补丁，别把整棵子树覆盖掉
          const [head, ...rest] = String(key).split('.');
          const cur = cpl.host.publicSettings?.()[head] || {};
          const patch = { [head]: { ...cur } };
          let node = patch[head];
          for (let i = 0; i < rest.length - 1; i++) { node[rest[i]] = { ...(node[rest[i]] || {}) }; node = node[rest[i]]; }
          node[rest[rest.length - 1]] = r.value;
          cpl.host.patchSettings?.(patch);
          return { ok: true, key, value: r.value };
        }
        cpl.host.patchSettings?.({ [key]: r.value });
        return { ok: true, key, value: r.value };
      },
      schema() {
        return cpl.host.settingsSchema?.() || require('./schema.cjs').all();
      },
      effective(spec = {}) {
        const conv = spec?.convId ? findConv(spec.convId) : hostConv();
        return hostCore().effectiveSettings(conv, spec?.overrides || null);
      },
    },

    /* ----------------------------- attachments --------------------------- */
    attachments: {
      list(filter = {}) {
        need('fs');
        const all = cpl.host.attachments?.list?.() || [];
        const f = filter || {};
        let rows = all;
        if (f.kind) rows = rows.filter((a) => String(a.mime || '').startsWith(f.kind === 'image' ? 'image/' : ''));
        const limit = Math.max(1, Number(f.limit) || 200);
        return rows.slice(0, limit).map((a) => ({
          id: a.id, name: a.name, size: a.size, mime: a.mime, createdAt: a.createdAt,
        }));
      },
      get(id) {
        need('fs');
        const rec = cpl.host.attachments?.get?.(String(id));
        if (!rec) return null;
        return { id: rec.id, name: rec.name, size: rec.size, mime: rec.mime, createdAt: rec.createdAt, path: rec.path };
      },
      read(spec = {}) {
        need('fs');
        const id = String(spec?.id || '');
        if (!id) throw new Error('attachments.read 需要 id');
        const rec = cpl.host.readAttachment ? cpl.host.readAttachment(id) : null;
        const path = cpl.host.attachments?.path?.(id);
        if (!path) return null;
        const fsmod = require('fs');
        const maxBytes = Math.max(1, Number(spec?.maxBytes) || 1048576);
        const buf = fsmod.readFileSync(path);
        const sliced = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
        const as = spec?.as === 'base64' ? 'base64' : 'text';
        void rec;
        return {
          ok: true, id,
          text: as === 'text' ? sliced.toString('utf8') : undefined,
          base64: as === 'base64' ? sliced.toString('base64') : undefined,
          truncated: buf.length > maxBytes,
          size: buf.length,
        };
      },
      save(spec = {}) {
        need('fs');
        const name = String(spec?.name || 'attachment.bin');
        const data = spec?.data;
        if (data === undefined || data === null) throw new Error('attachments.save 需要 data');
        const buf = Buffer.from(String(data), spec?.encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length > 32 * 1024 * 1024) throw new Error('附件超过 32MB 上限');
        const saved = cpl.host.attachments?.save?.(buf, name, spec?.mime || 'application/octet-stream');
        return { ...saved, path: cpl.host.attachments?.path?.(saved.id) };
      },
      remove(id) {
        need('fs');
        return { ok: Boolean(cpl.host.attachments?.remove?.(String(id))) };
      },
    },

    /* -------------------------------- backup ----------------------------- */
    backup: {
      create(opts = {}) {
        need('fs');
        return cpl.host.backup?.create?.(opts?.note ? String(opts.note) : '') || null;
      },
      list() {
        need('fs');
        return cpl.host.backup?.list?.() || [];
      },
      restore(spec = {}) {
        need('fs');
        const file = String(spec?.file || '');
        if (!file) throw new Error('backup.restore 需要 file（用 backup.list 取文件名）');
        return cpl.host.backup?.restore?.(file, spec?.mode === 'merge' ? 'merge' : 'replace') || null;
      },
    },

    /* ------------------------------- schedule ---------------------------- */
    schedule: {
      after(spec = {}) {
        const sch = cpl.host.getScheduler?.();
        if (!sch) throw new Error('宿主未提供定时任务能力（仅本地版可用）');
        return sch.after(ns, { ms: spec?.ms, name: spec?.name || spec?.api, args: spec?.args });
      },
      list() {
        const sch = cpl.host.getScheduler?.();
        if (!sch) return [];
        return sch.list(ns);
      },
      cancel(jobId) {
        const sch = cpl.host.getScheduler?.();
        if (!sch) return { ok: false };
        return sch.cancel(ns, jobId);
      },
    },

    /* ---------------------------------- cpl ------------------------------- */
    cpl: {
      version() { return cpl.version; },
      plugins() { return cpl.listPlugins().map((p) => ({ id: p.meta.ns, name: p.meta.name, version: p.meta.uniqueVersion, enabled: p.enabled })); },
      emit(hookId, ctx) { return cpl.emit(hookId, ctx || {}, { from: ns }); },
      hooks() { return HOOK_INDEX; },
      apis() { return API_INDEX; },
      hooksFor(hookId) {
        return (cpl.registry.hooks.get(String(hookId)) || []).map((h) => h.fullId);
      },
    },

    /* --------------------------------- store ------------------------------ */
    store: {
      settings() { return cpl.host.publicSettings?.() || {}; },
      patchSettings(patch) {
        need('store');
        return cpl.host.patchSettings?.(patch) || null;
      },
      apiKeyPreview() { return cpl.host.keyPreview?.() || ''; },
    },

    /* -------------------------------- platform ---------------------------- */
    platform: {
      info() {
        return {
          platform: process.platform, arch: process.arch,
          node: process.version, cpl: cpl.version,
          dataDir: cpl.dataDir, pluginsDir: cpl.pluginsDir,
          plugin: ns, uniqueVersion: plugin.meta.uniqueVersion,
        };
      },
      node() { return process.version; },
      isWindows() { return process.platform === 'win32'; },
      tmpDir() { return os.tmpdir(); },
    },
  };

  return bridge;
}

module.exports = { createApiBridge, HOOK_INDEX, API_INDEX, fmtBytes, fmtDate, truncate };
