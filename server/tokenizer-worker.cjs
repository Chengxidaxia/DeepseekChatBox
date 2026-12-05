/* 分词 worker：在独立线程里跑 BPE，主线程不参与。
 *
 * 为什么要有这个文件：tokenizer-core 是纯 JS 的 byte-level BPE，一个 9 万 token 的
 * 会话要跑几十秒。Node 主线程是单线程，跑分词的时候 http 请求只能排队——表现就是
 * 「点了发送要等好几秒才有反应」。移到 worker 后主线程照常处理请求，分词在自己的
 * 线程里慢慢算，算完再回传。
 *
 * 协议（JSON 消息，双向）：
 *   → { type: 'count', id, texts: string[] }
 *   ← { type: 'count', id, counts: number[] }  或  { type: 'count', id, error }
 *   → { type: 'ping' } / ← { type: 'pong', ready: true }
 */
'use strict';

const { parentPort, workerData } = require('node:worker_threads');

/* 两种入口：
 *  - 源码运行：直接 require 同目录的 tokenizer-core.cjs
 *  - 便携版（SEA）：磁盘上没有这个文件，池会把 tokenizer 源码 + 词表通过 workerData
 *    传进来，这里用 new Function 在没有模块系统的环境下把它跑起来
 */
let tokenizer;
if (workerData && workerData.tokenizerSrc) {
  const mod = { exports: {} };
  // require 传进去是为了让源码里的 require('node:fs') 不至于炸（有注入词表时不会真的读盘）
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', workerData.tokenizerSrc)(mod, mod.exports, require);
  tokenizer = mod.exports;
  if (workerData.json) tokenizer.setTokenizerJson(JSON.parse(workerData.json));
  if (typeof tokenizer.tokenize !== 'function') throw new Error('注入的 tokenizer 源码没有导出 tokenize');
} else {
  tokenizer = require('./tokenizer-core.cjs');
}

let warmed = false;

/** 词表 6.1MB、merges 十几万条，第一次 loadTokenizer 要几百毫秒；
 *  先预热，等真正要算的时候别再等一次。 */
function warm() {
  if (warmed) return;
  tokenizer.loadTokenizer();
  warmed = true;
}

process.on('uncaughtException', (e) => {
  // worker 里出错不能让线程静默退出，回报给池，池负责重建
  try { parentPort.postMessage({ type: 'fatal', error: String((e && e.message) || e) }); } catch {}
  process.exit(1);
});

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ping') {
    try { warm(); parentPort.postMessage({ type: 'pong', ready: true }); }
    catch (e) { parentPort.postMessage({ type: 'pong', ready: false, error: String(e.message || e) }); }
    return;
  }
  if (msg.type !== 'count') return;
  try {
    warm();
    const texts = Array.isArray(msg.texts) ? msg.texts : [];
    const counts = new Array(texts.length);
    for (let i = 0; i < texts.length; i++) counts[i] = tokenizer.tokenize(texts[i]).count;
    parentPort.postMessage({ type: 'count', id: msg.id, counts });
  } catch (e) {
    parentPort.postMessage({ type: 'count', id: msg.id, error: String((e && e.message) || e) });
  }
});

warm();
parentPort.postMessage({ type: 'ready' });
