/* 服务端对话客户端
 *
 * 对话循环（请求构建、工具执行、轮次控制）全部在服务端，这里只做三件事：
 *   1. POST /api/chat/stream，按 SSE 解析事件
 *   2. 把事件交给上层（app.js 的 applyChatEvent）渲染
 *   3. 收到 tool.delegate 时在本页主线程执行 eval，再把结果回传
 *
 * 不能用 EventSource：需要 POST body。
 */
import { settings } from './store.js';
import { runBrowserEval } from './eval-tool.js';

const STALE_MS = 45000;   // 45 秒没有任何事件就认为链路僵死

function parseBlock(block) {
  let event = '';
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!event) return null;
  try { return { event, data: JSON.parse(data) }; } catch { return { event, data: null, raw: data }; }
}

/**
 * 发起一次运行。
 * @returns {{ runId: string|null, abort: () => void, done: Promise<void> }}
 */
export function startChat({ convId, mode = 'send', input = {}, targetId = null, overrides = {}, onEvent, onError }) {
  const ctrl = new AbortController();
  let runId = null;
  let stale = false;
  let lastAt = Date.now();
  let closed = false;

  const watchdog = setInterval(() => {
    if (closed) return;
    if (Date.now() - lastAt > STALE_MS) {
      stale = true;
      try { ctrl.abort(); } catch {}
    }
  }, 5000);

  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(watchdog);
  };

  const done = (async () => {
    let r;
    try {
      r = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ convId, mode, input, targetId, overrides }),
        signal: ctrl.signal,
      });
    } catch (e) {
      finish();
      if (stale) onError?.({ code: 'STALE', message: '服务端长时间没有响应' });
      else if (e.name !== 'AbortError') onError?.({ code: 'NETWORK', message: e.message });
      return;
    }

    if (!r.ok) {
      finish();
      const body = await r.json().catch(() => null);
      onError?.({ code: body?.code || 'HTTP', message: body?.error || `HTTP ${r.status}`, status: r.status });
      return;
    }
    if (!r.body) { finish(); onError?.({ code: 'STREAM', message: '浏览器不支持流式响应' }); return; }

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';

    const dispatch = async (ev) => {
      if (!ev) return;
      lastAt = Date.now();
      if (ev.event === 'run.start' && ev.data?.runId) runId = ev.data.runId;

      // 浏览器执行委托：先用 runId 校验来源，再执行，最后回传
      if (ev.event === 'tool.delegate') {
        const d = ev.data || {};
        if (!runId || d.runId !== runId) return;      // 伪造/串台的委托直接丢弃
        let out;
        try {
          out = await runBrowserEval(d.args, settings.evalEnabled === true);
        } catch (e) {
          out = { ok: false, text: '浏览器执行失败：' + e.message };
        }
        fetch('/api/chat/tool-result', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            runId, callId: d.callId, token: d.token,
            ok: out.ok !== false, text: out.text ?? '', data: out.data, ms: out.data?.elapsedMs,
          }),
        }).catch(() => {});
        // 仍然把事件交给上层，让卡片显示「等待浏览器执行」
      }

      try { onEvent?.(ev.event, ev.data || {}); } catch (e) { console.warn('[chat] 事件处理失败：', e.message); }
    };

    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.trim()) await dispatch(parseBlock(block));
        }
      }
      if (buf.trim()) await dispatch(parseBlock(buf));
    } catch (e) {
      if (!stale && e.name !== 'AbortError') onError?.({ code: 'STREAM', message: e.message });
    } finally {
      finish();
      if (stale) onError?.({ code: 'STALE', message: '服务端超过 45 秒没有推送，已断开' });
    }
  })();

  return {
    get runId() { return runId; },
    abort() { try { ctrl.abort(); } catch {} },
    done,
  };
}

/** 中断某个 run（服务端会立刻把委托与轮次收掉） */
export async function abortChat(runId) {
  if (!runId) return { ok: false };
  try {
    const r = await fetch('/api/chat/abort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId }),
    });
    return await r.json();
  } catch { return { ok: false }; }
}

/**
 * 上下文面板用：让服务端按「真正会发出去的请求」量 token。
 * exact=true 走服务端分词线程池（真 BPE、结果落盘缓存、不占主线程）；
 * 默认 false 走字符估算，毫秒级返回。
 */
export async function measureChat(convId, overrides = {}, { exact = false } = {}) {
  const r = await fetch('/api/chat/measure', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ convId, overrides, exact }),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
