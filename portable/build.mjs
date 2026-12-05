/* 构建单文件便携版：node.exe + SEA 注入静态资源
 * 用法：node portable/build.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pub = path.join(root, 'public');
const outDir = path.join(here, 'dist');
const buildDir = path.join(here, 'build');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

// postject CLI：优先环境变量指定，其次项目内 devDependency，最后上级目录的 node_modules
// （这样换机器不用改源码：npm i 后直接跑即可）
function findPostject() {
  const candidates = [
    process.env.POSTJECT_CLI,
    path.join(root, 'node_modules', 'postject', 'dist', 'cli.js'),
    path.join(here, 'node_modules', 'postject', 'dist', 'cli.js'),
    path.join(root, '..', 'node_modules', 'postject', 'dist', 'cli.js'),
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  try { return createRequire(pathToFileURL(path.join(root, 'package.json'))).resolve('postject/dist/cli.js'); } catch {}
  throw new Error('找不到 postject。请先执行 npm i -D postject，或设置环境变量 POSTJECT_CLI 指向 cli.js。');
}
const POSTJECT = findPostject();
console.log('postject:', POSTJECT);

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(buildDir, { recursive: true });

// 1) 收集资源
const assets = {};
function walk(dir, rel = '') {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    const r = rel ? rel + '/' + ent.name : ent.name;
    if (ent.isDirectory()) walk(abs, r);
    else assets['public/' + r] = abs;
  }
}
walk(pub);
const assetCount = Object.keys(assets).length;
const assetBytes = Object.values(assets).reduce((n, f) => n + fs.statSync(f).size, 0);
console.log(`assets: ${assetCount} files, ${(assetBytes / 1048576).toFixed(1)} MB`);

// 2) 把存储核心内联进入口（SEA 只能加载单个主文件，不能再 require 本地模块）
const coreSrc = fs.readFileSync(path.join(root, 'server', 'store-core.cjs'), 'utf8')
  .replace('module.exports = { createStore, DEFAULT_SETTINGS };', 'return { createStore, DEFAULT_SETTINGS };');
let toolsSrc = fs.readFileSync(path.join(root, 'server', 'tools-core.cjs'), 'utf8')
  // 末尾导出可能带调试用的 _internals，统一按结尾那条替换
  .replace(/module\.exports\s*=\s*\{[\s\S]*?\};\s*$/, 'return { createTools };');
// 内置工具的实现与插件都在 CPL 内联块里，SEA 没有真实文件系统，改为全局引用
toolsSrc = toolsSrc
  .replace("require('./cpl/builtin/tools/index.cjs')", 'globalThis.__CPL_TOOLSET')
  .replace("require('./cpl/builtin/tools.plugin.cjs')", 'globalThis.__CPL_BUILTIN_PLUGIN');
if (toolsSrc.includes('module.exports')) throw new Error('tools-core.cjs 的导出语句没替换成功');
if (toolsSrc.includes("require('./cpl/builtin")) throw new Error('tools-core.cjs 仍直接 require 插件目录，SEA 里会失败');
const lanSrc = fs.readFileSync(path.join(root, 'server', 'lan-core.cjs'), 'utf8')
  .replace('module.exports = { createLan };', 'return { createLan };');
// tokenizer-core：内联实现 + 注入词表（SEA 无真实文件系统，tools-core 也不能 require 它）
const tokenizerSrc = fs.readFileSync(path.join(root, 'server', 'tokenizer-core.cjs'), 'utf8')
  .replace(/module\.exports\s*=\s*\{[\s\S]*?\};\s*$/, 'return { tokenize, loadTokenizer, setTokenizerJson };');
if (tokenizerSrc.includes('module.exports')) throw new Error('tokenizer-core.cjs 的导出语句没替换成功');
const tokenizerJson = fs.readFileSync(path.join(root, 'public', 'vendor', 'tokenizer', 'tokenizer.json'), 'utf8');
/* worker 用的是**原始** tokenizer 源码：主线程那份被改成了 `return {...}`（IIFE 形态），
 * 塞进 new Function('module','exports',...) 里会丢掉导出，worker 拿到空对象
 * （现象：tokenizer.setTokenizerJson is not a function，精确测量退回主线程 39 秒）。 */
const tokenizerWorkerSrc = fs.readFileSync(path.join(root, 'server', 'tokenizer-core.cjs'), 'utf8');
if (!tokenizerWorkerSrc.includes('module.exports')) throw new Error('tokenizer-core.cjs 没有 module.exports，worker 注入方式要改');
// CPL 子系统：7 个模块 + 内置工具插件，用迷你 loader 串起来内联
const CPL_MODS = {
  ids: 'server/cpl/ids.cjs',
  catalog: 'server/cpl/catalog.cjs',
  registry: 'server/cpl/registry.cjs',
  zip: 'server/cpl/zip.cjs',
  package: 'server/cpl/package.cjs',
  api: 'server/cpl/api.cjs',
  cpl: 'server/cpl/cpl.cjs',
  /* python 运行时：内含 cdcp 包的 Python 源码字符串（里面全是 import 语句），
   * 内联时不做 ESM 检查，见 CPL_ESM_EXEMPT。 */
  pyruntime: 'server/cpl/pyruntime.cjs',
  /* js / ts 运行时与 lua/ruby 运行时：cpl.cjs 在启动时 require，缺一个 exe 就起不来 */
  jsruntime: 'server/cpl/jsruntime.cjs',
  tsruntime: 'server/cpl/tsruntime.cjs',
  langs: 'server/cpl/langs.cjs',
  'tools.plugin': 'server/cpl/builtin/tools.plugin.cjs',
  /* 内置工具集：tools.plugin.cjs 里 require('./tools/index.cjs')，
   * loader 按 basename 取 id，所以键名必须是 index。 */
  index: 'server/cpl/builtin/tools/index.cjs',
  /* 以下是 tools/index.cjs 的组合单元（defs / impl / lib），同样按 basename 命中；
   * 注意所有 basename 必须唯一，impl 与 lib 不能出现同名文件。 */
  defs: 'server/cpl/builtin/tools/defs.cjs',
  account: 'server/cpl/builtin/tools/impl/account.cjs',
  web: 'server/cpl/builtin/tools/impl/web.cjs',
  text: 'server/cpl/builtin/tools/impl/text.cjs',
  codec: 'server/cpl/builtin/tools/impl/codec.cjs',
  numeric: 'server/cpl/builtin/tools/impl/numeric.cjs',
  system: 'server/cpl/builtin/tools/impl/system.cjs',
  html: 'server/cpl/builtin/tools/lib/html.cjs',
  net: 'server/cpl/builtin/tools/lib/net.cjs',
  search: 'server/cpl/builtin/tools/lib/search.cjs',
  calc: 'server/cpl/builtin/tools/lib/calc.cjs',
  qr: 'server/cpl/builtin/tools/lib/qr.cjs',
  shell: 'server/cpl/builtin/tools/lib/shell.cjs',
  toolindex: 'server/cpl/builtin/tools/lib/toolindex.cjs',
  subagent: 'server/cpl/builtin/tools/lib/subagent.cjs',
  /* tools/index.cjs 里延迟 require('../../../tokenizer-core.cjs')，同样按 basename 命中 */
  'tokenizer-core': 'server/tokenizer-core.cjs',
  /* 服务端对话链路：入口直接取用（见下面的 globalThis.__CPL_* 暴露） */
  sse: 'server/sse.cjs',
  log: 'server/log.cjs',
  toolpick: 'server/toolpick.cjs',
  'chat-core': 'server/chat-core.cjs',
  'chat-run': 'server/chat-run.cjs',
  /* 分词线程池：SEA 里没有磁盘文件，worker 源码与词表都走 globalThis 注入 */
  'tokenizer-pool': 'server/tokenizer-pool.cjs',
  schema: 'server/cpl/schema.cjs',
  schedule: 'server/cpl/schedule.cjs',
};

/* loader 按 basename 命中模块，重名会静默互相覆盖，这里直接拦住 */
{
  const seen = new Map();
  for (const [id, rel] of Object.entries(CPL_MODS)) {
    const base = path.basename(rel, '.cjs');
    if (base !== id) throw new Error(`CPL_MODS 的键必须等于文件名：${id} vs ${rel}`);
    if (seen.has(base)) throw new Error(`CPL_MODS 出现重名 basename：${base}（${seen.get(base)} 与 ${rel}）`);
    seen.set(base, rel);
  }
}
/* 这些文件里有的内容本身就是别的语言源码（内嵌的 Python 代码），豁免检查 */
const CPL_ESM_EXEMPT = new Set(['server/cpl/pyruntime.cjs']);
/* 只认行首真正的 ESM 语句：注释里的 `import`、字符串里的字样都不算。
 * 之前用 includes('import ') 判断，注释写一句 `import x from 'm'` 就会误报。 */
const ESM_STMT_RE = /^[ \t]*(?:import(?:[ \t]*(?:[{*'"]|type[ \t])|[ \t]+[\w$])|export[ \t]+(?:default|const|let|var|function|class|async|\{|\*))/m;
const cplDefs = Object.entries(CPL_MODS).map(([id, rel]) => {
  const code = fs.readFileSync(path.join(root, rel), 'utf8');
  if (!CPL_ESM_EXEMPT.has(rel) && ESM_STMT_RE.test(code)) {
    throw new Error(`CPL 模块 ${rel} 含 ESM 语句，无法内联`);
  }
  return `  __d[${JSON.stringify(id)}] = function (module, exports, require) {\n${code}\n  };`;
}).join('\n');
const cplSrc = `(function () {
  const __d = {};
${cplDefs}
  const __c = {};
  const __load = function (id) {
    id = String(id).replace(/^[.][/]/, '').replace(/[.]cjs$/, '').split('/').pop();
    if (__c[id]) return __c[id].exports;
    const m = { exports: {} };
    __c[id] = m;
    __d[id](m, m.exports, function (p) {
      if (p.charAt(0) === '.') return __load(p);
      return require(p);
    });
    return m.exports;
  };
  const cplMod = __load('cpl');
  globalThis.__CPL_TOOLSET = __load('index');
  globalThis.__CPL_BUILTIN_PLUGIN = __load('tools.plugin');
  globalThis.__CPL_SSE = __load('sse');
  globalThis.__CPL_LOG = __load('log');
  globalThis.__CPL_TOOLPICK = __load('toolpick');
  globalThis.__CPL_CHAT_CORE = __load('chat-core');
  globalThis.__CPL_CHAT_RUN = __load('chat-run');
  globalThis.__CPL_TOKENIZER_POOL = __load('tokenizer-pool');
  globalThis.__CPL_SCHEMA = __load('schema');
  globalThis.__CPL_SCHEDULE = __load('schedule');
  return cplMod;
})()`;

const mainSrc = fs.readFileSync(path.join(here, 'sea-main.cjs'), 'utf8');
for (const tag of ['/*__STORE_CORE__*/', '/*__CPL_CORE__*/', '/*__TOOLS_CORE__*/', '/*__LAN_CORE__*/', '/*__TOKENIZER__*/']) {
  if (!mainSrc.includes(tag)) throw new Error('sea-main.cjs 缺少内联占位符 ' + tag);
}
const bundlePath = path.join(buildDir, 'sea-main.bundle.cjs');
// 注意：必须用函数式 replacement，否则源码里的 $' / $& 会被 String.replace 当成特殊替换模式
/* store-core 里 require('./secret.cjs')（API Key 加密）在模块求值时就执行，等不到后面的
 * CPL loader；SEA 又没有文件系统（真 require 会抛 ERR_UNKNOWN_BUILTIN_MODULE）。
 * 所以把 secret.cjs 单独内联成一个模块对象，再给 store-core 传只认它的 require。 */
const secretSrc = fs.readFileSync(path.join(root, 'server', 'secret.cjs'), 'utf8');
if (!secretSrc.includes('module.exports')) throw new Error('secret.cjs 没有 module.exports，内联方式要改');
let bundle = mainSrc.replace('/*__STORE_CORE__*/', () =>
  'const __secretMod = (function () {\n'
  + '  const module = { exports: {} }; const exports = module.exports;\n'
  + secretSrc + '\n'
  + '  return module.exports;\n'
  + '})();\n'
  + 'const { createStore, DEFAULT_SETTINGS } = (function (require) {\n' + coreSrc + '\n})('
  + 'function (p) {\n'
  + '  if (p === \'./secret.cjs\' || p === \'./secret\') return __secretMod;\n'
  + '  return require(p);\n'
  + '});');
bundle = bundle.replace('/*__CPL_CORE__*/', () =>
  'const { createCpl } = ' + cplSrc + ';');
bundle = bundle.replace('/*__TOOLS_CORE__*/', () =>
  'const { createTools } = (function () {\n' + toolsSrc + '\n})();');
bundle = bundle.replace('/*__LAN_CORE__*/', () =>
  'const { createLan } = (function () {\n' + lanSrc + '\n})();');
/* SEA 下 worker 无法按文件路径加载：把 worker 源码、tokenizer 源码、词表都挂到 globalThis，
 * 线程池用 new Worker(src, { eval: true, workerData }) 起线程（见 tokenizer-pool.cjs）。 */
const workerSrc = fs.readFileSync(path.join(root, 'server', 'tokenizer-worker.cjs'), 'utf8');
if (workerSrc.includes('require(\'./tokenizer-core.cjs\')') === false) {
  throw new Error('tokenizer-worker.cjs 结构变了，SEA 注入需要重新确认');
}
bundle = bundle.replace('/*__TOKENIZER__*/', () =>
  'const { tokenize: _dsTokenize, setTokenizerJson } = (function () {\n' + tokenizerSrc + '\n})();\n'
  + 'setTokenizerJson(' + tokenizerJson + ');\n'
  + 'globalThis.__dsTokenize = _dsTokenize;\n'
  + 'globalThis.__DS_TOKENIZER_SRC = ' + JSON.stringify(tokenizerWorkerSrc) + ';\n'
  + 'globalThis.__DS_TOKENIZER_JSON = ' + JSON.stringify(tokenizerJson) + ';\n'
  + 'globalThis.__DS_WORKER_SRC = ' + JSON.stringify(workerSrc) + ';');
// 版本号注入：SEA 里没有磁盘上的 package.json，版本只能打包时内联进来。
// 源码里的占位符 __PKG_VERSION__ 在这里换成 package.json 的真实版本，避免两处写死。
// 注意不能把占位符写成 __DS_CB_VERSION__：那是 globalThis 上的运行时变量名，会被一起替换掉。
const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const pkgVersion = pkgJson.version;
if (!pkgVersion) throw new Error('package.json 没有 version 字段');
if (!bundle.includes('__PKG_VERSION__')) throw new Error('sea-main.cjs 缺少版本占位符 __PKG_VERSION__');
bundle = bundle.replace(/__PKG_VERSION__/g, () => pkgVersion);
/* 唯一版本号：与 scripts/gen-unique-version.mjs 同源（package.json 的 uniqueVersion），
 * 缺失时按 version 现算，避免 sea-main 里留占位符导致插件 uniqueVersion 异常。 */
const pkgUniqueVersion = String(pkgJson.uniqueVersion || (() => {
  const m = String(pkgVersion).match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return '1';
  /* 与 server/cpl/ids.cjs 的 uniqueVersionOf 同规则：MAJOR 1 位 + MINOR 3 位 + PATCH 2 位，不带前导零 */
  return String(BigInt(`${Number(m[1])}${String(Number(m[2])).padStart(3, '0')}${String(Number(m[3])).padStart(2, '0')}`));
})());
if (!bundle.includes('__PKG_UNIQUE_VERSION__')) throw new Error('sea-main.cjs 缺少版本占位符 __PKG_UNIQUE_VERSION__');
bundle = bundle.replace(/__PKG_UNIQUE_VERSION__/g, () => pkgUniqueVersion);
fs.writeFileSync(bundlePath, bundle);
console.log(`version: ${pkgVersion} (injected from package.json)`);
console.log(`uniqueVersion: ${pkgUniqueVersion}`);
console.log(`bundle: ${(fs.statSync(bundlePath).size / 1024).toFixed(0)} KB (store-core + cpl + tools-core + lan-core + tokenizer + worker + 6.4MB 词表已内联)`);

// 3) sea-config
const cfgPath = path.join(buildDir, 'sea-config.json');
fs.writeFileSync(cfgPath, JSON.stringify({
  main: bundlePath,
  output: path.join(buildDir, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets,
}, null, 2));

// 4) 生成 blob
console.log('generating SEA blob ...');
execFileSync(process.execPath, ['--experimental-sea-config', cfgPath], { stdio: 'inherit', cwd: root });
const blobPath = path.join(buildDir, 'sea-prep.blob');
console.log(`blob: ${(fs.statSync(blobPath).size / 1048576).toFixed(2)} MB`);

// 5) 复制 node.exe
const exePath = path.join(outDir, 'MindwaveChatBox.exe');
fs.copyFileSync(process.execPath, exePath);
console.log(`copied runtime -> ${exePath} (${(fs.statSync(exePath).size / 1048576).toFixed(1)} MB)`);

// 6) 注入
console.log('injecting blob ...');
execFileSync(process.execPath, [POSTJECT, exePath, 'NODE_SEA_BLOB', blobPath, '--sentinel-fuse', FUSE], { stdio: 'inherit' });

const finalSize = fs.statSync(exePath).size;
console.log(`\nDONE: ${exePath}`);
console.log(`size: ${(finalSize / 1048576).toFixed(1)} MB`);
