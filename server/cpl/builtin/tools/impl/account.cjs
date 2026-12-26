/* 内置工具实现：account（6 个）
 * 通过 createToolset 注入的 ctx 拿到 store / call / 日志等运行时依赖。 */
'use strict';

/**
 * 当前选中的分支链（等价前端 visibleMessages）。
 * 分支会话的 conv.messages 里躺着**所有**分支（重新生成/编辑前的旧版本都在）；
 * 压缩上下文只能处理当前选中的这一条，否则会把被放弃的旧回答压进摘要、token 也按全量算。
 * 旧线性会话（无 rootMessageId）整份就是一条链；树损坏走不到任何节点时退回全量，不丢上下文。
 */
function visibleChain(conv) {
  const msgs = Array.isArray(conv?.messages) ? conv.messages : [];
  if (!msgs.length) return [];
  if (conv.rootMessageId === undefined) return msgs;
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const out = [];
  const seen = new Set();
  let id = conv.rootMessageId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const m = byId.get(id);
    if (!m) break;
    out.push(m);
    id = m.selectedChildId ?? null;
  }
  return out.length ? out : msgs;
}


module.exports = (ctx) => {
  const { store, upstreamJson, fmtMoney } = ctx;
  return {
    async get_balance() {
      if (!store.getApiKey()) return { ok: false, text: '本机还没有配置 API Key，无法查询余额。请让用户在设置里填写。' };
      const data = await upstreamJson('/user/balance');
      const parts = [];
      parts.push('账户可用：' + (data.is_available ? '是' : '否（余额不足或账号受限）'));
      for (const b of data.balance_infos || []) {
        parts.push(`${b.currency} 总余额 ${fmtMoney(b.total_balance)}（赠金 ${fmtMoney(b.granted_balance)}，充值 ${fmtMoney(b.topped_up_balance)}）`);
      }
      return { ok: true, text: parts.join('\n'), data };
    },

    async list_models() {
      const data = await upstreamJson('/models');
      const rows = (data.data || []).map((m) => {
        const ctx = m.context_window ? Math.round(m.context_window / 1024) + 'K' : '未知';
        const out = m.max_output_tokens ? Math.round(m.max_output_tokens / 1024) + 'K' : '未知';
        const vis = (m.input_modalities || []).includes('image') ? '支持图片' : '纯文本';
        const effort = m.effort?.supported_levels ? m.effort.supported_levels.join('/') : '-';
        return `- ${m.id}（${m.name || m.id}）：上下文 ${ctx}，最大输出 ${out}，${vis}，思考档位 ${effort}`;
      });
      return { ok: true, text: rows.join('\n') || '（没有返回模型）', data };
    },

    async peak_status() {
      // 与前端计价口径一致：北京时间周一至周五 09:00-12:00、14:00-18:00 为峰时，其余为谷时。
      const BJ = 8 * 3600 * 1000;
      const parts = (ms) => {
        const d = new Date(ms + BJ);
        return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), da: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), day: d.getUTCDay() };
      };
      const isPeak = (ms) => {
        const p = parts(ms);
        if (p.day === 0 || p.day === 6) return false;
        const m = p.h * 60 + p.mi;
        return (m >= 540 && m < 720) || (m >= 840 && m < 1080);
      };
      const pad = (n) => String(n).padStart(2, '0');
      const fmt = (ms) => {
        const p = parts(ms);
        return `${p.y}-${pad(p.mo + 1)}-${pad(p.da)} ${pad(p.h)}:${pad(p.mi)}`;
      };
      const now = Date.now();
      const cur = isPeak(now);
      const p0 = parts(now);
      // 状态只会在每天 00/09/12/14/18/24 点这些边界翻转，往后 8 天足够跨过周末。
      const dayStart = Date.UTC(p0.y, p0.mo, p0.da) - BJ;
      const cands = [];
      for (let d = 0; d <= 8; d++) for (const o of [0, 540, 720, 840, 1080, 1440]) cands.push(dayStart + d * 86400000 + o * 60000);
      cands.sort((a, b) => a - b);
      const next = cands.find((t) => t > now && isPeak(t) !== cur) || null;
      const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const lines = [
        `当前：${cur ? '峰时' : '谷时'}（北京时间 ${fmt(now)} ${wk[p0.day]}）`,
        '规则：工作日 09:00-12:00、14:00-18:00 为峰时，其余为谷时',
      ];
      if (next) {
        const mins = Math.max(0, Math.round((next - now) / 60000));
        const hh = Math.floor(mins / 60), mm = mins % 60;
        const span = hh > 0 ? (mm > 0 ? `${hh} 小时 ${mm} 分钟` : `${hh} 小时`) : `${mm} 分钟`;
        lines.push(`下次切换：${fmt(next)} → ${isPeak(next) ? '峰时' : '谷时'}（约 ${span}后）`);
      }
      lines.push('注：按北京时间计算，未计法定节假日/调休。');
      return { ok: true, text: lines.join('\n'), data: { peak: cur, bj: fmt(now), nextAt: next ? fmt(next) : null } };
    },

    async usage_stats(args = {}, callCtx = {}) {
      // local 只统计当前这条对话，global 统计全部（默认，保持原有语义）
      const scope = args.scope === 'local' ? 'local' : 'global';
      const onlyId = args.convId || callCtx.convId || null;
      if (scope === 'local' && !onlyId) {
        return { ok: false, text: 'scope=local 需要会话上下文：在对话里直接调用即可，或显式传 convId。' };
      }
      const one = scope === 'local' ? store.getConversation(onlyId) : null;
      if (scope === 'local' && !one) {
        return { ok: false, text: '找不到当前对话（可能已经被删除了）。' };
      }

      const convs = scope === 'local' ? [one] : store.listConversations();
      let msgs = 0, prompt = 0, completion = 0, hit = 0, tools = 0;
      const byModel = {};
      for (const c of convs) {
        for (const m of c.messages || []) {
          msgs++;
          if (m.usage) {
            prompt += m.usage.prompt_tokens || 0;
            completion += m.usage.completion_tokens || 0;
            hit += m.usage.prompt_cache_hit_tokens || 0;
            const st = m.usage.server_tool_use || {};
            tools += (st.tool_search || 0) + (st.tool_fetch || 0) + (st.tool_image_search || 0);
            const k = m.model || 'unknown';
            byModel[k] = (byModel[k] || 0) + (m.usage.total_tokens || 0);
          }
        }
      }
      const modelLine = Object.keys(byModel).length
        ? '按模型 token：' + Object.entries(byModel).map(([k, v]) => `${k}=${v}`).join('，')
        : '暂无用量记录';
      const usageLine = `累计输入 ${prompt} tokens（缓存命中 ${hit}），输出 ${completion} tokens，联网工具调用 ${tools} 次`;
      const text = scope === 'local'
        ? [
            `本对话「${one.title || '未命名'}」消息 ${msgs} 条`,
            usageLine,
            modelLine,
          ].join('\n')
        : [
            `对话 ${convs.length} 个，消息 ${msgs} 条`,
            usageLine,
            modelLine,
          ].join('\n');
      return {
        ok: true, text,
        data: {
          scope, conversations: convs.length, messages: msgs,
          prompt, completion, hit, tools, byModel,
          ...(scope === 'local' ? { convId: one.id, title: one.title || '' } : {}),
        },
      };
    },

    async search_history(args = {}, callCtx = {}) {
      const q = String(args.query || '').trim();
      if (!q) return { ok: false, text: '缺少 query 参数。' };
      // local 只翻当前这条对话，global 翻所有对话（默认，保持原有语义）
      const scope = args.scope === 'local' ? 'local' : 'global';
      const onlyId = args.convId || callCtx.convId || null;
      if (scope === 'local' && !onlyId) {
        return { ok: false, text: 'scope=local 需要会话上下文：在对话里直接调用即可，或显式传 convId。' };
      }
      const limit = Math.min(20, Math.max(1, Number(args.limit) || 5));
      const lower = q.toLowerCase();
      const hits = [];
      const pool = scope === 'local'
        ? [onlyId ? store.getConversation(onlyId) : null].filter(Boolean)
        : store.listConversations();
      for (const c of pool) {
        const title = c.title || '';
        let snippet = '';
        let msgCount = 0;
        for (const m of c.messages || []) {
          if (m.role !== 'user' && m.role !== 'assistant') continue;
          const content = String(m.content || '');
          if (!content) continue;
          const idx = content.toLowerCase().indexOf(lower);
          if (idx >= 0) {
            msgCount++;
            if (!snippet) snippet = content.slice(Math.max(0, idx - 40), idx + 80).replace(/\s+/g, ' ');
          }
        }
        if (title.toLowerCase().includes(lower) || snippet) {
          hits.push({
            id: c.id, title: title || '(无标题)',
            updatedAt: c.updatedAt || c.createdAt || 0,
            snippet, count: msgCount,
          });
        }
        if (hits.length >= limit) break;
      }
      const where = scope === 'local' ? '当前对话' : '所有历史对话';
      if (!hits.length) return { ok: true, text: `在${where}里没有找到包含「${q}」的内容。`, data: [] };
      const text = hits.map((h, i) => (
        scope === 'local'
          ? `${i + 1}. 命中 ${h.count} 处${h.snippet ? '：\n   …' + h.snippet + '…' : ''}`
          : `${i + 1}. [${h.title}]（${new Date(h.updatedAt).toLocaleString('zh-CN')}）${h.snippet ? '\n   …' + h.snippet + '…' : ''}`
      )).join('\n');
      return { ok: true, text: `在${where}里找到 ${hits.length} 条：\n${text}`, data: hits, };
    },

    async compress_history(args = {}, callCtx = {}) {
      const keep = Math.max(2, Math.min(80, Number(args.keep_recent) || 6));
      const target = Math.max(100, Math.min(4000, Number(args.target_tokens) || 800));
      const detailed = args.style === 'detailed';

      let messages = Array.isArray(args.messages) ? args.messages.slice() : null;
      const convId = callCtx.convId || null;
      if (!messages) {
        const conv = convId ? store.getConversation(convId) : null;
        if (!conv) {
          return { ok: false, text: '缺少会话上下文：直接在对话中调用本工具即可（前端会自动带上当前会话），或显式传 messages 参数。' };
        }
        messages = JSON.parse(JSON.stringify(visibleChain(conv)));
      }

      // tokenize 返回 {count, model, vocabSize}，这里统一取数字
      let tok;
      try {
        const raw = require('../../../../tokenizer-core.cjs').tokenize;
        tok = (s) => {
          const r = raw(String(s ?? ''));
          return Number(r && typeof r === 'object' ? r.count : r) || 0;
        };
      } catch { tok = (s) => Math.ceil(String(s).length / 1.6); }
      const listTok = (list) => list.reduce((n, m) => n + (Number(tok(String(m.content || ''))) || 0), 0);
      const cap = (s, n) => (String(s).length > n ? String(s).slice(0, n) + '…' : String(s));

      const sys = messages.filter((m) => m.role === 'system');
      const rest = messages.filter((m) => m.role !== 'system' && String(m.content || '').trim());
      const tail = rest.slice(-keep);
      const head = rest.slice(0, Math.max(0, rest.length - keep));

      if (!head.length) {
        return {
          ok: true,
          text: `当前可压缩消息只有 ${rest.length} 条，不超过保留数 ${keep} 条，无需压缩。`,
          data: { changed: false, before: listTok(messages), after: listTok(messages) },
        };
      }

      const before = listTok(messages);
      const src = head.map((m) => {
        const role = m.role === 'tool' ? '工具结果' : (m.role === 'user' ? '用户' : '助手');
        return `${role}：${cap(String(m.content || '').replace(/\s+/g, ' ').trim(), m.role === 'tool' ? 400 : 1200)}`;
      }).join('\n');

      if (args.dry_run) {
        const headTok = listTok(head);
        const est = Math.max(0, before - headTok + target);
        const save = before - est;
        const detail = { changed: false, dryRun: true, before, estimateAfter: est, saved: Math.max(0, save), headCount: head.length, headTokens: headTok, keep: tail.length };
        if (save <= 0) {
          return {
            ok: true,
            text: `预演（未调用模型）：早期 ${head.length} 条消息只有约 ${headTok} tokens，压成 ${target} tokens 的摘要反而更长，当前不必压缩。\n（上下文共约 ${before} tokens；想强行压缩可调小 target_tokens，或直接去掉 dry_run 试跑）`,
            data: detail,
          };
        }
        return {
          ok: true,
          text: `预演（未调用模型）：可把 ${head.length} 条早期消息（约 ${headTok} tokens）压成约 ${target} tokens 的摘要，\n上下文 tokens：约 ${before} → 约 ${est}（可省 ${save}，${Math.round((save / before) * 100)}%）`,
          data: detail,
        };
      }

      const key = store.getApiKey();
      if (!key) return { ok: false, text: '本机未配置 API Key，无法调用子模型压缩上下文。' };
      const s = store.rawSettings ? store.rawSettings() : {};
      const base = String(s.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
      const model = String(args.model || s.model || 'deepseek-chat');

      const guide = detailed
        ? '保留关键事实、数字、结论、代码片段与文件路径，可分点但不要展开无关细节。'
        : '只保留结论、关键事实与未完成事项，尽量简短。';
      const extra = args.instruction ? `\n额外要求：${String(args.instruction).slice(0, 500)}` : '';
      const prompt = [
        `把下面这段对话历史压缩成不超过 ${target} tokens 的摘要，供后续对话继续使用。`,
        guide,
        '不要编造、不要加评论，用中文，直接输出摘要正文。' + extra,
        '',
        src,
      ].join('\n');

      let summary = '';
      try {
        const r = await fetch(base + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            stream: false,
            max_tokens: Math.min(4096, Math.max(256, target * 2)),
          }),
          signal: AbortSignal.timeout(60000),
        });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j) return { ok: false, text: `压缩失败：HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}` };
        summary = String(j.choices?.[0]?.message?.content || '').trim();
      } catch (e) {
        return { ok: false, text: `压缩请求失败：${e.message}` };
      }
      if (!summary) return { ok: false, text: '子模型没有返回摘要内容，请重试或换模型。' };

      const merged = [...sys, { role: 'assistant', content: `【此前对话摘要】\n${summary}` }, ...tail];
      const after = listTok(merged);
      const saved = Math.max(0, before - after);
      const pct = before > 0 ? Math.round((saved / before) * 100) : 0;

      const lines = [
        `已压缩 ${head.length} 条早期消息 → 1 段摘要（保留最近 ${tail.length} 条原文）`,
        `上下文 tokens：约 ${before} → 约 ${after}（节省 ${saved}，${pct}%）`,
        `压缩模型：${model}`,
        '',
        '摘要内容：',
        cap(summary, 1200),
        '',
        '说明：本工具只返回压缩结果，不改写会话历史；需要替换时请用户确认后由前端应用。',
      ];
      return {
        ok: true,
        text: lines.join('\n'),
        data: { changed: true, convId, before, after, saved, pct, headCount: head.length, keep: tail.length, model, summary, messages: merged },
      };
    },
  };
};
