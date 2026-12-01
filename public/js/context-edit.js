/**
 * 上下文编辑器（v1.18.1）
 *
 * 地址：/a/edit/s/<uuid> —— 就是把对话链接里的 chat 换成 edit。
 * 编辑时整条上下文是静止的：这里只渲染纯文本域，不挂流式、不跟随运行中的对话。
 * 支持删除消息、任意位置插入消息（user / assistant / system），不要求一问一答成对。
 */

import { h, toast } from './util.js';
import { allConversations } from './store.js';

const ROLES = [
  { id: 'user', name: '用户' },
  { id: 'assistant', name: '助手' },
  { id: 'system', name: '系统' },
];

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
  return out.length === msgs.length ? out : msgs;
}

function roleName(id) {
  return (ROLES.find((r) => r.id === id) || ROLES[0]).name;
}

/** 渲染整页编辑器，返回根节点 */
export function renderContextEditor(conv) {
  let items = linearize(conv).map((m) => ({
    id: m.id,
    role: m.role === 'system' ? 'system' : (m.role === 'assistant' ? 'assistant' : 'user'),
    content: String(m.content || ''),
    createdAt: m.createdAt || 0,
  }));

  const chatKey = encodeURIComponent(conv.uuid || conv.id);
  const root = h('div', { class: 'ctxedit' });
  const list = h('div', { class: 'ctxedit-list' });
  const countEl = h('span', { class: 'ctxedit-count' });

  const rerender = () => {
    list.replaceChildren();
    countEl.textContent = `${items.length} 条 · 用户 ${items.filter((i) => i.role === 'user').length} / 助手 ${items.filter((i) => i.role === 'assistant').length} / 系统 ${items.filter((i) => i.role === 'system').length}`;

    const insertBtn = (at) => h('button', {
      class: 'ctxedit-insert', type: 'button', title: '在这里插入一条消息',
      onclick: () => { items.splice(at, 0, { id: newId(), role: 'user', content: '', createdAt: 0 }); rerender(); },
    }, ['+ 插入']);

    if (!items.length) {
      list.append(h('div', { class: 'ctxedit-empty', text: '这条对话还没有消息。点下面的按钮添加第一条。' }));
    }

    items.forEach((m, i) => {
      const roleSel = h('select', { class: 'ctxedit-role' });
      for (const r of ROLES) {
        const o = h('option', { value: r.id, text: r.name });
        if (r.id === m.role) o.selected = true;
        roleSel.append(o);
      }
      roleSel.addEventListener('change', () => { m.role = roleSel.value; rerender(); });

      const ta = h('textarea', { class: 'ctxedit-text', rows: 1, placeholder: '内容为空的消息不会写进上下文' });
      ta.value = m.content;
      ta.addEventListener('input', () => {
        m.content = ta.value;
        ta.style.height = 'auto';
        ta.style.height = Math.min(ta.scrollHeight, 480) + 'px';
      });

      const del = h('button', {
        class: 'icon-btn ctxedit-del', type: 'button', title: '删除这条',
        onclick: () => { items.splice(i, 1); rerender(); },
      }, ['删除']);

      const card = h('div', { class: 'ctxedit-item', 'data-role': m.role }, [
        h('div', { class: 'ctxedit-head' }, [
          h('span', { class: 'ctxedit-badge', text: roleName(m.role) }),
          roleSel,
          h('span', { class: 'ctxedit-idx', text: '#' + (i + 1) }),
          del,
        ]),
        ta,
      ]);
      list.append(card, insertBtn(i + 1));
    });

    if (!items.length) list.append(insertBtn(0));

    // 让所有文本域先按内容撑开一次
    for (const ta of list.querySelectorAll('.ctxedit-text')) {
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 480) + 'px';
    }
  };

  const save = async (btn) => {
    const payload = items
      .map((m) => ({ id: m.id.startsWith('tmp') ? undefined : m.id, role: m.role, content: m.content.trim(), createdAt: m.createdAt || undefined }))
      .filter((m) => m.content.length > 0);
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '保存中…';
    try {
      const r = await fetch(`/api/conversations/${encodeURIComponent(conv.id)}/context`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: payload }),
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

  root.append(
    h('header', { class: 'ctxedit-head-bar' }, [
      h('a', { class: 'ctxedit-back', href: '/a/chat/s/' + chatKey, text: '← 返回对话' }),
      h('div', { class: 'ctxedit-title', text: conv.title || '未命名对话' }),
      h('div', { class: 'ctxedit-tools' }, [countEl, saveBtn]),
    ]),
    h('div', { class: 'ctxedit-body' }, [
      h('div', { class: 'ctxedit-hint', text: '这里改的是发给模型的完整上下文。可以删除不想要的消息、在任意位置插入新的，不要求一问一答成对。改完点保存。' }),
      list,
    ]),
  );

  rerender();
  return root;
}
