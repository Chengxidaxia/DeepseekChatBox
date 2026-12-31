/* DeepSeek Chatbox —— 主流程 */
import { $, $$, h, uid, uuid, escapeHtml, formatBytes, formatTime, copyText, toast, compressImage, readAsText, download, debounce, estimateTokens } from './util.js';
import {
  settings, ui, meta as storeMeta, saveSettings, saveUI, allConversations, getConversation,
  createConversation, updateConversation, deleteConversation, saveConversations, groupConversations,
  searchConversations, initStore, hasApiKey, uploadAttachment, attachmentUrl, flushNow,
  allGroups, getGroup, createGroup, updateGroup, deleteGroup, moveConversationToGroup,
  effectiveSettings, capabilitySettings, hasCustomScope, isPeakNow, isPeakAt,
  exportAllData, refreshConversation, pushConversation, isOfflineMode,
} from './store.js';
import { setLang, applyStatic, t, getLang } from './i18n.js';
import { welcomeSamples } from './prompts.js';
import { renderMarkdown, hydrateMermaid, toPlainText, resetMermaidTheme } from './markdown.js';
import {
  cachedModels, modelInfo, supportsVision, listModels, getBalance, uploadFile,
  synthesize, transcribe, buildReminder, callTool,
} from './api.js';
import { startChat, attachChat, abortChat, statusChat, measureChat } from './chat-client.js';
import { openSettings, isSettingsRoute, mountSettingsStandalone } from './settings.js';
import { isCplRoute, mountCplStandalone } from './cpl-page.js';
import { openScopeSettings } from './scope.js';
import { appPrompt, appConfirm } from './dialog.js';
import { normalizeConv, visibleMessages, chainTail, messageVersions, appendBranch, selectVersion, cutAfter } from './branches.js';
import {
  BRAND_FULL, BRAND_SHORT, wordmarkSrc, whaleSrc, faviconIco, faviconSvg, appleTouchIcon,
} from './brand.js';
import { loadPluginUi, panelNodes } from './plugin-ui.js';
import { convFromEditRoute, renderContextEditor } from './context-edit.js';

const state = {
  currentId: null,
  streaming: false,    // 仅在读流时为 true（光标 / 徽标）
  busy: false,         // 整个 runStream 生命周期：含工具执行；按钮形态与发送守卫只看它
  stopped: false,      // 用户点了停止：工具轮/工具执行循环据此尽早退出
  followBottom: true,  // 是否跟随输出滚动：用户手动上翻时置 false
  renderConvId: null,  // 当前渲染窗口属于哪个会话
  chatPage: 0,         // 对话页分页：0 = 跟随最后一页；>0 = 固定在第 N 页（与网址 ?page= 同步）
  chatScroll: null,    // 下一次 renderChat 后的滚动意图：'top' | null
  controller: null,
  attachments: [],
  models: cachedModels(),
  audio: null,
  recording: null,
  searchQuery: '',
  menu: null,
  menuOnClose: null,
  menuAnchor: null,   // 当前菜单的锚点，用来判断「再点一次同一个按钮 = 收起」
  selection: null,   // Set<convId>：非 null 即处于多选态
  draftToggles: {},  // 欢迎页（尚无会话）时发送框按钮的草稿，首次发言建会话时带入
};

/**
 * 正在跑的 run：convId → { convId, runId, handle, ctx, detached, poll }
 *
 * 为什么需要它：对话循环在服务端跑，断掉 SSE 并不会中止生成。
 * 切会话时只把视图解绑（detached = true，断本地连接），run 留在服务端继续；
 * 切回来再 attachChat 重新挂上。state.busy 只表示「当前这条会话在生成」。
 */
const runsByConv = new Map();


/** 当前会话的生效设置（全局 ← 分组 ← 会话） */
function eff() {
  const conv = currentConversation();
  return effectiveSettings(conv, conv ? null : state.draftToggles);
}

/** 发送框按钮 = 会话层：只改当前会话（或欢迎页草稿），不动全局能力层 */
function setEffective(key, value) {
  const conv = currentConversation();
  if (conv) {
    const next = { ...(conv.settings || {}), [key]: value };
    conv.settings = next;
    updateConversation(conv.id, { settings: next });
  } else {
    state.draftToggles = { ...state.draftToggles, [key]: value };
  }
  updateComposerState();
  renderChat();
}

const els = {
  app: $('#app'),
  sidebar: $('#sidebar'),
  chatList: $('#chatList'),
  chatView: $('#chatView'),
  viewInner: $('#viewInner'),
  prompt: $('#prompt'),
  promptMirror: $('#promptMirror'),
  spectrum: $('#spectrum'),
  searchPanel: $('#searchPanel'),
  shell: $('#inputShell'),
  tray: $('#attachTray'),
  send: $('#btnSend'),
  think: $('#btnThink'),
  search: $('#btnSearch'),
  effort: $('#btnEffort'),
  tools: $('#btnTools'),
  effortLabel: $('#effortLabel'),
  modelName: $('#modelName'),
  topbarTitle: $('#topbarTitle'),
  foot: $('#composerFoot'),
  fileInput: $('#fileInput'),
  mockBadge: $('#mockBadge'),
  streamBadge: $('#streamBadge'),
  keyHint: $('#keyHint'),
  balanceHint: $('#balanceHint'),
  searchWrap: $('#searchWrap'),
  chatSearchInput: $('#chatSearchInput'),
  scrim: $('#scrim'),
  mic: $('#btnMic'),
  selectHead: $('#selectHead'),
  selectCount: $('#selectCount'),
  bulkBar: $('#bulkBar'),
  bulkAll: $('#bulkAllBox'),
  bulkTotal: $('#bulkTotal'),
  bulkPin: $('#btnBulkPin'),
  bulkDelete: $('#btnBulkDelete'),
  bulkExportBtn: $('#btnBulkExport'),
  newChatBtn: $('#btnNewChat'),
  btnFindChat: $('#btnFindChat'),
  chatFind: $('#chatFind'),
  chatFindInput: $('#chatFindInput'),
  chatFindCount: $('#chatFindCount'),
  chatFindPrev: $('#chatFindPrev'),
  chatFindNext: $('#chatFindNext'),
  chatFindClose: $('#chatFindClose'),
};

/* ------------------------------ 主题 / 语言 ------------------------------ */
function systemDark() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}
function applyTheme() {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && systemDark());
  document.body.dataset.theme = dark ? 'dark' : 'light';
  $('#hljs-light').disabled = dark;
  $('#hljs-dark').disabled = !dark;
  $('#btnTheme').innerHTML = `<svg class="icon"><use href="#${dark ? 'i-sun' : 'i-moon'}"/></svg>`;
  resetMermaidTheme();
  // 重绘 Mermaid（主题变了要重新渲染）
  $$('.mermaid-wrap[data-rendered]').forEach((n) => {
    delete n.dataset.rendered;
  });
  hydrateMermaid(els.viewInner);
}
function applyLang() {
  setLang(settings.lang);
  applyStatic();
  els.prompt.placeholder = t('placeholder');
  els.chatSearchInput.placeholder = t('searchPlaceholder');
  $('#btnTheme').title = t('theme');
  renderSidebar();
  renderChat();
  updateComposerState();
}

/* ------------------------------ 侧栏 ------------------------------ */
function convTitle(c) {
  if (c.title && c.title.trim()) return c.title.trim();
  // 回退标题取「当前选中分支链」的第一条用户消息，别拿被切走的旧分支
  const first = visibleMessages(c).find((m) => m.role === 'user' && m.content);
  if (first) return toPlainText(first.content).slice(0, 34) || '新对话';
  return '新对话';
}

function renderSidebar() {
  const list = state.searchQuery ? searchConversations(state.searchQuery) : allConversations();
  els.chatList.replaceChildren();
  syncTopbarTitle(currentConversation());
  syncSelectionUI(list);

  const groups = allGroups();
  const collapsed = new Set(ui.collapsedGroups || []);
  const inAnyGroup = new Set();

  for (const g of groups) {
    const items = list.filter((c) => c.groupId === g.id);
    items.forEach((c) => inAnyGroup.add(c.id));
    if (state.searchQuery && !items.length) continue;
    els.chatList.append(groupSection(g, items, collapsed.has(g.id)));
  }

  const rest = list.filter((c) => !inAnyGroup.has(c.id));
  if (!rest.length && !groups.length) {
    els.chatList.append(h('div', { class: 'sidebar-empty', text: state.searchQuery ? t('noMatch') : t('emptyChats') }));
    return;
  }

  const label = (k) => (k === '__pinned' ? t('pinned') : k === '__today' ? t('today') : k === '__week' ? t('week') : k === '__month' ? t('month') : k.replace('-', '年') + '月');
  for (const g of groupConversations(rest)) {
    const wrap = h('div', { class: 'chat-group' });
    const title = h('div', { class: 'chat-group-title' }, [
      h('span', { class: 'name', text: label(g.key) }),
    ]);
    // 官方分组行右侧有「多选」按钮（悬停显形），点了进入该组的批量选择
    if (g.items.length) {
      const bulk = h('button', { class: 'icon-btn sm group-bulk', type: 'button', title: t('multiSelect') }, [iconEl('i-multiselect')]);
      bulk.addEventListener('click', (e) => { e.stopPropagation(); enterSelection(null); });
      title.append(bulk);
    }
    wrap.append(title);
    for (const c of g.items) wrap.append(convRow(c));
    els.chatList.append(wrap);
  }
}

function groupSection(g, items, isCollapsed) {
  const wrap = h('div', { class: 'chat-group folder-group' });
  const head = h('div', { class: 'folder-head' + (isCollapsed ? ' collapsed' : '') });
  head.append(iconEl('i-chevron', 'chev'));
  head.append(iconEl('i-folder'));
  head.append(h('span', { class: 'name', text: g.name, title: g.name }));
  head.append(h('span', { class: 'count', text: String(items.length) }));

  // 与对话行一致：右侧「…」开关式菜单（hover 出现，点同一个再点一次收起）
  const mask = h('div', { class: 'row-mask folder-mask' });
  const more = h('button', { class: 'icon-btn', type: 'button', title: t('more'), 'aria-label': t('more') }, [iconEl('i-more')]);
  more.addEventListener('click', (e) => {
    e.stopPropagation();                                  // 别把点击冒泡成「折叠分组」
    if (state.menu && state.menuAnchor === more) { closeMenu(); return; }
    head.classList.add('menu-open');
    folderMenu(g, items, more, () => head.classList.remove('menu-open'));
  });
  mask.append(more);
  head.append(mask);
  head.addEventListener('click', () => {
    const set = new Set(ui.collapsedGroups || []);
    if (set.has(g.id)) set.delete(g.id);
    else set.add(g.id);
    saveUI({ collapsedGroups: [...set] });
    renderSidebar();
  });
  wrap.append(head);

  if (!isCollapsed) {
    if (!items.length) {
      wrap.append(h('div', { class: 'folder-empty', text: '空分组 · 把对话移进来或点 + 新建' }));
    } else {
      for (const c of items) wrap.append(convRow(c));
    }
  }
  return wrap;
}

/* 分组行「…」菜单：新建对话 / 分组设置 / 重命名 / 多选本组 / 删除 */
function folderMenu(g, items, anchor, onClose) {
  const mk = (iconId, text, fn, extra = '') => {
    const b = h('button', { class: 'menu-item' + extra, type: 'button' }, [iconEl(iconId), h('span', { text })]);
    b.addEventListener('click', () => { closeMenu(); fn(); });
    return b;
  };
  const menu = [
    mk('i-plus', '在此分组新建对话', () => {
      newChat();
      const conv = ensureConversation();
      moveConversationToGroup(conv.id, g.id);
      renderSidebar();
    }),
    mk('i-edit', '重命名分组', async () => {
      const name = await appPrompt({ title: '重命名分组', value: g.name, okText: '保存' });
      if (name === null) return;
      updateGroup(g.id, { name: name.trim() || g.name });
      renderSidebar();
    }),
    mk('i-settings', '分组设置', () => openScopeSettings({ kind: 'group', id: g.id, onChange: onScopeChange })),
    h('div', { class: 'menu-sep' }),
    mk('i-multiselect', t('multiSelect'), () => enterSelection(items.map((c) => c.id))),
    mk('i-trash', '删除分组', async () => {
      const ok = await appConfirm({
        title: '删除分组',
        message: `删除分组「${g.name}」？组内对话会退回未分组，不会被删除。`,
        okText: '删除',
        danger: true,
      });
      if (!ok) return;
      deleteGroup(g.id);
      renderSidebar();
      renderChat();
    }, ' danger'),
  ];
  showMenu(anchor, menu, 'down');
  state.menuOnClose = onClose || null;
}

function convRow(c) {
  const selecting = !!state.selection;
  const checked = selecting && state.selection.has(c.id);
  const row = h('div', {
    class: 'chat-item' + (c.id === state.currentId ? ' active' : '') + (selecting ? ' selectable' : '') + (checked ? ' checked' : ''),
    'data-id': c.id,
  });

  if (selecting) row.append(h('span', { class: 'cbx' }, [iconEl('i-check')]));

  const title = h('span', { class: 'title', text: convTitle(c), title: convTitle(c) });
  if (hasCustomScope(c)) title.append(h('span', { class: 'scope-dot', title: '该对话使用自定义设置' }));
  row.append(title);

  if (!selecting) {
    const mask = h('div', { class: 'row-mask' });
    const more = h('button', { class: 'icon-btn', type: 'button', title: t('more'), 'aria-label': t('more') }, [iconEl('i-more')]);
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      // 同一个「…」再点一次 = 收起（开关式），不要重开
      if (state.menu && state.menuAnchor === more) { closeMenu(); return; }
      row.classList.add('menu-open');
      rowMenu(c, more, () => row.classList.remove('menu-open'));
    });
    mask.append(more);
    row.append(mask);
  }

  row.addEventListener('click', () => {
    if (state.selection) { toggleSelection(c.id); return; }
    if (state.searchQuery) { state.searchQuery = ''; els.searchWrap.classList.add('hidden'); els.chatSearchInput.value = ''; }
    openConversation(c.id);
  });
  return row;
}

/* 行尾「…」菜单：对齐官方（重命名 / 置顶 / 多选 / 删除），额外的分组项放中间 */
function rowMenu(c, anchor, onClose) {
  const mk = (iconId, text, fn, extra = '') => {
    const b = h('button', { class: 'menu-item' + extra, type: 'button' }, [iconEl(iconId), h('span', { text })]);
    b.addEventListener('click', () => { closeMenu(); fn(); });
    return b;
  };
  const items = [
    mk('i-edit', t('rename'), () => { renameConversation(c); }),
    mk('i-layers', '编辑上下文', () => {
      location.href = '/a/edit/s/' + encodeURIComponent(c.uuid || c.id);
    }),
    mk(c.pinned ? 'i-pin-off' : 'i-pin', c.pinned ? t('unpin') : t('pin'), () => {
      updateConversation(c.id, { pinned: !c.pinned });
      renderSidebar();
    }),
    mk('i-folder', t('moveGroup'), () => { setTimeout(() => moveMenu(c, anchor), 0); }),
    h('div', { class: 'menu-sep' }),
    mk('i-multiselect', t('multiSelect'), () => { enterSelection(c.id); }),
    mk('i-trash', t('del'), () => { removeConversation(c); }, ' danger'),
  ];
  showMenu(anchor, items, 'down');
  state.menuOnClose = onClose || null;
}

function moveMenu(conv, anchor) {
  const groups = allGroups();
  const items = [];
  if (groups.length) {
    for (const g of groups) {
      const b = h('button', { class: 'menu-item' + (conv.groupId === g.id ? ' selected' : ''), type: 'button' }, [
        iconEl('i-folder'),
        h('span', { text: g.name }),
        conv.groupId === g.id ? iconEl('i-check', 'check') : null,
      ]);
      b.addEventListener('click', () => {
        moveConversationToGroup(conv.id, g.id);
        closeMenu();
        renderSidebar();
        renderChat();
      });
      items.push(b);
    }
    items.push(h('div', { class: 'menu-sep' }));
  }
  const out = h('button', { class: 'menu-item', type: 'button' }, [iconEl('i-x'), h('span', { text: '移出分组' })]);
  out.addEventListener('click', () => {
    moveConversationToGroup(conv.id, null);
    closeMenu();
    renderSidebar();
  });
  items.push(out);

  const create = h('button', { class: 'menu-item', type: 'button' }, [iconEl('i-plus'), h('span', { text: '新建分组并移入' })]);
  create.addEventListener('click', async () => {
    const name = await appPrompt({ title: '新建分组', value: '新分组', placeholder: '分组名称', okText: '创建' });
    if (name === null || !name.trim()) return;
    const g = createGroup(name.trim());
    moveConversationToGroup(conv.id, g.id);
    closeMenu();
    renderSidebar();
  });
  items.push(create);

  showMenu(anchor, [h('div', { class: 'popover-title', text: '移动到分组' }), ...items], 'down');
}

function onScopeChange() {
  renderSidebar();
  renderChat();
  updateComposerState();
}

async function renameConversation(c) {
  const name = await appPrompt({ title: t('rename'), value: convTitle(c), okText: '保存' });
  if (name === null) return;
  updateConversation(c.id, { title: name.trim() || convTitle(c) });
  renderSidebar();
  if (c.id === state.currentId) renderChat();
}

/** 会话被删除：必须真中止它的 run，否则服务端还会继续往已删会话里写 */
function killRunFor(convId) {
  const entry = runsByConv.get(convId);
  if (!entry) return;
  if (entry.poll) { clearInterval(entry.poll); entry.poll = null; }
  try { entry.handle?.abort(); } catch { /* 已结束 */ }
  if (entry.runId) abortChat(entry.runId).catch(() => {});
  runsByConv.delete(convId);
  if (state.currentId === convId) syncBusy();
}

async function removeConversation(c) {
  const ok = await appConfirm({
    title: t('del'),
    message: `${t('delConfirm')}\n「${convTitle(c)}」`,
    okText: t('del'),
    danger: true,
  });
  if (!ok) return;
  killRunFor(c.id);
  deleteConversation(c.id);
  draftText.delete(c.id);      // 会话删了，草稿一起清掉
  if (state.currentId === c.id) {
    state.currentId = null;
    syncRoute();              // 当前会话被删，回根路径
    syncBusy();
    renderChat();
  }
  renderSidebar();
}

/* ------------------------------ 多选（批量） ------------------------------ */
function enterSelection(seed) {
  closeMenu();
  const ids = Array.isArray(seed) ? seed : (seed ? [seed] : []);
  state.selection = new Set(ids);
  renderSidebar();
}

function exitSelection() {
  state.selection = null;
  renderSidebar();
}

function toggleSelection(id) {
  const set = state.selection;
  if (!set) return;
  if (set.has(id)) set.delete(id); else set.add(id);
  renderSidebar();
}

/** 同步多选态 UI：头部文案、底栏、按钮可用性、勾选框 */
function syncSelectionUI(list) {
  const on = !!state.selection;
  els.app.classList.toggle('multi', on);
  els.bulkBar.classList.toggle('hidden', !on);
  els.selectHead.classList.toggle('hidden', !on);
  els.newChatBtn?.classList.toggle('hidden', on);
  if (!on) {
    els.selectCount.textContent = t('selectChats');
    return;
  }
  const n = state.selection.size;
  els.selectCount.textContent = n ? t('selectedCount', { n }) : t('selectChats');
  const total = (list || allConversations()).length;
  els.bulkTotal.textContent = t('totalChats', { n: total });
  els.bulkPin.disabled = !n;
  els.bulkDelete.disabled = !n;
  const allPinned = n > 0 && [...state.selection].every((id) => getConversation(id)?.pinned);
  els.bulkPin.querySelector('span').textContent = allPinned ? t('unpin') : t('pin');
  els.bulkPin.querySelector('use').setAttribute('href', allPinned ? '#i-pin-off' : '#i-pin');
  els.bulkAll.classList.toggle('on', n > 0 && n >= total);
  els.bulkAll.classList.toggle('partial', n > 0 && n < total);
  els.bulkExportBtn.disabled = !n;
}

function bulkPinSelected() {
  const set = state.selection;
  if (!set?.size) return;
  const allPinned = [...set].every((id) => getConversation(id)?.pinned);
  for (const id of set) updateConversation(id, { pinned: !allPinned });
  toast(allPinned ? t('unpin') : t('pin'));
  renderSidebar();
}

async function bulkDeleteSelected() {
  const set = state.selection;
  if (!set?.size) return;
  const n = set.size;
  const ok = await appConfirm({
    title: t('del'),
    message: `删除选中的 ${n} 个对话？此操作不可恢复。`,
    okText: t('del'),
    danger: true,
  });
  if (!ok) return;
  const ids = [...set];
  for (const id of ids) { killRunFor(id); deleteConversation(id); }
  if (ids.includes(state.currentId)) {
    state.currentId = null;
    syncRoute();
    syncBusy();
    renderChat();
  }
  state.selection = null;
  renderSidebar();
  toast(`已删除 ${n} 个对话`);
}

function bulkExportSelected() {
  const set = state.selection;
  if (!set?.size) return;
  const convs = [...set].map((id) => getConversation(id)).filter(Boolean);
  if (convs.length === 1) { exportConversation(convs[0].id); return; }
  const lines = [`# ${BRAND_FULL} 对话导出`, '', `> 导出时间：${new Date().toLocaleString()}　共 ${convs.length} 个对话`, ''];
  for (const c of convs) {
    lines.push(`---`, '', `# ${convTitle(c)}`, '');
    // 只导出当前选中的分支链；conv.messages 里还留着被重新生成/编辑取代的旧版本
    for (const m of visibleMessages(c)) {
      if (m.role === 'user') {
        lines.push('## 你', '', m.content || '', '');
      } else {
        lines.push('## ' + BRAND_SHORT, '');
        if (m.reasoning) lines.push('<details><summary>思考过程</summary>', '', m.reasoning, '', '</details>', '');
        lines.push(m.content || '', '');
      }
    }
    lines.push('');
  }
  download(`deepseek-chatbox-${convs.length}chats-${new Date().toISOString().slice(0, 10)}.md`, lines.join('\n'), 'text/markdown');
}

function bulkToggleAll() {
  const list = state.searchQuery ? searchConversations(state.searchQuery) : allConversations();
  const set = state.selection;
  if (!set) return;
  if (set.size >= list.length) set.clear();
  else for (const c of list) set.add(c.id);
  renderSidebar();
}

/* ------------------------------ 会话视图 ------------------------------ */
function openConversation(id) {
  if (id === state.currentId) return;
  const prev = state.currentId;
  // 切走只解绑视图：服务端 run 继续跑，切回来再附着（不要 stopStreaming）
  if (prev && prev !== id) detachViewRun(prev);
  state.currentId = id;
  state.followBottom = true;   // 切会话总是落在最新一条
  state.chatPage = 0;          // 新会话从最后一页开始（切走前的页码不带过去）
  state.chatScroll = null;
  syncRoute(true);          // 切会话记一条历史，支持浏览器后退
  renderSidebar();
  renderChat();
  syncBusy();
  // 恢复该会话的输入草稿：切走时保留、切回时还原（只存在内存，刷新即丢）
  els.prompt.value = draftText.get(id) || '';
  autoGrow();
  updateComposerState();
  closeSidebarOnMobile();
  resumeIfRunning(id);
}

function newChat() {
  if (state.selection) exitSelection();
  const prev = state.currentId;
  if (prev) detachViewRun(prev);
  state.currentId = null;
  state.followBottom = true;
  state.chatPage = 0;
  state.chatScroll = null;
  state.draftToggles = {};
  syncRoute(true);          // 新对话回根路径，记一条历史
  state.attachments = [];
  renderTray();
  els.prompt.value = '';
  autoGrow();
  syncBusy();
  updateComposerState();
  renderSidebar();
  renderChat();
  els.prompt.focus();
  closeSidebarOnMobile();
}

function currentConversation() {
  return state.currentId ? getConversation(state.currentId) : null;
}

const APP_TITLE = BRAND_FULL;

/**
 * 按品牌开关设置侧栏字标与应用图标。
 * 默认（开关关闭）指向仓库里的空白占位素材；开启后换成原品牌素材。
 */
function applyBrandAssets() {
  const set = (id, attr, val) => {
    const n = document.getElementById(id);
    if (n) n[attr] = val;
  };
  set('brandMark', 'src', wordmarkSrc());
  set('linkFavicon', 'href', faviconIco());
  set('linkFaviconSvg', 'href', faviconSvg());
  set('linkAppleIcon', 'href', appleTouchIcon());
}
/** 顶栏左端显示当前会话标题（官方 chat 的做法）；欢迎页没有标题就留空 */
function syncTopbarTitle(conv) {
  if (!els.topbarTitle) return;
  const title = (conv && conv.title) || '';
  els.topbarTitle.textContent = title;
  els.topbarTitle.title = title;
  // 网页标签：<会话标题> - Deepseek ChatBox；欢迎页用纯应用名
  document.title = title ? `${title} - ${APP_TITLE}` : APP_TITLE;
}

/* ------------------------- 会话路由（官方风格 URL） ------------------------- */
// 官方 chat：https://chat.deepseek.com/a/chat/s/<uuid>
// 本地对应：http://127.0.0.1:17321/a/chat/s/<conv.uuid>
const CHAT_PATH = '/a/chat/s/';
let suppressPopRoute = false;   // popstate 恢复会话时抑制再次 push，避免历史栈打转

/** 当前会话对应的分享路径；欢迎页回根路径 */
function convPath(conv) {
  if (!conv) return '/';
  if (!conv.uuid) { conv.uuid = uuid(); saveConversations(); }  // 旧会话懒迁移
  return CHAT_PATH + encodeURIComponent(conv.uuid);
}

/** 更新地址栏。push=true 记一条历史（切会话）；false=replace（首次打开/纠正 URL） */
function syncRoute(push = false) {
  if (suppressPopRoute) return;
  const target = convPath(currentConversation());
  const here = location.pathname;
  if (here === target) return;
  try {
    // 保留 ?q= / ?demo= / ?fast= 这类一次性参数，不打断现有入口；
    // page 属于具体会话，切会话时不带过去（由 renderChat 按新会话重写）
    const q = new URLSearchParams(location.search);
    q.delete('page');
    const qs = q.toString();
    history[push ? 'pushState' : 'replaceState']({ dsConv: state.currentId || null }, '', target + (qs ? '?' + qs : ''));
  } catch {}
}

/** 从地址栏解析出会话（按 uuid，兼容旧 id），找不到返回 null */
function convFromRoute() {
  const m = location.pathname.match(/^\/a\/chat\/s\/([^/]+)\/?$/);
  if (!m) return null;
  let key = m[1];
  try { key = decodeURIComponent(key); } catch {}
  return allConversations().find((c) => c.uuid === key || c.id === key) || null;
}

/** 浏览器前进/后退：按 URL 切会话，不写历史 */
function applyRouteFromHistory() {
  const conv = convFromRoute();
  const id = conv ? conv.id : null;
  if (id === state.currentId) return;
  suppressPopRoute = true;
  try {
    const prev = state.currentId;
    if (prev && prev !== id) detachViewRun(prev);
    state.currentId = id;
    state.followBottom = true;
    renderSidebar();
    renderChat();
    syncBusy();
    closeSidebarOnMobile();
  } finally {
    suppressPopRoute = false;
  }
  resumeIfRunning(id);
}

function ensureConversation() {
  if (state.currentId && getConversation(state.currentId)) return getConversation(state.currentId);
  const draft = Object.keys(state.draftToggles || {}).length ? { ...state.draftToggles } : null;
  const c = createConversation({ title: '', ...(draft ? { settings: draft } : {}) });
  state.draftToggles = {};
  state.currentId = c.id;
  return c;
}

/** 对话页每页最多渲染多少条消息（按对话组切页，组不拆开；单组超长时独占一页） */
const CHAT_PAGE_SIZE = 120;
/** 对话内搜索状态（全对话范围，跨所有页） */
const chatFind = { q: '', hits: [], idx: -1, pending: null };

/** 把可见分支链按「对话组」切开：每条 user 开启新组，包含其后到下一条 user 之前的所有消息 */
function chatGroups(list) {
  const groups = [];
  let cur = null;
  for (let i = 0; i < list.length; i++) {
    if (!cur || list[i].role === 'user') {
      cur = { start: i, end: i + 1 };
      groups.push(cur);
    } else {
      cur.end = i + 1;
    }
  }
  return groups;
}

/** 按对话组切页：每页最多 CHAT_PAGE_SIZE 条，组不拆开；单组超长独占一页 */
function chatPages(list) {
  const pages = [];
  let cur = null;
  let count = 0;
  for (const g of chatGroups(list)) {
    const size = g.end - g.start;
    if (cur && count + size > CHAT_PAGE_SIZE) { pages.push(cur); cur = null; count = 0; }
    if (!cur) { cur = { start: g.start, end: g.end }; count = 0; }
    cur.end = g.end;
    count += size;
  }
  if (cur) pages.push(cur);
  return pages;
}

/** 消息下标所在页码（1-based） */
function chatPageOfIndex(list, idx) {
  const pages = chatPages(list);
  for (let i = 0; i < pages.length; i++) if (idx < pages[i].end) return i + 1;
  return Math.max(1, pages.length);
}

/** 地址栏 ?page=N；缺省 / 非法返回 0（= 跟随最后一页） */
function pageFromUrl() {
  const n = Number(new URLSearchParams(location.search).get('page'));
  return Number.isInteger(n) && n >= 1 ? n : 0;
}

/** 把当前页写进网址 ?page=N（不新增历史记录）；保留其余参数 */
function syncChatPageUrl(page) {
  try {
    const u = new URL(location.href);
    if (u.searchParams.get('page') === String(page)) return;
    u.searchParams.set('page', String(page));
    history.replaceState(history.state, '', u.pathname + u.search + u.hash);
  } catch { /* file:// 等环境忽略 */ }
}

/** 对话页分页条（样式复用上下文编辑器的分页条） */
function chatPager(page, pageCount, total, groups) {
  const prev = h('button', { class: 'ctxedit-pgbtn', type: 'button', text: '‹ 上一页' });
  prev.disabled = page <= 1;
  prev.addEventListener('click', () => goChatPage(page - 1));
  const next = h('button', { class: 'ctxedit-pgbtn', type: 'button', text: '下一页 ›' });
  next.disabled = page >= pageCount;
  next.addEventListener('click', () => goChatPage(page + 1));
  const sel = h('select', { class: 'ctxedit-pgsel', title: '跳到指定页' });
  for (let i = 1; i <= pageCount; i++) {
    const o = h('option', { value: String(i), text: `第 ${i} 页` });
    if (i === page) o.selected = true;
    sel.append(o);
  }
  sel.addEventListener('change', () => goChatPage(Number(sel.value) || 1));
  return h('div', { class: 'ctxedit-pager chat-pager' }, [
    prev,
    h('span', { class: 'ctxedit-pginfo', text: `第 ${page} / ${pageCount} 页 · 共 ${total} 条 / ${groups} 组（每页最多 ${CHAT_PAGE_SIZE} 条，按对话组切页）` }),
    next,
    sel,
  ]);
}

/** 切到指定页（1-based）：页码写进网址；到最后一页时恢复跟随输出 */
function goChatPage(p) {
  const conv = currentConversation();
  if (!conv) return;
  const pages = chatPages(visibleMessages(conv));
  const n = Math.max(1, Math.min(pages.length, p));
  state.chatPage = n >= pages.length ? 0 : n;
  if (n >= pages.length) state.followBottom = true;
  state.chatScroll = 'top';
  renderChat();
  els.chatView.scrollTop = 0;
  if (n >= pages.length) requestAnimationFrame(() => scrollToBottom());
}

function renderChat() {
  const conv = currentConversation();
  syncTopbarTitle(conv);
  els.viewInner.replaceChildren();
  updateCtxChip();
  const all = conv ? visibleMessages(conv) : [];
  if (!conv || !all.length) {
    els.viewInner.append(welcomeView());
    return;
  }
  // 换会话时按地址栏 ?page=N 恢复分页（缺省 = 跟随最后一页）；搜索命中清空重算
  if (state.renderConvId !== conv.id) {
    state.renderConvId = conv.id;
    state.chatPage = pageFromUrl();
    chatFind.pending = null;
    chatFind.hits = chatFind.q.trim() ? chatFindHits(conv, chatFind.q) : [];
    chatFind.idx = chatFind.hits.length ? 0 : -1;
    updateChatFindCount();
  }
  const pages = chatPages(all);
  const lastPage = pages.length;
  const onLast = state.chatPage > 0 && state.chatPage < lastPage ? false : true;
  const page = onLast ? lastPage : state.chatPage;
  if (onLast) state.chatPage = 0;
  syncChatPageUrl(page);

  const pg = pages[page - 1];
  const list = all.slice(pg.start, pg.end);
  const wantScroll = state.chatScroll;
  state.chatScroll = null;
  const pendingHit = chatFind.pending;
  chatFind.pending = null;

  if (pages.length > 1) els.viewInner.append(chatPager(page, lastPage, all.length, chatGroups(all).length));
  const versions = messageVersions(conv);
  // 先规划：连续「纯工具」往返连同紧随其后的收尾正文合并成一条助手消息
  //（官方风格：工具调用、思考、正文在同一条回答里，用量也只显示一行）
  const items = [];
  for (const m of list) {
    if (m.role === 'tool') continue; // 结果已合并进对应的调用卡片
    if (isToolOnlyMessage(m)) {
      const last = items[items.length - 1];
      if (last && last.run && !last.answer) last.msgs.push(m);
      else items.push({ run: true, msgs: [m], answer: null });
    } else {
      const last = items[items.length - 1];
      if (last && last.run && !last.answer && m.role === 'assistant'
          && !(m.toolCalls || []).length && !(m.serverToolCalls || []).length) {
        // 同一轮问答的收尾正文，并进上面的工具气泡
        last.answer = m;
      } else {
        items.push({ run: false, m });
      }
    }
  }
  for (const it of items) {
    const node = it.run
      ? toolRunView(it.msgs, it.answer, versions)
      : messageView(it.m, versions);
    if (node) els.viewInner.append(node);
  }
  if (pages.length > 1) els.viewInner.append(chatPager(page, lastPage, all.length, chatGroups(all).length));

  const applyScroll = () => {
    if (pendingHit) {
      const node = findMsgNode(pendingHit);
      if (node) { flashFindNode(node); return; }
    }
    if (wantScroll === 'top' && page < lastPage) {
      els.chatView.scrollTop = 0;
      return;
    }
    if (onLast) scrollToBottom();
  };
  requestAnimationFrame(applyScroll);
  if (onLast && !pendingHit) {
    hydrateMermaid(els.viewInner).then(() => requestAnimationFrame(() => {
      if (state.currentId === conv.id && state.chatPage === 0) scrollToBottom();
    }));
  }
}

/* ------------------------------ 对话内搜索 ------------------------------ */
/** 在整个对话（当前分支链的全部消息，跨所有页）里找匹配的消息 */
function chatFindHits(conv, q) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return [];
  const hits = [];
  visibleMessages(conv).forEach((m, i) => {
    if (m.role === 'tool') return;
    if (String(m.content || '').toLowerCase().includes(needle)) hits.push({ id: m.id, index: i });
  });
  return hits;
}

/** 消息节点（合并后的工具轮节点用 data-ids 记住组内全部消息 id） */
function findMsgNode(id) {
  if (!id) return null;
  const nodes = els.viewInner.querySelectorAll('.msg[data-id], .msg[data-ids]');
  for (const n of nodes) {
    if (n.getAttribute('data-id') === id) return n;
    const ids = n.getAttribute('data-ids');
    if (ids && (' ' + ids + ' ').includes(' ' + id + ' ')) return n;
  }
  return null;
}

function flashFindNode(node) {
  node.scrollIntoView({ block: 'center', behavior: 'auto' });
  node.classList.remove('find-flash');
  void node.offsetWidth;   // 重启动画
  node.classList.add('find-flash');
  clearTimeout(flashFindNode._t);
  flashFindNode._t = setTimeout(() => node.classList.remove('find-flash'), 1800);
}

function updateChatFindCount() {
  const n = chatFind.hits.length;
  const hasQ = Boolean(chatFind.q.trim());
  els.chatFindCount.textContent = !hasQ ? '' : (n ? `${chatFind.idx >= 0 ? chatFind.idx + 1 : '-'} / ${n}` : '无匹配');
  els.chatFindPrev.disabled = els.chatFindNext.disabled = !n;
}

/** 跳到第 i 个命中（可循环）：不在当前页就先切页，再滚动高亮 */
function gotoChatHit(i) {
  const conv = currentConversation();
  const n = chatFind.hits.length;
  if (!conv || !n) return;
  const idx = ((i % n) + n) % n;
  chatFind.idx = idx;
  updateChatFindCount();
  const hit = chatFind.hits[idx];
  const all = visibleMessages(conv);
  const gi = all.findIndex((m) => m.id === hit.id);
  if (gi < 0) return;
  const pages = chatPages(all);
  const lastPage = pages.length;
  const curPage = state.chatPage > 0 && state.chatPage < lastPage ? state.chatPage : lastPage;
  const targetPage = chatPageOfIndex(all, gi);
  if (targetPage === curPage) {
    const node = findMsgNode(hit.id);
    if (node) flashFindNode(node);
    return;
  }
  chatFind.pending = hit.id;
  if (targetPage >= lastPage) {
    state.chatPage = 0;
    state.followBottom = true;
  } else {
    state.chatPage = targetPage;
    state.chatScroll = null;
  }
  renderChat();
}

function openChatFind(open) {
  if (!els.chatFind) return;
  els.chatFind.classList.toggle('hidden', !open);
  if (open) {
    els.chatFindInput.focus();
    els.chatFindInput.select();
  }
}

function closeChatFind() {
  if (!els.chatFind) return;
  openChatFind(false);
  chatFind.q = '';
  chatFind.hits = [];
  chatFind.idx = -1;
  chatFind.pending = null;
  els.chatFindInput.value = '';
  updateChatFindCount();
  els.viewInner.querySelectorAll('.find-flash').forEach((n) => n.classList.remove('find-flash'));
}

/** 按当前输入重算命中（不跳转） */
function refreshChatFind() {
  const conv = currentConversation();
  chatFind.hits = conv ? chatFindHits(conv, chatFind.q) : [];
  if (chatFind.idx >= chatFind.hits.length) chatFind.idx = chatFind.hits.length - 1;
  updateChatFindCount();
}

function wireChatFind() {
  if (!els.chatFindInput) return;
  els.btnFindChat?.addEventListener('click', () => {
    openChatFind(els.chatFind.classList.contains('hidden'));
  });
  els.chatFindClose?.addEventListener('click', closeChatFind);
  els.chatFindInput.addEventListener('input', () => {
    chatFind.q = els.chatFindInput.value;
    chatFind.hits = [];
    chatFind.idx = -1;
    refreshChatFind();
    if (!chatFind.hits.length) return;
    // 从当前页往后找第一条命中，找不到再回到第一条
    const conv = currentConversation();
    if (!conv) return;
    const all = visibleMessages(conv);
    const pages = chatPages(all);
    const cur = state.chatPage > 0 && state.chatPage < pages.length ? state.chatPage : pages.length;
    const start = (pages[cur - 1] || { start: 0 }).start;
    let k = chatFind.hits.findIndex((x) => x.index >= start);
    if (k < 0) k = 0;
    gotoChatHit(k);
  });
  els.chatFindInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (chatFind.hits.length) gotoChatHit(chatFind.idx + (e.shiftKey ? -1 : 1));
    } else if (e.key === 'Escape') {
      closeChatFind();
    }
  });
  els.chatFindPrev?.addEventListener('click', () => gotoChatHit(chatFind.idx - 1));
  els.chatFindNext?.addEventListener('click', () => gotoChatHit(chatFind.idx + 1));
}

/**
 * 增量追加一条消息气泡（省掉整页重建）。
 * 只有「确实能独立成一条气泡」时才返回 true；合并进工具轮、焊接收尾正文这类
 * 需要看上下文的，一律返回 false 让调用方走 renderChat。
 */
function appendMessageNode(m) {
  const conv = currentConversation();
  if (!conv || !m) return false;
  if (state.chatPage > 0) return false;   // 正在看历史页：新消息落在最后一页，不能往当前页末尾追加
  if (m.role === 'tool' || isToolOnlyMessage(m)) return false;
  if (!els.viewInner.querySelector('.msg')) return false;   // 欢迎页
  const list = visibleMessages(conv);
  if (list[list.length - 1] !== m) return false;            // 必须是链尾
  const prev = list[list.length - 2];
  if (!prev || prev.role !== 'user') return false;          // 上一轮工具收尾正文要合并
  const node = messageView(m, messageVersions(conv));
  if (!node) return false;
  els.viewInner.append(node);
  return true;
}

function welcomeView() {
  const wrap = h('div', { class: 'welcome' });
  // 插件往欢迎页注册的片段（异步补，不挡首屏）
  loadPluginUi().then(() => {
    const extra = panelNodes('chat.welcome');
    if (extra.length) wrap.append(...extra);
  });
  const title = h('div', { class: 'welcome-title' }, [
    // 图形位保留原来的 27x23 尺寸；开关开启时换成原素材，默认是空白占位
    h('img', { class: 'whale', src: whaleSrc(), alt: '', width: 27, height: 23 }),
    h('span', { text: state.currentId ? t('welcome') : t('welcomeBack') }),
  ]);
  wrap.append(title);

  if (!hasApiKey() && !settings.mock) {
    const go = h('button', { class: 'btn sm primary', type: 'button', text: t('openSettings') });
    go.addEventListener('click', () => openSettings({ onChange: onSettingsChange }));
    const banner = h('div', { class: 'notice info', style: { maxWidth: '600px', textAlign: 'left', marginBottom: '20px', alignItems: 'center' } }, [
      iconEl('i-warning'),
      h('div', { style: { flex: '1', minWidth: '0' }, text: t('needKeyBanner') }),
      go,
    ]);
    wrap.append(banner);
  }

  const samples = welcomeSamples(getLang(), 4);
  const chips = h('div', { class: 'welcome-chips' }, samples.map((s) => {
    const b = h('button', { class: 'chip', type: 'button', text: s });
    b.addEventListener('click', () => { els.prompt.value = s; autoGrow(); updateComposerState(); els.prompt.focus(); });
    return b;
  }));
  wrap.append(chips);
  // 官方 chat-demo 在移动端欢迎页底部有一条内容声明（桌面端不显示）
  wrap.append(h('div', { class: 'welcome-caveat', text: t('contentCaveat') }));
  return wrap;
}

/* ------------------------------ 消息渲染 ------------------------------ */
function messageView(m, versions) {
  if (m.role === 'tool') return null; // 工具结果合并到调用卡片里显示
  if (m.role === 'user') {
    const wrap = h('div', { class: 'msg user', 'data-id': m.id });
    const bubble = h('div', { class: 'bubble' });
    if (m.attachments?.length) bubble.append(attachGridView(m.attachments));
    if (m.content) bubble.append(h('div', { text: m.content }));
    wrap.append(bubble);

    // 操作条放在气泡下方（官方就是气泡下面一行），不要挤在同一行
    const acts = h('div', { class: 'msg-actions' });
    acts.append(
      actBtn('i-copy', t('copy'), () => copyMessage(m)),
      actBtn('i-edit', t('edit'), () => startEdit(m)),
    );
    const convU = currentConversation();
    const swU = convU ? branchSwitcher(convU, m, versions) : null;
    if (swU) wrap.append(h('div', { class: 'user-bar' }, [swU, acts]));
    else wrap.append(acts);
    return wrap;
  }

  const wrap = h('div', { class: 'msg assistant', 'data-id': m.id });
  const body = h('div', { class: 'body' });
  body.append(...assistantBodyParts(m, versions));
  wrap.append(body);
  return wrap;
}

/** 助手消息正文（思考/工具/正文/操作条/用量），单条消息与合并气泡共用 */
function assistantBodyParts(m, versions, { withUsage = true } = {}) {
  const parts = [];

  if (m.reasoning) parts.push(thinkingView(m));
  if (m.toolCalls?.length) parts.push(toolGroupEl(collectToolCalls(m), `m:${m.id}`));
  if (m.serverToolCalls?.length) parts.push(toolCardsView(m.serverToolCalls));

  if (m.error) {
    parts.push(h('div', { class: 'notice' }, [iconEl('i-warning'), h('div', { text: m.error })]));
  }
  if (m.refusal) {
    parts.push(h('div', { class: 'notice' }, [iconEl('i-warning'), h('div', { text: m.refusal })]));
  }

  const content = h('div', { class: 'md' });
  content.innerHTML = renderMarkdown(m.content || '', { annotations: m.annotations || [] });
  if (m.streaming) content.classList.add('cursor');
  if (m.content || !m.error) parts.push(content);

  if (m.finishReason === 'length') {
    parts.push(h('div', { class: 'notice' }, [iconEl('i-warning'), h('div', { text: t('finishLength') })]));
  }
  if (m.finishReason === 'content_filter' && !m.refusal) {
    parts.push(h('div', { class: 'notice' }, [iconEl('i-warning'), h('div', { text: t('refusal') })]));
  }

  const acts = h('div', { class: 'msg-actions' });
  acts.append(actBtn('i-copy', t('copy'), () => copyMessage(m)));
  if (!m.streaming) {
    acts.append(actBtn('i-refresh', t('regenerate'), () => regenerate(m)));
    acts.append(actBtn('i-speaker', t('readAloud'), (btn) => readAloud(m, btn)));
    const isLast = (() => { const c = currentConversation(); return c ? chainTail(c)?.id === m.id : false; })();
    if (isLast && m.content && !m.toolCalls?.length) acts.append(actBtn('i-arrow-up', t('continue'), () => continueGeneration(m)));
  }
  // 分支切换器必须常显（否则用户不知道有多版本），和 hover 才出现的操作按钮并排
  const convNow = currentConversation();
  const sw = convNow ? branchSwitcher(convNow, m, versions) : null;
  parts.push(sw ? h('div', { class: 'msg-bar' }, [sw, acts]) : acts);

  if (withUsage && m.usage) parts.push(usageLine(m));
  return parts;
}

function thinkingView(m) {
  const seconds = m.reasoningSeconds ? Math.max(1, Math.round(m.reasoningSeconds)) : null;
  // 默认：生成中展开、结束后折叠；用户手动点过的以用户选择为准（重绘后仍然生效）
  const explicit = thinkOpen.get(m.id);
  const collapsed = explicit === undefined ? !m.streaming : !explicit;
  const box = h('div', { class: 'think' + (collapsed ? ' collapsed' : '') + (m.streaming && !m.content ? ' streaming' : '') });
  box.dataset.thinkFor = m.id;
  const head = h('button', { class: 'think-head', type: 'button' }, [
    h('span', { class: 'label', text: m.streaming && !m.content ? t('thinking') : seconds ? `${t('thought')}（${seconds}s）` : t('thought') }),
    iconEl('i-chevron', 'chev'),
  ]);
  const bodyEl = h('div', { class: 'think-body', text: m.reasoning });
  head.addEventListener('click', () => {
    box.classList.toggle('collapsed');
    thinkOpen.set(m.id, !box.classList.contains('collapsed'));
  });
  box.append(head, bodyEl);
  return box;
}

function prettyArgs(raw) {
  if (!raw) return '';
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return String(raw); }
}

/** 联网类工具显示具体在搜什么/读哪一篇，比只写工具名有用 */
const TOOL_META = { web_search: ['联网搜索', 'i-globe'], fetch_url: ['读取网页', 'i-file'] };

/* 展开状态：renderChat 会整体重绘，用 Set 记住用户点开过哪些组/行 */
const toolGroupOpen = new Set();
const toolRowOpen = new Set();
/* 思考块展开状态：重绘时保留用户手动展开/折叠，避免模型一换状态（输出/工具）就被关掉 */
const thinkOpen = new Map();   // msgId -> bool（用户显式选择）
/* 输入框草稿：按会话 id 存在内存里，切会话保留、切回恢复，刷新即丢 */
const draftText = new Map();   // convId -> string

/* 工具轮次上限、收尾提示文案都在服务端（chat-run.cjs），前端只负责显示。

/** 沿一条消息自己的子链找工具结果（只走 selectedChildId，不串到别的分支） */
function toolResultBelow(conv, m, callId) {
  if (!conv || !m?.selectedChildId) return null;
  const byId = new Map((conv.messages || []).map((x) => [x.id, x]));
  const seen = new Set();
  let cur = byId.get(m.selectedChildId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.role === 'tool' && cur.tool_call_id === callId) return cur;
    cur = cur.selectedChildId ? byId.get(cur.selectedChildId) : null;
  }
  return null;
}

/** 把一条消息里的本地工具调用整理成可渲染的描述（参数 + 结果 + 耗时） */
function collectToolCalls(m) {
  const conv = currentConversation();
  const out = [];
  for (const tc of m.toolCalls || []) {
    const name = tc.function?.name || 'tool';
    const rec = (m.toolResults || []).find((r) => r.id === tc.id)
      || toolResultBelow(conv, m, tc.id);
    const meta = TOOL_META[name];
    let sub = '';
    try {
      const a = JSON.parse(tc.function?.arguments || '{}');
      sub = String(a.query || a.url || '');
    } catch {}
    out.push({
      key: tc.id ? `${m.id}:${tc.id}` : `${m.id}:${out.length}`,
      name,
      label: meta ? meta[0] : `${t('callTool')} · ${name}`,
      icon: meta ? meta[1] : 'i-wrench',
      sub,
      ok: rec ? (rec.ok ?? rec.toolOk ?? true) : null,
      ms: rec ? (rec.ms ?? rec.toolMs) : null,
      argsText: prettyArgs(tc.function?.arguments),
      resultText: rec?.content || '',
    });
  }
  return out;
}

function toolStatusSpan(c, withMs = true) {
  if (c.ok === null) return h('span', { class: 'kind', text: '· ' + t('toolRunning') });
  return h('span', {
    class: 'kind',
    style: c.ok ? {} : { color: 'var(--state-error)' },
    text: '· ' + (c.ok ? t('toolOk') : t('failed')) + (withMs && c.ms ? ` · ${c.ms}ms` : ''),
  });
}

/** 参数/结果块：复用 .tool-pre（自带 240px 上限 + 滚动） */
function toolDetailEls(c) {
  const els = [];
  const args = c.argsText && c.argsText !== '{}' ? c.argsText : '';
  if (args) els.push(h('pre', { class: 'tool-pre tool-args', text: args }));
  if (c.resultText) els.push(h('pre', { class: 'tool-pre tool-result', text: c.resultText }));
  else if (c.ok === null) els.push(h('pre', { class: 'tool-pre tool-result', text: t('toolRunning') }));
  return els;
}

/**
 * 工具调用分组：一次请求里的多个工具、以及连续多轮「只调工具不说话」的往返，
 * 全部折叠成一行（工具调用 ×N），点开才看到每次调用的参数与结果。
 */
function toolGroupEl(calls, groupKey) {
  if (!calls.length) return null;
  const key = groupKey || calls.map((c) => c.key).join('|');
  const open = toolGroupOpen.has(key);
  const box = h('div', { class: 'tool-group' + (open ? '' : ' collapsed') });

  const running = calls.some((c) => c.ok === null);
  const failed = calls.filter((c) => c.ok === false).length;
  const totalMs = calls.reduce((n, c) => n + (Number(c.ms) || 0), 0);
  const status = running
    ? h('span', { class: 'kind', text: '· ' + t('toolRunning') })
    : failed
      ? h('span', { class: 'kind', style: { color: 'var(--state-error)' }, text: `· ${t('toolSomeFailed', { n: failed })}` })
      : calls.length > 1
        ? h('span', { class: 'kind', text: '· ' + t('toolAllOk') + (totalMs ? ` · ${t('toolTotalMs', { ms: totalMs })}` : '') })
        : null;

  const headChildren = [];
  if (calls.length === 1) {
    const c = calls[0];
    headChildren.push(iconEl(c.icon), h('span', { text: c.label }));
    if (c.sub) headChildren.push(h('span', { class: 'kind tool-sub', title: c.sub, text: '· ' + c.sub }));
    headChildren.push(toolStatusSpan(c));
  } else {
    headChildren.push(iconEl('i-wrench'), h('span', { text: t('toolGroupCalls', { n: calls.length }) }));
    // 按工具名汇总，如「联网搜索 ×2」「读取网页 ×1」
    const tally = new Map();
    for (const c of calls) tally.set(c.label, (tally.get(c.label) || 0) + 1);
    for (const [label, n] of tally) {
      headChildren.push(h('span', { class: 'tool-chip', text: n > 1 ? `${label} ×${n}` : label }));
    }
    if (status) headChildren.push(status);
  }
  headChildren.push(iconEl('i-chevron', 'chev'));

  const head = h('button', { class: 'tool-group-head', type: 'button', title: t('toolGroupCalls', { n: calls.length }) }, headChildren);
  head.addEventListener('click', () => {
    const collapsedNow = box.classList.toggle('collapsed');
    if (collapsedNow) toolGroupOpen.delete(key);
    else toolGroupOpen.add(key);
  });

  const body = h('div', { class: 'tool-group-body' });
  if (calls.length === 1) {
    body.append(...toolDetailEls(calls[0]));
  } else {
    calls.forEach((c, i) => {
      const rowKey = `${key}#${i}`;
      const row = h('div', { class: 'tool-row' + (toolRowOpen.has(rowKey) ? '' : ' collapsed') });
      const rowHead = h('button', { class: 'tool-row-head', type: 'button' }, [
        iconEl(c.icon),
        h('span', { text: c.label }),
        c.sub ? h('span', { class: 'kind tool-sub', title: c.sub, text: '· ' + c.sub }) : null,
        toolStatusSpan(c),
        iconEl('i-chevron', 'chev'),
      ]);
      rowHead.addEventListener('click', () => {
        const collapsedNow = row.classList.toggle('collapsed');
        if (collapsedNow) toolRowOpen.delete(rowKey);
        else toolRowOpen.add(rowKey);
      });
      row.append(rowHead, h('div', { class: 'tool-row-body' }, toolDetailEls(c)));
      body.append(row);
    });
  }
  box.append(head, body);
  return box;
}

/** 纯工具轮（模型只发起工具调用、没输出正文）——连续出现时合并成一组 */
function isToolOnlyMessage(m) {
  return Boolean(m) && m.role === 'assistant'
    && !String(m.content || '').trim()
    && !m.error && !m.refusal
    && (m.toolCalls || []).length > 0
    && !(m.serverToolCalls || []).length;
}

/** 连续「纯工具」往返 + 收尾正文合并成一条助手消息：严格按发生顺序排列，用量只留一行 */
function toolRunView(msgs, answer, versions) {
  // data-id 用收尾正文的 id：流式渲染要靠它定位这一条气泡
  const tail = answer || msgs[msgs.length - 1];
  // data-ids 记下合并进这条气泡的全部消息 id（对话内搜索命中其中任意一条都能定位过来）
  const ids = msgs.map((m) => m.id);
  if (answer && !ids.includes(answer.id)) ids.push(answer.id);
  const wrap = h('div', { class: 'msg assistant' + (answer ? ' merged' : ' toolrun'), 'data-id': tail.id, 'data-ids': ids.join(' ') });
  const body = h('div', { class: 'body' });
  // 按发生顺序逐轮渲染：思考 → 该轮自己的工具调用组。
  // 不能跨轮把工具调用收集到一起，否则会变成「所有思考 → 所有工具 → 正文」，顺序全乱。
  for (const m of msgs) {
    if (m.reasoning) body.append(thinkingView(m));
    const calls = collectToolCalls(m);
    if (calls.length) body.append(toolGroupEl(calls, `m:${m.id}`));
  }

  if (answer) {
    // 收尾正文（含它自己的思考/工具/操作条）放进独立容器，流式思考插在它的 .md 前
    const host = h('div', { class: 'merged-answer' });
    host.append(...assistantBodyParts(answer, versions, { withUsage: false }));
    body.append(host);
  } else {
    // 还没出正文：只保留「重新生成」，指向这串工具往返的最后一轮
    const acts = h('div', { class: 'msg-actions' });
    if (!msgs.some((m) => m.streaming)) {
      acts.append(actBtn('i-refresh', t('regenerate'), () => regenerate(msgs[msgs.length - 1])));
    }
    body.append(acts);
  }

  // 整条回答（工具轮 + 收尾正文）只显示一行合并用量
  const withUsage = msgs.filter((m) => m.usage);
  if (answer?.usage) withUsage.push(answer);
  if (withUsage.length === 1) body.append(usageLine(withUsage[0]));
  else if (withUsage.length > 1) body.append(usageLineMerged(withUsage));

  wrap.append(body);
  return wrap;
}

function toolCardsView(calls) {
  const wrap = h('div', { class: 'tool-cards' });
  for (const step of calls) {
    for (const call of step.calls || []) {
      const card = h('div', { class: 'tool-card' });
      const kindLabel = {
        search: t('searched'), deep_search: t('searching'), read_link: t('readLink'),
        image_search: t('imageSearch'), deep_image_search: t('imageSearch'),
      }[call.kind] || t('searched');
      const q = call.action?.queries?.length ? call.action.queries.join(' · ')
        : call.action?.url || call.action?.pattern || '';
      const head = h('div', { class: 'tool-card-head' }, [
        iconEl(call.kind === 'read_link' ? 'i-file' : 'i-globe'),
        h('span', { text: kindLabel }),
        h('span', { class: 'kind', text: q ? '· ' + q : '' }),
        call.status === 'failed' ? h('span', { class: 'kind', style: { color: 'var(--state-error)' }, text: '· ' + t('failed') }) : null,
        (call.sources || []).length > 1
          ? h('button', {
            class: 'kind src-more',
            type: 'button',
            title: t('allSources'),
            onclick: (e) => {
              e.stopPropagation();
              openSearchPanel(q || kindLabel, call.sources);
            },
          }, [h('span', { text: `${t('allSources')} ${call.sources.length}` })])
          : null,
      ]);
      card.append(head);
      const body = h('div', { class: 'tool-card-body' });
      const sources = call.sources || (call.page ? [call.page] : []);
      sources.forEach((s, i) => {
        const a = h('a', { class: 'source', href: s.url, target: '_blank', rel: 'noreferrer noopener' }, [
          h('span', { class: 'idx', text: String(i + 1) }),
          h('span', { class: 'txt' }, [
            h('span', { class: 't', text: s.title || s.url }),
            s.snippet ? h('span', { class: 's', text: s.snippet }) : null,
            h('span', { class: 'u', text: (s.site_name ? s.site_name + ' · ' : '') + s.url }),
          ]),
        ]);
        body.append(a);
      });
      if (!sources.length && call.kind !== 'find_in_page') {
        body.append(h('div', { class: 'source' }, [h('span', { class: 's', text: call.status === 'failed' ? t('noResult') : t('noResult') })]));
      }
      card.append(body);
      wrap.append(card);
    }
  }
  return wrap;
}

/** 打开附件：图片进灯箱，纯文本弹窗看原文，其它交给浏览器（PDF 内联预览，其余下载） */
function openAttachment(a) {
  if (!a) return;
  if (a.kind === 'image') {
    const src = a.previewUrl || a.dataUrl || (a.attId ? attachmentUrl(a.attId) : '');
    if (src) openLightbox(src);
    else toast('这张图已不在本地');
    return;
  }
  if (typeof a.text === 'string' && a.text) { openTextViewer(a); return; }
  if (a.attId) { window.open(attachmentUrl(a.attId), '_blank', 'noopener'); return; }
  if (a.dataUrl) { window.open(a.dataUrl, '_blank', 'noopener'); return; }
  if (a._file) { const url = URL.createObjectURL(a._file); window.open(url, '_blank', 'noopener'); setTimeout(() => URL.revokeObjectURL(url), 60000); return; }
  toast('文件已不在本地');
}

/** 纯文本附件预览（解析出来的 txt/md/csv 原文都在内存里，直接弹窗看，不依赖服务端） */
function openTextViewer(a) {
  const overlay = h('div', { class: 'file-preview' });
  const body = h('pre', { text: a.text });
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const copyBtn = h('button', { class: 'btn sm ghost', type: 'button', text: t('copy') });
  copyBtn.addEventListener('click', async () => { const ok = await copyText(a.text); toast(ok ? t('copied') : '复制失败'); });
  const x = h('button', { class: 'icon-btn sm', type: 'button', title: '关闭' }, [iconEl('i-x')]);
  x.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.append(h('div', { class: 'panel' }, [
    h('div', { class: 'head' }, [
      iconEl('i-file'),
      h('span', { class: 'name', text: a.name || '文本' }),
      h('span', { class: 'size', text: formatBytes((a.size || a.text.length)) }),
      h('div', { class: 'spacer' }),
      copyBtn, x,
    ]),
    h('div', { class: 'body' }, [body]),
  ]));
  document.body.append(overlay);
  document.addEventListener('keydown', onKey);
}

/** 消息里的附件栅格。editable=true 时每格右上角带「移除」，用于编辑消息时管理附件 */
function attachGridView(atts, { editable = false, onChange = null } = {}) {
  const grid = h('div', { class: 'attach-grid' });
  for (const a of atts) {
    let cell;
    if (a.kind === 'image' && (a.dataUrl || a.previewUrl || a.attId)) {
      const src = a.previewUrl || a.dataUrl || attachmentUrl(a.attId);
      const img = h('img', { src, alt: a.name || '' });
      cell = h('div', { class: 'attach-thumb', title: '点击查看大图' }, [img]);
      cell.addEventListener('click', () => openLightbox(img.src));
    } else {
      cell = h('div', { class: 'attach-file clickable', title: '点击查看文件' }, [
        iconEl('i-file'),
        h('span', { class: 'name', text: a.name || '文件' }),
        h('span', { class: 'size', text: formatBytes(a.size || 0) }),
      ]);
      cell.addEventListener('click', () => openAttachment(a));
    }
    if (editable) {
      cell.classList.add('editable');
      const rm = h('button', { class: 'attach-x', type: 'button', title: '移除' }, [iconEl('i-x')]);
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        const i = atts.indexOf(a);
        if (i >= 0) atts.splice(i, 1);
        onChange?.(atts);
      });
      cell.append(rm);
    }
    grid.append(cell);
  }
  return grid;
}

function usageLine(m, costOv) {
  const u = m.usage || {};
  const cost = costOv === undefined ? estimateCost(m) : costOv;
  const parts = [];
  if (u.prompt_tokens) parts.push(`${t('tokensIn')} ${u.prompt_tokens}`);
  if (u.completion_tokens) parts.push(`${t('tokensOut')} ${u.completion_tokens}`);
  if (u.prompt_cache_hit_tokens) parts.push(`${t('cacheHit')} ${u.prompt_cache_hit_tokens}`);
  if (u.completion_tokens_details?.reasoning_tokens) parts.push(`${t('tokensThink')} ${u.completion_tokens_details.reasoning_tokens}`);
  if (u.server_tool_use) {
    const s = u.server_tool_use;
    const n = (s.tool_search || 0) + (s.tool_fetch || 0) + (s.tool_image_search || 0);
    if (n) parts.push(t('toolsUsed', { n }));
  }
  const nodes = [h('span', { text: m.model || '' })];
  for (const p of parts) {
    nodes.push(h('span', { class: 'dot' }));
    nodes.push(h('span', { text: p }));
  }
  if (cost) {
    nodes.push(h('span', { class: 'dot' }));
    nodes.push(h('span', {
      text: `${t('estimated')} ${cost.text}（${cost.peak ? t('peakRate') : t('idleRate')}）`,
      title: cost.peak
        ? '按消息发送时段的价格估算（高峰：周一至周五 9:00-12:00 / 14:00-18:00 北京时间；法定节假日除外），发送后不再变动'
        : '按消息发送时段的价格估算（空闲时段），发送后不再变动',
    }));
  }
  // 点整行打开用量面板（上下文用量 ↔ token 使用）
  const meta = h('div', { class: 'msg-meta clickable', title: t('usageDetail') }, nodes);
  meta.addEventListener('click', () => {
    if (String(window.getSelection?.() || '').length) return;   // 正在选文字就不弹
    openUsagePanel(meta);
  });
  return meta;
}

/**
 * 峰谷计价：按「当前时段」取价（auto 时按北京时间判断；也可在设置里强制空闲/高峰）
 * 返回 { text, peak } 或 null
 * 峰谷状态由 refreshPeakState() 预热（含节假日 API），这里只读缓存，保持同步渲染。
 */
let peakState = null; // { peak, at }
async function refreshPeakState() {
  const mode = settings.peakMode || 'auto';
  if (mode !== 'auto') { peakState = { peak: mode === 'peak', at: Date.now() }; return; }
  let peak;
  try {
    const { isPeakNowAsync } = await import('./store.js');
    peak = await isPeakNowAsync();
  } catch { peak = isPeakNow(); }
  peakState = { peak, at: Date.now() };
  renderChat(); // 峰谷状态变了，费用显示要重算
}

function pickPrice(modelId, atMs) {
  const p = settings.prices || {};
  const key = String(modelId || settings.model).includes('pro') ? 'pro' : 'flash';
  const bucket = p[key] || {};
  const mode = settings.peakMode || 'auto';
  // auto 模式按「消息发送时刻」判断峰谷；强制模式仍按用户在设置里选的档
  const peak = mode === 'peak'
    || (mode === 'auto' && (atMs ? isPeakAt(atMs) : (peakState?.peak ?? isPeakNow())));
  const at = (k) => Number(bucket[k + (peak ? 'Peak' : 'Idle')]) || 0;
  return { peak, inMiss: at('miss'), inHit: at('hit'), out: at('out') };
}

/** 按当前设置与指定时刻算一次费用（不读快照） */
function computeCost(m, atMs) {
  const pr = pickPrice(m.model, atMs);
  if (!pr.inMiss && !pr.inHit && !pr.out) return null;
  const u = m.usage || {};
  const miss = u.prompt_cache_miss_tokens ?? u.prompt_tokens ?? 0;
  const hit = u.prompt_cache_hit_tokens ?? 0;
  const cmp = u.completion_tokens ?? 0;
  const cost = (miss * pr.inMiss + hit * pr.inHit + cmp * pr.out) / 1e6;
  if (!isFinite(cost) || cost <= 0) return null;
  const cur = settings.prices?.currency === 'USD' ? '$' : '¥';
  return {
    text: cur + cost.toFixed(cost < 0.01 ? 4 : 2),
    peak: pr.peak,
    value: cost,
    at: atMs || Date.now(),
  };
}

/** 收到 usage 那一刻把费用定档：此后不再随当前时间/改价重算（历史价格不回溯）。
 *  存进消息里，跟会话一起落盘。
 */
function stampCost(m, force = false) {
  if (!m || !m.usage) return;
  if (m.cost && !force) return;
  const c = computeCost(m, m.createdAt || Date.now());
  m.cost = c ? { text: c.text, value: c.value, peak: c.peak, at: c.at } : null;
}

function estimateCost(m) {
  if (m.cost && m.cost.text) return m.cost;              // 发送时已定档，直接用
  const c = computeCost(m, m.createdAt);                 // 老消息按发送时刻回算
  return c ? { text: c.text, peak: c.peak, value: c.value } : null;
}

/* -------------------- 上下文用量面板（含两条滑条） -------------------- */

/** token 数显示：<1000 原样，1 万以内 1 位小数 K，再往上取整 K，百万级 M */
function fmtTok(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 1000) return String(v);
  if (v < 10000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  if (v < 1048576) return Math.round(v / 1000) + 'K';
  return (v / 1048576).toFixed(2).replace(/\.?0+$/, '') + 'M';
}
/** 窗口大小显示：一律整数 K / M（128K、1M） */
function fmtWindow(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1048576) return (v / 1048576).toFixed(v % 1048576 ? 1 : 0).replace(/\.0$/, '') + 'M';
  return Math.round(v / 1024) + 'K';       // 32K/64K 这类档位按 1024 进位，别显示成 33K
}
/** 一条消息的 token 粗估（正文 + 附件文本/文件名） */
function msgTokens(m) {
  let t = estimateTokens(typeof m.content === 'string' ? m.content : '');
  for (const a of m.attachments || []) t += estimateTokens(a.text || a.name || '');
  return t;
}

const CTX_STEPS_K = [32, 64, 128, 256, 512, 1024];
/**
 * 分段顺序 = 请求里的真实排布。
 * tools 分两段：常驻工具（联网搜索/读网页/find_tool，开关不变就永远这几个）排在系统提示之后，
 * 它们是稳定前缀，缓存一直能命中；后加载工具（检索命中、find_tool 找到的）排在最后，
 * 每轮都可能换，放队尾不打断前面的缓存。
 */
const CTX_SEGS = [
  ['sys', '系统提示', 'seg-sys'],
  ['toolsStable', '常驻工具', 'seg-tools-stable'],
  ['hist', '历史对话', 'seg-hist'],
  ['tool', '工具结果', 'seg-tool'],
  ['input', '本轮输入', 'seg-input'],
  ['toolsDynamic', '后加载工具', 'seg-tools-dynamic'],
];

/* 服务端按「真正会发出去的请求」量 token；这里做缓存与节流。
 *
 * 两段式：先拿字符粗估（服务端 15ms 左右），立刻有数字可看；
 * 再在后台请求精确值（服务端分词线程池，真 BPE，不占主线程、结果按内容落盘缓存），
 * 回来就覆盖粗估。精确值同时写一份到 sessionStorage —— 刷新页面还能秒出。
 */
const measureCache = new Map();   // convId -> { seg, at, exact, sig }
const measureBusy = new Set();
const MEASURE_LS = 'dsbox.measure.v1';

/** 会话指纹：只用来判断「这份精确值还能不能复用」 */
function measureSig(conv) {
  const ms = conv ? visibleMessages(conv) : [];
  const last = ms.length ? ms[ms.length - 1] : null;
  return [ms.length, conv && conv.updatedAt, last ? last.id : ''].join('|');
}

function readMeasureStore() {
  try { return JSON.parse(sessionStorage.getItem(MEASURE_LS) || '{}') || {}; } catch { return {}; }
}

function saveMeasure(convId, rec) {
  try {
    const all = readMeasureStore();
    all[convId] = rec;
    // 只留最近 30 条，别把 sessionStorage 塞满
    const keys = Object.keys(all);
    if (keys.length > 30) for (const k of keys.slice(0, keys.length - 30)) delete all[k];
    sessionStorage.setItem(MEASURE_LS, JSON.stringify(all));
  } catch {}
}

function seedMeasureFromStore(conv) {
  if (!conv) return;
  const all = readMeasureStore();
  const rec = all[conv.id];
  if (!rec || !rec.seg) return;
  if (rec.sig === measureSig(conv) && !measureCache.has(conv.id)) measureCache.set(conv.id, rec);
}

function pingMeasure(conv) {
  if (!conv || measureBusy.has(conv.id)) return;
  const cached = measureCache.get(conv.id);
  const sig = measureSig(conv);
  if (cached && cached.exact && cached.sig === sig && Date.now() - cached.at < 5000) return;
  if (cached && !cached.exact && Date.now() - cached.at < 1200 && cached.sig === sig) return;
  measureBusy.add(conv.id);
  const done = (r, exact) => {
    if (r && r.seg) {
      const rec = { seg: r.seg, at: Date.now(), exact, sig };
      measureCache.set(conv.id, rec);
      if (exact) saveMeasure(conv.id, rec);
    }
    setTimeout(() => updateCtxChip(true), 0);
  };
  measureChat(conv.id, {}, { exact: false })
    .then((r) => { if (!(measureCache.get(conv.id) || {}).exact) done(r, false); })
    .catch(() => {})
    .then(() => measureChat(conv.id, {}, { exact: true }))
    .then((r) => done(r, true))
    .catch(() => {})
    .finally(() => measureBusy.delete(conv.id));
}

/** 汇总当前会话的上下文占用与 token 统计。
 *  分段来自服务端 /api/chat/measure（与发送共用同一份 buildPayload）；
 *  有最后一条 usage 时用它做精确锚点（prompt+completion），分段按比例缩放。 */
function convUsage() {
  const conv = currentConversation();
  // 当前选中分支链：conv.messages 里还有被放弃的旧版本，混进来会算到「上下文」里
  const msgs = conv ? visibleMessages(conv) : [];
  const e = eff();
  const modelMax = modelInfo(e.model).context_window || 1048576;
  const limit = Number(settings.contextLimit) || 0;
  const maxCtx = limit > 0 ? Math.min(limit, modelMax) : modelMax;

  let anchorIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const u = msgs[i].role === 'assistant' ? msgs[i].usage : null;
    if (u && u.prompt_tokens) { anchorIdx = i; break; }
  }

  // 真实请求构成：和发送走同一套 buildPayload（含 tools 定义、reasoning_content、latest_reminder）。
  // 历史必须用「当前选中的分支链」，不能拿 conv.messages —— 那里还躺着没被选中的旧版本回答。
  const chain = msgs;
  const lastUserMsg = [...chain].reverse().find((m) => m.role === 'user');
  const usedTools = [];
  const foundTools = [];
  for (const m of chain) {
    for (const tc of m.toolCalls || []) if (tc?.function?.name) usedTools.push(tc.function.name);
    for (const rec of m.toolResults || []) {
      if (rec?.name !== 'find_tool') continue;
      const data = typeof rec.data === 'string' ? (() => { try { return JSON.parse(rec.data); } catch { return null; } })() : rec.data;
      if (Array.isArray(data?.names)) foundTools.push(...data.names);
    }
  }
  let seg;
  if (conv && !measureCache.has(conv.id)) seedMeasureFromStore(conv);
  const cached = conv ? measureCache.get(conv.id) : null;
  if (cached) {
    seg = cached.seg;
  } else {
    // 服务端测量还没回来：先给粗估，面板不能因此打不开
    pingMeasure(conv);
    seg = { sys: estimateTokens(e.systemPrompt || '') + 160, toolsStable: 0, toolsDynamic: 0, hist: 0, tool: 0, input: 0 };
    msgs.forEach((m, i) => {
      const tk = msgTokens(m);
      if (m.role === 'tool') seg.tool += tk;
      else if (m.role === 'user') { if (i === msgs.length - 1) seg.input += tk; else seg.hist += tk; }
      else seg.hist += tk;
    });
  }
  void lastUserMsg; void usedTools; void foundTools;

  let after = 0;
  if (anchorIdx >= 0) for (let i = anchorIdx + 1; i < msgs.length; i++) after += msgTokens(msgs[i]);
  const exact = anchorIdx >= 0;
  const estSum = seg.sys + seg.toolsStable + seg.toolsDynamic + seg.hist + seg.tool + seg.input;
  const used = exact
    ? (msgs[anchorIdx].usage.prompt_tokens || 0) + (msgs[anchorIdx].usage.completion_tokens || 0) + after
    : estSum;

  const scale = estSum > 0 ? used / estSum : 0;

  const tok = { prompt: 0, completion: 0, hit: 0, miss: 0, think: 0, cost: 0, answers: 0, calls: 0 };
  for (const m of msgs) {
    if (m.role === 'assistant' && m.usage) {
      const u = m.usage;
      tok.answers++;
      tok.prompt += u.prompt_tokens || 0;
      tok.completion += u.completion_tokens || 0;
      tok.hit += u.prompt_cache_hit_tokens || 0;
      tok.miss += u.prompt_cache_miss_tokens || 0;
      tok.think += u.completion_tokens_details?.reasoning_tokens || 0;
      const c = estimateCost(m);
      if (c) tok.cost += c.value || 0;
    }
    tok.calls += (m.toolCalls || []).length + (m.serverToolCalls || []).length;
  }
  tok.currency = settings.prices?.currency === 'USD' ? '$' : '¥';

  return {
    msgs, maxCtx, modelMax, limit, used, exact,
    segs: CTX_SEGS.map(([key, label, cls]) => ({ key, label, cls, tokens: Math.round(seg[key] * scale) })),
    tok,
  };
}

/**
 * 通用滑条：滑点左边填色 + 滑点可跟手拖动，点击/键盘切换时带滑行动画。
 * （原生 range 的拇指没法做过渡，所以拇指自己画，原生的只留透明热区）
 * 返回 { el, value(), set(v), refresh(), setDisabled(b) }
 */
function makeSlider({ max, value = 0, dots = false, ariaLabel = '', onInput, onChange }) {
  const wrap = h('div', { class: 'ds-range' });
  const fill = h('div', { class: 'ds-range-fill' });
  const thumb = h('div', { class: 'ds-range-thumb' });
  const input = h('input', {
    class: 'ds-range-input', type: 'range', min: '0', max: String(max), step: '1', value: String(value),
  });
  if (ariaLabel) input.setAttribute('aria-label', ariaLabel);
  wrap.append(fill, thumb);
  const dotEls = [];
  if (dots) {
    const box = h('div', { class: 'ds-range-dots' });
    for (let i = 0; i <= max; i++) { const d = h('i', { class: 'ds-range-dot' }); dotEls.push(d); box.append(d); }
    wrap.append(box);
  }
  wrap.append(input);

  const val = () => Number(input.value) || 0;
  const gutter = 17;                       // 滑点半径：滑点中心只在 [17, w-17] 之间跑
  function metrics() {
    const w = wrap.clientWidth || 296;
    return { w, span: Math.max(1, w - gutter * 2) };
  }
  function xOf(v, m = metrics()) { return gutter + m.span * (max ? v / max : 0); }
  function paintX(x, animate) {
    wrap.classList.toggle('anim', animate !== false);
    // 填充从底条左端（left:2）画到滑点中心 x；只有滑点真正在最左顶点时才收成 0。
    // 注意必须看滑点实际位置 x，不能看档位值 val()：拖动中滑点已离开顶点但档位还没跳，
    // 用 val() 会把填充误清零，出现「拖到一半颜色突然消失」。
    // 底条两端各缩进 2px 后，端点圆角圆心正好落在滑点中心，最左/最右档都不会露边。
    fill.style.width = x <= gutter ? '0px' : Math.max(0, x - 2) + 'px';
    thumb.style.left = x + 'px';
  }
  function paint(animate) {
    const m = metrics();
    paintX(xOf(val(), m), animate);
    dotEls.forEach((d, i) => { d.style.left = xOf(i, m) + 'px'; });
  }
  function setValue(v, { animate = true, silent = false } = {}) {
    const next = Math.min(max, Math.max(0, Math.round(v)));
    const changed = next !== val();
    input.value = String(next);
    paint(animate);
    if (changed && !silent) onInput?.(next);
    return next;
  }

  /* 拖拽自己算：原生 range 的拇指没法做过渡，而且按「档位」跳，跟不住鼠标 */
  let dragging = false;
  function pointerToX(clientX) {
    const r = wrap.getBoundingClientRect();
    const m = { w: r.width, span: Math.max(1, r.width - gutter * 2) };
    const x = Math.min(r.width - gutter, Math.max(gutter, clientX - r.left));
    return { x, m, v: Math.round(((x - gutter) / m.span) * max) };
  }
  function follow(clientX) {
    const { x, v } = pointerToX(clientX);
    paintX(x, false);                       // 跟手：不加过渡
    if (v !== val()) { input.value = String(v); onInput?.(v); }
  }
  function release() {
    if (!dragging) return;
    dragging = false;
    const v = val();
    paint(true);                            // 松手：从当前位置滑到该档位
    onChange?.(v);
  }

  wrap.addEventListener('pointerdown', (e) => {
    if (input.disabled || e.button > 0) return;
    e.preventDefault();                     // 关掉原生拖拽，改由自己算（否则按档位跳）
    dragging = true;
    try { wrap.setPointerCapture(e.pointerId); } catch { /* 老浏览器忽略 */ }
    input.focus({ preventScroll: true });
    follow(e.clientX);
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    follow(e.clientX);
  });
  wrap.addEventListener('pointerup', () => { release(); });
  wrap.addEventListener('pointercancel', () => { release(); });

  // 键盘（方向键 / Home / End）走原生 input 事件，这里带过渡重排
  input.addEventListener('input', () => { if (!dragging) setValue(val(), { animate: true, silent: false }); });
  input.addEventListener('change', () => { if (!dragging) { paint(true); onChange?.(val()); } });

  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => paint(false)).observe(wrap);
  requestAnimationFrame(() => paint(false));

  return {
    el: wrap,
    value: val,
    set(v, animate = true) { setValue(v, { animate, silent: true }); },
    refresh: (animate = false) => paint(animate),
    setDisabled(b) {
      input.disabled = Boolean(b);
      wrap.classList.toggle('is-disabled', Boolean(b));
    },
  };
}

/** 上下文用量面板：上面用量条，底下「总上下文上限」与「思考强度」两条滑条 */
function openUsagePanel(anchor) {
  if (state.menu && state.menuAnchor === anchor) { closeMenu(); return; }
  const data = convUsage();

  const pct = data.maxCtx ? Math.min(100, (data.used / data.maxCtx) * 100) : 0;
  const pctEl = h('b', { class: 'usage-pct', text: pct.toFixed(pct >= 10 ? 0 : 1) + '%' });
  const usedEl = h('span', { class: 'usage-used', text: `已使用 ${fmtTok(data.used)} / ${fmtWindow(data.maxCtx)}` });
  const barEl = h('div', { class: 'usage-bar' });
  const legendEl = h('div', { class: 'usage-legend' });
  const ctxLabel = h('div', { class: 'usage-slider-label' });
  const effortLabel = h('div', { class: 'usage-slider-label' });
  const hintEl = h('div', { class: 'usage-hint' });

  // 上限滑条：最后一档 = 模型默认（存 0）
  const stepsK = CTX_STEPS_K.slice();
  const modelK = Math.max(1, Math.round(data.modelMax / 1024));
  if (!stepsK.includes(modelK)) stepsK.push(modelK);
  stepsK.sort((a, b) => a - b);
  const curK = Math.round((data.limit > 0 ? data.limit : data.modelMax) / 1024);

  const EFFORTS = ['low', 'high', 'max'];
  const effNames = { low: t('effortLow'), high: t('effortHigh'), max: t('effortMax') };
  const effIdx = Math.max(0, EFFORTS.indexOf(eff().effort || 'high'));

  const ctxS = makeSlider({
    max: stepsK.length - 1,
    value: Math.max(0, stepsK.indexOf(curK)),
    ariaLabel: '总上下文上限',
    onInput: (v) => {
      const k = stepsK[v] || modelK;
      ctxLabel.textContent = `${fmtWindow(k * 1024)} 上下文 · ${k >= modelK ? '默认' : '自定义'}`;
    },
    onChange: (v) => {
      const k = stepsK[v] || modelK;
      saveSettings({ contextLimit: k >= modelK ? 0 : k * 1024 });
      paint();
      updateCtxChip(true);
    },
  });
  const effortS = makeSlider({
    max: 2,
    value: effIdx,
    dots: true,
    ariaLabel: t('reasoningEffort'),
    onInput: (v) => { effortLabel.textContent = `${t('reasoningEffort')} · ${effNames[EFFORTS[v] || 'high']}`; },
    onChange: (v) => {
      const lv = EFFORTS[v] || 'high';
      setEffective('effort', lv);
      effortLabel.textContent = `${t('reasoningEffort')} · ${effNames[lv]}`;
    },
  });

  function paint() {
    const d = convUsage();
    const p = d.maxCtx ? Math.min(100, (d.used / d.maxCtx) * 100) : 0;
    pctEl.textContent = p.toFixed(p >= 10 ? 0 : 1) + '%';
    usedEl.textContent = `已使用 ${fmtTok(d.used)} / ${fmtWindow(d.maxCtx)}`;
    // 只有真正占了 token 的段才画进条里：0 宽的段不画，免得留下 2px 的空隙
    barEl.replaceChildren(...d.segs.filter((s) => s.tokens > 0).map((s) => {
      const w = d.maxCtx ? Math.max(0, (s.tokens / d.maxCtx) * 100) : 0;
      const el = h('i', { class: 'usage-seg ' + s.cls });
      el.style.width = Math.max(w, 0.6) + '%';
      el.title = `${s.label} 约 ${fmtTok(s.tokens)} tokens`;
      return el;
    }));
    legendEl.replaceChildren(...d.segs.map((s) => {
      const share = d.used ? Math.round((s.tokens / d.used) * 100) : 0;
      return h('div', { class: 'usage-legend-row' }, [
        h('i', { class: 'usage-dot ' + s.cls }),
        h('span', { class: 'lbl', text: s.label }),
        h('span', { class: 'val', text: fmtTok(s.tokens) }),
        h('span', { class: 'pct', text: share + '%' }),
      ]);
    }));
    const k = stepsK[ctxS.value()] || modelK;
    ctxLabel.textContent = `${fmtWindow(k * 1024)} 上下文 · ${k >= modelK ? '默认' : '自定义'}`;
    hintEl.textContent = d.limit
      ? '超出上限的旧对话会在发送时按整轮截断'
      : '默认使用模型完整窗口，不做截断';
    effortLabel.textContent = `${t('reasoningEffort')} · ${effNames[EFFORTS[effortS.value()] || 'high']}`;
  }

  const closeBtn = h('button', { class: 'icon-btn sm', type: 'button', title: '关闭', 'aria-label': '关闭' }, [iconEl('i-x')]);
  closeBtn.addEventListener('click', () => closeMenu());

  const panel = h('div', { class: 'usage-panel' }, [
    h('div', { class: 'usage-head' }, [h('span', { class: 'usage-title', text: '上下文用量' }), closeBtn]),
    h('div', { class: 'usage-top' }, [pctEl, usedEl]),
    barEl,
    legendEl,
    h('div', { class: 'usage-sep' }),
    ctxLabel,
    ctxS.el,
    hintEl,
    effortLabel,
    effortS.el,
    h('div', { class: 'usage-foot', text: `本会话 输入 ${fmtTok(data.tok.prompt)} · 输出 ${fmtTok(data.tok.completion)} · 预估 ${data.tok.currency}${data.tok.cost.toFixed(data.tok.cost < 0.01 ? 4 : 2)}` }),
  ]);
  paint();                       // 先填内容再定位：否则面板会长高、把底边顶出视口
  showMenu(anchor, [panel], 'up');
  if (!eff().thinking) {
    effortS.setDisabled(true);
    effortLabel.textContent = `${t('reasoningEffort')} · 深度思考已关闭`;
  }
  // 面板插进 DOM 后宽度才确定，这里重排一次填充与滑点位置
  ctxS.refresh(false); effortS.refresh(false);
}

/** 输入框下方那颗「上下文 xx / yy」小胶囊，点开就是用量面板 */
let ctxChipAt = 0;
function mountCtxChip() {
  if (els.ctxChip || !els.foot) return;
  const txt = h('span', { class: 'txt' });
  const chev = iconEl('i-chevron', 'icon');
  const btn = h('button', {
    class: 'ctx-chip hidden', type: 'button',
    title: '查看上下文用量（可调上下文上限与思考强度）',
    'aria-haspopup': 'dialog',
  }, [txt, chev]);
  btn.addEventListener('click', () => openUsagePanel(btn));
  els.foot.append(btn);
  els.ctxChip = btn;
  els.ctxChipText = txt;
  updateCtxChip(true);
}
function updateCtxChip(force = false) {
  if (!els.ctxChip) return;
  const now = Date.now();
  if (!force && now - ctxChipAt < 500) return;   // 流式渲染很频繁，半秒最多算一次
  ctxChipAt = now;
  const d = convUsage();
  const on = d.used > 0 && d.msgs.length > 0;
  els.ctxChip.classList.toggle('hidden', !on);
  if (!on) return;
  const pct = d.maxCtx ? Math.min(100, (d.used / d.maxCtx) * 100) : 0;
  (els.ctxChipText || els.ctxChip).textContent = `上下文 ${fmtTok(d.used)} / ${fmtWindow(d.maxCtx)} · ${pct.toFixed(pct >= 10 ? 0 : 1)}%`;
}


/** 合并多轮「纯工具」往返的用量，输出一行统计（token 求和、费用相加） */
function usageLineMerged(msgs) {
  let prompt = 0; let completion = 0; let hit = 0; let think = 0;
  let cost = 0; let peak = false;
  for (const m of msgs) {
    const u = m.usage || {};
    prompt += u.prompt_tokens || 0;
    completion += u.completion_tokens || 0;
    hit += u.prompt_cache_hit_tokens || 0;
    think += u.completion_tokens_details?.reasoning_tokens || 0;
    const c = estimateCost(m);
    if (c) { cost += c.value || 0; peak = peak || c.peak; }
  }
  const cur = settings.prices?.currency === 'USD' ? '$' : '¥';
  const costOv = cost > 0 ? { text: cur + cost.toFixed(cost < 0.01 ? 4 : 2), peak } : null;
  return usageLine({
    model: msgs[msgs.length - 1].model || '',
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      prompt_cache_hit_tokens: hit,
      completion_tokens_details: { reasoning_tokens: think },
    },
  }, costOv);
}

/** 分支切换器（官方 BranchSwitcher：28 高，两侧箭头 + 1/2 计数） */
function branchSwitcher(conv, m, versions) {
  const v = versions?.get(m.id);
  if (!v || v.ids.length <= 1) return null;

  // 生成中不能切：服务端 run 正按它自己的链继续落盘，本地 selectVersion 会被
  // replaceConversations 的 activeRuns 保护吃掉（只并元字段），切了也白切
  const busy = isConvRunning(conv.id);
  const go = (id) => {
    if (!id) return;
    selectVersion(conv, id);
    saveConversations();
    renderChat();
    renderSidebar();
    updateCtxChip(true);   // 切分支后上下文用量跟着换
  };
  const mk = (iconCls, title, disabled, onClick) => {
    const b = h('button', { class: 'branch-arrow ' + iconCls, type: 'button', title, 'aria-label': title }, [iconEl('i-chevron')]);
    if (disabled) b.disabled = true;
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  };
  const tip = busy ? '生成中不能切换分支，等这一轮结束' : '';
  return h('div', { class: 'branch-switcher', title: tip || t('messageVersions') }, [
    mk('prev', tip || t('previousVersion'), busy || v.index <= 0, () => go(v.ids[v.index - 1])),
    h('span', { class: 'count', text: `${v.index + 1} / ${v.ids.length}` }),
    mk('next', tip || t('nextVersion'), busy || v.index >= v.ids.length - 1, () => go(v.ids[v.index + 1])),
  ]);
}

function actBtn(iconId, label, fn) {
  const b = h('button', { class: 'act-btn', type: 'button' }, [iconEl(iconId), h('span', { text: label })]);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    try { await fn(b); } catch (err) { toast(err.message || String(err)); }
  });
  return b;
}

function iconEl(id, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', ('icon ' + cls).trim());
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}

/* ------------------------------ 发送流程 ------------------------------ */
function updateComposerState() {
  const hasText = els.prompt.value.trim().length > 0 || state.attachments.some((a) => a.ready !== false);
  // 工具执行阶段也是「忙」：必须显示停止按钮，且点发送要能打断，不能当成新消息发出
  els.send.disabled = !state.busy && !hasText;
  els.send.classList.toggle('stop', state.busy);
  els.send.innerHTML = `<svg class="icon"><use href="#${state.busy ? 'i-stop' : 'i-arrow-up'}"/></svg>`;
  els.send.title = state.busy ? t('stopGen') : t('send');
  const e = eff();
  els.think.classList.toggle('on', Boolean(e.thinking));
  els.think.setAttribute('aria-pressed', String(Boolean(e.thinking)));
  els.search.classList.toggle('on', Boolean(e.search));
  els.search.setAttribute('aria-pressed', String(Boolean(e.search)));
  els.tools.classList.toggle('on', Boolean(e.localTools));
  els.tools.setAttribute('aria-pressed', String(Boolean(e.localTools)));
  // 联网搜索 / 阅读链接 与本地工具在 API 侧互斥：只有「官方」联网模式才禁用本地工具
  const officialWeb = (e.searchMode === 'official') && (Boolean(e.search) || Boolean(e.readUrl));
  const toolsGated = capabilitySettings(currentConversation()).localTools === false;
  els.tools.classList.toggle('disabled', officialWeb || toolsGated);
  els.tools.disabled = officialWeb || toolsGated;
  els.tools.title = toolsGated
    ? '本地工具已在设置中关闭：设置 → 生成 → 本地工具（function calling）'
    : officialWeb
      ? '官方联网工具与本地工具不能同时使用（接口限制），可在设置 → 生成里切换为「本地联网」'
      : '本地工具：余额 / 模型 / 时间 / 历史搜索 / 用量 / 联网搜索';
  els.effort.classList.toggle('hidden', !e.thinking);
  const effortName = { low: t('effortLow'), high: t('effortHigh'), max: t('effortMax') }[e.effort || 'high'];
  els.effortLabel.textContent = effortName || (e.effort || 'high');
  els.modelName.textContent = modelInfo(e.model).name || e.model;
  els.mockBadge.classList.toggle('hidden', !settings.mock);
  els.streamBadge.classList.toggle('hidden', !state.busy);
  // 离线（服务没应答，用的是本地快照）时优先显示离线标记，别被「未配置 Key」盖掉
  if (isOfflineMode()) {
    els.keyHint.textContent = '离线';
    els.prompt.disabled = true;
    els.send.disabled = true;
    return;
  }
  els.keyHint.textContent = hasApiKey() ? '' : (settings.mock ? '演示' : t('noKeyBalance'));
}

/* ------------------------- 发送 / 服务端运行 ------------------------- */

let paintAt = 0;
/** 流式渲染节流：只刷当前这条气泡的正文与思考块 */
function paintLive(m) {
  if (!m) return;
  const now = performance.now();
  if (now - paintAt < 70) return;
  paintAt = now;
  const el = $(`.msg[data-id="${m.id}"]`);
  const host = el?.querySelector('.merged-answer') || null;
  const content = (host || el)?.querySelector('.md');
  if (!content) { renderChat(); return; }
  content.innerHTML = renderMarkdown(m.content, { annotations: m.annotations });
  content.classList.toggle('cursor', m.streaming);
  // 必须按 msgId 定位：合并气泡里可能同时存在前面工具轮的思考块
  const thinkBody = el?.querySelector(`.think[data-think-for="${m.id}"] .think-body`);
  if (thinkBody) thinkBody.textContent = m.reasoning;
  scrollToBottom();
}

function msgById(conv, id) {
  return (conv?.messages || []).find((m) => m.id === id) || null;
}

/** 按事件把服务端状态映射到本地消息与 DOM */
function applyChatEvent(event, data, ctx) {
  const conv = ctx.conv || currentConversation();
  if (!conv) return;
  switch (event) {
    case 'run.start': {
      state.runId = data.runId || null;
      // 前端已经乐观插入过这条 user 消息，按 id 去重，避免出现两条
      if (data.userMessage && !msgById(conv, data.userMessage.id)) {
        const pid = data.userMessage.parentId ?? data.parentId ?? null;
        const parentId = pid && msgById(conv, pid) ? pid : (chainTail(conv)?.id ?? null);
        appendBranch(conv, parentId, [data.userMessage]);
        conv.updatedAt = Date.now();
        // 只有真补插了才需要重建；平常这条已经在 DOM 里，重建纯属浪费
        if (!appendMessageNode(data.userMessage)) renderChat();
        scrollToBottom(true);
      }
      break;
    }
    case 'round.start': {
      const id = data.assistantId;
      let m = msgById(conv, id);
      let created = false;
      if (!m) {
        m = {
          id, role: 'assistant', content: '', reasoning: '', annotations: [],
          serverToolCalls: [], createdAt: Date.now(), streaming: true, model: eff().model,
        };
        // 用服务端给的挂载点（重新生成/编辑重发时是目标消息的父节点），
        // 找不到才退回当前链尾 —— 否则流式期间会错挂到旧回答下面
        const pid = data.parentId ?? null;
        appendBranch(conv, pid && msgById(conv, pid) ? pid : (chainTail(conv)?.id ?? null), [m]);
        created = true;
      }
      m.streaming = true;
      ctx.assistant = m;
      if (!created || !appendMessageNode(m)) renderChat();
      scrollToBottom(true);
      break;
    }
    case 'reasoning': {
      const m = msgById(conv, data.assistantId) || ctx.assistant;
      if (!m) break;
      m.reasoning = (m.reasoning || '') + (data.text || '');
      const el = $(`.msg[data-id="${m.id}"]`);
      const sel = `.think[data-think-for="${m.id}"]`;
      if (el && !el.querySelector(sel)) {
        const host = el.querySelector('.merged-answer') || el.querySelector('.body');
        const md = host?.querySelector('.md');
        if (host) host.insertBefore(thinkingView(m), md || host.firstChild);
      }
      el?.querySelector(sel)?.classList.add('streaming');
      paintLive(m);
      break;
    }
    case 'content': {
      const m = msgById(conv, data.assistantId) || ctx.assistant;
      if (!m) break;
      m.content = (m.content || '') + (data.text || '');
      paintLive(m);
      break;
    }
    case 'tool.call': {
      const m = msgById(conv, data.assistantId) || ctx.assistant;
      if (!m) break;
      m.toolResults = m.toolResults || [];
      m.pendingCalls = m.pendingCalls || {};
      m.pendingCalls[data.callId] = { name: data.name, args: data.args };
      renderChat();
      break;
    }
    case 'tool.result': {
      // 兜底也只能取当前分支链尾的助手消息，不能拿全量 messages 的最后一条
      const m = ctx.assistant || [...visibleMessages(conv)].reverse().find((x) => x.role === 'assistant');
      if (!m) break;
      m.toolResults = (m.toolResults || []).filter((r) => r.id !== data.callId);
      m.toolResults.push({ id: data.callId, name: data.name, args: data.args || '', content: data.text || '', ok: data.ok !== false, ms: data.ms || 0 });
      if (m.pendingCalls) delete m.pendingCalls[data.callId];
      renderChat();
      break;
    }
    case 'tool.delegate': {
      const m = ctx.assistant;
      if (!m) break;
      m.pendingCalls = m.pendingCalls || {};
      m.pendingCalls[data.callId] = { name: data.name, args: data.args, delegate: true };
      renderChat();
      break;
    }
    case 'server_tool_calls': {
      const m = ctx.assistant;
      if (!m) break;
      m.serverToolCalls = data.calls || [];
      renderChat();
      break;
    }
    case 'tool_event': {
      const e2 = data.event || {};
      const m = ctx.assistant;
      if (!m) break;
      if (e2.type === 'call_started' || e2.type === 'call_completed') {
        const step = Number(e2.step || 0);
        let target = (m.serverToolCalls || []).find((x) => x.index === step);
        if (!target) {
          target = { index: step, reasoning_content: '', calls: [] };
          m.serverToolCalls = m.serverToolCalls || [];
          m.serverToolCalls.push(target);
        }
        const call = { ...e2.call, index: target.calls.length };
        if (e2.type === 'call_completed') {
          const exist = target.calls.findIndex((c) => c.id === call.id);
          if (exist >= 0) target.calls[exist] = call; else target.calls.push(call);
        } else {
          target.calls.push(call);
        }
        renderChat();
      }
      break;
    }
    case 'annotations': {
      const m = ctx.assistant;
      if (!m) break;
      m.annotations = data.annotations || [];
      paintLive(m);
      break;
    }
    case 'usage': {
      const m = ctx.assistant;
      if (!m) break;
      m.usage = data.usage;
      stampCost(m, true);
      updateCtxChip(true);
      break;
    }
    case 'title':
      if (data.title) { conv.title = data.title; conv.titleFinal = true; renderSidebar(); }
      break;
    case 'refusal': {
      const m = ctx.assistant;
      if (m) m.refusal = data.message || t('refusal');
      break;
    }
    case 'round.end': {
      if (!data.message) break;
      let m = msgById(conv, data.message.id);
      if (!m) {
        // 服务端新建、本地还没收到的消息（如轮次上限的收尾回答）：挂到当前链尾
        m = {
          id: data.message.id, role: 'assistant', content: '', reasoning: '', annotations: [],
          serverToolCalls: [], createdAt: Date.now(), streaming: false,
        };
        appendBranch(conv, chainTail(conv)?.id ?? null, [m]);
      }
      const { message } = data;
      m.content = message.content || '';
      m.reasoning = message.reasoning || '';
      m.annotations = message.annotations || [];
      m.serverToolCalls = message.serverToolCalls || [];
      m.toolCalls = message.toolCalls || [];
      m.finishReason = message.finishReason || null;
      m.usage = message.usage || null;
      m.streaming = false;
      m.pendingCalls = {};
      if (m.usage) stampCost(m, true);
      ctx.assistant = m;
      renderChat();
      scrollToBottom();
      break;
    }
    case 'run.error': {
      const m = ctx.assistant;
      const msg = data.message || '生成失败';
      if (m) m.error = msg; else toast(msg);
      renderChat();
      break;
    }
    case 'run.abort': {
      const m = ctx.assistant;
      if (m) {
        m.aborted = true;
        m.streaming = false;
        if (!m.content && !m.reasoning) m.error = t('aborted');
      }
      renderChat();
      break;
    }
    case 'run.end': {
      if (data.reason === 'limit') toast(t('toolLimitHit', { n: data.rounds ?? '' }));
      break;
    }
    default:
      break;
  }
}

/* --------------------- 运行生命周期（可与视图解绑） --------------------- */

function isConvRunning(convId) {
  return Boolean(convId && runsByConv.has(convId));
}

/** 输入区状态跟着「当前会话」走，不是全局开关 */
function syncBusy() {
  const entry = state.currentId ? runsByConv.get(state.currentId) : null;
  state.busy = Boolean(entry);
  state.streaming = Boolean(entry);
  state.handle = entry?.handle || null;
  state.runId = entry?.runId || null;
  updateComposerState();
}

/** 切走：只断本地 SSE，**不**调 abortChat —— 服务端继续生成 */
function detachViewRun(convId) {
  const entry = convId ? runsByConv.get(convId) : null;
  if (!entry || entry.detached) return;
  entry.detached = true;
  try { entry.handle?.abort(); } catch { /* 已结束 */ }
  state.stopped = false;   // 「停止」只对当前视图有效，别带到别的会话
  watchDetached(entry);
}

/** 视图不在这个会话时，靠轮询确认 run 何时真正结束（结束后拉一次最新内容） */
function watchDetached(entry) {
  if (entry.poll) return;
  entry.poll = setInterval(async () => {
    if (runsByConv.get(entry.convId) !== entry) {
      clearInterval(entry.poll); entry.poll = null; return;
    }
    const st = await statusChat(entry.convId).catch(() => null);
    const live = (st?.runs || []).find((r) => r.runId === entry.runId);
    const running = live && (live.state === 'running' || live.state === 'delegating');
    if (running) return;
    clearInterval(entry.poll); entry.poll = null;
    entry.detached = false;      // 交回正常收尾路径
    await finishRun(entry);
  }, 2000);
}

/** run 收尾：删登记、以服务端为真相源拉回会话、按需刷新界面 */
async function finishRun(entry) {
  if (entry.poll) { clearInterval(entry.poll); entry.poll = null; }
  // 视图切走了但服务端还在跑：保留登记，交给 watchDetached
  if (entry.detached && runsByConv.get(entry.convId) === entry) {
    const st = await statusChat(entry.convId).catch(() => null);
    const live = (st?.runs || []).find((r) => r.runId === entry.runId);
    if (live && (live.state === 'running' || live.state === 'delegating')) {
      watchDetached(entry);
      return;
    }
  }
  runsByConv.delete(entry.convId);
  const isCurrent = state.currentId === entry.convId;
  if (entry.ctx.assistant) entry.ctx.assistant.streaming = false;
  // 用户点过停止：服务端收到 abort 后还要一会儿才把 streaming 落成 false，稍等再拉
  if (state.stopped) await new Promise((r) => setTimeout(r, 400));
  try { await refreshConversation(entry.convId); } catch { /* 拉不到就保持本地 */ }
  saveConversations();
  if (isCurrent) {
    state.busy = false;
    state.streaming = false;
    state.stopped = false;
    state.runId = null;
    state.handle = null;
    updateComposerState();
    renderChat();
    renderSidebar();
  }
  autoBalance();
}

/** 发起一次服务端运行，并负责 UI 忙闲状态（成功失败都会收尾） */
async function startRun({ conv, mode, input, targetId = null }) {
  if (isConvRunning(conv.id)) { toast('这条对话还在生成中'); return; }
  const ctx = { conv, assistant: null };
  // 新建的会话必须先在服务端存在，否则 /api/chat/stream 会 404
  if (!(await pushConversation(conv))) {
    toast('会话保存失败，请重试');
    return;
  }
  const entry = { convId: conv.id, runId: null, handle: null, ctx, detached: false, poll: null };
  runsByConv.set(conv.id, entry);
  state.busy = true;
  state.streaming = true;
  state.stopped = false;
  updateComposerState();

  const handle = startChat({
    convId: conv.id,
    mode,
    input,
    targetId,
    onEvent: (ev, data) => {
      if (ev === 'run.start' && data?.runId) entry.runId = data.runId;
      applyChatEvent(ev, data, ctx);
    },
    onError: (err) => {
      if (ctx.assistant) ctx.assistant.error = err.message;
      else toast(err.message);
      if (state.currentId === conv.id) renderChat();
    },
  });
  entry.handle = handle;
  if (state.currentId === conv.id) state.handle = handle;

  try {
    await handle.done;
  } finally {
    await finishRun(entry);
  }
}

/** 切回（或刷新后）发现服务端还有 run：先拉最新内容，再重新附着到它的流 */
async function resumeIfRunning(convId) {
  if (!convId) return;
  const entry = runsByConv.get(convId);
  if (entry) {
    if (!entry.detached) return;                 // 本来就附着着
    await refreshConversation(convId).catch(() => {});
    saveConversations();
    if (state.currentId !== convId) return;
    renderChat();
    attachRun(convId, entry.runId);
    return;
  }
  // 本地没登记：可能是刷新过页面，或另一个标签页发起的
  const st = await statusChat(convId).catch(() => null);
  const live = (st?.runs || []).find((r) => r.state === 'running' || r.state === 'delegating');
  if (!live || !live.runId) return;
  await refreshConversation(convId).catch(() => {});
  saveConversations();
  if (state.currentId !== convId) return;
  renderChat();
  attachRun(convId, live.runId);
}

/** 重新挂到一个正在跑的 run 上 */
async function attachRun(convId, runId) {
  const conv = getConversation(convId);
  if (!conv || !runId) return;
  const old = runsByConv.get(convId);
  if (old) {
    if (old.poll) { clearInterval(old.poll); old.poll = null; }
    try { old.handle?.abort(); } catch { /* 已结束 */ }
  }

  const ctx = { conv, assistant: null };
  const entry = { convId, runId, handle: null, ctx, detached: false, poll: null };
  runsByConv.set(convId, entry);
  state.busy = true;
  state.streaming = true;
  state.stopped = false;
  updateComposerState();

  const handle = attachChat({
    runId,
    onEvent: (ev, data) => {
      if (ev === 'run.attach') { applyAttachSnapshot(conv, data, ctx); return; }
      applyChatEvent(ev, data, ctx);
    },
    onError: (err) => {
      if (err.code === 'ENORUN') {
        // 服务端已经没有这个 run（已结束 / 进程重启过）：拉一次最新内容收尾
        runsByConv.delete(convId);
        refreshConversation(convId).then(() => {
          saveConversations();
          if (state.currentId === convId) { syncBusy(); renderChat(); renderSidebar(); }
        }).catch(() => {});
        return;
      }
      if (ctx.assistant) ctx.assistant.error = err.message;
      if (state.currentId === convId) renderChat();
    },
  });
  entry.handle = handle;
  if (state.currentId === convId) state.handle = handle;

  try {
    await handle.done;
  } finally {
    await finishRun(entry);
  }
}

/** 附着快照：把本地那条 assistant 校正成服务端此刻的样子 */
function applyAttachSnapshot(conv, data, ctx) {
  const snap = data?.message;
  if (!snap || !snap.id) { ctx.assistant = null; return; }
  let m = msgById(conv, snap.id);
  if (!m) {
    m = {
      id: snap.id, role: 'assistant', content: '', reasoning: '', annotations: [],
      serverToolCalls: [], createdAt: Date.now(), streaming: true,
    };
    // 服务端快照带 parentId 时按它的位置挂，别硬接到当前链尾（可能是别的分支的 run）
    const pid = snap.parentId ?? null;
    appendBranch(conv, pid && msgById(conv, pid) ? pid : (chainTail(conv)?.id ?? null), [m]);
  }
  m.content = snap.content || '';
  m.reasoning = snap.reasoning || '';
  m.streaming = snap.streaming !== false;
  if (snap.annotations) m.annotations = snap.annotations;
  if (snap.serverToolCalls) m.serverToolCalls = snap.serverToolCalls;
  if (Array.isArray(snap.toolResults)) m.toolResults = snap.toolResults;
  ctx.assistant = m;
  if (state.currentId === conv.id) { renderChat(); scrollToBottom(); }
}

async function sendMessage({ continueMode = false, prefix = '' } = {}) {
  // 停止请求还没走完（工具执行无法中断）时再点一次，不能顺手当成「发送新消息」
  if (state.busy || state.stopped) {
    if (state.busy && !state.stopped) stopStreaming();
    return;
  }
  const text = els.prompt.value.trim();
  if (!text && !state.attachments.length && !continueMode) return;
  if (!hasApiKey() && !settings.mock) {
    toast(t('needKey'));
    openSettings({ onChange: onSettingsChange });
    return;
  }

  const broken = state.attachments.filter((a) => a.error);
  if (broken.length) {
    toast(`${broken[0].name}：${broken[0].error}`);
    return;
  }
  const pendingAtt = state.attachments.filter((a) => a.ready === false);
  if (pendingAtt.length) {
    toast(t('uploading'));
    return;
  }
  // 欢迎页还没建会话：先建一个再发
  const conv = ensureConversation();
  normalizeConv(conv);

  if (!conv.title) conv.title = toPlainText(text).slice(0, 28) || '新对话';
  state.currentId = conv.id;
  syncRoute();

  const attachments = state.attachments.map((a) => ({ ...a }));
  state.attachments = [];
  renderTray();
  els.prompt.value = '';
  draftText.delete(conv.id);
  autoGrow();

  // 乐观插入：先把用户这句话挂上链并渲染，不等服务端第一帧
  // （不管之前翻在哪一页，发新消息都回到最后一页跟随输出）
  state.chatPage = 0;
  state.followBottom = true;
  const userMsg = { id: uid('u'), role: 'user', content: text, attachments, createdAt: Date.now() };
  appendBranch(conv, chainTail(conv)?.id ?? null, [userMsg]);
  conv.updatedAt = Date.now();
  renderSidebar();
  if (!appendMessageNode(userMsg)) renderChat();
  scrollToBottom(true);

  await startRun({ conv, mode: 'send', input: { text, attachments, clientId: userMsg.id } });
}

function renderToolCardsLive(refs, assistant) {
  if (!refs.el) return;
  const host = refs.answerHost || refs.el.querySelector('.body');
  let node = host.querySelector('.tool-cards');
  if (!node) {
    node = h('div', { class: 'tool-cards' });
    const md = host.querySelector('.md');
    host.insertBefore(node, md || host.firstChild);
  }
  node.replaceWith(toolCardsView(assistant.serverToolCalls));
  scrollToBottom();
}

function stopStreaming() {
  const entry = state.currentId ? runsByConv.get(state.currentId) : null;
  if (!state.busy && !state.stopped && !entry) return;
  // 服务端 run 有两个阶段：读流（可被 abort 打断）与工具执行（普通 async，只能靠标志位）。
  // 两个都要通知：先让本地连接断开，再让服务端把这一轮收掉。
  state.stopped = true;
  entry?.handle?.abort();
  const runId = entry?.runId || state.runId;
  if (runId) abortChat(runId).catch(() => {});
  // 只停读流，不把 busy 清掉：按钮保持「停止」直到 run 真正收尾。
  state.streaming = false;
  updateComposerState();
  document.querySelectorAll('.msg .md.cursor').forEach((n) => n.classList.remove('cursor'));
  document.querySelectorAll('.think.streaming').forEach((n) => n.classList.remove('streaming'));
}


/** 截断历史时去掉悬空的工具调用/结果，避免 API 收到孤立的 tool 消息 */
function trimToolArtifacts(conv) {
  const orphan = (m) => m && (m.role === 'tool' || ((m.toolCalls || []).length && !m.content));
  while (conv.messages.length && orphan(conv.messages[conv.messages.length - 1])) conv.messages.pop();
}

async function regenerate(m) {
  const conv = currentConversation();
  if (!conv) return;
  normalizeConv(conv);
  state.chatPage = 0;          // 重生成后回到最后一页看新回答
  state.followBottom = true;
  // 旧回答保留，服务端会在同一父节点下挂一条新分支（版本切换器照旧可用）
  await startRun({ conv, mode: 'regenerate', targetId: m.id });
}

async function continueGeneration(m) {
  if (state.streaming) return;
  const conv = currentConversation();
  if (!conv) return;
  if (settings.search || settings.readUrl) {
    toast('联网工具开启时无法续写，请先关闭「智能搜索」');
    return;
  }
  // 用这条 assistant 作为前缀走 beta 接口：只把它的子链断开，不删任何消息
  normalizeConv(conv);
  cutAfter(conv, m.id);
  m.streaming = true;
  state.chatPage = 0;          // 续写后回到最后一页看新内容
  state.followBottom = true;
  renderChat();
  await startRun({ conv, mode: 'continue', targetId: m.id });
}

function startEdit(m) {
  const conv = currentConversation();
  if (!conv) return;
  const wrap = $(`.msg[data-id="${m.id}"]`);
  if (!wrap) return;
  const box = h('div', { class: 'edit-box' });
  const ta = h('textarea', {});
  ta.value = m.content;
  const actions = h('div', { class: 'edit-actions' });
  const cancel = h('button', { class: 'btn sm ghost', type: 'button', text: t('cancel') });
  const save = h('button', { class: 'btn sm primary', type: 'button', text: t('save') + ' & ' + t('regenerate') });
  actions.append(cancel, save);
  // 编辑时也要能管理附件：显示缩略图/文件卡，点开可看，右上角 ✕ 移除（保存时按剩下的走）
  const editAtts = (m.attachments || []).map((a) => ({ ...a }));
  const attsBox = h('div', { class: 'edit-atts' });
  const paintAtts = () => {
    attsBox.replaceChildren();
    if (!editAtts.length) return;
    attsBox.append(attachGridView(editAtts, { editable: true, onChange: paintAtts }));
  };
  paintAtts();
  if (editAtts.length) box.append(attsBox);
  box.append(ta, actions);
  wrap.replaceChildren(box);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.style.height = Math.min(320, ta.scrollHeight + 8) + 'px';
  // 与主输入框同一套语义：Enter 发送（保存并重新生成），Shift/Alt+Enter 换行，
  // Ctrl/⌘+Enter 显式插入 \n（多数浏览器对 Ctrl+Enter 不产生换行输入，只 return 会被吞掉）。
  const commit = () => {
    const text = ta.value.trim();
    if (!text) return;
    normalizeConv(conv);
    // 编辑后作为同一父节点下的新分支，原提问与原回答都保留；本地先插，服务端沿用同一 id
    const edited = { ...m, id: uid('u'), content: text, attachments: editAtts.slice(), createdAt: Date.now() };
    appendBranch(conv, m.parentId ?? null, [edited]);
    state.chatPage = 0;          // 编辑重发后回到最后一页看新回答
    state.followBottom = true;
    renderChat();
    startRun({ conv, mode: 'edit', targetId: m.id, input: { text, attachments: editAtts.slice(), clientId: edited.id } });
  };

  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const pos = ta.selectionStart;
      ta.setRangeText('\n', pos, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if (e.shiftKey || e.altKey) return;   // 交给浏览器默认换行
    e.preventDefault();
    commit();
  });

  cancel.addEventListener('click', () => renderChat());
  save.addEventListener('click', commit);
}

async function copyMessage(m) {
  const ok = await copyText(toPlainText(m.content || ''));
  toast(ok ? t('copied') : '复制失败');
}

async function readAloud(m, btn) {
  if (state.audio) {
    state.audio.pause();
    state.audio = null;
    $$('.act-btn.on').forEach((b) => b.classList.remove('on'));
    return;
  }
  btn.classList.add('on');
  try {
    const text = toPlainText(m.content || '');
    if (!text) throw new Error('没有可朗读的内容');
    const blob = await synthesize(text.slice(0, 10000), settings.ttsVoice);
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    state.audio = audio;
    audio.onended = () => {
      URL.revokeObjectURL(url);
      state.audio = null;
      btn.classList.remove('on');
    };
    await audio.play();
  } catch (e) {
    btn.classList.remove('on');
    throw e;
  }
}

/**
 * 滚动到底。
 * force=true：无条件到底（发送新消息、切会话）。
 * force=false：只有用户还在底部附近时才跟随输出 —— 用户手动上翻看历史时，
 *              模型继续输出（含工具卡片重绘）都不许把视图拽下去。
 */
function scrollToBottom(force = false) {
  const view = els.chatView;
  if (!view) return;
  if (force) state.followBottom = true;
  else if (!state.followBottom) return;
  view.scrollTop = view.scrollHeight;
}

/** 距底 ≤24px 视为「在底部」，超过 120px 才算「离开底部」（滞回，避免抖动） */
const STICK_ENTER = 24;
const STICK_LEAVE = 120;
function wireStickToBottom() {
  els.chatView.addEventListener('scroll', () => {
    const view = els.chatView;
    const dist = view.scrollHeight - view.scrollTop - view.clientHeight;
    if (dist <= STICK_ENTER) state.followBottom = true;
    else if (dist > STICK_LEAVE) state.followBottom = false;
  }, { passive: true });
}

/* ------------------------------ 输入框 ------------------------------ */
/** 官方同款：由隐藏的 mirror 撑高度，textarea 只负责滚动，不做 height 计算 */
function autoGrow() {
  if (els.promptMirror) {
    // 末尾补一个换行，空行也能占一行高度
    els.promptMirror.textContent = els.prompt.value + '\n';
  }
  // 内容变短时把滚动位置拉回顶部，避免停在中间
  if (els.prompt.scrollTop > 0) els.prompt.scrollTop = els.prompt.scrollHeight < els.prompt.clientHeight ? 0 : els.prompt.scrollTop;
}

function renderTray() {
  if (!state.attachments.length) {
    els.tray.classList.add('hidden');
    els.tray.replaceChildren();
    return;
  }
  els.tray.classList.remove('hidden');
  els.tray.replaceChildren(...state.attachments.map((a) => {
    const card = h('div', { class: 'attach-card' + (a.error ? ' failed' : '') + (a.ready === false ? ' busy' : '') });

    // 缩略图：图片用预览，其它显示文件瓦片
    if (a.kind === 'image' && (a.previewUrl || a.dataUrl || a.attId)) {
      card.append(h('img', { src: a.previewUrl || a.dataUrl || attachmentUrl(a.attId), alt: '' }));
    } else {
      const ext = (a.name || '').split('.').pop()?.slice(0, 5) || 'FILE';
      card.append(h('div', { class: 'file-tile' }, [
        iconEl(a.kind === 'image' ? 'i-image' : 'i-file'),
        h('span', { class: 'ext', text: ext }),
      ]));
    }

    // 上传中：蒙层 + 转圈
    if (a.ready === false) {
      card.append(h('div', { class: 'mask', title: t('uploading') }, [h('div', { class: 'spinner' })]));
    } else if (a.error) {
      // 失败：有原始文件可重试（蒙层深、中间重试图标），否则只显示原因（蒙层浅、贴底）
      const canRetry = Boolean(a._file);
      const mask = h('div', { class: 'mask ' + (canRetry ? 'retry' : 'static'), title: (a.errorDetail || a.error) + (canRetry ? '（点击重试）' : '') }, [
        canRetry ? iconEl('i-refresh') : null,
        h('span', { class: 'reason', text: a.error }),
      ]);
      if (canRetry) {
        mask.addEventListener('click', (e) => {
          e.stopPropagation();
          const file = a._file;
          state.attachments = state.attachments.filter((z) => z !== a);
          renderTray();
          handleFiles([file]);
        });
      }
      card.append(mask);
    }

    // 半透明卡片也能点开看：图片进灯箱，文件另开一页（上传中/失败时点不进）
    if (a.ready !== false && !a.error) {
      const src = a.kind === 'image' ? (a.previewUrl || a.dataUrl || (a.attId ? attachmentUrl(a.attId) : '')) : '';
      if (a.kind === 'image' && src) {
        card.classList.add('clickable');
        card.title = '点击查看大图';
        card.addEventListener('click', () => openLightbox(src));
      } else if (a.kind !== 'image') {
        card.classList.add('clickable');
        card.title = '点击查看文件';
        card.addEventListener('click', () => openAttachment(a));
      }
    }

    const x = h('button', { class: 'x', type: 'button', title: '移除' }, [iconEl('i-x')]);
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      state.attachments = state.attachments.filter((z) => z !== a);
      renderTray();
      updateComposerState();
    });
    card.append(x);
    return card;
  }));
}

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|ya?ml|ini|conf|toml|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|h|cpp|hpp|cs|php|rb|swift|kt|lua|sh|bat|ps1|sql)$/i;
const DOC_EXT = /\.(pdf|docx?|pptx?)$/i;

async function handleFiles(files) {
  for (const file of files) {
    if (state.attachments.length >= 10) { toast('最多 10 个附件'); break; }
    if (file.size > 100 * 1024 * 1024) { toast(t('docTooBig')); continue; }
    const isImage = /^image\/(jpeg|png|gif|webp)$/i.test(file.type);
    if (isImage) {
      if (!supportsVision(eff().model)) { toast(t('visionUnsupported')); continue; }
      const att = { kind: 'image', name: file.name || 'image.png', size: file.size, ready: false };
      Object.defineProperty(att, '_file', { value: file, enumerable: false, configurable: true });
      state.attachments.push(att);
      renderTray();
      try {
        const c = await compressImage(file);
        att.size = c.bytes;
        // 1) 先落到服务端 data/attachments（历史与展示都读它，不进浏览器）
        try {
          const local = await uploadAttachment(dataUrlToBlob(c.dataUrl), att.name);
          att.attId = local.id;
          att.previewUrl = attachmentUrl(local.id);
        } catch {
          att.previewUrl = c.dataUrl; // 附件服务异常时退化为内联显示
        }
        // 2) 再传到 DeepSeek Files API，供模型引用（省请求体）
        if (hasApiKey() && !settings.mock) {
          try {
            const up = await uploadFile(dataUrlToFile(c.dataUrl, att.name), 'user_data');
            att.fileId = up.id;
          } catch {
            att.dataUrl = c.dataUrl; // Files API 不可用：请求时内联 base64（存在服务端 JSON 里）
          }
        } else {
          att.dataUrl = c.dataUrl;
        }
        att.ready = true;
      } catch (e) {
        att.error = t('uploadFailShort');
        att.errorDetail = e.message || t('uploadFail');
      }
      renderTray();
      updateComposerState();
      continue;
    }

    if (DOC_EXT.test(file.name)) {
      const att = { kind: 'doc', name: file.name, size: file.size, ready: false };
      Object.defineProperty(att, '_file', { value: file, enumerable: false, configurable: true });
      state.attachments.push(att);
      renderTray();
      try {
        if (hasApiKey() && !settings.mock) {
          const up = await uploadFile(file, settings.docLayout);
          att.fileId = up.id;
        } else {
          throw new Error('未配置 Key 或演示模式下无法解析文档');
        }
        att.ready = true;
      } catch (e) {
        att.error = /Key|演示/.test(e.message) ? t('needKeyShort') : t('uploadFailShort');
        att.errorDetail = e.message;
        att.ready = true;
      }
      renderTray();
      updateComposerState();
      continue;
    }

    if (TEXT_EXT.test(file.name) || file.type.startsWith('text/')) {
      const att = { kind: 'text', name: file.name, size: file.size, ready: true };
      state.attachments.push(att);
      renderTray();
      try {
        const text = await readAsText(file);
        att.text = text.slice(0, 400000);
        att.truncated = text.length > 400000;
      } catch {
        att.error = '读取失败';
      }
      updateComposerState();
      continue;
    }

    toast('不支持的文件类型：' + file.name);
  }
  updateComposerState();
}

function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(head)?.[1] || 'image/jpeg';
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

function dataUrlToFile(dataUrl, name) {
  const [meta, b64] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(meta)?.[1] || 'image/jpeg';
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new File([arr], name, { type: mime });
}

function openLightbox(src) {
  const box = h('div', { class: 'lightbox', onclick: () => box.remove() }, [h('img', { src, alt: '' })]);
  document.body.append(box);
}

/* ------------------------------ 录音频谱 ------------------------------ */
/* 参数与官方 Spectrum.tsx 一致：2px 柱 / 3px 间距 / 静止 5px / 最高 36px / 最多 60 根
   人声 100–4000Hz 按对数分段，倍频程倾斜补偿，低于底噪不起跳 */
const SP = {
  barW: 2, gap: 3, min: 5, max: 36, maxBars: 60,
  freqLow: 100, freqHigh: 4000, dbFloor: -80, dbCeil: -25, tilt: 4,
};

function buildSpectrumRanges(n, binWidth, binCount) {
  const ranges = [];
  const ratio = SP.freqHigh / SP.freqLow;
  for (let i = 0; i < n; i += 1) {
    const low = SP.freqLow * ratio ** (i / n);
    const high = SP.freqLow * ratio ** ((i + 1) / n);
    const from = Math.min(binCount - 1, Math.floor(low / binWidth));
    const to = Math.min(binCount, Math.max(from + 1, Math.ceil(high / binWidth)));
    ranges.push({ from, to, center: Math.sqrt(low * high) / binWidth });
  }
  return ranges;
}

function stopSpectrum() {
  cancelAnimationFrame(state.spectrumRaf);
  state.spectrumRaf = 0;
  els.shell.querySelector('.input-main')?.classList.remove('recording');
  if (els.spectrum) {
    els.spectrum.classList.add('hidden');
    els.spectrum.replaceChildren();
  }
}

function startSpectrum() {
  const host = els.spectrum;
  if (!host) return;
  host.classList.remove('hidden');
  els.shell.querySelector('.input-main')?.classList.add('recording');

  // 按容器宽度算柱数
  const fit = Math.floor((host.clientWidth + SP.gap) / (SP.barW + SP.gap));
  const count = Math.max(1, Math.min(SP.maxBars, fit));
  host.replaceChildren(...Array.from({ length: count }, () => h('span', { class: 'bar' })));
  const bars = Array.from(host.children);

  const levels = new Float32Array(count);
  const targets = new Float32Array(count);
  const tilts = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    tilts[i] = SP.tilt * Math.log2(SP.freqHigh / SP.freqLow) * (i / count);
  }
  let data = new Float32Array(0);
  let ranges = [];
  let rangeKey = '';

  const draw = () => {
    state.spectrumRaf = requestAnimationFrame(draw);
    const analyser = state.analyser;
    if (analyser) {
      if (data.length !== analyser.frequencyBinCount) data = new Float32Array(analyser.frequencyBinCount);
      const key = `${analyser.context.sampleRate}:${analyser.fftSize}`;
      if (key !== rangeKey) {
        rangeKey = key;
        ranges = buildSpectrumRanges(count, analyser.context.sampleRate / analyser.fftSize, data.length);
      }
      analyser.getFloatFrequencyData(data);
    }
    for (let i = 0; i < count; i += 1) {
      let target = 0;
      if (analyser && ranges[i]) {
        const { from, to, center } = ranges[i];
        let peak = -Infinity;
        if (to - from <= 1) {
          // 频段窄于一个 bin：相邻 bin 线性插值，否则低频几根柱子同步跳
          const base = Math.min(data.length - 2, Math.floor(center));
          const weight = center - base;
          peak = data[base] * (1 - weight) + data[base + 1] * weight;
        } else {
          for (let bin = from; bin < to; bin += 1) peak = Math.max(peak, data[bin]);
        }
        const db = peak + tilts[i];
        target = Math.min(1, Math.max(0, (db - SP.dbFloor) / (SP.dbCeil - SP.dbFloor)));
      }
      targets[i] = target;
    }
    for (let i = 0; i < count; i += 1) {
      // 和相邻频段加权平均，填平谐波空隙
      const prev = targets[Math.max(0, i - 1)];
      const next = targets[Math.min(count - 1, i + 1)];
      const target = (prev + targets[i] * 2 + next) / 4;
      // 起得快、落得慢
      levels[i] += (target - levels[i]) * (target > levels[i] ? 0.8 : 0.35);
      const height = SP.min + (SP.max - SP.min) * levels[i];
      bars[i].style.transform = `scaleY(${height / SP.min})`;
    }
  };
  state.spectrumRaf = requestAnimationFrame(draw);
}

/* ------------------------------ 语音输入 ------------------------------ */
async function toggleRecording() {
  if (state.recording) {
    state.recording.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) { toast('当前浏览器不支持录音'); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported('audio/ogg;codecs=opus') ? 'audio/ogg;codecs=opus' : '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);

    // 边录边分析（不接 destination，不会外放自己的声音）
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const srcNode = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.2;
      srcNode.connect(analyser);
      state.audioCtx = ctx;
      state.analyser = analyser;
      startSpectrum();
    } catch {
      // 拿不到 analyser 就只录音，不显示频谱
    }
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t2) => t2.stop());
      stopSpectrum();
      state.analyser = null;
      try { await state.audioCtx?.close(); } catch {}
      state.audioCtx = null;
      state.recording = null;
      els.mic.classList.remove('on');
      els.mic.style.color = '';
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/ogg' });
      if (!hasApiKey() && !settings.mock) { toast(t('needKey')); return; }
      toast('识别中…');
      try {
        const r = await transcribe(blob, mime ? 'speech.ogg' : 'speech.webm');
        if (r.text) {
          els.prompt.value = (els.prompt.value + ' ' + r.text).trim();
          autoGrow();
          updateComposerState();
        } else toast('没有识别到内容');
      } catch (e) {
        toast('识别失败：' + e.message);
      }
    };
    rec.start();
    state.recording = rec;
    els.mic.classList.add('on');
    els.mic.style.color = 'var(--state-error)';
    toast('录音中，再次点击结束');
  } catch (e) {
    toast('无法访问麦克风：' + e.message);
  }
}

/* ----------------------------- 搜索面板 ----------------------------- */
function siteLetter(url) {
  try { return (new URL(url).hostname.replace(/^www\./, '')[0] || '?').toUpperCase(); } catch { return '?'; }
}

function closeSearchPanel() {
  state.searchPanel = null;
  els.searchPanel?.classList.add('hidden');
  els.searchPanel?.replaceChildren();
}

function openSearchPanel(title, sources) {
  if (!sources?.length) return;
  state.searchPanel = { title, sources };
  const panel = els.searchPanel;
  panel.replaceChildren(
    h('div', { class: 'search-panel-head' }, [
      h('div', { class: 'search-panel-title', text: title || t('searchResult') }),
      h('button', { class: 'icon-btn sm', type: 'button', title: t('close'), onclick: closeSearchPanel }, [iconEl('i-x')]),
    ]),
    h('div', { class: 'search-panel-body' }, sources.map((s) => h('a', {
      class: 'search-panel-item',
      href: s.url,
      target: '_blank',
      rel: 'noreferrer noopener',
    }, [
      h('div', { class: 'meta' }, [
        h('span', { class: 'site-logo', text: siteLetter(s.url) }),
        h('span', { class: 'site-name', text: s.site_name || (() => { try { return new URL(s.url).hostname.replace(/^www\./, ''); } catch { return s.url; } })() }),
      ]),
      h('div', { class: 'sp-title', text: s.title || s.url }),
      s.snippet ? h('div', { class: 'sp-snippet', text: s.snippet }) : null,
    ]))),
  );
  panel.classList.remove('hidden');
}

/* --------------------------- 引用悬停卡片 --------------------------- */
/* 官方 HoverCard：进入 300ms 后显示、离开 100ms 后关闭、间距 6px；卡片自身可移入 */
const CITE_ENTER = 300;
const CITE_LEAVE = 100;
let citeTimer = 0;
let citeCard = null;
let citeAnchor = null;

function siteOf(url) {
  try {
    const u = new URL(url);
    return { host: u.hostname.replace(/^www\./, ''), letter: (u.hostname.replace(/^www\./, '')[0] || '?') };
  } catch {
    return { host: url.slice(0, 30), letter: '?' };
  }
}

function closeCiteCard() {
  clearTimeout(citeTimer);
  citeCard?.remove();
  citeCard = null;
  citeAnchor = null;
}

function showCiteCard(sup) {
  closeCiteCard();
  const url = sup.dataset.url;
  if (!url) return;
  const title = sup.getAttribute('title') || url;
  const site = siteOf(url);

  const card = h('div', { class: 'cite-card', role: 'tooltip' }, [
    h('div', { class: 'site' }, [
      h('span', { class: 'site-logo', text: site.letter }),
      h('span', { class: 'site-name', text: site.host }),
    ]),
    h('div', { class: 'card-title', text: title }),
    h('div', { class: 'card-url', text: url }),
  ]);

  // 先隐藏挂上量尺寸，再定位（与菜单同一套做法，避免闪烁）
  card.style.visibility = 'hidden';
  document.body.append(card);
  const r = sup.getBoundingClientRect();
  const w = card.offsetWidth;
  const hh = card.offsetHeight;
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = r.bottom + 6;
  if (top + hh > window.innerHeight - 8) top = Math.max(8, r.top - hh - 6);
  card.style.left = left + 'px';
  card.style.top = top + 'px';
  card.style.visibility = '';

  card.addEventListener('mouseenter', () => clearTimeout(citeTimer));
  card.addEventListener('mouseleave', () => {
    citeTimer = setTimeout(closeCiteCard, CITE_LEAVE);
  });
  card.addEventListener('click', () => { window.open(url, '_blank', 'noopener'); closeCiteCard(); });

  citeCard = card;
  citeAnchor = sup;
}

function wireCiteCards(root) {
  root.addEventListener('mouseover', (e) => {
    const sup = e.target.closest?.('.cite');
    if (!sup || sup === citeAnchor) return;
    clearTimeout(citeTimer);
    citeTimer = setTimeout(() => showCiteCard(sup), CITE_ENTER);
  });
  root.addEventListener('mouseout', (e) => {
    const sup = e.target.closest?.('.cite');
    if (!sup) return;
    citeTimer = setTimeout(closeCiteCard, CITE_LEAVE);
  });
  // 页面滚动或点别处就收起，避免卡片悬空
  window.addEventListener('scroll', closeCiteCard, true);
}

/* ------------------------------ 弹层 ------------------------------ */
function closeMenu() {
  state.menu?.remove();
  state.menu = null;
  state.menuAnchor = null;
  if (state.menuOff) {
    document.removeEventListener('mousedown', state.menuOff);
    state.menuOff = null;
  }
  if (state.menuOnClose) {
    const fn = state.menuOnClose;
    state.menuOnClose = null;
    try { fn(); } catch { /* 清理回调失败不影响主流程 */ }
  }
}
function showMenu(anchor, content, placement = 'down') {
  closeMenu();
  const pop = h('div', { class: 'popover ' + placement });
  pop.append(...content);
  // 先隐藏挂上去量尺寸，再定位，避免闪烁与 0 尺寸
  pop.style.visibility = 'hidden';
  document.body.append(pop);

  const w = pop.offsetWidth;
  const hgt = pop.offsetHeight;

  let rect = anchor.getBoundingClientRect();
  // 锚点在 hover 才显示（rect 全 0）时，退回整行/容器，别让菜单飘到左上角
  if (!rect.width && !rect.height) {
    const alt = anchor.closest('.chat-item, .chat-group, .input-bar, .top-bar, .sidebar-foot');
    rect = (alt || anchor.parentElement || anchor).getBoundingClientRect();
  }

  let left = rect.left;
  if (left + w > window.innerWidth - 12) left = window.innerWidth - w - 12;
  left = Math.max(12, left);

  let top = placement === 'down' ? rect.bottom + 8 : rect.top - hgt - 8;
  if (top < 8) top = rect.bottom + 8;                          // 上方放不下 → 翻到下方
  if (top + hgt > window.innerHeight - 12) {                   // 下方也放不下 → 贴底
    top = Math.max(8, Math.min(top, window.innerHeight - hgt - 12));
  }

  pop.style.left = left + window.scrollX + 'px';
  pop.style.top = top + window.scrollY + 'px';
  pop.style.bottom = 'auto';
  pop.style.right = 'auto';
  pop.style.visibility = '';

  state.menu = pop;
  state.menuAnchor = anchor;
  setTimeout(() => {
    // 换菜单时旧监听已由 closeMenu 清掉，这里保证同一时刻只有一个
    const off = (e) => {
      // 点锚点本身（含它的子元素，比如 svg/use）不算「点外面」，
      // 交给按钮的 click 做开关判定，否则 mousedown 先收起、click 又重开，看起来就是「点不掉」
      if (!pop.contains(e.target) && !(anchor.contains && anchor.contains(e.target))) closeMenu();
    };
    state.menuOff = off;
    document.addEventListener('mousedown', off);
  }, 0);
  return pop;
}

function modelMenu() {
  // 同一个按钮再点一次 = 收起（开关式）
  if (state.menu && state.menuAnchor === $('#btnModel')) { closeMenu(); return; }
  const items = state.models.map((m) => {
    const curModel = eff().model;
    const item = h('button', { class: 'menu-item' + (m.id === curModel ? ' selected' : ''), type: 'button' }, [
      h('div', {}, [
        h('div', { text: m.name || m.id }),
        h('span', { class: 'desc', text: `${m.id} · 上下文 ${Math.round((m.context_window || 0) / 1024)}K · ${(m.input_modalities || []).join('/')}` }),
      ]),
      m.id === curModel ? iconEl('i-check', 'check') : null,
    ]);
    item.addEventListener('click', () => {
      setEffective('model', m.id);
      if (!supportsVision(m.id) && state.attachments.some((a) => a.kind === 'image')) {
        toast(t('visionUnsupported'));
      }
      closeMenu();
    });
    return item;
  });
  const refresh = h('button', { class: 'menu-item', type: 'button', text: '刷新模型列表' });
  refresh.addEventListener('click', async () => {
    try {
      state.models = await listModels();
      saveSettings({ models: state.models.map((m) => m.id) });
      toast('已更新模型列表');
      closeMenu();
      updateComposerState();
    } catch (e) { toast(e.message); }
  });
  showMenu($('#btnModel'), [...items, h('div', { class: 'menu-sep' }), refresh]);
}

/** 思考强度面板：档位列表 + 滑条（对齐「上下文用量」那种面板样式）。
 *  同一个按钮再点一次 = 收起（开关式），不会出现「点不掉」。 */
const EFFORT_LEVELS = ['low', 'high', 'max'];
function effortMenu() {
  if (state.menu && state.menuAnchor === els.effort) { closeMenu(); return; }
  const names = { low: t('effortLow'), high: t('effortHigh'), max: t('effortMax') };
  const cur = eff().effort || 'high';
  let idx = Math.max(0, EFFORT_LEVELS.indexOf(cur));

  const bigVal = h('b', { class: 'effort-big', text: names[EFFORT_LEVELS[idx]] });
  const lvTag = h('span', { class: 'effort-tag', text: EFFORT_LEVELS[idx] });
  const footVal = h('b', { text: names[EFFORT_LEVELS[idx]] });

  const paint = () => {
    const lv = EFFORT_LEVELS[idx];
    bigVal.textContent = names[lv];
    lvTag.textContent = lv;
    footVal.textContent = names[lv];
  };

  const slider = makeSlider({
    max: EFFORT_LEVELS.length - 1,
    value: idx,
    dots: true,
    ariaLabel: t('reasoningEffort'),
    onInput: (v) => { idx = v; paint(); },
    onChange: (v) => { idx = v; paint(); setEffective('effort', EFFORT_LEVELS[idx]); },
  });

  const closeBtn = h('button', { class: 'icon-btn sm', type: 'button', title: '关闭', 'aria-label': '关闭' }, [iconEl('i-x')]);
  closeBtn.addEventListener('click', () => closeMenu());

  const panel = h('div', { class: 'effort-panel' }, [
    h('div', { class: 'effort-head' }, [h('span', { class: 'effort-title', text: t('reasoningEffort') }), closeBtn]),
    h('div', { class: 'effort-row' }, [bigVal, lvTag]),
    h('div', { class: 'effort-desc', text: '档位越高，思考越久、费用越高' }),
    h('div', { class: 'effort-sep' }),
    h('div', { class: 'effort-foot' }, [h('span', { text: t('reasoningEffort') + ' · ' }), footVal]),
    slider.el,
  ]);
  showMenu(els.effort, [panel], 'up');
  slider.refresh(false);
}


/* ------------------------------ 数据 ------------------------------ */
let balanceAt = 0;
let balanceBusy = false;
/** 查余额。silent=true 用于自动查询：不弹 toast、失败就保持原样，避免打断 */
async function updateBalance({ silent = false } = {}) {
  if (!hasApiKey() && !settings.mock) { if (!silent) toast(t('needKey')); return; }
  if (balanceBusy) return;
  balanceBusy = true;
  const before = els.balanceHint.textContent;
  if (!silent || !before || before === '—') els.balanceHint.textContent = t('balanceLoading');
  try {
    const b = await getBalance();
    const info = (b.balance_infos || [])[0];
    els.balanceHint.textContent = info ? `${info.currency} ${info.total_balance}` : (b.is_available ? '可用' : '不可用');
    balanceAt = Date.now();
  } catch (e) {
    if (silent) els.balanceHint.textContent = before || '—';
    else { els.balanceHint.textContent = t('balanceFail'); toast(e.message); }
  } finally {
    balanceBusy = false;
  }
}

/** 自动查询：打开页面一次；之后每完成一轮回答再刷一次（60 秒内不重复） */
function autoBalance(force = false) {
  if (!force && Date.now() - balanceAt < 60000) return;
  void updateBalance({ silent: true });
}

function updateBalanceHintFromUsage() {
  // 只在已知余额时做提示，不额外请求
}

function exportConversation(id) {
  const c = getConversation(id);
  if (!c) return;
  const lines = [`# ${convTitle(c)}`, '', `> 导出时间：${new Date().toLocaleString()}`, ''];
  // 导出当前分支链；被切走的旧版本/编辑前版本不重复混进导出稿
  for (const m of visibleMessages(c)) {
    if (m.role === 'user') {
      lines.push('## 你', '', m.content || '', '');
      if (m.attachments?.length) lines.push(`_附件：${m.attachments.map((a) => a.name).join('、')}_`, '');
    } else {
      lines.push('## ' + BRAND_SHORT, '');
      if (m.reasoning) lines.push('<details><summary>思考过程</summary>', '', m.reasoning, '', '</details>', '');
      lines.push(m.content || '', '');
    }
  }
  download(`${convTitle(c).replace(/[\\/:*?"<>|]/g, '_')}.md`, lines.join('\n'), 'text/markdown');
}

async function exportAll() {
  try {
    const snap = await exportAllData();
    download(`deepseek-chatbox-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(snap, null, 2));
  } catch (e) {
    toast('导出失败：' + e.message);
  }
}

/* ------------------------------ 事件绑定 ------------------------------ */
function onSettingsChange(patch = {}) {
  if (patch.theme) applyTheme();
  if (patch.lang) { applyLang(); }
  if (patch.data) { state.currentId = getConversation(state.currentId) ? state.currentId : null; renderSidebar(); renderChat(); }
  if (patch.model || patch.mock) {
    updateComposerState();
    if (patch.mock) refreshModels();
  }
  if (patch.apiKey) updateComposerState();
  if (patch.prices || patch.peakMode) renderChat();  // 费用按峰谷估算，改完得重算
  if (patch.peakMode && typeof refreshPeakState === 'function') void refreshPeakState();
  renderSidebar();
  updateComposerState();
}

async function refreshModels() {
  if (!hasApiKey() && !settings.mock) {
    state.models = cachedModels();
    updateComposerState();
    return;
  }
  try {
    state.models = await listModels();
    updateComposerState();
  } catch {
    state.models = cachedModels();
  }
}

function closeSidebarOnMobile() {
  if (window.innerWidth <= 900) {
    els.app.classList.add('sidebar-collapsed');
    saveUI({ sidebarCollapsed: true });
  }
}

/** 侧栏展开/收起：侧栏头的收起按钮与顶栏胶囊的展开按钮共用 */
function toggleSidebar() {
  els.app.classList.toggle('sidebar-collapsed');
  saveUI({ sidebarCollapsed: els.app.classList.contains('sidebar-collapsed') });
}

/** 搜索：先保证侧栏可见，再展开搜索框并聚焦（收起态直接点顶栏搜索也能用） */
function toggleSearchPanel() {
  const willShow = els.searchWrap.classList.contains('hidden');
  if (willShow && els.app.classList.contains('sidebar-collapsed')) {
    els.app.classList.remove('sidebar-collapsed');
    saveUI({ sidebarCollapsed: false });
  }
  els.searchWrap.classList.toggle('hidden', !willShow);
  if (willShow) els.chatSearchInput.focus();
}

/** 手机地址栏/软键盘会改变视觉视口，用 --app-height 跟随，避免输入框被挡住 */
function wireViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  let raf = 0;
  const sync = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const h = Math.round(vv.height);
      if (window.innerWidth <= 900 && h > 200) {
        document.documentElement.style.setProperty('--app-height', h + 'px');
      } else {
        document.documentElement.style.removeProperty('--app-height');
      }
      if (document.activeElement === els.prompt) scrollToBottom();
    });
  };
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  window.addEventListener('orientationchange', () => setTimeout(sync, 250));
  sync();
}

/** 手机手势：左缘右滑打开侧栏，侧栏上左滑关闭 */
function wireSwipe() {
  let sx = 0, sy = 0, tracking = false, moved = false;
  const isOpen = () => !els.app.classList.contains('sidebar-collapsed');
  const drawerW = () => Math.min(window.innerWidth * 0.86, 340);

  els.app.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || window.innerWidth > 900) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
    tracking = true;
    moved = false;
  }, { passive: true });

  els.app.addEventListener('touchmove', (e) => {
    if (!tracking || e.touches.length !== 1) return;
    const dx = Math.abs(e.touches[0].clientX - sx);
    const dy = Math.abs(e.touches[0].clientY - sy);
    if (dx > 14 && dx > dy) moved = true; // 横向意图，避免与纵向滚动打架
  }, { passive: true });

  els.app.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    if (!moved) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx;
    const dy = Math.abs(t.clientY - sy);
    if (dy > 70 || Math.abs(dx) < 50) return;
    if (dx > 0 && sx < 40 && !isOpen()) {
      els.app.classList.remove('sidebar-collapsed');
      saveUI({ sidebarCollapsed: false });
    } else if (dx < 0 && isOpen() && sx < drawerW()) {
      closeSidebarOnMobile();
    }
  }, { passive: true });
}

function wire() {
  wireStickToBottom();
  wireChatFind();
  els.prompt.addEventListener('input', () => {
    // 按会话实时记草稿，切到别的对话再切回来能恢复；欢迎页（无会话）不记
    if (state.currentId) draftText.set(state.currentId, els.prompt.value);
    autoGrow();
    updateComposerState();
  });
  els.prompt.addEventListener('focus', () => els.shell.classList.add('focused'));
  els.prompt.addEventListener('blur', () => els.shell.classList.remove('focused'));
  els.prompt.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    // 裸 Enter 发送；Shift/Alt+Enter 交给浏览器默认换行；
    // Ctrl/⌘+Enter 必须显式插入 \n —— 多数浏览器对 Ctrl+Enter 不产生换行输入，
    // 只 return 会被吞掉（这正是编辑框修好后主框仍不行的原因）。
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const pos = els.prompt.selectionStart;
      els.prompt.setRangeText('\n', pos, els.prompt.selectionEnd, 'end');
      els.prompt.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if (e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (!els.send.disabled) sendMessage();
    else if (state.busy) stopStreaming();
  });
  els.prompt.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files = items.filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
    if (files.length) { e.preventDefault(); handleFiles(files); }
  });

  els.shell.addEventListener('click', (e) => {
    if (e.target === els.shell || e.target.classList.contains('input-main')) els.prompt.focus();
  });
  // 拖文件 → 附件上传；拖选中的文字 → 插到光标处。
  // 文本也必须 preventDefault 并自己插入：浏览器在 textarea 上的默认 drop 插入并不总是发生
  // （dragover 一旦不被 cancel 就整条拖放链被放弃），不能指望默认行为。
  const dragTypes = (e) => Array.from(e.dataTransfer?.types || []);
  const isFileDrag = (e) => dragTypes(e).includes('Files');
  const isTextDrag = (e) => {
    const t = dragTypes(e);
    return !t.includes('Files') && (t.includes('text/plain') || t.includes('text/html'));
  };
  const insertIntoPrompt = (text) => {
    const p = els.prompt;
    if (!p || !text) return;
    const start = p.selectionStart ?? p.value.length;
    const end = p.selectionEnd ?? start;
    p.setRangeText(text, start, end, 'end');
    p.focus();
    // setRangeText 不触发 input：手动派发，草稿/composer 状态和高度才会同步
    p.dispatchEvent(new Event('input', { bubbles: true }));
    if (typeof autoGrow === 'function') autoGrow();
  };
  els.shell.addEventListener('dragover', (e) => {
    if (!isFileDrag(e) && !isTextDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    els.shell.classList.add('dragover');
  });
  els.shell.addEventListener('dragleave', () => els.shell.classList.remove('dragover'));
  els.shell.addEventListener('drop', (e) => {
    els.shell.classList.remove('dragover');
    const dt = e.dataTransfer;
    if (!dt) return;
    if (dt.files?.length) { e.preventDefault(); handleFiles(dt.files); return; }
    const text = dt.getData('text/plain') || dt.getData('text/uri-list') || '';
    if (!text) return;
    e.preventDefault();
    insertIntoPrompt(text);
  });

  els.send.addEventListener('click', () => {
    if (state.busy) stopStreaming();
    else sendMessage();
  });

  els.think.addEventListener('click', () => {
    setEffective('thinking', !eff().thinking);
  });
  els.search.addEventListener('click', () => {
    const on = !eff().search;
    setEffective('search', on);
    if (on) {
      setEffective('readUrl', true);
      // 官方联网工具只支持 flash；本地联网不挑模型
      if (eff().searchMode === 'official' && eff().model !== 'deepseek-flash') {
        setEffective('model', 'deepseek-flash');
        toast('官方联网工具需使用 deepseek-flash，已自动切换');
      }
    }
  });
  els.tools.addEventListener('click', () => {
    setEffective('localTools', !eff().localTools);
  });
  els.effort.addEventListener('click', effortMenu);
  $('#btnModel').addEventListener('click', modelMenu);

  $('#btnNewChat').addEventListener('click', newChat);
  $('#btnNewChatTop').addEventListener('click', newChat);
  // 多选：退出 / 取消 / 全选 / 批量置顶 / 批量删除 / 批量导出
  $('#btnSelectExit').addEventListener('click', exitSelection);
  $('#btnSelectCancel').addEventListener('click', exitSelection);
  $('#bulkAllLabel').addEventListener('click', (e) => { e.preventDefault(); bulkToggleAll(); });
  $('#btnBulkPin').addEventListener('click', bulkPinSelected);
  $('#btnBulkDelete').addEventListener('click', () => { void bulkDeleteSelected(); });
  $('#btnBulkExport').addEventListener('click', bulkExportSelected);
  $('#btnSearchChats').addEventListener('click', toggleSearchPanel);
  $('#btnSearchChats2').addEventListener('click', toggleSearchPanel);
  els.chatSearchInput.addEventListener('input', debounce(() => {
    state.searchQuery = els.chatSearchInput.value;
    renderSidebar();
  }, 120));

  // 设置是独立页面 /settings：直接跳整页。
  // 生成中不跳（整页加载会断开 SSE，正在输出的回答就没了），退回弹窗。
  $('#btnSettings').addEventListener('click', () => {
    if (state.streaming) return openSettings({ onChange: onSettingsChange });
    location.href = '/settings/general';
  });
  $('#btnNewGroup').addEventListener('click', async () => {
    const name = await appPrompt({ title: '新建分组', value: '新分组', placeholder: '分组名称', okText: '创建' });
    if (name === null || !name.trim()) return;
    const g = createGroup(name.trim());
    saveUI({ collapsedGroups: (ui.collapsedGroups || []).filter((x) => x !== g.id) });
    renderSidebar();
    toast('已创建分组「' + g.name + '」，可用对话行上的文件夹图标把对话移入');
  });
  $('#btnConvSettings').addEventListener('click', () => {
    const conv = currentConversation();
    if (!conv) {
      toast('先开始一个对话，或到「设置」里改全局默认');
      openSettings({ onChange: onSettingsChange });
      return;
    }
    openScopeSettings({ kind: 'conv', id: conv.id, onChange: onScopeChange });
  });
  $('#btnBalance').addEventListener('click', updateBalance);
  $('#btnExportAll').addEventListener('click', exportAll);
  $('#btnTheme').addEventListener('click', () => {
    const dark = document.body.dataset.theme === 'dark';
    saveSettings({ theme: dark ? 'light' : 'dark' });
    applyTheme();
  });
  $('#btnMenu').addEventListener('click', toggleSidebar);
  $('#btnMenuOpen').addEventListener('click', toggleSidebar);

  wireViewport();
  wireSwipe();
  wireCiteCards(els.viewInner);
  els.scrim.addEventListener('click', () => {
    els.app.classList.add('sidebar-collapsed');
    saveUI({ sidebarCollapsed: true });
  });
  // disabled 的按钮不派发 click，这里在容器上接管，告诉用户为什么点不动
  document.querySelector('.input-bar .left').addEventListener('click', (ev) => {
    const t2 = ev.target.closest('.toggle.disabled');
    if (t2) toast('官方联网模式下本地工具不可用（接口限制），可在设置里改成「本地联网」');
  }, true);

  $('#btnAttach').addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    if (els.fileInput.files?.length) handleFiles(els.fileInput.files);
    els.fileInput.value = '';
  });
  els.mic.addEventListener('click', toggleRecording);

  // 消息区事件委托：代码复制 / 引用跳转 / 图片
  els.viewInner.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('[data-copy-code]');
    if (copyBtn) {
      const block = copyBtn.closest('.code-block');
      const code = block?.querySelector('code')?.innerText || '';
      copyText(code).then((ok) => {
        copyBtn.textContent = ok ? t('copied') : '失败';
        setTimeout(() => (copyBtn.textContent = t('copy')), 1400);
      });
      return;
    }
    const cite = e.target.closest('.cite');
    if (cite) {
      const url = cite.dataset.url;
      if (url) window.open(url, '_blank', 'noopener');
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      newChat();
    }
    if (e.key === 'Escape') {
      closeMenu();
      if (state.selection) { exitSelection(); return; }
      if (state.busy) stopStreaming();
    }
  });

  window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener('change', () => {
    if (settings.theme === 'system') applyTheme();
  });

  window.addEventListener('resize', debounce(() => {
    if (window.innerWidth <= 900) els.app.classList.add('sidebar-collapsed');
  }, 150));

  window.addEventListener('beforeunload', (e) => {
    flushNow();
    if (state.busy) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushNow();
  });
  window.addEventListener('popstate', applyRouteFromHistory);   // 前进/后退切会话
}

/* ------------------------------ 启动 ------------------------------ */
async function boot() {
  const params = new URLSearchParams(location.search);

  // 1) 先把服务端状态拉下来（设置、UI、全部对话都在 data/ 里）
  try {
    await initStore();
  } catch (e) {
    els.viewInner.replaceChildren(h('div', { class: 'welcome' }, [
      h('div', { class: 'welcome-title', text: '无法连接本地服务' }),
      h('div', { class: 'welcome-sub', text: '请确认启动窗口还开着，或重启程序。' }),
      h('div', { class: 'notice', style: { maxWidth: '560px' } }, [iconEl('i-warning'), h('div', { text: e.message })]),
    ]));
    els.prompt.disabled = true;
    els.send.disabled = true;
    return;
  }

  if (params.get('demo') === '1' && !settings.mock) {
    settings.mock = true; // 仅本次会话生效，不写入服务端设置
    state.models = cachedModels();
  }
  if (params.get('theme')) saveSettings({ theme: params.get('theme') });

  // 峰谷自动模式：后台查一次节假日 API（带缓存），不阻塞首屏
  void refreshPeakState();
  setInterval(() => { void refreshPeakState(); }, 30 * 60 * 1000); // 半小时刷新，跨时段自动更新
  if (params.get('lang')) saveSettings({ lang: params.get('lang') });
  setLang(settings.lang);
  applyStatic();
  applyTheme();

  // 上下文编辑器 /a/edit/s/<uuid>：静止页面，不初始化聊天、不参与会话路由
  const editConv = convFromEditRoute();
  if (editConv) {
    document.body.append(renderContextEditor(editConv));
    return;
  }

  // 独立页 /cpl：整页插件管理器，不初始化聊天界面、不参与会话路由
  //（必须在 syncRoute 之前返回，否则地址栏会被改回 '/'）
  if (isCplRoute()) {
    mountCplStandalone();
    return;
  }

  // 独立页 /settings：整页设置，同样不初始化聊天界面（和 /cpl 一个套路）
  if (isSettingsRoute()) {
    mountSettingsStandalone();
    return;
  }

  const narrow = window.innerWidth <= 900;
  els.app.classList.toggle('sidebar-collapsed', narrow ? true : Boolean(ui.sidebarCollapsed));
  wire();

  // 官方风格深链：/a/chat/s/<uuid> 打开对应会话；无效 uuid 回欢迎页并纠正地址栏
  const routed = convFromRoute();
  if (routed) state.currentId = routed.id;
  else if (location.pathname.startsWith(CHAT_PATH)) {
    state.currentId = null;
    syncRoute();            // 链接失效 → 纠正为根路径
  }

  mountCtxChip();
  // 用量面板按真实请求统计 tools 段，定义与测量都在服务端，这里只需触发一次预热
  updateCtxChip(true);
  renderSidebar();
  renderChat();
  syncRoute();              // 首屏规范地址栏：欢迎页=根路径；有会话=/a/chat/s/<uuid>
  applyBrandAssets();       // 品牌素材按 SHOW_DEEPSEEK_BRAND 决定（默认空白占位）
  autoGrow();
  updateComposerState();
  // 刷新页面后服务端 run 可能还在跑（断连不中止），重新附着接着看
  syncBusy();
  resumeIfRunning(state.currentId);

  // 服务没应答、靠本地快照撑起来的：明确告知只读，别让人以为改动丢了
  if (isOfflineMode()) {
    els.keyHint.textContent = '离线';
    els.prompt.disabled = true;
    els.send.disabled = true;
    els.prompt.placeholder = '服务未响应，当前显示本地缓存（只读）。恢复后刷新页面即可继续。';
    toast('服务未响应，已从本地缓存打开（只读）');
  }

  // 环境变量兜底提示（服务端有 Key 时也算已配置，下面统一刷新一次）
  try {
    const r = await fetch('/api/health');
    const j = await r.json();
    if (j.hasKey && !hasApiKey()) {
      settings.hasKey = true;
      els.keyHint.textContent = 'ENV';
    }
  } catch {}

  refreshModels();
  autoBalance(true);          // 打开页面自动查一次余额（静默，没配 Key 就直接跳过）

  const q = params.get('q');
  if (q) {
    els.prompt.value = q;
    autoGrow();
    updateComposerState();
    setTimeout(() => sendMessage(), 400);
  }

  // 便于检查渲染的静态样例（?seed=1）
  if (params.get('seed') === '1') seedSample();
}

function seedSample() {
  const conv = createConversation({ title: '界面渲染检查' });
  conv.messages.push({
    id: uid('u'), role: 'user', createdAt: Date.now() - 60000,
    content: '请演示一下 Markdown 渲染：表格、代码、公式、Mermaid，并模拟一次联网搜索。',
    attachments: [{ kind: 'doc', name: '示例报告.pdf', size: 1048576 }],
  });
  conv.messages.push({
    id: uid('a'), role: 'assistant', createdAt: Date.now() - 50000,
    model: 'deepseek-flash',
    reasoning: '用户希望验证渲染能力。我需要依次输出思考块、搜索来源卡片、带角标的正文、表格、代码块、独立公式与 Mermaid 流程图，并控制篇幅。先规划结构：能力清单表格 → 代码 → 公式 → 流程图 → 引用说明。',
    reasoningSeconds: 6.4,
    content: [
      '下面是一次完整的渲染演示，覆盖 **Markdown**、`行内代码`、表格、代码高亮、公式与图表。',
      '',
      '## 能力清单',
      '',
      '| 能力 | 状态 | 说明 |',
      '| --- | :---: | --- |',
      '| 流式输出 | ✅ | SSE 增量渲染，含 `reasoning_content` |',
      '| 联网搜索 | ✅ | 服务端工具 `deepseek_web_search` |',
      '| 引用角标 | ✅ | 按 Unicode 码点定位，可点击跳转 |',
      '| 公式 | ✅ | 行内 $E = mc^2$ 与独立公式 |',
      '',
      '$$\\int_{-\\infty}^{\\infty} e^{-x^2}\\,\\mathrm{d}x = \\sqrt{\\pi}$$',
      '',
      '```python',
      'from dataclasses import dataclass',
      '',
      '@dataclass',
      'class Message:',
      '    role: str',
      '    content: str',
      '',
      '    def render(self) -> str:',
      '        return f"{self.role}: {self.content}"',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[用户输入] --> B{思考模式}',
      '  B -- 开 --> C[深度思考搜索]',
      '  B -- 关 --> D[直接回答]',
      '  C --> E[带引用作答]',
      '  D --> E',
      '```',
      '',
      '> 引用块：以上内容全部由本地渲染器生成，不依赖任何在线 CDN。',
      '',
      '- 支持有序列表',
      '- 支持 **加粗**、*斜体*、~~删除线~~',
    ].join('\n'),
    annotations: [{ type: 'url_citation', url_citation: { url: 'https://api-docs.deepseek.com/zh-cn/', title: 'DeepSeek API 文档', start_index: 6, end_index: 14 } }],
    serverToolCalls: [{
      index: 0, reasoning_content: '', calls: [{
        index: 0, id: 'srvtoolu_demo', type: 'deepseek_web_search', kind: 'search',
        action: { type: 'search', queries: ['DeepSeek 聊天补全 参数', 'deepseek_web_search 用法'] },
        status: 'completed',
        sources: [
          { url: 'https://api-docs.deepseek.com/zh-cn/api/create-chat-completion', title: 'Chat Completions API', snippet: 'messages、thinking、tools、response_format 等参数的完整定义。', site_name: 'DeepSeek' },
          { url: 'https://api-docs.deepseek.com/zh-cn/guides/web_tools', title: '联网工具', snippet: 'deepseek_web_search 与 deepseek_read_url 两个服务端工具。', site_name: 'DeepSeek' },
        ],
      }],
    }],
    usage: {
      prompt_tokens: 2048, completion_tokens: 812, total_tokens: 2860,
      prompt_cache_hit_tokens: 1536, prompt_cache_miss_tokens: 512,
      completion_tokens_details: { reasoning_tokens: 168 },
      server_tool_use: { tool_search: 2, tool_fetch: 0, tool_image_search: 0 },
    },
    finishReason: 'stop',
  });
  state.currentId = conv.id;
  saveConversations();
  renderSidebar();
  renderChat();
}

boot();
