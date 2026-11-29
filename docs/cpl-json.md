# JSON 插件参考（`contents/*.json`）

> json 插件 = `data.json` + `contents/` 下的若干 `.json`。不写代码，靠声明把 hook 接到 API 上。

## 文件组织

```
contents/
├─ trim.json         一个对象 = 一个方法
├─ hooks.json        一个数组 = 多个方法
└─ extra.json        可以有很多个文件，最终合并成一张方法表
```

加载顺序按文件名，`id` 在整包内必须唯一（重复会直接安装失败：`方法 id 重复：xxx`）。

## 方法对象

```json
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
```

| 字段 | 必填 | 校验规则 |
| --- | --- | --- |
| `id` | 是 | `[A-Za-z_][A-Za-z0-9_.-]*`；同一插件内唯一 |
| `name` | 否 | ≤80 字 |
| `description` | 否 | ≤400 字 |
| `actions` | 是 | 非空；每项必须有 `type` 与 `event` |
| `before` / `after` | 否 | 字符串数组，元素是处理器 id |

## action 对象

```json
{
  "type": "message.before_send",
  "event": "log.info",
  "args": ["长度 {{content}}"],
  "when": null
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `type` | 是 | hook 名。既可以是裸名（`message.before_send`），也可以带命名空间与版本条件（`other@>=1.0.0:method`）。**必须是已注册的 hook**，否则安装失败 |
| `event` | 是 | 动作，判定见下 |
| `args` | 否 | 参数；非数组会包成单元素数组；支持 `{{ctx.path}}` |
| `when` | 否 | 预留，不参与求值 |

### `event` 的判定顺序

1. **API**：名字在接口目录里（`log.info`、`kv.set`、`net.post`、`ui.toast`、`tools.call` …）→ 调用，参数摊开传入；
2. **hook**：名字在 hook 目录里 → 转而 `emit` 那个 hook，ctx 是「当前 ctx + args + from」；
3. **其它**：当作插件私有事件派发，事件名 `<插件id>:<event>`，需要 `events` 权限。

`ctx.set` / `context.set` 是特例：不走上面三步，直接把 `args[0]` 作为 patch 返回给 hook 分发器。

### `{{…}}` 取值规则

| 写法 | 结果 |
| --- | --- |
| `"{{content}}"` | 整串是占位符 → **保留原类型**（对象还是对象，数字还是数字） |
| `"长度是 {{content.length}}"` | 混在文本里 → 替换为字符串，取不到值就替换成空串 |
| `"{{message.role}}"` | 支持点路径 |

## 完整示例：翻译前缀 + 计数

```json
[
  {
    "id": "add_prefix",
    "name": "加前缀",
    "actions": [
      {
        "type": "message.before_send",
        "event": "ctx.set",
        "args": [{ "content": "请用中文回答：{{content}}" }]
      }
    ]
  },
  {
    "id": "count_sent",
    "name": "统计发送次数",
    "actions": [
      { "type": "message.before_send", "event": "kv.incr", "args": ["sent", 1] },
      { "type": "message.before_send", "event": "log.info", "args": ["已发送 {{content}}"] }
    ]
  }
]
```

对应 `data.json` 必须声明权限：

```json
{
  "id": "demo",
  "version": "1.0.0",
  "name": "json 示例",
  "permissions": ["kv", "log"]
}
```

## 执行顺序

同一个 hook 上可能挂很多处理器，顺序是：

1. `before` / `after` 声明的相对顺序（拓扑排序）；
2. 无声明时按注册顺序（同一插件的多个方法按 `id` 的注册次序）；
3. 某一处理器抛错不会中断整条链，只记日志并累计熔断计数（连续 5 次失败熔断 60s）。

## 常见错误

| 报错 | 原因 |
| --- | --- |
| `方法 id 重复：xxx` | 两个文件里写了同一个 `id` |
| `type 不是已知 hook：xxx` | hook 名拼错，或该版本还没这个 hook |
| `event 不是可调用的 API：xxx` | `event` 写成 API 但路径不对（如 `log.infoo`） |
| `权限不足：插件 x 未声明 kv 权限` | `data.json` 漏了 `permissions` |
