/* 内置工具实现：net（6 个）
 * 通过 createToolset 注入的 ctx 拿到 store / call / 日志等运行时依赖。 */
'use strict';

const dns = require('node:dns');
const net = require('node:net');
const os = require('node:os');
const { htmlToText, sniffCharset, decodeBuf } = require('../lib/html.cjs');
const { fetchDoc, assertPublicUrl } = require('../lib/net.cjs');
const { searchBingRss, searchBingHtml, search360 } = require('../lib/search.cjs');

module.exports = (ctx) => {

  return {
    async web_search(args = {}) {
      const query = String(args.query || '').trim();
      if (!query) return { ok: false, text: '缺少 query 参数。' };
      const count = Math.min(20, Math.max(1, Number(args.count) || 8));
      const engines = [['bing-rss', searchBingRss], ['bing-html', searchBingHtml], ['360', search360]];
      const errors = [];
      let results = [];
      let used = '';
      for (const [name, engine] of engines) {
        try {
          const rows = await engine(query, count);
          if (rows.length) { results = rows; used = name; break; }
          errors.push(name + ' 无结果');
        } catch (e) {
          errors.push(name + ' 失败：' + e.message);
        }
      }
      if (!results.length) {
        return { ok: false, text: `搜索「${query}」没有拿到结果（${errors.join('；')}）。可以换个关键词重试，或直接让用户提供网址。` };
      }
      // 去重后按搜索引擎给出的顺序输出
      const seen = new Set();
      const list = [];
      for (const r of results) {
        const key = r.url.replace(/[#?].*$/, '');
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(r);
        if (list.length >= count) break;
      }
      const body = list.map((r, i) => {
        const bits = [r.title, r.url];
        if (r.snippet) bits.push(r.snippet);
        if (r.date) bits.push('时间：' + r.date);
        return `${i + 1}. ${bits[0]}\n   ${bits[1]}${bits[2] ? '\n   ' + bits[2] : ''}${bits[3] ? '\n   ' + bits[3] : ''}`;
      }).join('\n');
      const text = `搜索「${query}」共 ${list.length} 条（来源 ${used}）：\n${body}\n\n提示：需要原文细节时用 fetch_url 打开上面最相关的链接。`;
      return { ok: true, text, data: { query, engine: used, results: list } };
    },

    async fetch_url(args = {}) {
      const raw = String(args.url || '').trim();
      if (!raw) return { ok: false, text: '缺少 url 参数。' };
      const url = assertPublicUrl(raw);
      const maxChars = Math.min(40000, Math.max(500, Number(args.max_chars) || 8000));

      const res = await fetchDoc(url);
      if (!res.ok) {
        return { ok: false, text: `抓取失败：HTTP ${res.status}（${url}）。可以换个链接或改用搜索引擎摘要。` };
      }
      const ct = res.contentType.toLowerCase();
      if (/application\/(pdf|zip|octet-stream)|image\/|video\/|audio\//.test(ct)) {
        return { ok: false, text: `该链接不是网页正文（${res.contentType.split(';')[0]}），无法提取文本：${url}` };
      }

      let title = '';
      let text = '';
      if (/json|javascript/.test(ct) || /^\s*[[{]/.test(res.text.slice(0, 64))) {
        try { text = JSON.stringify(JSON.parse(res.text), null, 2); }
        catch { text = res.text; }
      } else if (/html|xml/.test(ct) || /<html|<body|<div/i.test(res.text.slice(0, 2048))) {
        const parsed = htmlToText(res.text);
        title = parsed.title;
        text = parsed.text;
      } else {
        text = res.text.replace(/\r/g, '').trim();
      }

      if (!text) return { ok: false, text: `页面里没有提取到正文（可能是纯前端渲染或缺内容）：${url}` };

      const total = text.length;
      const cut = total > maxChars;
      if (cut) text = text.slice(0, maxChars);
      const head = [`链接：${res.finalUrl}`, title ? `标题：${title}` : '', res.charset !== 'utf-8' ? `编码：${res.charset}` : '']
        .filter(Boolean).join('\n');
      const tail = cut ? `\n\n（正文共 ${total} 字，已截断到前 ${maxChars} 字；需要更多可提高 max_chars 或分段抓取）` : '';
      return { ok: true, text: `${head}\n\n${text}${tail}`, data: { url: res.finalUrl, title, total, truncated: cut } };
    },

    async http_request(args = {}) {
      const raw = String(args.url || '').trim();
      if (!raw) return { ok: false, text: '缺少 url 参数。' };
      let url;
      try { url = assertPublicUrl(raw); }
      catch (e) { return { ok: false, text: e.message }; }
      const method = String(args.method || 'GET').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH'].includes(method)) {
        return { ok: false, text: '不支持的方法 ' + method + '，可选 GET/POST/PUT/DELETE/HEAD/PATCH。' };
      }
      const maxChars = Math.min(30000, Math.max(200, Number(args.max_chars) || 6000));
      const headers = {};
      if (args.headers && typeof args.headers === 'object') {
        for (const [k, v] of Object.entries(args.headers)) headers[k] = String(v);
      }
      try {
        const r = await fetch(url, {
          method, headers, redirect: 'follow',
          body: (method === 'POST' || method === 'PUT' || method === 'PATCH') ? String(args.body ?? '') : undefined,
          signal: AbortSignal.timeout(20000),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        const ct = r.headers.get('content-type') || '';
        const charset = sniffCharset(buf, ct);
        let text = decodeBuf(buf, charset);
        const total = text.length;
        const cut = total > maxChars;
        if (cut) text = text.slice(0, maxChars);
        if (/json|javascript/.test(ct) || /^\s*[[{]/.test(text.slice(0, 64))) {
          try { text = JSON.stringify(JSON.parse(text), null, 2); } catch {}
        }
        const hs = [];
        for (const [k, v] of r.headers.entries()) {
          if (!hs.length || hs.length < 20) hs.push(`${k}: ${v}`);
        }
        const out = [
          `${method} ${url}`,
          `状态：${r.status} ${r.statusText}`,
          `最终地址：${r.url}`,
          `响应头：\n${hs.slice(0, 20).join('\n')}`,
          `正文${cut ? `（共 ${total} 字，截断到前 ${maxChars} 字）` : ''}：\n${text.slice(0, maxChars) || '（空）'}`,
        ].join('\n\n');
        return { ok: r.ok, text: out, data: { status: r.status, finalUrl: r.url, contentType: ct, truncated: cut } };
      } catch (e) { return { ok: false, text: `请求失败：${e.message}` }; }
    },

    async dns_lookup(args = {}) {
      const hostname = String(args.hostname || '').trim();
      if (!hostname) return { ok: false, text: '缺少 hostname 参数。' };
      const family = [0, 4, 6].includes(Number(args.family)) ? Number(args.family) : 0;
      try {
        const addresses = await new Promise((resolve, reject) => {
          dns.lookup(hostname, { all: true, family, verbatim: true }, (err, addrs) => err ? reject(err) : resolve(addrs || []));
        });
        if (!addresses.length) return { ok: false, text: `${hostname} 没有解析到地址。` };
        const lines = addresses.map((a) => `${a.family === 6 ? 'IPv6' : 'IPv4'}  ${a.address}`);
        return { ok: true, text: `${hostname} 解析结果（${addresses.length} 条）：\n${lines.join('\n')}`, data: { hostname, addresses } };
      } catch (e) { return { ok: false, text: `解析 ${hostname} 失败：${e.message}` }; }
    },

    async port_check(args = {}) {
      const host = String(args.host || '').trim();
      const port = Number(args.port);
      if (!host) return { ok: false, text: '缺少 host 参数。' };
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, text: 'port 必须是 1-65535 的整数。' };
      const timeout = Math.min(15000, Math.max(300, Number(args.timeout_ms) || 3000));
      const started = Date.now();
      return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const finish = (ok, text) => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve({ ok, text, data: { host, port, reachable: ok, ms: Date.now() - started } });
        };
        socket.setTimeout(timeout);
        socket.on('connect', () => finish(true, `${host}:${port} 可连通（${Date.now() - started}ms）`));
        socket.on('timeout', () => finish(false, `${host}:${port} 连接超时（${timeout}ms，可能防火墙拦截或端口未开放）`));
        socket.on('error', (e) => finish(false, `${host}:${port} 不可达：${e.code || e.message}`));
        socket.connect(port, host);
      });
    },

    async local_ip(args = {}) {
      const rows = [];
      const ifaces = os.networkInterfaces();
      for (const [name, addrs] of Object.entries(ifaces)) {
        for (const a of addrs || []) {
          if (a.internal && a.family !== 'IPv4') continue;
          rows.push(`${name}  ${a.family}  ${a.address}${a.netmask ? '  掩码 ' + a.netmask : ''}${a.internal ? '  (回环)' : ''}`);
        }
      }
      return { ok: true, text: rows.join('\n') || '（没有探测到网络接口）', data: { interfaces: ifaces } };
    },
  };
};
