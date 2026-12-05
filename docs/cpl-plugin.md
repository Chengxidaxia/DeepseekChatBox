# CPL 插件开发指南

> 适用于 DeepSeek ChatBox **v1.18.4**（uniqueVersion `101804`）。
> CPL（ChatBox Plugin Loader）是内置的扩展加载器，插件以 **zip** 安装，可启停、卸载、热重载。
> 一共六种写法：**json**（`contents/`）、**js** / **ts** / **py** / **lua** / **ruby**（`scripts/`，后四种可调 `cdcp`）。

## 1. 插件包长什么样

```
myplug/
├─ data.json              清单：id / version / name / permissions / requires …（**必需**）
├─ contents/              方法定义，*.json —— json 插件的主体
│  └─ trim.json
├─ scripts/               代码：*.js 或 *.py
│  ├─ main.js
│  └─ main.py
├─ assets/                静态资源（可选）
└─ fav.png                图标（data.json 的 icon 默认就找它）
```

只有 `data.json` 是必需的，其余按写法取舍：

| 写法 | 需要的文件 | 能做什么 |
| --- | --- | --- |
| json | `data.json` + `contents/*.json` | 在 hook 上做声明式的改写 / 调 API，不写代码 |
| js | `data.json` + `scripts/*.js` | 完整能力：注册工具、hook、API、UI，调用全部 207 个接口 |
| py | `data.json` + `scripts/*.py` | 同 js（`import cdcp` 后拥有同一套接口），适合已有 Python 脚本 |
| 混合 | 三者可同时存在 | json 方法与 js / py 脚本一起加载，注册表合并 |

> 打包：把 `myplug/` 目录里的内容（不是外层目录）压成 zip，`data.json` 必须在 zip 根。然后在 **插件页 → 安装插件** 选中。

## 2. `data.json`

```json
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
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | **是** | 插件命名空间，`[A-Za-z_][A-Za-z0-9_.-]*`；不能用保留名 `cdcp` / `cdcptools` / `cpl` |
| `version` | **是**（与 `uniqueVersion` 至少一个） | 语义版本 `MAJOR.MINOR.PATCH`；版本条件按它逐段比较 |
| `uniqueVersion` | 否 | 唯一版本号（纯数字）。省略时由 `version` 自动派生，插件页会标「派生」 |
| `name` / `description` / `author` / `homepage` / `license` / `keywords` / `icon` | 否 | 展示用 |
| `permissions` | 否 | 能力白名单，见「6. 权限」 |
| `requires` | 否 | 硬依赖：没装 / 版本不满足 / 被禁用 → 本插件不加载，并沿依赖链传递阻塞 |
| `loadAfter` / `loadBefore` | 否 | 软顺序偏好，对方不存在就忽略 |
| `conflicts` | 否 | 声明冲突的插件名，同时启用会报冲突 |
| `traits` | 否 | 安装期把别的插件声明的权限 / 依赖 / 默认配置抄过来，见「9. traits」 |
| `mixins` | 否 | 给别人的工具插桩（对象数组），见「10. mixin」；字符串数组按旧写法当 `traits` 处理 |
| `config` | 否 | 配置项 schema，`api.config.get/set` 的默认值来源 |

`uniqueVersion` 的算法（**不要手算**，让程序生成）：`MAJOR` 1 位 + `MINOR` 3 位 + `PATCH` 2 位，逐段补零拼接：
`1.16.6 → 1 016 06 → 101606`、`1.2.0 → 100200`、`2.0.0 → 200000`。

## 3. `contents/*.json` —— 方法定义

这是 json 插件的全部内容。**一个文件可以是一个对象（一个方法），也可以是对象数组（多个方法）**。

```json
{
  "id": "trim",
  "name": "去掉首尾空白",
  "description": "发送前清理用户输入",
  "actions": [
    {
      "type": "message.before_send",
      "event": "ctx.set",
      "args": [{ "content": "{{content}}" }]
    }
  ],
  "before": [],
  "after": []
}
```

### 3.1 字段

| 字段 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `id` | **是** | string | 方法 id，插件内唯一；只允许字母数字与 `_ . -`，不能以数字开头。缺省时取 `name` |
| `name` | 否 | string | 展示名，默认等于 `id` |
| `description` | 否 | string | 说明，最长 400 字 |
| `actions` | **是** | array | 至少一条；每条是「某个 hook 被触发时做什么」 |
| `before` | 否 | string[] | 同一 hook 内的执行顺序：排在这些处理器之前 |
| `after` | 否 | string[] | 同一 hook 内的执行顺序：排在这些处理器之后 |

`actions[]` 里的每一项：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `type` | **是** | 触发它的 hook 名，**必须存在于 [[CPL Hook 目录]]**（写错会直接报「不是已知 hook」）。可以带命名空间：`otherplug@>=1.0.0:method` |
| `event` | **是** | 触发后要做什么，见 3.2 |
| `args` | 否 | 传给 `event` 的参数数组。字符串里的 `{{a.b}}` 会从 ctx 取值（整串就是一个占位符时保留原类型，否则做字符串替换） |
| `when` | 否 | **预留字段，当前版本不参与求值** |

> 目前共 **169 个 hook**，完整清单见 [[CPL Hook 目录]]。

### 3.2 `event` 的三种含义

加载时按名字判定，优先级从高到低：

1. **是 API**（在接口目录里，如 `log.info`、`net.post`、`kv.set`、`ui.toast`）→ 直接调用它，返回值丢弃；
2. **是 hook**（如 `context.system_prompt`）→ 转而触发那个 hook；
3. **都不是** → 当作插件自定义事件派发（事件名自动加前缀 `myplug:event`）。

另外有两个约定名字专门用来**改写上下文**：

| `event` | 行为 |
| --- | --- |
| `ctx.set` / `context.set` | `args[0]` 必须是一个对象，会被合并进 ctx；这是 json 插件改写的唯一出口 |

> 改写型 hook 返回的对象会合并回上下文，只有标注「可改写」的 hook 才吃返回值。

### 3.3 可用的 ctx 字段

不同 hook 的 ctx 不一样，常用的有：

| hook | ctx 里的关键字段 |
| --- | --- |
| `message.before_send` | `content`（文本）、`convId`、`message` |
| `message.after_receive` | `content`、`reasoning`、`usage`、`message` |
| `context.system_prompt` | `systemPrompt`、`messages` |

### 3.4 示例

**a) 发送前去掉首尾空白**（`contents/trim.json`）

```json
{
  "id": "trim",
  "actions": [
    { "type": "message.before_send", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }
  ]
}
```

> `args` 里的字符串如果**整串**就是 `{{...}}`，会保留原始类型（数字还是数字）；混在句子里则做字符串替换。

**b) 收到助手消息后写日志**（不需要改写，纯副作用）

```json
{
  "id": "log_reply",
  "actions": [
    {
      "type": "message.after_receive",
      "event": "log.info",
      "args": ["收到回复，长度 {{content}}"]
    }
  ]
}
```

**c) 一个文件放多个方法**（数组）

```json
[
  {
    "id": "trim",
    "actions": [{ "type": "message.before_send", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }]
  },
  {
    "id": "count",
    "actions": [{ "type": "message.before_send", "event": "kv.incr", "args": ["sent"] }]
  }
]
```

**d) 控制同一 hook 内的顺序**

```json
{
  "id": "after_others",
  "before": [],
  "after": ["myplug:trim"],
  "actions": [{ "type": "message.before_send", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }]
}
```

> `before` / `after` 写的是**处理器 id**：本插件的方法写 `方法id`，别的插件写 `ns:方法id`，也可以用 `ns@>=版本:方法id`。

## 4. `scripts/*.js`

js 插件的入口是一个函数，加载时被调用一次，拿到能力桥 `api`：

```js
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
      const n = String(text || '').trim().split(/\s+/).filter(Boolean).length;
      return { ok: true, text: `共 ${n} 个词`, data: { words: n } };
    },
  });

  // 注册 hook：返回对象 = 合并进 ctx
  api.hooks.register({
    hook: 'message.before_send',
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
```

要点：

- 支持 `module.exports = function (api) {}`，也支持 `module.exports = async (api) => {}`（返回值可以是 Promise，加载会等它）。
- 脚本顶层可以执行任意同步代码；**不要**在顶层 await。
- `require` 只放行 `crypto / path / url / querystring / buffer / util / zlib`，其余请用 `api.*`。
- 每次「重新加载」都会重建沙箱，模块级变量不会保留；持久数据放 `api.kv`。

## 5. `scripts/*.py`

用内置的 `cdcp` 包，与 js 拥有同一套接口：见 [[Python 插件]]。最小例子：

```python
import cdcp

@cdcp.hook('message.before_send')
def trim(ctx):
    return {'content': (ctx.get('content') or '').strip()}

@cdcp.tool(name='word_count', description='统计词数')
def word_count(text=''):
    return {'ok': True, 'text': str(len(str(text).split()))}

cdcp.run()
```

## 6. 权限

能力调用受 `data.json` 的 `permissions` 约束，没声明的用到就抛「权限不足：插件 x 未声明 y 权限」：

| 权限 | 覆盖范围 |
| --- | --- |
| `net` | `net.*` |
| `fs` | `fs.*`（仍然只能落在插件自己的数据目录） |
| `tools` | `tools.register` / `tools.unregister` / `tools.call` |
| `kv` | `kv.*` |
| `config` | `config.*` |
| `ai` | `ai.*` |
| `store` | `store.*` |
| `ui` | `ui.*` |
| `log` | `log.*` |
| `events` | `events.*` |
| `hooks` | `hooks.register` / `hooks.unregister` / `hooks.emit` |

可用权限共 13 个：`net`、`fs`、`ui`、`tools`、`kv`、`config`、`ai`、`store`、`log`、`events`、`hooks`、`chat`、`plugins`。

## 7. 依赖与版本条件

`requires` / `loadAfter` / `loadBefore` / `conflicts` 里的写法：

| 写法 | 含义 |
| --- | --- |
| `cdcptools` | 任意版本 |
| `cdcptools@>=1.16.0` | 按语义版本逐段比较，缺段补 0（`1.16` ≡ `1.16.0`） |
| `cdcptools@[1.16.0,1.20.0]` | 闭区间；也支持 `(a,b)` `[a,b)` `(a,b]` |
| `cdcptools@>=101606` | 纯数字按 `uniqueVersion` 比较（BigInt，不会掉精度） |
| `@>=1.16.0` | 省略命名空间，插件内指向自己 |

**两套比较空间互不折算**：写 `1.16.6` 就比 `version`，写 `101606` 就比 `uniqueVersion`。
版本不满足时插件不加载，插件页会写明「前置 xxx 版本不满足 …（当前 v1.16.6 #101606）」。
前置被禁用会让依赖它的插件一起停下，重新启用后「全部重载」即恢复。

## 8. 安装、启停与调试

- 安装：插件页 → 安装插件 → 选 zip。同名 `id` 视为升级，旧注册先卸掉再装新的。
- 启停：插件页开关。禁用前置会级联停掉依赖它的插件（保留用户的启用状态）。
- 重载：插件页「重新加载」，不需要重启服务。
- 日志：详情页右侧「日志」，`api.log.*` / `cdcp.log.*` 直接写在这里。
- 自检：`node scripts/check.mjs`，会校验接口目录与实现是否一致、内置插件数量等。

## 9. traits：复用别的插件的声明

`data.json` 加一个数组，把别的插件声明的权限 / 依赖 / 默认配置并进来：

```json
{
  "id": "myplug",
  "version": "1.0.0",
  "traits": ["shared-base", "net-kit@>=1.2.0"]
}
```

合并规则：

| 字段 | 合并方式 |
|---|---|
| `permissions` | 并集（本插件自己也声明的会一起保留） |
| `requires` | 并集（不会自动把提供方加进去） |
| `loadAfter` / `loadBefore` | 并集；`loadAfter` 还会补上提供方的命名空间保证顺序 |
| `config` | 先 traits、后自身，同名键由自身覆盖（浅合并，嵌套对象整体替换） |

约束：

- traits 的提供方必须是**已安装**的插件；没装会直接拒绝加载并说明是哪个没装。
- 支持多级 traits，沿链递归合并；出现环（A traits B、B traits A）会报「循环或重复」。
- 版本条件写法与 `requires` 完全一致（`@>=1.2.0` 比 `version`，`@>=101200` 比 `uniqueVersion`）。
- 合并发生在**安装 / 启动**时，运行期不重算：提供方后来升级或禁用，不会回溯到已经装好的插件。
- 插件页「继承（traits）」一行能看到声明与实际并入的插件列表。

> traits 合并的是**声明面**。要在运行时复用函数，请把能力注册成插件 API，用 `cdcp.apis` 互相调用；
> 要改别人的工具行为，用下一节的 mixin。

> v1.18.4 之前这个字段叫 `mixins`。旧包里写 `"mixins": ["base"]`（字符串数组）仍按 traits 处理，不会失效；
> 只有对象数组才是新 mixin。

## 10. mixin：给工具和流程点插桩（v1.18.4）

traits 是安装期抄声明，mixin 是**运行期改行为**：往别人的调用链里插一段自己的代码，可以改参数、改返回值、短路、甚至整段接管。
对应 Forge 的 `@Inject` / `@Overwrite`、Fabric 的 `wrapOperation`。

**插件可以自行接管流程**：宿主不再独占某个点的处理权。只要把 mixin 挂到流程点（target 写成 hook: 开头）并选 `replace`，
这个点之后要做什么就由你的插件决定，宿主直接使用你返回的 ctx。

### 10.1 target 有三种写法

| 写法 | 作用对象 | 说明 |
|---|---|---|
| `'web_search'` / `'cdcptools:web_search'` / `'ns:id'` | 单个工具 | 内置的 44 个工具也能插（裸名或带 ns 都行） |
| `'hook:message.before_send'` | 宿主流程点 | 169 个 hook 点全部可挂，`replace` 即接管 |
| `'*'` | 所有工具 + 所有 hook | 横切逻辑（审计、限流、统一裁剪）用它 |

解析不到会**直接报错**（安装失败），不会出现「注册成功但其实没挂上」。
`mixins.targets()` 能列出当前全部被插桩的目标与条数。

### 10.2 五种注入点

| `at` | 时机 | 工具目标 | hook 流程点 |
|---|---|---|---|
| `head` | 调用前 | 改 `ctx.args`；返回 `{cancel:true, result}` 短路 | 直接改 ctx 字段，或返回新 ctx |
| `args` | 调用前 | 整体替换参数 | 返回新 ctx 整体替换 |
| `return` | 拿到结果后 | 返回新结果（`undefined` 不改） | 返回新 ctx |
| `around` | 完全包裹 | 自己调 `ctx.proceed(args?)`，可多次 | 自己调 `ctx.__mixin.proceed()` 跑完原 hook 链 |
| `replace` | 完全替代 | 不跑原实现 | **跳过全部普通 hook**，直接返回你的 ctx |

### 10.3 handler 收到的 ctx

**工具目标**（原来的形态，保持不变）：

```js
handler: async (ctx) => {
  // ctx = { at, target, mixinTarget, args, meta, result?, proceed? }
  ctx.args.count = 3;                 // head / args
  return { ok: true, text: 'x' };     // return / replace
}
```

**hook 流程点**：ctx **就是宿主的流程 ctx 本体**，直接改字段立刻生效（引用传递，不是拷贝）。
额外信息统一放在 `ctx.__mixin`：

```js
handler: async (ctx) => {
  // ctx 本体：宿主这个点正在用的对象，例如 { text, conv, ... }
  // ctx.__mixin = { at, target, registered, proceed, result }
  ctx.text = '[已审核] ' + ctx.text;
  return ctx;   // 不返回也行，改字段就够了
}
```

两种模式都提供 `ctx.__mixin`（`target` 是真实目标，通配 `*` 时靠它知道自己在拦谁）。

### 10.4 示例：接管一个流程点

```js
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
    cdcp.log.info(`${ctx.__mixin.target} -> ${ctx.__mixin.result && ctx.__mixin.result.ok}`);
  },
});
```

### 10.5 JSON 插件也能插桩

`data.json` 里写对象数组，`handler` 指向本插件注册的 API：

```json
{
  "id": "myplug",
  "version": "1.0.0",
  "permissions": ["tools"],
  "mixins": [
    { "target": "cdcptools:web_search", "at": "head", "handler": "onSearch" },
    { "target": "hook:message.before_send", "at": "replace", "handler": "onSend" }
  ]
}
```

```js
cdcp.apis.register({ id: 'onSearch', fn: async (ctx) => { ctx.args.count = 3; } });
cdcp.apis.register({ id: 'onSend', fn: async (ctx) => ({ ...ctx, text: '[json] ' + ctx.text }) });
```

### 10.6 顺序与容错

- 顺序：`priority` 大的在外层，同 `priority` 按 `order`，再按注册序；洋葱模型，外层先跑、内层后跑。
- 通配 `*` 永远排在同目标插桩的外层 —— 先审计，再走具体逻辑。
- 任何一层抛错只跳过它自己（并计入熔断，连续失败会临时停用），目标工具 / 流程点照常执行。
- 插件被禁用 / 卸载 / 重载时，它挂的插桩一起摘掉。
- 工具的 `head` 支持 `cancel` 短路；hook 没有「取消」概念，返回 ctx 即接管。

**和 Forge / Fabric 的差别（重要）**：Forge / Fabric 在类加载期改写**字节码**，能插进方法体中间某一行、重定向字段读写、改局部变量；
本 mixin 是运行期**调用边界拦截**（洋葱模型），不改目标源码，因此做不到「在方法体内部某行插入」。
代价换来的是：目标可以是任何语言写的插件、不用重新编译、卸载即摘除。JS 侧没有等价的字节码改写生态，这是有意取舍。

## 11. 往界面里加东西（v1.18.0）

两种做法，都需要 `ui` 权限。宿主负责渲染，插件只管声明。

### 11.1 片段：`ui.addPanel`

```js
cdcp.ui.addPanel({
  slot: 'chat.welcome',           // 必须是白名单插槽
  id: 'hello',
  html: '<div class="hello">来自插件</div>',
  css: '.hello{color:#0a0}',
});
```

可用插槽：

| 插槽 | 位置 |
|---|---|
| `settings.general` / `settings.model` / `settings.gen` / `settings.data` / `settings.about` | 设置页对应分区底部 |
| `chat.welcome` | 欢迎页（无对话时） |

`html` 与 `css` 各上限 20000 字符；`css` 每插件每 id 只注入一次。

### 11.2 控件：`ui.addSettingItem`

```js
cdcp.ui.addSettingItem({
  key: 'greeting', type: 'text', section: 'settings.general',
  label: '问候语', default: 'hi', hint: '随便写',
});

cdcp.ui.addSettingItem({
  key: 'run', type: 'button', section: 'settings.general',
  label: '点我', action: 'ping',
});

cdcp.apis.register({ id: 'ping', fn: async () => ({ text: 'pong' }) });
```

| 字段 | 说明 |
|---|---|
| `key` | 1-64 位字母数字 / `_ . -`，同时是配置键 |
| `type` | `text` `textarea` `number` `switch` `select` `color` `button` |
| `section` | 与插槽同名的设置分区 |
| `label` / `hint` | 显示文案，分别上限 80 / 300 字符 |
| `options` | 仅 `select`，最多 30 项（字符串或 `{value,label}`） |
| `min` / `max` / `step` | 仅 `number` |
| `default` | 初始值 |
| `action` | 仅 `button`，指向**本插件**注册的 API 名 |

- 控件值存在插件自己的 `_config.json` 里（宿主写缓存并落盘），用 `cdcp.config.get(key)` 读。
- 点按钮 → 宿主调用 `<你的命名空间>:<action>`，返回值不影响界面，抛错会显示在按钮上。
- `ui.removeUi(id)` 移除自己注册的条目；卸载插件时宿主自动清理。
- 宿主同时提供 `GET /api/cpl/ui`、`POST /api/cpl/ui/value`、`POST /api/cpl/ui/action`，插件不需要自己写前端。
