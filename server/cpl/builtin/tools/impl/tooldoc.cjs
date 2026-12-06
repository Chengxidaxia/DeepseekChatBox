'use strict';
/**
 * tool_doc：查单个工具的完整说明。
 *
 * 为什么要有它：为了让 tools 恒定、prompt 缓存不再失效，内置工具的 description
 * 已压到极简（能靠名字猜出用法的直接留空）。模型拿不准某个工具怎么用时，
 * 用这个工具把完整参数（类型 / 必填 / 枚举 / 默认值 / 需要的开关）取回来，
 * 不必猜、也不必让模型盲调一次试错。
 *
 * 覆盖两类工具：内置工具（裸名）与插件工具（ns__方法名，也接受 ns:方法名）。
 */
const { searchToolDefs } = require('../lib/toolindex.cjs');

module.exports = (ctx) => {
  const { definitions = [], cpl } = ctx;

  /** 模型侧分隔符：插件工具是 ns__id；用户/模型手写 ns:id 也认 */
  const SEP = '__';

  function pluginDefs() {
    try {
      return (cpl?.registry?.toolDefinitions?.() || []).filter((d) => d?.function?.name);
    } catch {
      return [];
    }
  }

  /** 内置 + 插件工具，按名字去重（注册表里也含内置工具，不能直接相加） */
  function allDefs() {
    const map = new Map();
    for (const d of definitions) if (d?.function?.name) map.set(d.function.name, d);
    for (const d of pluginDefs()) {
      const n = d?.function?.name;
      if (n && !map.has(n)) map.set(n, d);
    }
    return [...map.values()];
  }

  /** 这个工具属于哪个插件（内置工具的 plugin 是 cdcptools，不是裸名） */
  function ownerOf(name) {
    let hit = '';
    try {
      cpl?.registry?.tools?.forEach?.((e) => {
        if (hit || !e) return;
        if (e.def?.function?.name === name || e.id === name) hit = e.plugin || e.ns || '';
      });
    } catch { /* 注册表不可用就按名字推断 */ }
    if (!hit && name.includes(SEP)) hit = name.split(SEP)[0];
    return hit;
  }

  function typeOf(p) {
    if (!p) return 'any';
    if (p.type === 'array') return `array<${typeOf(p.items)}>`;
    if (Array.isArray(p.enum)) return `${p.type || 'string'} ∈ {${p.enum.join(' | ')}}`;
    return p.type || 'any';
  }

  function gate(d) {
    const m = d?.meta || {};
    const bits = [];
    if (m.cmd) bits.push('需在设置里开启「执行命令」');
    if (m.browser) bits.push('需在设置里开启「浏览器执行」');
    if (m.subagent) bits.push('需开启子智能体');
    if (m.web === 'search') bits.push('需开启联网搜索');
    if (m.web === 'fetch') bits.push('需开启网页抓取');
    return bits.length ? bits.join('；') : '';
  }

  function render(d) {
    const f = d.function;
    const props = f?.parameters?.properties || {};
    const req = f?.parameters?.required || [];
    const keys = Object.keys(props);
    const owner = ownerOf(f.name);
    const lines = [`${f.name}${owner ? '（所属插件：' + owner + '）' : ''}`];
    lines.push(f.description || '（无额外说明，按名字和下面的参数使用即可）');
    if (!keys.length) {
      lines.push('参数：无');
    } else {
      lines.push('参数：');
      for (const k of keys) {
        const p = props[k] || {};
        const bits = [typeOf(p), req.includes(k) ? '必填' : '可选'];
        if (p.default !== undefined) bits.push('默认 ' + JSON.stringify(p.default));
        const desc = p.description ? ' — ' + p.description : '';
        const items = p.type === 'array' && p.items?.description ? `（每项：${p.items.description}）` : '';
        lines.push(`- ${k}: ${bits.join('，')}${desc}${items}`);
      }
      if (f.parameters?.additionalProperties === false) lines.push('不接受未在 properties 里声明的参数。');
    }
    const g = gate(d);
    if (g) lines.push('开关：' + g);
    return lines.join('\n');
  }

  function brief(d) {
    const f = d.function;
    const first = String(f.description || '').split(/[。；\n]/)[0].trim();
    return `- ${f.name}${first ? ' — ' + first.slice(0, 50) : ''}`;
  }

  return {
    async tool_doc(args = {}) {
      const all = allDefs();
      if (!all.length) return { ok: false, text: '当前没有可用的工具定义。' };

      const raw = String(args.name || '').trim();
      const name = raw.includes(':') ? raw.replace(':', SEP) : raw;

      if (name) {
        const exact = all.find((d) => d.function.name === name);
        if (exact) {
          return {
            ok: true,
            text: render(exact),
            data: { name: exact.function.name, description: exact.function.description || '', parameters: exact.function.parameters || {} },
          };
        }
        // 模糊：忽略分隔符差异，双向包含
        const key = name.toLowerCase().replace(/[_\-\s:]/g, '');
        const loose = all.filter((d) => {
          const n = d.function.name.toLowerCase().replace(/[_\-\s:]/g, '');
          return key && (n.includes(key) || key.includes(n));
        });
        if (loose.length === 1) {
          return {
            ok: true,
            text: `（按「${raw}」匹配到 ${loose[0].function.name}）\n${render(loose[0])}`,
            data: { name: loose[0].function.name, matchedFrom: raw, parameters: loose[0].function.parameters || {} },
          };
        }
        if (loose.length > 1) {
          return {
            ok: false,
            text: `「${raw}」匹配到 ${loose.length} 个工具，请用完整名字：\n${loose.slice(0, 12).map(brief).join('\n')}`,
            data: { candidates: loose.map((d) => d.function.name) },
          };
        }
        return {
          ok: false,
          text: `没有名为「${raw}」的工具。可以用 q 按用途搜，或 list_pt 看插件工具。`,
        };
      }

      const q = String(args.q || '').trim().toLowerCase();
      if (q) {
        // 先用关键词索引（中文意图 → 工具名），再补一遍字面匹配
        const hits = [];
        const seen = new Set();
        for (const h of searchToolDefs(all, args.q, 20)) {
          // 2-gram 分词会沾出 0.x 分的噪声（「读文件」曾命中 qr_text:0.3），设绝对下限
          if (h?.def && h.score >= 2 && !seen.has(h.name)) { seen.add(h.name); hits.push(h.def); }
        }
        // 插件工具没有人工关键词表，只能靠描述；中文按 2-gram 命中任一即可
        const grams = [];
        for (let i = 0; i < q.length - 1; i++) {
          const g = q.slice(i, i + 2);
          if (/[\u4e00-\u9fa5]{2}/.test(g)) grams.push(g);
        }
        const rest = [];
        for (const d of all) {
          const f = d.function;
          if (seen.has(f.name)) continue;
          const desc = String(f.description || '').toLowerCase();
          let hit = 0;
          if (f.name.toLowerCase().includes(q)) hit += 3;
          if (desc.includes(q)) hit += 3;
          for (const g of grams) if (f.name.toLowerCase().includes(g) || desc.includes(g)) hit++;
          if (hit) rest.push({ d, hit });
        }
        rest.sort((a, b) => b.hit - a.hit);
        for (const r of rest) { seen.add(r.d.function.name); hits.push(r.d); }
        if (!hits.length) return { ok: false, text: `没有匹配「${args.q}」的工具（共 ${all.length} 个）。` };
        return {
          ok: true,
          text: `匹配 ${hits.length} 个工具（用 name 查完整说明）：\n${hits.slice(0, 20).map(brief).join('\n')}`,
          data: { names: hits.map((d) => d.function.name) },
        };
      }

      return {
        ok: false,
        text: `需要 name（工具名）或 q（关键词）。当前共有 ${all.length} 个工具，插件工具可先用 list_pt 查看。`,
      };
    },
  };
};
