'use strict';
/**
 * 插件工具入口：list_pt / call_pt / cpl。
 *
 * 为什么单独做入口，而不是把插件工具直接塞进 tools 字段：
 * 实测（.build/probe-cache-tools.cjs）tools 序列化后排在 messages **之前**，
 * 只要 tools 变一个字节（哪怕只是末尾多一个工具），后面整段正文的 prompt 缓存全部失效。
 * 插件是用户随时安装/卸载的，若直接进 tools，装一次插件就要把几十万 token 按全价重算。
 *
 * 固定两个入口后：插件怎么装、怎么卸，tools 始终是这两个 + 内置工具，缓存纹丝不动。
 * 代价是插件工具多一跳（list_pt 查签名 → call_pt 执行），插件调用本来就是低频操作。
 *
 * cpl 是第三个，描述的是**加载器自己**（不是插件清单）：
 * 运行时状态（版本 / 模式 / 目录 / 脚本开关）、注册表统计、hook 与 API 规格目录、
 * 语言沙箱、插件日志。写插件或排查「为什么某个 hook 没生效」时用得上。
 */
module.exports = (ctx) => {
  const { cpl } = ctx;
  const noCpl = { ok: false, text: '当前环境没有启用 CPL 插件运行时。' };

  /** 模型侧插件工具的命名分隔符：第三方工具是 `ns__id`，内置工具是裸名 */
  const SEP = '__';

  /** 插件工具 = 名字里带命名分隔符的（内置工具都是裸名） */
  function pluginDefs() {
    if (!cpl) return [];
    return (cpl.registry?.toolDefinitions?.() || []).filter((d) => {
      const n = d?.function?.name || '';
      return n.includes(SEP);
    });
  }

  /** 按插件统计工具数：用注册表 entry.plugin（内置工具的模型名是裸名，不能靠前缀数） */
  function countTools(ns) {
    let n = 0;
    const tools = cpl?.registry?.tools;
    if (tools && typeof tools.forEach === 'function') {
      tools.forEach((e) => { if ((e.plugin || '') === ns) n++; });
    }
    return n;
  }

  function sig(f) {
    const props = f?.parameters?.properties || {};
    const req = f?.parameters?.required || [];
    const parts = Object.keys(props).map((p) => (req.includes(p) ? p : p + '?'));
    return parts.length ? parts.join(', ') : '';
  }

  // 插件开发常用 API 的速查（完整文档在 docs/cpl-api.md）
  const API_GROUPS = [
    ['tools', 'register / unregister / call / definitions —— 注册工具、互调'],
    ['hook', 'on / off / emit —— 事件与流程点（169 个）'],
    ['log', 'info / warn / error —— 写插件日志，出现在插件面板'],
    ['kv', 'get / set / delete —— 插件私有键值，落 _kv.json'],
    ['config', 'get / set / onChange —— 读 _config.json 与设置页控件'],
    ['util', 'hash / uuid / sleep / fetchJson 等工具函数'],
    ['ui', 'push / remove —— 往设置页注册控件'],
  ];

  return {
    async list_pt(args = {}) {
      if (!cpl) return noCpl;
      const ns = String(args.ns || '').trim();
      const q = String(args.q || '').trim().toLowerCase();
      const defs = pluginDefs().filter((d) => {
        const n = d.function.name;
        if (ns && !n.startsWith(ns + SEP)) return false;
        if (q && !(n.toLowerCase().includes(q) || String(d.function.description || '').toLowerCase().includes(q))) return false;
        return true;
      });
      if (!defs.length) {
        return {
          ok: true,
          text: ns ? `插件 ${ns} 没有可调用的工具。` : '当前没有已装插件的工具。',
          data: { tools: [] },
        };
      }
      const lines = defs.map((d) => {
        const f = d.function;
        const s = sig(f);
        return `- ${f.name}(${s})${f.description ? '：' + f.description : ''}`;
      });
      return {
        ok: true,
        text: `插件工具 ${defs.length} 个：\n${lines.join('\n')}\n\n调用方式：call_pt({ name: "ns__方法名", args: {...} })。`,
        data: {
          tools: defs.map((d) => ({
            name: d.function.name,
            description: d.function.description || '',
            parameters: d.function.parameters || {},
          })),
        },
      };
    },

    async call_pt(args = {}, callCtx = {}) {
      if (!cpl) return noCpl;
      const name = String(args.name || '').trim();
      if (!name) return { ok: false, text: '缺少 name，形如 ns__方法名。可先用 list_pt 查看。' };
      if (!name.includes(SEP) && !name.includes(':')) {
        return {
          ok: false,
          text: `插件工具名必须带命名空间（list_pt 返回的 ns__方法名），收到的是「${name}」。内置工具直接调用，不用 call_pt。`,
        };
      }
      const a = args.args && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {};
      try {
        const r = await cpl.callTool(name, a, { caller: 'cdcptools', convId: callCtx.convId });
        return r && typeof r === 'object' ? r : { ok: true, text: String(r ?? '') };
      } catch (e) {
        return { ok: false, text: `插件工具 ${name} 执行失败：${e.message}` };
      }
    },

    async cpl(args = {}) {
      if (!cpl) return noCpl;
      const action = String(args.action || 'status').trim().toLowerCase();
      const q = String(args.q || '').trim().toLowerCase();

      /* ---------- 加载器本体状态（默认） ---------- */
      if (action === 'status' || action === 'info_loader') {
        const st = (() => { try { return cpl.registry?.stats?.() || {}; } catch { return {}; } })();
        const cat = (() => { try { return cpl.catalog?.() || {}; } catch { return {}; } })();
        const ps = cpl.listPlugins() || [];
        const builtin = ps.filter((p) => p.builtin).length;
        const enabled = ps.filter((p) => p.status === 'enabled' || p.status === 'loaded').length;
        const lc = { info: 0, warn: 0, error: 0 };
        for (const l of (cpl.logs || [])) if (lc[l.level] !== undefined) lc[l.level]++;

        let py = null;
        try { py = cpl.pythonStatus?.() || null; } catch { py = null; }
        let workers = 0;
        try { workers = (cpl.langStatus?.()?.workers || []).length; } catch { workers = 0; }

        const lines = [
          `CPL 插件加载器 v${cpl.version || '?'}（uniqueVersion ${cpl.uniqueVersion || '?'}）`,
          `运行模式：${cpl.mode || '?'} · 脚本执行：${cpl.allowScripts ? '允许' : '禁止'} · 作用域：${cpl.scopeKey || '-'}`,
          `数据目录：${cpl.dataDir || '（未设置）'}`,
          `插件目录：${cpl.pluginsDir || '（未设置）'}`,
          `已加载插件 ${ps.length} 个（内置 ${builtin}，启用 ${enabled}）`,
          `注册表：工具 ${st.tools || 0} · hook 订阅 ${st.hooks || 0}（点 ${st.hookPoints || 0}）· API ${st.apis || 0} · UI ${st.ui || 0} · mixin ${st.mixins || 0}`,
          `仲裁：冲突 ${(st.conflicts || []).length} · 被遮蔽 ${(st.shadowed || []).length}`,
          `规格目录：hook ${(cat.hooks || []).length} 个（JSON 插件可用 ${cat.jsonLimits?.hooks ?? '?'}）· API ${(cat.apis || []).length} 个（JSON ${cat.jsonLimits?.apis ?? '?'}）`,
          `语言运行时：js 内置 · python ${py?.ok ? py.version + '（' + py.path + '）' : '不可用' + (py?.error ? '：' + py.error : '')}${py?.configured ? ' · 已配置 ' + py.configured : ''}`,
          `活跃 worker：${workers} · 日志：info ${lc.info} / warn ${lc.warn} / error ${lc.error}`,
        ];
        return {
          ok: true,
          text: lines.join('\n') + '\n\naction=hooks 看 hook 点与订阅者，action=api 看加载器 API，action=logs 看插件日志，action=plugins 看已加载的插件。',
          data: {
            version: cpl.version || '', uniqueVersion: cpl.uniqueVersion || '',
            mode: cpl.mode || '', allowScripts: Boolean(cpl.allowScripts),
            dataDir: cpl.dataDir || '', pluginsDir: cpl.pluginsDir || '',
            plugins: { total: ps.length, builtin, enabled },
            registry: st, catalog: { hooks: (cat.hooks || []).length, apis: (cat.apis || []).length, jsonLimits: cat.jsonLimits || {} },
            python: py, workers, logs: lc,
          },
        };
      }

      /* ---------- hook 点 / 某点的订阅者 ---------- */
      if (action === 'hooks') {
        const cat = (() => { try { return cpl.catalog?.() || {}; } catch { return {}; } })();
        const all = cat.hooks || [];
        const hookId = String(args.hook || '').trim();

        if (hookId) {
          const subs = (cpl.registry?.hooks?.get(hookId) || []).map((h) => h.fullId || `${h.ns || '?'}@${h.id || '?'}`);
          const spec = all.find((h) => h.id === hookId);
          if (!spec && !subs.length) {
            return { ok: false, text: `没有这个 hook 点：${hookId}。用 action=hooks 看全部 ${all.length} 个。` };
          }
          const head = spec ? `${spec.id} —— ${spec.desc}${spec.patch ? '（可改写上下文）' : ''}` : hookId;
          return {
            ok: true,
            text: subs.length
              ? `${head}\n订阅者 ${subs.length} 个：\n${subs.map((s) => '- ' + s).join('\n')}`
              : `${head}\n当前没有插件订阅这个 hook 点。`,
            data: { hook: hookId, subscribers: subs, spec: spec || null },
          };
        }

        const list = all.filter((h) => !q || String(h.id).toLowerCase().includes(q) || String(h.desc || '').toLowerCase().includes(q));
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 40));
        const shown = list.slice(0, limit);
        const lines = shown.map((h) => `- ${h.id}${h.patch ? ' *' : ''} —— ${h.desc}`);
        const more = list.length > shown.length ? `\n（还有 ${list.length - shown.length} 个，用 q 过滤或加大 limit）` : '';
        return {
          ok: true,
          text: `hook 点 ${list.length} 个（共 ${all.length} 个，* = 可改写上下文）：\n${lines.join('\n')}${more}\n\n传 hook=\"点 id\" 可查看该点的订阅者。`,
          data: { total: all.length, matched: list.length, hooks: shown },
        };
      }

      /* ---------- 加载器对外 API ---------- */
      if (action === 'api' || action === 'apis') {
        const cat = (() => { try { return cpl.catalog?.() || {}; } catch { return {}; } })();
        const all = cat.apis || [];
        if (q) {
          const list = all.filter((a) => String(a.id).toLowerCase().includes(q) || String(a.desc || '').toLowerCase().includes(q));
          if (!list.length) {
            return { ok: false, text: `没有匹配「${args.q}」的 API（共 ${all.length} 个）。` };
          }
          const shown = list.slice(0, 40);
          const lines = shown.map((a) => `- ${a.id}(${(a.params || []).join(', ')}) —— ${a.desc}`);
          return {
            ok: true,
            text: `匹配 ${list.length} 个 API：\n${lines.join('\n')}${list.length > shown.length ? `\n（还有 ${list.length - shown.length} 个）` : ''}`,
            data: { matched: list.length, apis: shown },
          };
        }
        const groups = API_GROUPS.map(([k, v]) => `- cpl.${k}：${v}`);
        return {
          ok: true,
          text: `加载器提供给插件的 API 共 ${all.length} 个，按用途分组：\n${groups.join('\n')}\n\n传 q 检索具体 API（如 q="messages"），完整文档 docs/cpl-api.md，插件包结构 docs/cpl-plugin.md。`,
          data: { total: all.length, groups: API_GROUPS.map(([name, desc]) => ({ name, desc })) },
        };
      }

      /* ---------- 插件日志 ---------- */
      if (action === 'logs') {
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 20));
        const level = String(args.level || '').trim().toLowerCase();
        const plugin = String(args.plugin || '').trim();
        let list = cpl.logsFor ? cpl.logsFor(plugin, 500) : (cpl.logs || []);
        if (level) list = list.filter((l) => String(l.level) === level);
        const shown = list.slice(-limit);
        if (!shown.length) {
          return { ok: true, text: `没有符合条件的日志${plugin ? '（插件 ' + plugin + '）' : ''}${level ? '（级别 ' + level + '）' : ''}。`, data: { logs: [] } };
        }
        const lines = shown.map((l) => `${new Date(l.at).toLocaleTimeString('zh-CN')} [${l.level}] ${l.plugin || '-'}：${l.text}`);
        return {
          ok: true,
          text: `最近 ${shown.length} 条日志（共 ${list.length} 条匹配）：\n${lines.join('\n')}`,
          data: { logs: shown },
        };
      }

      /* ---------- 已加载插件总览 ---------- */
      if (action === 'info') {
        const id = String(args.id || '').trim();
        if (!id) return { ok: false, text: 'action=info 需要传 id（插件命名空间）。先用 action=list 查看。' };
        const p = cpl.getPlugin(id);
        if (!p) return { ok: false, text: `没有找到插件：${id}` };
        const mine = pluginDefs().filter((d) => d.function.name.startsWith(id + SEP));
        const lines = [
          `${p.name || p.id}（${p.id}）v${p.version || '?'}${p.builtin ? ' · 内置' : ''}`,
          `状态：${p.status || '未知'}`,
          p.description ? `说明：${p.description}` : '',
          `工具 ${countTools(id)} 个${mine.length ? '：' + mine.map((d) => d.function.name).join(', ') : ''}`,
        ].filter(Boolean);
        return { ok: true, text: lines.join('\n'), data: { plugin: p, tools: mine.map((d) => d.function.name) } };
      }

      const ps = cpl.listPlugins() || [];
      if (!ps.length) return { ok: true, text: '当前没有已注册的插件。', data: { plugins: [] } };
      const rows = ps.map((p) => {
        const n = countTools(p.id);
        return `- ${p.id} · ${p.name || p.id} v${p.version || '?'}${p.builtin ? ' · 内置' : ''} · 工具 ${n} 个 · ${p.status || '?'}`;
      });
      return {
        ok: true,
        text: `加载器当前载入 ${ps.length} 个插件：\n${rows.join('\n')}\n\n用 action=info + id 看单个插件，action=hooks 看 hook 订阅，action=logs 看日志。`,
        data: {
          plugins: ps.map((p) => ({
            id: p.id, name: p.name || '', version: p.version || '',
            builtin: Boolean(p.builtin), status: p.status || '',
            tools: countTools(p.id),
          })),
        },
      };
    },
  };
};
