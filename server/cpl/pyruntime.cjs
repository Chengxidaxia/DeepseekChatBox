'use strict';
/**
 * CPL Python 运行时
 *
 * 老实现：每调一次 hook/tool 就 spawn 一次 python，py 脚本只能读一个 JSON、吐一个 JSON，
 * 拿不到任何插件 API —— 等于「能跑但什么也做不了」。
 *
 * 现在：一个插件起一个长驻 python 子进程，走 **JSON Lines 双工 RPC**：
 *
 *   宿主 → py    {t:'init'} / {t:'hook'} / {t:'tool'} / {t:'api'} / {t:'rpc-res'} / {t:'shutdown'}
 *   py → 宿主    {t:'ready'} / {t:'rpc'} / {t:'done'} / {t:'log'}
 *
 * py 侧是一个真实可 import 的包 `cdcp`（落在 <dataDir>/cpl/pyruntime/cdcp/），三种写法都支持：
 *
 *   import cdcp
 *   from cdcp import hook, tool, kv, log
 *   from cdcp.kv import get, set
 *
 * 用法：
 *
 *   import cdcp
 *
 *   @cdcp.hook('message.before_send')
 *   def trim(ctx):
 *       return {'content': (ctx.get('content') or '').strip()}
 *
 *   @cdcp.tool(name='word_count', description='统计词数')
 *   def word_count(text=''):
 *       return {'ok': True, 'text': str(len(text.split()))}
 *
 *   def on_load():
 *       cdcp.log.info('hello')
 *       cdcp.kv.set('boot', 1)
 *
 *   cdcp.run()
 *
 * `cdcp.kv.get('k')` → RPC `kv.get('k')`，权限仍由 api.cjs 校验
 * （插件没声明 kv 权限照样报「权限不足：插件 x 未声明 kv 权限」）。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const RUNTIME_REV = '4';      // cdcp 协议版本，内容不变就不重写磁盘文件
const INIT_TIMEOUT = 15000;   // 脚本 import/初始化允许的时间
const RPC_TIMEOUT = 30000;    // 单次宿主 API 调用超时
const MAX_LINE = 8 * 1024 * 1024;

/** 与 catalog.cjs 的 API 分组保持一致的包内子模块（`cdcp.<ns>`） */
const NAMESPACES = [
  'messages', 'convs', 'groups', 'tools', 'hooks', 'events', 'kv', 'config', 'cache',
  'net', 'fs', 'ui', 'log', 'util', 'ai', 'ctx', 'plugin', 'cpl', 'store', 'platform',
  'chat', 'runs', 'tokens', 'prompts', 'models', 'plugins', 'settings', 'attachments', 'backup', 'schedule',
];

/* ------------------------------- cdcp 包源码 ------------------------------- */

const CORE_PY = String.raw`
# -*- coding: utf-8 -*-
"""cdcp._core —— 协议内核（由 ChatBox 自动生成，请勿手改）

stdout 只走协议；要打日志用 cdcp.log.*，不要 print。
"""
import json
import sys
import threading

PROTOCOL = "cdcp/2"

_call_seq = 0
_call_lock = threading.Lock()
_pending = {}
_out_lock = threading.Lock()

state = {"plugin": {}, "loaded": False}

# 装饰器注册表（__init__.py 往里追加，run() 读取）
hooks = []
tools = []
apis = []
uis = []


class CplError(RuntimeError):
    """宿主侧 API 调用失败 / 权限不足 / 插件自身校验失败"""


def send(obj):
    """向宿主写一行协议 JSON"""
    line = json.dumps(obj, ensure_ascii=False, default=str)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def rpc(method, args=()):
    """调用宿主 API，同步等待结果"""
    global _call_seq
    if not state["loaded"]:
        raise CplError("插件尚未初始化完成（cdcp.run() 之前）不能调用宿主 API：" + method)
    with _call_lock:
        _call_seq += 1
        cid = _call_seq
    slot = {"ev": threading.Event(), "value": None, "error": None}
    _pending[cid] = slot
    send({"t": "rpc", "id": cid, "method": method, "args": list(args)})
    slot["ev"].wait(120)
    _pending.pop(cid, None)
    if not slot["ev"].is_set():
        raise CplError("宿主 API 超时：" + method)
    if slot["error"]:
        raise CplError(slot["error"])
    return slot["value"]


def call(method, args, kwargs=None):
    """把 Python 的关键字参数折叠成末尾一个 dict，交给宿主按位置接收"""
    a = list(args or ())
    if kwargs:
        a.append(dict(kwargs))
    return rpc(method, a)


def readline():
    line = sys.stdin.readline()
    return line
`.trimStart();

const INIT_PY = String.raw`
# -*- coding: utf-8 -*-
"""cdcp —— DeepSeek ChatBox 的 CPL 插件 Python 接口（由 ChatBox 自动生成，请勿手改）

三种 import 写法都支持：

    import cdcp
    cdcp.kv.set('k', 1)

    from cdcp import hook, tool, kv, log
    kv.get('k')

    from cdcp.kv import get, set
    set('k', 1)

插件脚本最后必须调 cdcp.run()，否则宿主收不到就绪信号。
"""
import importlib
import json
import runpy
import sys

from ._core import (  # noqa: F401
    PROTOCOL,
    CplError,
    apis as _apis,
    call as _call,
    hooks as _hooks,
    readline as _readline,
    rpc as _rpc,
    send as _send,
    state as _state,
    tools as _tools,
    uis as _uis,
)

__all__ = [
    "hook", "tool", "api_route", "run", "get", "require", "CplError",
    "api", "kv", "config", "log", "tools", "hooks", "events", "ui", "plugin", "cpl",
    "net", "fs", "util", "ai", "ctx", "store", "messages", "convs", "groups", "cache",
    "platform", "chat", "runs", "tokens", "prompts", "models", "plugins", "settings",
    "attachments", "backup", "schedule", "PROTOCOL",
]


# ------------------------------- 装饰器 -------------------------------

def hook(name, id=None, before=None, after=None):
    """声明 hook。被装饰函数收到 ctx(dict)，返回 dict 即作为 patch 合并进上下文。"""
    if not name or not isinstance(name, str):
        raise TypeError("hook 需要名称，如 @cdcp.hook('message.before_send')")

    def deco(fn):
        _hooks.append({
            "hook": name,
            "id": id or fn.__name__,
            "before": list(before or []),
            "after": list(after or []),
            "fn": fn,
        })
        return fn
    return deco


def tool(name=None, description="", parameters=None):
    """声明工具。被装饰函数收到关键字参数，对应 parameters.properties。"""
    def deco(fn):
        tname = name or fn.__name__
        if not all(c.isalnum() or c in "_-" for c in tname):
            raise ValueError("工具名只允许字母数字下划线连字符：" + tname)
        _tools.append({
            "name": tname,
            "description": description or (fn.__doc__ or "").strip(),
            "parameters": parameters or {
                "type": "object", "properties": {}, "additionalProperties": False,
            },
            "fn": fn,
        })
        return fn
    return deco


def api_route(id, description=""):
    """声明一个插件 API，别的插件可以用 'ns@版本:id' 调到它。
    注意：cdcp.api 已经是「对象式入口」模块，所以声明用的是 api_route。"""
    def deco(fn):
        _apis.append({"id": id, "description": description or (fn.__doc__ or "").strip(), "fn": fn})
        return fn
    return deco


# ------------------------------- 取值与版本 -------------------------------

def get(path, default=None):
    """读宿主桥上的非函数值：get('plugin.uniqueVersion')、get('cpl.version')"""
    try:
        v = _rpc("__get", (path,))
    except Exception:
        return default
    return default if v is None else v


def require(check):
    """断言 CPL 版本条件，如 require('@>=1.16.6')；不满足抛 CplError"""
    if not _rpc("__require", (check,)):
        raise CplError("版本条件不满足：" + check)


# ------------------------------- 主循环 -------------------------------

def run():
    """上报已注册项并进入主循环。插件脚本最后必须调用。

    允许在脚本里调一次、runner 兜底再调一次：第二次直接返回，
    否则会重复上报 ready 并多开一个读 stdin 的循环。
    """
    if _state.get("ready"):
        return
    _state["ready"] = True
    _send({
        "t": "ready",
        "protocol": PROTOCOL,
        "hooks": [{"hook": h["hook"], "id": h["id"], "before": h["before"], "after": h["after"]} for h in _hooks],
        "tools": [{"name": t["name"], "description": t["description"], "parameters": t["parameters"]} for t in _tools],
        "apis": [{"id": a["id"], "description": a["description"]} for a in _apis],
        "ui": list(_uis),
    })
    _state["loaded"] = True

    # 双线程：reader 只读 stdin（rpc 回包必须能被立刻消费，否则 handler 里调 API 会死锁），
    # worker 串行执行 hook/tool/api，保证插件状态不会被并发打乱。
    import queue as _queue
    import threading as _threading

    q = _queue.Queue()

    def _worker():
        while True:
            item = q.get()
            if item is None:
                return
            _invoke(item)

    def _reader():
        while True:
            try:
                line = _readline()
            except (KeyboardInterrupt, SystemExit):
                break
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            t = msg.get("t")
            if t == "rpc-res":
                from . import _core
                slot = _core._pending.get(msg.get("id"))
                if slot is not None:
                    slot["value"] = msg.get("value")
                    slot["error"] = msg.get("error")
                    slot["ev"].set()
            elif t == "shutdown":
                q.put(None)
                break
            elif t in ("hook", "tool", "api"):
                q.put(msg)
        # stdin 断了：唤醒所有还在等宿主回包的调用，避免它们挂到超时
        from . import _core as _c
        for slot in list(_c._pending.values()):
            slot["ev"].set()

    wt = _threading.Thread(target=_worker, daemon=True)
    wt.start()
    _reader()
    wt.join(timeout=3)


def _invoke(msg):
    """在工作线程里执行一次 hook / tool / api 调用"""
    import traceback
    t = msg.get("t")
    cid = msg.get("id")
    try:
        if t == "hook":
            name = msg.get("name") or msg.get("hook")
            target = next((h for h in _hooks if h["id"] == name or h["hook"] == name), None)
            if target is None:
                raise CplError("没有注册名为 %r 的 hook" % (name,))
            result = target["fn"](msg.get("ctx") or {})
        elif t == "tool":
            name = msg.get("name")
            target = next((x for x in _tools if x["name"] == name), None)
            if target is None:
                raise CplError("没有注册名为 %r 的工具" % (name,))
            result = target["fn"](**(msg.get("args") or {}))
        else:
            name = msg.get("name")
            target = next((x for x in _apis if x["id"] == name), None)
            if target is None:
                raise CplError("没有注册名为 %r 的 API" % (name,))
            result = target["fn"](*(msg.get("args") or ()))
        _send({"t": "done", "id": cid, "ok": True, "result": result})
    except Exception as exc:  # noqa: BLE001 —— 插件异常必须回传，不能吞
        _send({
            "t": "done", "id": cid, "ok": False,
            "error": "%s: %s" % (type(exc).__name__, exc),
            "trace": traceback.format_exc()[-4000:],
        })


def _bootstrap(script_paths):
    """由 runner.py 调用：读 init → 执行脚本 → run()"""
    import json as _json
    line = _readline()
    msg = _json.loads(line) if line else {}
    _state["plugin"] = msg.get("plugin") or {}
    try:
        for p in script_paths:
            runpy.run_path(p, run_name="__plugin__")
    except Exception as exc:  # noqa: BLE001
        import traceback
        _send({
            "t": "error", "stage": "load",
            "error": "%s: %s" % (type(exc).__name__, exc),
            "trace": traceback.format_exc()[-4000:],
        })
        raise SystemExit(3)
    run()


# 子模块放最后导入：_core 已就绪，且不再有循环引用
from . import (  # noqa: E402,F401
    ai, api, cache, config, convs, cpl, ctx, events, fs, groups, hooks, kv, log,
    messages, net, platform, plugin, store, tools, ui, util,
    chat, runs, tokens, prompts, models, plugins, settings, attachments, backup, schedule,
)
`.trimStart();

/** 普通能力子模块：cdcp.kv.get(...) / from cdcp.kv import get */
function nsModule(ns, desc) {
  return String.raw`
# -*- coding: utf-8 -*-
"""cdcp.${ns} —— ${desc}（自动生成，方法名与 CPL 接口一一对应）

用法：
    from cdcp import ${ns}
    from cdcp.${ns} import get        # 方法名见 CPL 接口文档的 ${ns}.* 分组
"""
from ._core import call as _call, rpc as _rpc

__all__ = []


def __getattr__(name):
    if name.startswith("_"):
        raise AttributeError(name)

    def fn(*args, **kwargs):
        return _call("${ns}." + name, args, kwargs)

    fn.__name__ = name
    fn.__qualname__ = "cdcp.${ns}." + name
    fn.__doc__ = "调用宿主接口 ${ns}.%s" % name
    return fn


def __dir__():
    return sorted(__all__)
`.trimStart();
}

const API_MODULE_PY = String.raw`
# -*- coding: utf-8 -*-
"""cdcp.api —— 一个对象式入口：cdcp.api.kv.get('k') 等价于 cdcp.kv.get('k')

也支持属性直取：cdcp.api.get('cpl.version')
"""
import importlib

from ._core import rpc as _rpc

__all__ = []


def __getattr__(name):
    if name.startswith("_"):
        raise AttributeError(name)
    try:
        return importlib.import_module("." + name, __name__.rsplit(".", 1)[0])
    except ImportError:
        def fn(*args, **kwargs):
            from ._core import call as _call
            return _call(name, args, kwargs)
        fn.__name__ = name
        return fn
`.trimStart();

const UI_MODULE_PY = String.raw`
# -*- coding: utf-8 -*-
"""cdcp.ui —— 声明式 UI 扩展与提示

    from cdcp import ui
    ui.declare('settings.section', 'myplug.settings', title='我的插件')
    ui.toast('已保存')
"""
from ._core import call as _call, state as _state, uis as _uis

__all__ = ["declare"]


def declare(slot, id, **kwargs):
    """声明一个 UI 扩展；data.json 里声明的 ui 权限必须有"""
    item = dict(dict(slot=slot, id=id), **kwargs)
    _uis.append(item)
    return item


def __getattr__(name):
    if name.startswith("_"):
        raise AttributeError(name)

    def fn(*args, **kwargs):
        return _call("ui." + name, args, kwargs)

    fn.__name__ = name
    return fn
`.trimStart();

const RUNNER_PY = String.raw`
# -*- coding: utf-8 -*-
"""CPL Python 插件启动器（自动生成，请勿手改）"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import cdcp  # noqa: E402

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.stderr.write("runner.py 需要至少一个脚本路径\n")
        raise SystemExit(2)
    cdcp._bootstrap(sys.argv[1:])
`.trimStart();

const NS_DESC = {
  messages: '消息读写', convs: '会话', groups: '分组', tools: '工具注册与调用',
  hooks: 'hook 注册与触发', events: '插件私有事件总线', kv: '插件 KV 存储',
  config: '插件配置', cache: '进程内 TTL 缓存', net: 'HTTP 请求', fs: '插件目录文件读写',
  ui: '界面扩展', log: '插件日志', util: '纯函数工具', ai: '大模型通道',
  ctx: 'token 统计与截断', plugin: '插件自身信息', cpl: '加载器信息与 hook 目录',
  store: '应用存储（脱敏设置）', platform: '运行平台',
  chat: '服务端对话运行', runs: '运行观测', tokens: 'token 计数与预算',
  prompts: '系统提示与提醒', models: '模型与余额', plugins: '其它插件治理',
  settings: '应用设置', attachments: '附件', backup: '备份', schedule: '定时任务',
};

/** 生成整套 cdcp 包的文件表：相对路径 → 源码 */
function packageFiles() {
  const files = new Map();
  files.set('runner.py', RUNNER_PY);
  files.set('cdcp/_core.py', CORE_PY);
  files.set('cdcp/__init__.py', INIT_PY);
  files.set('cdcp/api.py', API_MODULE_PY);
  for (const ns of NAMESPACES) {
    if (ns === 'ui') { files.set('cdcp/ui.py', UI_MODULE_PY); continue; }
    files.set(`cdcp/${ns}.py`, nsModule(ns, NS_DESC[ns] || ns));
  }
  return files;
}

/* ------------------------------ 运行时落盘 ------------------------------ */

/**
 * 把 cdcp 包与 runner.py 写到 <dataDir>/cpl/pyruntime/。
 * 用「相对路径 + 内容长度」做指纹，内容随版本变化才重写，避免每次加载插件都动磁盘。
 */
function ensureRuntime(dataDir, log) {
  const dir = path.join(dataDir, 'cpl', 'pyruntime');
  const files = packageFiles();
  const stamp = path.join(dir, 'VERSION');
  const fingerprint = RUNTIME_REV + '|' + [...files]
    .map(([rel, src]) => rel + ':' + src.length).sort().join(',');
  let now = '';
  try { now = fs.readFileSync(stamp, 'utf8').trim(); } catch { /* 首次 */ }
  if (now !== fingerprint) {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, src] of files) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, src, 'utf8');
    }
    fs.writeFileSync(stamp, fingerprint, 'utf8');
    if (log) log('python 运行时已更新（cdcp 协议 ' + RUNTIME_REV + '）');
  }
  return { dir, runner: path.join(dir, 'runner.py') };
}

/* ------------------------------ 解释器探测 ------------------------------ */

const CANDIDATES_WIN = ['python', 'python3', 'py'];
const CANDIDATES_NIX = ['python3', 'python'];

/**
 * 探测一个 Python 解释器。
 * @param {string} bin 路径或命令名；空值表示自动探测
 * @returns {{ok:boolean, bin:string, path:string, version:string, major:number, minor:number, error?:string}}
 */
function probePython(bin) {
  const tryOne = (cmd) => {
    let r;
    try {
      r = spawnSync(cmd, ['-c', 'import sys;print(sys.executable);print("%d.%d.%d"%sys.version_info[:3])'],
        { timeout: 8000, windowsHide: true, encoding: 'utf8' });
    } catch (e) {
      return { ok: false, bin: cmd, path: '', version: '', major: 0, minor: 0, error: e.message };
    }
    if (r.error) return { ok: false, bin: cmd, path: '', version: '', major: 0, minor: 0, error: r.error.message };
    if (r.status !== 0) {
      return {
        ok: false, bin: cmd, path: '', version: '', major: 0, minor: 0,
        error: (r.stderr || `退出码 ${r.status}`).trim().slice(0, 300),
      };
    }
    const lines = String(r.stdout || '').trim().split(/\r?\n/);
    const exe = (lines[0] || '').trim();
    const ver = (lines[1] || '').trim();
    const m = ver.match(/^(\d+)\.(\d+)/);
    return {
      ok: Boolean(exe && m), bin: cmd, path: exe, version: ver,
      major: m ? Number(m[1]) : 0, minor: m ? Number(m[2]) : 0,
      error: exe && m ? undefined : '无法解析版本输出',
    };
  };

  const s = String(bin || '').trim();
  // 用户给了路径就只认它：失败直接报错，不偷偷换解释器（否则「设置了却没生效」很难查）
  if (s) {
    if (/[\\/]/.test(s) && !fs.existsSync(s)) {
      return { ok: false, bin: s, path: '', version: '', major: 0, minor: 0, error: '文件不存在：' + s };
    }
    return tryOne(s);
  }
  const list = process.platform === 'win32' ? CANDIDATES_WIN : CANDIDATES_NIX;
  for (const c of list) {
    const r = tryOne(c);
    if (r.ok) return r;
  }
  return {
    ok: false, bin: '', path: '', version: '', major: 0, minor: 0,
    error: '没有找到可用的 python（试过：' + list.join(', ') + '）',
  };
}

/* ---------------------------- 本机解释器清单 ---------------------------- */

/** Windows 上枚举「装有 python.exe 的常见位置」，纯粹为了给用户一个可选列表。 */
function scanPythonDirsWin() {
  const out = [];
  const push = (p) => { if (p) out.push(p); };
  const versionNamed = (base) => {
    let names = [];
    try { names = fs.readdirSync(base); } catch { return; }
    for (const n of names) {
      if (!/^python/i.test(n)) continue;
      push(path.join(base, n, 'python.exe'));
      push(path.join(base, n, 'bin', 'python.exe'));
    }
  };
  // 1) 各盘根目录下的 Python3xx / Python3xx-64 之类
  for (const d of ['C', 'D', 'E', 'F', 'G', 'K']) {
    const root = d + ':\\';
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const n of names) {
      if (!/^python/i.test(n)) continue;
      push(path.join(root, n, 'python.exe'));
    }
  }
  // 2) 官方安装器默认位置
  for (const base of [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Python'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Python'),
  ]) if (base) versionNamed(base);
  // 3) 微软商店版（App Execution Alias）
  const winApps = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps');
  for (const n of ['python.exe', 'python3.exe']) push(path.join(winApps, n));
  // 4) 宿主自带的解释器（就是「自动探测」最先命中的那个）
  const bundled = path.join(process.env.USERPROFILE || '', '.workbuddy', 'binaries', 'python', 'versions');
  let vers = [];
  try { vers = fs.readdirSync(bundled); } catch { /* 没有就算了 */ }
  for (const v of vers) push(path.join(bundled, v, 'python.exe'));
  return out;
}

/** py 启动器登记的版本：`py -0p` 每行尾部就是完整路径 */
function scanPyLauncher() {
  const out = [];
  try {
    const r = spawnSync('py', ['-0p'], { timeout: 5000, windowsHide: true, encoding: 'utf8' });
    const text = String((r && r.stdout) || '') + String((r && r.stderr) || '');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/([A-Za-z]:\\[^\r\n]*?pythonw?\.exe)\s*$/i);
      if (m) out.push(m[1].trim());
    }
  } catch { /* 没装 py 启动器 */ }
  return out;
}

/**
 * 列出本机可用的 Python，供设置页让用户挑。
 * 每个候选都真跑一次 `-c` 拿实际版本（可信），但并发跑，否则串行要好几秒。
 * 结果缓存 60 秒：用户连点「扫描」不会一遍遍重启解释器。
 * @returns {Promise<{ok:boolean, items:Array, error?:string}>}
 */
let pyListCache = null; // { at:number, value:object }

function listPythons() {
  if (pyListCache && Date.now() - pyListCache.at < 60000) return Promise.resolve(pyListCache.value);
  const win = process.platform === 'win32';

  // 1) 先收集候选，按「目录」去重：同一目录只留最标准的那一个，
  //    否则 Python314\python.exe / python3.exe / python3.14t.exe 会各占一行。
  const cands = [];
  const byKey = new Map();
  const addCand = (bin) => {
    if (!bin) return;
    let key;
    if (!/[\\/]/.test(bin)) {
      key = 'cmd:' + bin.toLowerCase();
      if (byKey.has(key)) return;
      byKey.set(key, true);
      cands.push({ bin, prio: 9 });
      return;
    }
    if (!fs.existsSync(bin)) return;
    const dir = path.dirname(bin).toLowerCase();
    const name = path.basename(bin).toLowerCase();
    if (/^pythonw\.exe$/.test(name)) return;
    if (/^python3\.\d+t\.exe$/.test(name)) return; // free-threaded 变体，不单独列
    key = 'dir:' + dir;
    const prio = name === 'python.exe' ? 0 : name === 'python3.exe' ? 1 : 2;
    const prev = byKey.get(key);
    if (prev && prev.prio <= prio) return;
    byKey.set(key, { bin, prio });
    const slot = cands.find((c) => c.key === key);
    if (slot) { slot.bin = bin; slot.prio = prio; } else cands.push({ key, bin, prio });
  };

  for (const c of (win ? CANDIDATES_WIN : CANDIDATES_NIX)) addCand(c);
  if (win) {
    for (const p of scanPyLauncher()) addCand(p);
    for (const p of scanPythonDirsWin()) addCand(p);
  }

  // 2) 并发探测（命令名 + 绝对路径混着来，去重靠探测出来的真实路径）
  const probeAsync = (bin) => new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ['-c', 'import sys;print(sys.executable);print("%d.%d.%d"%sys.version_info[:3])'],
        { windowsHide: true, timeout: 10000 });
    } catch { return resolve(null); }
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const lines = out.trim().split(/\r?\n/);
      const exe = (lines[0] || '').trim();
      const m = (lines[1] || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
      if (!exe || !m) return resolve(null);
      resolve({ path: exe, version: m[0], major: Number(m[1]), minor: Number(m[2]), bin });
    });
  });

  return Promise.all(cands.map((c) => probeAsync(c.bin))).then((rows) => {
    // 3) 按目录再收一次：同一个安装目录只留一行，优先 python.exe，
    //    否则 `py` 默认指向的 python3.14t.exe 会和 python.exe 各占一行。
    const byDir = new Map();
    for (const r of rows) {
      if (!r) continue;
      const full = path.resolve(r.path);
      const dir = path.dirname(full).toLowerCase();
      const name = path.basename(full).toLowerCase();
      const prio = name === 'python.exe' ? 0 : name === 'python3.exe' ? 1 : 2;
      const prev = byDir.get(dir);
      if (prev && prev.prio <= prio) continue;
      byDir.set(dir, { path: full, version: r.version, major: r.major, minor: r.minor, bin: r.bin, prio });
    }
    const items = [...byDir.values()]
      .sort((a, b) => (b.major - a.major) || (b.minor - a.minor) || a.path.localeCompare(b.path))
      .map(({ prio, ...rest }) => rest); // eslint-disable-line no-unused-vars
    const value = items.length
      ? { ok: true, items }
      : { ok: false, items: [], error: '没有扫到可用的 Python，请手动填写解释器路径' };
    pyListCache = { at: Date.now(), value };
    return value;
  });
}

/* ------------------------------- PyWorker ------------------------------- */

class PyWorker {
  /**
   * @param {{bin:string, dataDir:string, pluginDir:string, scripts:string[], meta:object,
   *          callBridge:Function, log:Function, timeout?:number}} opt
   */
  constructor(opt) {
    this.bin = opt.bin;
    this.scripts = (opt.scripts || []).map((s) => path.resolve(opt.pluginDir, s));
    this.meta = opt.meta || {};
    this.callBridge = opt.callBridge;
    this.log = opt.log || (() => {});
    this.timeout = opt.timeout || INIT_TIMEOUT;
    this.rt = ensureRuntime(opt.dataDir, this.log);
    this.child = null;
    this.seq = 0;
    this.pending = new Map();   // id -> {resolve, reject, timer}
    this.ready = null;
    this.readyInfo = null;
    this.exited = false;
    this.stderr = '';
    this._buf = '';
  }

  start() {
    this.child = spawn(this.bin, ['-u', this.rt.runner, ...this.scripts], {
      cwd: this.rt.dir,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONPATH: this.rt.dir + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1',
      },
    });

    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
      this._readyTimer = setTimeout(() => reject(new Error(`python 初始化超时（>${this.timeout}ms）`)), this.timeout);
    });
    this.ready.catch(() => {});   // 没人 await 时不要 unhandledRejection

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this._onData(d));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-8000);
      for (const line of String(d).split(/\r?\n/)) {
        if (line.trim()) this.log('warn', '[py] ' + line.slice(0, 500));
      }
    });
    this.child.on('error', (e) => {
      this.exited = true;
      this._failAll('python 进程启动失败：' + e.message);
      clearTimeout(this._readyTimer);
      this._readyReject?.(new Error(e.message));
    });
    this.child.on('close', (code) => {
      this.exited = true;
      const tail = this.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
      this._failAll(`python 进程已退出（code ${code}）${tail ? '：' + tail : ''}`);
      clearTimeout(this._readyTimer);
      this._readyReject?.(new Error(`python 进程在就绪前退出（code ${code}）${tail ? '：' + tail : ''}`));
    });

    this._send({
      t: 'init',
      plugin: {
        id: this.meta.ns,
        name: this.meta.name,
        version: this.meta.version,
        uniqueVersion: this.meta.uniqueVersion,
        dir: this.rt.dir,
        permissions: this.meta.permissions || [],
      },
    });
    return this;
  }

  _onData(chunk) {
    this._buf += chunk;
    if (this._buf.length > MAX_LINE * 2) {
      this._buf = '';
      this.log('error', '[py] 单行输出过大，已丢弃');
      return;
    }
    let i;
    while ((i = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, i).trim();
      this._buf = this._buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch {
        this.log('warn', '[py] 非协议输出（请用 cdcp.log 而不是 print）：' + line.slice(0, 300));
        continue;
      }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    const t = msg.t;
    if (t === 'ready') {
      clearTimeout(this._readyTimer);
      this.readyInfo = msg;
      this._readyResolve?.(msg);
      return;
    }
    if (t === 'error') {
      clearTimeout(this._readyTimer);
      this._readyReject?.(new Error(`${msg.error}${msg.trace ? '\n' + msg.trace : ''}`));
      return;
    }
    if (t === 'rpc') {
      Promise.resolve()
        .then(() => this.callBridge(msg.method, Array.isArray(msg.args) ? msg.args : []))
        .then(
          (value) => this._send({ t: 'rpc-res', id: msg.id, ok: true, value: value === undefined ? null : value }),
          (e) => this._send({ t: 'rpc-res', id: msg.id, ok: false, error: e.message }),
        );
      return;
    }
    if (t === 'done') {
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      clearTimeout(slot.timer);
      if (msg.ok) slot.resolve(msg.result);
      else {
        const err = new Error(String(msg.error || 'python 插件执行失败'));
        if (msg.trace) err.stack = msg.trace;
        slot.reject(err);
      }
      return;
    }
    if (t === 'log') this.log(String(msg.level || 'info'), String(msg.text || ''));
  }

  _send(obj) {
    if (!this.child || this.exited) return false;
    try { this.child.stdin.write(JSON.stringify(obj) + '\n'); return true; }
    catch { return false; }
  }

  _failAll(reason) {
    for (const [, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(new Error(reason));
    }
    this.pending.clear();
  }

  /** 向 py 发一个请求并等 done */
  request(t, payload, ms) {
    if (this.exited) return Promise.reject(new Error('python 进程已退出'));
    this.seq += 1;
    const id = this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`python ${t} 调用超时（>${ms || RPC_TIMEOUT}ms）`));
      }, ms || RPC_TIMEOUT);
      this.pending.set(id, { resolve, reject, timer });
      if (!this._send({ t, id, ...payload })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('python 进程已退出'));
      }
    });
  }

  kill() {
    if (!this.child || this.exited) return;
    try { this._send({ t: 'shutdown' }); } catch { /* ignore */ }
    const c = this.child;
    setTimeout(() => { try { c.kill(); } catch { /* ignore */ } }, 300).unref?.();
    this.exited = true;
    this._failAll('python 进程已停止');
  }
}

module.exports = {
  PyWorker, ensureRuntime, probePython, listPythons, packageFiles, RUNTIME_REV, NAMESPACES,
};
