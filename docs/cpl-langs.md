# Lua / Ruby 插件

> `scripts/*.lua` 与 `scripts/*.rb` 由宿主拉起**长驻子进程**运行，通过 JSON-Lines 与宿主通信。注册出来的 hook / 工具 / API 与 js、py 插件完全等价。

## 环境要求

| 语言 | 版本 | 探测方式 |
| --- | --- | --- |
| Lua | 5.3 / 5.4 / LuaJIT | 依次试 `lua` `lua5.4` `lua54` `lua5.3` `luajit` |
| Ruby | ≥ 3.0 | `ruby` |

没装或不在 PATH 里时，在「设置 → 通用 → 脚本解释器」里填绝对路径。找不到解释器时插件会停在 `error` 状态，日志里写明试过哪些命令。

## Lua

```lua
local cdcp = require('cdcp')

cdcp.hook('message.before_send', function(ctx)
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
```

- `cdcp.tool(name, description, fn)` 或 `cdcp.tool({ name = ..., description = ..., fn = ... })`；
- 返回值用 Lua table，字段名与 js 一致（`ok` / `text` / `data`）；
- `cdcp.run()` 必须调用，否则宿主收不到注册项。

## Ruby

```ruby
require "cdcp"

Cdcp.hook("message.before_send") do |ctx|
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
```

- 注册方法都用 block：`Cdcp.tool(name, description) { |args| ... }`；
- 返回 Hash，键用 Symbol 或 String 都可以（宿主按 JSON 收）。

## 能调什么

与 js 插件同一套接口，通过 `cdcp.<命名空间>.<方法>` 调用，同步返回：

```lua
local cfg  = cdcp.config.get('threshold', 5)
local data = cdcp.kv.get('cache')
cdcp.cache.set('hot', 1, 60)
local r    = cdcp.util.md5('abc')
```

`cdcp.call('net.fetch', 'https://example.com') ` 这种点号写法也支持，适合方法名拼出来的场景。权限仍由 `data.json` 的 `permissions` 控制——没声明的能力调用会直接报错。

## 约束

| 限制 | 值 |
| --- | --- |
| 进程模型 | 一个插件一个子进程，卸载/禁用时回收 |
| 单次调用超时 | 30s（hook 5s） |
| 输出协议 | 每行一个 JSON；调试请用 `cdcp.log`，`print` 会被当成非协议输出丢弃 |
| 单脚本体积 | 2 MB |
| 文件访问 | 只能通过 `cdcp.fs`（宿主校验路径），不能直接读盘 |

## 排错

| 现象 | 原因 |
| --- | --- |
| 插件 `error`，日志说「找不到可用的 Lua」 | 没装或不在 PATH；在设置里填绝对路径 |
| 插件 `error`，日志有 traceback | 脚本自身报错，按 traceback 行号改 |
| hook 没生效 | 忘了 `cdcp.run()`，或 hook 名不在 [[CPL Hook 目录]] 里 |
| 日志出现「非协议输出」 | 用了 `print` / `puts`，换成 `cdcp.log` |
