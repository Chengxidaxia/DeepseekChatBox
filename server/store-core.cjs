/* DeepSeek Chatbox — 服务端存储核心（纯 CJS，无依赖；源码版与便携版共用）
 * 所有数据落在 dataDir 下：
 *   settings.json       设置（API Key 用 Windows DPAPI 加密，绑定当前 Windows 用户）
 *   conversations.json  全部对话
 *   ui.json             界面状态
 *   attachments/        上传的图片等附件
 *   backups/            自动备份（保留最近 10 份）
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_SETTINGS = {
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
  // 脚本解释器：空 = 自动探测；填了路径就只认它
  pythonPath: '',
  luaPath: '',
  rubyPath: '',
  // 工具按需加载：每轮最多检索下发几个本地工具（省 token），默认 8
  toolTopK: 8,
  // local = 本机 web_search / fetch_url（可与其他本地工具共存）；official = DeepSeek 官方服务端工具
  searchMode: 'local',
  // 官方峰谷定价（元 / 百万 tokens）
  prices: {
    currency: 'CNY',
    flash: { hitIdle: 0.02, hitPeak: 0.04, missIdle: 1, missPeak: 2, outIdle: 4, outPeak: 8 },
    pro: { hitIdle: 0.15, hitPeak: 0.3, missIdle: 4.5, missPeak: 9, outIdle: 13.5, outPeak: 27 },
  },
  peakMode: 'auto',
  apiKey: '',
};

/** 旧版单档价格 → 峰谷双档；无旧数据回落官方默认值 */
function migratePrices(p) {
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

/* -------------------- API Key 静态加密（Windows DPAPI / 其它平台 AES-GCM） --------------------
 * 具体实现见 server/secret.cjs：Windows 用 DPAPI 绑当前账户，Linux/macOS/容器用
 * AES-256-GCM + data/.key（权限 600）。密文前缀 dpapi: / aes: 按前缀路由。
 * 没有可用加密手段时回退明文并告警。
 */
const { createSecretBox } = require('./secret.cjs');

function createStore({ dataDir, log = console.log, debug = null, defaults = null }) {
  const dbg = typeof debug === 'function' ? debug : () => {};
  const secret = createSecretBox({ dataDir, log });
  const KEY_ENC = new RegExp('^(dpapi|aes):');
  /* config.json 的 limits：只能收紧。由 server.mjs 启动时注入 */
  let hardLimits = {};
  const dir = dataDir;
  const attachmentsDir = path.join(dir, 'attachments');
  const backupsDir = path.join(dir, 'backups');
  const settingsFile = path.join(dir, 'settings.json');
  const convsFile = path.join(dir, 'conversations.json');
  const uiFile = path.join(dir, 'ui.json');
  const groupsFile = path.join(dir, 'groups.json');
  const attIndexFile = path.join(attachmentsDir, 'index.json');

  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  function readJson(file, fallback) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (!raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch (e) {
      if (e.code !== 'ENOENT') log('[store] 读取失败 ' + file + ': ' + e.message);
      return fallback;
    }
  }

  function writeAtomic(file, obj) {
    const body = JSON.stringify(obj, null, 1);
    dbg(`[store] 写 ${path.basename(file)} ${body.length}B`);
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  }

  // 文件里改过的键优先；缺的键用 config.json 的 defaults 兜底，再退回内置默认
  let settings = Object.assign({}, DEFAULT_SETTINGS, (defaults && typeof defaults === 'object' ? defaults : {}), readJson(settingsFile, {}));
  settings.reminder = Object.assign({}, DEFAULT_SETTINGS.reminder, settings.reminder || {});

  /* API Key：启动时解密到内存（apiKeyEnc）；旧版明文自动迁移成 DPAPI 密文。 */
  let apiKeyPlain = '';
  (function initApiKey() {
    const enc = settings.apiKeyEnc;
    if (enc && KEY_ENC.test(String(enc))) {
      try {
        apiKeyPlain = secret.decrypt(String(enc));
      } catch (e) {
        log('[store] API Key 解密失败，请在设置里重新填写：' + e.message);
        apiKeyPlain = '';
      }
      return;
    }
    if (settings.apiKey) {
      apiKeyPlain = String(settings.apiKey);
      try {
        settings.apiKeyEnc = secret.encrypt(apiKeyPlain);
        delete settings.apiKey;
        writeAtomic(settingsFile, settings);
        log(secret.kind() === 'dpapi'
          ? '[store] API Key 已用 Windows DPAPI 加密（绑定当前用户）'
          : '[store] API Key 已用 AES-256-GCM 加密（密钥 data/.key）');
      } catch (e) {
        log('[store] API Key 加密失败，暂以明文保存：' + e.message);
      }
    }
  })();
  // 价格结构升级（旧版单档 → 峰谷双档），变了就写回磁盘，避免每次启动重复迁移
  const rawPrices = JSON.stringify(settings.prices || null);
  settings.prices = migratePrices(settings.prices);
  if (rawPrices !== JSON.stringify(settings.prices)) {
    try { writeAtomic(settingsFile, settings); } catch (e) { log('价格结构迁移写盘失败：' + e.message); }
  }
  let conversations = readJson(convsFile, []);
  if (!Array.isArray(conversations)) conversations = [];

  /* 服务端有 run 在跑的会话：前端整份 PUT 时只许改元字段，messages 以服务端为准 */
  const activeRuns = new Map();   // convId -> runId
  let saveTimer = null;           // 增量写入的合并节流
  /* 前端整份 PUT 时，run 中的会话只允许改这些字段 */
  const META_ONLY = ['title', 'titleFinal', 'pinned', 'groupId', 'settings', 'createdAt'];
  let ui = readJson(uiFile, {});
  let groups = readJson(groupsFile, []);
  if (!Array.isArray(groups)) groups = [];
  let attIndex = readJson(attIndexFile, {});

  /* 首次运行时把默认值落盘，便于用户直接看到/编辑文件 */
  if (!fs.existsSync(settingsFile)) writeAtomic(settingsFile, settings);
  if (!fs.existsSync(uiFile)) writeAtomic(uiFile, ui);
  if (!fs.existsSync(groupsFile)) writeAtomic(groupsFile, groups);

  let lastBackup = 0;
  function backupConversations() {
    const now = Date.now();
    if (now - lastBackup < 5 * 60 * 1000) return;
    lastBackup = now;
    try {
      fs.mkdirSync(backupsDir, { recursive: true });
      if (!fs.existsSync(convsFile)) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      fs.copyFileSync(convsFile, path.join(backupsDir, 'conversations-' + stamp + '.json'));
      trimBackups();
    } catch (e) {
      log('[store] 备份失败: ' + e.message);
    }
  }

  function trimBackups(keep = 10) {
    const files = fs.readdirSync(backupsDir).filter((f) => f.startsWith('conversations-')).sort();
    while (files.length > keep) {
      try { fs.unlinkSync(path.join(backupsDir, files.shift())); } catch { /* 已删 */ }
    }
  }

  function saveConversations() {
    dbg(`[store] 保存会话 ${conversations.length} 条`);
    backupConversations();
    writeAtomic(convsFile, conversations);
  }

  function maskKey(k) {
    if (!k) return '';
    if (k.length <= 10) return '****';
    return k.slice(0, 5) + '…' + k.slice(-4);
  }

  return {
    dir,
    /* ------------------------------ 设置 ------------------------------ */
    /** 给前端的设置：不含明文 Key，只给 hasKey / keyPreview */
    publicSettings() {
      const copy = JSON.parse(JSON.stringify(settings));
      delete copy.apiKey;
      delete copy.apiKeyEnc;
      copy.hasKey = Boolean(apiKeyPlain);
      copy.keyPreview = maskKey(apiKeyPlain);
      return copy;
    },
    rawSettings() {
      return settings;
    },
    applyLimits(limits) {
      hardLimits = limits && typeof limits === 'object' ? { ...limits } : {};
      return hardLimits;
    },
    limits() { return hardLimits; },

    patchSettings(patch) {
      if (patch && typeof patch === 'object') {
        dbg('[store] 改设置 ' + Object.keys(patch).join(','));
        // 全局系统提示词变了：把「继承来的」会话副本清掉，让它们跟随新值。
        // 会话里明确设过的（systemPromptSource=conv）保持不动。
        if (Object.prototype.hasOwnProperty.call(patch, 'systemPrompt')) {
          let cleared = 0;
          for (const c of conversations) {
            const st = c && c.settings;
            if (!st || st.systemPromptSource === 'conv') continue;
            if (st.systemPrompt !== undefined) { delete st.systemPrompt; cleared++; }
            delete st.systemPromptSource;
          }
          if (cleared) {
            dbg(`[store] 全局提示词变更，清理 ${cleared} 个会话的旧副本`);
            saveConversations();
          }
        }
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'hasKey' || k === 'keyPreview') continue;
          if (k === 'apiKey') {
            const key = String(v || '').trim();
            apiKeyPlain = key;
            delete settings.apiKey;
            delete settings.apiKeyEnc;
            if (key) {
              try { settings.apiKeyEnc = secret.encrypt(key); }
              catch (e) { settings.apiKey = key; log('[store] API Key 加密失败，暂以明文保存：' + e.message); }
            }
            continue;
          }
          if (k === 'reminder' || k === 'prices') {
            settings[k] = Object.assign({}, settings[k], v || {});
          } else {
            settings[k] = v;
          }
        }
      }
      writeAtomic(settingsFile, settings);
      return this.publicSettings();
    },
    getApiKey() {
      return apiKeyPlain || process.env.DEEPSEEK_API_KEY || '';
    },
    getBaseUrl() {
      return settings.baseUrl || 'https://api.deepseek.com';
    },

    /* ------------------------------ UI ------------------------------ */
    getUi() {
      return ui;
    },
    setUi(patch) {
      ui = Object.assign({}, ui, patch || {});
      writeAtomic(uiFile, ui);
      return ui;
    },

    /* ----------------------------- 分组 ----------------------------- */
    listGroups() {
      return groups;
    },
    upsertGroup(group) {
      if (!group || !group.id) throw new Error('group.id 必填');
      const i = groups.findIndex((g) => g.id === group.id);
      if (i >= 0) groups[i] = group;
      else groups.push(group);
      writeAtomic(groupsFile, groups);
      return group;
    },
    deleteGroup(id) {
      const i = groups.findIndex((g) => g.id === id);
      if (i < 0) return false;
      groups.splice(i, 1);
      writeAtomic(groupsFile, groups);
      // 该组下的对话退回未分组
      let touched = 0;
      for (const c of conversations) {
        if (c.groupId === id) { c.groupId = null; touched++; }
      }
      if (touched) saveConversations();
      return true;
    },
    setGroups(list) {
      if (!Array.isArray(list)) throw new Error('groups 必须是数组');
      groups = list.filter((g) => g && g.id);
      writeAtomic(groupsFile, groups);
      return groups.length;
    },

    /* ----------------------------- 对话 ----------------------------- */
    listConversations() {
      return conversations;
    },
    getConversation(id) {
      return conversations.find((c) => c.id === id) || null;
    },
    upsertConversation(conv) {
      if (!conv || !conv.id) throw new Error('conversation.id 必填');
      const i = conversations.findIndex((c) => c.id === conv.id);
      if (i >= 0) {
        const cur = conversations[i];
        // run 进行中：前端那份 messages 是旧的，只并元字段
        if (activeRuns.has(conv.id)) {
          for (const k of META_ONLY) if (k in conv) cur[k] = conv[k];
          saveConversations();
          return cur;
        }
        conversations[i] = conv;
      } else conversations.unshift(conv);
      saveConversations();
      return conv;
    },
    deleteConversation(id) {
      const i = conversations.findIndex((c) => c.id === id);
      if (i < 0) return false;
      conversations.splice(i, 1);
      saveConversations();
      return true;
    },
    replaceConversations(list, mode = 'replace') {
      if (!Array.isArray(list)) throw new Error('conversations 必须是数组');
      if (mode === 'merge') {
        const ids = new Set(conversations.map((c) => c.id));
        for (const c of list) if (c && c.id && !ids.has(c.id)) conversations.push(c);
      } else {
        const incoming = list.filter((c) => c && c.id);
        if (activeRuns.size) {
          // run 进行中：这些会话的 messages 必须以服务端为准，前端只贡献元字段；
          // 服务端刚建好、前端还没拉到的会话也要留下，否则会被整份 PUT 抹掉。
          const next = [];
          for (const inc of incoming) {
            const cur = conversations.find((c) => c.id === inc.id);
            if (cur && activeRuns.has(inc.id)) {
              for (const k of META_ONLY) if (k in inc) cur[k] = inc[k];
              next.push(cur);
            } else {
              next.push(inc);
            }
          }
          for (const cur of conversations) {
            if (activeRuns.has(cur.id) && !next.some((c) => c.id === cur.id)) next.push(cur);
          }
          conversations = next;
        } else {
          conversations = incoming;
        }
      }
      saveConversations();
      return conversations.length;
    },
    clearConversations() {
      conversations = [];
      saveConversations();
      return 0;
    },

    /**
     * 用编辑后的上下文替换**当前选中分支链**（上下文编辑器用）。
     * list = [{ id?, role, content, createdAt? }]，顺序即新链顺序。
     * 分支安全：只重建当前选中链，不选中/被放弃的其它分支原样保留；
     *   原链上被删节点的未选中子树向上提升，挂到最近的存活祖先（找不到则作新根）。
     * 只保留 role/content/createdAt，工具调用等派生字段丢弃（避免链与 tool_calls 对不上）。
     */
    replaceContext(convId, list, opts = {}) {
      const c = this.getConversation(convId);
      if (!c) return { ok: false, error: '会话不存在' };
      if (!Array.isArray(list)) return { ok: false, error: 'messages 必须是数组' };
      if (list.length > 4000) return { ok: false, error: '消息太多（上限 4000 条）' };
      const roles = new Set(['user', 'assistant', 'system']);

      const all = Array.isArray(c.messages) ? c.messages : [];
      const byId = new Map(all.map((m) => [m.id, m]));
      const allIds = new Set(all.map((m) => m.id));
      // 当前选中链（与前端 visibleMessages / chat-run 同口径）
      const oldChain = [];
      if (all.length) {
        if (c.rootMessageId === undefined || !byId.has(c.rootMessageId)) {
          // 旧线性会话 / 树损坏：整份按顺序视作一条链
          oldChain.push(...all);
        } else {
          const seen = new Set();
          let id = c.rootMessageId;
          while (id && !seen.has(id)) {
            seen.add(id);
            const m = byId.get(id);
            if (!m) break;
            oldChain.push(m);
            id = m.selectedChildId ?? null;
          }
          if (!oldChain.length) oldChain.push(...all);
        }
      }
      const oldChainIds = new Set(oldChain.map((m) => m.id));
      const outside = all.filter((m) => !oldChainIds.has(m.id));   // 未选中的其它分支
      const outsideIds = new Set(outside.map((m) => m.id));
      const oldPos = new Map(oldChain.map((m, i) => [m.id, i]));

      // 1) 规范化输入，生成新链节点（只复用旧链上的 id；别的分支的 id 不挪用，避免重复节点）
      const used = new Set();
      const newChain = [];
      for (const raw of list) {
        const role = String(raw && raw.role || '');
        const want = raw && raw.id ? String(raw.id) : '';
        const old = want && oldChainIds.has(want) ? byId.get(want) : null;
        // 工具结果角色只允许原样保留（tool_call_id 配对不能被编辑掉）；新建消息不接受 tool
        if (!roles.has(role) && !(role === 'tool' && old && old.role === 'tool')) {
          return { ok: false, error: `未知角色：${role}` };
        }
        const content = String(raw && raw.content || '');
        if (content.length > 200000) return { ok: false, error: '单条内容超过 200000 字符' };
        let id;
        if (old && !used.has(want)) id = want;
        else {
          do { id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
          while (allIds.has(id) || used.has(id));
        }
        used.add(id);
        const createdAt = Number(raw && raw.createdAt) || (old ? Number(old.createdAt) || Date.now() : Date.now());
        // 保留同 id 旧消息的全部派生字段（思考内容 reasoning / 思考耗时 / 附件 / 工具调用 /
        // 引用 annotations / 用量与费用 / 模型 …）—— 编辑器只改角色与正文，
        // 以前这里重建节点只带 id/role/content/createdAt，保存一次思考全丢、附件全丢。
        let node;
        if (old && id === want) {
          node = { ...old, id, role, content, createdAt };
          if (role !== old.role) {
            // 角色确实被改了：清掉只属于原角色的字段，免得 user 消息带着 reasoning / toolCalls
            for (const k of ['toolCalls', 'toolResults', 'serverToolCalls', 'reasoning', 'reasoningSeconds',
              'model', 'usage', 'cost', 'finishReason', 'refusal', 'error', 'aborted', 'annotations',
              'attachments', 'tool_call_id', 'name', 'toolOk', 'toolMs']) delete node[k];
          }
          if (node.streaming) node.streaming = false;
        } else {
          node = { id, role, content, createdAt };
        }
        newChain.push(node);
      }
      const newIds = new Set(newChain.map((n) => n.id));

      // 原链上被删节点：它的未选中子分支向上提升到最近一个仍在新链里的祖先（没有则作新根）
      const liftTo = (deletedId) => {
        const i0 = oldPos.get(deletedId);
        if (i0 === undefined) return null;
        for (let i = i0 - 1; i >= 0; i--) if (newIds.has(oldChain[i].id)) return oldChain[i].id;
        return null;
      };
      for (const m of outside) {
        let pid = m.parentId ?? null;
        if (pid && !newIds.has(pid) && !outsideIds.has(pid)) pid = oldChainIds.has(pid) ? liftTo(pid) : null;
        m.parentId = pid;
        const cid = m.selectedChildId ?? null;
        if (cid && !outsideIds.has(cid) && !newIds.has(cid)) m.selectedChildId = null;
      }

      // 2) 组装消息数组：未选中分支原样保留 + 新链节点（旧链保留的按新内容重建，新 id 节点追加）
      const keptNodes = new Map();
      for (const n of newChain) {
        if (oldChainIds.has(n.id)) keptNodes.set(n.id, { ...n, parentId: null, selectedChildId: null });
      }
      const nextMsgs = [];
      for (const m of all) {
        if (oldChainIds.has(m.id)) {
          const n = keptNodes.get(m.id);
          if (n) nextMsgs.push(n);              // 被删掉的旧链节点不进新树
        } else nextMsgs.push(m);
      }
      for (const n of newChain) {
        if (!oldChainIds.has(n.id)) nextMsgs.push({ ...n, parentId: null, selectedChildId: null });
      }
      const nextById = new Map(nextMsgs.map((m) => [m.id, m]));
      for (let i = 0; i < newChain.length; i++) {
        const n = nextById.get(newChain[i].id);
        n.parentId = i === 0 ? null : newChain[i - 1].id;
        n.selectedChildId = i === newChain.length - 1 ? null : newChain[i + 1].id;
      }
      c.messages = nextMsgs;
      c.rootMessageId = newChain.length
        ? newChain[0].id
        : (nextMsgs.find((m) => (m.parentId ?? null) === null)?.id ?? null);

      /* 系统提示词：不是 messages 里的一条，而是会话自己的设置。
       * 编辑器把它当成「上下文第一段」一起改，所以这里一并落盘：
       *   非空 → 写 cost conv 自己的（systemPromptSource=conv，否则合并时会被全局盖掉）
       *   空   → 删掉，回退到分组/全局（空字符串不能当成"显式的空提示词"） */
      if (Object.prototype.hasOwnProperty.call(opts, 'systemPrompt')) {
        const raw = opts.systemPrompt;
        const sp = raw === null || raw === undefined ? '' : String(raw);
        if (!sp.trim()) {
          if (c.settings) {
            delete c.settings.systemPrompt;
            delete c.settings.systemPromptSource;
            if (!Object.keys(c.settings).length) delete c.settings;
          }
        } else {
          if (!c.settings || typeof c.settings !== 'object') c.settings = {};
          c.settings.systemPrompt = sp;
          c.settings.systemPromptSource = 'conv';
        }
      }

      c.updatedAt = Date.now();
      saveConversations();
      return {
        ok: true, count: newChain.length, rootMessageId: c.rootMessageId,
        messages: newChain.map((n) => nextById.get(n.id)), keptBranches: outside.length,
      };
    },

    /* ------------------ 增量写入（服务端对话 run 专用） ------------------ */
    /**
     * 追加消息并建分支：等价前端 branches.appendBranch。
     * msgs[0] 挂到 parentId 下，后面顺连成链；parentId 为空表示新的根。
     */
    appendMessages(convId, msgs, { parentId = null } = {}) {
      const c = this.getConversation(convId);
      if (!c) throw new Error('会话不存在：' + convId);
      if (c.messages === undefined) c.messages = [];
      // 去重：前端乐观插入过的消息会带着同一个 id 再来一次，不能插成两个节点
      const seen = new Set(c.messages.map((m) => m.id));
      const list = (Array.isArray(msgs) ? msgs : []).filter((m) => m && m.id && !seen.has(m.id));
      if (!list.length) return c.messages.find((m) => m.id === (msgs && msgs[0] && msgs[0].id)) || null;
      // 兼容没有分支字段的旧会话（同 normalizeConv）
      if (c.rootMessageId === undefined) {
        c.rootMessageId = c.messages[0]?.id ?? null;
        c.messages.forEach((m, i) => {
          if (m.parentId === undefined) m.parentId = c.messages[i - 1]?.id ?? null;
          if (m.selectedChildId === undefined) m.selectedChildId = c.messages[i + 1]?.id;
        });
      }
      if (parentId === null || parentId === undefined) {
        if (!c.rootMessageId) c.rootMessageId = list[0].id;
      } else {
        const p = c.messages.find((m) => m.id === parentId);
        if (p) p.selectedChildId = list[0].id;
      }
      list.forEach((m, i) => {
        m.parentId = list[i - 1]?.id ?? parentId ?? null;
        m.selectedChildId = list[i + 1]?.id;
        c.messages.push(m);
      });
      c.updatedAt = Date.now();
      this.writeSoon();
      return list[list.length - 1];
    },
    patchMessage(convId, msgId, patch, { immediate = false } = {}) {
      const c = this.getConversation(convId);
      const m = c && (c.messages || []).find((x) => x.id === msgId);
      if (!m) return null;
      Object.assign(m, patch || {});
      c.updatedAt = Date.now();
      if (immediate) this.flushSave(); else this.writeSoon();
      return m;
    },
    appendToolMessage(convId, { callId, name, content, ok, ms, parentId = null }) {
      const msg = {
        id: 't_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        role: 'tool', tool_call_id: callId, name,
        content: content ?? '', toolOk: ok !== false, toolMs: ms ?? 0, createdAt: Date.now(),
      };
      return this.appendMessages(convId, [msg], { parentId });
    },
    patchConversation(convId, patch, { immediate = false } = {}) {
      const c = this.getConversation(convId);
      if (!c) return null;
      Object.assign(c, patch || {});
      c.updatedAt = Date.now();
      if (immediate) this.flushSave(); else this.writeSoon();
      return c;
    },
    markRun(convId, runId) { activeRuns.set(convId, runId); return true; },
    clearRun(convId) { return activeRuns.delete(convId); },
    activeRunOf(convId) { return activeRuns.get(convId) || null; },

    /** 合并写盘：流式期间不做逐 token 写，500ms 合并一次 */
    writeSoon(ms = 500) {
      if (saveTimer) return;
      saveTimer = setTimeout(() => { saveTimer = null; saveConversations(); }, ms);
      if (typeof saveTimer.unref === 'function') saveTimer.unref();
    },
    flushSave() {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveConversations();
    },

    /** 进程重启后清理「输出中」的残留消息，并补齐缺失的 tool 结果（否则下一轮请求 400） */
    recoverOrphans() {
      let fixed = 0;
      for (const c of conversations) {
        const msgs = c.messages || [];
        const toolIds = new Set(msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
        let touched = false;
        for (const m of msgs) {
          if (m.role !== 'assistant' || !m.streaming) continue;
          m.streaming = false;
          if (!m.content && !m.error) m.error = '服务中断，回答已中止';
          for (const tc of m.toolCalls || []) {
            if (!tc?.id || toolIds.has(tc.id)) continue;
            const node = {
              id: 't_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
              role: 'tool', tool_call_id: tc.id, name: tc.function?.name || '',
              content: '已中止', toolOk: false, toolMs: 0, createdAt: Date.now(),
              parentId: m.id,
              selectedChildId: null,
            };
            // 挂在对应回答下面；只有它还没有选中子节点时才接管 selectedChildId，
            // 不能像以前那样塞到数组末尾、接到无关分支的尾巴上（会串链）
            if (!m.selectedChildId) m.selectedChildId = node.id;
            msgs.push(node);
            toolIds.add(tc.id);
          }
          fixed++;
          touched = true;
        }
        if (touched) c.updatedAt = Date.now();
      }
      if (fixed) saveConversations();
      return { fixed };
    },

    /* ---------------------------- 附件 ---------------------------- */
    saveAttachment(buffer, filename, mime) {
      const ext = (path.extname(filename || '') || guessExt(mime)).slice(0, 10).replace(/[^\w.]/g, '');
      const id = 'att_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
      const stored = id + ext;
      fs.writeFileSync(path.join(attachmentsDir, stored), buffer);
      attIndex[id] = { id, file: stored, name: filename || stored, mime: mime || 'application/octet-stream', size: buffer.length, createdAt: Date.now() };
      writeAtomic(attIndexFile, attIndex);
      return { id, url: '/api/attachments/' + id, name: attIndex[id].name, size: buffer.length, mime: attIndex[id].mime };
    },
    listAttachments() {
      return Object.values(attIndex)
        .map((m) => ({ ...m }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },
    attachmentPath(id) {
      const m = attIndex[id];
      return m ? path.join(attachmentsDir, m.file) : null;
    },
    readAttachment(id) {
      const meta = attIndex[id];
      if (!meta) return null;
      const file = path.join(attachmentsDir, meta.file);
      if (!fs.existsSync(file)) return null;
      return { meta, buffer: fs.readFileSync(file) };
    },
    deleteAttachment(id) {
      const meta = attIndex[id];
      if (!meta) return false;
      try { fs.unlinkSync(path.join(attachmentsDir, meta.file)); } catch {}
      delete attIndex[id];
      writeAtomic(attIndexFile, attIndex);
      return true;
    },

    /* ---------------------------- 手动备份 ---------------------------- */
    backupNow(note = '') {
      fs.mkdirSync(backupsDir, { recursive: true });
      if (!fs.existsSync(convsFile)) writeAtomic(convsFile, conversations);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const tag = String(note || '').replace(/[^\w-]/g, '').slice(0, 20);
      const name = `conversations-${stamp}${tag ? '-' + tag : ''}.json`;
      dbg('[store] 手动备份 ' + name);
      const file = path.join(backupsDir, name);
      fs.copyFileSync(convsFile, file);
      trimBackups();
      return { file: name, size: fs.statSync(file).size, createdAt: Date.now() };
    },
    backupsDir() { return backupsDir; },
    listBackups() {
      try {
        return fs.readdirSync(backupsDir)
          .filter((f) => f.startsWith('conversations-') && f.endsWith('.json'))
          .sort()
          .reverse()
          .map((f) => {
            const st = fs.statSync(path.join(backupsDir, f));
            return { file: f, size: st.size, createdAt: st.mtimeMs };
          });
      } catch { return []; }
    },
    restoreBackup(file, mode = 'replace') {
      const name = path.basename(String(file || ''));
      const full = path.join(backupsDir, name);
      if (!name || !fs.existsSync(full)) throw new Error('备份不存在：' + name);
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!Array.isArray(data)) throw new Error('备份内容不是会话数组');
      this.backupNow('prerestore');   // 恢复前先留一份当前状态
      const n = this.replaceConversations(data, mode === 'merge' ? 'merge' : 'replace');
      return { ok: true, conversations: n };
    },

    /* ---------------------------- 快照 / 导入 ---------------------------- */
    snapshot() {
      return {
        app: 'deepseek-chatbox',
        version: 2,
        storage: 'server',
        dataDir: dir,
        settings: this.publicSettings(),
        ui,
        groups,
        conversations,
      };
    },
    importSnapshot(data, mode = 'merge') {
      let n = 0;
      if (Array.isArray(data)) {
        n = this.replaceConversations(data, mode);
      } else if (data && typeof data === 'object') {
        if (Array.isArray(data.conversations)) n = this.replaceConversations(data.conversations, mode);
        if (data.settings) this.patchSettings(data.settings);
        if (data.ui) this.setUi(data.ui);
        if (Array.isArray(data.groups)) this.setGroups(data.groups);
      }
      return n;
    },
  };
}

function guessExt(mime) {
  const map = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
    'application/pdf': '.pdf', 'text/plain': '.txt', 'audio/ogg': '.ogg', 'audio/wav': '.wav',
  };
  return map[mime] || '.bin';
}

module.exports = { createStore, DEFAULT_SETTINGS };
