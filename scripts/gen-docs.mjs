#!/usr/bin/env node
/* 生成 CPL 文档（docs/*.md）与 GitHub Wiki 页面
 *
 * 用法：
 *   node scripts/gen-docs.mjs                 只写 docs/
 *   node scripts/gen-docs.mjs --wiki <dir>    同时写入 wiki 仓库副本（<dir> 是 clone 下来的 wiki）
 *
 * 文档内容全部从源码派生，不手写数字：
 *   server/cpl/catalog.cjs   → hook / API 目录
 *   server/cpl/builtin/tools/defs.cjs → 内置工具清单
 *   package.json             → 版本号
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs');

const { HOOK_SPECS, API_SPECS } = require(path.join(ROOT, 'server/cpl/catalog.cjs'));
const definitions = require(path.join(ROOT, 'server/cpl/builtin/tools/defs.cjs'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const { PERMISSIONS } = require(path.join(ROOT, 'server/cpl/package.cjs'));

const VERSION = pkg.version;
const UV = pkg.uniqueVersion;

/* ----------------------------- API 分组 ----------------------------- */
const GROUPS = [
  ['messages', '消息', '读写当前会话的消息数组（受宿主上下文限制，不直接落盘）'],
  ['convs', '会话', '会话的增删改查、切换、置顶、分组与导入导出'],
  ['groups', '分组', '会话分组的增删改与排序'],
  ['tools', '工具', '注册 / 注销 / 查询 / 调用工具；工具名会加命名空间前缀'],
  ['hooks', 'Hook', '注册与触发 hook；hook 可以改写上下文'],
  ['events', '事件', '插件私有事件总线，命名空间自动加前缀，不会串到别的插件'],
  ['kv', 'KV 存储', '插件私有键值存储，落在插件目录的 `_kv.json`，延迟合并落盘'],
  ['config', '配置', '插件配置项，落在 `_config.json`；schema 在 `data.json` 的 `config` 字段里声明'],
  ['cache', '内存缓存', '进程内 TTL 缓存，不落盘、重启即失效，适合放热数据'],
  ['net', '网络', 'HTTP 请求；`fetch` 返回结构化结果，`get/post/json` 是便捷封装'],
  ['fs', '文件', '只能读写插件自己的数据目录，路径穿越会被拒绝'],
  ['ui', '界面', '声明式 UI：按钮、设置分区、侧栏项、命令、提示、通知'],
  ['log', '日志', '写入插件日志，可在插件页「日志」里看到'],
  ['util', '工具函数', '哈希、编码、JSON、日期、模板、路径取值等纯函数'],
  ['ai', 'AI', '调用宿主的大模型通道（补全 / 多轮 / 摘要 / 压缩历史）'],
  ['ctx', '上下文', '统计 token、按 token 截断、读系统提示词与消息'],
  ['plugin', '插件自身', '当前插件的元信息、版本、数据目录、配置'],
  ['cpl', '加载器', 'CPL 版本、插件列表、hook/API 目录、主动触发 hook'],
  ['store', '应用存储', '读取脱敏设置、按白名单修改设置、取 API Key 掩码'],
  ['platform', '平台', '运行平台、架构、Node 版本、临时目录'],
  ['chat', '对话运行', '发起 / 中断 / 排队服务端对话运行，回传浏览器执行的委托'],
  ['runs', '运行观测', '运行列表、详情、事件回放、等待完成与工具耗时统计'],
  ['tokens', 'token', '计数、分段预算与费用估算'],
  ['prompts', '提示词', '系统提示的来源读写、时间地点提醒、合并后的生效设置'],
  ['models', '模型', '模型列表 / 切换 / 详情与账户余额'],
  ['plugins', '其它插件', '查看与启停其它插件（需 plugins 权限）'],
  ['settings', '设置', '按 schema 读写应用设置'],
  ['attachments', '附件', '附件列表、读取、保存与移除'],
  ['backup', '备份', '创建、列出、恢复会话备份'],
  ['schedule', '定时任务', '延时调用本插件自己的 API，重启续跑'],
];

function groupOf(id) {
  const seg = String(id).split('.');
  const key = seg[0];
  return GROUPS.find(([k]) => k === key) || [key, key, ''];
}

function apiTable(ids) {
  return ['| 接口 | 说明 | 参数 |', '| --- | --- | --- |',
    ...ids.map(([id, desc, params]) => `| \`${id}\` | ${desc} | ${params && params.length ? params.map((p) => `\`${p}\``).join(', ') : '—'} |`)];
}

function apiDoc() {
  const byGroup = new Map();
  for (const spec of API_SPECS) {
    const [key] = groupOf(spec[0]);
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(spec);
  }
  const order = [...GROUPS.filter(([k]) => byGroup.has(k)), ...[...byGroup.keys()].filter((k) => !GROUPS.some(([g]) => g === k)).map((k) => [k, k, ''])];

  const lines = [
    `# CPL 接口文档`,
    '',
    `> Mindwave ChatBox v${VERSION}（uniqueVersion \`${UV}\`）· 共 **${API_SPECS.length} 个 API**、**${HOOK_SPECS.length} 个 hook**。`,
    '> 本页由 `scripts/gen-docs.mjs` 从 `server/cpl/catalog.cjs` 生成，改接口后重跑即可。',
    '',
    '## 怎么调',
    '',
    '插件加载时拿到能力桥 `api`，按命名空间点下去就是接口（json / py 插件用的是同一套，名字一致）：',
    '',
    '```js',
    'module.exports = function (api) {',
    '  api.log.info(\'插件已加载\', api.plugin.pkg().version);',
    '  const cfg = api.config.get(\'threshold\', 5);',
    '  const rows = api.net.json(\'https://example.com/data.json\');',
    '  api.kv.set(\'lastFetch\', Date.now());',
    '};',
    '```',
    '',
    '```python',
    'import cdcp',
    '',
    'def on_load():',
    '    cdcp.log.info(\'插件已加载\', cdcp.get(\'plugin.version\'))',
    '    cfg = cdcp.config.get(\'threshold\', 5)',
    '    rows = cdcp.net.json(\'https://example.com/data.json\')',
    '    cdcp.kv.set(\'lastFetch\', 1)',
    '```',
    '',
    '同步接口直接返回值；标了 `async` 的（`net.*`、`ai.*`、`tools.call`、`hooks.emit`）返回 Promise，Python 侧直接 `await` 等价物是同步阻塞调用。',
    '',
    '## 权限',
    '',
    '能力调用受 `data.json` 的 `permissions` 约束，没声明的用到就抛「权限不足」：',
    '',
    '| 权限 | 覆盖范围 |',
    '| --- | --- |',
    '| `net` | `net.*` |',
    '| `fs` | `fs.*`（仍然只能落在插件自己的数据目录） |',
    '| `tools` | `tools.register` / `tools.unregister`、`tools.call` 跨插件调用 |',
    '| `kv` | `kv.*` |',
    '| `config` | `config.*` |',
    '| `ai` | `ai.*` |',
    '| `store` | `store.patchSettings` |',
    '| `ui` | `ui.*` |',
    '| `log` | `log.*` |',
    '| `events` | `events.*` |',
    '| `hooks` | `hooks.register` / `hooks.unregister` |',
    '',
    `可用权限共 ${PERMISSIONS.size} 个：${[...PERMISSIONS].map((p) => `\`${p}\``).join('、')}。`,
    '',
  ];

  for (const [key, title, desc] of order) {
    const list = byGroup.get(key) || [];
    if (!list.length) continue;
    lines.push(`## ${title}（\`${key}.*\`，${list.length} 个）`, '');
    if (desc) lines.push(desc, '');
    lines.push(...apiTable(list), '');
  }

  return lines.join('\n');
}

/* ----------------------------- Hook 分组 ----------------------------- */
const HOOK_GROUPS = [
  ['message', '消息', '从发送、接收到渲染、编辑、删除的全流程'],
  ['context', '上下文', '构建请求上下文、裁剪、压缩、系统提示词'],
  ['request', '请求', '请求体构造、发送、响应、重试、中断'],
  ['response', '响应', '解析、渲染、工具调用识别、用量'],
  ['tool', '工具', '注册、调用前后、结果返回、轮次上限'],
  ['conv', '会话', '创建、切换、删除、重命名、置顶、移动、导出'],
  ['group', '分组', '分组增删改与排序'],
  ['settings', '设置', '读取、修改、重置、导入导出'],
  ['store', '存储', '读写盘与导入前后'],
  ['ui', '界面', '渲染、主题、语言、输入区、消息挂载'],
  ['net', '网络', '请求前后与错误'],
  ['app', '应用', '启动、就绪、心跳'],
  ['search', '搜索', '搜索与历史搜索'],
  ['usage', '用量', '用量统计与计费'],
  ['model', '模型', '模型选择与调用'],
  ['subagent', '子智能体', '运行与压缩前后'],
  ['attachment', '附件', '上传与打开前后'],
  ['plugin', '插件', '加载、卸载、启用、禁用'],
];

function hookDoc() {
  const byGroup = new Map();
  for (const [id, desc, patch] of HOOK_SPECS) {
    const key = String(id).split('.')[0];
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push([id, desc, patch]);
  }
  const known = new Set(HOOK_GROUPS.map(([k]) => k));
  const order = [...HOOK_GROUPS.filter(([k]) => byGroup.has(k)), ...[...byGroup.keys()].filter((k) => !known.has(k)).map((k) => [k, k, ''])];

  const lines = [
    '# CPL Hook 目录',
    '',
    `> 共 **${HOOK_SPECS.length} 个 hook**。标记「可改写」的，处理器返回值会合并回上下文，后续逻辑看到改写后的内容。`,
    '> 本页由 `scripts/gen-docs.mjs` 生成。',
    '',
    '## 用法',
    '',
    '```js',
    'module.exports = function (api) {',
    '  api.hooks.register({',
    '    hook: \'message.before_send\',',
    '    id: \'trim\',',
    '    // 返回对象 = 合并回 ctx（仅「可改写」的 hook 吃返回值）',
    '    handler: (ctx) => ({ content: String(ctx.content || \'\').trim() }),',
    '  });',
    '};',
    '```',
    '',
    '```json',
    '{',
    '  "id": "trim",',
    '  "actions": [{ "type": "message.before_send", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }],',
    '  "before": [], "after": []',
    '}',
    '```',
    '',
    'json 插件用 `type` 指定 hook、`event` 指定动作；js / py 插件用 `api.hooks.register({ hook, id, handler })` 动态注册，',
    '`api.hooks.emit(id, ctx)` 主动触发。详见 [[JSON 插件参考]] 与 [[JS 插件]]。',
    '',
  ];
  for (const [key, title, desc] of order) {
    const list = byGroup.get(key) || [];
    if (!list.length) continue;
    lines.push(`## ${title}（\`${key}.*\`，${list.length} 个）`, '');
    if (desc) lines.push(desc, '');
    lines.push('| Hook | 说明 | 可改写上下文 |', '| --- | --- | --- |');
    for (const [id, d, patch] of list) lines.push(`| \`${id}\` | ${d} | ${patch ? '是' : '否'} |`);
    lines.push('');
  }
  return lines.join('\n');
}

/* ----------------------------- 内置工具 ----------------------------- */
function toolDoc() {
  const lines = [
    '# 内置工具清单',
    '',
    `> v${VERSION} 内置 **${definitions.length} 个工具**，全部由内置插件 \`cdcptools\` 注册（命名空间 \`cdcptools\`），`,
    '> 模型侧仍然是裸名调用（`current_time` 等），与历史行为完全兼容。',
    '> 本页由 `scripts/gen-docs.mjs` 从 `server/cpl/builtin/tools/defs.cjs` 生成。',
    '',
    '| 工具 | 说明 |',
    '| --- | --- |',
  ];
  for (const d of definitions) {
    const f = d.function || {};
    const desc = String(f.description || '').replace(/\n/g, ' ').trim();
    // v1.19.1 起多数工具不再写 description（名字自解释，省前缀 token）。
    // 文档里补参数签名，至少让人知道怎么调。
    const props = f.parameters?.properties || {};
    const req = f.parameters?.required || [];
    const sig = Object.keys(props).map((k) => (req.includes(k) ? k : k + '?')).join(', ');
    const cell = desc || (sig ? `\`${sig}\`` : '无参数');
    lines.push(`| \`${f.name}\` | ${cell} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/* ----------------------------- 插件开发指南 ----------------------------- */
/* 正文统一放在 scripts/docs/plugin.mjs，这里只做引用与拼装。
 * 单页内容较长且相互引用，放在独立模块里更好维护。 */
import { pluginDoc, quickstartDoc, jsonDoc, jsDoc, tsDoc, langDoc, pyDoc, faqDoc } from './docs/plugin.mjs';

/* ----------------------------- 写文件 ----------------------------- */
function writeAll(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const pages = {
    'home.md': null,
    'cpl-plugin.md': pluginDoc(),
    'cpl-quickstart.md': quickstartDoc(),
    'cpl-json.md': jsonDoc(),
    'cpl-js.md': jsDoc(),
    'cpl-ts.md': tsDoc(),
    'cpl-langs.md': langDoc(),
    'cpl-python.md': pyDoc(),
    'cpl-faq.md': faqDoc(),
    'cpl-api.md': apiDoc(),
    'cpl-hooks.md': hookDoc(),
    'builtin-tools.md': toolDoc(),
  };
  for (const [name, body] of Object.entries(pages)) {
    if (body === null) continue;
    fs.writeFileSync(path.join(dir, name), body.replace(/\s+$/, '') + '\n');
    console.log('写入', path.relative(ROOT, path.join(dir, name)), body.split('\n').length, '行');
  }
  return pages;
}

const docs = writeAll(OUT);

/* wiki：文件名即页面标题，另加导航头 */
const wi = process.argv.indexOf('--wiki');
if (wi > 0) {
  const wdir = path.resolve(process.argv[wi + 1]);
  if (!fs.existsSync(wdir)) throw new Error('wiki 目录不存在：' + wdir);
  const NAV = [
    '> [[Home]] · [[快速开始]] · [[CPL 插件开发]] · [[JSON 插件参考]] · [[JS 插件]] · [[Python 插件]] · [[CPL 接口文档]] · [[CPL Hook 目录]] · [[内置工具]] · [[常见问题]]',
    '',
    '',
  ].join('\n');
  const wikiPages = {
    'Home.md': [
      '# Mindwave ChatBox Wiki',
      '',
      `基于 DeepSeek 官方 API 的本地全功能对话客户端。当前版本 **v${VERSION}**（uniqueVersion \`${UV}\`）。`,
      '',
      '## 从这里开始',
      '',
      '| 页面 | 内容 |',
      '| --- | --- |',
      '| [[快速开始]] | 5 分钟做一个「输入清理」插件：目录、`data.json`、`contents/*.json`、打包、安装、验证 |',
      `| [[CPL 插件开发]] | 插件包**完整目录结构**（\`data.json\` / \`contents/\` / \`scripts/\` / \`assets/\` / \`fav.png\`）、全部清单字段、六种写法、权限、依赖、**mixin 复用**、**界面扩展（片段与控件）**、调试 |`,
      '| [[JSON 插件参考]] | `contents/*.json` 逐字段参考：方法对象、action 对象、`event` 的三种形态、`{{…}}` 取值、执行顺序、常见报错 |',
      '| [[JS 插件]] | `scripts/*.js` 入口签名、`cdcp` 库、注册工具 / hook / 插件 API / UI、存储与网络、沙箱限制 |',
      '| [[TypeScript 插件]] | **推荐**：`scripts/*.ts` 类型擦除、ESM 改写、多文件、类型补全、支持与不支持的语法 |',
      '| [[Lua 与 Ruby 插件]] | `scripts/*.lua` / `*.rb` 长驻子进程、`cdcp` 库写法、解释器配置、排错 |',
      '| [[Python 插件]] | 设置里指定解释器、`import cdcp` 的三种写法、装饰器、调用全部接口、协议与生命周期、排错 |',
      `| [[CPL 接口文档]] | ${API_SPECS.length} 个 API 全表（按命名空间分组），含权限与调用示例 |`,
      `| [[CPL Hook 目录]] | ${HOOK_SPECS.length} 个 hook 全表，标注是否可改写上下文 |`,
      `| [[内置工具]] | ${definitions.length} 个内置工具的说明 |`,
      '| [[常见问题]] | 安装、版本条件、hook、js、py、运行环境的排错对照表 |',
      '',
      '## 一页看懂插件包',
      '',
      '```',
      'myplug/',
      '├─ data.json        清单（必需）：id / version / name / permissions / requires …',
      '├─ contents/        方法定义 *.json（json 插件的主体）',
      '│  └─ trim.json     { id, name, actions:[{type,event,args}], before, after }',
      '├─ scripts/         代码：*.ts / *.js / *.py / *.lua / *.rb（根目录才算入口）',
      '│  ├─ main.ts       import cdcp from \'cdcp\' … cdcp.run()',
      '│  ├─ main.js       老写法 module.exports = function (api) { … } 仍然可用',
      '│  └─ main.py       import cdcp … cdcp.run()',
      '├─ assets/          静态资源（可选）',
      '└─ fav.png          图标（可选）',
      '```',
      '',
      '打包时 \`data.json\` 必须在 zip 根目录：进入插件目录压缩，不要压外层文件夹。',
      '',
      '## 常用入口',
      '',
      '- 插件管理：程序内 `/cpl`',
      '- 设置：`/settings/general`（含 **Python 解释器**）、`/settings/model`、`/settings/gen`、`/settings/data`、`/settings/about`',
      '- 插件日志：`GET /api/cpl/logs?plugin=<id>&limit=200`',
      '- Python 探测：`POST /api/python/probe`、`GET /api/python/status`',
      '- 自检：`node scripts/check.mjs`',
      '',
    ].join('\n'),
    '快速开始.md': NAV + docs['cpl-quickstart.md'],
    'CPL 插件开发.md': NAV + docs['cpl-plugin.md'],
    'JSON 插件参考.md': NAV + docs['cpl-json.md'],
    'JS 插件.md': NAV + docs['cpl-js.md'],
    'TypeScript 插件.md': NAV + docs['cpl-ts.md'],
    'Lua 与 Ruby 插件.md': NAV + docs['cpl-langs.md'],
    'Python 插件.md': NAV + docs['cpl-python.md'],
    '常见问题.md': NAV + docs['cpl-faq.md'],
    'CPL 接口文档.md': NAV + docs['cpl-api.md'],
    'CPL Hook 目录.md': NAV + docs['cpl-hooks.md'],
    '内置工具.md': NAV + docs['builtin-tools.md'],
  };
  for (const [name, body] of Object.entries(wikiPages)) {
    fs.writeFileSync(path.join(wdir, name), body.replace(/\s+$/, '') + '\n');
    console.log('写入 wiki', name);
  }
}
