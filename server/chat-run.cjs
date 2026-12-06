'use strict';
/**
 * 服务端对话 run：状态机 + agent loop + 落盘 + 浏览器委托。
 *
 * 一次 run 就是「用户一次输入 → 模型若干轮 → 最终回答」的全过程，原先由浏览器
 * (public/js/app.js 的 runStream/streamRound) 执行，现在整体搬到这里。
 *
 * 关键约束：
 *   - 工具执行是普通 async，AbortController 停不住，每个 await 前后都要看 run.aborted
 *   - 同会话串行（409），跨会话限并发；排队只给插件用
 *   - 落盘只走 store 的增量方法，不整份覆盖
 *   - 断连默认不中止（刷新页面不丢生成），sink 置空降级
 */

const crypto = require('node:crypto');
const { ChatError } = require('./chat-core.cjs');
const { capOf } = require('./toolpick.cjs');

const MODES = new Set(['send', 'regenerate', 'continue', 'edit']);
const KEEP_MS = 30 * 60 * 1000;
const TOOL_LIMIT_NOTE = '\n\n【工具轮次已达上限】不要再调用工具，请基于上面已经拿到的工具结果直接作答；确实还缺信息的，就在回答里说明还缺什么。';

const uid = (p) => p + '_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const nowMs = () => Date.now();

/** 当前选中的那条链（等价前端 visibleMessages） */
function visibleMessages(conv) {
  if (!conv) return [];
  const msgs = conv.messages || [];
  if (conv.rootMessageId === undefined) {
    conv.rootMessageId = msgs[0]?.id ?? null;
    msgs.forEach((m, i) => {
      if (m.parentId === undefined) m.parentId = msgs[i - 1]?.id ?? null;
      if (m.selectedChildId === undefined) m.selectedChildId = msgs[i + 1]?.id;
    });
  }
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const path = [];
  const seen = new Set();
  let id = conv.rootMessageId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const m = byId.get(id);
    if (!m) break;
    path.push(m);
    id = m.selectedChildId ?? null;
  }
  return path;
}

function chainTail(conv) {
  const p = visibleMessages(conv);
  return p.length ? p[p.length - 1] : null;
}

function createChatRuns({
  store, cpl, core, log = console.log, debug = null, trace = null,
  delegateTimeoutMs = 30000, maxRounds = 1024, maxConcurrent = 3, processKey = null,
}) {
  const dbg = typeof debug === 'function' ? debug : log;
  const trc = typeof trace === 'function' ? trace : dbg;
  const secret = processKey || crypto.randomBytes(32);
  const runs = new Map();            // runId -> Run（结束后保留 30 分钟）
  const byConv = new Map();          // convId -> runId（仅运行中）
  const queue = new Map();           // convId -> Job[]
  const sticky = new Map();          // convId -> { names, at }
  let seq = 0;

  const sign = (runId, callId) => crypto.createHmac('sha256', secret).update(runId + '|' + callId).digest('hex').slice(0, 32);

  function emitHook(hookId, ctx) {
    if (!cpl || typeof cpl.emit !== 'function') return Promise.resolve(ctx);
    if (!(cpl.registry?.hooks?.get(hookId) || []).length) return Promise.resolve(ctx);
    return cpl.emit(hookId, ctx, { from: 'chat' });
  }

  function pushEvent(run, name, data) {
    const payload = { runId: run.runId, ...data };
    // 正文/思考是逐 token 的，只进文件太吵；其余事件打 trace 便于对齐前端表现
    if (name !== 'content' && name !== 'reasoning') {
      trc(`[sse] ${run.logTag} ${name}` + (data?.round ? ` 第${data.round}轮` : ''));
    }
    run.lastEventAt = nowMs();
    if (run.sink && !run.sink.closed) run.sink.event(name, payload);
    try { cpl?.emitEvent?.('chat:event', { event: name, ...payload }); } catch { /* 订阅者自己的错 */ }
  }

  function runningCount() {
    let n = 0;
    for (const r of runs.values()) if (r.state === 'running' || r.state === 'delegating') n++;
    return n;
  }

  function requireConv(convId) {
    const c = convId ? store.getConversation(convId) : null;
    if (!c) throw new ChatError('ENOCONV', '会话不存在', 404);
    return c;
  }

  /* ------------------------------ 工具执行 ------------------------------ */

  function toolDefByName(name) {
    const defs = core.definitions();
    return defs.find((d) => d?.function?.name === name) || null;
  }

  function delegate(run, callId, def) {
    const token = sign(run.runId, callId);
    run.state = 'delegating';
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!run.delegations.delete(callId)) return;
        run.state = 'running';
        resolve({ ok: false, text: `${def?.function?.name || 'eval'} 未在 ${Math.round(delegateTimeoutMs / 1000)} 秒内返回（标签页可能已切走或休眠），本轮跳过该调用继续。` });
      }, delegateTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      run.delegations.set(callId, { resolve, timer, token, name: def?.function?.name || '' });
      pushEvent(run, 'tool.delegate', {
        round: run.round, callId, name: def?.function?.name || '', args: run.pendingArgs?.[callId] ?? '{}',
        token, deadlineMs: delegateTimeoutMs,
      });
    });
  }

  async function execTool(run, conv, call, settings) {
    const name = call.function?.name || '';
    let args = call.function?.arguments || '{}';
    const def = toolDefByName(name);
    const cap = capOf(def || {});

    // 浏览器专属工具：必须在页面主线程跑
    if (cap.browser || name === 'eval') {
      if (settings.evalEnabled !== true) {
        return { ok: false, text: '浏览器代码执行未开启（设置 → 通用 → 允许在浏览器里执行 JS）。' };
      }
      run.pendingArgs = run.pendingArgs || {};
      run.pendingArgs[call.id] = args;
      return delegate(run, call.id, def);
    }
    if (cap.cmd && settings.cmdEnabled !== true) {
      return { ok: false, text: '本机命令执行未开启（设置 → 通用 → 允许执行本机命令）。' };
    }
    if (cap.subagent && settings.subAgentEnabled === false) {
      return { ok: false, text: '子智能体已关闭。' };
    }

    // 子智能体与主智能体共用同一套系统提示
    if (name === 'sub_agent') {
      try {
        const parsed = typeof args === 'string' ? JSON.parse(args) : { ...(args || {}) };
        const sys = run.systemPrompt || '';
        if (sys && !parsed.system) { parsed.system = sys; args = JSON.stringify(parsed); }
      } catch { /* args 不是 JSON 就原样交给工具 */ }
    }
    if (!cpl || typeof cpl.callTool !== 'function') return { ok: false, text: '工具运行时未就绪' };
    try {
      const out = await cpl.callTool(name, args, { signal: run.ctrl.signal, convId: conv.id, caller: 'chat' });
      return out && typeof out === 'object' ? out : { ok: true, text: String(out ?? '') };
    } catch (e) {
      return { ok: false, text: '工具调用失败：' + e.message };
    }
  }

  /* -------------------------------- 主循环 -------------------------------- */

  async function loop(run) {
    const conv = requireConv(run.convId);
    let limitHit = false;

    // 本轮检索用的查询词与历史工具（与前端同口径）
    const histOf = () => visibleMessages(conv);

    for (;;) {
      if (run.aborted) break;
      if (run.round >= maxRounds) { limitHit = true; break; }
      run.round++;
      const round = run.round;

      const settings = core.effectiveSettings(conv, run.overrides);
      let history = histOf();
      // 占位 assistant 是在 buildPayload 之后才建的，历史里本来就没有它，不能再砍一刀：
      // 砍掉链尾会把刚写入的 user 消息（第一轮）或 tool 结果（后续轮）丢掉，
      // 前者让上游报「至少需要一条 user 消息」，后者让模型看不到工具结果而无限重试。
      // 只有 continue 首轮要排除目标消息——它的内容通过 continuePrefix 单独传。
      if (round === 1 && run.mode === 'continue') history = history.slice(0, -1);

      const lastUser = [...history].reverse().find((m) => m.role === 'user');
      const toolQuery = [lastUser?.content || '', ...(lastUser?.attachments || []).map((a) => a.text || '')].join(' ');
      const usedTools = [];
      const foundTools = [];
      for (const m of history) {
        for (const tc of m.toolCalls || []) if (tc?.function?.name) usedTools.push(tc.function.name);
        for (const rec of m.toolResults || []) {
          if (rec?.name !== 'find_tool') continue;
          const data = typeof rec.data === 'string' ? (() => { try { return JSON.parse(rec.data); } catch { return null; } })() : rec.data;
          if (Array.isArray(data?.names)) foundTools.push(...data.names);
          const m2 = /名字：([^\n]+)/.exec(rec.content || '');
          if (m2) for (const n of m2[1].split(',').map((x) => x.trim())) if (/^[a-z_]+$/.test(n)) foundTools.push(n);
        }
      }
      const st = sticky.get(conv.id);
      const stickyTools = st && nowMs() - st.at < KEEP_MS ? st.names : [];

      let built = core.buildPayload(history, {
        settings,
        stream: true,
        wantTitle: round === 1 && run.wantTitle,
        continuePrefix: round === 1 && run.mode === 'continue' ? run.continuePrefix : '',
        toolQuery,
        usedTools,
        stickyTools,
        foundTools,
      });
      run.systemPrompt = built.payload.messages.find((m) => m.role === 'system')?.content || '';
      dbg(`[chat] ${run.logTag} 第 ${round} 轮请求 msgs=${built.payload.messages.length} tools=${(built.payload.tools || []).length} model=${built.payload.model}`);

      // 允许 hook 改请求体
      const afterBuild = await emitHook('request.after_build', { convId: conv.id, payload: built.payload, round });
      if (afterBuild?.payload && typeof afterBuild.payload === 'object') {
        built = { ...built, payload: afterBuild.payload };
      }
      if (run.aborted) break;

      // 记下本轮「实际下发」的工具名（hook 可能改过），供下一轮固定顺序。
      // 少了这一步，pickTools 的 sticky 段永远是空的：换话题时检索命中集会变，
      // 动态工具段跟着重排/增删，tools 一变就把后面的 messages 全部踢出上游缓存
      // （实测一次从 99.9% 掉到 1.1%，15 万 token 按全价重算）。
      const sentToolNames = (built.payload.tools || [])
        .map((t) => t?.function?.name)
        .filter(Boolean);
      if (sentToolNames.length) sticky.set(conv.id, { names: sentToolNames, at: nowMs() });

      // 占位 assistant（continue 模式复用被续写的那条）
      const assistantId = run.continueTarget || uid('a');
      if (!run.continueTarget) {
        const node = {
          id: assistantId, role: 'assistant', content: '', reasoning: '', annotations: [],
          serverToolCalls: [], model: built.payload.model, createdAt: nowMs(), streaming: true,
        };
        store.appendMessages(conv.id, [node], { parentId: run.parentId });
        run.parentId = assistantId;
      } else {
        store.patchMessage(conv.id, assistantId, { streaming: true }, { immediate: true });
      }
      run.assistantId = assistantId;
      run.baseContent = run.mode === 'continue' ? (run.continuePrefix || '') : '';
      pushEvent(run, 'round.start', { round, assistantId });

      let accText = run.baseContent;
      let accReason = '';
      let lastPaint = 0;
      // 实时累计挂到 run 上：store 是 500ms 节流写的，attach 快照若读 store 会滞后一段，
      // 那段增量不会再补发 → 前端缺字。快照必须用这里的实时值。
      run.accText = accText;
      run.accReason = accReason;

      await emitHook('request.before_send', { convId: conv.id, payload: built.payload, round });
      await emitHook('model.before_call', { model: built.payload.model, round, payload: built.payload });

      let result;
      try {
        result = await core.streamChat(built.payload, {
          signal: run.ctrl.signal,
          beta: round === 1 && run.mode === 'continue',
          onEvent: (ev) => {
            if (run.aborted) return;
            if (ev.type === 'content') {
              accText += ev.text;
              run.accText = accText;
              pushEvent(run, 'content', { round, assistantId, text: ev.text });
            } else if (ev.type === 'reasoning') {
              accReason += ev.text;
              run.accReason = accReason;
              pushEvent(run, 'reasoning', { round, assistantId, text: ev.text });
            } else if (ev.type === 'usage') {
              run.usage = ev.usage;
              pushEvent(run, 'usage', { round, assistantId, usage: ev.usage });
            } else if (ev.type === 'tool_call_delta') {
              pushEvent(run, 'tool_call_delta', { round, assistantId, calls: ev.calls });
            } else if (ev.type === 'title') {
              pushEvent(run, 'title', { title: ev.title });
            } else if (ev.type === 'refusal') {
              pushEvent(run, 'refusal', { message: ev.message });
            } else if (ev.type === 'annotations') {
              pushEvent(run, 'annotations', { round, assistantId, annotations: ev.annotations });
            } else if (ev.type === 'server_tool_calls') {
              pushEvent(run, 'server_tool_calls', { calls: ev.calls });
            } else if (ev.type === 'tool_event') {
              pushEvent(run, 'tool_event', { event: ev.event });
            }
            // 流式中 500ms 落一次，避免逐 token 写盘
            const t = nowMs();
            if (t - lastPaint > 500) {
              lastPaint = t;
              store.patchMessage(conv.id, assistantId, {
                content: accText, reasoning: accReason, streaming: true,
              });
            }
          },
        });
      } catch (e) {
        if (e?.code === 'ABORT' || run.aborted) {
          store.patchMessage(conv.id, assistantId, { content: accText, reasoning: accReason, streaming: false, aborted: true }, { immediate: true });
          run.aborted = true;
          break;
        }
        store.patchMessage(conv.id, assistantId, {
          content: accText, reasoning: accReason, streaming: false,
          error: e?.message || '生成失败',
        }, { immediate: true });
        throw e;
      }

      // 本轮终稿
      const finalMsg = {
        content: accText,
        reasoning: accReason,
        streaming: false,
        annotations: result.annotations || [],
        serverToolCalls: result.serverToolCalls || [],
        toolCalls: result.toolCalls || [],
        finishReason: result.finishReason || null,
        usage: result.usage || null,
      };
      if (result.annotations) run.annotations = result.annotations;
      if (result.title) { run.title = result.title; pushEvent(run, 'title', { title: result.title }); }
      const afterReceive = await emitHook('message.after_receive', { convId: conv.id, message: finalMsg, round });
      if (afterReceive?.message && typeof afterReceive.message === 'object') Object.assign(finalMsg, afterReceive.message);
      store.patchMessage(conv.id, assistantId, finalMsg, { immediate: true });
      await emitHook('response.finish_reason', { finishReason: finalMsg.finishReason, round });
      await emitHook('model.after_call', { model: built.payload.model, round, usage: result.usage, ok: true });

      dbg(`[chat] ${run.logTag} 第 ${round} 轮完成 finish=${finalMsg.finishReason || '-'} 正文=${(finalMsg.content || '').length} 字 工具=${(finalMsg.toolCalls || []).length}`);
      pushEvent(run, 'round.end', {
        round, assistantId, finishReason: finalMsg.finishReason,
        toolCalls: finalMsg.toolCalls, usage: finalMsg.usage,
        message: { id: assistantId, role: 'assistant', ...finalMsg },
      });

      run.toolResults = [];
      let calls = result.toolCalls || [];
      if (calls.length) {
        const detected = await emitHook('response.tool_call_detected', { convId: conv.id, round, calls });
        if (Array.isArray(detected?.calls)) calls = detected.calls;
      }
      if (!calls.length) break;

      // 执行工具
      const roundRecords = [];
      // 同一轮里多条 tool 结果必须串成一条链。全部挂在 assistant 下会变成兄弟分支，
      // 而 appendMessages 只把 selectedChildId 指向最后一个 → 分支链上只剩 1 条 tool 消息，
      // 下一轮请求 tool_calls(2) 与 tool(1) 不配对，上游直接 400 insufficient tool messages。
      let toolParentId = run.parentId;
      const pushToolMsg = (callId, name, content, okFlag, ms) => {
        const node = store.appendToolMessage(conv.id, { callId, name, content, ok: okFlag, ms, parentId: toolParentId });
        if (node && node.id) toolParentId = node.id;
        return node;
      };
      // 中止时剩下的调用也要补 tool 消息，否则同样留下不配对的历史
      const stopRest = (from) => {
        for (let i = from; i < calls.length; i++) {
          const c = calls[i];
          pushToolMsg(c.id || uid('call'), c.function?.name || 'unknown', '已停止', false, 0);
        }
      };
      for (let ci = 0; ci < calls.length; ci++) {
        const call = calls[ci];
        if (run.aborted) { stopRest(ci); break; }
        const callId = call.id || uid('call');
        const name = call.function?.name || 'unknown';
        const args = call.function?.arguments || '{}';
        pushEvent(run, 'tool.call', { round, callId, name, args });
        dbg(`[tool] ${run.logTag} ${name} 开始 (${String(args).slice(0, 120)})`);
        const t0 = nowMs();
        let out;
        try {
          out = await execTool(run, conv, { ...call, id: callId }, settings);
        } catch (e) {
          out = { ok: false, text: '工具调用失败：' + e.message };
        }
        if (run.aborted) {
          // 已停止：仍补 tool 消息（含剩余调用），否则下次请求 tool_calls 与 tool 不配对
          pushToolMsg(callId, name, '已停止', false, nowMs() - t0);
          stopRest(ci + 1);
          break;
        }
        let payloadOut = out || { ok: false, text: '空结果' };
        const before = await emitHook('tool.before_result', { name, args, result: payloadOut, round });
        if (before?.result && typeof before.result === 'object') payloadOut = before.result;
        const okFlag = payloadOut.ok !== false;
        const content = payloadOut.text ?? JSON.stringify(payloadOut);
        const ms = payloadOut.elapsedMs ?? (nowMs() - t0);
        const rec = { id: callId, name, args, content, ok: okFlag, ms, data: payloadOut.data };
        roundRecords.push(rec);
        pushToolMsg(callId, name, content, okFlag, ms);
        log(`[tool] ${run.logTag} ${name} ${okFlag ? '成功' : '失败'} ${ms}ms 输出=${String(content).length} 字`);
        pushEvent(run, 'tool.result', { round, callId, name, ok: okFlag, text: content, ms, data: payloadOut.data });
        await emitHook('tool.after_result', { name, result: payloadOut, callId, ms });
      }
      run.toolResults = roundRecords;
      run.parentId = chainTail(conv)?.id ?? run.parentId;
      store.flushSave();
      if (run.aborted) break;

      // 记账：本轮的 toolCalls 也要挂到 assistant 上，供合并气泡与下一轮历史
      store.patchMessage(conv.id, assistantId, { toolResults: roundRecords });
    }

    if (limitHit) {
      // 轮次用尽：去掉 tools、追加提示，再跑最后一轮收尾
      await emitHook('tool.round_limit', { round: run.round, limit: maxRounds });
      const settings = core.effectiveSettings(conv, run.overrides);
      const history = visibleMessages(conv);
      const built = core.buildPayload(history, { settings, stream: true });
      delete built.payload.tools;
      const sys = built.payload.messages.find((m) => m.role === 'system');
      if (sys) sys.content = (sys.content || '') + TOOL_LIMIT_NOTE;
      const assistantId = uid('a');
      store.appendMessages(conv.id, [{
        id: assistantId, role: 'assistant', content: '', reasoning: '', annotations: [],
        serverToolCalls: [], model: built.payload.model, createdAt: nowMs(), streaming: true,
      }], { parentId: chainTail(conv)?.id ?? null });
      run.assistantId = assistantId;
      let text = '';
      let reason = '';
      try {
        await core.streamChat(built.payload, {
          signal: run.ctrl.signal,
          onEvent: (ev) => {
            if (ev.type === 'content') { text += ev.text; pushEvent(run, 'content', { round: run.round + 1, assistantId, text: ev.text }); }
            else if (ev.type === 'reasoning') { reason += ev.text; pushEvent(run, 'reasoning', { round: run.round + 1, assistantId, text: ev.text }); }
            else if (ev.type === 'usage') { pushEvent(run, 'usage', { round: run.round + 1, assistantId, usage: ev.usage }); }
          },
        });
      } catch { /* 收尾轮失败就不再有内容 */ }
      store.patchMessage(conv.id, assistantId, { content: text, reasoning: reason, streaming: false }, { immediate: true });
      pushEvent(run, 'round.end', { round: run.round + 1, assistantId, finishReason: 'stop', toolCalls: [], message: { id: assistantId, role: 'assistant', content: text, reasoning: reason } });
      run.limitHit = true;
    }
  }

  /* ------------------------------- 生命周期 ------------------------------- */

  function prepare(conv, mode, input, targetId, overrides) {
    const settings = core.effectiveSettings(conv, overrides || {});
    let parentId = chainTail(conv)?.id ?? null;
    let userMessage = null;
    let continueTarget = null;
    let continuePrefix = '';

    if (mode === 'send' || mode === 'edit') {
      const text = String(input?.text || '');
      const node = {
        // 前端先乐观插入并给了 id，服务端沿用同一个，避免同一条消息出现两个节点
        id: input?.clientId ? String(input.clientId) : uid('u'),
        role: 'user', content: text,
        attachments: Array.isArray(input?.attachments) ? input.attachments : [],
        createdAt: nowMs(),
      };
      if (mode === 'edit') {
        const target = (conv.messages || []).find((m) => m.id === targetId);
        if (!target) throw new ChatError('ENOTARGET', '要编辑的消息不存在', 404);
        parentId = target.parentId ?? null;
      }
      store.appendMessages(conv.id, [node], { parentId });
      parentId = node.id;
      userMessage = node;
      if (!conv.title) store.patchConversation(conv.id, { title: text.slice(0, 28) || '新对话' });
    } else if (mode === 'regenerate') {
      const target = (conv.messages || []).find((m) => m.id === targetId);
      if (!target) throw new ChatError('ENOTARGET', '要重新生成的消息不存在', 404);
      parentId = target.parentId ?? null;
    } else if (mode === 'continue') {
      const target = (conv.messages || []).find((m) => m.id === targetId);
      if (!target) throw new ChatError('ENOTARGET', '要续写的消息不存在', 404);
      if (settings.search || settings.readUrl) {
        throw new ChatError('EBETA', '联网开启时无法续写，请先关闭智能搜索', 400);
      }
      target.selectedChildId = undefined;
      continueTarget = target.id;
      continuePrefix = target.content || '';
      parentId = target.parentId ?? null;
    }

    const wantTitle = mode === 'send' && (conv.messages || []).filter((m) => m.role === 'user').length === 1 && !conv.titleFinal && settings.autoTitle !== false;
    return { parentId, userMessage, continueTarget, continuePrefix, wantTitle, settings };
  }

  /** 起 run 之前的只读校验：HTTP 层要据此返回 409/404，而不是先发 SSE 头再说 */
  function precheck({ convId, mode = 'send' } = {}) {
    if (!MODES.has(mode)) return { ok: false, code: 'EBADMODE', message: '未知的 mode：' + mode, status: 400 };
    if (!convId || !store.getConversation(convId)) return { ok: false, code: 'ENOCONV', message: '会话不存在', status: 404 };
    if (byConv.has(convId)) return { ok: false, code: 'EBUSY', message: '该会话正在生成中', status: 409 };
    if (runningCount() >= maxConcurrent) return { ok: false, code: 'ECONCURRENCY', message: '并发运行已达上限', status: 503 };
    return { ok: true };
  }

  function start({ convId, mode = 'send', input = {}, targetId = null, overrides = {}, sink = null }) {
    const pre = precheck({ convId, mode });
    if (!pre.ok) throw new ChatError(pre.code, pre.message, pre.status);
    const conv = requireConv(convId);
    if (mode !== 'continue' && !(input?.text || '').trim() && !(input?.attachments || []).length) {
      throw new ChatError('EEMPTY', '内容为空', 400);
    }

    const prep = prepare(conv, mode, input, targetId, overrides);
    const run = {
      runId: 'r_' + (++seq).toString(36) + crypto.randomBytes(3).toString('hex'),
      convId, mode, state: 'running', round: 0, ctrl: new AbortController(),
      aborted: false, delegations: new Map(), sink, startedAt: nowMs(), lastEventAt: nowMs(),
      usage: null, toolResults: [], overrides: overrides || {},
      parentId: prep.parentId, continueTarget: prep.continueTarget, continuePrefix: prep.continuePrefix,
      wantTitle: prep.wantTitle, systemPrompt: '', events: [],
    };
    run.logTag = run.runId.slice(0, 8);
    runs.set(run.runId, run);
    byConv.set(convId, run.runId);
    store.markRun(convId, run.runId);
    if (sink) sink.onClose(() => { /* 断连不中止 */ });

    run.done = (async () => {
      const started = nowMs();
      let reason = 'done';
      log(`[chat] ${run.logTag} 开始 mode=${mode} conv=${convId} model=${prep.settings.model}`);
      pushEvent(run, 'run.start', {
        convId, mode, model: prep.settings.model,
        userMessage: prep.userMessage, parentId: prep.parentId,
      });
      await emitHook('message.before_send', { convId, message: prep.userMessage, settings: prep.settings });
      try {
        await loop(run);
        if (run.aborted) reason = 'abort';
        else if (run.limitHit) reason = 'limit';
      } catch (e) {
        reason = 'error';
        run.error = e;
        pushEvent(run, 'run.error', { code: e?.code || 'UPSTREAM', message: e?.message || String(e), retryable: Boolean(e?.retryable) });
        await emitHook('request.error', { runId: run.runId, error: e });
      }
      // 收尾
      for (const [, d] of run.delegations) { clearTimeout(d.timer); d.resolve({ ok: false, text: '已停止' }); }
      run.delegations.clear();
      run.state = reason === 'error' ? 'error' : (reason === 'abort' ? 'aborted' : 'done');
      run.endedAt = nowMs();
      byConv.delete(convId);
      store.clearRun(convId);
      if (run.title) store.patchConversation(convId, { title: run.title, titleFinal: true });
      if (run.mode === 'send' && !run.title && !conv.titleFinal) store.patchConversation(convId, { titleFinal: true });
      store.flushSave();
      const u = run.usage || {};
      log(`[chat] ${run.logTag} 结束 ${reason} 轮次=${run.round} 耗时=${nowMs() - started}ms in=${u.prompt_tokens || 0} out=${u.completion_tokens || 0}`);
      await emitHook('request.done', { ok: reason === 'done', ms: nowMs() - started, rounds: run.round, reason });
      if (run.aborted) pushEvent(run, 'run.abort', { reason: run.abortReason || 'user' });
      else if (reason !== 'error') {
        pushEvent(run, 'run.end', { convId, ok: true, reason, rounds: run.round, usageTotal: run.usage });
      }
      if (sink) sink.close(reason);

      // 排队中的下一个
      const q = queue.get(convId);
      if (q && q.length) {
        const job = q.shift();
        if (!q.length) queue.delete(convId);
        setImmediate(() => {
          try { start({ convId, mode: 'send', input: { text: job.text }, overrides: job.overrides }); }
          catch (e) { log('[chat] 排队任务启动失败：' + e.message); }
          try { cpl?.emitEvent?.('chat:job_done', { jobId: job.jobId }); } catch { /* ignore */ }
        });
      }
    })();
    run.done.catch(() => {});

    return { runId: run.runId, convId };
  }

  /**
   * 把一个新的 SSE 连接挂到正在跑的 run 上（前端切回该会话时用）。
   * 断连本来就不中止 run，所以这里只需要换 sink + 补一份快照，
   * 前端拿到快照后校正本地消息，后续增量照常往新 sink 推。
   */
  function attach(runId, sink) {
    const run = runs.get(runId);
    if (!run) return { ok: false, state: null, error: '运行不存在（可能已结束或进程重启过）' };
    if (run.state !== 'running' && run.state !== 'delegating') {
      return { ok: false, state: run.state, error: '运行已结束', convId: run.convId };
    }
    // 旧连接如果还活着先关掉，避免同一事件投两份
    try { if (run.sink && !run.sink.closed) run.sink.close('detach'); } catch { /* 已关闭 */ }
    run.sink = sink;
    if (sink) sink.onClose(() => { /* 断连不中止 */ });
    const conv = store.getConversation(run.convId);
    const msg = (conv?.messages || []).find((m) => m.id === run.assistantId) || null;
    sink.event('run.attach', {
      runId: run.runId,
      convId: run.convId,
      state: run.state,
      round: run.round,
      assistantId: run.assistantId || null,
      delegations: [...run.delegations.entries()].map(([callId, d]) => ({ callId, name: d.name })),
      message: msg ? {
        id: msg.id, role: 'assistant',
        // 优先用 run 的实时累计（store 是节流写的，落后最多 500ms）
        content: typeof run.accText === 'string' ? run.accText : (msg.content || ''),
        reasoning: typeof run.accReason === 'string' ? run.accReason : (msg.reasoning || ''),
        streaming: msg.streaming !== false,
        annotations: msg.annotations || [],
        serverToolCalls: msg.serverToolCalls || [],
        toolResults: msg.toolResults || [],
      } : null,
    });
    log(`[chat] ${run.logId || String(runId).slice(0, 8)} 前端重新附着（第 ${run.round} 轮，${run.state}）`);
    return { ok: true, runId: run.runId, state: run.state, round: run.round, convId: run.convId };
  }

  function abort(runId, reason = 'user') {
    const run = runs.get(runId);
    if (!run) return { ok: false, state: null };
    if (run.state === 'done' || run.state === 'aborted' || run.state === 'error') return { ok: true, state: run.state };
    run.aborted = true;
    run.abortReason = reason;
    log(`[chat] ${run.logId || String(runId).slice(0, 8)} 收到中断请求（${reason}）`);
    try { run.ctrl.abort(); } catch { /* 已结束 */ }
    for (const [callId, d] of run.delegations) {
      clearTimeout(d.timer);
      d.resolve({ ok: false, text: '已停止' });
      run.delegations.delete(callId);
    }
    return { ok: true, state: run.state };
  }

  function resolveToolResult(runId, { callId, token, ok, text, data, ms }) {
    const run = runs.get(runId);
    if (!run) return { ok: false, accepted: false, error: '运行不存在' };
    const d = run.delegations.get(callId);
    if (!d) return { ok: false, accepted: false, error: '委托已失效或已消费' };
    if (token && token !== d.token) return { ok: false, accepted: false, error: 'token 不匹配' };
    clearTimeout(d.timer);
    run.delegations.delete(callId);
    if (run.state === 'delegating') run.state = 'running';
    d.resolve({ ok: ok !== false, text: text ?? '', data, elapsedMs: ms });
    return { ok: true, accepted: true };
  }

  function snapshotRun(r) {
    return {
      runId: r.runId, convId: r.convId, state: r.state, round: r.round,
      startedAt: r.startedAt, lastEventAt: r.lastEventAt,
      delegations: [...r.delegations.entries()].map(([callId, d]) => ({ callId, name: d.name })),
    };
  }

  function status({ runId, convId } = {}) {
    if (runId) {
      const r = runs.get(runId);
      return { runs: r ? [snapshotRun(r)] : [], queue: [] };
    }
    const list = [...runs.values()].filter((r) => !convId || r.convId === convId).map(snapshotRun);
    const q = convId ? (queue.get(convId) || []) : [...queue.values()].flat();
    return { runs: list, queue: q.map((j) => ({ jobId: j.jobId, convId: j.convId })) };
  }

  function pending(runId) {
    const r = runs.get(runId);
    if (!r) return [];
    return [...r.delegations.entries()].map(([callId, d]) => ({ callId, name: d.name }));
  }

  function enqueue({ convId, text, overrides = {} }) {
    const conv = requireConv(convId);
    const job = { jobId: 'j_' + crypto.randomBytes(4).toString('hex'), convId: conv.id, text, overrides, at: nowMs() };
    const q = queue.get(conv.id) || [];
    q.push(job);
    queue.set(conv.id, q);
    return { jobId: job.jobId, position: q.length };
  }

  function recover() {
    const r = store.recoverOrphans();
    if (r.fixed) log(`[chat] 启动清理：修复 ${r.fixed} 条中断的回答`);
    return r;
  }

  function shutdown() {
    for (const r of runs.values()) if (r.state === 'running' || r.state === 'delegating') abort(r.runId, 'shutdown');
  }

  // 结束超过 30 分钟的 run 从内存移除
  const sweeper = setInterval(() => {
    const t = nowMs();
    for (const [id, r] of runs) if (r.endedAt && t - r.endedAt > KEEP_MS) runs.delete(id);
    for (const [id, s] of sticky) if (t - s.at > KEEP_MS) sticky.delete(id);
  }, 60 * 1000);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  return { start, attach, abort, resolveToolResult, status, pending, enqueue, recover, shutdown, precheck, runs, sticky };
}

module.exports = { createChatRuns, visibleMessages, chainTail };
