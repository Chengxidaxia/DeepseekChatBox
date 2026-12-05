/* 分词线程池：把 BPE 从主线程搬出去，并且跨请求 / 跨重启复用计算结果。
 *
 * 背景：tokenizer-core 是纯 JS 的 byte-level BPE，一个 1491 条消息的会话要跑 35 秒。
 * Node 只有一条主线程，那 35 秒里 /api/chat/stream 只能排队 —— 表现就是
 * 「点了发送要等好几秒才有反应」。
 *
 * 这里用 worker_threads 做两件事：
 *   1) 并行：多条消息按长度均衡切成 N 份，N 个 worker 同时算（6 核机器实测 ~3.6x）
 *   2) 缓存：文本 sha1 → token 数，LRU 保留，定期落到 data/token-cache.json，
 *      下次启动直接命中。会话只追加新消息，所以稳态下每次只算新增的那一两条。
 *
 * 便携版是 SEA 单文件，worker 不能按文件路径加载：build.mjs 会把 worker 源码与
 * tokenizer 源码注入到 globalThis，这里用 eval 模式起 worker，词表通过 workerData 传。
 */
'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const CACHE_VERSION = 1;
const CACHE_FILE = 'token-cache.json';
const DEFAULT_CACHE_MAX = 80000;

function seaMode() {
  try {
    const s = require('node:sea');
    return Boolean(s && typeof s.isSea === 'function' && s.isSea());
  } catch { return false; }
}

/** 极短文本不值得走线程池（hash + 传输比直接算贵） */
function quickCount(text) {
  if (!text) return 0;
  try {
    if (typeof globalThis.__dsTokenize === 'function') return globalThis.__dsTokenize(text).count;
  } catch {}
  return Math.max(1, Math.ceil(text.length / 1.6));
}

function createTokenizerPool({
  dataDir = '',
  log = () => {},
  workers = 0,
  cacheMax = DEFAULT_CACHE_MAX,
} = {}) {
  const cores = (os.cpus() || []).length || 2;
  const want = Number(workers) || Number(process.env.CHATBOX_TOKENIZER_WORKERS) || 0;
  const size = Math.max(1, Math.min(8, want || Math.min(4, Math.max(1, cores - 1))));
  const isSea = seaMode();

  const cache = new Map();          // sha1 → token 数（Map 的插入序当 LRU 用）
  const slots = [];
  const waiters = [];
  const stats = {
    mode: isSea ? 'sea-eval' : 'file',
    workers: 0,
    tasks: 0,
    hits: 0,
    misses: 0,
    fallback: 0,
    rebuilt: 0,
  };
  let disposed = false;
  let saveTimer = null;

  /* ------------------------------ 缓存落盘 ------------------------------ */
  const cachePath = dataDir ? path.join(dataDir, CACHE_FILE) : '';

  function loadCache() {
    if (!cachePath) return;
    try {
      if (!fs.existsSync(cachePath)) return;
      const j = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!j || j.version !== CACHE_VERSION || !j.entries || typeof j.entries !== 'object') return;
      for (const [k, v] of Object.entries(j.entries)) {
        if (typeof v === 'number' && Number.isFinite(v)) cache.set(k, v);
      }
      if (cache.size) log(`[token-pool] 载入 ${cache.size} 条 token 缓存`);
    } catch (e) {
      log('[token-pool] 读缓存失败：' + (e.message || e));
    }
  }

  function saveNow() {
    if (!cachePath) return;
    try {
      const entries = Object.create(null);
      let n = 0;
      for (const [k, v] of cache) {
        entries[k] = v;
        if (++n >= cacheMax) break;
      }
      fs.writeFileSync(cachePath, JSON.stringify({ version: CACHE_VERSION, entries }));
    } catch (e) {
      // 便携版目录可能只读 / 被杀软锁住，缓存写不进去不影响功能
      log('[token-pool] 写缓存失败：' + (e.message || e));
    }
  }

  function scheduleSave() {
    if (!cachePath || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveNow();
    }, 30000);
    if (typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  function trimCache() {
    while (cache.size > cacheMax) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }

  function keyOf(text) {
    return crypto.createHash('sha1').update(text, 'utf8').digest('base64url').slice(0, 16);
  }

  /* ------------------------------ worker ------------------------------ */
  function spawn(slot) {
    let w;
    if (isSea) {
      const src = globalThis.__DS_WORKER_SRC;
      const tokSrc = globalThis.__DS_TOKENIZER_SRC;
      const json = globalThis.__DS_TOKENIZER_JSON;
      if (!src || !tokSrc || !json) throw new Error('SEA 缺少分词 worker 注入（build.mjs 未生成）');
      w = new Worker(src, { eval: true, workerData: { tokenizerSrc: tokSrc, json } });
    } else {
      w = new Worker(path.join(__dirname, 'tokenizer-worker.cjs'));
    }
    w.on('error', (e) => {
      log('[token-pool] worker 出错：' + (e && e.message));
      if (slot.task) {
        const t = slot.task;
        slot.task = null;
        t.reject(e || new Error('worker error'));
        release(slot);
      }
      try { w.terminate(); } catch {}
      slot.worker = null;
      slot.busy = false;
      stats.workers = slots.filter((s) => s.worker).length;
    });
    w.on('exit', (code) => {
      slot.worker = null;
      slot.busy = false;
      stats.workers = slots.filter((s) => s.worker).length;
      if (disposed) return;
      if (slot.task) {
        const t = slot.task;
        slot.task = null;
        t.reject(new Error('worker 退出 code=' + code));
      }
    });
    w.on('message', (m) => {
      if (!m || m.type !== 'count') return;
      const t = slot.task;
      if (!t || t.id !== m.id) return;
      slot.task = null;
      if (m.error) t.reject(new Error(m.error));
      else t.resolve(Array.isArray(m.counts) ? m.counts : []);
    });
    slot.worker = w;
    stats.workers = slots.filter((s) => s.worker).length;
  }

  function ensureSlots() {
    if (slots.length) return;
    for (let i = 0; i < size; i++) {
      const slot = { worker: null, task: null, seq: 0, busy: false };
      slots.push(slot);
      try { spawn(slot); } catch (e) { log('[token-pool] 启动 worker 失败，改用主线程：' + (e.message || e)); }
    }
  }

  /**
   * 取一个空闲槽位。**必须当场置 busy**：只判断 slot.task 是不够的，
   * 两个并发分片会在各自微任务里都看到「空闲」，拿到同一个 worker，
   * 后一个把前一个的 task 覆盖掉，前一个的 promise 就永远不 resolve
   * （4 worker 冷启动卡死的根因）。
   */
  function acquire() {
    ensureSlots();
    const free = slots.find((s) => s.worker && !s.busy);
    if (free) { free.busy = true; return Promise.resolve(free); }
    const broken = slots.find((s) => !s.worker && !s.busy);
    if (broken) {
      try { spawn(broken); } catch {}
      if (broken.worker) { broken.busy = true; return Promise.resolve(broken); }
    }
    return new Promise((resolve) => waiters.push(resolve));
  }

  function release(slot) {
    slot.busy = false;
    const next = waiters.shift();
    if (next) { slot.busy = true; next(slot); }
  }

  function run(slot, texts) {
    return new Promise((resolve, reject) => {
      if (!slot.worker) return reject(new Error('no worker'));
      const id = ++slot.seq;
      slot.task = { id, resolve, reject };
      try { slot.worker.postMessage({ type: 'count', id, texts }); }
      catch (e) { slot.task = null; reject(e); }
    });
  }

  /* ------------------------------ 调度 ------------------------------ */
  /** LPT：长的先放，每次塞给当前负载最轻的那份，尽量让各 worker 同时收工 */
  function splitEven(list) {
    const n = Math.min(Math.max(1, slots.length || size), list.length);
    if (n <= 1) return [list.map((_, i) => i)];
    const buckets = Array.from({ length: n }, () => ({ weight: 0, idx: [] }));
    const order = list.map((t, i) => ({ i, w: t.length })).sort((a, b) => b.w - a.w);
    for (const it of order) {
      let target = buckets[0];
      for (const b of buckets) if (b.weight < target.weight) target = b;
      target.idx.push(it.i);
      target.weight += it.w;
    }
    return buckets.filter((b) => b.idx.length).map((b) => b.idx);
  }

  function syncFallback(texts) {
    stats.fallback += texts.length;
    return texts.map((t) => {
      try {
        if (typeof globalThis.__dsTokenize === 'function') return globalThis.__dsTokenize(t).count;
      } catch {}
      try { return require('./tokenizer-core.cjs').tokenize(t).count; } catch {}
      return Math.max(1, Math.ceil(String(t).length / 1.6));
    });
  }

  async function countTexts(texts) {
    const list = Array.isArray(texts) ? texts : [];
    const out = new Array(list.length);
    const need = [];
    for (let i = 0; i < list.length; i++) {
      const t = String(list[i] ?? '');
      if (!t) { out[i] = 0; continue; }
      if (t.length <= 12) { out[i] = quickCount(t); continue; }
      const k = keyOf(t);
      const hit = cache.get(k);
      if (hit !== undefined) {
        cache.delete(k); cache.set(k, hit);      // touch：挪到队尾
        out[i] = hit;
        stats.hits++;
      } else {
        need.push({ i, t, k });
      }
    }
    if (!need.length) return out;

    stats.tasks++;
    let chunks;
    try {
      chunks = splitEven(need.map((n) => n.t));
    } catch { chunks = [need.map((_, i) => i)]; }

    const results = await Promise.all(chunks.map(async (idxs) => {
      const part = idxs.map((i) => need[i].t);
      let counts;
      try {
        const slot = await acquire();
        try { counts = await run(slot, part); }
        finally { release(slot); }
      } catch (e) {
        log('[token-pool] 分词失败，改主线程：' + (e && e.message));
        counts = syncFallback(part);
      }
      return { idxs, counts };
    }));

    for (const { idxs, counts } of results) {
      for (let j = 0; j < idxs.length; j++) {
        const item = need[idxs[j]];
        const c = counts && typeof counts[j] === 'number' ? counts[j] : 1;
        out[item.i] = c;
        cache.set(item.k, c);
        stats.misses++;
      }
    }
    trimCache();
    scheduleSave();
    return out;
  }

  /** 单条同步估算：留给不能等异步的调用方（裁剪预算那类） */
  function countOne(text) {
    const t = String(text ?? '');
    if (!t) return 0;
    const k = keyOf(t);
    const hit = cache.get(k);
    if (hit !== undefined) { stats.hits++; return hit; }
    const c = quickCount(t);
    cache.set(k, c);
    return c;
  }

  function dispose() {
    disposed = true;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveNow();
    for (const s of slots) {
      s.task = null;
      s.busy = false;
      try { s.worker && s.worker.terminate(); } catch {}
      s.worker = null;
    }
    stats.workers = 0;
    for (const w of waiters.splice(0)) { try { w(null); } catch {} }
  }

  loadCache();
  // 退出前把缓存刷到磁盘（管理器退出、Ctrl+C 都走这里）
  process.on('exit', () => { try { saveNow(); } catch {} });

  return {
    countTexts,
    countOne,
    dispose,
    stats: () => ({ ...stats, cacheSize: cache.size, size }),
  };
}

module.exports = { createTokenizerPool };
