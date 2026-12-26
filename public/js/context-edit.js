/**
 * 上下文编辑器（v1.18.3，v1.19.1 性能重写；分页制）
 *
 * 地址：/a/edit/s/<uuid> —— 就是把对话链接里的 chat 换成 edit。
 * 编辑时整条上下文是静止的：这里只渲染纯文本域，不挂流式、不跟随运行中的对话。
 * 支持删除消息、任意位置插入消息（user / assistant / system），不要求一问一答成对。
 *
 * v1.18.3 起把「系统提示词」也放进来了：它不在 messages 里，而是会话自己的设置，
 * 但它确实会作为第一条 system 消息发出去，所以列表最上面单独一张卡，改完一起保存。
 *
 * 渲染：分页制 —— 每页 PAGE 条，只把当前页放进 DOM（默认打开最后一页），
 * 顶部/底部都有分页条（上一页 / 下一页 / 页码跳转）。items 始终持有全量数据，
 * 保存时照旧整份提交，分页不影响写回内容。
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

/** 每页条数 */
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
  let page = Math.max(1, Math.ceil(items.length / PAGE));   // 1-based：默认打开最后一页

  const pageCount = () => Math.max(1, Math.ceil(items.length / PAGE));
  const clampPage = () => { page = Math.min(pageCount(), Math.max(1, page)); };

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
    countEl.textContent = `${items.length} 条 · ${pg}用户 ${u} / 助手 ${a} / 系统 ${s} · 系统提示词 ${spState}`;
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
      h('span', { class: 'ctxedit-pginfo', text: `第 ${page} / ${n} 页 · 共 ${total} 条（每页 ${PAGE} 条）` }),
      next,
      sel,
    ]);
  };

  /**
   * 只渲染当前页（最多 PAGE 条）。
   * opts.scroll: 'top' 翻页到顶 | 'bottom' 首屏落底 | 'focus' 滚到新插入的那条
   */
  const rerender = (opts = {}) => {
    clampPage();
    const total = items.length;
    const start = (page - 1) * PAGE;
    const end = Math.min(total, start + PAGE);

    list.replaceChildren();
    updateCount();
    list.append(spBox);

    if (!total) {
      list.append(h('div', { class: 'ctxedit-empty', text: '这条对话还没有消息。点下面的按钮添加第一条。' }));
      list.append(h('button', {
        class: 'ctxedit-insert', type: 'button', title: '在这里插入一条消息',
        onclick: () => {
          items.splice(0, 0, { id: newId(), role: 'user', content: '', createdAt: 0 });
          page = 1;
          rerender({ scroll: 'focus', focusIdx: 0 });
        },
      }, ['+ 插入']));
      return;
    }

    list.append(pager());
    const frag = document.createDocumentFragment();
    for (let k = start; k < end; k++) {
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
      // 改角色只需改这张卡的属性与标签，不重建整份列表
      roleSel.addEventListener('change', () => {
        m.role = roleSel.value;
        item.setAttribute('data-role', m.role);
        badge.textContent = roleName(m.role);
        updateCount();
      });

      const ta = h('textarea', { class: 'ctxedit-text', rows: 1, placeholder: '内容为空的消息不会写进上下文' });
      ta.value = m.content;
      ta.addEventListener('input', () => { m.content = ta.value; autosize(ta); });

      const del = h('button', {
        class: 'icon-btn ctxedit-del', type: 'button', title: '删除这条',
        onclick: () => {
          items.splice(gi, 1);
          // 本页删空且不是第一页 → 退到上一页
          if (start >= items.length && page > 1) page--;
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
      frag.append(item);
      frag.append(h('button', {
        class: 'ctxedit-insert', type: 'button', title: '在这里插入一条消息',
        onclick: () => {
          const at = gi + 1;
          items.splice(at, 0, { id: newId(), role: 'user', content: '', createdAt: 0 });
          page = Math.floor(at / PAGE) + 1;    // 跳到新条目所在页
          rerender({ scroll: 'focus', focusIdx: at });
        },
      }, ['+ 插入']));
    }
    list.append(frag);
    list.append(pager());

    // 撑开高度 + 滚动。节点刚 append 时若还没进文档，scrollHeight 会是 0，
    // 所以延一帧再做一次兜底（只针对当前页 ~100 条，成本可忽略）。
    const apply = () => {
      if (!bodyEl) return;
      autosizeAll(list);
      if (opts.scroll === 'top') bodyEl.scrollTop = 0;
      else if (opts.scroll === 'focus') {
        const idx = opts.focusIdx ?? -1;
        const el = idx >= 0 ? list.querySelector(`.ctxedit-msg[data-gi="${idx}"] textarea`) : null;
        if (el) {
          el.focus({ preventScroll: true });
          el.scrollIntoView({ block: 'center' });
        }
      } else if (firstPaint || opts.scroll === 'bottom') bodyEl.scrollTop = bodyEl.scrollHeight;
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
    h('div', { class: 'ctxedit-hint', text: '这里改的是发给模型的完整上下文：最上面是系统提示词，下面是按顺序发送的消息（按页显示，每页 100 条，翻页只换显示内容，不影响保存）。可以删除不想要的消息、在任意位置插入新的，不要求一问一答成对。改完点保存；被放弃的其它分支不会被改动。' }),
    list,
  ]);

  root.append(
    h('header', { class: 'ctxedit-head-bar' }, [
      h('a', { class: 'ctxedit-back', href: '/a/chat/s/' + chatKey, text: '← 返回对话' }),
      h('div', { class: 'ctxedit-title', text: conv.title || '未命名对话' }),
      h('div', { class: 'ctxedit-tools' }, [countEl, saveBtn]),
    ]),
    bodyEl,
  );

  renderSp();
  rerender({ scroll: 'bottom' });
  void loadSystemPrompt();
  return root;
}
