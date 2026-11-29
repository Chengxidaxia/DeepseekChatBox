# 快速开始：写第一个插件

> 5 分钟做一个「发送前自动加一句前缀」的 json 插件，不需要写代码。

## 1. 建目录

```
prefixplug/
├─ data.json
└─ contents/
   └─ prefix.json
```

注意：**没有** `scripts/`，纯 json 插件只用这两个文件。

## 2. `data.json`

```json
{
  "id": "prefixplug",
  "version": "1.0.0",
  "name": "加前缀",
  "description": "发送前在消息前面加一句要求",
  "author": "you"
}
```

## 3. `contents/prefix.json`

```json
{
  "id": "prefix",
  "name": "加前缀",
  "description": "拼接一段固定文本",
  "actions": [
    {
      "type": "message.before_send",
      "event": "ctx.set",
      "args": [{ "content": "请用中文回答：{{content}}" }]
    }
  ],
  "before": [],
  "after": []
}
```

拆开看这一行：

- `type` = **什么时候**：用户消息写入会话前（hook 名，必须是 [[CPL Hook 目录]] 里存在的）；
- `event` = **做什么**：`ctx.set` 表示「把 args[0] 合并进上下文」，这是 json 插件唯一的改写出口；
- `args` = **用什么值**：`{{content}}` 从 ctx 取当前文本。**混在字符串里**会做文本替换（结果变成 `请用中文回答：你好`）；如果整个字符串只有 `{{content}}`，则保留原始类型。

> json 插件能做的是「取值 + 拼接 + 调接口」。像 `strip()`、正则替换这类**计算**做不了，得写 js / py（见第 6 节）。

## 4. 打包

进入插件目录再压，让 `data.json` 位于 zip 根：

```bash
cd prefixplug && zip -r ../prefixplug.zip .
```

## 5. 安装并验证

1. 程序内打开 `/cpl`；
2. 「安装插件」选 `prefixplug.zip`；
3. 列表里出现「加前缀」，状态 `enabled`；
4. 点详情：「实现」显示 `1 方法 / 0 脚本`，「日志」没有报错；
5. 随便发一条消息，看会话里存的是不是带上了前缀。

## 6. 需要真正的计算？换 js / py

```js
// scripts/main.js —— 删掉 contents/，只留这个
module.exports = function (api) {
  api.hooks.register({
    hook: 'message.before_send',
    id: 'trim',
    handler: (ctx) => ({ content: String(ctx.content || '').trim() }),
  });
};
```

```python
# scripts/main.py —— 能力与上面等价
import cdcp

@cdcp.hook('message.before_send')
def trim(ctx):
    return {'content': (ctx.get('content') or '').strip()}

cdcp.run()
```

同一个 `id` 重新安装就是升级，旧注册会先卸掉。

## 接下来

- [[JSON 插件参考]]：`contents/*.json` 每个字段的准确语义与判定规则
- [[CPL 插件开发]]：完整包结构、`data.json` 全字段、权限、依赖与版本条件
- [[JS 插件]]：注册工具 / hook / 插件 API / UI
- [[Python 插件]]：`import cdcp` 的写法与解释器配置
- [[CPL Hook 目录]]：169 个 hook 全表
- [[CPL 接口文档]]：200 个 API 全表
