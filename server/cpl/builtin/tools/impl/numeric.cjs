/* 内置工具实现：calc（10 个）
 * 通过 createToolset 注入的 ctx 拿到 store / call / 日志等运行时依赖。 */
'use strict';

const { evalArithmetic } = require('../lib/calc.cjs');

module.exports = (ctx) => {

  return {
    async calculator(args = {}) {
      const expression = String(args.expression || '').trim();
      if (!expression) return { ok: false, text: '缺少 expression 参数。' };
      const precision = Math.min(12, Math.max(0, Number(args.precision) || 0));
      let value;
      try { value = evalArithmetic(expression); }
      catch (e) { return { ok: false, text: `计算失败：${e.message}。表达式 ${expression}` }; }
      const result = Number(value.toFixed(precision));
      return { ok: true, text: `${expression} = ${result}`, data: { expression, value: result } };
    },

    async base_convert(args = {}) {
      const raw = String(args.value ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 value 参数。' };
      const from = Number(args.from) || 10;
      const to = Number(args.to) || 16;
      if (![2, 8, 10, 16].includes(from) || ![2, 8, 10, 16].includes(to)) {
        return { ok: false, text: '进制只能是 2 / 8 / 10 / 16。' };
      }
      const value = parseInt(raw, from);
      if (!Number.isFinite(value)) return { ok: false, text: `「${raw}」不是合法的 ${from} 进制数字。` };
      const out = value.toString(to);
      const shown = to === 16 ? out.toUpperCase() : out;
      return { ok: true, text: `${raw}（${from} 进制）= ${shown}（${to} 进制）`, data: { decimal: value, value: shown } };
    },

    async percentage(args = {}) {
      const mode = String(args.mode || '').toLowerCase();
      const a = Number(args.a), b = Number(args.b);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return { ok: false, text: 'a 和 b 必须是数字。' };
      const r = (n) => Number(n.toFixed(6));
      let text, value;
      switch (mode) {
        case 'ratio':
          if (b === 0) return { ok: false, text: '分母 b 不能为 0。' };
          value = r(a / b * 100); text = `${a} 占 ${b} 的 ${value}%`; break;
        case 'growth':
          if (a === 0) return { ok: false, text: '原值 a 不能为 0。' };
          value = r((b - a) / a * 100); text = `从 ${a} 到 ${b}，${value >= 0 ? '增长' : '下降'} ${Math.abs(value)}%`; break;
        case 'discount':
          if (b < 0 || b > 100) return { ok: false, text: '折扣 b 用百分数表示（如 75 表示打 7.5 折），应在 0-100 之间。' };
          value = r(a * b / 100); text = `原价 ${a} 打 ${b / 10} 折（即 ${b}%） = ${value}`; break;
        case 'increase':
          value = r(a * (1 + b / 100)); text = `${a} 增加 ${b}% = ${value}`; break;
        default:
          return { ok: false, text: 'mode 只能是 ratio / growth / discount / increase。' };
      }
      return { ok: true, text, data: { mode, value } };
    },

    async date_diff(args = {}) {
      const parse = (s) => {
        if (!s || !String(s).trim()) return new Date();
        const d = new Date(String(s).trim());
        if (isNaN(d.getTime())) throw new Error(`无法解析日期「${s}」`);
        return d;
      };
      let from, to;
      try { from = parse(args.from); to = parse(args.to); }
      catch (e) { return { ok: false, text: e.message }; }
      const ms = to.getTime() - from.getTime();
      const abs = Math.abs(ms);
      const days = Math.floor(abs / 86400000);
      const hours = Math.floor((abs % 86400000) / 3600000);
      const minutes = Math.floor((abs % 3600000) / 60000);
      const text = `${from.toISOString()} → ${to.toISOString()}：相差 ${days} 天 ${hours} 小时 ${minutes} 分钟（${ms >= 0 ? '正向' : '倒退'} ${Math.round(abs / 1000)} 秒）`;
      return { ok: true, text, data: { from: from.toISOString(), to: to.toISOString(), ms, days, hours, minutes } };
    },

    async unit_convert(args = {}) {
      const value = Number(args.value);
      const from = String(args.from || '').toLowerCase().trim();
      const to = String(args.to || '').toLowerCase().trim();
      if (!Number.isFinite(value)) return { ok: false, text: 'value 必须是数字。' };
      const GROUPS = {
        length: { km: 1000, m: 1, cm: 0.01, mm: 0.001, inch: 0.0254, '英寸': 0.0254, ft: 0.3048, '英尺': 0.3048, mile: 1609.344, '英里': 1609.344 },
        weight: { kg: 1, g: 0.001, mg: 0.000001, lb: 0.45359237, '磅': 0.45359237, oz: 0.028349523125, '盎司': 0.028349523125 },
        data: { b: 1, byte: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 },
        time: { s: 1, sec: 1, '秒': 1, min: 60, '分钟': 60, h: 3600, hour: 3600, '小时': 3600, d: 86400, day: 86400, '天': 86400 },
      };
      let group = null;
      for (const [g, units] of Object.entries(GROUPS)) {
        if (from in units && to in units) { group = g; break; }
      }
      if (group) {
        const units = GROUPS[group];
        const out = value * units[from] / units[to];
        return { ok: true, text: `${value} ${from} = ${Number(out.toPrecision(12))} ${to}`, data: { value: Number(out.toPrecision(12)), group } };
      }
      // 温度单独处理（非线性）
      const toC = (v, u) => ({ c: v, 'c': v, '摄氏度': v, f: (v - 32) * 5 / 9, 'f': (v - 32) * 5 / 9, '华氏度': (v - 32) * 5 / 9, k: v - 273.15, 'k': v - 273.15, '开尔文': v - 273.15 })[u];
      const fromC = (v, u) => ({ c: v, 'c': v, '摄氏度': v, f: v * 9 / 5 + 32, 'f': v * 9 / 5 + 32, '华氏度': v * 9 / 5 + 32, k: v + 273.15, 'k': v + 273.15, '开尔文': v + 273.15 })[u];
      const c = toC(value, from), out = fromC(c, to);
      if (c === undefined || out === undefined || !Number.isFinite(out)) {
        return { ok: false, text: `不支持的单位组合 ${from} → ${to}。支持长度/重量/数据/时间/温度（c/f/k）。` };
      }
      return { ok: true, text: `${value} ${from} = ${Number(out.toFixed(6))} ${to}`, data: { value: Number(out.toFixed(6)), group: 'temperature' } };
    },

    async stat_calc(args = {}) {
      const raw = String(args.numbers ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 numbers 参数。' };
      const parts = raw.split(/[\s,;，；、|]+/).filter(Boolean);
      const nums = [];
      for (const p of parts) {
        const n = Number(String(p).replace(/[¥$€£,:]/g, '').replace(/%$/, ''));
        if (!Number.isFinite(n)) return { ok: false, text: `「${p}」不是有效数字，请只用数字和分隔符。` };
        nums.push(n);
      }
      if (!nums.length) return { ok: false, text: '没有解析到数字。' };
      const p = Math.min(10, Math.max(0, Number(args.precision) || 4));
      const fix = (x) => (Number.isFinite(x) ? Number(x.toFixed(p)) : x);
      const n = nums.length;
      const sorted = [...nums].sort((a, b) => a - b);
      const sum = nums.reduce((a, b) => a + b, 0);
      const mean = sum / n;
      const medianOf = (arr) => (arr.length % 2 ? arr[(arr.length - 1) / 2] : (arr[arr.length / 2 - 1] + arr[arr.length / 2]) / 2);
      const median = medianOf(sorted);
      const half = Math.floor(n / 2);
      const q1 = medianOf(sorted.slice(0, half));
      const q3 = medianOf(sorted.slice(n % 2 ? half + 1 : half));
      const iqr = q3 - q1;
      const dev = nums.map((x) => x - mean);
      const varPop = dev.reduce((s, d) => s + d * d, 0) / n;
      const varSample = n > 1 ? dev.reduce((s, d) => s + d * d, 0) / (n - 1) : 0;
      const freq = new Map();
      for (const x of nums) freq.set(x, (freq.get(x) || 0) + 1);
      const maxFreq = Math.max(...freq.values());
      const modes = maxFreq > 1 ? [...freq.entries()].filter(([, c]) => c === maxFreq).map(([v]) => v) : [];
      const lo = sorted[0], hi = sorted[n - 1];
      const outLow = q1 - 1.5 * iqr;
      const outHigh = q3 + 1.5 * iqr;
      const outliers = sorted.filter((x) => x < outLow || x > outHigh);
      const lines = [
        `个数 ${n}`,
        `总和 ${fix(sum)}`,
        `均值 ${fix(mean)}`,
        `中位数 ${fix(median)}`,
        `众数 ${modes.length ? modes.map(fix).join(', ') : '无重复值'}`,
        `最小 ${fix(lo)}　最大 ${fix(hi)}　极差 ${fix(hi - lo)}`,
        `方差 样本 ${fix(varSample)}　总体 ${fix(varPop)}`,
        `标准差 样本 ${fix(Math.sqrt(varSample))}　总体 ${fix(Math.sqrt(varPop))}`,
        `四分位 Q1 ${fix(q1)}　Q3 ${fix(q3)}　IQR ${fix(iqr)}`,
        `异常值(1.5×IQR) ${outliers.length ? outliers.map(fix).join(', ') : '无'}`,
      ];
      return {
        ok: true,
        text: lines.join('\n'),
        data: { count: n, sum: fix(sum), mean: fix(mean), median: fix(median), modes, min: fix(lo), max: fix(hi), varianceSample: fix(varSample), variancePop: fix(varPop), stdSample: fix(Math.sqrt(varSample)), stdPop: fix(Math.sqrt(varPop)), q1: fix(q1), q3: fix(q3), iqr: fix(iqr), outliers },
      };
    },

    async timestamp_convert(args = {}) {
      const raw = String(args.value ?? '').trim();
      if (!raw) return { ok: false, text: '缺少 value 参数。' };
      let d;
      if (/^\d+$/.test(raw)) {
        const n = Number(raw);
        const unit = String(args.unit || '').toLowerCase();
        const ms = unit === 's' ? n * 1000 : unit === 'ms' ? n : (raw.length <= 10 ? n * 1000 : n);
        d = new Date(ms);
      } else {
        d = new Date(raw.replace(/-/g, '/'));
      }
      if (isNaN(d.getTime())) return { ok: false, text: `无法解析时间「${raw}」。` };
      const off = Number.isFinite(Number(args.offsetHours)) ? Number(args.offsetHours) : null;
      const shown = off === null ? d.toString() : new Date(d.getTime() + off * 3600000).toISOString().replace('Z', `（UTC${off >= 0 ? '+' : ''}${off}）`);
      const text = [
        `UTC：${d.toISOString()}`,
        `本地：${d.toString()}`,
        off !== null ? `UTC${off >= 0 ? '+' : ''}${off}：${shown}` : '',
        `Unix 秒：${Math.floor(d.getTime() / 1000)}`,
        `Unix 毫秒：${d.getTime()}`,
      ].filter(Boolean).join('\n');
      return { ok: true, text, data: { iso: d.toISOString(), seconds: Math.floor(d.getTime() / 1000), ms: d.getTime() } };
    },

    async color_convert(args = {}) {
      const parseColor = (input) => {
        const s = String(input || '').trim();
        if (!s) return null;
        let m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
        if (m) {
          let hex = m[1];
          if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
          return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), alpha: 1 };
        }
        m = /^rgba?\(([^)]+)\)$/i.exec(s);
        if (m) {
          const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
          if (p.length >= 3 && p.slice(0, 3).every((x) => Number.isFinite(x))) {
            return { r: p[0], g: p[1], b: p[2], alpha: p[3] ?? 1 };
          }
        }
        m = /^hsla?\(([^)]+)\)$/i.exec(s);
        if (m) {
          const p = m[1].split(/[\s,/]+/).filter(Boolean);
          const h = parseFloat(p[0]);
          const sat = parseFloat(p[1]) / 100;
          const li = parseFloat(p[2]) / 100;
          if ([h, sat, li].every((x) => Number.isFinite(x))) {
            const k = (n) => (n + h / 30) % 12;
            const a = sat * Math.min(li, 1 - li);
            const f = (n) => li - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
            return { r: Math.round(f(0) * 255), g: Math.round(f(8) * 255), b: Math.round(f(4) * 255), alpha: p[3] ? parseFloat(p[3]) : 1 };
          }
        }
        const NAMED = { red: '#f00', green: '#008000', blue: '#00f', black: '#000', white: '#fff', gray: '#808080', grey: '#808080', orange: '#ffa500', yellow: '#ff0', purple: '#800080', pink: '#ffc0cb' };
        if (NAMED[s.toLowerCase()]) return parseColor(NAMED[s.toLowerCase()]);
        return null;
      };

      const toHsl = ({ r, g, b }) => {
        const rr = r / 255, gg = g / 255, bb = b / 255;
        const max = Math.max(rr, gg, bb), min = Math.min(rr, gg, bb);
        const l = (max + min) / 2;
        let h = 0, s = 0;
        if (max !== min) {
          const d = max - min;
          s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
          if (max === rr) h = ((gg - bb) / d + (gg < bb ? 6 : 0)) / 6;
          else if (max === gg) h = ((bb - rr) / d + 2) / 6;
          else h = ((rr - gg) / d + 4) / 6;
        }
        return { h: Math.round(h * 360), s: Math.round(s * 100), l: Math.round(l * 100) };
      };
      const toHsv = ({ r, g, b }) => {
        const rr = r / 255, gg = g / 255, bb = b / 255;
        const max = Math.max(rr, gg, bb), min = Math.min(rr, gg, bb);
        const d = max - min;
        let h = 0;
        if (d !== 0) {
          if (max === rr) h = ((gg - bb) / d + (gg < bb ? 6 : 0)) / 6;
          else if (max === gg) h = ((bb - rr) / d + 2) / 6;
          else h = ((rr - gg) / d + 4) / 6;
        }
        return { h: Math.round(h * 360), s: Math.round((max === 0 ? 0 : d / max) * 100), v: Math.round(max * 100) };
      };
      const lum = ({ r, g, b }) => {
        const f = (v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const hexOf = ({ r, g, b }) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
      const contrast = (a, b) => {
        const l1 = lum(a), l2 = lum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const c = parseColor(args.color);
      if (!c) return { ok: false, text: '无法识别颜色。支持 #RGB、#RRGGBB、rgb(r,g,b)、hsl(h,s%,l%) 以及少量英文色名。' };
      const hsl = toHsl(c), hsv = toHsv(c);
      const L = lum(c);
      const white = { r: 255, g: 255, b: 255 }, black = { r: 0, g: 0, b: 0 };
      const cw = contrast(c, white), cb = contrast(c, black);
      const yiq = (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255;
      const lines = [
        `HEX ${hexOf(c)}`,
        `RGB rgb(${c.r}, ${c.g}, ${c.b})`,
        `HSL hsl(${hsl.h}, ${hsl.s}%, ${hsl.l}%)`,
        `HSV hsv(${hsv.h}, ${hsv.s}%, ${hsv.v}%)`,
        `相对亮度 ${L.toFixed(4)}`,
        `对比度 对白 ${cw.toFixed(2)}:1　对黑 ${cb.toFixed(2)}:1`,
        `明度(YIQ) ${Math.round(yiq * 100)}%　当这个颜色做底色时，建议用${yiq > 0.5 ? '黑色' : '白色'}文字`,
        `WCAG 正文(4.5:1) 把它当文字色：白底${cw >= 4.5 ? '通过' : '不通过'} / 黑底${cb >= 4.5 ? '通过' : '不通过'}`,
      ];
      const data = { hex: hexOf(c), rgb: [c.r, c.g, c.b], hsl, hsv, luminance: Number(L.toFixed(4)), contrastWhite: Number(cw.toFixed(2)), contrastBlack: Number(cb.toFixed(2)), isDark: yiq <= 0.5, suggestedTextColor: yiq > 0.5 ? '#000000' : '#FFFFFF', yiq: Math.round(yiq * 100) };
      if (args.background) {
        const bg = parseColor(args.background);
        if (!bg) return { ok: false, text: '背景色无法识别。' };
        const cc = contrast(c, bg);
        lines.push(`与背景 ${hexOf(bg)} 的对比度 ${cc.toFixed(2)}:1　正文 AA ${cc >= 4.5 ? '通过' : '不通过'}　AAA ${cc >= 7 ? '通过' : '不通过'}`);
        data.contrastWithBackground = Number(cc.toFixed(2));
      }
      return { ok: true, text: lines.join('\n'), data };
    },

    async id_validator(args = {}) {
      const type = String(args.type || '').toLowerCase();
      const value = String(args.value ?? '').trim();
      if (!value) return { ok: false, text: '缺少 value 参数。' };
      let ok = false, detail = '';
      if (type === 'idcard') {
        if (!/^\d{17}[\dXx]$/.test(value)) { detail = '格式应为 17 位数字 + 校验位'; }
        else {
          const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
          const codes = '10X98765432';
          let sum = 0;
          for (let i = 0; i < 17; i++) sum += Number(value[i]) * w[i];
          const check = codes[sum % 11];
          ok = value[17].toUpperCase() === check;
          detail = ok ? '校验位正确' : `校验位应为 ${check}（实际 ${value[17]}）`;
          const y = Number(value.slice(6, 10)), m = Number(value.slice(10, 12)), d = Number(value.slice(12, 14));
          const dt = new Date(y, m - 1, d);
          if (dt.getFullYear() !== y || dt.getMonth() + 1 !== m || dt.getDate() !== d) { ok = false; detail += '；出生日期无效'; }
        }
      } else if (type === 'email') {
        ok = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
        detail = ok ? '邮箱格式正确' : '邮箱格式不正确';
      } else if (type === 'phone') {
        ok = /^1[3-9]\d{9}$/.test(value);
        detail = ok ? '中国大陆手机号格式正确' : '不是合法的中国大陆手机号';
      } else if (type === 'ipv4') {
        const parts = value.split('.');
        ok = parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
        detail = ok ? 'IPv4 格式正确' : '不是合法的 IPv4 地址';
      } else if (type === 'uuid') {
        ok = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
        detail = ok ? 'UUID 格式正确' : '不是合法的 UUID（v1-v5）';
      } else {
        return { ok: false, text: 'type 只能是 idcard / email / phone / ipv4 / uuid。' };
      }
      return { ok, text: `${value}：${ok ? '✅ 合法' : '❌ 不合法'}（${detail}）`, data: { type, value, valid: ok, detail } };
    },

    async token_count(args = {}) {
      const text = String(args.text ?? '');
      const detail = args.detail === true;
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      try {
        // 普通模式：require 本地模块；SEA 内联模式：build.mjs 注入全局 tokenize 函数
        const fn = (typeof globalThis.__dsTokenize === 'function')
          ? globalThis.__dsTokenize
          : require('../../../../tokenizer-core.cjs').tokenize;
        const r = fn(text, { detail });
        const vocabSize = r.vocabSize || 128000;
        const lines = [
          `分词器：DeepSeek V4.1-Flash（deepseek-flash，词表 ${vocabSize}）`,
          `字符数：${[...text].length}（UTF-8 ${Buffer.byteLength(text, 'utf8')} 字节）`,
          `Token 数：${r.count}`,
        ];
        if (detail) {
          lines.push('', 'Token 明细（id : 片段）：');
          lines.push(r.ids.map((id, i) => `${id}:${JSON.stringify(r.tokens[i])}`).join('  '));
        }
        return { ok: true, text: lines.join('\n'), data: { tokens: r.count, ids: r.ids, pieces: r.tokens, model: r.model, vocabSize } };
      } catch (e) { return { ok: false, text: '分词失败：' + e.message }; }
    },
  };
};
