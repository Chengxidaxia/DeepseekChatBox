/* 内置工具库：net —— HTTP 抓取、URL 安全校验 */
'use strict';

const { sniffCharset, decodeBuf } = require('./html.cjs');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_HTML_BYTES = 4 * 1024 * 1024;

/** 带超时与体积上限的抓取，返回 { buf, contentType, truncated, finalUrl } */
async function fetchBuffer(url, { timeout = 20000, maxBytes = MAX_HTML_BYTES, headers = {} } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      signal: ac.signal,
      headers: {
        'user-agent': UA,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,text/plain;q=0.7,*/*;q=0.5',
        ...headers,
      },
    });
    const contentType = r.headers.get('content-type') || '';
    let buf = Buffer.alloc(0);
    let truncated = false;
    if (r.body) {
      const reader = r.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          const keep = value.length - (total - maxBytes);
          if (keep > 0) chunks.push(Buffer.from(value.subarray(0, keep)));
          truncated = true;
          try { await reader.cancel(); } catch {}
          break;
        }
        chunks.push(Buffer.from(value));
      }
      buf = Buffer.concat(chunks);
    } else {
      buf = Buffer.from(await r.arrayBuffer());
    }
    return { ok: r.ok, status: r.status, buf, contentType, truncated, finalUrl: r.url || url };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDoc(url, opts) {
  const res = await fetchBuffer(url, opts);
  const charset = sniffCharset(res.buf, res.contentType);
  return { ...res, charset, text: decodeBuf(res.buf, charset) };
}

/** 放行公网 http(s) 与 127.0.0.1，其余本机/保留地址仍拦住。
 *  127.0.0.1 是用户明确要放开的那一个；127 段的其他地址、localhost、::1、
 *  0.0.0.0、169.254（云元数据）与 fe80 都继续禁止。
 */
function assertPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('URL 格式不正确'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http / https 链接');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const blocked = (/^127\./.test(host) && host !== '127.0.0.1')
    || host === 'localhost'
    || host === '0.0.0.0'
    || host === '::1'
    || /^169\.254\./.test(host)
    || /^fe80:/i.test(host);
  if (blocked) throw new Error('出于安全考虑，只允许抓取公网地址或 127.0.0.1');
  return u.toString();
}

module.exports = { UA, MAX_HTML_BYTES, fetchBuffer, fetchDoc, assertPublicUrl };
