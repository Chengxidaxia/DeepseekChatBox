/* 内置工具实现：codec（6 个）
 * 通过 createToolset 注入的 ctx 拿到 store / call / 日志等运行时依赖。 */
'use strict';

const crypto = require('node:crypto');

module.exports = (ctx) => {

  return {
    async hash_text(args = {}) {
      const text = String(args.text ?? '');
      if (!text) return { ok: false, text: '缺少 text 参数。' };
      let alg = String(args.algorithm || 'sha256').toLowerCase().trim();
      // 兼容常见写法：SHA3_256 / SHA3-256 / sha3256 → sha3-256
      alg = alg.replace(/^sha3[\s_-]*(224|256|384|512)$/, 'sha3-$1');
      const ALGS = ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512',
        'sha3-224', 'sha3-256', 'sha3-384', 'sha3-512'];
      if (!ALGS.includes(alg)) {
        return { ok: false, text: '不支持的算法 ' + alg + '，可选 ' + ALGS.join(' / ') + '。' };
      }
      const digest = crypto.createHash(alg).update(text, 'utf8').digest('hex');
      return { ok: true, text: `${alg}（${text.length} 字符）：${digest}`, data: { algorithm: alg, digest } };
    },

    async aes_crypto(args = {}) {
      const action = String(args.action || '').toLowerCase();
      const mode = String(args.mode || 'cbc').toLowerCase();
      if (!['encrypt', 'decrypt'].includes(action)) return { ok: false, text: 'action 只能是 encrypt 或 decrypt。' };
      if (!['cbc', 'gcm', 'ecb'].includes(mode)) return { ok: false, text: 'mode 只能是 cbc / gcm / ecb。' };
      const enc = (v, fallback) => (['utf8', 'hex', 'base64'].includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : fallback);
      const toBuf = (v, encoding) => {
        const s = String(v ?? '');
        if (encoding === 'hex') return Buffer.from(s.replace(/0x|[\s:]/gi, ''), 'hex');
        if (encoding === 'base64') return Buffer.from(s, 'base64');
        return Buffer.from(s, 'utf8');
      };
      const key = toBuf(args.key, enc(args.key_encoding, 'utf8'));
      if (![16, 24, 32].includes(key.length)) {
        return { ok: false, text: `key 长度是 ${key.length} 字节，必须是 16/24/32 字节（128/192/256 位）。如果是十六进制字符串，请把 key_encoding 设为 hex。` };
      }
      const ivEnc = enc(args.iv_encoding, 'utf8');
      const inEnc = enc(args.input_encoding, 'base64');
      const outEnc = enc(args.output_encoding, 'base64');
      const alg = `aes-${key.length * 8}-${mode}`;
      try {
        if (action === 'encrypt') {
          const iv = mode === 'ecb' ? null : toBuf(args.iv, ivEnc);
          if (mode !== 'ecb' && (!iv || !iv.length)) return { ok: false, text: 'CBC / GCM 需要 iv 参数。' };
          const c = crypto.createCipheriv(alg, key, iv);
          const body = Buffer.concat([c.update(Buffer.from(String(args.text ?? ''), 'utf8')), c.final()]);
          const lines = [`模式 ${alg.toUpperCase()}`];
          lines.push(`密文(${outEnc}) ${body.toString(outEnc)}`);
          if (iv) lines.push(`iv(${ivEnc}) ${iv.toString('hex')}`);
          if (mode === 'gcm') lines.push(`tag(base64) ${c.getAuthTag().toString('base64')}`);
          return {
            ok: true,
            text: lines.join('\n'),
            data: { mode: alg, ciphertext: body.toString(outEnc), iv: iv ? iv.toString('hex') : null, tag: mode === 'gcm' ? c.getAuthTag().toString('base64') : null, outputEncoding: outEnc },
          };
        }
        const iv = mode === 'ecb' ? null : toBuf(args.iv, ivEnc);
        if (mode !== 'ecb' && (!iv || !iv.length)) return { ok: false, text: 'CBC / GCM 需要 iv 参数。' };
        const d = crypto.createDecipheriv(alg, key, iv);
        if (mode === 'gcm') {
          if (!args.tag) return { ok: false, text: 'GCM 解密需要 tag（auth tag）参数。' };
          d.setAuthTag(toBuf(args.tag, inEnc));
        }
        const plain = Buffer.concat([d.update(toBuf(args.text, inEnc)), d.final()]);
        const asText = plain.toString('utf8');
        const bad = (asText.match(/\ufffd/g) || []).length;
        return {
          ok: true,
          text: bad ? `${asText}\n\n（有 ${bad} 个字节不是合法 UTF-8，原文 hex：${plain.toString('hex').slice(0, 120)}）` : asText,
          data: { mode: alg, bytes: plain.length, plaintext: asText, hex: plain.toString('hex') },
        };
      } catch (e) {
        const msg = String(e.message || e);
        if (/bad decrypt|unable to authenticate|wrong final block/i.test(msg)) {
          return { ok: false, text: '解密失败：key / iv / 密文 / 编码方式不匹配，或密文被截断（' + msg + '）' };
        }
        return { ok: false, text: 'AES 处理失败：' + msg };
      }
    },

    async hex_view(args = {}) {
      const mode = String(args.mode || '').toLowerCase();
      const raw = String(args.text ?? '');
      if (!raw) return { ok: false, text: '缺少 text 参数。' };
      const per = args.bytes_per_line === 0 ? 0 : Math.min(64, Math.max(1, Number(args.bytes_per_line) || 16));
      if (mode === 'tohex') {
        const buf = Buffer.from(raw, 'utf8');
        const lines = [];
        const width = per || buf.length || 1;
        for (let off = 0; off < buf.length; off += width) {
          const chunk = buf.subarray(off, off + width);
          const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ');
          const asc = [...chunk].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
          lines.push(per ? `${off.toString(16).padStart(8, '0')}  ${hex.padEnd(per * 3 - 1)}  |${asc}|` : hex);
        }
        return { ok: true, text: lines.join('\n') || '（空）', data: { bytes: buf.length, hex: buf.toString('hex') } };
      }
      if (mode === 'fromhex') {
        const clean = raw.replace(/0x|\\x|[\s,;:|]/gi, '');
        if (!/^[0-9a-f]*$/i.test(clean)) return { ok: false, text: '含有非十六进制字符，请检查输入（只允许 0-9 a-f 和分隔符）。' };
        if (clean.length % 2) return { ok: false, text: `十六进制长度为奇数（${clean.length} 位），可能少了半字节。` };
        const buf = Buffer.from(clean, 'hex');
        const text = buf.toString('utf8');
        const bad = (text.match(/\ufffd/g) || []).length;
        const note = bad ? `\n（含 ${bad} 个无法按 UTF-8 解码的字节，可能是二进制或 GBK 编码；原文另存为 base64：${buf.toString('base64').slice(0, 60)}…）` : '';
        return { ok: true, text: text + note, data: { bytes: buf.length, base64: buf.toString('base64'), utf8Errors: bad } };
      }
      return { ok: false, text: 'mode 只能是 toHex 或 fromHex。' };
    },

    async password_gen(args = {}) {
      const length = Math.min(128, Math.max(4, Number(args.length) || 16));
      const count = Math.min(20, Math.max(1, Number(args.count) || 1));
      const sets = [];
      if (args.upper !== false) sets.push('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      if (args.lower !== false) sets.push('abcdefghijklmnopqrstuvwxyz');
      if (args.digits !== false) sets.push('0123456789');
      if (args.symbols !== false) sets.push('!@#$%^&*()-_=+[]{};:,.?/');
      if (!sets.length) return { ok: false, text: '至少启用一种字符集。' };
      let pool = sets.join('');
      if (args.excludeAmbiguous !== false) pool = pool.replace(/[0O1lI|]/g, '');
      // 保证每类至少一个字符
      const must = sets.map((s) => {
        const p = args.excludeAmbiguous !== false ? s.replace(/[0O1lI|]/g, '') : s;
        return p[crypto.randomInt(0, p.length)] || s[0];
      });
      const list = [];
      for (let n = 0; n < count; n++) {
        const chars = [...must];
        while (chars.length < length) chars.push(pool[crypto.randomInt(0, pool.length)]);
        // Fisher-Yates 洗牌
        for (let i = chars.length - 1; i > 0; i--) {
          const j = crypto.randomInt(0, i + 1);
          [chars[i], chars[j]] = [chars[j], chars[i]];
        }
        list.push(chars.join(''));
      }
      const entropy = Math.round(length * Math.log2(pool.length));
      const strength = entropy >= 100 ? '强' : entropy >= 65 ? '中' : '弱';
      return {
        ok: true,
        text: list.join('\n') + `\n\n估算熵 ${entropy} bit（${strength}），池大小 ${pool.length}`,
        data: { passwords: list, entropyBits: entropy, strength },
      };
    },

    async uuid_gen(args = {}) {
      const count = Math.min(50, Math.max(1, Number(args.count) || 1));
      const list = Array.from({ length: count }, () => crypto.randomUUID());
      return { ok: true, text: list.join('\n'), data: { uuids: list } };
    },

    async random_pick(args = {}) {
      const count = Math.min(50, Math.max(1, Number(args.count) || 1));
      const unique = args.unique === true;
      if (Array.isArray(args.items) && args.items.length) {
        const items = args.items.map(String);
        if (unique && count > items.length) return { ok: false, text: `unique=true 时数量不能超过候选数（${items.length}）。` };
        const pool = unique ? [...items] : items;
        const picks = [];
        for (let i = 0; i < count; i++) {
          const idx = crypto.randomInt(0, pool.length);
          picks.push(unique ? pool.splice(idx, 1)[0] : pool[idx]);
        }
        return { ok: true, text: picks.join('\n'), data: { picks } };
      }
      const min = Number.isFinite(Number(args.min)) ? Math.ceil(Number(args.min)) : 1;
      const max = Number.isFinite(Number(args.max)) ? Math.floor(Number(args.max)) : 100;
      if (max < min) return { ok: false, text: 'max 不能小于 min。' };
      if (max - min > 1e9) return { ok: false, text: '随机范围过大（上限 1e9）。' };
      const nums = [];
      for (let i = 0; i < count; i++) nums.push(crypto.randomInt(min, max + 1));
      return { ok: true, text: nums.join('\n'), data: { picks: nums } };
    },
  };
};
