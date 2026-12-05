# JS 插件

> `scripts/*.js` 在沙箱（`vm`）里执行，拥有全部 207 个接口。安全边界是「防手滑」，不是「防恶意」——插件属于本地可信代码，请自行审查来源。

## 两种写法

**推荐 `cdcp` 库写法**（与 ts / py / lua / ruby 一致，好迁移）：

```js
const cdcp = require('cdcp');

cdcp.hook('message.before_send', (ctx) => ({ content: String(ctx.content || '').trim() }));

cdcp.tool('word_count', { description: '统计词数' }, (args) => ({
  ok: true,
  text: String(args.text || '').split(/\s+/).filter(Boolean).length + ' 词',
}));

cdcp.api_route('ping', () => 'pong', '自检');
cdcp.run();          // 必须调用，宿主靠它收注册项
```

**老的 `api` 写法继续可用**，下面的 `api.tools.register` 等示例都是这套：

```js
module.exports = function (api) {
  api.tools.register({ /* ... */ });
};
```

两种写法可以在同一个插件里混用（都能注册到同一份注册表）。想写 TypeScript 见 [[TypeScript 插件]]。

## 入口

```js
module.exports = function (api) {
  // 初始化：注册工具 / hook / API / UI
};
```

- 也支持 `module.exports = async (api) => {}`，返回值是 Promise 时加载会等它完成；
- 一个插件可以有多个 `.js`，**按文件名顺序**依次执行，各自独立的 `module` 作用域；
- 顶层不要用 `await`，不要开长驻定时器（重载后旧沙箱会被丢弃）。

## 注册工具

```js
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
```

- 内部 ID 是 `插件id:工具名`；下发给模型时变成 `插件id__工具名`（模型只接受 `[A-Za-z0-9_-]`，这是唯一的例外）；
- 处理器的返回值统一成 `{ ok, text, data? }`，`text` 是给模型看的正文；
- 调用别的插件的工具写全名：`await api.tools.call('other:foo', {})`。

## 注册 hook

```js
api.hooks.register({
  hook: 'message.before_send',
  id: 'trim',
  before: [],            // 也可写别的处理器 id
  after: [],
  handler: (ctx) => ({ content: String(ctx.content || '').trim() }),
});
```

- 返回对象 = 合并进 ctx（只有标注「可改写」的 hook 才吃返回值）；
- 返回 `null` / `undefined` = 不改；
- 处理器的超时是 5s，超时按失败计（连续 5 次熔断 60s）。

## 注册插件 API

```js
api.apis.register({
  id: 'check',
  description: '自检',
  fn: async () => ({ ok: true }),
});
// 别的插件：api.tools.call(...) 之外，直接用 'myplug:check' 引用
```

## 订阅事件 / 发事件

```js
api.events.on('myplug:ready', (payload) => {});
api.events.emit('myplug:ready', { at: Date.now() });
```

事件名自动加插件前缀，插不进别人的命名空间。

## 存储

```js
api.kv.set('last', Date.now());        // 落 _kv.json，延迟 300ms 合并写盘
api.config.get('threshold', 5);        // 落 _config.json，默认值来自 data.json 的 config
api.cache.set('hot', 1, 60);           // 进程内 TTL，重启即失效
```

## 网络

```js
const r = await api.net.fetch('https://example.com/api', { method: 'POST', json: { a: 1 } });
if (r.ok) api.log.info(r.status, r.json);
```

## UI

```js
api.ui.toast('已保存');
api.ui.addSettingsSection({ id: 'myplug', title: '我的插件', rows: [] });
```

## 约束

| 限制 | 值 |
| --- | --- |
| 单脚本体积 | 2 MB |
| 单次执行超时 | 10s（hook 5s / 工具 120s） |
| 允许的 `require` | `crypto` `path` `url` `querystring` `buffer` `util` `zlib` |
| 存档容量 | 4000 个文件 / 64 MB |

## 最小可用模板

```js
module.exports = function (api) {
  api.log.info('hello');
  api.tools.register({
    name: 'ping',
    description: '返回 pong',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => ({ ok: true, text: 'pong' }),
  });
};
```
