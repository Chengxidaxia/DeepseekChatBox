/*
 * TypeScript 插件运行时（转译层）
 *
 * 插件脚本可以写 .ts / .mts / .cts，宿主在 vm 沙箱里跑之前先转成 CJS。
 * 转译分两步，都不依赖 npm 包：
 *
 *   1. 类型擦除：用 Node 内置的 module.stripTypeScriptTypes(code, { mode: 'transform' })
 *      —— 官方实现，能处理 enum / namespace / 参数属性 / import type，不做类型检查。
 *   2. 模块语法落地：把 import / export 改写成 require / module.exports
 *      —— vm 沙箱没有 ESM 加载器，这一步必须做，否则擦完类型仍是 ESM 语法。
 *
 * 没有内置能力的老 Node 会回退到本地安装的 typescript；都没有就明确报错，
 * 不会用一个删注释的正则去冒充转译。
 */

const TS_EXT_RE = /\.(?:ts|mts|cts)$/i;
const TS_DECL_RE = /\.d\.(?:ts|mts|cts)$/i;

/** 是不是 TS 脚本（.d.ts 声明文件不算脚本） */
function isTsPath(p) {
  const s = String(p || '');
  return TS_EXT_RE.test(s) && !TS_DECL_RE.test(s);
}

/** 是不是类型声明文件 */
function isTsDecl(p) {
  return TS_DECL_RE.test(String(p || ''));
}

/* ------------------------------ 类型擦除 ------------------------------ */

let stripImpl = null;

function resolveStripper() {
  if (stripImpl) return stripImpl;

  const mod = require('module');
  if (typeof mod.stripTypeScriptTypes === 'function') {
    stripImpl = (code, filename) => mod.stripTypeScriptTypes(code, {
      mode: 'transform',
      sourceUrl: filename,
    });
    return stripImpl;
  }

  // 回退：项目里恰好装了 typescript
  try {
    const ts = require('typescript');
    if (ts && typeof ts.transpileModule === 'function') {
      stripImpl = (code, filename) => ts.transpileModule(code, {
        fileName: filename,
        compilerOptions: {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true,
        },
        reportDiagnostics: false,
      }).outputText;
      return stripImpl;
    }
  } catch { /* 没装，继续往下报错 */ }

  stripImpl = null;
  return null;
}

/**
 * Node 的 stripTypeScriptTypes 首次调用会打一条 ExperimentalWarning。
 * 这是宿主内部使用，不该污染插件日志，所以同步调用期间临时静音。
 */
function quietly(fn) {
  const orig = process.emitWarning;
  process.emitWarning = function (w, ...rest) {
    const text = typeof w === 'string' ? w : (w && w.message) || '';
    if (/stripTypeScriptTypes|Type Stripping|type stripping/i.test(text)) return;
    return orig.call(process, w, ...rest);
  };
  try {
    return fn();
  } finally {
    process.emitWarning = orig;
  }
}

/* --------------------------- ESM → CJS 改写 --------------------------- */

/*
 * 只在行首（允许缩进）匹配 import / export，字符类里不放引号、分号、括号以外的东西，
 * 这样跨行 import 也能正确吃完，又不会把字符串里的 "import " 当成语句。
 */
const IMPORT_FROM_RE = /^([ \t]*)import\s+([\w$*{},\s]+?)\s+from\s*(['"])([^'"\n]+)\3[ \t]*;?/gm;
const IMPORT_SIDE_RE = /^([ \t]*)import\s*(['"])([^'"\n]+)\2[ \t]*;?/gm;
const EXPORT_DEFAULT_RE = /^([ \t]*)export\s+default\s+/gm;
const EXPORT_LIST_RE = /^([ \t]*)export\s*\{([^}]*)\}[ \t]*;?/gm;
const EXPORT_FROM_RE = /^[ \t]*export\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*['"][^'"]+['"]/m;
const EXPORT_DECL_RE = /^([ \t]*)export\s+(?=(?:async\s+)?function\b|class\b|abstract\s+class\b|const\b|let\b|var\b)/gm;

/** 把 `a as b` 变成 `a: b`（解构重命名） */
function namedToDestructure(list) {
  return list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
      return m ? `${m[1]}: ${m[2]}` : s;
    })
    .join(', ');
}

/** 解析 import 子句，返回若干条 CJS 绑定语句 */
function bindImport(clause, id) {
  let rest = clause.trim();
  const out = [];

  const nsMatch = rest.match(/\*\s*as\s+([\w$]+)/);
  if (nsMatch) {
    out.push(`const ${nsMatch[1]} = ${id};`);
    rest = rest.replace(nsMatch[0], '').replace(/,\s*$/, '').trim();
  }

  const braced = rest.match(/\{([^}]*)\}/);
  if (braced) {
    const named = namedToDestructure(braced[1]);
    if (named) out.push(`const { ${named} } = ${id};`);
    rest = rest.replace(braced[0], '').replace(/,\s*$/, '').trim();
  }

  const props = rest.replace(/^,|,$/g, '').trim();
  if (props) {
    for (const name of props.split(',').map((s) => s.trim()).filter(Boolean)) {
      out.push(`const ${name} = __cpl_default(${id});`);
    }
  }
  return out;
}

/** 只在括号深度为 0 时按逗号切分，避免切坏函数调用的实参 */
function splitTopLevel(s) {
  let depth = 0;
  let cur = '';
  const out = [];
  for (const ch of s) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/** 解析 `export const a = 1, b = 2` / `export function f` 里的名字 */
function declaredNames(rest) {
  const head = rest.split('\n')[0];
  const fn = head.match(/^(?:async\s+)?function\s*\*?\s*([\w$]+)/);
  if (fn) return [fn[1]];
  const cls = head.match(/^(?:abstract\s+)?class\s+([\w$]+)/);
  if (cls) return [cls[1]];
  const vars = head.match(/^(?:const|let|var)\s+(.+)$/);
  if (!vars) return [];
  return splitTopLevel(vars[1])
    .map((item) => {
      const left = item.split('=')[0].trim();
      const m = left.match(/^([\w$]+)/);
      return m ? m[1] : '';
    })
    .filter((n) => n && !['function', 'class', 'new'].includes(n));
}

/**
 * 把 ESM 语法改成 CJS。已经被 trim 过类型的代码再走这一步。
 * 不支持的写法（export * from、export { } from）直接抛错，避免静默丢导出。
 */
function esmToCjs(code, filename) {
  if (EXPORT_FROM_RE.test(code)) {
    throw new Error(`${filename}：暂不支持 \`export * from\` / \`export { } from\`，请在源文件里显式导出后再 import`);
  }

  let seq = 0;
  let hasDefault = false;
  const exported = [];   // 具名导出
  const reexports = [];  // export { a as b }

  code = code.replace(IMPORT_FROM_RE, (full, indent, clause, q, mod) => {
    const id = `__cpl_m${++seq}`;
    const lines = [`${indent}const ${id} = require(${q}${mod}${q});`];
    return lines.concat(bindImport(clause, id)).join('\n');
  });

  code = code.replace(IMPORT_SIDE_RE, (full, indent, q, mod) => `${indent}require(${q}${mod}${q});`);

  code = code.replace(EXPORT_LIST_RE, (full, indent, list) => {
    for (const piece of list.split(',').map((s) => s.trim()).filter(Boolean)) {
      const m = piece.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
      if (m) reexports.push([m[2], m[1]]);
      else reexports.push([piece, piece]);
    }
    return indent + '/* export list */';
  });

  code = code.replace(EXPORT_DEFAULT_RE, (full, indent) => {
    hasDefault = true;
    return `${indent};module.exports.default = `;
  });

  code = code.replace(EXPORT_DECL_RE, (full, indent, offset, whole) => {
    const rest = whole.slice(offset + full.length);
    for (const n of declaredNames(rest)) exported.push(n);
    return indent;
  });

  const tail = [];
  /* 让 `import x from './m'` 在别的模块里拿到 default 而不是整个 exports 对象 */
  if (hasDefault) tail.push('Object.defineProperty(module.exports, "__esModule", { value: true });');
  if (exported.length) tail.push(`Object.assign(module.exports, { ${[...new Set(exported)].join(', ')} });`);
  if (reexports.length) {
    for (const [as, from] of reexports) tail.push(`module.exports[${JSON.stringify(as)}] = ${from};`);
  }
  if (tail.length) code += `\n/* cpl: exports */\n${tail.join('\n')}\n`;
  return code;
}

/* -------------------------------- 出口 -------------------------------- */

/**
 * 把 TS 源码转成可在 vm 沙箱里直接跑的 CJS。
 * @param {string} code
 * @param {string} filename 仅用于报错与 sourceURL
 * @returns {string}
 */
function transpileTs(code, filename) {
  const strip = resolveStripper();
  if (!strip) {
    throw new Error(
      `${filename}：当前运行时不支持 TypeScript 转译（需要 Node ≥ 22.13 的内置类型擦除）；`
      + '请改用 .js 写插件，或在程序目录 npm i typescript 后重试',
    );
  }

  let js;
  try {
    js = quietly(() => strip(String(code), filename));
  } catch (e) {
    const msg = String(e && e.message || e).split('\n')[0];
    throw new Error(`${filename}：TypeScript 语法错误：${msg}`);
  }

  try {
    return esmToCjs(js, filename);
  } catch (e) {
    throw new Error(e.message);
  }
}

module.exports = {
  isTsPath,
  isTsDecl,
  transpileTs,
  esmToCjs,
};
