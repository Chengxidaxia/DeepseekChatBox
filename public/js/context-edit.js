/**
 * 上下文编辑器（v1.18.3）
 *
 * 地址：/a/edit/s/<uuid> —— 就是把对话链接里的 chat 换成 edit。
 * 编辑时整条上下文是静止的：这里只渲染纯文本域，不挂流式、不跟随运行中的对话。
 * 支持删除消息、任意位置插入消息（user / assistant / system），不要求一问一答成对。
 *
 * v1.18.3 起把「系统提示词」也放进来了：它不在 messages 里，而是会话自己的设置，
 * 但它确实会作为第一条 system 消息发出去，所以列表最上面单独一张卡，改完一起保存。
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

/** 文本域跟着内容长高（上限 480px）。
 *  未挂载时 scrollHeight 是 0，这里兜一个最小高度，别把框压成一条线。 */
function autosize(ta) {
  ta.style.height = 'auto';
  const hgt = ta.scrollHeight || 0;
  ta.style.height = Math.min(Math.max(hgt, 38), 480) + 'px';
}

/** 渲染整页编辑器，返回根节点 */
export function renderContextEditor(conv) {
  let items = linearize(conv).map((m) => ({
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

  const rerender = () => {
    const keep = bodyEl ? bodyEl.scrollTop : 0;
    const wasBottom = bodyEl ? (bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 48) : true;

    list.replaceChildren();
    const sysCount = items.filter((i) => i.role === 'system').length;
    countEl.textContent = `${items.length} 条 · 用户 ${items.filter((i) => i.role === 'user').length} / 助手 ${items.filter((i) => i.role === 'assistant').length} / 系统 ${sysCount}`
      + ` · 系统提示词 ${sp.value && sp.value.trim() ? '已设置' : (sp.value === null ? '…' : '跟随默认')}`;

    const insertBtn = (at) => h('button', {
      class: 'ctxedit-insert', type: 'button', title: '在这里插入一条消息',
      onclick: () => { items.splice(at, 0, { id: newId(), role: 'user', content: '', createdAt: 0 }); rerender(); },
    }, ['+ 插入']);

    list.append(spBox);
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
      ta.addEventListener('input', () => { m.content = ta.value; autosize(ta); });

      const del = h('button', {
        class: 'icon-btn ctxedit-del', type: 'button', title: '删除这条',
        onclick: () => { items.splice(i, 1); rerender(); },
      }, ['删除']);

      list.append(h('div', { class: 'ctxedit-item ctxedit-msg', 'data-role': m.role }, [
        h('div', { class: 'ctxedit-head' }, [
          h('span', { class: 'ctxedit-badge', text: roleName(m.role) }),
          roleSel,
          h('span', { class: 'ctxedit-idx', text: '#' + (i + 1) }),
          del,
        ]),
        ta,
      ]), insertBtn(i + 1));
    });

    if (!items.length) list.append(insertBtn(0));

    // 文本域先按内容撑开，再决定滚动位置（不撑开的话 scrollHeight 偏小，滚不到真正底部）
    for (const ta of list.querySelectorAll('.ctxedit-text')) autosize(ta);

    if (bodyEl) {
      // 进入时一律落在底部（最近的消息）；之后只有原本就在底部才跟随，否则保持原位。
      // 首帧渲染时节点刚 append、还没进文档，scrollHeight 是 0，所以要等一帧再量。
      const jumpBottom = firstPaint || wasBottom;
      firstPaint = false;
      const apply = () => {
        if (!bodyEl) return;
        for (const ta of list.querySelectorAll('.ctxedit-text')) autosize(ta);
        bodyEl.scrollTop = jumpBottom ? bodyEl.scrollHeight : keep;
      };
      requestAnimationFrame(() => { apply(); setTimeout(apply, 32); });
    }
  };

  // 拉一次「生效的系统提示词 + 来源」，拿到后补进最上面那张卡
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
    rerender();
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
    h('div', { class: 'ctxedit-hint', text: '这里改的是发给模型的完整上下文：最上面是系统提示词，下面是按顺序发送的消息。可以删除不想要的消息、在任意位置插入新的，不要求一问一答成对。改完点保存。' }),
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
  rerender();
  void loadSystemPrompt();
  return root;
}
