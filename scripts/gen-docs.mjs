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
    `> DeepSeek ChatBox v${VERSION}（uniqueVersion \`${UV}\`）· 共 **${API_SPECS.length} 个 API**、**${HOOK_SPECS.length} 个 hook**。`,
    '> 本页由 `scripts/gen-docs.mjs` 从 `server/cpl/catalog.cjs` 生成，改接口后重跑即可。',
    '',
    '## 怎么调',
    '',
    '插件方法、hook 处理器都会拿到一个 `api` 对象（js 插件）或 `host.api`（json / py 插件），按命名空间点下去就是接口：',
    '',
    '```js',
    'module.exports = {',
    '  async onLoad(api) {',
    '    api.log.info(\'插件已加载\', api.plugin.pkg().version);',
    '    const cfg = api.config.get(\'threshold\', 5);',
    '    const rows = await api.net.json(\'https://example.com/data.json\');',
    '    api.kv.set(\'lastFetch\', Date.now());',
    '  },',
    '};',
    '```',
    '',
    '同步接口直接返回值；标了 `async` 的（`net.*`、`ai.*`、`tools.call`、`hooks.emit`）返回 Promise。',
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
    'module.exports = {',
    '  hooks: {',
    '    // 返回对象 = 合并回 ctx；返回 false = 中断后续处理器',
    '    \'message.before_send\'(ctx) {',
    '      return { ctx: { ...ctx, content: ctx.content.trim() } };',
    '    },',
    '  },',
    '};',
    '```',
    '',
    '也可以用 `api.hooks.register({ id, handler })` 动态注册，`api.hooks.emit(id, ctx)` 主动触发。',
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
    lines.push(`| \`${f.name}\` | ${String(f.description || '').replace(/\n/g, ' ')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/* ----------------------------- 插件开发指南 ----------------------------- */
function pluginDoc() {
  return `# CPL 插件开发指南

> 适用于 DeepSeek ChatBox v${VERSION}。CPL（ChatBox Plugin Loader）是内置的扩展加载器，
> 支持 \`json\` / \`js\` / \`py\` 三种插件写法，插件以 zip 安装，可启停、卸载、热重载。

## 目录结构

\`\`\`
myplug/
├─ data.json        清单：id / version / name / description / author / permissions / requires …
├─ index.js         js 插件入口（json 插件可省略）
└─ assets/          图标等静态资源（可选）
\`\`\`

打包成 zip 后，在 **插件页 → 安装插件** 里选中即可。

## data.json

\`\`\`json
{
  "id": "myplug",
  "version": "1.0.0",
  "name": "示例插件",
  "description": "一句话说明这个插件做什么",
  "author": "you",
  "permissions": ["tools", "kv"],
  "requires": ["cdcptools@>=1.16.0"],
  "loadAfter": ["translator"],
  "loadBefore": ["logger"],
  "conflicts": ["oldplug"],
  "config": {
    "threshold": { "type": "number", "default": 5, "description": "触发阈值" }
  }
}
\`\`\`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| \`id\` | 是 | 命名空间，\`[a-z][a-z0-9_-]*\`，不可与内置插件重名 |
| \`version\` | 是 | 语义版本 \`MAJOR.MINOR.PATCH\`，版本条件按它逐段比较 |
| \`uniqueVersion\` | 否 | 唯一版本号；省略时按 \`version\` 派生（插件页会标注「派生」） |
| \`name\` / \`description\` / \`author\` | 否 | 展示用 |
| \`permissions\` | 否 | 能力白名单，见「权限」 |
| \`requires\` | 否 | 前置插件（硬依赖），不满足则不加载，并沿依赖链传递阻塞 |
| \`loadAfter\` / \`loadBefore\` | 否 | 软顺序，对方不存在就忽略 |
| \`conflicts\` | 否 | 冲突插件，同时启用会被拒绝 |
| \`config\` | 否 | 配置项 schema，\`api.config.get/set\` 按它读写与重置 |

## 三种写法

### js（能力最全）

\`\`\`js
module.exports = {
  async onLoad(api) {
    api.tools.register({
      name: 'word_count',
      description: '统计文本词数',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要统计的文本' } },
        required: ['text'],
      },
      async handler({ text }) {
        const n = String(text || '').trim().split(/\\s+/).filter(Boolean).length;
        return { ok: true, text: \`共 \${n} 个词\`, data: { words: n } };
      },
    });
  },
  onUnload(api) {
    api.tools.unregister('word_count');
  },
  hooks: {
    'message.before_send'(ctx) {
      return { ctx: { ...ctx, content: String(ctx.content || '').trim() } };
    },
  },
};
\`\`\`

### json（无代码，配置型）

\`\`\`json
{
  "id": "quickprompt",
  "version": "1.0.0",
  "slashCommands": [
    { "name": "翻译", "prompt": "把下面的内容翻译成中文：{{input}}" }
  ],
  "hooks": {
    "message.before_send": [{ "set": "content", "from": "content" }]
  }
}
\`\`\`

### py（受限 Python）

\`\`\`python
def on_load(api):
    api.log.info("hello from python")
\`\`\`

## 工具与命名空间

- 工具注册在插件自己的命名空间下，内部 ID 是 \`myplug:word_count\`。
- 模型侧只接受 \`[A-Za-z0-9_-]\`，所以下发给模型时写成 \`myplug__word_count\`，这是唯一的例外。
- 调用别的插件的工具要写完整 ID：\`api.tools.call('other:foo', args)\`；只写裸名只会命中自己。

## 依赖与版本条件

\`requires\` / \`loadAfter\` 里的写法：\`ns\`、\`ns@版本条件\`、\`@版本条件\`（省略命名空间时，插件内指向自己）。

| 写法 | 含义 |
| --- | --- |
| \`cdcptools\` | 任意版本 |
| \`cdcptools@>=1.16.0\` | 语义版本逐段比较（缺段补 0） |
| \`cdcptools@[1.16.0,1.20.0]\` | 闭区间，也支持 \`(a,b)\` \`[a,b)\` \`(a,b]\` |
| \`cdcptools@>=101605\` | 纯数字按 \`uniqueVersion\` 比较 |

版本不满足时插件不会加载，插件页会写明「前置 xxx 版本不满足 …（当前 1.16.4）」。
被禁用的前置会让依赖它的插件一起停下，重新启用后自动恢复。

## 调试

- 插件页右侧详情有「日志」分区，\`api.log.*\` 直接写在这里。
- 「实现」行会显示方法数 / hook 数 / 脚本数，注册失败会以红框标出原因。
- 修改插件后点「重新加载」即可热重载，不需要重启服务。
`;
}

/* ----------------------------- 写文件 ----------------------------- */
function writeAll(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const pages = {
    'home.md': null,
    'cpl-plugin.md': pluginDoc(),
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
    '> [[Home]] · [[CPL 接口文档]] · [[CPL Hook 目录]] · [[CPL 插件开发]] · [[内置工具]]',
    '',
    '',
  ].join('\n');
  const wikiPages = {
    'Home.md': [
      '# DeepSeek ChatBox Wiki',
      '',
      `基于 DeepSeek 官方 API 的本地全功能对话客户端。当前版本 **v${VERSION}**（uniqueVersion \`${UV}\`）。`,
      '',
      '## 文档',
      '',
      '| 页面 | 内容 |',
      '| --- | --- |',
      `| [[CPL 插件开发]] | 插件包结构、\`data.json\` 字段、三种写法、依赖与版本条件、调试 |`,
      `| [[CPL 接口文档]] | ${API_SPECS.length} 个 API 全表（按命名空间分组），含权限与调用示例 |`,
      `| [[CPL Hook 目录]] | ${HOOK_SPECS.length} 个 hook 全表，标注是否可改写上下文 |`,
      `| [[内置工具]] | ${definitions.length} 个内置工具的说明 |`,
      '',
      '## 常用入口',
      '',
      '- 插件管理：程序内 `/cpl`',
      '- 设置：`/settings/general`、`/settings/model`、`/settings/gen`、`/settings/data`、`/settings/about`',
      '- 自检：`node scripts/check.mjs`',
      '',
    ].join('\n'),
    'CPL 插件开发.md': NAV + docs['cpl-plugin.md'],
    'CPL 接口文档.md': NAV + docs['cpl-api.md'],
    'CPL Hook 目录.md': NAV + docs['cpl-hooks.md'],
    '内置工具.md': NAV + docs['builtin-tools.md'],
  };
  for (const [name, body] of Object.entries(wikiPages)) {
    fs.writeFileSync(path.join(wdir, name), body.replace(/\s+$/, '') + '\n');
    console.log('写入 wiki', name);
  }
}
