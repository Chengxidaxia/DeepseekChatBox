# CPL Hook 目录

> 共 **169 个 hook**。标记「可改写」的，处理器返回值会合并回上下文，后续逻辑看到改写后的内容。
> 本页由 `scripts/gen-docs.mjs` 生成。

## 用法

```js
module.exports = function (api) {
  api.hooks.register({
    hook: 'message.before_send',
    id: 'trim',
    // 返回对象 = 合并回 ctx（仅「可改写」的 hook 吃返回值）
    handler: (ctx) => ({ content: String(ctx.content || '').trim() }),
  });
};
```

```json
{
  "id": "trim",
  "actions": [{ "type": "message.before_send", "event": "ctx.set", "args": [{ "content": "{{content}}" }] }],
  "before": [], "after": []
}
```

json 插件用 `type` 指定 hook、`event` 指定动作；js / py 插件用 `api.hooks.register({ hook, id, handler })` 动态注册，
`api.hooks.emit(id, ctx)` 主动触发。详见 [[JSON 插件参考]] 与 [[JS 插件]]。

## 消息（`message.*`，20 个）

从发送、接收到渲染、编辑、删除的全流程

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `message.before_send` | 用户消息写入会话前 | 是 |
| `message.after_send` | 用户消息写入会话后 | 否 |
| `message.before_receive` | 收到模型首个分片前 | 是 |
| `message.chunk` | 收到模型正文分片 | 是 |
| `message.reasoning_chunk` | 收到模型思考分片 | 是 |
| `message.after_receive` | 一条助手消息接收完成 | 是 |
| `message.before_render` | 消息进入渲染前 | 是 |
| `message.after_render` | 消息渲染完成 | 否 |
| `message.before_edit` | 消息被编辑前 | 是 |
| `message.after_edit` | 消息被编辑后 | 否 |
| `message.before_delete` | 消息被删除前 | 是 |
| `message.after_delete` | 消息被删除后 | 否 |
| `message.before_regenerate` | 重新生成前 | 是 |
| `message.after_regenerate` | 重新生成后 | 否 |
| `message.before_continue` | 继续生成前 | 是 |
| `message.after_continue` | 继续生成后 | 否 |
| `message.before_copy` | 复制消息前 | 是 |
| `message.after_copy` | 复制消息后 | 否 |
| `message.before_branch` | 创建分支前 | 是 |
| `message.after_branch` | 创建分支后 | 否 |

## 上下文（`context.*`，10 个）

构建请求上下文、裁剪、压缩、系统提示词

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `context.before_build` | 构建请求上下文前 | 是 |
| `context.after_build` | 构建请求上下文后 | 是 |
| `context.before_trim` | 裁剪上下文前 | 是 |
| `context.after_trim` | 裁剪上下文后 | 是 |
| `context.token_count` | 统计 token 时 | 是 |
| `context.system_prompt` | 拼装系统提示词时 | 是 |
| `context.before_compress` | 上下文压缩前 | 是 |
| `context.after_compress` | 上下文压缩后 | 是 |
| `context.before_summarize` | 历史摘要生成前 | 是 |
| `context.after_summarize` | 历史摘要生成后 | 是 |

## 请求（`request.*`，10 个）

请求体构造、发送、响应、重试、中断

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `request.before_build` | 请求体构造前 | 是 |
| `request.after_build` | 请求体构造后 | 是 |
| `request.before_send` | 请求发出前 | 是 |
| `request.after_send` | 请求已发出 | 否 |
| `request.after_response` | 收到响应头 | 是 |
| `request.chunk` | 收到原始分片 | 是 |
| `request.error` | 请求出错 | 是 |
| `request.retry` | 请求重试时 | 是 |
| `request.abort` | 请求被中断 | 否 |
| `request.done` | 请求结束（含失败） | 否 |

## 响应（`response.*`，7 个）

解析、渲染、工具调用识别、用量

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `response.before_parse` | 解析响应前 | 是 |
| `response.after_parse` | 解析响应后 | 是 |
| `response.before_render` | 响应渲染前 | 是 |
| `response.after_render` | 响应渲染后 | 否 |
| `response.tool_call_detected` | 检测到工具调用 | 是 |
| `response.finish_reason` | 收到结束原因 | 是 |
| `response.usage` | 收到用量统计 | 是 |

## 工具（`tool.*`，11 个）

注册、调用前后、结果返回、轮次上限

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `tool.before_register` | 工具注册前 | 是 |
| `tool.after_register` | 工具注册后 | 否 |
| `tool.before_call` | 工具执行前 | 是 |
| `tool.after_call` | 工具执行后 | 是 |
| `tool.before_result` | 工具结果返回模型前 | 是 |
| `tool.after_result` | 工具结果已返回 | 否 |
| `tool.error` | 工具执行异常 | 是 |
| `tool.unknown` | 调用了不存在的工具 | 是 |
| `tool.definitions.before_build` | 工具定义下发前 | 是 |
| `tool.definitions.after_build` | 工具定义下发后 | 是 |
| `tool.round_limit` | 工具轮次达到上限 | 是 |

## 会话（`conv.*`，14 个）

创建、切换、删除、重命名、置顶、移动、导出

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `conv.before_create` | 新建会话前 | 是 |
| `conv.after_create` | 新建会话后 | 否 |
| `conv.before_switch` | 切换会话前 | 是 |
| `conv.after_switch` | 切换会话后 | 否 |
| `conv.before_delete` | 删除会话前 | 是 |
| `conv.after_delete` | 删除会话后 | 否 |
| `conv.before_rename` | 重命名会话前 | 是 |
| `conv.after_rename` | 重命名会话后 | 否 |
| `conv.before_pin` | 置顶切换前 | 是 |
| `conv.after_pin` | 置顶切换后 | 否 |
| `conv.before_move` | 移动到分组前 | 是 |
| `conv.after_move` | 移动到分组后 | 否 |
| `conv.before_export` | 导出会话前 | 是 |
| `conv.after_export` | 导出会话后 | 否 |

## 分组（`group.*`，8 个）

分组增删改与排序

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `group.before_create` | 新建分组前 | 是 |
| `group.after_create` | 新建分组后 | 否 |
| `group.before_rename` | 分组重命名前 | 是 |
| `group.after_rename` | 分组重命名后 | 否 |
| `group.before_delete` | 删除分组前 | 是 |
| `group.after_delete` | 删除分组后 | 否 |
| `group.before_move` | 分组排序前 | 是 |
| `group.after_move` | 分组排序后 | 否 |

## 设置（`settings.*`，8 个）

读取、修改、重置、导入导出

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `settings.before_load` | 读取设置前 | 是 |
| `settings.after_load` | 读取设置后 | 是 |
| `settings.before_patch` | 修改设置前 | 是 |
| `settings.after_patch` | 修改设置后 | 否 |
| `settings.before_reset` | 重置设置前 | 是 |
| `settings.after_reset` | 重置设置后 | 否 |
| `settings.before_export` | 导出设置前 | 是 |
| `settings.after_export` | 导出设置后 | 否 |

## 存储（`store.*`，10 个）

读写盘与导入前后

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `store.before_read` | 读盘前 | 是 |
| `store.after_read` | 读盘后 | 是 |
| `store.before_write` | 写盘前 | 是 |
| `store.after_write` | 写盘后 | 否 |
| `store.before_delete` | 删除数据前 | 是 |
| `store.after_delete` | 删除数据后 | 否 |
| `store.before_import` | 导入数据前 | 是 |
| `store.after_import` | 导入数据后 | 否 |
| `store.before_migrate` | 数据迁移前 | 是 |
| `store.after_migrate` | 数据迁移后 | 否 |

## 界面（`ui.*`，20 个）

渲染、主题、语言、输入区、消息挂载

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `ui.before_render` | 界面渲染前 | 是 |
| `ui.after_render` | 界面渲染后 | 否 |
| `ui.composer.before_mount` | 输入区挂载前 | 是 |
| `ui.composer.before_send` | 点击发送前 | 是 |
| `ui.composer.after_send` | 点击发送后 | 否 |
| `ui.composer.input` | 输入框内容变化 | 是 |
| `ui.message.before_mount` | 消息节点挂载前 | 是 |
| `ui.message.after_mount` | 消息节点挂载后 | 否 |
| `ui.message.action` | 点击消息操作按钮 | 是 |
| `ui.sidebar.before_mount` | 侧栏挂载前 | 是 |
| `ui.sidebar.item_click` | 点击侧栏条目 | 是 |
| `ui.theme.change` | 主题变化 | 是 |
| `ui.lang.change` | 语言变化 | 是 |
| `ui.dialog.before_open` | 弹窗打开前 | 是 |
| `ui.dialog.after_open` | 弹窗打开后 | 否 |
| `ui.dialog.before_close` | 弹窗关闭前 | 是 |
| `ui.contextmenu.build` | 构建右键菜单 | 是 |
| `ui.shortcut` | 触发快捷键 | 是 |
| `ui.settings.before_open` | 打开设置前 | 是 |
| `ui.settings.after_open` | 打开设置后 | 否 |

## 网络（`net.*`，6 个）

请求前后与错误

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `net.before_request` | 插件发起网络请求前 | 是 |
| `net.after_response` | 插件收到响应后 | 是 |
| `net.error` | 插件网络请求失败 | 是 |
| `net.before_retry` | 网络重试前 | 是 |
| `net.timeout` | 网络超时 | 是 |
| `net.rate_limited` | 被限流 | 是 |

## 应用（`app.*`，8 个）

启动、就绪、心跳

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `app.before_start` | 应用启动前 | 是 |
| `app.after_start` | 应用启动后 | 否 |
| `app.ready` | 就绪 | 否 |
| `app.before_exit` | 退出前 | 是 |
| `app.tick` | 心跳（每分钟） | 否 |
| `app.idle` | 空闲 | 否 |
| `app.error` | 未捕获异常 | 是 |
| `app.visibility` | 页面可见性变化 | 是 |

## 搜索（`search.*`，4 个）

搜索与历史搜索

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `search.before_query` | 工具检索前 | 是 |
| `search.after_query` | 工具检索后 | 是 |
| `search.history.before` | 历史检索前 | 是 |
| `search.history.after` | 历史检索后 | 是 |

## 用量（`usage.*`，4 个）

用量统计与计费

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `usage.before_count` | 统计用量前 | 是 |
| `usage.after_count` | 统计用量后 | 是 |
| `usage.before_cost` | 计算费用前 | 是 |
| `usage.after_cost` | 计算费用后 | 是 |

## 模型（`model.*`，6 个）

模型选择与调用

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `model.before_select` | 选择模型前 | 是 |
| `model.after_select` | 选择模型后 | 是 |
| `model.before_call` | 调用模型前 | 是 |
| `model.after_call` | 调用模型后 | 是 |
| `model.error` | 模型调用失败 | 是 |
| `model.fallback` | 模型降级 | 是 |

## 子智能体（`subagent.*`，6 个）

运行与压缩前后

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `subagent.before_run` | 子智能体运行前 | 是 |
| `subagent.after_run` | 子智能体运行后 | 是 |
| `subagent.before_task` | 子任务拆分前 | 是 |
| `subagent.after_task` | 子任务完成后 | 否 |
| `subagent.before_compress` | 子模型压缩前 | 是 |
| `subagent.after_compress` | 子模型压缩后 | 是 |

## 附件（`attachment.*`，6 个）

上传与打开前后

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `attachment.before_upload` | 附件上传前 | 是 |
| `attachment.after_upload` | 附件上传后 | 否 |
| `attachment.before_open` | 打开附件前 | 是 |
| `attachment.after_open` | 打开附件后 | 否 |
| `attachment.before_delete` | 删除附件前 | 是 |
| `attachment.after_delete` | 删除附件后 | 否 |

## cpl（`cpl.*`，11 个）

| Hook | 说明 | 可改写上下文 |
| --- | --- | --- |
| `cpl.before_load` | 插件加载前 | 是 |
| `cpl.after_load` | 插件加载后 | 否 |
| `cpl.before_enable` | 插件启用前 | 是 |
| `cpl.after_enable` | 插件启用后 | 否 |
| `cpl.before_disable` | 插件禁用前 | 是 |
| `cpl.after_disable` | 插件禁用后 | 否 |
| `cpl.before_unload` | 插件卸载前 | 是 |
| `cpl.after_unload` | 插件卸载后 | 否 |
| `cpl.conflict` | 注册冲突 | 是 |
| `cpl.install` | 插件安装 | 否 |
| `cpl.upgrade` | 插件升级 | 否 |
