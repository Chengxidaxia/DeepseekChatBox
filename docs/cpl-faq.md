# 常见问题与排错

## 安装类

**Q：zip 传上去报「缺少 data.json」**
A：`data.json` 必须在 zip 根目录。压的时候要进入插件目录再压，不要压外层文件夹。

**Q：报「插件 id 不能使用保留命名空间」**
A：`cdcp` / `cdcptools` / `cpl` 是内置插件的命名空间，换个名字。

**Q：报「缺少 version」**
A：`data.json` 至少要给 `version`（`MAJOR.MINOR.PATCH`）或 `uniqueVersion`（纯数字）之一。建议只写 `version`，唯一版本号由程序派生。

## 版本与依赖

**Q：`@>=1.16.3` 和 `@>=101603` 一样吗？**
A：不一样，也不会互相折算。前者逐段比较插件的 `version` 字段，后者比较 `uniqueVersion`。写哪种就跟哪种字段对齐。

**Q：前置装好了，插件还是「未加载：缺少前置插件」**
A：前置被**禁用**时也是这个结果。到插件页看前置的状态，启用后点「全部重载」。

**Q：改了前置版本，依赖它的插件不动了**
A：版本条件不再满足就会阻塞，同时沿 `requires` 传递到所有下游。调整条件或升级插件后重载。

## hook / json 插件

**Q：`type 不是已知 hook`**
A：hook 名拼错，或当前版本没这个 hook。以 [[CPL Hook 目录]] 为准（共 169 个）。

**Q：json 插件改了值但没生效**
A：只有标注「可改写」的 hook 吃返回值。检查两件事：`event` 是不是 `ctx.set`，hook 是不是改写型。

**Q：`{{content}}` 取不到值**
A：ctx 里没有这个字段。先在 js 里 `api.log.info(Object.keys(ctx))` 看一眼真实的 ctx 键名。

**Q：两个插件都改同一个字段，谁赢？**
A：按 `before` / `after` 拓扑顺序执行，后执行的覆盖先执行的。声明顺序见 [[JSON 插件参考]] 的「执行顺序」。

## JS 插件

**Q：`require('fs') is not allowed`**
A：沙箱只放行 `crypto / path / url / querystring / buffer / util / zlib`。读写文件用 `api.fs.*`（只能落在插件自己的目录）。

**Q：注册工具后模型看不到**
A：三个可能：`tools` 权限没声明；工具名不合法（只允许字母数字 `_` `-`）；工具被「按需加载」过滤了——把设置里的 `toolTopK` 调大，或直接提问让它检索到这个工具。

**Q：热重载后状态丢了**
A：每次重载重建沙箱，模块级变量不保留。持久数据放 `api.kv`。

## Python 插件

**Q：插件状态 error，提示找不到 python**
A：设置 → 通用 → Python 解释器，填绝对路径（如 `K:\Python314\python.exe`）后点「检测」，再回插件页重载。

**Q：hook 里调用 `cdcp.kv.set` 卡住 / 超时**
A：v1.16.6 之前的版本会死锁（单线程读写冲突），已修：读 stdin 与执行处理器分两个线程。确认版本 ≥ 1.16.6。

**Q：`print` 之后插件就报「非协议输出」**
A：stdout 是协议通道。改用 `cdcp.log.info`。

## 运行环境

**Q：设置里改了 Python 路径，需要重启服务吗？**
A：不需要。探测缓存会比对当前配置，改变了就重新探测；已加载的 py 插件点「重新加载」用新解释器。

**Q：插件数据存在哪？**
A：`data/cpl/plugins/<插件id>/`。`_kv.json` 是键值存储，`_config.json` 是配置，`_cpl-state.json` 是启用态与哈希。卸载会删掉整个目录。

**Q：日志在哪看？**
A：插件页详情右侧「日志」分区；也可以 `GET /api/cpl/logs?plugin=<id>&limit=200`。
