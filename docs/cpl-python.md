# Python 插件

> `scripts/*.py` 由一个长驻的 Python 子进程执行，通过 JSON Lines 双工协议与宿主通信。
> 插件脚本里 `import cdcp` 就能拿到**与 js 插件同一套接口**（200 个 API、169 个 hook）。

## 1. 指定 Python 解释器

在 **设置 → 通用 → Python 解释器** 里填路径，例如：

```
K:\Python314\python.exe
```

- 留空 = 自动探测（Windows 依次试 `python` / `python3` / `py`）；
- **填了路径就只认它**，找不到会明确报错，不会偷偷换一个版本；
- 改完不需要重启服务，插件页点「重新加载」即生效；
- 当前生效的解释器会显示在输入框下方（路径 + 版本号）。

也可以用接口确认：

```bash
curl -s -X POST localhost:17321/api/python/probe -H "Content-Type: application/json" -d '{"path":""}'
curl -s localhost:17321/api/python/status
```

## 2. 最小例子

```python
# scripts/main.py
import cdcp

@cdcp.hook('message.before_send')
def trim(ctx):
    return {'content': (ctx.get('content') or '').strip()}

@cdcp.tool(name='word_count', description='统计词数')
def word_count(text=''):
    return {'ok': True, 'text': str(len(str(text).split()))}

cdcp.run()
```

`data.json`：

```json
{
  "id": "pyplug",
  "version": "1.0.0",
  "name": "Python 示例",
  "permissions": ["kv", "log", "tools", "hooks"]
}
```

## 3. `import` 的三种写法

```python
import cdcp                      # cdcp.kv.get('k')
from cdcp import hook, tool, kv  # kv.get('k')
from cdcp.kv import get, set     # 直接取方法（与 CPL 接口同名）
from cdcp import api             # api.kv.get('k')，对象式入口
```

`cdcp.api` 是对象式代理：`cdcp.api.net.post(url, body)` 等价于 `cdcp.net.post(url, body)`，也等价于 js 的 `api.net.post(url, body)`。

## 4. 装饰器

| 装饰器 | 作用 |
| --- | --- |
| `@cdcp.hook(hook名, id=None, before=None, after=None)` | 声明 hook。函数收 `ctx` dict，返回 dict 即 patch |
| `@cdcp.tool(name=None, description="", parameters=None)` | 声明工具。函数收关键字参数，返回值同 js 的 `{ok,text,data}` |
| `@cdcp.api_route(id, description="")` | 声明插件 API，别的插件用 `插件id:id` 调用 |
| `cdcp.ui.declare(slot, id, **kw)` | 声明式 UI 扩展 |

> 装饰器名与 `cdcp.api` 模块不冲突：声明 API 用 `api_route`，`api` 留给对象式入口。

## 5. 调用宿主接口

```python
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
```

- 所有接口名见 [[CPL 接口文档]]，**点号路径就是方法路径**；
- 权限照样生效：没在 `data.json` 里声明的能力会抛 `CplError: 权限不足…`；
- `cdcp.get('a.b')` 用来读非函数的属性（如 `plugin.uniqueVersion`、`cpl.version`）。

## 6. 协议与生命周期

```
宿主 → py   init / hook / tool / api / rpc-res / shutdown
py → 宿主   ready / rpc / done / log
```

- 插件脚本加载时被 `runpy` 执行一次（`__name__ = "__plugin__"`）；
- **脚本最后必须调 `cdcp.run()`**，它会上报注册项并进入主循环；
- 主循环里 hook/tool/api 在**单工作线程**排队执行，保证插件状态不被并发打乱；读 stdin 是另一个线程，所以处理器里可以安全地同步调用宿主 API；
- 卸载 / 重载插件时会先发 `shutdown` 再关闭进程，不会残留。

## 7. 注意事项

| 事项 | 说明 |
| --- | --- |
| `print` | **不要用**。stdout 是协议通道，请用 `cdcp.log.info(...)` |
| 依赖第三方库 | 装在你指定的解释器里（`python -m pip install xxx`），插件运行环境就是那个解释器 |
| 超时 | 初始化 15s；hook 5s；工具 120s；宿主 API 单次 30s |
| 异常 | 会回传成 `done.ok=false`，traceback 写进插件日志 |
| 多脚本 | 同一个插件的多个 `.py` 在同一个进程里按文件名顺序加载，共享 `cdcp` 的注册表 |
| 老式脚本 | 不 `import cdcp` 的脚本按「一次性」处理：宿主喂一个 JSON、脚本吐一个 JSON（兼容旧写法，能力受限） |

## 8. 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `找不到可用的 python` | 设置里填的路径不存在，或没装 Python。去设置页点「检测」看具体报错 |
| `python 插件初始化失败` | 脚本 import 阶段抛异常，日志里有完整 traceback |
| hook 不触发 | 检查 `@cdcp.hook` 的名字是否存在于 [[CPL Hook 目录]]，以及 `data.json` 是否声明了 `hooks` 权限 |
| 工具报「没有注册名为 x 的工具」 | 装饰器里的 `name` 与调用名不一致 |
| 调用 API 报权限不足 | `data.json` 的 `permissions` 漏了对应项 |
