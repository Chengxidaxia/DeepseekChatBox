'use strict';
/**
 * 根目录 config.json：服务端配置（部署方用）。
 *
 * 三层优先级：命令行参数 > config.json > 内置默认。
 * 应用内设置（data/settings.json）仍管日常使用，config.json 只负责：
 *   server.*  启动项（端口 / 监听 / 数据目录 / 日志 / 颜色 / HTTPS / 局域网 / 自动开浏览器）
 *   defaults.* 应用默认值：data/settings.json 里没有的键才用它
 *   limits.*  功能开关与上限：只能收紧，不能放宽（allowCmd=false 就永远是关的）
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  server: {
    port: 17321,
    host: '',
    dataDir: '',
    logLevel: 'info',
    color: 'auto',
    https: false,
    lan: true,
    open: false,
  },
  defaults: {},
  limits: {
    allowCmd: null,
    allowEval: null,
    allowSubAgent: null,
    maxToolRounds: null,
    toolTopK: null,
    contextLimit: null,
    maxInputTokens: null,
  },
};

const LIMIT_KEYS = Object.keys(DEFAULTS.limits);
const SERVER_KEYS = Object.keys(DEFAULTS.server);
const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error'];
const COLORS = ['auto', 'always', 'never'];

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

/** 把字符串/数字归一成 bool；无法识别返回 undefined */
function toBool(v) {
  if (typeof v === 'boolean') return v;
  if (v === '1' || v === 1 || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 0 || v === 'false' || v === 'no' || v === 'off') return false;
  return undefined;
}

/**
 * 读 config.json。
 * @param {string} rootDir 程序目录（config.json 所在处）
 * @param {string[]} argv  process.argv（用于 --config 覆盖路径）
 * @param {(msg:string)=>void} [warn]
 * @returns {{ file:string|null, server:object, defaults:object, limits:object, errors:string[] }}
 */
function loadConfig(rootDir, argv = process.argv, warn = null) {
  const errors = [];
  const say = (m) => { errors.push(m); if (warn) warn(m); };

  const i = argv.indexOf('--config');
  const custom = i >= 0 ? argv[i + 1] : null;
  const file = custom ? path.resolve(custom) : path.join(rootDir, 'config.json');

  const out = {
    file: null,
    server: { ...DEFAULTS.server },
    defaults: {},
    limits: { ...DEFAULTS.limits },
    errors,
  };
  if (!fs.existsSync(file)) return out;

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    say(`config.json 解析失败（${file}）：${e.message}`);
    return out;
  }
  if (!isObj(raw)) { say('config.json 顶层必须是对象'); return out; }
  out.file = file;

  // 兼容扁平写法：顶层直接写 port / dataDir 等
  const flat = {};
  for (const k of SERVER_KEYS) if (raw[k] !== undefined) flat[k] = raw[k];
  const srv = { ...(isObj(raw.server) ? raw.server : {}), ...flat };

  for (const k of SERVER_KEYS) {
    if (srv[k] === undefined) continue;
    let v = srv[k];
    if (k === 'port') {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 65535) { say(`config.json: server.port 非法（${v}）`); continue; }
      v = n;
    } else if (k === 'https' || k === 'lan' || k === 'open') {
      const b = toBool(v);
      if (b === undefined) { say(`config.json: server.${k} 需要布尔值（${v}）`); continue; }
      v = b;
    } else if (k === 'logLevel') {
      if (!LOG_LEVELS.includes(String(v))) { say(`config.json: server.logLevel 只能是 ${LOG_LEVELS.join('/')}`); continue; }
      v = String(v);
    } else if (k === 'color') {
      if (!COLORS.includes(String(v))) { say(`config.json: server.color 只能是 ${COLORS.join('/')}`); continue; }
      v = String(v);
    } else {
      v = String(v);
    }
    out.server[k] = v;
  }

  if (isObj(raw.defaults)) out.defaults = { ...raw.defaults };
  else if (raw.defaults !== undefined) say('config.json: defaults 必须是对象');

  if (isObj(raw.limits)) {
    for (const k of LIMIT_KEYS) {
      if (raw.limits[k] === undefined) continue;
      let v = raw.limits[k];
      if (k.startsWith('allow')) {
        const b = toBool(v);
        if (b === undefined) { say(`config.json: limits.${k} 需要布尔值`); continue; }
        out.limits[k] = b;
      } else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) { say(`config.json: limits.${k} 需要非负数字`); continue; }
        out.limits[k] = n;
      }
    }
  } else if (raw.limits !== undefined) say('config.json: limits 必须是对象');

  return out;
}

/** 相对路径按程序目录解析（dataDir 常见写成 ./data） */
function resolveDir(rootDir, p) {
  if (!p) return '';
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

module.exports = { loadConfig, resolveDir, DEFAULTS, LIMIT_KEYS, SERVER_KEYS };
