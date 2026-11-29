/* 内置工具库：二维码编码（byte 模式，版本 1-10）+ PNG/ASCII 输出
'use strict';

/** cmd.exe 在中文 Windows 输出 GBK，UTF-8 环境又可能吐 UTF-8：按替换字符多少自动选 */
/* ---------------------------------------------------------------------------
 * QR 编码（byte 模式，版本 1-10）+ PNG 编码：自研实现，零第三方依赖。
 * 表数据取自 ISO/IEC 18004 附录；实现已与 qrcode-generator(MIT) 逐模块比对通过。
 * ------------------------------------------------------------------------- */
const QR_RS_BLOCK = [
  [1,26,19], [1,26,16], [1,26,13], [1,26,9],   // v1 L/M/Q/H
  [1,44,34], [1,44,28], [1,44,22], [1,44,16],   // v2 L/M/Q/H
  [1,70,55], [1,70,44], [2,35,17], [2,35,13],   // v3 L/M/Q/H
  [1,100,80], [2,50,32], [2,50,24], [4,25,9],   // v4 L/M/Q/H
  [1,134,108], [2,67,43], [2,33,15,2,34,16], [2,33,11,2,34,12],   // v5 L/M/Q/H
  [2,86,68], [4,43,27], [4,43,19], [4,43,15],   // v6 L/M/Q/H
  [2,98,78], [4,49,31], [2,32,14,4,33,15], [4,39,13,1,40,14],   // v7 L/M/Q/H
  [2,121,97], [2,60,38,2,61,39], [4,40,18,2,41,19], [4,40,14,2,41,15],   // v8 L/M/Q/H
  [2,146,116], [3,58,36,2,59,37], [4,36,16,4,37,17], [4,36,12,4,37,13],   // v9 L/M/Q/H
  [2,86,68,2,87,69], [4,69,43,1,70,44], [6,43,19,2,44,20], [6,43,15,2,44,16],   // v10 L/M/Q/H
  [4,101,81], [1,80,50,4,81,51], [4,50,22,4,51,23], [3,36,12,8,37,13],   // v11 L/M/Q/H
  [2,116,92,2,117,93], [6,58,36,2,59,37], [4,46,20,6,47,21], [7,42,14,4,43,15],   // v12 L/M/Q/H
  [4,133,107], [8,59,37,1,60,38], [8,44,20,4,45,21], [12,33,11,4,34,12],   // v13 L/M/Q/H
  [3,145,115,1,146,116], [4,64,40,5,65,41], [11,36,16,5,37,17], [11,36,12,5,37,13],   // v14 L/M/Q/H
  [5,109,87,1,110,88], [5,65,41,5,66,42], [5,54,24,7,55,25], [11,36,12,7,37,13],   // v15 L/M/Q/H
  [5,122,98,1,123,99], [7,73,45,3,74,46], [15,43,19,2,44,20], [3,45,15,13,46,16],   // v16 L/M/Q/H
  [1,135,107,5,136,108], [10,74,46,1,75,47], [1,50,22,15,51,23], [2,42,14,17,43,15],   // v17 L/M/Q/H
  [5,150,120,1,151,121], [9,69,43,4,70,44], [17,50,22,1,51,23], [2,42,14,19,43,15],   // v18 L/M/Q/H
  [3,141,113,4,142,114], [3,70,44,11,71,45], [17,47,21,4,48,22], [9,39,13,16,40,14],   // v19 L/M/Q/H
  [3,135,107,5,136,108], [3,67,41,13,68,42], [15,54,24,5,55,25], [15,43,15,10,44,16],   // v20 L/M/Q/H
  [4,144,116,4,145,117], [17,68,42], [17,50,22,6,51,23], [19,46,16,6,47,17],   // v21 L/M/Q/H
  [2,139,111,7,140,112], [17,74,46], [7,54,24,16,55,25], [34,37,13],   // v22 L/M/Q/H
  [4,151,121,5,152,122], [4,75,47,14,76,48], [11,54,24,14,55,25], [16,45,15,14,46,16],   // v23 L/M/Q/H
  [6,147,117,4,148,118], [6,73,45,14,74,46], [11,54,24,16,55,25], [30,46,16,2,47,17],   // v24 L/M/Q/H
  [8,132,106,4,133,107], [8,75,47,13,76,48], [7,54,24,22,55,25], [22,45,15,13,46,16],   // v25 L/M/Q/H
  [10,142,114,2,143,115], [19,74,46,4,75,47], [28,50,22,6,51,23], [33,46,16,4,47,17],   // v26 L/M/Q/H
  [8,152,122,4,153,123], [22,73,45,3,74,46], [8,53,23,26,54,24], [12,45,15,28,46,16],   // v27 L/M/Q/H
  [3,147,117,10,148,118], [3,73,45,23,74,46], [4,54,24,31,55,25], [11,45,15,31,46,16],   // v28 L/M/Q/H
  [7,146,116,7,147,117], [21,73,45,7,74,46], [1,53,23,37,54,24], [19,45,15,26,46,16],   // v29 L/M/Q/H
  [5,145,115,10,146,116], [19,75,47,10,76,48], [15,54,24,25,55,25], [23,45,15,25,46,16],   // v30 L/M/Q/H
  [13,145,115,3,146,116], [2,74,46,29,75,47], [42,54,24,1,55,25], [23,45,15,28,46,16],   // v31 L/M/Q/H
  [17,145,115], [10,74,46,23,75,47], [10,54,24,35,55,25], [19,45,15,35,46,16],   // v32 L/M/Q/H
  [17,145,115,1,146,116], [14,74,46,21,75,47], [29,54,24,19,55,25], [11,45,15,46,46,16],   // v33 L/M/Q/H
  [13,145,115,6,146,116], [14,74,46,23,75,47], [44,54,24,7,55,25], [59,46,16,1,47,17],   // v34 L/M/Q/H
  [12,151,121,7,152,122], [12,75,47,26,76,48], [39,54,24,14,55,25], [22,45,15,41,46,16],   // v35 L/M/Q/H
  [6,151,121,14,152,122], [6,75,47,34,76,48], [46,54,24,10,55,25], [2,45,15,64,46,16],   // v36 L/M/Q/H
  [17,152,122,4,153,123], [29,74,46,14,75,47], [49,54,24,10,55,25], [24,45,15,46,46,16],   // v37 L/M/Q/H
  [4,152,122,18,153,123], [13,74,46,32,75,47], [48,54,24,14,55,25], [42,45,15,32,46,16],   // v38 L/M/Q/H
  [20,147,117,4,148,118], [40,75,47,7,76,48], [43,54,24,22,55,25], [10,45,15,67,46,16],   // v39 L/M/Q/H
  [19,148,118,6,149,119], [18,75,47,31,76,48], [34,54,24,34,55,25], [20,45,15,61,46,16],   // v40 L/M/Q/H
];
const QR_ALIGN = [
  [],
  [6,18],
  [6,22],
  [6,26],
  [6,30],
  [6,34],
  [6,22,38],
  [6,24,42],   // v1-v8
  [6,26,46],
  [6,28,50],
  [6,30,54],
  [6,32,58],
  [6,34,62],
  [6,26,46,66],
  [6,26,48,70],
  [6,26,50,74],   // v9-v16
  [6,30,54,78],
  [6,30,56,82],
  [6,30,58,86],
  [6,34,62,90],
  [6,28,50,72,94],
  [6,26,50,74,98],
  [6,30,54,78,102],
  [6,28,54,80,106],   // v17-v24
  [6,32,58,84,110],
  [6,30,58,86,114],
  [6,34,62,90,118],
  [6,26,50,74,98,122],
  [6,30,54,78,102,126],
  [6,26,52,78,104,130],
  [6,30,56,82,108,134],
  [6,34,60,86,112,138],   // v25-v32
  [6,30,58,86,114,142],
  [6,34,62,90,118,146],
  [6,30,54,78,102,126,150],
  [6,24,50,76,102,128,154],
  [6,28,54,80,106,132,158],
  [6,32,58,84,110,136,162],
  [6,26,54,82,110,138,166],
  [6,30,58,86,114,142,170],   // v33-v40
];

const QR_EC_INDEX = { L: 0, M: 1, Q: 2, H: 3 };
const QR_EC_BITS = { L: 1, M: 0, Q: 3, H: 2 };

const QR_EXP = new Array(512);
const QR_LOG = new Array(256);
(function qrInitGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) { QR_EXP[i] = x; QR_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) QR_EXP[i] = QR_EXP[i - 255];
})();
const qrMul = (a, b) => (a === 0 || b === 0 ? 0 : QR_EXP[QR_LOG[a] + QR_LOG[b]]);

function qrBlocks(version, level) {
  const raw = QR_RS_BLOCK[(version - 1) * 4 + QR_EC_INDEX[level]];
  const out = [];
  for (let i = 0; i < raw.length; i += 3) {
    for (let k = 0; k < raw[i]; k++) out.push({ total: raw[i + 1], data: raw[i + 2], ec: raw[i + 1] - raw[i + 2] });
  }
  return out;
}

function qrGenPoly(n) {
  let poly = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) { next[j] ^= poly[j]; next[j + 1] ^= qrMul(poly[j], QR_EXP[i]); }
    poly = next;
  }
  return poly;
}

function qrReedSolomon(data, ecLen) {
  const gen = qrGenPoly(ecLen);
  const res = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.shift(); res.push(0);
    if (factor !== 0) for (let i = 0; i < ecLen; i++) res[i] ^= qrMul(gen[i + 1], factor);
  }
  return res;
}

function qrCodewords(bytes, version, level) {
  const blocks = qrBlocks(version, level);
  const totalData = blocks.reduce((s, b) => s + b.data, 0);
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const cap = totalData * 8;
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    words.push(v);
  }
  const PAD = [0xec, 0x11];
  for (let i = 0; words.length < totalData; i++) words.push(PAD[i % 2]);

  const dataBlocks = [];
  const ecBlocks = [];
  let p = 0;
  for (const b of blocks) { const d = words.slice(p, p + b.data); p += b.data; dataBlocks.push(d); ecBlocks.push(qrReedSolomon(d, b.ec)); }
  const out = [];
  const maxData = Math.max(...blocks.map((b) => b.data));
  for (let i = 0; i < maxData; i++) for (const d of dataBlocks) if (i < d.length) out.push(d[i]);
  const maxEc = Math.max(...blocks.map((b) => b.ec));
  for (let i = 0; i < maxEc; i++) for (const e of ecBlocks) if (i < e.length) out.push(e[i]);
  return out;
}

const QR_MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r * c) % 3) + ((r + c) % 2)) % 2 === 0,
];

const QR_G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
const QR_G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;
const QR_G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);
const qrBitLen = (d) => { let n = 0; while (d !== 0) { n++; d >>>= 1; } return n; };
function qrBchInfo(data) {
  let d = data << 10;
  while (qrBitLen(d) - qrBitLen(QR_G15) >= 0) d ^= QR_G15 << (qrBitLen(d) - qrBitLen(QR_G15));
  return ((data << 10) | d) ^ QR_G15_MASK;
}
function qrBchVersion(data) {
  let d = data << 12;
  while (qrBitLen(d) - qrBitLen(QR_G18) >= 0) d ^= QR_G18 << (qrBitLen(d) - qrBitLen(QR_G18));
  return (data << 12) | d;
}

function qrBuildMatrix(version, codewords, level, mask, writeMeta) {
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(null));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, v) => { m[r][c] = v; fn[r][c] = true; };

  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const dark = (r >= 0 && r <= 6 && (c === 0 || c === 6))
          || (c >= 0 && c <= 6 && (r === 0 || r === 6))
          || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        set(rr, cc, dark);
      }
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }

  const pos = QR_ALIGN[version - 1];
  const inFinder = (r, c) => (r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8);
  for (const r0 of pos) {
    for (const c0 of pos) {
      if (inFinder(r0, c0)) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) set(r0 + r, c0 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
      }
    }
  }

  // 格式信息占位（候选阶段留白，与常见实现的掩码评分保持一致）
  const bits = writeMeta ? qrBchInfo((QR_EC_BITS[level] << 3) | mask) : 0;
  for (let i = 0; i < 15; i++) {
    const bit = writeMeta && ((bits >> i) & 1) === 1;
    const r = i < 6 ? i : (i < 8 ? i + 1 : size - 15 + i);
    set(r, 8, bit);
    const c = i < 8 ? size - i - 1 : (i < 9 ? 15 - i : 14 - i);
    set(8, c, bit);
  }
  set(size - 8, 8, writeMeta);

  if (version >= 7) {
    const vbits = writeMeta ? qrBchVersion(version) : 0;
    for (let i = 0; i < 18; i++) {
      const bit = writeMeta && ((vbits >> i) & 1) === 1;
      set(Math.floor(i / 3), (i % 3) + size - 11, bit);
      set((i % 3) + size - 11, Math.floor(i / 3), bit);
    }
  }

  const totalBits = codewords.length * 8;
  let idx = 0, dir = -1, row = size - 1;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (;;) {
      for (let k = 0; k < 2; k++) {
        const cc = col - k;
        if (m[row][cc] === null) {
          let bit = 0;
          if (idx < totalBits) { bit = (codewords[idx >> 3] >> (7 - (idx & 7))) & 1; idx++; }
          m[row][cc] = bit === 1;
        }
      }
      row += dir;
      if (row < 0 || row >= size) { row -= dir; dir = -dir; break; }
    }
  }

  const maskFn = QR_MASKS[mask];
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fn[r][c] && maskFn(r, c)) m[r][c] = !m[r][c];
  return { matrix: m, size };
}

function qrLostPoint(matrix, size) {
  const dark = (r, c) => matrix[r][c] === true;
  let lost = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      let same = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const rr = r + dr, cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          if (dark(r, c) === dark(rr, cc)) same++;
        }
      }
      if (same > 5) lost += 3 + same - 5;
    }
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const n = Number(dark(r, c)) + Number(dark(r + 1, c)) + Number(dark(r, c + 1)) + Number(dark(r + 1, c + 1));
      if (n === 0 || n === 4) lost += 3;
    }
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size - 6; c++) {
      if (dark(r, c) && !dark(r, c + 1) && dark(r, c + 2) && dark(r, c + 3) && dark(r, c + 4) && !dark(r, c + 5) && dark(r, c + 6)) lost += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size - 6; r++) {
      if (dark(r, c) && !dark(r + 1, c) && dark(r + 2, c) && dark(r + 3, c) && dark(r + 4, c) && !dark(r + 5, c) && dark(r + 6, c)) lost += 40;
    }
  }
  let darkCount = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (dark(r, c)) darkCount++;
  lost += (Math.abs((100 * darkCount) / size / size - 50) / 5) * 10;
  return lost;
}

/** 某个版本/纠错级能装下的最大字节数（byte 模式：4 位模式 + 8/16 位长度 + 8 位/字节） */
function qrCapacity(version, level) {
  const totalData = qrBlocks(version, level).reduce((s, b) => s + b.data, 0);
  return Math.floor((totalData * 8 - 4 - (version <= 9 ? 8 : 16)) / 8);
}
const QR_MAX_VERSION = 40;
const QR_INPUT_MAX = 16384;   // 工具接受的内容上限（超出会拆成多张二维码，单张最多 2953 字节）

/** 生成二维码模块矩阵：byte 模式，自动选版本（1-40）与最优掩码 */
function qrMatrix(text, level = 'M') {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  let version = 0;
  for (version = 1; version <= QR_MAX_VERSION; version++) {
    const totalData = qrBlocks(version, level).reduce((s, b) => s + b.data, 0);
    if (4 + (version <= 9 ? 8 : 16) + bytes.length * 8 <= totalData * 8) break;
  }
  if (version > QR_MAX_VERSION) {
    throw new Error(`内容过长：单张二维码上限 ${qrCapacity(QR_MAX_VERSION, level)} 字节（版本 40 / ${level} 级纠错）`);
  }
  const cw = qrCodewords(bytes, version, level);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const probe = qrBuildMatrix(version, cw, level, mask, false);
    const score = qrLostPoint(probe.matrix, probe.size);
    if (!best || score < best.score) best = { score, mask };
  }
  const final = qrBuildMatrix(version, cw, level, best.mask, true);
  return { version, mask: best.mask, size: final.size, matrix: final.matrix };
}

const QR_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function qrCrc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = QR_CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(qrCrc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** 矩阵 → 8bit 灰度 PNG（黑 0 / 白 255，默认四周留 4 模块静区） */
function qrPng(matrix, scale = 8, border = 4) {
  const n = matrix.length;
  const dim = (n + border * 2) * scale;
  const raw = Buffer.alloc((dim + 1) * dim, 255);
  for (let y = 0; y < dim; y++) raw[y * (dim + 1)] = 0; // filter: none
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c] !== true) continue;
      const px0 = (c + border) * scale;
      const py0 = (r + border) * scale;
      for (let dy = 0; dy < scale; dy++) {
        const off = (py0 + dy) * (dim + 1) + 1 + px0;
        raw.fill(0, off, off + scale);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 0;   // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 矩阵 → 终端字符画（每个模块 2 字符宽，含 2 模块静区） */
function qrAscii(matrix, border = 2) {
  const n = matrix.length;
  const lines = [];
  const pad = '  '.repeat(border);
  const blank = `${pad}${'  '.repeat(n)}${pad}`;
  for (let i = 0; i < border; i++) lines.push(blank);
  for (let r = 0; r < n; r++) {
    let line = pad;
    for (let c = 0; c < n; c++) line += matrix[r][c] ? '██' : '  ';
    lines.push(line + pad);
  }
  for (let i = 0; i < border; i++) lines.push(blank);
  return lines.join('\n');
}

module.exports = { qrMatrix, qrCapacity, QR_MAX_VERSION, QR_INPUT_MAX, qrPng, qrAscii };
