'use strict';
/**
 * 内置工具的**兼容入口**。
 *
 * 实现已经搬进插件目录：`server/cpl/builtin/tools/index.cjs`（cdcptools 插件的本体），
 * 由 `server/cpl/builtin/tools.plugin.cjs` 引入并注册进 CPL 注册表。
 * 本文件只做三件事：
 *   1. 把 cdcp / cdcptools 两个内置插件交给 CPL
 *   2. 把注册表视图（definitions / names / call）交给 server.mjs
 *   3. 没有 CPL 的场景（单独测试）直接返回插件实现构造的工具集
 *
 * 这样内置工具与第三方插件走同一条路径：插件目录里有完整实现，不是空壳注册。
 */

const { createToolset, _internals } = require('./cpl/builtin/tools/index.cjs');
const toolsPlugin = require('./cpl/builtin/tools.plugin.cjs');

function createTools({
  store,
  upstream = 'https://api.deepseek.com',
  log = console.log,
  dataDir = '',
  cpl = null,
}) {
  const hostContext = { store, upstream, log, dataDir, cpl };

  if (!cpl) {
    const toolset = createToolset(hostContext);
    return { definitions: toolset.definitions, names: toolset.names, call: toolset.call };
  }

  try {
    /* 宿主：ChatBox 自身（不注册工具，只作为运行时/上下文出口） */
    cpl.registerBuiltinSync({
      ns: 'cdcp',
      name: 'ChatBox 自身',
      uniqueVersion: cpl.uniqueVersion,
      version: cpl.version,
      description: 'ChatBox 主体运行时（命名空间 cdcp）：会话、消息、模型与上下文都在这里；内置工具由 cdcptools 提供。',
      permissions: [],            // 宿主本身不调用 CPL 接口，工具能力都在 cdcptools
      icon: 'plugin-cdcp.png',
      module: () => {},
      context: hostContext,
    });

    /* 内置工具集：实现由插件自己 require（builtin/tools/index.cjs），注册在 cdcptools */
    const toolset = createToolset(hostContext);
    cpl.registerBuiltinSync({
      ns: 'cdcptools',
      name: '内置工具集',
      uniqueVersion: cpl.uniqueVersion,
      version: cpl.version,
      description: `ChatBox 内置工具（${toolset.definitions.length} 个）：联网检索、网页抓取、编解码、哈希、二维码、统计、命令执行等本地能力。`,
      permissions: ['tools', 'log'],   // 只用到 tools.register 和 log
      icon: 'plugin-cdcptools.png',
      module: toolsPlugin,
      context: hostContext,
    });

    return {
      definitions: cpl.registry.toolDefinitions(),
      names: cpl.registry.toolNames(),
      call: (name, args, callCtx) => cpl.callTool(name, args, { caller: 'cdcptools', ...(callCtx || {}) }),
    };
  } catch (e) {
    log('[cpl] 内置工具插件注册失败，回退到直接使用插件实现：' + e.message);
    const toolset = createToolset(hostContext);
    return { definitions: toolset.definitions, names: toolset.names, call: toolset.call };
  }
}

module.exports = { createTools, _internals };
