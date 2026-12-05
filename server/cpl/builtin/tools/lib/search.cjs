/* 内置工具库：search（由 tools/index.cjs 组合，不属于插件 API） */
'use strict';

const { fetchDoc } = require('./net.cjs');
const { stripTags, decodeEntities } = require('./html.cjs');

function xmlValue(xml, tag) {
  const m = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>').exec(xml);
  if (!m) return '';
  const raw = m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');
  return stripTags(raw);
}

/** RSS 的 pubDate 转成 YYYY-MM-DD，省 token 也好判断新旧。
 *  Bing 中文站返回的是「周日, 23 11月 2026 00:53:00 GMT」，new Date() 解不了，得手拆。
 */
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function shortDate(s) {
  if (!s) return '';
  const str = String(s).trim();
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(str);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  // 中文格式：周日, 22 11月 2026 21:32:00 GMT
  const zh = /(\d{1,2})\s+(\d{1,2})\s*月\s*(\d{4})/.exec(str);
  if (zh) return `${zh[3]}-${zh[2].padStart(2, '0')}-${zh[1].padStart(2, '0')}`;
  const m = /,\s*(\d{1,2})\s+([A-Za-z]{3,})\s+(\d{4})/.exec(str);
  if (m) {
    const day = Number(m[1]);
    const mon = /^\d+$/.test(m[2]) ? Number(m[2]) : (MONTHS[m[2].slice(0, 3).toLowerCase()] || 0);
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
      return `${m[3]}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  return str.slice(0, 20);
}

/* ------------------------------ 搜索引擎 ------------------------------ */

async function searchBingRss(query, count) {
  const url = 'https://cn.bing.com/search?format=rss&setlang=zh-CN&cc=CN&count=' + count + '&q=' + encodeURIComponent(query);
  const doc = await fetchDoc(url, { timeout: 12000, maxBytes: 1024 * 1024 });
  const items = [...doc.text.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  return items.map((it) => ({
    title: xmlValue(it, 'title'),
    url: xmlValue(it, 'link'),
    snippet: xmlValue(it, 'description').slice(0, 320),
    date: shortDate(xmlValue(it, 'pubDate')),
    engine: 'bing',
  })).filter((r) => r.title && /^https?:\/\//i.test(r.url));
}

async function searchBingHtml(query, count) {
  const url = 'https://cn.bing.com/search?count=' + count + '&q=' + encodeURIComponent(query);
  const doc = await fetchDoc(url, { timeout: 12000, maxBytes: 2 * 1024 * 1024 });
  const out = [];
  for (const m of doc.text.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/g)) {
    const block = m[0];
    const a = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const cap = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    out.push({
      title: stripTags(a[2]),
      url: decodeEntities(a[1]),
      snippet: cap ? stripTags(cap[1]).slice(0, 320) : '',
      engine: 'bing',
    });
  }
  return out.filter((r) => r.title && /^https?:\/\//i.test(r.url));
}

async function search360(query, count) {
  const url = 'https://www.so.com/s?q=' + encodeURIComponent(query) + '&pn=1';
  const doc = await fetchDoc(url, { timeout: 12000, maxBytes: 2 * 1024 * 1024 });
  const out = [];
  for (const m of doc.text.matchAll(/<li class="res-list[\s\S]*?<\/li>/g)) {
    const block = m[0];
    const a = /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const desc = /<p class="res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) || /<div class="res-comm-con[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    out.push({
      title: stripTags(a[2]),
      url: decodeEntities(a[1]),
      snippet: desc ? stripTags(desc[1]).slice(0, 320) : '',
      engine: '360',
    });
  }
  return out.filter((r) => r.title && /^https?:\/\//i.test(r.url));
}


module.exports = { xmlValue, MONTHS, shortDate, searchBingRss, searchBingHtml, search360 };
