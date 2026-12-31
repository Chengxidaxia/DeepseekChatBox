/**
 * 上下文编辑器（v1.18.3，v1.19.1 性能重写；分页制 + 对话组 + 全对话搜索）
 *
 * 地址：/a/edit/s/<uuid> —— 就是把对话链接里的 chat 换成 edit。
 * 编辑时整条上下文是静止的：这里只渲染纯文本域，不挂流式、不跟随运行中的对话。
 * 支持删除消息、任意位置插入消息（user / assistant / system），不要求一问一答成对。
 *
 * v1.18.3 起把「系统提示词」也放进来了：它不在 messages 里，而是会话自己的设置，
 * 但它确实会作为第一条 system 消息发出去，所以列表最上面单独一张卡，改完一起保存。
 *
 * 渲染：分页制 —— 按「对话组」切页（每条 user 开启新的一组，组内是它之后到下一条 user
 * 之前的所有消息；组绝不跨页拆开；每页最多 PAGE 条；单组超长时独占一页；默认最后一页）。
 * 页码写进网址 ?page=N（刷新 / 复制链接都能回到当前页）。items 始终持有全量数据，
 * 保存时照旧整份提交，分页不影响写回内容。
 * 搜索：在整个对话（跨所有页）里查找，回车 / Shift+回车切换命中，命中项自动翻到对应页并选中。
 * 编辑只作用于「当前选中的分支链」（linearize 按 selectedChildId 走），服务端只替换这条链，
 * 被放弃的其它分支原样保留。
 */

import { h, toast } from './util.js';
import { allConversations } from './store.js';

const ROLES = [
  { id: 'user', name: '用户' },
  { id: 'assistant', name: '助手' },
  { id: 'system', name: '系统' },
];

/** 每页条数上限（按对话组切页，组不拆开） */
const PAGE = 100;
const MIN_H = 38;
const MAX_H = 480;

let seq = 0;
const newId = () => 'tmp' + (++seq) + Date.now().toString(36).slice(-4);

/** /a/edit/s/<uuid> → 会话；不匹配返回 null */
export function convFromEditRoute() {
  const m = location.pathname.match(/^\/a\/edit\/s\/([^/]+)\/?$/);
  if (!m) return null;
  let key = m[1];
  try { key = decodeURIComponent(key); } catch {}
  return allConversations().find((c) => c.uuid === key || c.id === key) || null;
}

/** 按 selectedChildId 链把消息理成线性顺序；链不完整就退回数组顺序，绝不丢消息 */
function linearize(conv) {
  const msgs = Array.isArray(conv.messages) ? conv.messages.slice() : [];
  if (!msgs.length) return [];
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const out = [];
  const seen = new Set();
  let cur = conv.rootMessageId ? byId.get(conv.rootMessageId) : null;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.selectedChildId ? byId.get(cur.selectedChildId) : null;
  }
  return out.length ? out : msgs;
}

/**
 * 把线性消息按「对话组」切开（只影响展示与分页，不改动 items）：
 * 每条 user 消息开启新的一组，包含它之后、下一条 user 之前的所有消息；
 * 开头不是 user 的消息（如历史遗留的 system / assistant）单独成前置组。
 */
function buildGroups(items) {
  const groups = [];
  let cur = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!cur || it.role === 'user') {
      cur = { idx: groups.length + 1, start: i, end: i + 1, lead: false };
      groups.push(cur);
    } else {
      cur.end = i + 1;
    }
  }
  if (groups.length && items[0].role !== 'user') groups[0].lead = true;
  return groups;
}

/**
 * 按对话组切页：每页最多 PAGE 条，组绝不跨页拆开；
 * 单个组本身超过 PAGE 条时独占一页。
 */
function buildPages(items) {
  const pages = [];
  let cur = null;
  let count = 0;
  for (const g of buildGroups(items)) {
    const size = g.end - g.start;
    if (cur && count + size > PAGE) { pages.push(cur); cur = null; count = 0; }
    if (!cur) { cur = { start: g.start, end: g.end, groups: [] }; count = 0; }
    cur.groups.push(g);
    cur.end = g.end;
    count += size;
  }
  if (cur) pages.push(cur);
  return pages;
}

/** 某个全局下标落在第几页（1-based） */
function pageOfIndex(items, idx) {
  const ps = buildPages(items);
  for (let i = 0; i < ps.length; i++) if (idx < ps[i].end) return i + 1;
  return Math.max(1, ps.length);
}

/** 分组头部的预览文字：取组内第一条消息的开头 */
function groupPreview(items, g) {
  const first = items[g.start];
  const text = String(first && first.content || '').replace(/\s+/g, ' ').trim();
  if (!text) return g.lead ? '开头的非提问消息' : '（空）';
  return text.length > 48 ? text.slice(0, 48) + '…' : text;
}

function roleName(id) {
  return (ROLES.find((r) => r.id === id) || ROLES[0]).name;
}

/** 单个文本域跟着内容长高。只用于用户正在输入的那个框。 */
function autosize(ta) {
  ta.style.height = 'auto';
  const hgt = ta.scrollHeight || 0;
  ta.style.height = Math.min(Math.max(hgt, MIN_H), MAX_H) + 'px';
}

/**
 * 批量撑开一组文本域：先全部置 auto，再全部读 scrollHeight，最后统一写回。
 * 逐个 autosize 会在每条消息上触发两次强制布局（写→读→写），
 * 100 条就是 200 次 —— 这里把读写分开，整批只触发一次布局。
 */
function autosizeAll(rootEl) {
  const tas = rootEl.querySelectorAll('.ctxedit-text');
  const n = tas.length;
  if (!n) return;
  for (let i = 0; i < n; i++) tas[i].style.height = 'auto';
  const hs = new Array(n);
  for (let i = 0; i < n; i++) hs[i] = tas[i].scrollHeight || 0;
  for (let i = 0; i < n; i++) tas[i].style.height = Math.min(Math.max(hs[i], MIN_H), MAX_H) + 'px';
}

/** 渲染整页编辑器，返回根节点 */
export function renderContextEditor(conv) {
  const items = linearize(conv).map((m) => ({
    id: m.id,
    role: m.role === 'system' ? 'system' : (m.role === 'assistant' ? 'assistant' : 'user'),
    content: String(m.content || ''),
    createdAt: m.createdAt || 0,
  }));

  // 系统提示词：null = 还没拿到（此时保存不动它，避免用空值覆盖掉真实设置）
  const sp = { value: null, source: '', global: '', extra: '' };

  const chatKey = encodeURIComponent(conv.uuid || conv.id);
  const root = h('div', { class: 'ctxedit' });
  const list = h('div', { class: 'ctxedit-list' });
  const countEl = h('span', { class: 'ctxedit-count' });
  const spBox = h('div', { class: 'ctxedit-item ctxedit-sys', 'data-role': 'system' });
  let bodyEl = null;
  let firstPaint = true;
  // 1-based：默认打开最后一页；网址带 ?page=N 时打开指定页（越界、非整数自动夹回范围）
  const urlPage = Number(new URLSearchParams(location.search).get('page'));
  let page = Number.isInteger(urlPage) && urlPage >= 1 ? urlPage : Math.max(1, buildPages(items).length);

  const pageCount = () => Math.max(1, buildPages(items).length);
  const clampPage = () => { page = Math.min(pageCount(), Math.max(1, page)); };

  /** 页码写进网址（?page=N）：刷新、复制链接都能回到同一页 */
  const syncPageUrl = () => {
    try {
      const u = new URL(location.href);
      u.searchParams.set('page', String(page));
      if (u.href === location.href) return;
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch { /* file:// 等环境忽略 */ }
  };

  /* ---------- 全对话搜索（跨所有页） ---------- */
  const find = { q: '', hits: [], idx: -1 };
  const findInput = h('input', {
    class: 'ctxedit-find-input', type: 'search', placeholder: '在整个对话中搜索',
    'aria-label': '在整个对话中搜索', autocomplete: 'off', spellcheck: 'false',
  });
  const findCount = h('span', { class: 'ctxedit-find-count' });
  const findPrev = h('button', { class: 'ctxedit-find-btn', type: 'button', title: '上一个（Shift+Enter）', text: '‹' });
  const findNext = h('button', { class: 'ctxedit-find-btn', type: 'button', title: '下一个（Enter）', text: '›' });
  findPrev.disabled = true;
  findNext.disabled = true;

  const collectHits = (q) => {
    const needle = String(q || '').trim().toLowerCase();
    if (!needle) return [];
    const hits = [];
    for (let gi = 0; gi < items.length; gi++) {
      const at = String(items[gi].content || '').toLowerCase().indexOf(needle);
      if (at >= 0) hits.push({ gi, at, len: needle.length });
    }
    return hits;
  };

  const updateFindCount = () => {
    const n = find.hits.length;
    if (!find.q.trim()) {
      findCount.textContent = '';
    } else {
      findCount.textContent = n ? `${find.idx >= 0 ? find.idx + 1 : '-'} / ${n}` : '无匹配';
    }
    findPrev.disabled = findNext.disabled = n === 0;
  };

  /** 内容被增删改后，按现有查询重算命中（不跳转） */
  const refreshFind = () => {
    find.hits = collectHits(find.q);
    if (find.idx >= find.hits.length) find.idx = find.hits.length - 1;
    updateFindCount();
  };

  /** 定位到当前页里命中的文本域并选中匹配文本 */
  const focusHit = (hit) => {
    const ta = list.querySelector(`.ctxedit-msg[data-gi="${hit.gi}"] textarea`);
    if (!ta) return;
    ta.focus({ preventScroll: true });
    try { ta.setSelectionRange(hit.at, hit.at + hit.len); } catch { /* ignore */ }
    (ta.closest('.ctxedit-item') || ta).scrollIntoView({ block: 'center' });
  };

  const jumpToHit = (i) => {
    const n = find.hits.length;
    if (!n) return;
    find.idx = ((i % n) + n) % n;
    updateFindCount();
    const hit = find.hits[find.idx];
    const targetPage = pageOfIndex(items, hit.gi);
    if (targetPage !== page) {
      page = targetPage;
      rerender({ scroll: 'hit', focusIdx: hit.gi, selAt: hit.at, selLen: hit.len });
    } else {
      focusHit(hit);
    }
  };

  findInput.addEventListener('input', () => {
    find.q = findInput.value;
    find.idx = -1;
    find.hits = collectHits(find.q);
    updateFindCount();
    if (!find.hits.length) return;
    // 优先从当前页往后找第一条，找不到再回到第一条
    const ps = buildPages(items);
    const start = (ps[page - 1] || { start: 0 }).start;
    let k = find.hits.findIndex((x) => x.gi >= start);
    if (k < 0) k = 0;
    jumpToHit(k);
  });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (find.hits.length) jumpToHit(find.idx + (e.shiftKey ? -1 : 1));
    } else if (e.key === 'Escape') {
      findInput.value = '';
      find.q = '';
      find.idx = -1;
      find.hits = [];
      updateFindCount();
      findInput.blur();
    }
  });
  findPrev.addEventListener('click', () => jumpToHit(find.idx - 1));
  findNext.addEventListener('click', () => jumpToHit(find.idx + 1));
  const findBox = h('div', { class: 'ctxedit-find' }, [findInput, findCount, findPrev, findNext]);

  const renderSp = () => {
    spBox.replaceChildren();
    const known = sp.value !== null;
    const srcName = !known ? '载入中…'
      : sp.source === 'conv' ? '本会话'
        : sp.source === 'group' ? '分组'
          : '全局';
    const ta = h('textarea', {
      class: 'ctxedit-text', rows: 1,
      placeholder: sp.global ? '留空 = 跟随全局设置' : '留空 = 不发送系统提示词',
    });
    ta.value = known ? sp.value : '';
    ta.disabled = !known;
    ta.addEventListener('input', () => { sp.value = ta.value; autosize(ta); });

    spBox.append(
      h('div', { class: 'ctxedit-head' }, [
        h('span', { class: 'ctxedit-badge', text: '系统提示词' }),
        h('span', { class: 'ctxedit-idx', text: '来源：' + srcName }),
        h('span', { class: 'ctxedit-idx', text: '作为第 1 条 system 消息发送' }),
      ]),
      ta,
    );
    if (known && sp.extra) {
      spBox.append(h('div', {
        class: 'ctxedit-note',
        text: '联网时还会自动追加一段说明（由开关决定，不可编辑）：' + sp.extra,
      }));
    }
    if (known && sp.source !== 'conv' && sp.global && sp.value === sp.global) {
      spBox.append(h('div', {
        class: 'ctxedit-note',
        text: '当前跟随全局。在这里改动会转为「本会话专用」，清空后恢复跟随。',
      }));
    }
    requestAnimationFrame(() => autosize(ta));
  };

  const updateCount = () => {
    let u = 0; let a = 0; let s = 0;
    for (const i of items) {
      if (i.role === 'user') u++;
      else if (i.role === 'assistant') a++;
      else s++;
    }
    const spState = sp.value === null ? '…' : (sp.value && sp.value.trim() ? '已设置' : '跟随默认');
    const pg = items.length ? `第 ${page}/${pageCount()} 页 · ` : '';
    countEl.textContent = `${items.length} 条 / ${buildGroups(items).length} 组 · ${pg}用户 ${u} / 助手 ${a} / 系统 ${s} · 系统提示词 ${spState}`;
  };

  /** 跳页：只换当前页的 DOM，全量 items 不动 */
  const goPage = (p) => {
    const n = Math.min(pageCount(), Math.max(1, p));
    if (n === page) return;
    page = n;
    rerender({ scroll: 'top' });
  };

  /** 分页条：上一页 / 第 X / N 页 / 下一页 + 跳页下拉 */
  const pager = () => {
    const n = pageCount();
    const total = items.length;
    const groups = buildGroups(items).length;
    const prev = h('button', {
      class: 'ctxedit-pgbtn', type: 'button', text: '‹ 上一页',
      onclick: () => goPage(page - 1),
    });
    prev.disabled = page <= 1;
    const next = h('button', {
      class: 'ctxedit-pgbtn', type: 'button', text: '下一页 ›',
      onclick: () => goPage(page + 1),
    });
    next.disabled = page >= n;
    const sel = h('select', { class: 'ctxedit-pgsel', title: '跳到指定页' });
    for (let i = 1; i <= n; i++) {
      const o = h('option', { value: String(i), text: `第 ${i} 页` });
      if (i === page) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener('change', () => goPage(Number(sel.value) || 1));
    return h('div', { class: 'ctxedit-pager' }, [
      prev,
      h('span', { class: 'ctxedit-pginfo', text: `第 ${page} / ${n} 页 · 共 ${total} 条 / ${groups} 组（每页最多 ${PAGE} 条，按对话组切页）` }),
      next,
      sel,
    ]);
  };

  /**
   * 只渲染当前页（按对话组切页，最多 PAGE 条）。
   * opts.scroll: 'top' 翻页到顶 | 'bottom' 落底 | 'keep' 保持位置 | 'hit' 滚到搜索命中那条
   * opts.focusIdx / opts.selAt / opts.selLen：命中条目的全局下标与文本选区
   */
  const rerender = (opts = {}) => {
    clampPage();
    syncPageUrl();
    const total = items.length;
    const pgs = buildPages(items);
    const pg = pgs[page - 1] || { groups: [] };

    list.replaceChildren();
    updateCount();
    list.append(spBox);

    if (!total) {
      list.append(h('div', { class: 'ctxedit-empty', text: '这条对话还没有消息。点下面的按钮添加第一条。' }));
      list.append(h('button', {
        class: 'ctxedit-insert', type: 'button', title: '在这里插入一条消息',
        onclick: () => {
          items.splice(0, 0, { id: newId(), role: 'user', content: '', createdAt: 0 });
          refreshFind();
          page = 1;
          rerender({ scroll: 'hit', focusIdx: 0 });
        },
      }, ['+ 插入']));
      return;
    }

    list.append(pager());
    const frag = document.createDocumentFragment();
    for (const g of pg.groups) {
      const size = g.end - g.start;
      const box = h('div', { class: 'ctxedit-group', 'data-group': String(g.idx) }, [
        h('div', { class: 'ctxedit-group-head' }, [
          h('span', { class: 'ctxedit-group-title', text: g.lead ? '前置消息' : `对话组 #${g.idx}` }),
          h('span', { class: 'ctxedit-group-preview', text: groupPreview(items, g) }),
          h('span', { class: 'ctxedit-group-meta', text: `${size} 条` }),
        ]),
      ]);

      for (let k = g.start; k < g.end; k++) {
        const m = items[k];
        const gi = k;   // 全局索引，splice 用

        const badge = h('span', { class: 'ctxedit-badge', text: roleName(m.role) });
        const roleSel = h('select', { class: 'ctxedit-role' });
        for (const r of ROLES) {
          const o = h('option', { value: r.id, text: r.name });
          if (r.id === m.role) o.selected = true;
          roleSel.append(o);
        }
        const item = h('div', { class: 'ctxedit-item ctxedit-msg', 'data-role': m.role, 'data-gi': String(gi) });
        // 改角色可能改变对话组边界（user 开启新组）→ 重排当前页
        roleSel.addEventListener('change', () => {
          m.role = roleSel.value;
          rerender({ scroll: 'keep' });
        });

        const ta = h('textarea', { class: 'ctxedit-text', rows: 1, placeholder: '内容为空的消息不会写进上下文' });
        ta.value = m.content;
        ta.addEventListener('input', () => { m.content = ta.value; autosize(ta); if (find.q) refreshFind(); });

        const del = h('button', {
          class: 'icon-btn ctxedit-del', type: 'button', title: '删除这条',
          onclick: () => {
            items.splice(gi, 1);
            refreshFind();
            rerender();
          },
        }, ['删除']);

        item.append(
          h('div', { class: 'ctxedit-head' }, [
            badge,
            roleSel,
            h('span', { class: 'ctxedit-idx', text: '#' + (gi + 1) }),
            del,
          ]),
          ta,
        );
        box.append(item);
        box.append(h('button', {
          class: 'ctxedit-insert', type: 'button', title: '在这里插入一条消息',
          onclick: () => {
            const at = gi + 1;
            items.splice(at, 0, { id: newId(), role: 'user', content: '', createdAt: 0 });
            refreshFind();
            page = pageOfIndex(items, at);    // 跳到新条目所在页
            rerender({ scroll: 'hit', focusIdx: at });
          },
        }, ['+ 插入']));
      }
      frag.append(box);
    }
    list.append(frag);
    list.append(pager());

    // 撑开高度 + 滚动。节点刚 append 时若还没进文档，scrollHeight 会是 0，
    // 所以延一帧再做一次兜底（只针对当前页 ~100 条，成本可忽略）。
    const apply = () => {
      if (!bodyEl) return;
      autosizeAll(list);
      if (opts.scroll === 'top') bodyEl.scrollTop = 0;
      else if (opts.scroll === 'hit') {
        const idx = opts.focusIdx ?? -1;
        const ta = idx >= 0 ? list.querySelector(`.ctxedit-msg[data-gi="${idx}"] textarea`) : null;
        if (ta) {
          ta.focus({ preventScroll: true });
          if (opts.selAt != null) {
            try { ta.setSelectionRange(opts.selAt, opts.selAt + (opts.selLen || 0)); } catch { /* ignore */ }
          }
          (ta.closest('.ctxedit-item') || ta).scrollIntoView({ block: 'center' });
        }
      } else if (firstPaint) {
        bodyEl.scrollTop = page >= pageCount() ? bodyEl.scrollHeight : 0;
      } else if (opts.scroll === 'bottom') {
        bodyEl.scrollTop = bodyEl.scrollHeight;
      }
    };
    firstPaint = false;
    requestAnimationFrame(apply);
    setTimeout(apply, 32);
  };

  // 拉一次「生效的系统提示词 + 来源」，拿到后只补最上面那张卡，不重建列表
  const loadSystemPrompt = async () => {
    try {
      const r = await fetch(`/api/conversations/${encodeURIComponent(conv.id)}/context`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (!j || !j.ok) throw new Error(j && j.error || '读取失败');
      sp.value = String(j.systemPrompt || '');
      sp.source = String(j.source || 'global');
      sp.global = String(j.globalSystemPrompt || '');
      sp.extra = String(j.systemPromptExtra || '');
    } catch (e) {
      sp.value = '';
      sp.source = '';
    }
    renderSp();
    updateCount();
  };

  const save = async (btn) => {
    const payload = items
      .map((m) => ({ id: m.id.startsWith('tmp') ? undefined : m.id, role: m.role, content: m.content.trim(), createdAt: m.createdAt || undefined }))
      .filter((m) => m.content.length > 0);
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '保存中…';
    try {
      const body = { messages: payload };
      if (sp.value !== null) body.systemPrompt = sp.value;   // null = 没读到，别覆盖
      const r = await fetch(`/api/conversations/${encodeURIComponent(conv.id)}/context`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
      // 回到对应对话（不用前端内存那份旧的，整页重新拉）
      location.replace('/a/chat/s/' + chatKey);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = old;
      toast('保存失败：' + e.message);
    }
  };

  const saveBtn = h('button', { class: 'btn primary', type: 'button', text: '保存', onclick: (e) => save(e.currentTarget) });

  bodyEl = h('div', { class: 'ctxedit-body' }, [
    h('div', { class: 'ctxedit-hint', text: '这里改的是发给模型的完整上下文：最上面是系统提示词，下面是按顺序发送的消息（按对话组切页显示，组不拆开、每页最多 100 条，页码在网址的 ?page= 里，翻页只换显示内容，不影响保存）。右上角可在整个对话中搜索。可以删除不想要的消息、在任意位置插入新的，不要求一问一答成对。改完点保存；被放弃的其它分支不会被改动。' }),
    list,
  ]);

  root.append(
    h('header', { class: 'ctxedit-head-bar' }, [
      h('a', { class: 'ctxedit-back', href: '/a/chat/s/' + chatKey, text: '← 返回对话' }),
      h('div', { class: 'ctxedit-title', text: conv.title || '未命名对话' }),
      h('div', { class: 'ctxedit-tools' }, [findBox, countEl, saveBtn]),
    ]),
    bodyEl,
  );

  renderSp();
  rerender({ scroll: 'bottom' });
  void loadSystemPrompt();
  return root;
}
