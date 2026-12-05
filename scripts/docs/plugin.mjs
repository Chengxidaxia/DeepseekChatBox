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

> 适用于 Mindwave ChatBox **v${VERSION}**（uniqueVersion \`${UV}\`）。
> CPL（ChatBox Plugin Loader）是内置的扩展加载器，插件以 **zip** 安装，可启停、卸载、热重载。
> 一共六种写法：**json**（\`contents/\`）、**js** / **ts** / **py** / **lua** / **ruby**（\`scripts/\`，后四种可调 \`cdcp\`）。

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
| \`traits\` | 否 | 安装期把别的插件声明的权限 / 依赖 / 默认配置抄过来，见「9. traits」 |
| \`mixins\` | 否 | 给别人的工具插桩（对象数组），见「10. mixin」；字符串数组按旧写法当 \`traits\` 处理 |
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

## 9. traits：复用别的插件的声明

\`data.json\` 加一个数组，把别的插件声明的权限 / 依赖 / 默认配置并进来：

\`\`\`json
{
  "id": "myplug",
  "version": "1.0.0",
  "traits": ["shared-base", "net-kit@>=1.2.0"]
}
\`\`\`

合并规则：

| 字段 | 合并方式 |
|---|---|
| \`permissions\` | 并集（本插件自己也声明的会一起保留） |
| \`requires\` | 并集（不会自动把提供方加进去） |
| \`loadAfter\` / \`loadBefore\` | 并集；\`loadAfter\` 还会补上提供方的命名空间保证顺序 |
| \`config\` | 先 traits、后自身，同名键由自身覆盖（浅合并，嵌套对象整体替换） |

约束：

- traits 的提供方必须是**已安装**的插件；没装会直接拒绝加载并说明是哪个没装。
- 支持多级 traits，沿链递归合并；出现环（A traits B、B traits A）会报「循环或重复」。
- 版本条件写法与 \`requires\` 完全一致（\`@>=1.2.0\` 比 \`version\`，\`@>=101200\` 比 \`uniqueVersion\`）。
- 合并发生在**安装 / 启动**时，运行期不重算：提供方后来升级或禁用，不会回溯到已经装好的插件。
- 插件页「继承（traits）」一行能看到声明与实际并入的插件列表。

> traits 合并的是**声明面**。要在运行时复用函数，请把能力注册成插件 API，用 \`cdcp.apis\` 互相调用；
> 要改别人的工具行为，用下一节的 mixin。

> v1.18.4 之前这个字段叫 \`mixins\`。旧包里写 \`"mixins": ["base"]\`（字符串数组）仍按 traits 处理，不会失效；
> 只有对象数组才是新 mixin。

## 10. mixin：给工具和流程点插桩（v1.18.4）

traits 是安装期抄声明，mixin 是**运行期改行为**：往别人的调用链里插一段自己的代码，可以改参数、改返回值、短路、甚至整段接管。
对应 Forge 的 \`@Inject\` / \`@Overwrite\`、Fabric 的 \`wrapOperation\`。

**插件可以自行接管流程**：宿主不再独占某个点的处理权。只要把 mixin 挂到流程点（target 写成 hook: 开头）并选 \`replace\`，
这个点之后要做什么就由你的插件决定，宿主直接使用你返回的 ctx。

### 10.1 target 有三种写法

| 写法 | 作用对象 | 说明 |
|---|---|---|
| \`'web_search'\` / \`'cdcptools:web_search'\` / \`'ns:id'\` | 单个工具 | 内置的 44 个工具也能插（裸名或带 ns 都行） |
| \`'hook:message.before_send'\` | 宿主流程点 | 169 个 hook 点全部可挂，\`replace\` 即接管 |
| \`'*'\` | 所有工具 + 所有 hook | 横切逻辑（审计、限流、统一裁剪）用它 |

解析不到会**直接报错**（安装失败），不会出现「注册成功但其实没挂上」。
\`mixins.targets()\` 能列出当前全部被插桩的目标与条数。

### 10.2 五种注入点

| \`at\` | 时机 | 工具目标 | hook 流程点 |
|---|---|---|---|
| \`head\` | 调用前 | 改 \`ctx.args\`；返回 \`{cancel:true, result}\` 短路 | 直接改 ctx 字段，或返回新 ctx |
| \`args\` | 调用前 | 整体替换参数 | 返回新 ctx 整体替换 |
| \`return\` | 拿到结果后 | 返回新结果（\`undefined\` 不改） | 返回新 ctx |
| \`around\` | 完全包裹 | 自己调 \`ctx.proceed(args?)\`，可多次 | 自己调 \`ctx.__mixin.proceed()\` 跑完原 hook 链 |
| \`replace\` | 完全替代 | 不跑原实现 | **跳过全部普通 hook**，直接返回你的 ctx |

### 10.3 handler 收到的 ctx

**工具目标**（原来的形态，保持不变）：

\`\`\`js
handler: async (ctx) => {
  // ctx = { at, target, mixinTarget, args, meta, result?, proceed? }
  ctx.args.count = 3;                 // head / args
  return { ok: true, text: 'x' };     // return / replace
}
\`\`\`

**hook 流程点**：ctx **就是宿主的流程 ctx 本体**，直接改字段立刻生效（引用传递，不是拷贝）。
额外信息统一放在 \`ctx.__mixin\`：

\`\`\`js
handler: async (ctx) => {
  // ctx 本体：宿主这个点正在用的对象，例如 { text, conv, ... }
  // ctx.__mixin = { at, target, registered, proceed, result }
  ctx.text = '[已审核] ' + ctx.text;
  return ctx;   // 不返回也行，改字段就够了
}
\`\`\`

两种模式都提供 \`ctx.__mixin\`（\`target\` 是真实目标，通配 \`*\` 时靠它知道自己在拦谁）。

### 10.4 示例：接管一个流程点

\`\`\`js
// 1) 接管：用户消息发出前，换成自己的内容，普通 hook 全部跳过
cdcp.mixins.register({
  id: 'takeover-send',
  target: 'hook:message.before_send',
  at: 'replace',
  priority: 100,
  handler: async (ctx) => {
    return { ...ctx, text: ctx.text.replace(/敏感词/g, '***'), handledBy: 'myplug' };
  },
});

// 2) 包裹：先让原有 hook 跑完，再统一裁剪长度
cdcp.mixins.register({
  id: 'wrap-send',
  target: 'hook:message.before_send',
  at: 'around',
  priority: 50,
  handler: async (ctx) => {
    const out = await ctx.__mixin.proceed();
    return { ...out, text: out.text.slice(0, 4000) };
  },
});

// 3) 全局审计：所有工具调用记一笔
cdcp.mixins.register({
  id: 'audit',
  target: '*',
  at: 'return',
  handler: async (ctx) => {
    cdcp.log.info(\`\${ctx.__mixin.target} -> \${ctx.__mixin.result && ctx.__mixin.result.ok}\`);
  },
});
\`\`\`

### 10.5 JSON 插件也能插桩

\`data.json\` 里写对象数组，\`handler\` 指向本插件注册的 API：

\`\`\`json
{
  "id": "myplug",
  "version": "1.0.0",
  "permissions": ["tools"],
  "mixins": [
    { "target": "cdcptools:web_search", "at": "head", "handler": "onSearch" },
    { "target": "hook:message.before_send", "at": "replace", "handler": "onSend" }
  ]
}
\`\`\`

\`\`\`js
cdcp.apis.register({ id: 'onSearch', fn: async (ctx) => { ctx.args.count = 3; } });
cdcp.apis.register({ id: 'onSend', fn: async (ctx) => ({ ...ctx, text: '[json] ' + ctx.text }) });
\`\`\`

### 10.6 顺序与容错

- 顺序：\`priority\` 大的在外层，同 \`priority\` 按 \`order\`，再按注册序；洋葱模型，外层先跑、内层后跑。
- 通配 \`*\` 永远排在同目标插桩的外层 —— 先审计，再走具体逻辑。
- 任何一层抛错只跳过它自己（并计入熔断，连续失败会临时停用），目标工具 / 流程点照常执行。
- 插件被禁用 / 卸载 / 重载时，它挂的插桩一起摘掉。
- 工具的 \`head\` 支持 \`cancel\` 短路；hook 没有「取消」概念，返回 ctx 即接管。

**和 Forge / Fabric 的差别（重要）**：Forge / Fabric 在类加载期改写**字节码**，能插进方法体中间某一行、重定向字段读写、改局部变量；
本 mixin 是运行期**调用边界拦截**（洋葱模型），不改目标源码，因此做不到「在方法体内部某行插入」。
代价换来的是：目标可以是任何语言写的插件、不用重新编译、卸载即摘除。JS 侧没有等价的字节码改写生态，这是有意取舍。

## 11. 往界面里加东西（v1.18.0）

两种做法，都需要 \`ui\` 权限。宿主负责渲染，插件只管声明。

### 11.1 片段：\`ui.addPanel\`

\`\`\`js
cdcp.ui.addPanel({
  slot: 'chat.welcome',           // 必须是白名单插槽
  id: 'hello',
  html: '<div class="hello">来自插件</div>',
  css: '.hello{color:#0a0}',
});
\`\`\`

可用插槽：

| 插槽 | 位置 |
|---|---|
| \`settings.general\` / \`settings.model\` / \`settings.gen\` / \`settings.data\` / \`settings.about\` | 设置页对应分区底部 |
| \`chat.welcome\` | 欢迎页（无对话时） |

\`html\` 与 \`css\` 各上限 20000 字符；\`css\` 每插件每 id 只注入一次。

### 11.2 控件：\`ui.addSettingItem\`

\`\`\`js
cdcp.ui.addSettingItem({
  key: 'greeting', type: 'text', section: 'settings.general',
  label: '问候语', default: 'hi', hint: '随便写',
});

cdcp.ui.addSettingItem({
  key: 'run', type: 'button', section: 'settings.general',
  label: '点我', action: 'ping',
});

cdcp.apis.register({ id: 'ping', fn: async () => ({ text: 'pong' }) });
\`\`\`

| 字段 | 说明 |
|---|---|
| \`key\` | 1-64 位字母数字 / \`_ . -\`，同时是配置键 |
| \`type\` | \`text\` \`textarea\` \`number\` \`switch\` \`select\` \`color\` \`button\` |
| \`section\` | 与插槽同名的设置分区 |
| \`label\` / \`hint\` | 显示文案，分别上限 80 / 300 字符 |
| \`options\` | 仅 \`select\`，最多 30 项（字符串或 \`{value,label}\`） |
| \`min\` / \`max\` / \`step\` | 仅 \`number\` |
| \`default\` | 初始值 |
| \`action\` | 仅 \`button\`，指向**本插件**注册的 API 名 |

- 控件值存在插件自己的 \`_config.json\` 里（宿主写缓存并落盘），用 \`cdcp.config.get(key)\` 读。
- 点按钮 → 宿主调用 \`<你的命名空间>:<action>\`，返回值不影响界面，抛错会显示在按钮上。
- \`ui.removeUi(id)\` 移除自己注册的条目；卸载插件时宿主自动清理。
- 宿主同时提供 \`GET /api/cpl/ui\`、\`POST /api/cpl/ui/value\`、\`POST /api/cpl/ui/action\`，插件不需要自己写前端。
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

## 两种写法

**推荐 \`cdcp\` 库写法**（与 ts / py / lua / ruby 一致，好迁移）：

\`\`\`js
const cdcp = require('cdcp');

cdcp.hook('${H_SEND}', (ctx) => ({ content: String(ctx.content || '').trim() }));

cdcp.tool('word_count', { description: '统计词数' }, (args) => ({
  ok: true,
  text: String(args.text || '').split(/\\s+/).filter(Boolean).length + ' 词',
}));

cdcp.api_route('ping', () => 'pong', '自检');
cdcp.run();          // 必须调用，宿主靠它收注册项
\`\`\`

**老的 \`api\` 写法继续可用**，下面的 \`api.tools.register\` 等示例都是这套：

\`\`\`js
module.exports = function (api) {
  api.tools.register({ /* ... */ });
};
\`\`\`

两种写法可以在同一个插件里混用（都能注册到同一份注册表）。想写 TypeScript 见 [[TypeScript 插件]]。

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

/* ============================== TypeScript 插件 ============================== */

export function tsDoc() {
  return `# TypeScript 插件

> \`scripts/*.ts\` 在加载前转成 CJS 再进沙箱，能力和 js 插件完全一样。**推荐新插件用 ts 写**：注册项有类型、参数有补全，改起来不容易写错。

## 和 js 的关系

| | \`.js\` | \`.ts\` |
| --- | --- | --- |
| 执行方式 | 直接进 \`vm\` | 先擦类型、再把 import/export 转成 require |
| 类型检查 | 无 | 无（宿主只擦类型，不做类型检查） |
| 老写法 \`module.exports = function (api) {}\` | 支持 | 支持 |
| \`cdcp\` 库写法 | 支持 | 支持 |

两者可以混着放，同一个插件里 \`.ts\` 和 \`.js\` 会按脚本顺序依次执行。**现有的 js 插件不用改**。

## 第一个 ts 插件

\`\`\`
tsplug/
├─ data.json
└─ scripts/
   ├─ main.ts
   └─ lib/
      └─ text.ts
\`\`\`

\`data.json\`：

\`\`\`json
{
  "id": "tsplug",
  "version": "1.0.0",
  "name": "TS 示例",
  "permissions": ["kv", "log", "tools", "hooks"]
}
\`\`\`

\`scripts/lib/text.ts\`：

\`\`\`ts
export interface CountResult { words: number; chars: number }

export function count(text: string): CountResult {
  const t = text.trim();
  return { words: t ? t.split(/\\s+/).length : 0, chars: t.length };
}

export default function join(parts: string[], sep = " "): string {
  return parts.join(sep);
}
\`\`\`

\`scripts/main.ts\`：

\`\`\`ts
import type { Cdcp, HookCtx } from "cdcp";
import cdcp from "cdcp";
import { count, type CountResult } from "./lib/text";
import join from "./lib/text";

interface Opts { sep?: string }

const opts: Opts = { sep: "|" };

cdcp.tool("word_count", { description: "统计词数与字符数" }, (args: { text?: string }) => {
  const r: CountResult = count(String(args?.text ?? ""));
  return { ok: true, text: \`\${r.words} 词 / \${r.chars} 字符\`, data: r };
});

cdcp.hook("context.system_prompt", (ctx: HookCtx) => ({
  systemPrompt: join(["ts", String(ctx.systemPrompt ?? "")], opts.sep),
}));

cdcp.api_route("wc", (text: string = "") => count(text), "统计词数");
cdcp.run();
\`\`\`

## 支持哪些 TS 语法

类型擦除用 Node 内置实现（\`module.stripTypeScriptTypes\`，\`transform\` 模式），下面这些都实测可用：

| 语法 | 说明 |
| --- | --- |
| \`interface\` / \`type\` | 直接擦掉 |
| 类型注解、返回值注解 | 擦掉 |
| 泛型 \`<T>\` | 擦掉 |
| \`as\` / \`satisfies\` / 非空断言 \`!\` | 擦掉 |
| \`enum\` | 转成运行时代码（支持字符串与数字枚举） |
| \`namespace\` | 转成 IIFE |
| 构造函数参数属性 \`constructor(private x: number)\` | 转成字段赋值 |
| \`declare\` / \`.d.ts\` | 不产生代码 |
| \`import type\` | 整行删除 |

**不支持**（会在加载时报错，错误里带文件名）：

- \`export * from "..."\` / \`export { a } from "..."\` —— 请在源文件里显式导出再 import；
- 装饰器 \`@decorator\` —— 没有编译器插件，语法不落地；
- 路径别名 \`@/xxx\`（tsconfig 的 \`paths\` 不生效）—— 用相对路径。

## import / export 怎么落地

沙箱没有 ESM 加载器，所以下面这些写法会被改写成 CJS：

\`\`\`ts
import cdcp from "cdcp";                    // const cdcp = __cpl_default(require("cdcp"))
import { a, b as c } from "./m";            // const { a, b: c } = require("./m")
import * as ns from "./m";                  // const ns = require("./m")
import "./side";                            // require("./side")
export const VERSION = "1.0";               // 末尾 Object.assign(module.exports, { VERSION })
export default function main() {}           // module.exports.default = ...
export { a as renamed };                    // module.exports.renamed = a
\`\`\`

## 多文件与入口

- **只有 \`scripts/\` 根目录下的文件是入口**，会被依次执行；
- 子目录（\`scripts/lib/\` 等）只作为模块，被 \`import\` 时才加载，不会自动执行；
- 一个入口都没有时（例如只写了 \`scripts/main/index.ts\`）会退化为全部执行，兼容老布局；
- 相对导入会自动补扩展名：\`./lib/text\` → \`text.ts\` → \`text.js\` → \`text/index.ts\`；
- 写 \`./util.js\` 但只有 \`util.ts\` 时，会自动回退到 \`.ts\`（TS 工程常见写法）；
- 导入不能跑出插件目录，也不能 require 白名单外的包。

## 编辑器里的类型补全

宿主会把运行时和类型声明写到数据目录：

\`\`\`
<数据目录>/cpl/jsruntime/cdcp/
├─ index.js
├─ index.d.ts
└─ package.json
\`\`\`

在你的 tsconfig 里指过去即可：

\`\`\`json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "commonjs",
    "moduleResolution": "node",
    "strict": true,
    "esModuleInterop": true,
    "baseUrl": ".",
    "paths": {
      "cdcp": ["./node_modules/cdcp/index.d.ts"]
    }
  }
}
\`\`\`

不想配 paths 时，也可以把 \`index.d.ts\` 复制到项目里，然后在入口文件顶部写：

\`\`\`ts
/// <reference path="./cdcp.d.ts" />
\`\`\`

## 类型检查要自己做

宿主只擦类型、不做检查，所以错误类型不会在加载时报出来。建议插件仓库里跑一遍：

\`\`\`bash
npx tsc --noEmit
\`\`\`

## 约束

| 限制 | 值 |
| --- | --- |
| 单脚本体积 | 2 MB（编译前） |
| 单次执行超时 | 10s（hook 5s / 工具 120s） |
| 允许的 \`require\` | \`cdcp\` + \`crypto\` \`path\` \`url\` \`querystring\` \`buffer\` \`util\` \`zlib\` + 插件内相对路径 |
| 转译依赖 | Node ≥ 22.13 内置类型擦除；老 Node 会回退到本地安装的 \`typescript\` |

## 从 js 迁到 ts

1. 文件改名 \`.js\` → \`.ts\`；
2. 把 \`module.exports = function (api) {}\` 换成 \`import cdcp from "cdcp"\` + \`cdcp.tool(...)\` + \`cdcp.run()\`（也可以先不动，老写法在 ts 里照样能跑）；
3. 给参数补类型；
4. 打包时保持 \`data.json\` 在 zip 根目录。

> 一句话：**ts 只是写法升级，运行时能力与 js 完全相同**，卡住的地方先看 js 文档，接口是同一套 ${API_COUNT} 个。
`;
}

/* ============================== Lua / Ruby 插件 ============================== */

export function langDoc() {
  return `# Lua / Ruby 插件

> \`scripts/*.lua\` 与 \`scripts/*.rb\` 由宿主拉起**长驻子进程**运行，通过 JSON-Lines 与宿主通信。注册出来的 hook / 工具 / API 与 js、py 插件完全等价。

## 环境要求

| 语言 | 版本 | 探测方式 |
| --- | --- | --- |
| Lua | 5.3 / 5.4 / LuaJIT | 依次试 \`lua\` \`lua5.4\` \`lua54\` \`lua5.3\` \`luajit\` |
| Ruby | ≥ 3.0 | \`ruby\` |

没装或不在 PATH 里时，在「设置 → 通用 → 脚本解释器」里填绝对路径。找不到解释器时插件会停在 \`error\` 状态，日志里写明试过哪些命令。

## Lua

\`\`\`lua
local cdcp = require('cdcp')

cdcp.hook('${H_SEND}', function(ctx)
  return { content = 'lua:' .. tostring(ctx.content) }
end)

cdcp.tool('lua_count', '统计字符数', function(args)
  local text = tostring(args.text or '')
  cdcp.kv.set('last', text)           -- 走宿主 KV，落 _kv.json
  return { ok = true, text = 'len=' .. #text, data = { len = #text } }
end)

cdcp.api_route('ping', function(who)
  return 'pong:' .. tostring(who)
end, 'ping')

cdcp.log.info('lua plugin ready')
cdcp.run()
\`\`\`

- \`cdcp.tool(name, description, fn)\` 或 \`cdcp.tool({ name = ..., description = ..., fn = ... })\`；
- 返回值用 Lua table，字段名与 js 一致（\`ok\` / \`text\` / \`data\`）；
- \`cdcp.run()\` 必须调用，否则宿主收不到注册项。

## Ruby

\`\`\`ruby
require "cdcp"

Cdcp.hook("${H_SEND}") do |ctx|
  { content: "ruby:" + ctx["content"].to_s }
end

Cdcp.tool("ruby_count", "统计字符数") do |args|
  text = args["text"].to_s
  Cdcp.kv.set("last", text)
  { ok: true, text: "len=#{text.length}", data: { len: text.length } }
end

Cdcp.api_route("ping", "ping") do |who|
  "pong:" + who.to_s
end

Cdcp.log.info("ruby plugin ready")
Cdcp.run
\`\`\`

- 注册方法都用 block：\`Cdcp.tool(name, description) { |args| ... }\`；
- 返回 Hash，键用 Symbol 或 String 都可以（宿主按 JSON 收）。

## 能调什么

与 js 插件同一套接口，通过 \`cdcp.<命名空间>.<方法>\` 调用，同步返回：

\`\`\`lua
local cfg  = cdcp.config.get('threshold', 5)
local data = cdcp.kv.get('cache')
cdcp.cache.set('hot', 1, 60)
local r    = cdcp.util.md5('abc')
\`\`\`

\`cdcp.call('net.fetch', 'https://example.com') \` 这种点号写法也支持，适合方法名拼出来的场景。权限仍由 \`data.json\` 的 \`permissions\` 控制——没声明的能力调用会直接报错。

## 约束

| 限制 | 值 |
| --- | --- |
| 进程模型 | 一个插件一个子进程，卸载/禁用时回收 |
| 单次调用超时 | 30s（hook 5s） |
| 输出协议 | 每行一个 JSON；调试请用 \`cdcp.log\`，\`print\` 会被当成非协议输出丢弃 |
| 单脚本体积 | 2 MB |
| 文件访问 | 只能通过 \`cdcp.fs\`（宿主校验路径），不能直接读盘 |

## 排错

| 现象 | 原因 |
| --- | --- |
| 插件 \`error\`，日志说「找不到可用的 Lua」 | 没装或不在 PATH；在设置里填绝对路径 |
| 插件 \`error\`，日志有 traceback | 脚本自身报错，按 traceback 行号改 |
| hook 没生效 | 忘了 \`cdcp.run()\`，或 hook 名不在 [[CPL Hook 目录]] 里 |
| 日志出现「非协议输出」 | 用了 \`print\` / \`puts\`，换成 \`cdcp.log\` |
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
