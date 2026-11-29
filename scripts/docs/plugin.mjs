/* CPL 文档正文（插件开发指南 / 快速开始 / JSON / JS / Python / 排错）
 * 由 scripts/gen-docs.mjs 引用；数字全部从源码派生，不手写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { HOOK_SPECS, API_SPECS } = require(path.join(ROOT, 'server/cpl/catalog.cjs'));
const { PERMISSIONS } = require(path.join(ROOT, 'server/cpl/package.cjs'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const VERSION = pkg.version;
const UV = pkg.uniqueVersion;
const HOOK_COUNT = HOOK_SPECS.length;
const API_COUNT = API_SPECS.length;
const HOOK_IDS = new Set(HOOK_SPECS.map(([id]) => id));

/** 挑几个真实存在的 hook 做例子，避免文档里的示例名在版本演进后失效 */
const pickHook = (want, fallback) => (HOOK_IDS.has(want) ? want : fallback);

const H_SEND = pickHook('message.before_send', HOOK_SPECS[0][0]);
const H_RECV = pickHook('message.after_receive', HOOK_SPECS[0][0]);
const H_PROMPT = pickHook('context.system_prompt', HOOK_SPECS[0][0]);

/* ============================== 插件开发指南 ============================== */

export function pluginDoc() {
  return `# CPL 插件开发指南

> 适用于 DeepSeek ChatBox **v${VERSION}**（uniqueVersion \`${UV}\`）。
> CPL（ChatBox Plugin Loader）是内置的扩展加载器，插件以 **zip** 安装，可启停、卸载、热重载。
> 一共三种写法：**json**（写在 \`contents/\`）、**js**（写在 \`scripts/\`）、**py**（写在 \`scripts/\`，可 \`import cdcp\`）。

## 1. 插件包长什么样

\`\`\`
myplug/
├─ data.json              清单：id / version / name / permissions / requires …（**必需**）
├─ contents/              方法定义，*.json —— json 插件的主体
│  └─ trim.json
├─ scripts/               代码：*.js 或 *.py
│  ├─ main.js
│  └─ main.py
├─ assets/                静态资源（可选）
└─ fav.png                图标（data.json 的 icon 默认就找它）
\`\`\`

只有 \`data.json\` 是必需的，其余按写法取舍：

| 写法 | 需要的文件 | 能做什么 |
| --- | --- | --- |
| json | \`data.json\` + \`contents/*.json\` | 在 hook 上做声明式的改写 / 调 API，不写代码 |
| js | \`data.json\` + \`scripts/*.js\` | 完整能力：注册工具、hook、API、UI，调用全部 ${API_COUNT} 个接口 |
| py | \`data.json\` + \`scripts/*.py\` | 同 js（\`import cdcp\` 后拥有同一套接口），适合已有 Python 脚本 |
| 混合 | 三者可同时存在 | json 方法与 js / py 脚本一起加载，注册表合并 |

> 打包：把 \`myplug/\` 目录里的内容（不是外层目录）压成 zip，\`data.json\` 必须在 zip 根。然后在 **插件页 → 安装插件** 选中。

## 2. \`data.json\`

\`\`\`json
{
  "id": "myplug",
  "version": "1.0.0",
  "name": "示例插件",
  "description": "一句话说明这个插件做什么",
  "author": "you",
  "homepage": "",
  "license": "MIT",
  "icon": "fav.png",
  "keywords": ["示例", "翻译"],
  "permissions": ["tools", "kv", "log"],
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
| \`id\` | **是** | 插件命名空间，\`[A-Za-z_][A-Za-z0-9_.-]*\`；不能用保留名 \`cdcp\` / \`cdcptools\` / \`cpl\` |
| \`version\` | **是**（与 \`uniqueVersion\` 至少一个） | 语义版本 \`MAJOR.MINOR.PATCH\`；版本条件按它逐段比较 |
| \`uniqueVersion\` | 否 | 唯一版本号（纯数字）。省略时由 \`version\` 自动派生，插件页会标「派生」 |
| \`name\` / \`description\` / \`author\` / \`homepage\` / \`license\` / \`keywords\` / \`icon\` | 否 | 展示用 |
| \`permissions\` | 否 | 能力白名单，见「6. 权限」 |
| \`requires\` | 否 | 硬依赖：没装 / 版本不满足 / 被禁用 → 本插件不加载，并沿依赖链传递阻塞 |
| \`loadAfter\` / \`loadBefore\` | 否 | 软顺序偏好，对方不存在就忽略 |
| \`conflicts\` | 否 | 声明冲突的插件名，同时启用会报冲突 |
| \`config\` | 否 | 配置项 schema，\`api.config.get/set\` 的默认值来源 |

\`uniqueVersion\` 的算法（**不要手算**，让程序生成）：\`MAJOR\` 1 位 + \`MINOR\` 3 位 + \`PATCH\` 2 位，逐段补零拼接：
\`1.16.6 → 1 016 06 → 101606\`、\`1.2.0 → 100200\`、\`2.0.0 → 200000\`。

## 3. \`contents/*.json\` —— 方法定义

这是 json 插件的全部内容。**一个文件可以是一个对象（一个方法），也可以是对象数组（多个方法）**。

\`\`\`json
{
  "id": "trim",
  "name": "去掉首尾空白",
  "description": "发送前清理用户输入",
  "actions": [
    {
      "type": "${H_SEND}",
      "event": "ctx.set",
      "args": [{ "content": "{{content}}" }]
    }
  ],
  "before": [],
  "after": []
}
\`\`\`

### 3.1 字段

| 字段 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| \`id\` | **是** | string | 方法 id，插件内唯一；只允许字母数字与 \`_ . -\`，不能以数字开头。缺省时取 \`name\` |
| \`name\` | 否 | string | 展示名，默认等于 \`id\` |
| \`description\` | 否 | string | 说明，最长 400 字 |
| \`actions\` | **是** | array | 至少一条；每条是「某个 hook 被触发时做什么」 |
| \`before\` | 否 | string[] | 同一 hook 内的执行顺序：排在这些处理器之前 |
| \`after\` | 否 | string[] | 同一 hook 内的执行顺序：排在这些处理器之后 |

\`actions[]\` 里的每一项：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| \`type\` | **是** | 触发它的 hook 名，**必须存在于 [[CPL Hook 目录]]**（写错会直接报「不是已知 hook」）。可以带命名空间：\`otherplug@>=1.0.0:method\` |
| \`event\` | **是** | 触发后要做什么，见 3.2 |
| \`args\` | 否 | 传给 \`event\` 的参数数组。字符串里的 \`{{a.b}}\` 会从 ctx 取值（整串就是一个占位符时保留原类型，否则做字符串替换） |
| \`when\` | 否 | **预留字段，当前版本不参与求值** |

> 目前共 **${HOOK_COUNT} 个 hook**，完整清单见 [[CPL Hook 目录]]。

### 3.2 \`event\` 的三种含义

加载时按名字判定，优先级从高到低：

1. **是 API**（在接口目录里，如 \`log.info\`、\`net.post\`、\`kv.set\`、\`ui.toast\`）→ 直接调用它，返回值丢弃；
2. **是 hook**（如 \`context.system_prompt\`）→ 转而触发那个 hook；
3. **都不是** → 当作插件自定义事件派发（事件名自动加前缀 \`myplug:event\`）。

另外有两个约定名字专门用来**改写上下文**：

| \`event\` | 行为 |
| --- | --- |
| \`ctx.set\` / \`context.set\` | \`args[0]\` 必须是一个对象，会被合并进 ctx；这是 json 插件改写的唯一出口 |

> 改写型 hook 返回的对象会合并回上下文，只有标注「可改写」的 hook 才吃返回值。

### 3.3 可用的 ctx 字段

不同 hook 的 ctx 不一样，常用的有：

| hook | ctx 里的关键字段 |
| --- | --- |
| \`${H_SEND}\` | \`content\`（文本）、\`convId\`、\`message\` |
| \`${H_RECV}\` | \`content\`、\`reasoning\`、\`usage\`、\`message\` |
| \`${H_PROMPT}\` | \`systemPrompt\`、\`messages\` |

### 3.4 示例

**a) 发送前去掉首尾空白**（\`contents/trim.json\`）

\`\`\`json
{
  "id": "trim",
  "actions": [
    { "type": "${H_SEND}", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }
  ]
}
\`\`\`

> \`args\` 里的字符串如果**整串**就是 \`{{...}}\`，会保留原始类型（数字还是数字）；混在句子里则做字符串替换。

**b) 收到助手消息后写日志**（不需要改写，纯副作用）

\`\`\`json
{
  "id": "log_reply",
  "actions": [
    {
      "type": "${H_RECV}",
      "event": "log.info",
      "args": ["收到回复，长度 {{content}}"]
    }
  ]
}
\`\`\`

**c) 一个文件放多个方法**（数组）

\`\`\`json
[
  {
    "id": "trim",
    "actions": [{ "type": "${H_SEND}", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }]
  },
  {
    "id": "count",
    "actions": [{ "type": "${H_SEND}", "event": "kv.incr", "args": ["sent"] }]
  }
]
\`\`\`

**d) 控制同一 hook 内的顺序**

\`\`\`json
{
  "id": "after_others",
  "before": [],
  "after": ["myplug:trim"],
  "actions": [{ "type": "${H_SEND}", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }]
}
\`\`\`

> \`before\` / \`after\` 写的是**处理器 id**：本插件的方法写 \`方法id\`，别的插件写 \`ns:方法id\`，也可以用 \`ns@>=版本:方法id\`。

## 4. \`scripts/*.js\`

js 插件的入口是一个函数，加载时被调用一次，拿到能力桥 \`api\`：

\`\`\`js
module.exports = function (api) {
  api.log.info('插件已加载', api.getPluginInfo?.().version);

  // 注册工具（会以 ns__name 下发给模型，内部 ID 是 ns:name）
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

  // 注册 hook：返回对象 = 合并进 ctx
  api.hooks.register({
    hook: '${H_SEND}',
    id: 'trim',
    handler: (ctx) => ({ content: String(ctx.content || '').trim() }),
  });

  // 注册自己的 API，别的插件用 'myplug:check' 调
  api.apis.register({
    id: 'check',
    description: '自检',
    fn: () => 'ok',
  });
};
\`\`\`

要点：

- 支持 \`module.exports = function (api) {}\`，也支持 \`module.exports = async (api) => {}\`（返回值可以是 Promise，加载会等它）。
- 脚本顶层可以执行任意同步代码；**不要**在顶层 await。
- \`require\` 只放行 \`crypto / path / url / querystring / buffer / util / zlib\`，其余请用 \`api.*\`。
- 每次「重新加载」都会重建沙箱，模块级变量不会保留；持久数据放 \`api.kv\`。

## 5. \`scripts/*.py\`

用内置的 \`cdcp\` 包，与 js 拥有同一套接口：见 [[Python 插件]]。最小例子：

\`\`\`python
import cdcp

@cdcp.hook('${H_SEND}')
def trim(ctx):
    return {'content': (ctx.get('content') or '').strip()}

@cdcp.tool(name='word_count', description='统计词数')
def word_count(text=''):
    return {'ok': True, 'text': str(len(str(text).split()))}

cdcp.run()
\`\`\`

## 6. 权限

能力调用受 \`data.json\` 的 \`permissions\` 约束，没声明的用到就抛「权限不足：插件 x 未声明 y 权限」：

| 权限 | 覆盖范围 |
| --- | --- |
| \`net\` | \`net.*\` |
| \`fs\` | \`fs.*\`（仍然只能落在插件自己的数据目录） |
| \`tools\` | \`tools.register\` / \`tools.unregister\` / \`tools.call\` |
| \`kv\` | \`kv.*\` |
| \`config\` | \`config.*\` |
| \`ai\` | \`ai.*\` |
| \`store\` | \`store.*\` |
| \`ui\` | \`ui.*\` |
| \`log\` | \`log.*\` |
| \`events\` | \`events.*\` |
| \`hooks\` | \`hooks.register\` / \`hooks.unregister\` / \`hooks.emit\` |

可用权限共 ${PERMISSIONS.size} 个：${[...PERMISSIONS].map((p) => `\`${p}\``).join('、')}。

## 7. 依赖与版本条件

\`requires\` / \`loadAfter\` / \`loadBefore\` / \`conflicts\` 里的写法：

| 写法 | 含义 |
| --- | --- |
| \`cdcptools\` | 任意版本 |
| \`cdcptools@>=1.16.0\` | 按语义版本逐段比较，缺段补 0（\`1.16\` ≡ \`1.16.0\`） |
| \`cdcptools@[1.16.0,1.20.0]\` | 闭区间；也支持 \`(a,b)\` \`[a,b)\` \`(a,b]\` |
| \`cdcptools@>=101606\` | 纯数字按 \`uniqueVersion\` 比较（BigInt，不会掉精度） |
| \`@>=1.16.0\` | 省略命名空间，插件内指向自己 |

**两套比较空间互不折算**：写 \`1.16.6\` 就比 \`version\`，写 \`101606\` 就比 \`uniqueVersion\`。
版本不满足时插件不加载，插件页会写明「前置 xxx 版本不满足 …（当前 v1.16.6 #101606）」。
前置被禁用会让依赖它的插件一起停下，重新启用后「全部重载」即恢复。

## 8. 安装、启停与调试

- 安装：插件页 → 安装插件 → 选 zip。同名 \`id\` 视为升级，旧注册先卸掉再装新的。
- 启停：插件页开关。禁用前置会级联停掉依赖它的插件（保留用户的启用状态）。
- 重载：插件页「重新加载」，不需要重启服务。
- 日志：详情页右侧「日志」，\`api.log.*\` / \`cdcp.log.*\` 直接写在这里。
- 自检：\`node scripts/check.mjs\`，会校验接口目录与实现是否一致、内置插件数量等。
`;
}

/* ================================ 快速开始 ================================ */

export function quickstartDoc() {
  return `# 快速开始：写第一个插件

> 5 分钟做一个「发送前自动加一句前缀」的 json 插件，不需要写代码。

## 1. 建目录

\`\`\`
prefixplug/
├─ data.json
└─ contents/
   └─ prefix.json
\`\`\`

注意：**没有** \`scripts/\`，纯 json 插件只用这两个文件。

## 2. \`data.json\`

\`\`\`json
{
  "id": "prefixplug",
  "version": "1.0.0",
  "name": "加前缀",
  "description": "发送前在消息前面加一句要求",
  "author": "you"
}
\`\`\`

## 3. \`contents/prefix.json\`

\`\`\`json
{
  "id": "prefix",
  "name": "加前缀",
  "description": "拼接一段固定文本",
  "actions": [
    {
      "type": "${H_SEND}",
      "event": "ctx.set",
      "args": [{ "content": "请用中文回答：{{content}}" }]
    }
  ],
  "before": [],
  "after": []
}
\`\`\`

拆开看这一行：

- \`type\` = **什么时候**：用户消息写入会话前（hook 名，必须是 [[CPL Hook 目录]] 里存在的）；
- \`event\` = **做什么**：\`ctx.set\` 表示「把 args[0] 合并进上下文」，这是 json 插件唯一的改写出口；
- \`args\` = **用什么值**：\`{{content}}\` 从 ctx 取当前文本。**混在字符串里**会做文本替换（结果变成 \`请用中文回答：你好\`）；如果整个字符串只有 \`{{content}}\`，则保留原始类型。

> json 插件能做的是「取值 + 拼接 + 调接口」。像 \`strip()\`、正则替换这类**计算**做不了，得写 js / py（见第 6 节）。

## 4. 打包

进入插件目录再压，让 \`data.json\` 位于 zip 根：

\`\`\`bash
cd prefixplug && zip -r ../prefixplug.zip .
\`\`\`

## 5. 安装并验证

1. 程序内打开 \`/cpl\`；
2. 「安装插件」选 \`prefixplug.zip\`；
3. 列表里出现「加前缀」，状态 \`enabled\`；
4. 点详情：「实现」显示 \`1 方法 / 0 脚本\`，「日志」没有报错；
5. 随便发一条消息，看会话里存的是不是带上了前缀。

## 6. 需要真正的计算？换 js / py

\`\`\`js
// scripts/main.js —— 删掉 contents/，只留这个
module.exports = function (api) {
  api.hooks.register({
    hook: '${H_SEND}',
    id: 'trim',
    handler: (ctx) => ({ content: String(ctx.content || '').trim() }),
  });
};
\`\`\`

\`\`\`python
# scripts/main.py —— 能力与上面等价
import cdcp

@cdcp.hook('${H_SEND}')
def trim(ctx):
    return {'content': (ctx.get('content') or '').strip()}

cdcp.run()
\`\`\`

同一个 \`id\` 重新安装就是升级，旧注册会先卸掉。

## 接下来

- [[JSON 插件参考]]：\`contents/*.json\` 每个字段的准确语义与判定规则
- [[CPL 插件开发]]：完整包结构、\`data.json\` 全字段、权限、依赖与版本条件
- [[JS 插件]]：注册工具 / hook / 插件 API / UI
- [[Python 插件]]：\`import cdcp\` 的写法与解释器配置
- [[CPL Hook 目录]]：${HOOK_COUNT} 个 hook 全表
- [[CPL 接口文档]]：${API_COUNT} 个 API 全表
`;
}

/* ============================== JSON 插件参考 ============================== */

export function jsonDoc() {
  return `# JSON 插件参考（\`contents/*.json\`）

> json 插件 = \`data.json\` + \`contents/\` 下的若干 \`.json\`。不写代码，靠声明把 hook 接到 API 上。

## 文件组织

\`\`\`
contents/
├─ trim.json         一个对象 = 一个方法
├─ hooks.json        一个数组 = 多个方法
└─ extra.json        可以有很多个文件，最终合并成一张方法表
\`\`\`

加载顺序按文件名，\`id\` 在整包内必须唯一（重复会直接安装失败：\`方法 id 重复：xxx\`）。

## 方法对象

\`\`\`json
{
  "id": "方法id",
  "name": "展示名",
  "description": "说明",
  "actions": [
    { "type": "hook名", "event": "动作", "args": [] }
  ],
  "before": [],
  "after": []
}
\`\`\`

| 字段 | 必填 | 校验规则 |
| --- | --- | --- |
| \`id\` | 是 | \`[A-Za-z_][A-Za-z0-9_.-]*\`；同一插件内唯一 |
| \`name\` | 否 | ≤80 字 |
| \`description\` | 否 | ≤400 字 |
| \`actions\` | 是 | 非空；每项必须有 \`type\` 与 \`event\` |
| \`before\` / \`after\` | 否 | 字符串数组，元素是处理器 id |

## action 对象

\`\`\`json
{
  "type": "${H_SEND}",
  "event": "log.info",
  "args": ["长度 {{content}}"],
  "when": null
}
\`\`\`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| \`type\` | 是 | hook 名。既可以是裸名（\`message.before_send\`），也可以带命名空间与版本条件（\`other@>=1.0.0:method\`）。**必须是已注册的 hook**，否则安装失败 |
| \`event\` | 是 | 动作，判定见下 |
| \`args\` | 否 | 参数；非数组会包成单元素数组；支持 \`{{ctx.path}}\` |
| \`when\` | 否 | 预留，不参与求值 |

### \`event\` 的判定顺序

1. **API**：名字在接口目录里（\`log.info\`、\`kv.set\`、\`net.post\`、\`ui.toast\`、\`tools.call\` …）→ 调用，参数摊开传入；
2. **hook**：名字在 hook 目录里 → 转而 \`emit\` 那个 hook，ctx 是「当前 ctx + args + from」；
3. **其它**：当作插件私有事件派发，事件名 \`<插件id>:<event>\`，需要 \`events\` 权限。

\`ctx.set\` / \`context.set\` 是特例：不走上面三步，直接把 \`args[0]\` 作为 patch 返回给 hook 分发器。

### \`{{…}}\` 取值规则

| 写法 | 结果 |
| --- | --- |
| \`"{{content}}"\` | 整串是占位符 → **保留原类型**（对象还是对象，数字还是数字） |
| \`"长度是 {{content.length}}"\` | 混在文本里 → 替换为字符串，取不到值就替换成空串 |
| \`"{{message.role}}"\` | 支持点路径 |

## 完整示例：翻译前缀 + 计数

\`\`\`json
[
  {
    "id": "add_prefix",
    "name": "加前缀",
    "actions": [
      {
        "type": "${H_SEND}",
        "event": "ctx.set",
        "args": [{ "content": "请用中文回答：{{content}}" }]
      }
    ]
  },
  {
    "id": "count_sent",
    "name": "统计发送次数",
    "actions": [
      { "type": "${H_SEND}", "event": "kv.incr", "args": ["sent", 1] },
      { "type": "${H_SEND}", "event": "log.info", "args": ["已发送 {{content}}"] }
    ]
  }
]
\`\`\`

对应 \`data.json\` 必须声明权限：

\`\`\`json
{
  "id": "demo",
  "version": "1.0.0",
  "name": "json 示例",
  "permissions": ["kv", "log"]
}
\`\`\`

## 执行顺序

同一个 hook 上可能挂很多处理器，顺序是：

1. \`before\` / \`after\` 声明的相对顺序（拓扑排序）；
2. 无声明时按注册顺序（同一插件的多个方法按 \`id\` 的注册次序）；
3. 某一处理器抛错不会中断整条链，只记日志并累计熔断计数（连续 5 次失败熔断 60s）。

## 常见错误

| 报错 | 原因 |
| --- | --- |
| \`方法 id 重复：xxx\` | 两个文件里写了同一个 \`id\` |
| \`type 不是已知 hook：xxx\` | hook 名拼错，或该版本还没这个 hook |
| \`event 不是可调用的 API：xxx\` | \`event\` 写成 API 但路径不对（如 \`log.infoo\`） |
| \`权限不足：插件 x 未声明 kv 权限\` | \`data.json\` 漏了 \`permissions\` |
`;
}

/* =============================== JS 插件 =============================== */

export function jsDoc() {
  return `# JS 插件

> \`scripts/*.js\` 在沙箱（\`vm\`）里执行，拥有全部 ${API_COUNT} 个接口。安全边界是「防手滑」，不是「防恶意」——插件属于本地可信代码，请自行审查来源。

## 入口

\`\`\`js
module.exports = function (api) {
  // 初始化：注册工具 / hook / API / UI
};
\`\`\`

- 也支持 \`module.exports = async (api) => {}\`，返回值是 Promise 时加载会等它完成；
- 一个插件可以有多个 \`.js\`，**按文件名顺序**依次执行，各自独立的 \`module\` 作用域；
- 顶层不要用 \`await\`，不要开长驻定时器（重载后旧沙箱会被丢弃）。

## 注册工具

\`\`\`js
api.tools.register({
  name: 'word_count',                    // 只允许 [A-Za-z0-9_-]，1~48 字符
  description: '统计文本词数',
  parameters: {                          // JSON Schema
    type: 'object',
    properties: { text: { type: 'string', description: '要统计的文本' } },
    required: ['text'],
  },
  async handler({ text }) {
    return { ok: true, text: '共 3 个词', data: { words: 3 } };
  },
  order: 0,
});
\`\`\`

- 内部 ID 是 \`插件id:工具名\`；下发给模型时变成 \`插件id__工具名\`（模型只接受 \`[A-Za-z0-9_-]\`，这是唯一的例外）；
- 处理器的返回值统一成 \`{ ok, text, data? }\`，\`text\` 是给模型看的正文；
- 调用别的插件的工具写全名：\`await api.tools.call('other:foo', {})\`。

## 注册 hook

\`\`\`js
api.hooks.register({
  hook: '${H_SEND}',
  id: 'trim',
  before: [],            // 也可写别的处理器 id
  after: [],
  handler: (ctx) => ({ content: String(ctx.content || '').trim() }),
});
\`\`\`

- 返回对象 = 合并进 ctx（只有标注「可改写」的 hook 才吃返回值）；
- 返回 \`null\` / \`undefined\` = 不改；
- 处理器的超时是 5s，超时按失败计（连续 5 次熔断 60s）。

## 注册插件 API

\`\`\`js
api.apis.register({
  id: 'check',
  description: '自检',
  fn: async () => ({ ok: true }),
});
// 别的插件：api.tools.call(...) 之外，直接用 'myplug:check' 引用
\`\`\`

## 订阅事件 / 发事件

\`\`\`js
api.events.on('myplug:ready', (payload) => {});
api.events.emit('myplug:ready', { at: Date.now() });
\`\`\`

事件名自动加插件前缀，插不进别人的命名空间。

## 存储

\`\`\`js
api.kv.set('last', Date.now());        // 落 _kv.json，延迟 300ms 合并写盘
api.config.get('threshold', 5);        // 落 _config.json，默认值来自 data.json 的 config
api.cache.set('hot', 1, 60);           // 进程内 TTL，重启即失效
\`\`\`

## 网络

\`\`\`js
const r = await api.net.fetch('https://example.com/api', { method: 'POST', json: { a: 1 } });
if (r.ok) api.log.info(r.status, r.json);
\`\`\`

## UI

\`\`\`js
api.ui.toast('已保存');
api.ui.addSettingsSection({ id: 'myplug', title: '我的插件', rows: [] });
\`\`\`

## 约束

| 限制 | 值 |
| --- | --- |
| 单脚本体积 | 2 MB |
| 单次执行超时 | 10s（hook 5s / 工具 120s） |
| 允许的 \`require\` | \`crypto\` \`path\` \`url\` \`querystring\` \`buffer\` \`util\` \`zlib\` |
| 存档容量 | 4000 个文件 / 64 MB |

## 最小可用模板

\`\`\`js
module.exports = function (api) {
  api.log.info('hello');
  api.tools.register({
    name: 'ping',
    description: '返回 pong',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => ({ ok: true, text: 'pong' }),
  });
};
\`\`\`
`;
}

/* ============================== Python 插件 ============================== */

export function pyDoc() {
  return `# Python 插件

> \`scripts/*.py\` 由一个长驻的 Python 子进程执行，通过 JSON Lines 双工协议与宿主通信。
> 插件脚本里 \`import cdcp\` 就能拿到**与 js 插件同一套接口**（${API_COUNT} 个 API、${HOOK_COUNT} 个 hook）。

## 1. 指定 Python 解释器

在 **设置 → 通用 → Python 解释器** 里填路径，例如：

\`\`\`
K:\\Python314\\python.exe
\`\`\`

- 留空 = 自动探测（Windows 依次试 \`python\` / \`python3\` / \`py\`）；
- **填了路径就只认它**，找不到会明确报错，不会偷偷换一个版本；
- 改完不需要重启服务，插件页点「重新加载」即生效；
- 当前生效的解释器会显示在输入框下方（路径 + 版本号）。

也可以用接口确认：

\`\`\`bash
curl -s -X POST localhost:17321/api/python/probe -H "Content-Type: application/json" -d '{"path":""}'
curl -s localhost:17321/api/python/status
\`\`\`

## 2. 最小例子

\`\`\`python
# scripts/main.py
import cdcp

@cdcp.hook('${H_SEND}')
def trim(ctx):
    return {'content': (ctx.get('content') or '').strip()}

@cdcp.tool(name='word_count', description='统计词数')
def word_count(text=''):
    return {'ok': True, 'text': str(len(str(text).split()))}

cdcp.run()
\`\`\`

\`data.json\`：

\`\`\`json
{
  "id": "pyplug",
  "version": "1.0.0",
  "name": "Python 示例",
  "permissions": ["kv", "log", "tools", "hooks"]
}
\`\`\`

## 3. \`import\` 的三种写法

\`\`\`python
import cdcp                      # cdcp.kv.get('k')
from cdcp import hook, tool, kv  # kv.get('k')
from cdcp.kv import get, set     # 直接取方法（与 CPL 接口同名）
from cdcp import api             # api.kv.get('k')，对象式入口
\`\`\`

\`cdcp.api\` 是对象式代理：\`cdcp.api.net.post(url, body)\` 等价于 \`cdcp.net.post(url, body)\`，也等价于 js 的 \`api.net.post(url, body)\`。

## 4. 装饰器

| 装饰器 | 作用 |
| --- | --- |
| \`@cdcp.hook(hook名, id=None, before=None, after=None)\` | 声明 hook。函数收 \`ctx\` dict，返回 dict 即 patch |
| \`@cdcp.tool(name=None, description="", parameters=None)\` | 声明工具。函数收关键字参数，返回值同 js 的 \`{ok,text,data}\` |
| \`@cdcp.api_route(id, description="")\` | 声明插件 API，别的插件用 \`插件id:id\` 调用 |
| \`cdcp.ui.declare(slot, id, **kw)\` | 声明式 UI 扩展 |

> 装饰器名与 \`cdcp.api\` 模块不冲突：声明 API 用 \`api_route\`，\`api\` 留给对象式入口。

## 5. 调用宿主接口

\`\`\`python
import cdcp

def on_load():
    cdcp.log.info('启动', cdcp.get('plugin.version'))
    cdcp.kv.set('boot', 1)
    rows = cdcp.net.get('https://example.com/data.json')
    cdcp.config.set('threshold', 8)

    ans = cdcp.ai.chat([{'role': 'user', 'content': '你好'}])
    out = cdcp.tools.call('cdcptools:current_time', {})

    cdcp.events.emit('ready', {'at': 1})
    cdcp.ui.declare('settings.section', 'pyplug', title='Python 示例')
\`\`\`

- 所有接口名见 [[CPL 接口文档]]，**点号路径就是方法路径**；
- 权限照样生效：没在 \`data.json\` 里声明的能力会抛 \`CplError: 权限不足…\`；
- \`cdcp.get('a.b')\` 用来读非函数的属性（如 \`plugin.uniqueVersion\`、\`cpl.version\`）。

## 6. 协议与生命周期

\`\`\`
宿主 → py   init / hook / tool / api / rpc-res / shutdown
py → 宿主   ready / rpc / done / log
\`\`\`

- 插件脚本加载时被 \`runpy\` 执行一次（\`__name__ = "__plugin__"\`）；
- **脚本最后必须调 \`cdcp.run()\`**，它会上报注册项并进入主循环；
- 主循环里 hook/tool/api 在**单工作线程**排队执行，保证插件状态不被并发打乱；读 stdin 是另一个线程，所以处理器里可以安全地同步调用宿主 API；
- 卸载 / 重载插件时会先发 \`shutdown\` 再关闭进程，不会残留。

## 7. 注意事项

| 事项 | 说明 |
| --- | --- |
| \`print\` | **不要用**。stdout 是协议通道，请用 \`cdcp.log.info(...)\` |
| 依赖第三方库 | 装在你指定的解释器里（\`python -m pip install xxx\`），插件运行环境就是那个解释器 |
| 超时 | 初始化 15s；hook 5s；工具 120s；宿主 API 单次 30s |
| 异常 | 会回传成 \`done.ok=false\`，traceback 写进插件日志 |
| 多脚本 | 同一个插件的多个 \`.py\` 在同一个进程里按文件名顺序加载，共享 \`cdcp\` 的注册表 |
| 老式脚本 | 不 \`import cdcp\` 的脚本按「一次性」处理：宿主喂一个 JSON、脚本吐一个 JSON（兼容旧写法，能力受限） |

## 8. 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| \`找不到可用的 python\` | 设置里填的路径不存在，或没装 Python。去设置页点「检测」看具体报错 |
| \`python 插件初始化失败\` | 脚本 import 阶段抛异常，日志里有完整 traceback |
| hook 不触发 | 检查 \`@cdcp.hook\` 的名字是否存在于 [[CPL Hook 目录]]，以及 \`data.json\` 是否声明了 \`hooks\` 权限 |
| 工具报「没有注册名为 x 的工具」 | 装饰器里的 \`name\` 与调用名不一致 |
| 调用 API 报权限不足 | \`data.json\` 的 \`permissions\` 漏了对应项 |
`;
}

/* ================================ 排错 FAQ ================================ */

export function faqDoc() {
  return `# 常见问题与排错

## 安装类

**Q：zip 传上去报「缺少 data.json」**
A：\`data.json\` 必须在 zip 根目录。压的时候要进入插件目录再压，不要压外层文件夹。

**Q：报「插件 id 不能使用保留命名空间」**
A：\`cdcp\` / \`cdcptools\` / \`cpl\` 是内置插件的命名空间，换个名字。

**Q：报「缺少 version」**
A：\`data.json\` 至少要给 \`version\`（\`MAJOR.MINOR.PATCH\`）或 \`uniqueVersion\`（纯数字）之一。建议只写 \`version\`，唯一版本号由程序派生。

## 版本与依赖

**Q：\`@>=1.16.3\` 和 \`@>=101603\` 一样吗？**
A：不一样，也不会互相折算。前者逐段比较插件的 \`version\` 字段，后者比较 \`uniqueVersion\`。写哪种就跟哪种字段对齐。

**Q：前置装好了，插件还是「未加载：缺少前置插件」**
A：前置被**禁用**时也是这个结果。到插件页看前置的状态，启用后点「全部重载」。

**Q：改了前置版本，依赖它的插件不动了**
A：版本条件不再满足就会阻塞，同时沿 \`requires\` 传递到所有下游。调整条件或升级插件后重载。

## hook / json 插件

**Q：\`type 不是已知 hook\`**
A：hook 名拼错，或当前版本没这个 hook。以 [[CPL Hook 目录]] 为准（共 ${HOOK_COUNT} 个）。

**Q：json 插件改了值但没生效**
A：只有标注「可改写」的 hook 吃返回值。检查两件事：\`event\` 是不是 \`ctx.set\`，hook 是不是改写型。

**Q：\`{{content}}\` 取不到值**
A：ctx 里没有这个字段。先在 js 里 \`api.log.info(Object.keys(ctx))\` 看一眼真实的 ctx 键名。

**Q：两个插件都改同一个字段，谁赢？**
A：按 \`before\` / \`after\` 拓扑顺序执行，后执行的覆盖先执行的。声明顺序见 [[JSON 插件参考]] 的「执行顺序」。

## JS 插件

**Q：\`require('fs') is not allowed\`**
A：沙箱只放行 \`crypto / path / url / querystring / buffer / util / zlib\`。读写文件用 \`api.fs.*\`（只能落在插件自己的目录）。

**Q：注册工具后模型看不到**
A：三个可能：\`tools\` 权限没声明；工具名不合法（只允许字母数字 \`_\` \`-\`）；工具被「按需加载」过滤了——把设置里的 \`toolTopK\` 调大，或直接提问让它检索到这个工具。

**Q：热重载后状态丢了**
A：每次重载重建沙箱，模块级变量不保留。持久数据放 \`api.kv\`。

## Python 插件

**Q：插件状态 error，提示找不到 python**
A：设置 → 通用 → Python 解释器，填绝对路径（如 \`K:\\Python314\\python.exe\`）后点「检测」，再回插件页重载。

**Q：hook 里调用 \`cdcp.kv.set\` 卡住 / 超时**
A：v1.16.6 之前的版本会死锁（单线程读写冲突），已修：读 stdin 与执行处理器分两个线程。确认版本 ≥ 1.16.6。

**Q：\`print\` 之后插件就报「非协议输出」**
A：stdout 是协议通道。改用 \`cdcp.log.info\`。

## 运行环境

**Q：设置里改了 Python 路径，需要重启服务吗？**
A：不需要。探测缓存会比对当前配置，改变了就重新探测；已加载的 py 插件点「重新加载」用新解释器。

**Q：插件数据存在哪？**
A：\`data/cpl/plugins/<插件id>/\`。\`_kv.json\` 是键值存储，\`_config.json\` 是配置，\`_cpl-state.json\` 是启用态与哈希。卸载会删掉整个目录。

**Q：日志在哪看？**
A：插件页详情右侧「日志」分区；也可以 \`GET /api/cpl/logs?plugin=<id>&limit=200\`。
`;
}
