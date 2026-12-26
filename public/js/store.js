/* 状态层：全部数据由服务端落盘（data/ 目录），浏览器不保存任何内容。
 * 做法：启动时 GET /api/store 拉全量到内存；之后每次改动就地修改内存对象，
 *       再把变更 PATCH/PUT 回服务端（防抖合并，单机单用户足够）。
 */
import { getHolidayCached } from './holiday.js';
import { collectAttachmentData, restoreAttachmentData } from './import-official.js';
import { uuid } from './util.js';

export const DEFAULT_SETTINGS = {
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  thinking: true,
  effort: 'high',
  search: false,
  readUrl: false,
  safety: false,
  jsonMode: false,
  temperature: 1,
  topP: null,
  maxTokens: null,
  stop: '',
  systemPrompt: '',
  userId: '',
  reminder: { enabled: true, location: '', language: '中文' },
  theme: 'system',
  lang: 'zh',
  mock: false,
  docLayout: 'text_recognition',
  ttsVoice: 'stella',
  autoTitle: true,
  stream: true,
  localTools: true,
  // 危险：直接在本机 cmd.exe 执行命令，默认关闭，需在设置里显式打开
  cmdEnabled: false,
  // 危险：在当前浏览器标签页执行 JS，默认关闭（只影响自己，但能读本页 Key/登录态）
  evalEnabled: false,
  // 子智能体：cloud 用你的 API Key 调官方接口（花钱），local 用本机 Ollama（免费）
  subAgentEnabled: true,
  // 工具按需加载：每轮最多检索下发几个本地工具（省 token），默认 8
  toolTopK: 8,
  // local = 本机 web_search / fetch_url（可与其他本地工具共存）；official = DeepSeek 官方服务端工具
  searchMode: 'local',
  // 官方峰谷定价（元 / 百万 tokens，2026-11 版「模型 & 价格」页）
  // 空闲价为高峰价的一半：周一至周五 9:00-12:00、14:00-18:00（北京时间）为高峰，其余为空闲
  prices: {
    currency: 'CNY',
    flash: { hitIdle: 0.02, hitPeak: 0.04, missIdle: 1, missPeak: 2, outIdle: 4, outPeak: 8 },
    pro: { hitIdle: 0.15, hitPeak: 0.3, missIdle: 4.5, missPeak: 9, outIdle: 13.5, outPeak: 27 },
  },
  // 计价时段：auto 按北京时间自动判断；idle / peak 强制
  peakMode: 'auto',
  // 上下文上限（tokens）：0 = 用模型默认窗口；设小了发请求前会按整轮裁掉最早的历史
  contextLimit: 0,
  hasKey: false,
  keyPreview: '',
};

export const DEFAULT_UI = { sidebarCollapsed: false, activeId: null };

export const settings = { ...DEFAULT_SETTINGS };
export const ui = { ...DEFAULT_UI };

let convs = [];
let groups = [];
export const meta = { dataDir: '', loaded: false, storage: 'server' };

/** 把旧版单档价格（flashInMiss…）迁移成峰谷双档；没有旧数据则回落官方默认值 */
export function migratePrices(p) {
  const d = DEFAULT_SETTINGS.prices;
  const src = p && typeof p === 'object' ? p : {};
  const out = { currency: src.currency || d.currency };
  for (const model of ['flash', 'pro']) {
    const legacyHit = Number(src[model + 'InHit']);
    const legacyMiss = Number(src[model + 'InMiss']);
    const legacyOut = Number(src[model + 'Out']);
    const hasLegacy = legacyHit > 0 || legacyMiss > 0 || legacyOut > 0;
    if (src[model] && typeof src[model] === 'object') {
      out[model] = { ...d[model], ...src[model] };
    } else if (hasLegacy) {
      // 旧版只有一个价：当作高峰价，空闲价按官方「空闲为高峰一半」折算
      const half = (n) => Math.round((n / 2) * 10000) / 10000;
      out[model] = {
        hitIdle: half(legacyHit), hitPeak: legacyHit,
        missIdle: half(legacyMiss), missPeak: legacyMiss,
        outIdle: half(legacyOut), outPeak: legacyOut,
      };
    } else {
      out[model] = { ...d[model] };
    }
  }
  return out;
}

/** 北京时间是否处于高峰时段（周一至周五 9-12、14-18；法定节假日按空闲）。
 *  同步版只按周末判断，供设置面板即时显示用。
 */
function inPeakWindow(now) {
  // 转成 UTC+8 的「当地」时间分量
  const bj = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000);
  const minutes = bj.getHours() * 60 + bj.getMinutes();
  return (minutes >= 540 && minutes < 720) || (minutes >= 840 && minutes < 1080);
}

export function isPeakNow(now = new Date()) {
  const bj = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000);
  const day = bj.getDay(); // 0 = 周日
  if (day === 0 || day === 6) return false;
  return inPeakWindow(now);
}

/** 指定时刻的峰谷（发送时计价用）：时段规则 + 那天已缓存到的节假日/调休。
 *  没查过那天的节假日就退回周末判断，不发网络请求。
 */
export function isPeakAt(ms) {
  const now = new Date(ms || Date.now());
  const base = isPeakNow(now);
  let holiday = null;
  try { holiday = getHolidayCached(now); } catch { holiday = null; }
  if (!holiday || holiday.source === 'fallback') return base;
  if (holiday.makeup) return inPeakWindow(now);   // 调休补班日按工作日算
  if (holiday.off) return false;                  // 法定节假日按空闲价
  return base;
}

/** 异步版：auto 模式下查节假日 API（带缓存），节假日按空闲，调休补班按高峰。
 *  查不到时退回同步版（周末判断），不影响主流程。
 */
export async function isPeakNowAsync(now = new Date()) {
  const base = isPeakNow(now);
  // 周末本来就空闲，调休补班需要翻成高峰；工作日遇到法定节假日要翻成空闲
  let holiday;
  try {
    const { getHoliday } = await import('./holiday.js');
    holiday = await getHoliday(now);
  } catch { return base; }
  if (holiday.makeup) {
    const bj = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000);
    const minutes = bj.getHours() * 60 + bj.getMinutes();
    return (minutes >= 540 && minutes < 720) || (minutes >= 840 && minutes < 1080);
  }
  if (holiday.off) return false;
  return base;
}

function applySettings(obj) {
  const next = Object.assign({}, DEFAULT_SETTINGS, obj || {});
  next.reminder = Object.assign({}, DEFAULT_SETTINGS.reminder, next.reminder || {});
  next.prices = migratePrices(next.prices);
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, next);
}

function applyUi(obj) {
  const next = Object.assign({}, DEFAULT_UI, obj || {});
  for (const k of Object.keys(ui)) delete ui[k];
  Object.assign(ui, next);
}

/* --------------------------- 服务端通信 --------------------------- */
const jsonHeaders = { 'content-type': 'application/json' };

async function req(url, opts = {}) {
  const r = await fetch(url, opts);
  const text = await r.text();
  if (!r.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error || text; } catch {}
    throw new Error(msg || ('HTTP ' + r.status));
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function hasApiKey() {
  return Boolean(settings.hasKey);
}

/* ---------------------- 本地快照缓存（离线兜底） ----------------------
 * 只做一件事：/api/store 拉不到时（服务重启中、端口被占、机器太忙超时），
 * 用上一份成功快照把界面撑起来，而不是甩一句「无法连接本地服务」。
 * **绝不回写**：缓存只读不写回服务端，避免用旧数据盖掉服务端的新消息。
 */
const CACHE_DB = 'dsbox-cache';
const CACHE_STORE = 'snap';
let offlineMode = false;

export function isOfflineMode() { return offlineMode; }

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
    const req = indexedDB.open(CACHE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb open failed'));
  });
}

function cacheWrite(snap) {
  try {
    if (!snap || !Array.isArray(snap.conversations)) return;
    const payload = {
      at: Date.now(),
      conversations: snap.conversations,
      settings: snap.settings || null,
      groups: snap.groups || [],
      ui: snap.ui || null,
      dataDir: snap.dataDir || '',
    };
    void idbOpen()
      .then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(CACHE_STORE, 'readwrite');
        tx.objectStore(CACHE_STORE).put(payload, 'latest');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      }))
      .then(() => {})
      .catch(() => {});
  } catch {}
}

function cacheRead() {
  return idbOpen()
    .then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE, 'readonly');
      const r = tx.objectStore(CACHE_STORE).get('latest');
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    }))
    .catch(() => null);
}

/** 启动时调用：拉全量状态，必要时从旧版 localStorage 迁移一次 */
export async function initStore() {
  let legacy = null;
  try {
    const lc = localStorage.getItem('dsbox.convs.v1');
    const ls = localStorage.getItem('dsbox.settings.v1');
    const lu = localStorage.getItem('dsbox.ui.v1');
    if (lc || ls || lu) {
      legacy = {
        conversations: lc ? JSON.parse(lc) : [],
        settings: ls ? JSON.parse(ls) : null,
        ui: lu ? JSON.parse(lu) : null,
      };
    }
  } catch {}

  let snap;
  try {
    snap = await req('/api/store');
  } catch (e) {
    // 服务没应答：用上一份本地快照把界面撑起来（只读，绝不回写）
    const cached = await cacheRead();
    if (!cached || !Array.isArray(cached.conversations)) throw e;
    offlineMode = true;
    applySettings(cached.settings || {});
    applyUi(cached.ui || {});
    convs = cached.conversations;
    groups = Array.isArray(cached.groups) ? cached.groups : [];
    meta.dataDir = cached.dataDir || '';
    meta.storage = 'cache';
    meta.loaded = true;
    console.warn('[store] 服务不可用，改用本地快照（' + new Date(cached.at).toLocaleString() + '）');
    return { ...cached, offline: true };
  }
  applySettings(snap.settings);
  applyUi(snap.ui);
  convs = Array.isArray(snap.conversations) ? snap.conversations : [];
  groups = Array.isArray(snap.groups) ? snap.groups : [];
  meta.dataDir = snap.dataDir || '';
  meta.storage = snap.storage || 'server';
  meta.loaded = true;
  cacheWrite(snap);

  if (legacy && (legacy.conversations?.length || legacy.settings?.apiKey || legacy.settings?.model)) {
    try {
      const hasServerData = convs.length > 0 || settings.hasKey;
      if (!hasServerData) {
        await req('/api/import', {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ mode: 'replace', data: { conversations: legacy.conversations || [], settings: legacy.settings || {}, ui: legacy.ui || {} } }),
        });
        const again = await req('/api/store');
        applySettings(again.settings);
        applyUi(again.ui);
        convs = again.conversations || [];
        groups = again.groups || [];
      }
    } catch (e) {
      console.warn('迁移旧数据失败：', e.message);
    }
  }

  // 不管迁移成功与否，浏览器里不再保留任何业务数据
  for (const k of ['dsbox.convs.v1', 'dsbox.settings.v1', 'dsbox.ui.v1', 'dsbox.welcomed']) {
    try { localStorage.removeItem(k); } catch {}
  }
  return snap;
}

/* --------------------------- 设置 / UI --------------------------- */
let pendingSettings = {};
let settingsTimer = null;
function flushSettings() {
  const patch = pendingSettings;
  pendingSettings = {};
  settingsTimer = null;
  if (!Object.keys(patch).length) return;
  req('/api/settings', { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify(patch) })
    .then((pub) => { if (pub) applySettings(pub); })
    .catch((e) => console.warn('保存设置失败：', e.message));
}

export function saveSettings(patch) {
  if (patch) {
    Object.assign(settings, patch);
    if ('apiKey' in patch) {
      settings.hasKey = Boolean(patch.apiKey);
      settings.keyPreview = patch.apiKey ? mask(patch.apiKey) : '';
    }
    pendingSettings = { ...pendingSettings, ...patch };
  }
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(flushSettings, 250);
}

let pendingUi = {};
let uiTimer = null;
export function saveUI(patch) {
  if (patch) {
    Object.assign(ui, patch);
    pendingUi = { ...pendingUi, ...patch };
  }
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    const body = pendingUi;
    pendingUi = {};
    req('/api/ui', { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify(body) }).catch(() => {});
  }, 250);
}

function mask(k) {
  if (!k) return '';
  return k.length <= 10 ? '****' : k.slice(0, 5) + '…' + k.slice(-4);
}

/** 立即把未提交的变更写回（关页面前用） */
export function flushNow() {
  if (Object.keys(pendingSettings).length) flushSettings();
  if (Object.keys(pendingUi).length) {
    const body = pendingUi;
    pendingUi = {};
    try {
      fetch('/api/ui', { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify(body), keepalive: true });
    } catch {}
  }
  if (convTimer) {
    clearTimeout(convTimer);
    convTimer = null;
    try {
      fetch('/api/conversations', {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify({ mode: 'replace', conversations: convs }),
        keepalive: true,
      });
    } catch {}
  }
}

/* ------------------------------ 对话 ------------------------------ */
export function allConversations() {
  return convs;
}

let convTimer = null;
let convInFlight = false;
let convDirty = false;

function flushConversations() {
  if (convInFlight) { convDirty = true; return; }
  convInFlight = true;
  convDirty = false;
  req('/api/conversations', {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({ mode: 'replace', conversations: convs }),
  })
    .then(() => cacheWrite({ conversations: convs, settings, groups, ui }))
    .catch((e) => console.warn('保存对话失败：', e.message))
    .finally(() => {
      convInFlight = false;
      if (convDirty) flushConversations();
    });
}

export function saveConversations() {
  clearTimeout(convTimer);
  convTimer = setTimeout(flushConversations, 300);
}

export function saveConversationsNow() {
  clearTimeout(convTimer);
  convTimer = null;
  flushConversations();
}

export function getConversation(id) {
  return convs.find((c) => c.id === id) || null;
}

/**
 * 确保这条会话在服务端存在。
 * 只在服务端还没有它时创建——已有就绝不能用前端这份覆盖：
 * 本地没有服务端写入的 tool 消息，覆盖会把分支链改坏（下一轮就挂不上父节点）。
 */
export async function pushConversation(conv) {
  if (!conv || !conv.id) return false;
  const id = encodeURIComponent(conv.id);
  try {
    const head = await fetch(`/api/conversations/${id}`);
    if (head.ok) return true;
    // 只建空壳：messages 一律由服务端维护，本地的乐观插入不能写回去
    const r = await fetch('/api/conversations', {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: conv.id, title: conv.title || '', createdAt: conv.createdAt || Date.now(),
        updatedAt: Date.now(), messages: [], rootMessageId: null, pinned: false,
        groupId: conv.groupId || null, settings: conv.settings || undefined,
      }),
    });
    return r.ok;
  } catch { return false; }
}

/**
 * 服务端是会话的真相源：一个 run 结束后把它整条拉回来替换本地对象。
 * 保持数组位置不变（侧栏顺序、选中态都依赖下标），只换内容。
 */
export async function refreshConversation(id) {
  if (!id) return null;
  const r = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
  if (!r.ok) return null;
  const fresh = await r.json();
  const c = getConversation(id);
  if (!c || !fresh || !fresh.id) return null;
  for (const k of Object.keys(c)) if (!(k in fresh)) delete c[k];
  Object.assign(c, fresh);
  return c;
}

export function createConversation(partial = {}) {
  const now = Date.now();
  const conv = {
    id: 'c_' + now.toString(36) + Math.random().toString(36).slice(2, 6),
    uuid: uuid(),   // 分享链接用：/a/chat/s/<uuid>，与官方一致
    title: '',
    createdAt: now,
    updatedAt: now,
    pinned: false,
    messages: [],
    ...partial,
  };
  convs.unshift(conv);
  saveConversations();
  return conv;
}

export function updateConversation(id, patch) {
  const c = getConversation(id);
  if (!c) return null;
  Object.assign(c, patch, { updatedAt: Date.now() });
  saveConversations();
  return c;
}

export function deleteConversation(id) {
  const i = convs.findIndex((c) => c.id === id);
  if (i >= 0) {
    const gone = convs[i];
    convs.splice(i, 1);
    saveConversations();
    // 空分组保留：用户自己建的分组不该因为临时没内容就消失（v1.18.0 起）
    void gone.groupId;
    return true;
  }
  return false;
}

/** 手动清理空分组。注意：删除会话后不再自动调用它 —— 空分组保留是默认行为 */
export function pruneEmptyGroups(candidateIds = null) {
  const used = new Set(convs.map((c) => c.groupId).filter(Boolean));
  const only = candidateIds ? new Set(candidateIds.filter(Boolean)) : null;
  if (only && !only.size) return 0;
  const keep = [];
  let removed = 0;
  for (const g of groups) {
    const hit = only ? only.has(g.id) : true;
    if (hit && !used.has(g.id)) removed++;
    else keep.push(g);
  }
  if (!removed) return 0;
  groups = keep;
  saveGroups();
  return removed;
}

export function clearAllConversations() {
  convs = [];
  saveConversations();
  // 分组也保留：清空记录不等于删掉用户建好的分类
}

/** 角色白名单：上下文编辑器能插入 system，导入不能把它悄悄改成 user */
const IMPORT_ROLES = new Set(['user', 'assistant', 'system', 'tool']);

/**
 * 导入后的分支树修复。
 *   legacy = 原会话没有 rootMessageId（旧备份 / 官方包 / 外部工具导出的扁平消息）：
 *            才按数组顺序补成一条单链；
 *   有 rootMessageId（我们自己的导出包，含全部版本与分支）：
 *     - 缺失的 parentId / selectedChildId 只代表「根 / 没有选中子节点」，
 *       **绝不能**按数组下一条猜 —— 链尾的 selectedChildId 在 JSON 里会被省掉，
 *       猜成下一条就把别的分支接进来，visibleMessages 会串分支甚至打转；
 *     - parentId 指向不存在的消息 → 视作根；
 *     - selectedChildId 指向不存在 / 不是自己子节点的消息 → 清空为 null；
 *     - rootMessageId 无效 → 取第一条真正的根；
 *     - 重复 id 只保留第一条（后续引用按 id 解析，必须先保证 id 唯一）。
 */
function repairBranchTree(conv, legacy) {
  const seen = new Set();
  let msgs = (conv.messages || []).filter((m) => {
    if (!m.id || seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
  conv.messages = msgs;
  if (legacy) conv.rootMessageId = msgs[0]?.id ?? null;

  if (legacy) {
    msgs.forEach((m, i) => {
      if (m.parentId === undefined) m.parentId = msgs[i - 1]?.id ?? null;
      if (m.selectedChildId === undefined) m.selectedChildId = msgs[i + 1]?.id ?? null;
    });
  }
  for (const m of msgs) {
    if (m.parentId === undefined) m.parentId = null;
    if (m.selectedChildId === undefined) m.selectedChildId = null;
  }

  const byId = new Map(msgs.map((m) => [m.id, m]));
  for (const m of msgs) {
    if (m.parentId !== null && (m.parentId === m.id || !byId.has(m.parentId))) m.parentId = null;
  }
  for (const m of msgs) {
    if (m.selectedChildId === null) continue;
    const child = byId.get(m.selectedChildId);
    if (!child || child.parentId !== m.id || child.id === m.id) m.selectedChildId = null;
  }
  if (!conv.rootMessageId || !byId.has(conv.rootMessageId)) {
    const roots = msgs.filter((m) => m.parentId === null);
    conv.rootMessageId = (roots[0] || msgs[0])?.id ?? null;
  }
}

/** 导入：本地合并/替换后整体覆盖到服务端 */
export async function importConversations(list, mode = 'merge') {
  const incoming = (Array.isArray(list) ? list : []).filter((c) => c && Array.isArray(c.messages)).map((c) => {
    // 原样保留会话字段（rootMessageId / titleFinal 等），只对必需项做兜底 ——
    // 用白名单重建会把分支树、重新生成的版本、工具消息整片丢掉。
    const legacyTree = c.rootMessageId === undefined;
    const conv = {
      ...c,
      id: c.id || 'c_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      uuid: c.uuid || uuid(),
      title: c.title || '',
      createdAt: c.createdAt || Date.now(),
      updatedAt: c.updatedAt || Date.now(),
      pinned: Boolean(c.pinned),
      // 分组归属与会话级设置：导出/导入必须原样带回，否则分组会丢失
      groupId: c.groupId || null,
      settings: c.settings && typeof c.settings === 'object' ? c.settings : {},
    };
    conv.messages = (c.messages || []).map((m) => {
      const out = { ...m };
      out.id = m.id || 'm_' + Math.random().toString(36).slice(2, 8);
      // tool 消息必须保住：工具卡片、参数、结果都靠它还原；system 也原样保留
      out.role = IMPORT_ROLES.has(m.role) ? m.role : 'user';
      out.content = typeof m.content === 'string' ? m.content : '';
      out.createdAt = m.createdAt || Date.now();
      out.attachments = Array.isArray(m.attachments) ? m.attachments : [];
      out.annotations = Array.isArray(m.annotations) ? m.annotations : [];
      out.serverToolCalls = Array.isArray(m.serverToolCalls) ? m.serverToolCalls : [];
      out.streaming = false;   // 导入的历史不该带着「输出中」的光标
      // 费用定档快照：格式不对就丢掉，免得渲染时炸
      if (m.cost && typeof m.cost === 'object' && m.cost.text) {
        out.cost = { text: String(m.cost.text), value: Number(m.cost.value) || 0, peak: Boolean(m.cost.peak), at: Number(m.cost.at) || 0 };
      } else {
        delete out.cost;
      }
      return out;
    });
    repairBranchTree(conv, legacyTree);
    return conv;
  });
  if (mode === 'replace') convs = incoming;
  else {
    const ids = new Set(convs.map((c) => c.id));
    for (const c of incoming) if (!ids.has(c.id)) convs.push(c);
  }
  convs.sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  await req('/api/conversations', {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({ mode: 'replace', conversations: convs }),
  }).catch(() => {});
  return incoming.length;
}

/** 完整快照导出：v3 起包含分组（各组设置存于 group.settings）与 UI 状态；withAttachments 内联附件二进制 */
export async function exportAllData({ withAttachments = false, onProgress } = {}) {
  onProgress?.({ phase: 'read', label: '读取服务端数据…' });
  const snap = await req('/api/store');
  const raw = Array.isArray(snap.conversations) ? snap.conversations : [];
  // 附件里的 previewUrl 是本标签页的 blob: 地址，导出后必然失效，顺手剔掉省体积
  const conversations = raw.map((c) => {
    // 分支字段显式落盘：undefined 在 JSON 里会被整个省掉，导入端分不清
    // 「没有选中子节点」和「字段缺失」，旧会话（无 rootMessageId）补一条单链
    const legacy = c.rootMessageId === undefined;
    const src = c.messages || [];
    const messages = src.map((m, i) => ({
      ...m,
      parentId: m.parentId === undefined ? (legacy ? (src[i - 1]?.id ?? null) : null) : (m.parentId ?? null),
      selectedChildId: m.selectedChildId === undefined ? (legacy ? (src[i + 1]?.id ?? null) : null) : (m.selectedChildId ?? null),
      attachments: (m.attachments || []).map((a) => {
        const { previewUrl, ...rest } = a;
        return { ...rest, ready: true };
      }),
    }));
    return {
      ...c,
      rootMessageId: legacy ? (src[0]?.id ?? null) : c.rootMessageId,
      messages,
    };
  });
  const out = {
    app: 'deepseek-chatbox',
    version: 3,
    exportedAt: Date.now(),
    conversations,
    settings: snap.settings || {},
    ui: snap.ui || {},
    groups: Array.isArray(snap.groups) ? snap.groups : [],
  };
  if (withAttachments) {
    onProgress?.({ phase: 'attachments', done: 0, total: 1, label: '打包附件…' });
    const { data, bytes } = await collectAttachmentData(conversations, (id) => attachmentUrl(id), {
      onProgress: ({ done, total }) => onProgress?.({
        phase: 'attachments', done, total,
        label: `打包附件 ${done}/${total}…`,
      }),
    });
    out.attachmentData = data;
    out.attachmentBytes = bytes;
  }
  return out;
}

/** 完整快照导入：对话 + 分组 + 全局设置 + UI。merge 时分组按 id 合并，replace 时整体替换 */
export async function importAllData(data, mode = 'merge', { onProgress } = {}) {
  const d = Array.isArray(data) ? { conversations: data } : (data || {});
  const incoming = Array.isArray(d.conversations) ? d.conversations : [];
  const incGroups = (Array.isArray(d.groups) ? d.groups : []).filter((g) => g && g.id);
  // 内联附件先还原（换成当前实例的附件 id），再写对话
  if (d.attachmentData) {
    const cnt = Object.keys(d.attachmentData).length;
    onProgress?.({ phase: 'attachments', done: 0, total: cnt, label: `还原内联附件 0/${cnt}…` });
    try {
      await restoreAttachmentData(incoming, d.attachmentData, uploadAttachment, ({ done, total, restored }) => {
        onProgress?.({ phase: 'attachments', done, total, label: `还原内联附件 ${done}/${total}（成功 ${restored}）…` });
      });
    } catch {}
  }
  onProgress?.({ phase: 'write', label: `写入 ${incoming.length} 个对话…` });
  const n = await importConversations(incoming, mode);
  if (incGroups.length || mode === 'replace') {
    let next = incGroups;
    if (mode === 'merge') {
      const byId = new Map(groups.map((g) => [g.id, g]));
      for (const g of incGroups) byId.set(g.id, g);
      next = [...byId.values()];
    }
    groups = next;
    await req('/api/groups', {
      method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ groups }),
    });
  }
  if (d.settings && typeof d.settings === 'object') saveSettings(d.settings);
  if (d.ui && typeof d.ui === 'object') saveUI(d.ui);
  return n;
}

export async function clearAllOnServer() {
  convs = [];
  await req('/api/conversations', { method: 'DELETE' }).catch(() => {});
}

/** 按「置顶 / 今天 / 7 天内 / 30 天内 / 月份」分组 */
export function groupConversations(list) {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const week = dayStart - 6 * 864e5;
  const month = dayStart - 29 * 864e5;
  const groups = new Map();
  const put = (key, item) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  };
  const sorted = [...list].sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  for (const c of sorted) {
    if (c.pinned) { put('__pinned', c); continue; }
    const t = c.updatedAt || c.createdAt;
    if (t >= dayStart) put('__today', c);
    else if (t >= week) put('__week', c);
    else if (t >= month) put('__month', c);
    else {
      const d = new Date(t);
      put(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, c);
    }
  }
  const order = ['__pinned', '__today', '__week', '__month'];
  const keys = [...groups.keys()].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return b.localeCompare(a);
  });
  return keys.map((k) => ({ key: k, items: groups.get(k) }));
}

export function searchConversations(query) {
  const q = query.trim().toLowerCase();
  if (!q) return allConversations();
  return allConversations().filter((c) => {
    if ((c.title || '').toLowerCase().includes(q)) return true;
    return (c.messages || []).some((m) => (m.content || '').toLowerCase().includes(q));
  });
}

/* ---------------------------- 附件（服务端落盘） ---------------------------- */
export async function uploadAttachment(blob, filename) {
  const r = await fetch('/api/attachments', {
    method: 'POST',
    headers: {
      'content-type': blob.type || 'application/octet-stream',
      'x-filename': encodeURIComponent(filename || 'file'),
    },
    body: blob,
  });
  const text = await r.text();
  if (!r.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error; } catch {}
    throw new Error(msg || ('HTTP ' + r.status));
  }
  return JSON.parse(text);
}

export function attachmentUrl(id) {
  return '/api/attachments/' + encodeURIComponent(id);
}

/* ------------------------------ 分组 ------------------------------ */
export function allGroups() {
  return groups;
}

export function getGroup(id) {
  return groups.find((g) => g.id === id) || null;
}

let groupsTimer = null;
export function saveGroups() {
  clearTimeout(groupsTimer);
  groupsTimer = setTimeout(() => {
    req('/api/groups', { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ groups }) })
      .catch((e) => console.warn('保存分组失败：', e.message));
  }, 250);
}

export function createGroup(name, settingsPatch = {}) {
  const g = {
    id: 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    name: name || '新分组',
    createdAt: Date.now(),
    settings: settingsPatch.settings || {},
  };
  groups.push(g);
  saveGroups();
  return g;
}

export function updateGroup(id, patch) {
  const g = getGroup(id);
  if (!g) return null;
  Object.assign(g, patch);
  saveGroups();
  return g;
}

export function deleteGroup(id) {
  const i = groups.findIndex((g) => g.id === id);
  if (i < 0) return false;
  groups.splice(i, 1);
  for (const c of convs) if (c.groupId === id) c.groupId = null;
  saveGroups();
  saveConversations();
  return true;
}

export function moveConversationToGroup(convId, groupId) {
  const c = getConversation(convId);
  if (!c) return;
  c.groupId = groupId || null;
  c.updatedAt = Date.now();
  saveConversations();
}

/** 生效设置：全局 ← 分组 ← 会话，逐层覆盖 */
/** 能力层：全局设置 ← 分组设置覆盖。决定「能不能用」，不含会话层。 */
export function capabilitySettings(conv) {
  const g = conv && conv.groupId ? getGroup(conv.groupId) : null;
  return { ...settings, ...(g && g.settings ? g.settings : {}) };
}

/**
 * 能力闸门：设置页开关决定「能不能用」，会话层不得突破。
 * 其余字段（thinking / search / readUrl / effort / model）会话层优先，能力层仅作默认值。
 */
const CAPABILITY_GATES = [
  'mock', 'autoTitle', 'localTools', 'subAgentEnabled',
  'cmdEnabled', 'evalEnabled', 'jsonMode', 'safety',
];

/**
 * 生效设置 = 能力层 + 会话层。
 * 能力层：全局设置，分组可覆盖（能不能用）
 * 会话层：当前会话设置（发送框按钮写入），决定这次要不要用
 * @param conv 会话对象
 * @param sessionOverride 会话层覆盖（欢迎页尚未建会话时传草稿）
 */
export function effectiveSettings(conv, sessionOverride = null) {
  const cap = capabilitySettings(conv);
  const sess = sessionOverride || (conv && conv.settings) || {};
  const out = { ...cap, ...sess };
  for (const k of CAPABILITY_GATES) {
    if (cap[k] === false) out[k] = false;
  }
  if (cap.reminder && cap.reminder.enabled === false) {
    out.reminder = { ...(out.reminder || cap.reminder), enabled: false };
  }
  return out;
}

/** 当前会话是否有自定义设置（含所属分组） */
export function hasCustomScope(conv) {
  if (!conv) return false;
  const g = conv.groupId ? getGroup(conv.groupId) : null;
  return Boolean(conv.settings?.custom || g?.settings?.custom);
}
