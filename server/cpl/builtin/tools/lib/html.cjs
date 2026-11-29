/* 内置工具库：html（由 tools/index.cjs 组合，不属于插件 API） */
'use strict';

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–',
  middot: '·', bull: '•', times: '×', copy: '©', reg: '®', trade: '™', deg: '°', euro: '€', pound: '£', yen: '¥',
};

function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === '#') {
      const n = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (isFinite(n) && n > 0 && n <= 0x10ffff) {
        try { return String.fromCodePoint(n); } catch { return m; }
      }
      return m;
    }
    const v = ENTITIES[body.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** 按 content-type / meta 标签判断编码；gb2312 用 gbk 解码（超集） */
function sniffCharset(buf, contentType) {
  let m = /charset=["']?([\w-]+)/i.exec(contentType || '');
  if (m) return m[1].toLowerCase();
  const head = buf.subarray(0, 4096).toString('latin1');
  m = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || /charset=["']?([\w-]+)/i.exec(head);
  return m ? m[1].toLowerCase() : 'utf-8';
}

function decodeBuf(buf, charset) {
  const alias = { gb2312: 'gbk', gb18030: 'gb18030', 'x-gbk': 'gbk', utf8: 'utf-8', big5: 'big5' };
  const cs = alias[String(charset || '').toLowerCase()] || charset || 'utf-8';
  try {
    return new TextDecoder(cs, { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
}

/** 按标签配对删掉 class/id 命中导航、分享、评论等噪声的容器整块。
 *  做法：单次线性扫标签，用栈配对，最后按区间拼接 —— 比正则非贪婪稳，
 *  也不会因为某个容器标签没闭合就把后半页一起吞掉（未闭合的区间直接放弃）。
 */
function dropNoiseBlocks(html) {
  const NOISE = /(?:nav|menu|crumb|sidebar|side-bar|footer|copyright|qrcode|share|related|comment|advert|banner|toolbar|top-?bar|topbar|recommend|hot-?city|breadcrumb|site-?map)/i;
  const TAG = /<\/?(div|section|ul|ol|nav|aside|footer)\b[^>]*>/gi;
  const LIMIT = html.length * 0.4;
  const ranges = [];
  let stack = null;
  let start = 0;
  let m;
  TAG.lastIndex = 0;
  while ((m = TAG.exec(html))) {
    const whole = m[0];
    const closing = whole[1] === '/';
    const name = m[1].toLowerCase();
    if (stack) {
      if (closing) {
        const i = stack.lastIndexOf(name);
        if (i >= 0) stack.length = i;
        if (!stack.length) {
          if (TAG.lastIndex - start <= LIMIT) ranges.push([start, TAG.lastIndex]);
          stack = null;
        }
      } else if (!/\/>$/.test(whole)) {
        stack.push(name);
      }
      continue;
    }
    if (closing) continue;
    const cm = /(?:class|id)\s*=\s*["']([^"']*)["']/i.exec(whole);
    if (!cm || !NOISE.test(cm[1])) continue;
    start = m.index;
    if (/\/>$/.test(whole)) {
      ranges.push([start, TAG.lastIndex]);
    } else {
      stack = [name];
    }
  }
  if (!ranges.length) return html;
  let out = '';
  let cur = 0;
  for (const [s, e] of ranges) {
    if (s < cur) continue;
    out += html.slice(cur, s);
    cur = e;
  }
  out += html.slice(cur);
  return out;
}

/** 粗略的正文定位：把所有块级容器的「纯文本量 − 链接文本量×2」当得分，取得分最高的那块。
 *  门户/天气站这类导航巨多的页面，靠 class 关键词删不干净，用文本密度选更靠谱。
 */
function pickMainHtml(html) {
  const TAG = /<\/?(div|section|article|main|td|ul|nav|aside|footer|header|a)\b[^>]*>/gi;
  const frames = [];
  const cands = [];
  let last = 0;
  let linkDepth = 0;
  let m;
  while ((m = TAG.exec(html))) {
    const text = html.slice(last, m.index);
    if (frames.length && text) {
      const n = decodeEntities(text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().length;
      if (n) {
        const top = frames[frames.length - 1];
        top.text += n;
        if (linkDepth > 0) top.link += n;
      }
    }
    last = TAG.lastIndex;
    const closing = m[0][1] === '/';
    const name = m[1].toLowerCase();
    if (name === 'a') {
      if (closing) linkDepth = Math.max(0, linkDepth - 1);
      else if (!/\/>$/.test(m[0])) linkDepth += 1;
      continue;
    }
    if (closing) {
      let i = frames.length - 1;
      while (i >= 0 && frames[i].name !== name) i--;
      if (i < 0) continue;
      while (frames.length - 1 > i) {
        const f = frames.pop();
        f.end = last;
        if (f.text >= 200) cands.push(f);
        if (frames.length) { frames[frames.length - 1].text += f.text; frames[frames.length - 1].link += f.link; }
      }
      const f = frames.pop();
      f.end = last;
      if (f.text >= 200) cands.push(f);
      if (frames.length) { frames[frames.length - 1].text += f.text; frames[frames.length - 1].link += f.link; }
    } else if (!/\/>$/.test(m[0])) {
      frames.push({ name, start: m.index, end: last, text: 0, link: 0 });
    }
  }
  let best = null;
  let bestScore = 0;
  for (const c of cands) {
    const score = c.text - c.link * 2;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  if (!best || bestScore < 200) return html;
  // 最佳块文本太少（门户首页这种全是链接的页面），退回全文更好用
  const total = decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().length;
  if (best.text < 400 || best.text < total * 0.3) return html;
  return html.slice(best.start, best.end);
}

/** HTML → 纯文本：剥标签、保段落、压空白 */
function htmlToText(html) {
  const title = stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  // 正文优先：<article> / <main> 存在时只取它；否则按文本密度挑主容器
  let scope = html;
  const art = html.match(/<article\b[\s\S]*?<\/article>/i) || html.match(/<main\b[\s\S]*?<\/main>/i);
  if (art && art[0].length > 800) {
    scope = art[0];
  } else {
    const picked = pickMainHtml(html);
    if (picked.length > 500 && picked.length < html.length * 0.95) scope = picked;
  }
  // 超大页面跳过去噪，避免扫描过慢
  if (scope.length < 2 * 1024 * 1024) scope = dropNoiseBlocks(scope);

  let s = scope
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed|form|select|textarea|button)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|aside|footer)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dd|dt|figure|figcaption|header)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<h([1-6])[^>]*>/gi, (m, n) => '\n' + '#'.repeat(Number(n)) + ' ')
    .replace(/<[^>]+>/g, ' ');

  s = decodeEntities(s).replace(/\r/g, '');
  s = s.split('\n').map((line) => line.replace(/[ \t\u00a0\u3000]+/g, ' ').trim()).join('\n');
  // 去掉与页面标题重复的首行（正文里常重复一遍 title）
  if (title) s = s.split('\n').filter((line) => line.trim() !== title).join('\n');
  // 导航行：用 | 或 · 串起一长串短词的，基本是菜单
  s = s.split('\n').filter((line) => {
    const parts = line.split(/[|｜·]/).map((x) => x.trim()).filter(Boolean);
    return !(parts.length >= 5 && parts.every((p) => p.length <= 10));
  }).join('\n');
  // 连续 8 行以上、且多数是 <li> 列表项的极短行（导航栏、页脚链接）整块丢掉。
  // 只认带「- 」前缀的列表项，避免把天气/行情这类本来就是短行的正文误删。
  {
    const isShort = (line) => {
      const t = line.replace(/^-\s*/, '').trim();
      return t === '' || (t.length <= 12 && !/[。，、；：！？,.!?;:]/.test(t) && !/\d{2,}/.test(t));
    };
    const dashy = (run) => run.filter((l) => /^-\s/.test(l.trim())).length / run.length >= 0.6;
    const keep = (run) => { if (run.length < 8 || !dashy(run)) kept.push(...run); };
    const lines = s.split('\n');
    const kept = [];
    let run = [];
    for (const line of lines) {
      if (!line.trim()) { keep(run); run = []; kept.push(''); continue; }
      if (isShort(line)) { run.push(line); continue; }
      keep(run);
      run = [];
      kept.push(line);
    }
    keep(run);
    s = kept.join('\n');
  }
  s = s.replace(/^(?:-\s*)?$/gm, '').replace(/\n{3,}/g, '\n\n');
  return { title, text: s.trim() };
}


module.exports = { ENTITIES, decodeEntities, stripTags, sniffCharset, decodeBuf, dropNoiseBlocks, pickMainHtml, htmlToText };
