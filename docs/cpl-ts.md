# TypeScript 插件

> `scripts/*.ts` 在加载前转成 CJS 再进沙箱，能力和 js 插件完全一样。**推荐新插件用 ts 写**：注册项有类型、参数有补全，改起来不容易写错。

## 和 js 的关系

| | `.js` | `.ts` |
| --- | --- | --- |
| 执行方式 | 直接进 `vm` | 先擦类型、再把 import/export 转成 require |
| 类型检查 | 无 | 无（宿主只擦类型，不做类型检查） |
| 老写法 `module.exports = function (api) {}` | 支持 | 支持 |
| `cdcp` 库写法 | 支持 | 支持 |

两者可以混着放，同一个插件里 `.ts` 和 `.js` 会按脚本顺序依次执行。**现有的 js 插件不用改**。

## 第一个 ts 插件

```
tsplug/
├─ data.json
└─ scripts/
   ├─ main.ts
   └─ lib/
      └─ text.ts
```

`data.json`：

```json
{
  "id": "tsplug",
  "version": "1.0.0",
  "name": "TS 示例",
  "permissions": ["kv", "log", "tools", "hooks"]
}
```

`scripts/lib/text.ts`：

```ts
export interface CountResult { words: number; chars: number }

export function count(text: string): CountResult {
  const t = text.trim();
  return { words: t ? t.split(/\s+/).length : 0, chars: t.length };
}

export default function join(parts: string[], sep = " "): string {
  return parts.join(sep);
}
```

`scripts/main.ts`：

```ts
import type { Cdcp, HookCtx } from "cdcp";
import cdcp from "cdcp";
import { count, type CountResult } from "./lib/text";
import join from "./lib/text";

interface Opts { sep?: string }

const opts: Opts = { sep: "|" };

cdcp.tool("word_count", { description: "统计词数与字符数" }, (args: { text?: string }) => {
  const r: CountResult = count(String(args?.text ?? ""));
  return { ok: true, text: `${r.words} 词 / ${r.chars} 字符`, data: r };
});

cdcp.hook("context.system_prompt", (ctx: HookCtx) => ({
  systemPrompt: join(["ts", String(ctx.systemPrompt ?? "")], opts.sep),
}));

cdcp.api_route("wc", (text: string = "") => count(text), "统计词数");
cdcp.run();
```

## 支持哪些 TS 语法

类型擦除用 Node 内置实现（`module.stripTypeScriptTypes`，`transform` 模式），下面这些都实测可用：

| 语法 | 说明 |
| --- | --- |
| `interface` / `type` | 直接擦掉 |
| 类型注解、返回值注解 | 擦掉 |
| 泛型 `<T>` | 擦掉 |
| `as` / `satisfies` / 非空断言 `!` | 擦掉 |
| `enum` | 转成运行时代码（支持字符串与数字枚举） |
| `namespace` | 转成 IIFE |
| 构造函数参数属性 `constructor(private x: number)` | 转成字段赋值 |
| `declare` / `.d.ts` | 不产生代码 |
| `import type` | 整行删除 |

**不支持**（会在加载时报错，错误里带文件名）：

- `export * from "..."` / `export { a } from "..."` —— 请在源文件里显式导出再 import；
- 装饰器 `@decorator` —— 没有编译器插件，语法不落地；
- 路径别名 `@/xxx`（tsconfig 的 `paths` 不生效）—— 用相对路径。

## import / export 怎么落地

沙箱没有 ESM 加载器，所以下面这些写法会被改写成 CJS：

```ts
import cdcp from "cdcp";                    // const cdcp = __cpl_default(require("cdcp"))
import { a, b as c } from "./m";            // const { a, b: c } = require("./m")
import * as ns from "./m";                  // const ns = require("./m")
import "./side";                            // require("./side")
export const VERSION = "1.0";               // 末尾 Object.assign(module.exports, { VERSION })
export default function main() {}           // module.exports.default = ...
export { a as renamed };                    // module.exports.renamed = a
```

## 多文件与入口

- **只有 `scripts/` 根目录下的文件是入口**，会被依次执行；
- 子目录（`scripts/lib/` 等）只作为模块，被 `import` 时才加载，不会自动执行；
- 一个入口都没有时（例如只写了 `scripts/main/index.ts`）会退化为全部执行，兼容老布局；
- 相对导入会自动补扩展名：`./lib/text` → `text.ts` → `text.js` → `text/index.ts`；
- 写 `./util.js` 但只有 `util.ts` 时，会自动回退到 `.ts`（TS 工程常见写法）；
- 导入不能跑出插件目录，也不能 require 白名单外的包。

## 编辑器里的类型补全

宿主会把运行时和类型声明写到数据目录：

```
<数据目录>/cpl/jsruntime/cdcp/
├─ index.js
├─ index.d.ts
└─ package.json
```

在你的 tsconfig 里指过去即可：

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "commonjs",
    "moduleResolution": "node",
    "strict": true,
    "esModuleInterop": true,
    "baseUrl": ".",
    "paths": {
      "cdcp": ["./node_modules/cdcp/index.d.ts"]
    }
  }
}
```

不想配 paths 时，也可以把 `index.d.ts` 复制到项目里，然后在入口文件顶部写：

```ts
/// <reference path="./cdcp.d.ts" />
```

## 类型检查要自己做

宿主只擦类型、不做检查，所以错误类型不会在加载时报出来。建议插件仓库里跑一遍：

```bash
npx tsc --noEmit
```

## 约束

| 限制 | 值 |
| --- | --- |
| 单脚本体积 | 2 MB（编译前） |
| 单次执行超时 | 10s（hook 5s / 工具 120s） |
| 允许的 `require` | `cdcp` + `crypto` `path` `url` `querystring` `buffer` `util` `zlib` + 插件内相对路径 |
| 转译依赖 | Node ≥ 22.13 内置类型擦除；老 Node 会回退到本地安装的 `typescript` |

## 从 js 迁到 ts

1. 文件改名 `.js` → `.ts`；
2. 把 `module.exports = function (api) {}` 换成 `import cdcp from "cdcp"` + `cdcp.tool(...)` + `cdcp.run()`（也可以先不动，老写法在 ts 里照样能跑）；
3. 给参数补类型；
4. 打包时保持 `data.json` 在 zip 根目录。

> 一句话：**ts 只是写法升级，运行时能力与 js 完全相同**，卡住的地方先看 js 文档，接口是同一套 200 个。
