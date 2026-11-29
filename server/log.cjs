'use strict';
/**
 * 统一日志。
 *
 * 两个通道，级别各自独立：
 *   - 文件：永远 trace 全量，按天分文件（data/logs/app-YYYY-MM-DD.log），永久保留不删
 *   - 窗口：按 --log-level 过滤（默认 info），避免把窗口刷爆
 *
 * 行格式：2026-11-29 17:33:31.123 [INFO ] [store] 写 settings.json
 * 写文件失败只吞一次并在窗口里报一次，绝不影响主流程。
 */

const fs = require('node:fs');
const path = require('node:path');

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 };
const LABEL = { trace: 'TRACE', debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR' };
const MAX_ARG = 2000;

function pad(n, w = 2) { return String(n).padStart(w, '0'); }

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function dayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 把参数变成一行：字符串原样，Error 带栈，其余 JSON，超长截断 */
function fmtArg(v) {
  let s;
  if (typeof v === 'string') s = v;
  else if (v instanceof Error) s = (v.stack || (v.name + ': ' + v.message));
  else if (v === undefined) s = 'undefined';
  else {
    try { s = JSON.stringify(v); } catch { s = String(v); }
  }
  if (s === undefined) s = String(v);
  return s.length > MAX_ARG ? s.slice(0, MAX_ARG) + `…(+${s.length - MAX_ARG})` : s;
}

function createLogger({ dir = '', level = 'info', fileLevel = 'trace', echo = true } = {}) {
  let fileDir = dir;
  let winLevel = LEVELS[level] || LEVELS.info;
  let fileLvl = LEVELS[fileLevel] || LEVELS.trace;
  let lastErrAt = 0;
  let dirReady = false;

  function line(levelName, ns, args) {
    const nsPart = ns ? `[${ns}] ` : '';
    return `${stamp()} [${LABEL[levelName]}] ${nsPart}${args.map(fmtArg).join(' ')}`;
  }

  function toFile(text, levelName) {
    if (!fileDir || (LEVELS[levelName] || 0) < fileLvl) return;
    try {
      if (!dirReady) { fs.mkdirSync(fileDir, { recursive: true }); dirReady = true; }
      fs.appendFileSync(path.join(fileDir, `app-${dayKey()}.log`), text + '\n');
    } catch (e) {
      dirReady = false;
      const now = Date.now();
      if (now - lastErrAt > 60000) {          // 每分钟最多报一次，避免刷屏
        lastErrAt = now;
        console.error('[log] 写日志文件失败：' + e.message);
      }
    }
  }

  function emit(levelName, ns, args) {
    const n = LEVELS[levelName] || 0;
    const text = line(levelName, ns, args);
    if (n >= fileLvl) toFile(text, levelName);
    if (!echo || n < winLevel) return;
    const fn = levelName === 'error' ? console.error : levelName === 'warn' ? console.warn : console.log;
    fn(text);
  }

  const api = {
    trace: (...a) => emit('trace', api.ns, a),
    debug: (...a) => emit('debug', api.ns, a),
    info: (...a) => emit('info', api.ns, a),
    warn: (...a) => emit('warn', api.ns, a),
    error: (...a) => emit('error', api.ns, a),
    ns: '',
    child(ns) {
      const c = Object.create(api);
      c.ns = api.ns ? `${api.ns}:${ns}` : ns;
      return c;
    },
    setLevel(name) { if (LEVELS[name]) winLevel = LEVELS[name]; },
    setFileLevel(name) { if (LEVELS[name]) fileLvl = LEVELS[name]; },
    setDir(d) { fileDir = d || ''; dirReady = false; },
    get dir() { return fileDir; },
    /** 兼容老签名：log(...args) 等价 info */
    log(...a) { emit('info', api.ns, a); },
  };
  return api;
}

module.exports = { createLogger, LEVELS };
