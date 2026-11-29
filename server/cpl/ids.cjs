'use strict';
/**
 * CPL ID 体系
 *
 * 语法：  [namespace@][版本条件]:id
 *   - id            必填，最右一个 ':' 之后的部分
 *   - namespace     可省；省略时指向插件自身，外部引用落到宿主命名空间（cdcp，历史口径）
 *                   注意内置工具的命名空间是 cdcptools，cdcp 只是宿主条目、本身不注册工具
 *   - 版本条件      与 '@' 成对出现，或两者同时省略
 *                   可用： >=  >  =  <  <=   无符号等价 '='
 *                   也可用区间： [1320,1428] (1320,1428) [1320,1428) (1320,1428]
 *   - 版本值        两种写法，各自原生比较，**互不折算**：
 *                     纯数字   101603        无符号 long long，BigInt 比较
 *                     段式     1.16.3 / 1.16  逐段 BigInt 比较，缺的段按 0 补
 *                   段式写法按段数决定跟哪个字段比：1 段比 uniqueVersion，多段比 version（语义版本）
 *
 * 例：
 *   function                  → 内置（cdcptools 的裸名）, 任意版本, function
 *   pluginns:func             → pluginns, 任意版本, func
 *   pluns@13520:func          → pluns, =13520, func
 *   pluns@[13520,14520]:func  → pluns, 区间, func
 *   pluns@>=1320:func         → pluns, >=1320, func
 *   pluns@>=1.16.3:func       → pluns, 语义版本 >=1.16.3, func
 */

const RESERVED_NS = new Set(['cdcp', 'cdcptools', 'cpl']);
/* 内置工具所在的命名空间：只有它的工具在模型侧用裸名（不带 `ns__` 前缀）。
 * cdcp 是宿主（ChatBox 自身），不再直接注册工具，但保留在裸名里兼容旧引用。 */
const CORE_TOOL_NS = 'cdcptools';
const BARE_NS = new Set([CORE_TOOL_NS, 'cdcp']);
const isBareNs = (ns) => BARE_NS.has(ns);
const NS_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ID_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const ULL_MAX = (1n << 64n) - 1n;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * 3 段式版本号 → uniqueVersion（唯一版本号）
 * 规则：MAJOR 1 位 + MINOR 3 位 + PATCH 2 位，逐段补零拼接、去掉整体前导零：
 *   1.16.3 → 1 016 03 → 101603、1.16.4 → 101604、1.2.0 → 100200、2.0.0 → 200000
 * 每段上限 MAJOR 0..9、MINOR 0..999、PATCH 0..99。
 * 与 scripts/gen-unique-version.mjs 是同一规则（那边是 ESM 构建脚本，不直接复用本文件）。
 */
function uniqueVersionOf(version) {
  const s = String(version || '').trim();
  const m = s.match(SEMVER_RE);
  if (!m) throw new IdError(`版本号格式应为 MAJOR.MINOR.PATCH：${s}`, s);
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (const [name, n, max] of [['MAJOR', maj, 9], ['MINOR', min, 999], ['PATCH', pat, 99]]) {
    if (!Number.isSafeInteger(n) || n < 0 || n > max) {
      throw new IdError(`${name} 必须在 0..${max} 之间（当前 ${n}，版本 ${s}）`, s);
    }
  }
  return String(BigInt(`${maj}${String(min).padStart(3, '0')}${String(pat).padStart(2, '0')}`));
}

class IdError extends Error {
  constructor(msg, raw) {
    super(msg);
    this.name = 'IdError';
    this.raw = raw;
  }
}

/**
 * 解析一个版本值，返回 { parts: BigInt[], text }。
 *   `101603`   → parts=[101603n]（单段 = uniqueVersion）
 *   `1.16.3`   → parts=[1n,16n,3n]
 *   `1.16`     → parts=[1n,16n]（等价 1.16.0，比较时补 0）
 * **不做任何折算**，写几段就比几段；单段与多段是两套互不相通的比较空间。
 */
function parseVer(v, raw) {
  const s = String(v).trim();
  if (!/^\d+(\.\d+){0,2}$/.test(s)) {
    throw new IdError(`版本号写法应为纯数字（101603）或 1~3 段式（1.16.3）：${s}`, raw);
  }
  const parts = s.split('.').map((x) => BigInt(x));
  if (parts.length === 1 && parts[0] > ULL_MAX) {
    throw new IdError(`版本号超出 unsigned long long 范围：${s}`, raw);
  }
  return { parts, text: s };
}

/** 逐段比较（短的补 0）：a<b 返回 -1，相等 0，a>b 返回 1 */
function cmpParts(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] === undefined ? 0n : a[i];
    const y = b[i] === undefined ? 0n : b[i];
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 把「实际版本」按条件要求的段数取出来。
 * 条件写 1 段 → 比 uniqueVersion；条件写多段 → 比语义版本 version。
 * @param {string|number|{version?:string,uniqueVersion?:string}} actual
 * @param {number} width 条件里出现的段数
 */
function actualVer(actual, width, raw) {
  if (actual && typeof actual === 'object') {
    const pick = width === 1 ? actual.uniqueVersion : actual.version;
    if (pick === undefined || pick === null || pick === '') {
      throw new IdError(width === 1
        ? '实际版本没有 uniqueVersion，无法与纯数字版本条件比较'
        : `实际版本没有语义版本号（version），无法与 ${width} 段式条件比较`, raw);
    }
    return parseVer(pick, raw);
  }
  const p = parseVer(actual, raw);
  if (p.parts.length !== width) {
    throw new IdError(`版本条件 ${width} 段、实际版本 ${p.parts.length} 段，写法不一致：${p.text}`, raw);
  }
  return p;
}

/** 解析版本条件段，返回 { test(v)->bool, text, width } */
function parseRange(seg, raw) {
  const s = String(seg).trim();
  if (!s) throw new IdError('版本段为空（@ 与版本条件必须成对出现）', raw);

  // 区间：[a,b] (a,b) [a,b) (a,b]；端点可以是纯数字或段式（1.16.3）
  const m = s.match(/^([[(])\s*([\d.]*)\s*,\s*([\d.]*)\s*([\])])$/);
  if (m) {
    const openMin = m[1] === '(';
    const openMax = m[4] === ')';
    const min = m[2] === '' ? null : parseVer(m[2], raw);
    const max = m[3] === '' ? null : parseVer(m[3], raw);
    if (min && max) {
      if (min.parts.length !== max.parts.length) {
        throw new IdError(`版本区间两端写法必须一致（都写纯数字或都写同样段数）：${s}`, raw);
      }
      if (cmpParts(min.parts, max.parts) > 0) throw new IdError(`版本区间下限大于上限：${s}`, raw);
    }
    const width = (min || max).parts.length;
    return {
      text: s,
      width,
      test(v) {
        const x = actualVer(v, width, raw).parts;
        if (min) {
          const c = cmpParts(x, min.parts);
          if (openMin ? !(c > 0) : !(c >= 0)) return false;
        }
        if (max) {
          const c = cmpParts(x, max.parts);
          if (openMax ? !(c < 0) : !(c <= 0)) return false;
        }
        return true;
      },
    };
  }

  // 比较符：多字符优先，避免 '>=' 被当成 '>'
  const cmp = s.match(/^(>=|<=|>|<|=)?\s*(.*)$/);
  if (!cmp || !cmp[2]) throw new IdError(`无法解析版本条件：${s}`, raw);
  const op = cmp[1] || '=';
  const val = parseVer(cmp[2], raw);
  const tests = {
    '=': (c) => c === 0,
    '>': (c) => c > 0,
    '>=': (c) => c >= 0,
    '<': (c) => c < 0,
    '<=': (c) => c <= 0,
  };
  // text 保留用户原始写法，比较时逐段比，不做任何折算
  return {
    text: op + cmp[2].trim(),
    width: val.parts.length,
    test: (v) => tests[op](cmpParts(actualVer(v, val.parts.length, raw).parts, val.parts)),
  };
}

/**
 * 解析一个 ID。
 * @param {string} raw
 * @param {{ defaultNs?: string, selfNs?: string }} opt
 *         defaultNs 缺省命名空间（通常 'cdcp'）；selfNs 当前插件命名空间
 * @returns {{ raw:string, ns:string, id:string, range:object|null, full:string }}
 */
function parseId(raw, opt = {}) {
  if (typeof raw !== 'string' || !raw.trim()) throw new IdError('ID 不能为空', raw);
  const s = raw.trim();

  const cut = s.lastIndexOf(':');
  const head = cut === -1 ? s : s.slice(0, cut);
  const id = cut === -1 ? s : s.slice(cut + 1);

  if (!id) throw new IdError(`ID 缺少方法名：${s}`, raw);
  if (!ID_RE.test(id)) throw new IdError(`方法名含非法字符：${id}`, raw);

  let ns = null;
  let range = null;

  const at = head.indexOf('@');
  if (at !== -1) {
    ns = head.slice(0, at).trim();
    const verSeg = head.slice(at + 1).trim();
    // `@>=13520:foo` 这种省略命名空间的写法：插件内指向自己，外部指向 cdcp
    if (!ns) ns = opt.selfNs || opt.defaultNs || 'cdcp';
    range = parseRange(verSeg, raw);
  } else if (cut !== -1 && head.trim()) {
    ns = head.trim();
  }

  if (ns !== null) {
    if (!NS_RE.test(ns)) throw new IdError(`命名空间含非法字符：${ns}`, raw);
  } else {
    // 省略命名空间：优先当前插件自身，其次 cdcp
    ns = opt.selfNs || opt.defaultNs || 'cdcp';
  }

  return {
    raw: s,
    ns,
    id,
    range,
    full: isBareNs(ns) ? id : `${ns}:${id}`,
    key: `${ns}@${range ? range.text : '*'}:${id}`,
  };
}

/** 宽松解析：失败返回 null，不抛 */
function tryParseId(raw, opt) {
  try { return parseId(raw, opt); } catch { return null; }
}

/**
 * 解析「实体引用」——只指向插件/命名空间时允许省略方法名。
 *   demo            → ns=demo
 *   demo@>=1000     → ns=demo + 范围
 *   demo:method     → 完整 id（等价 parseId）
 */
function parseRef(raw, opt = {}) {
  const s = String(raw ?? '').trim();
  if (!s) throw new IdError('引用不能为空', raw);
  const cut = s.lastIndexOf(':');
  if (cut !== -1 && s.slice(cut + 1).trim()) return parseId(s, opt);

  const at = s.indexOf('@');
  const ns = (at === -1 ? s : s.slice(0, at)).trim();
  if (!ns) throw new IdError(`@ 前缺少命名空间：${s}`, raw);
  if (!NS_RE.test(ns)) throw new IdError(`命名空间含非法字符：${ns}`, raw);
  const range = at === -1 ? null : parseRange(s.slice(at + 1), raw);
  return { raw: s, ns, id: null, range, full: ns, key: `${ns}@${range ? range.text : '*'}:*` };
}

function tryParseRef(raw, opt) {
  try { return parseRef(raw, opt); } catch { return null; }
}

/**
 * 版本是否满足该 ID 的条件（无条件恒真）。
 * @param {object} parsed parseId/parseRef 的结果
 * @param {string|number|{version?:string,uniqueVersion?:string}} actual
 *        传实体（插件 meta、工具注册项）最稳：条件 1 段比 uniqueVersion，多段比 version
 */
function matchVersion(parsed, actual) {
  if (!parsed || !parsed.range) return true;
  try { return parsed.range.test(actual); } catch { return false; }
}

/** 比较两个 ID 引用是否指向同一实体（忽略版本条件） */
function sameTarget(a, b) {
  return a.ns === b.ns && a.id === b.id;
}

/** 生成完整 ID 文本 */
function formatId(ns, uniqueVersion, id) {
  const head = isBareNs(ns) ? '' : `${ns}@`;
  return uniqueVersion === undefined || uniqueVersion === null
    ? `${head}${id}`
    : `${head}${uniqueVersion}:${id}`;
}

module.exports = {
  IdError, RESERVED_NS, ULL_MAX, CORE_TOOL_NS, BARE_NS, isBareNs,
  parseId, tryParseId, parseRef, tryParseRef, parseRange, matchVersion, sameTarget, formatId,
  parseVer, cmpParts, actualVer, uniqueVersionOf,
};
