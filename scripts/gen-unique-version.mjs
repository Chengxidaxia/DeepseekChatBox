#!/usr/bin/env node
/**
 * 生成 uniqueVersion（唯一版本号）
 *
 * 规则（与 server/cpl/cpl.cjs 的 uniqueVersionOf 一致）：
 *   MAJOR*1e9 + MINOR*1e6 + PATCH*1e3
 *   1.16.3 → 1016003000，1.16.4 → 1016004000，1.20.0 → 1020000000，2.0.0 → 2000000000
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
  const m = String(version || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`无法解析版本号：${version}（需要 MAJOR.MINOR.PATCH）`);
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (const [name, n] of [['MAJOR', maj], ['MINOR', min], ['PATCH', pat]]) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 999) {
      throw new Error(`${name} 必须在 0..999 之间（当前 ${n}）`);
    }
  }
  return String(maj * 1000000000 + min * 1000000 + pat * 1000);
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

  if (prev !== null && BigInt(prev) > BigInt(uv)) {
    throw new Error(`uniqueVersion 不能回退：现有 ${prev} > 新值 ${uv}（v${pkg.version}）`);
  }

  console.log(`v${pkg.version} → uniqueVersion ${uv}${prev ? `（原 ${prev}）` : '（首次生成）'}`);
  console.log(`依赖写法示例：cdcp@>=${uv}:current_time、cpl@[${uv},):foo`);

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
