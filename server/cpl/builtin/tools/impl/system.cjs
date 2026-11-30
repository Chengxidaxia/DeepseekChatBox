/* 内置工具实现：system（5 个）
 * 通过 createToolset 注入的 ctx 拿到 store / call / 日志等运行时依赖。 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { qrMatrix, qrCapacity, QR_MAX_VERSION, QR_INPUT_MAX, qrPng, qrAscii } = require('../lib/qr.cjs');
const { searchToolDefs } = require('../lib/toolindex.cjs');
const { runCommand } = require('../lib/shell.cjs');
const { subAgentConfig, sanitizeSubAgentPatch, runLocalSubAgent, testLocalSubAgent, SUB_AGENT_DEFAULTS } = require('../lib/subagent.cjs');

module.exports = (ctx) => {
  const { store, definitions, call, log, dataDir } = ctx;
  return {
    /* 本机命令执行：服务端 spawn shell（Windows cmd.exe / 其它 sh -c），浏览器不参与 */
    async cmd(args = {}) {
      const s = typeof store.rawSettings === 'function' ? store.rawSettings() : {};
      if (s.cmdEnabled !== true) {
        return { ok: false, text: '本机命令执行未开启：请到 设置 → 通用 → 允许执行本机命令 打开后再试。' };
      }
      const command = String(args.command || '').trim();
      if (!command) return { ok: false, text: '缺少 command 参数。' };
      const timeoutMs = Math.min(120000, Math.max(1000, Number(args.timeout_ms ?? args.timeoutMs) || 30000));
      let cwd;
      if (args.cwd) {
        cwd = path.resolve(String(args.cwd));
        if (!fs.existsSync(cwd)) return { ok: false, text: '工作目录不存在：' + cwd };
      }
      return runCommand({ command, cwd, timeoutMs });
    },

    async current_time() {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const zh = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][d.getDay()];
      const iso = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '未知';
      const text = `${iso}（${zh}，时区 ${tz}，UTC 偏移 ${-d.getTimezoneOffset() / 60}h）`;
      return { ok: true, text, data: { iso, weekday: zh, tz } };
    },

    async qr_text(args = {}) {
      const text = String(args.text ?? '').trim();
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      const lv = String(args.level || 'M').toUpperCase();
      const level = ['L', 'M', 'Q', 'H'].includes(lv) ? lv : 'M';
      const scale = Math.min(20, Math.max(2, Number(args.scale) || 8));
      const buf = Buffer.from(text, 'utf8');
      if (buf.length > QR_INPUT_MAX) {
        return { ok: false, text: `内容 ${buf.length} 字节，超过上限 ${QR_INPUT_MAX} 字节。请精简内容，或先压缩（如 base64 前先 gzip）。` };
      }

      // 单张装不下就按「第 i/N 张」切段（切在 UTF-8 字符边界上），每段各自成一个二维码
      const cap = qrCapacity(QR_MAX_VERSION, level);
      const reserve = 12;                         // 给 "#1/6\n" 这类前缀留位置
      const chunks = [];
      if (buf.length <= cap) {
        chunks.push(buf);
      } else {
        const step = Math.max(64, cap - reserve);
        let start = 0;
        while (start < buf.length) {
          let end = Math.min(buf.length, start + step);
          while (end < buf.length && (buf[end] & 0xc0) === 0x80) end--;   // 不切开多字节字符
          if (end <= start) end = Math.min(buf.length, start + step);
          chunks.push(buf.subarray(start, end));
          start = end;
        }
      }
      const total = chunks.length;

      let base = '';
      try {
        base = path.join(dataDir || os.tmpdir(), 'qr');
        fs.mkdirSync(base, { recursive: true });
      } catch { base = ''; }
      const rawName = String(args.filename || '').replace(/[^\w.-]+/g, '_').slice(0, 40) || `qr-${Date.now()}`;
      const stem = rawName.replace(/\.png$/i, '');

      const files = [];
      let firstQr = null;
      for (let i = 0; i < total; i++) {
        const body = chunks[i].toString('utf8');
        const payload = total > 1 ? `#${i + 1}/${total}\n${body}` : body;
        let qr;
        try { qr = qrMatrix(payload, level); } catch (e) { return { ok: false, text: e.message }; }
        if (!firstQr) firstQr = qr;
        if (!base) continue;
        const file = path.join(base, (total > 1 ? `${stem}-${i + 1}of${total}` : stem) + '.png');
        try {
          fs.writeFileSync(file, qrPng(qr.matrix, scale));
          files.push(file);
        } catch { /* 单张写失败不影响其它 */ }
      }

      const shown = text.length > 160 ? text.slice(0, 160) + '…' : text;
      const lines = [];
      if (files.length === 1) lines.push(`二维码已保存：${files[0]}`);
      else if (files.length > 1) {
        lines.push(`内容 ${buf.length} 字节，单张放不下，已切成 ${total} 张二维码（扫码顺序按文件名/t 标题里的 #i/N）：`);
        for (const f of files) lines.push(`  ${f}`);
      } else {
        lines.push('（图片写入失败，已改为只输出字符画）');
      }
      lines.push(`内容：${shown}`);
      lines.push(`规格：版本 ${firstQr.version}，${firstQr.size}×${firstQr.size} 模块，纠错 ${level}，掩码 ${firstQr.mask}，${scale}px/模块${total > 1 ? `，共 ${total} 张` : ''}`);
      if (args.ascii || !files.length) lines.push('', qrAscii(firstQr.matrix));
      return {
        ok: true,
        text: lines.join('\n'),
        data: {
          path: files[0] || '', paths: files, parts: total, bytes: buf.length,
          version: firstQr.version, size: firstQr.size, level, mask: firstQr.mask, scale,
          ascii: qrAscii(firstQr.matrix),
        },
      };
    },

    async find_tool(args = {}) {
      const action = String(args.action || '').trim().toLowerCase();
      const query = String(args.query || '').trim();

      // 子指令 list：直接给全部工具目录（名字 + 一句话说明），不做检索
      const LIST_RE = /^(list|all|全部|全部工具|所有工具|列出|列出全部|目录)$/i;
      const isList = action === 'list' || args.list === true || (!action && LIST_RE.test(query));
      if (isList) {
        // cmd 未开启时不出现在目录里，避免模型对着一个被服务端拒绝的工具空转
        const raw = store.rawSettings && store.rawSettings();
        const cmdOn = raw?.cmdEnabled === true;
        const all = definitions.filter((d) => d.function.name !== 'find_tool' && (cmdOn || !d.meta?.cmd));
        const names = all.map((d) => d.function.name);
        const lines = all.map((d) => {
          const f = d.function;
          let brief = String(f.description || '').split(/[。；\n]/)[0].trim();
          if (brief.length > 60) brief = brief.slice(0, 58) + '…';
          return `- ${f.name} — ${brief}`;
        });
        return {
          ok: true,
          text: `可用工具共 ${all.length} 个${cmdOn ? '' : '（cmd 未开启，未列出）'}：\n\n${lines.join('\n')}\n\n这只是目录，已全部加入下一轮可用。需要某个工具的完整参数定义，用 find_tool(query="工具名或任务描述") 检索。`,
          data: { action: 'list', names, count: all.length, listed: true },
        };
      }

      if (!query) return { ok: false, text: '缺少 query 参数。想列出全部工具请传 action="list"。' };
      const topK = Math.min(10, Math.max(1, Number(args.top_k) || 5));
      const hits = searchToolDefs(definitions, query, topK);
      if (!hits.length) {
        return { ok: false, text: `没有找到与「${query}」相关的工具。可用工具共 ${definitions.length} 个：可以换更短的关键词重试，或调用 find_tool({action:"list"}) 看完整目录。` };
      }
      const names = hits.map((h) => h.name);
      const lines = hits.map((h) => {
        const f = h.def.function;
        const params = Object.entries(f.parameters?.properties || {})
          .map(([k, v]) => `${k}${v?.description ? '（' + v.description + '）' : ''}`).join('、');
        return `### ${h.name}（相关度 ${h.score}）\n${f.description}\n参数：${params || '无'}`;
      });
      return {
        ok: true,
        text: `找到 ${hits.length} 个相关工具（名字：${names.join(', ')}）：\n\n${lines.join('\n\n')}\n\n这些工具已在下一轮自动可用，直接按参数调用即可。`,
        data: { names, tools: hits.map((h) => h.def.function) },
      };
    },

    async sub_agent(args = {}) {
      const target = args.target === 'local' ? 'local' : 'cloud';
      const cfg = subAgentConfig(store.rawSettings ? store.rawSettings().subAgent : null);

      // 设置面板的「测试连接」：不跑任务，只探活并回显可用模型/HTTP 状态
      if (target === 'local' && args.action === 'test') {
        // 允许把当前表单配置随请求带来测试（设置落盘有 250ms 防抖，避免测到旧值）
        const patch = sanitizeSubAgentPatch(args.config || {});
        return testLocalSubAgent({ ...cfg, ...patch });
      }

      // local 的 config 子工具：不带 config 就返回当前配置；带就按白名单改
      if (target === 'local' && args.action === 'config') {
        if (!args.config || typeof args.config !== 'object') {
          return { ok: true, text: '本地子智能体当前配置：\n' + JSON.stringify(cfg, null, 2), data: cfg };
        }
        const patch = sanitizeSubAgentPatch(args.config);
        if (!Object.keys(patch).length) {
          return { ok: false, text: 'config 里没有可识别的字段。可用字段：' + Object.keys(SUB_AGENT_DEFAULTS).join(', ') };
        }
        store.patchSettings({ subAgent: { ...cfg, ...patch } });
        const now = { ...cfg, ...patch };
        return { ok: true, text: '已更新本地子智能体配置：\n' + JSON.stringify(patch, null, 2) + '\n\n当前完整配置：\n' + JSON.stringify(now, null, 2), data: now };
      }

      if (!cfg.enabled) return { ok: false, text: '子智能体已在设置里关闭（sub_agent）。' };
      if (!args.task || !String(args.task).trim()) return { ok: false, text: '缺少 task：请描述要子智能体完成的任务。' };
      const ctx = { args, cfg, definitions, store, call, log };
      return target === 'cloud' ? await runCloudSubAgent(ctx) : await runLocalSubAgent(ctx);
    },


  };
};
