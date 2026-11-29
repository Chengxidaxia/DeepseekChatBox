/* 内置工具实现：text（10 个）
 * 通过 createToolset 注入的 ctx 拿到 store / call / 日志等运行时依赖。 */
'use strict';

const path = require('node:path');

module.exports = (ctx) => {

  return {
    async json_format(args = {}) {
      const raw = String(args.json ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 json 参数。' };
      let obj;
      try { obj = JSON.parse(raw); }
      catch (e) { return { ok: false, text: 'JSON 解析失败：' + e.message }; }
      let target = obj;
      const path = String(args.path || '').trim();
      if (path) {
        for (const key of path.split('.')) {
          if (target === null || typeof target !== 'object' || !(key in target)) {
            return { ok: false, text: `路径 ${path} 不存在（在「${key}」处断开）。` };
          }
          target = target[key];
        }
      }
      const indent = Math.min(8, Math.max(0, Number(args.indent) || 2));
      const out = typeof target === 'string' ? target : JSON.stringify(target, null, indent);
      return { ok: true, text: out, data: { valid: true, type: Array.isArray(target) ? 'array' : typeof target } };
    },

    async json_minify(args = {}) {
      const raw = String(args.json ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 json 参数。' };
      let obj;
      try { obj = JSON.parse(raw); }
      catch (e) { return { ok: false, text: 'JSON 解析失败：' + e.message }; }
      const out = JSON.stringify(obj);
      return { ok: true, text: out, data: { before: raw.length, after: out.length, saved: raw.length - out.length } };
    },

    async text_stats(args = {}) {
      const text = String(args.text ?? '');
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      const chars = [...text].length;
      const charsNoSpace = [...text.replace(/\s/g, '')].length;
      const lines = text.split(/\r\n|\r|\n/).length;
      const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim()).length;
      const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
      const words = (text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
      const text2 = `字符 ${chars}（不含空白 ${charsNoSpace}），行数 ${lines}，段落 ${paragraphs}，中文汉字 ${cjk}，英文/数字词 ${words}`;
      return { ok: true, text: text2, data: { chars, charsNoSpace, lines, paragraphs, cjk, words } };
    },

    async text_kit(args = {}) {
      const action = String(args.action || '').toLowerCase();
      const text = String(args.text ?? '');
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      const lines = text.split(/\r?\n/);
      const ic = args.ignore_case === true;

      if (action === 'dedupe') {
        const seen = new Set();
        const out = [];
        for (const line of lines) {
          const key = ic ? line.trim().toLowerCase() : line.trim();
          if (!key) { continue; }
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(line);
        }
        return { ok: true, text: out.join('\n'), data: { before: lines.filter((l) => l.trim()).length, after: out.length, removed: lines.filter((l) => l.trim()).length - out.length } };
      }

      if (action === 'sort') {
        const rows = lines.filter((l) => l.trim());
        const num = (s) => {
          const v = Number(String(s).trim().replace(/,/g, ''));
          return Number.isFinite(v) ? v : null;
        };
        rows.sort((a, b) => {
          if (args.numeric) {
            const na = num(a), nb = num(b);
            if (na !== null && nb !== null) return na - nb;
            if (na !== null) return -1;
            if (nb !== null) return 1;
          }
          const ka = ic ? a.toLowerCase() : a;
          const kb = ic ? b.toLowerCase() : b;
          return ka < kb ? -1 : ka > kb ? 1 : 0;
        });
        if (args.desc) rows.reverse();
        return { ok: true, text: rows.join('\n'), data: { count: rows.length } };
      }

      if (action === 'trim') {
        const out = lines.map((l) => l.trim().replace(/[ \t]{2,}/g, ' ')).filter((l) => l);
        return { ok: true, text: out.join('\n'), data: { before: lines.length, after: out.length, removed: lines.length - out.length } };
      }

      if (action === 'wrap') {
        const pre = String(args.prefix ?? '');
        const suf = String(args.suffix ?? '');
        const out = lines.map((l) => pre + l + suf);
        return { ok: true, text: out.join('\n'), data: { count: out.length } };
      }

      if (action === 'split') {
        const d = args.delimiter === undefined || args.delimiter === '' ? null : String(args.delimiter);
        const parts = d ? text.split(d) : lines;
        const out = parts.map((p, i) => `${i + 1}. ${p.trim()}`).filter((x) => x.trim() !== '' && !/^\d+\.\s*$/.test(x));
        return { ok: true, text: out.join('\n'), data: { count: out.length, delimiter: d || '换行' } };
      }

      if (action === 'case') {
        const type = String(args.case_type || 'camel').toLowerCase();
        const words = (s) => s
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')   // HTTPResponse → HTTP Response
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')      // userName → user Name
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim().split(/\s+/).filter(Boolean);
        const cap = (w) => (w ? w[0].toUpperCase() + w.slice(1) : '');
        const convert = (s) => {
          if (type === 'upper') return s.toUpperCase();
          if (type === 'lower') return s.toLowerCase();
          const ws = words(s);
          if (!ws.length) return s;
          switch (type) {
            case 'camel': return ws[0].toLowerCase() + ws.slice(1).map(cap).join('');
            case 'pascal': return ws.map(cap).join('');
            case 'snake': return ws.map((w) => w.toLowerCase()).join('_');
            case 'kebab': return ws.map((w) => w.toLowerCase()).join('-');
            case 'const': return ws.map((w) => w.toUpperCase()).join('_');
            case 'title': return ws.map(cap).join(' ');
            default: return s;
          }
        };
        const out = lines.map((l) => (l.trim() ? convert(l.trim()) : l));
        return { ok: true, text: out.join('\n'), data: { type, count: out.length } };
      }

      return { ok: false, text: 'action 只支持 dedupe / sort / trim / wrap / split / case。' };
    },

    async regex_test(args = {}) {
      const pattern = String(args.pattern ?? '');
      const flags = String(args.flags ?? 'g');
      const text = String(args.text ?? '');
      if (!pattern) return { ok: false, text: '缺少 pattern 参数。' };
      if (text.length > 100000) return { ok: false, text: '文本过长（最多 10 万字符），请先截取。' };
      let re;
      try { re = new RegExp(pattern, flags.includes('g') ? flags : flags + 'g'); }
      catch (e) { return { ok: false, text: '正则表达式错误：' + e.message }; }
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const rows = [];
      let m, guard = 0;
      const started = Date.now();
      while ((m = re.exec(text)) && rows.length < limit && guard++ < limit * 2) {
        const g = {};
        for (const [k, v] of Object.entries(m.groups || {})) g[k] = v ?? '';
        rows.push({ match: m[0], index: m.index, groups: Object.keys(g).length ? g : undefined });
        if (!m[0]) re.lastIndex++;
      }
      const body = rows.map((r, i) =>
        `${i + 1}. 「${r.match}」 @${r.index}${r.groups ? '\n   分组：' + JSON.stringify(r.groups) : ''}`).join('\n');
      const text2 = `匹配 ${rows.length} 条${rows.length >= limit ? `（已到上限 ${limit}）` : ''}，耗时 ${Date.now() - started}ms：\n${body || '（没有匹配）'}`;
      return { ok: true, text: text2, data: { matches: rows } };
    },

    async diff_text(args = {}) {
      const a = String(args.a ?? '').split(/\r?\n/);
      const b = String(args.b ?? '').split(/\r?\n/);
      const context = args.context === true;
      // LCS 动态规划（行级），文本较大时限制规模避免 O(n*m) 爆炸
      if (a.length * b.length > 4e6) return { ok: false, text: '文本行数过多（LCS 矩阵超过 400 万格），请先截取。' };
      const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
      for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      const rows = [];
      let i = 0, j = 0, same = 0, added = 0, removed = 0;
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { rows.push(`  ${a[i]}`); same++; i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { rows.push(`- ${a[i]}`); removed++; i++; }
        else { rows.push(`+ ${b[j]}`); added++; j++; }
      }
      while (i < a.length) { rows.push(`- ${a[i++]}`); removed++; }
      while (j < b.length) { rows.push(`+ ${b[j++]}`); added++; }
      const shown = context ? rows : rows.filter((r) => !r.startsWith('  '));
      const head = `相同 ${same} 行，新增 ${added} 行，删除 ${removed} 行`;
      return { ok: true, text: head + '\n\n' + (shown.join('\n') || '（无差异）'), data: { same, added, removed } };
    },

    async csv_json(args = {}) {
      const mode = String(args.mode || '').toLowerCase();
      const d = String(args.delimiter || ',').slice(0, 1) || ',';
      const raw = String(args.text ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 text 参数。' };
      const parseCsv = (s) => {
        const rows = []; let row = [], cell = '', quoted = false;
        for (let i = 0; i < s.length; i++) {
          const c = s[i];
          if (quoted) {
            if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
            else if (c === '"') quoted = false;
            else cell += c;
          } else if (c === '"') quoted = true;
          else if (c === d) { row.push(cell); cell = ''; }
          else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
          else if (c !== '\r') cell += c;
        }
        if (cell || row.length) { row.push(cell); rows.push(row); }
        return rows.filter((r) => r.some((x) => x !== ''));
      };
      const toCsv = (val) => {
        const esc = (v) => {
          const s = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
          return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
        };
        return val.map((r) => r.map(esc).join(d)).join('\r\n');
      };
      try {
        if (mode === 'tojson') {
          const rows = parseCsv(raw);
          if (rows.length < 2) return { ok: false, text: 'CSV 至少需要表头 + 一行数据。' };
          const head = rows[0];
          const list = rows.slice(1).map((r) => {
            const o = {};
            head.forEach((h, i) => { o[h] = r[i] ?? ''; });
            return o;
          });
          return { ok: true, text: JSON.stringify(list, null, 2), data: { rows: list.length } };
        }
        if (mode === 'tocsv') {
          let obj;
          try { obj = JSON.parse(raw); } catch (e) { return { ok: false, text: 'JSON 解析失败：' + e.message }; }
          if (!Array.isArray(obj) || !obj.length) return { ok: false, text: '需要非空 JSON 数组。' };
          const keys = [...new Set(obj.flatMap((o) => Object.keys(o || {})))];
          const q = (v) => {
            const s = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
            return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
          };
          const lines = [keys.join(d), ...obj.map((o) => keys.map((k) => q(o?.[k])).join(d))];
          return { ok: true, text: lines.join('\r\n'), data: { rows: obj.length } };
        }
        return { ok: false, text: 'mode 只能是 toJson 或 toCsv。' };
      } catch (e) { return { ok: false, text: '转换失败：' + e.message }; }
    },

    async slugify(args = {}) {
      const raw = String(args.text ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 text 参数。' };
      const sep = String(args.separator ?? '-').slice(0, 3) || '-';
      const lower = args.lower !== false;
      let s = raw
        .replace(/['"’“”]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, sep)
        .replace(new RegExp(sep + '+', 'g'), sep)
        .replace(new RegExp('^' + sep + '|' + sep + '$', 'g'), '');
      if (lower) s = s.toLowerCase();
      return { ok: true, text: s || sep, data: { slug: s } };
    },

    async base64_codec(args = {}) {
      const text = String(args.text ?? '');
      const mode = String(args.mode || 'encode').toLowerCase();
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      if (mode === 'encode') {
        const out = Buffer.from(text, 'utf8').toString('base64');
        return { ok: true, text: out, data: { mode, result: out } };
      }
      if (mode === 'decode') {
        try {
          const buf = Buffer.from(text, 'base64');
          const out = buf.toString('utf8');
          if (!out) return { ok: false, text: '解码结果为空，请确认输入是合法的 Base64。' };
          return { ok: true, text: out, data: { mode, result: out } };
        } catch (e) { return { ok: false, text: 'Base64 解码失败：' + e.message }; }
      }
      return { ok: false, text: 'mode 只能是 encode 或 decode。' };
    },

    async url_codec(args = {}) {
      const text = String(args.text ?? '');
      const mode = String(args.mode || 'encode').toLowerCase();
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      try {
        const out = mode === 'decode' ? decodeURIComponent(text) : encodeURIComponent(text);
        return { ok: true, text: out, data: { mode, result: out } };
      } catch (e) { return { ok: false, text: 'URL 处理失败：' + e.message }; }
    },
  };
};
