# CPL 插件开发指南

> 适用于 DeepSeek ChatBox v1.16.4。CPL（ChatBox Plugin Loader）是内置的扩展加载器，
> 支持 `json` / `js` / `py` 三种插件写法，插件以 zip 安装，可启停、卸载、热重载。

## 目录结构

```
myplug/
├─ data.json        清单：id / version / name / description / author / permissions / requires …
├─ index.js         js 插件入口（json 插件可省略）
└─ assets/          图标等静态资源（可选）
```

打包成 zip 后，在 **插件页 → 安装插件** 里选中即可。

## data.json

```json
{
  "id": "myplug",
  "version": "1.0.0",
  "name": "示例插件",
  "description": "一句话说明这个插件做什么",
  "author": "you",
  "permissions": ["tools", "kv"],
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
| `id` | 是 | 命名空间，`[a-z][a-z0-9_-]*`，不可与内置插件重名 |
| `version` | 是 | 语义版本 `MAJOR.MINOR.PATCH`，版本条件按它逐段比较 |
| `uniqueVersion` | 否 | 唯一版本号；省略时按 `version` 派生（插件页会标注「派生」） |
| `name` / `description` / `author` | 否 | 展示用 |
| `permissions` | 否 | 能力白名单，见「权限」 |
| `requires` | 否 | 前置插件（硬依赖），不满足则不加载，并沿依赖链传递阻塞 |
| `loadAfter` / `loadBefore` | 否 | 软顺序，对方不存在就忽略 |
| `conflicts` | 否 | 冲突插件，同时启用会被拒绝 |
| `config` | 否 | 配置项 schema，`api.config.get/set` 按它读写与重置 |

## 三种写法

### js（能力最全）

```js
module.exports = {
  async onLoad(api) {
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
  },
  onUnload(api) {
    api.tools.unregister('word_count');
  },
  hooks: {
    'message.before_send'(ctx) {
      return { ctx: { ...ctx, content: String(ctx.content || '').trim() } };
    },
  },
};
```

### json（无代码，配置型）

```json
{
  "id": "quickprompt",
  "version": "1.0.0",
  "slashCommands": [
    { "name": "翻译", "prompt": "把下面的内容翻译成中文：{{input}}" }
  ],
  "hooks": {
    "message.before_send": [{ "set": "content", "from": "content" }]
  }
}
```

### py（受限 Python）

```python
def on_load(api):
    api.log.info("hello from python")
```

## 工具与命名空间

- 工具注册在插件自己的命名空间下，内部 ID 是 `myplug:word_count`。
- 模型侧只接受 `[A-Za-z0-9_-]`，所以下发给模型时写成 `myplug__word_count`，这是唯一的例外。
- 调用别的插件的工具要写完整 ID：`api.tools.call('other:foo', args)`；只写裸名只会命中自己。

## 依赖与版本条件

`requires` / `loadAfter` 里的写法：`ns`、`ns@版本条件`、`@版本条件`（省略命名空间时，插件内指向自己）。

| 写法 | 含义 |
| --- | --- |
| `cdcptools` | 任意版本 |
| `cdcptools@>=1.16.0` | 语义版本逐段比较（缺段补 0） |
| `cdcptools@[1.16.0,1.20.0]` | 闭区间，也支持 `(a,b)` `[a,b)` `(a,b]` |
| `cdcptools@>=101605` | 纯数字按 `uniqueVersion` 比较 |

版本不满足时插件不会加载，插件页会写明「前置 xxx 版本不满足 …（当前 1.16.4）」。
被禁用的前置会让依赖它的插件一起停下，重新启用后自动恢复。

## 调试

- 插件页右侧详情有「日志」分区，`api.log.*` 直接写在这里。
- 「实现」行会显示方法数 / hook 数 / 脚本数，注册失败会以红框标出原因。
- 修改插件后点「重新加载」即可热重载，不需要重启服务。
