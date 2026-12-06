'use strict';
/**
 * 内置插件：内置工具集（命名空间 cdcptools）
 *
 * 实现全部在本目录 `tools/` 下：
 *   tools/index.cjs   构造工具集本体（definitions + impl + call）
 *   tools.plugin.cjs  本文件，把实现注册进 CPL 注册表
 *
 * 插件是自包含的：实现由本目录 require 进来，不再由宿主通过 context 注入
 * definitions / impl（v1.16.4 之前那种「插件只做注册壳」的做法已废弃）。
 * 新增内置工具：在 tools/index.cjs 的 definitions / impl 里补一项即可，这里自动注册。
 */

const { createToolset } = require('./tools/index.cjs');

module.exports = function registerBuiltinTools(api, host) {
  const ctx = (host && host.context) || {};
  const logFn = typeof ctx.log === 'function'
    ? ctx.log
    : (msg) => { try { api.log.info(String(msg)); } catch { /* 宿主没有 log 能力时忽略 */ } };

  const toolset = createToolset({
    store: ctx.store,
    upstream: ctx.upstream,
    dataDir: ctx.dataDir || '',
    log: logFn,
    cpl: ctx.cpl || null,     // list_pt / call_pt / cpl 要访问注册表
  });

  // 常驻/动态的排序：稳定的只读工具排前面（与 api.js buildPayload 的分层配合）
  const STABLE = new Set(['get_balance', 'usage_stats', 'search_history', 'current_time', 'peak_status']);

  let order = 0;
  for (const def of toolset.definitions) {
    const fn = def && def.function;
    if (!fn || !fn.name) continue;
    const name = fn.name;
    const handler = toolset.impl[name];
    if (typeof handler !== 'function') {
      // eval 这类只在前端执行的工具：保留定义给模型，服务端调用时明确拒绝
      api.tools.register({
        name,
        description: fn.description || '',
        parameters: fn.parameters || { type: 'object', properties: {}, additionalProperties: false },
        // meta 要透传：宿主用它判断这个工具是不是联网/子智能体/浏览器/命令类
        meta: def.meta,
        order: STABLE.has(name) ? order : 1000 + order,
        handler: async () => ({ ok: false, text: `${name} 只能在浏览器中执行，不支持服务端调用。` }),
      });
      order++;
      continue;
    }
    api.tools.register({
      name,
      description: fn.description || '',
      parameters: fn.parameters || { type: 'object', properties: {}, additionalProperties: false },
      meta: def.meta,
      order: STABLE.has(name) ? order : 1000 + order,
      handler: async (args, callCtx) => handler(args || {}, callCtx || {}),
    });
    order++;
  }

  api.log.info(`内置工具插件注册完成：${order} 个`);
  /* 把工具集交回宿主：无 CPL 的降级路径与测试可以直接用，不必重新构造 */
  return { toolset, count: order };
};
