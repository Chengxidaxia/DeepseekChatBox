#!/usr/bin/env node
/**
 * 生成 uniqueVersion（唯一版本号）
 *
 * 规则（与 server/cpl/ids.cjs 的 uniqueVersionOf 一致）：
 *    MAJOR 1 位 + MINOR 3 位 + PATCH 2 位，逐段补零后拼接，主版本不补零、整体不带前导零
 *    1.16.3 → 1 016 03 → 101603，1.16.4 → 101604，1.2.0 → 100200，2.0.0 → 200000
 * 每段上限 MAJOR 0..9、MINOR 0..999、PATCH 0..99。
 *
 * 用法：
 *   node scripts/gen-unique-version.mjs          # 由 package.json 的 version 生成并写回 uniqueVersion
 *   node scripts/gen-unique-version.mjs --dry    # 只打印，不写文件
 *   node scripts/gen-unique-version.mjs --check  # 只校验 package.json 里的值是否与 version 一致（不一致退出码 1）
 *
 * 发版流程（release.py）升完 version 会自动调用本脚本；忘了跑也能被 npm run check 抓出来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const PKG = path.join(ROOT, 'package.json');

export function uniqueVersionOf(version) {
  const m = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`无法解析版本号：${version}（需要 MAJOR.MINOR.PATCH）`);
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (const [name, n, max] of [['MAJOR', maj, 9], ['MINOR', min, 999], ['PATCH', pat, 99]]) {
    if (!Number.isSafeInteger(n) || n < 0 || n > max) {
      throw new Error(`${name} 必须在 0..${max} 之间（当前 ${n}，version=${version}）`);
    }
  }
  return String(BigInt(`${maj}${String(min).padStart(3, '0')}${String(pat).padStart(2, '0')}`));
}

function main() {
  const args = new Set(process.argv.slice(2));
  const raw = fs.readFileSync(PKG, 'utf8');
  const pkg = JSON.parse(raw);
  if (!pkg.version) throw new Error('package.json 缺少 version 字段');

  const uv = uniqueVersionOf(pkg.version);
  const prev = pkg.uniqueVersion === undefined ? null : String(pkg.uniqueVersion);

  if (args.has('--check')) {
    if (prev === uv) {
      console.log(`uniqueVersion OK: v${pkg.version} → ${uv}`);
      return;
    }
    console.error(`uniqueVersion 不一致：package.json 里是 ${prev ?? '(缺失)'}，按 v${pkg.version} 应为 ${uv}`);
    console.error('修法：node scripts/gen-unique-version.mjs');
    process.exitCode = 1;
    return;
  }

  /* 同编码方案下才判回退；位数不同说明是编码规则变过（老 10 位十进制 → 现在 6~7 位拼接），
   * 这种情况直接按新规则覆盖，不算回退。 */
  const sameScheme = prev !== null && String(prev).length === String(uv).length;
  if (sameScheme && BigInt(prev) > BigInt(uv)) {
    throw new Error(`uniqueVersion 不能回退：现有 ${prev} > 新值 ${uv}（v${pkg.version}）`);
  }
  if (prev !== null && !sameScheme) {
    console.log(`编码方案变更：${prev}（${String(prev).length} 位）→ ${uv}（${String(uv).length} 位）`);
  }

  console.log(`v${pkg.version} → uniqueVersion ${uv}${prev ? `（原 ${prev}）` : '（首次生成）'}`);
  console.log(`依赖写法示例：cdcptools@>=${uv}:current_time、cpl@[${uv},):foo`);

  if (args.has('--dry') || prev === uv) return;

  /* 用文本替换而不是 JSON.stringify 整份重写：保持原文件的缩进、键顺序与其它手写格式，
   * diff 里只出现 uniqueVersion 这一行。 */
  let next;
  const line = `  "uniqueVersion": "${uv}",`;
  if (/"uniqueVersion"\s*:\s*"[^"]*"\s*,?/.test(raw)) {
    next = raw.replace(/"uniqueVersion"\s*:\s*"[^"]*"/, `"uniqueVersion": "${uv}"`);
  } else {
    next = raw.replace(/("version"\s*:\s*"[^"]*"\s*,)/, `$1\n${line}`);
  }
  if (next === raw) throw new Error('写入 uniqueVersion 失败：没找到 version 或 uniqueVersion 字段');
  fs.writeFileSync(PKG, next.endsWith('\n') ? next : next + '\n', 'utf8');
  console.log('已写回 package.json 的 uniqueVersion 字段');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) main();
