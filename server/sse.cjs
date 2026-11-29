'use strict';
/**
 * 下行 SSE 写入器。
 *
 * 只负责「把事件按 text/event-stream 写回浏览器」这一件事：
 * 响应头、心跳、事件序列化、关闭收尾。
 *
 * 几个必须坚持的点（都是踩过的）：
 *   - `no-transform` + `x-accel-buffering: no`：中间层不许压缩/缓冲，否则事件会攒一堆才到
 *   - `flushHeaders()` + `setNoDelay(true)`：头立刻发出去，小包不粘
 *   - 心跳用注释行（`: ping`）而不是事件，前端解析器会自然忽略
 *   - 写失败（客户端已断）一律静默丢弃，不往上抛 —— 断连是常态，不是异常
 */

const DEFAULT_HEARTBEAT_MS = 15000;

function createSse(res, opts = {}) {
  const heartbeatMs = Number(opts.heartbeatMs) > 0 ? Number(opts.heartbeatMs) : DEFAULT_HEARTBEAT_MS;
  const retryMs = Number(opts.retryMs) >= 0 ? Number(opts.retryMs) : 2000;

  let headWritten = false;
  let closed = false;
  let seq = 0;
  let timer = null;
  const closeHandlers = [];

  function writable() {
    if (closed) return false;
    if (res.writableEnded || res.destroyed) return false;
    return true;
  }

  function raw(text) {
    if (!writable()) return false;
    try {
      res.write(text);
      return true;
    } catch {
      return false;
    }
  }

  function writeHead() {
    if (headWritten) return;
    headWritten = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    try { res.socket?.setNoDelay?.(true); } catch { /* 已 close 的 socket 忽略 */ }
    raw(`retry: ${retryMs}\n\n`);
    if (heartbeatMs > 0) {
      timer = setInterval(() => comment(`ping ${Date.now()}`), heartbeatMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }

  /** 注释行：`event:` / `data:` 之外的裸行，前端按规范忽略 */
  function comment(text) {
    return raw(`: ${String(text ?? '').replace(/[\r\n]+/g, ' ')}\n\n`);
  }

  /** 事件：`id:` 自增，`data:` 统一 JSON */
  function event(name, data, id) {
    const ev = String(name || 'message').replace(/[\r\n:]/g, '');
    const body = typeof data === 'string' ? data : JSON.stringify(data ?? null);
    const idLine = id === undefined || id === null ? `id: ${++seq}\n` : `id: ${id}\n`;
    return raw(`${idLine}event: ${ev}\ndata: ${body}\n\n`);
  }

  /** `data:` 直出，不带 event 名（等价默认事件） */
  function data(payload) {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
    return raw(`data: ${body}\n\n`);
  }

  function close(reason) {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
    for (const fn of closeHandlers.splice(0)) {
      try { fn(reason); } catch { /* 收尾回调自己的错不影响关闭 */ }
    }
    try {
      if (!res.writableEnded) res.end();
    } catch { /* 已断 */ }
  }

  function onClose(fn) {
    if (typeof fn !== 'function') return;
    if (closed) { try { fn('already-closed'); } catch { /* ignore */ } return; }
    closeHandlers.push(fn);
  }

  // 客户端断开 / 写错误：标记关闭并通知，但不再 end()
  res.on('close', () => {
    if (closed) return;
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
    for (const fn of closeHandlers.splice(0)) {
      try { fn('client-close'); } catch { /* ignore */ }
    }
  });
  if (typeof res.on === 'function') {
    res.on('error', () => {
      if (closed) return;
      closed = true;
      if (timer) { clearInterval(timer); timer = null; }
    });
  }

  return {
    writeHead,
    event,
    data,
    comment,
    close,
    onClose,
    get closed() { return closed; },
    get seq() { return seq; },
  };
}

module.exports = { createSse };
