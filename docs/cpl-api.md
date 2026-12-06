# CPL 接口文档

> Mindwave ChatBox v1.19.1（uniqueVersion `101901`）· 共 **207 个 API**、**169 个 hook**。
> 本页由 `scripts/gen-docs.mjs` 从 `server/cpl/catalog.cjs` 生成，改接口后重跑即可。

## 怎么调

插件加载时拿到能力桥 `api`，按命名空间点下去就是接口（json / py 插件用的是同一套，名字一致）：

```js
module.exports = function (api) {
  api.log.info('插件已加载', api.plugin.pkg().version);
  const cfg = api.config.get('threshold', 5);
  const rows = api.net.json('https://example.com/data.json');
  api.kv.set('lastFetch', Date.now());
};
```

```python
import cdcp

def on_load():
    cdcp.log.info('插件已加载', cdcp.get('plugin.version'))
    cfg = cdcp.config.get('threshold', 5)
    rows = cdcp.net.json('https://example.com/data.json')
    cdcp.kv.set('lastFetch', 1)
```

同步接口直接返回值；标了 `async` 的（`net.*`、`ai.*`、`tools.call`、`hooks.emit`）返回 Promise，Python 侧直接 `await` 等价物是同步阻塞调用。

## 权限

能力调用受 `data.json` 的 `permissions` 约束，没声明的用到就抛「权限不足」：

| 权限 | 覆盖范围 |
| --- | --- |
| `net` | `net.*` |
| `fs` | `fs.*`（仍然只能落在插件自己的数据目录） |
| `tools` | `tools.register` / `tools.unregister`、`tools.call` 跨插件调用 |
| `kv` | `kv.*` |
| `config` | `config.*` |
| `ai` | `ai.*` |
| `store` | `store.patchSettings` |
| `ui` | `ui.*` |
| `log` | `log.*` |
| `events` | `events.*` |
| `hooks` | `hooks.register` / `hooks.unregister` |

可用权限共 13 个：`net`、`fs`、`ui`、`tools`、`kv`、`config`、`ai`、`store`、`log`、`events`、`hooks`、`chat`、`plugins`。

## 消息（`messages.*`，10 个）

读写当前会话的消息数组（受宿主上下文限制，不直接落盘）

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `messages.list` | 读取会话消息列表 | `convId?` |
| `messages.get` | 按 id 取一条消息 | `convId?`, `msgId` |
| `messages.find` | 按条件查消息 | `convId?`, `predicate` |
| `messages.append` | 追加一条消息 | `convId?`, `message` |
| `messages.update` | 更新消息字段 | `convId?`, `msgId`, `patch` |
| `messages.remove` | 删除消息 | `convId?`, `msgId` |
| `messages.clear` | 清空会话消息 | `convId?` |
| `messages.count` | 消息条数 | `convId?` |
| `messages.last` | 取最后一条消息 | `convId?`, `role?` |
| `messages.search` | 按关键词检索消息 | `convId?`, `keyword`, `opts?` |

## 会话（`convs.*`，12 个）

会话的增删改查、切换、置顶、分组与导入导出

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `convs.list` | 会话列表 | — |
| `convs.get` | 取会话 | `id` |
| `convs.current` | 当前会话 | — |
| `convs.create` | 新建会话 | `title?` |
| `convs.delete` | 删除会话 | `id` |
| `convs.rename` | 重命名会话 | `id`, `title` |
| `convs.switch` | 切换会话 | `id` |
| `convs.pin` | 置顶切换 | `id`, `pinned?` |
| `convs.move` | 移动到分组 | `id`, `groupId` |
| `convs.export` | 导出会话 | `id?` |
| `convs.import` | 导入会话 | `payload` |
| `convs.count` | 会话数量（可按分组） | `groupId?` |

## 分组（`groups.*`，5 个）

会话分组的增删改与排序

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `groups.list` | 分组列表 | — |
| `groups.create` | 新建分组 | `name` |
| `groups.rename` | 重命名分组 | `id`, `name` |
| `groups.delete` | 删除分组 | `id` |
| `groups.move` | 分组排序 | `id`, `index` |

## 工具（`tools.*`，6 个）

注册 / 注销 / 查询 / 调用工具；工具名会加命名空间前缀

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `tools.register` | 注册工具 | `tool` |
| `tools.unregister` | 注销工具 | `name` |
| `tools.list` | 工具清单 | — |
| `tools.get` | 取工具定义 | `name` |
| `tools.call` | 调用工具 | `name`, `args` |
| `tools.names` | 工具名数组 | — |

## Hook（`hooks.*`，4 个）

注册与触发 hook；hook 可以改写上下文

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `hooks.register` | 注册 hook | `spec` |
| `hooks.unregister` | 注销 hook | `hookId` |
| `hooks.list` | hook 清单 | `hookId?` |
| `hooks.emit` | 主动触发 hook | `hookId`, `ctx` |

## 事件（`events.*`，4 个）

插件私有事件总线，命名空间自动加前缀，不会串到别的插件

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `events.on` | 订阅自定义事件 | `name`, `fn` |
| `events.once` | 订阅一次 | `name`, `fn` |
| `events.off` | 取消订阅 | `name`, `fn` |
| `events.emit` | 派发自定义事件 | `name`, `payload` |

## KV 存储（`kv.*`，9 个）

插件私有键值存储，落在插件目录的 `_kv.json`，延迟合并落盘

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `kv.get` | 读键 | `key`, `fallback?` |
| `kv.set` | 写键 | `key`, `value` |
| `kv.delete` | 删键 | `key` |
| `kv.keys` | 列出键 | `prefix?` |
| `kv.clear` | 清空命名空间 | — |
| `kv.incr` | 自增计数 | `key`, `delta?` |
| `kv.has` | 判断键存在 | `key` |
| `kv.mget` | 批量读键 | `keys` |
| `kv.mset` | 批量写键 | `obj` |

## 配置（`config.*`，6 个）

插件配置项，落在 `_config.json`；schema 在 `data.json` 的 `config` 字段里声明

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `config.get` | 读插件配置项 | `key`, `fallback?` |
| `config.set` | 写插件配置项 | `key`, `value` |
| `config.all` | 全部配置 | — |
| `config.schema` | 配置 schema | — |
| `config.has` | 判断配置项存在 | `key` |
| `config.reset` | 恢复默认配置 | `key?` |

## 内存缓存（`cache.*`，4 个）

进程内 TTL 缓存，不落盘、重启即失效，适合放热数据

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `cache.get` | 读缓存 | `key`, `fallback?` |
| `cache.set` | 写缓存（可带 ttl 毫秒） | `key`, `value`, `ttl?` |
| `cache.delete` | 删缓存 | `key` |
| `cache.clear` | 清空缓存 | — |

## 网络（`net.*`，7 个）

HTTP 请求；`fetch` 返回结构化结果，`get/post/json` 是便捷封装

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `net.fetch` | 发起 HTTP 请求 | `url`, `opts?` |
| `net.get` | GET 文本 | `url`, `opts?` |
| `net.post` | POST 请求 | `url`, `body`, `opts?` |
| `net.head` | HEAD 探测 | `url` |
| `net.download` | 下载为 Buffer | `url`, `opts?` |
| `net.json` | GET 并解析 JSON | `url`, `opts?` |
| `net.stream` | 流式请求（SSE / 大响应分块） | `spec` |

## 文件（`fs.*`，9 个）

只能读写插件自己的数据目录，路径穿越会被拒绝

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `fs.read` | 读插件目录文件 | `relPath`, `encoding?` |
| `fs.write` | 写插件目录文件 | `relPath`, `data` |
| `fs.exists` | 判断存在 | `relPath` |
| `fs.list` | 列目录 | `relDir?` |
| `fs.remove` | 删文件 | `relPath` |
| `fs.mkdir` | 建目录 | `relDir` |
| `fs.stat` | 文件信息 | `relPath` |
| `fs.append` | 追加写文件 | `relPath`, `data` |
| `fs.copy` | 复制文件 | `from`, `to` |

## 界面（`ui.*`，15 个）

声明式 UI：按钮、设置分区、侧栏项、命令、提示、通知

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `ui.toast` | 轻提示 | `text`, `level?` |
| `ui.notify` | 通知 | `text`, `opts?` |
| `ui.dialog` | 弹窗 | `html`, `opts?` |
| `ui.confirm` | 确认框 | `text` |
| `ui.addComposerButton` | 加输入区按钮 | `spec` |
| `ui.addSettingsSection` | 加设置分区 | `spec` |
| `ui.addPanel` | 在插槽里插入 HTML/CSS 片段（声明式 UI） | `spec` |
| `ui.addSettingItem` | 注册一个设置项控件（输入框/开关/下拉/按钮…） | `spec` |
| `ui.removeUi` | 移除自己注册的 UI | `id` |
| `ui.addMessageAction` | 加消息操作 | `spec` |
| `ui.addSidebarItem` | 加侧栏项 | `spec` |
| `ui.addCommand` | 注册命令 | `spec` |
| `ui.addSlashCommand` | 注册斜杠命令 | `spec` |
| `ui.setThemeToken` | 设置主题变量 | `name`, `value` |
| `ui.openUrl` | 打开链接 | `url` |

## 日志（`log.*`，4 个）

写入插件日志，可在插件页「日志」里看到

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `log.debug` | 调试日志 | `...args` |
| `log.info` | 信息日志 | `...args` |
| `log.warn` | 警告日志 | `...args` |
| `log.error` | 错误日志 | `...args` |

## 工具函数（`util.*`，25 个）

哈希、编码、JSON、日期、模板、路径取值等纯函数

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `util.uuid` | 生成 UUID | — |
| `util.hash` | 文本哈希 | `text`, `alg?` |
| `util.base64.encode` | base64 编码 | `text` |
| `util.base64.decode` | base64 解码 | `text` |
| `util.json.parse` | 安全 JSON 解析 | `text`, `fallback?` |
| `util.json.stringify` | JSON 序列化 | `value`, `pretty?` |
| `util.sleep` | 延时 | `ms` |
| `util.clamp` | 数值夹取 | `v`, `min`, `max` |
| `util.format` | 模板占位替换 | `tpl`, `vars` |
| `util.slug` | 生成 slug | `text` |
| `util.random` | 随机数/抽取 | `min?`, `max?` |
| `util.now` | 当前时间戳 | — |
| `util.date.format` | 日期格式化 | `ts?`, `fmt?` |
| `util.date.diff` | 日期差 | `a`, `b`, `unit?` |
| `util.bytes` | 字节数格式化 | `n` |
| `util.truncate` | 截断文本 | `text`, `max`, `tail?` |
| `util.deepMerge` | 深合并 | `a`, `b` |
| `util.template` | 简单模板渲染 | `tpl`, `vars` |
| `util.stripTags` | HTML 转纯文本 | `html` |
| `util.escapeHtml` | HTML 转义 | `text` |
| `util.hmac` | HMAC 签名 | `text`, `key`, `alg?` |
| `util.parseBytes` | 解析 “1.5MB” 为字节数 | `text` |
| `util.mask` | 敏感文本掩码 | `text`, `keep?` |
| `util.get` | 按点路径取值 | `obj`, `path`, `fallback?` |
| `util.set` | 按点路径赋值 | `obj`, `path`, `value` |

## AI（`ai.*`，4 个）

调用宿主的大模型通道（补全 / 多轮 / 摘要 / 压缩历史）

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `ai.complete` | 一次补全 | `prompt`, `opts?` |
| `ai.chat` | 多轮对话 | `messages`, `opts?` |
| `ai.summarize` | 摘要 | `text`, `opts?` |
| `ai.compressHistory` | 压缩历史 | `messages`, `opts?` |

## 上下文（`ctx.*`，5 个）

统计 token、按 token 截断、读系统提示词与消息

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `ctx.countTokens` | 统计 token | `text` |
| `ctx.truncate` | 按 token 截断 | `text`, `maxTokens` |
| `ctx.systemPrompt` | 读取系统提示词 | — |
| `ctx.messages` | 当前上下文消息 | `convId?` |
| `ctx.estimate` | 估算一组消息的 token | `messages` |

## 插件自身（`plugin.*`，6 个）

当前插件的元信息、版本、数据目录、配置

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `plugin.info` | 当前插件信息 | — |
| `plugin.self` | 当前插件命名空间 | — |
| `plugin.version` | 当前插件唯一版本号 | — |
| `plugin.dataDir` | 插件数据目录 | — |
| `plugin.config` | 插件配置对象 | — |
| `plugin.pkg` | 插件包信息（完整元数据） | — |

## 加载器（`cpl.*`，6 个）

CPL 版本、插件列表、hook/API 目录、主动触发 hook

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `cpl.version` | CPL 版本 | — |
| `cpl.plugins` | 已装插件列表 | — |
| `cpl.emit` | 触发 hook | `hookId`, `ctx` |
| `cpl.hooks` | hook 目录 | — |
| `cpl.apis` | API 目录 | — |
| `cpl.hooksFor` | 某个 hook 的处理器列表 | `hookId` |

## 应用存储（`store.*`，3 个）

读取脱敏设置、按白名单修改设置、取 API Key 掩码

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `store.settings` | 读设置（脱敏） | — |
| `store.patchSettings` | 改设置（白名单） | `patch` |
| `store.apiKeyPreview` | Key 掩码 | — |

## 平台（`platform.*`，4 个）

运行平台、架构、Node 版本、临时目录

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `platform.info` | 运行平台信息 | — |
| `platform.node` | Node 版本 | — |
| `platform.isWindows` | 是否 Windows | — |
| `platform.tmpDir` | 系统临时目录 | — |

## 对话运行（`chat.*`，8 个）

发起 / 中断 / 排队服务端对话运行，回传浏览器执行的委托

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `chat.send` | 发一条消息并阻塞到整轮完成 | `spec` |
| `chat.start` | 发起一次运行，立即返回 runId | `spec` |
| `chat.abort` | 中断某个运行 | `runId` |
| `chat.status` | 运行 / 队列状态 | `spec` |
| `chat.history` | 读取选中分支链的消息 | `spec` |
| `chat.enqueue` | 会话忙时排队下一次运行 | `spec` |
| `chat.pending` | 等待浏览器回传的委托 | `spec` |
| `chat.toolResult` | 回传工具委托结果 | `spec` |

## 运行观测（`runs.*`，6 个）

运行列表、详情、事件回放、等待完成与工具耗时统计

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `runs.list` | 运行列表 | `filter` |
| `runs.get` | 单个运行详情 | `runId` |
| `runs.events` | 某个运行的事件回放 | `spec` |
| `runs.wait` | 等待运行结束 | `runId`, `opts?` |
| `runs.abortAll` | 停掉全部运行 | `spec` |
| `runs.stats` | 运行与工具统计 | `filter` |

## token（`tokens.*`，4 个）

计数、分段预算与费用估算

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `tokens.count` | 统计一段文本的 token | `text` |
| `tokens.countMessages` | 逐条统计消息 token | `messages` |
| `tokens.budget` | 当前上下文剩余预算 | `spec` |
| `tokens.cost` | 按用量估算费用 | `usage`, `model?` |

## 提示词（`prompts.*`，5 个）

系统提示的来源读写、时间地点提醒、合并后的生效设置

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `prompts.system` | 读系统提示及其来源 | `spec` |
| `prompts.setSystem` | 写系统提示（全局或会话） | `spec` |
| `prompts.reminder` | 读时间地点提醒配置 | — |
| `prompts.setReminder` | 改提醒配置 | `patch` |
| `prompts.effective` | 合并后的生效设置 | `spec` |

## 模型（`models.*`，5 个）

模型列表 / 切换 / 详情与账户余额

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `models.list` | 可用模型列表 | `opts?` |
| `models.current` | 当前模型 | `spec` |
| `models.set` | 切换模型（全局或会话） | `spec` |
| `models.info` | 单个模型详情 | `id` |
| `models.balance` | 账户余额 | — |

## 其它插件（`plugins.*`，8 个）

查看与启停其它插件（需 plugins 权限）

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `plugins.list` | 插件列表 | `opts?` |
| `plugins.get` | 插件详情 | `id` |
| `plugins.enable` | 启用插件 | `id` |
| `plugins.disable` | 禁用插件（级联停依赖方） | `id` |
| `plugins.reload` | 重载插件 | `opts?` |
| `plugins.dependents` | 依赖它的插件 | `id` |
| `plugins.unmet` | 未满足的前置条件 | `id` |
| `plugins.logs` | 插件日志 | `id`, `opts?` |

## 设置（`settings.*`，5 个）

按 schema 读写应用设置

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `settings.all` | 全部公开设置 | — |
| `settings.get` | 按点路径取设置 | `key` |
| `settings.set` | 按点路径改设置 | `key`, `value` |
| `settings.schema` | 设置项 schema | — |
| `settings.effective` | 合并后的生效设置 | `spec` |

## 附件（`attachments.*`，5 个）

附件列表、读取、保存与移除

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `attachments.list` | 附件列表 | `filter` |
| `attachments.get` | 附件元数据与路径 | `id` |
| `attachments.read` | 读附件内容 | `spec` |
| `attachments.save` | 保存附件 | `spec` |
| `attachments.remove` | 移除附件 | `id` |

## 备份（`backup.*`，3 个）

创建、列出、恢复会话备份

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `backup.create` | 创建备份 | `opts?` |
| `backup.list` | 备份列表 | — |
| `backup.restore` | 从备份恢复 | `spec` |

## 定时任务（`schedule.*`，3 个）

延时调用本插件自己的 API，重启续跑

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `schedule.after` | 延时调用本插件 API | `spec` |
| `schedule.list` | 定时任务列表 | — |
| `schedule.cancel` | 取消定时任务 | `jobId` |

## mixins（`mixins.*`，4 个）

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `mixins.register` | 给工具 / hook 流程点挂插桩（target 支持工具名、hook:<id>、*） | `spec` |
| `mixins.unregister` | 摘掉自己的插桩 | `id?`, `target?` |
| `mixins.list` | 本插件已注册的插桩 | — |
| `mixins.targets` | 全部被插桩的目标与条数 | — |

## apis（`apis.*`，3 个）

| 接口 | 说明 | 参数 |
| --- | --- | --- |
| `apis.register` | 注册插件 API | `spec` |
| `apis.unregister` | 注销插件 API | `id` |
| `apis.list` | 插件 API 清单 | `ns?` |
