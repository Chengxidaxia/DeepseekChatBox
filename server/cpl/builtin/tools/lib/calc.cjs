/* 内置工具库：安全算术求值（不用 eval / Function） */
'use strict';

/** 安全算术表达式求值：只允许数字、运算符、括号与白名单函数，绝不走 eval/Function。
 *  用递归下降解析，任何不认识的字符/标识符直接报错。
 */
function evalArithmetic(raw) {
  const src = String(raw || '').trim();
  if (!src) throw new Error('表达式为空');
  if (src.length > 500) throw new Error('表达式过长（最多 500 字符）');
  const FN = {
    sqrt: Math.sqrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
    min: Math.min, max: Math.max, pow: Math.pow, log: Math.log, log10: Math.log10,
    log2: Math.log2, exp: Math.exp, sin: Math.sin, cos: Math.cos, tan: Math.tan,
    asin: Math.asin, acos: Math.acos, atan: Math.atan, sign: Math.sign,
  };
  const CONST = { PI: Math.PI, E: Math.E, pi: Math.PI, e: Math.E };
  const tokens = [];
  const re = /\s*([A-Za-z_][A-Za-z0-9_]*|\d+\.?\d*|\.\d+|[()+\-*/%^,]|\*\*)/y;
  let i = 0;
  while (i < src.length) {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new Error('无法解析的字符：「' + src.slice(i, i + 12) + '」');
    tokens.push(m[1]);
    i = re.lastIndex;
  }
  re.lastIndex = 0;
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  function expr() { let v = term(); while (peek() === '+' || peek() === '-') { const op = take(); const r = term(); v = op === '+' ? v + r : v - r; } return v; }
  function term() { let v = power(); while (peek() === '*' || peek() === '/' || peek() === '%' || peek() === '**') { const op = take(); const r = power(); v = op === '*' ? v * r : op === '**' ? Math.pow(v, r) : op === '/' ? v / r : v % r; } return v; }
  function power() { const base = unary(); if (peek() === '^') { take(); return Math.pow(base, power()); } return base; }
  function unary() { if (peek() === '-') { take(); return -unary(); } if (peek() === '+') { take(); return unary(); } return atom(); }
  function atom() {
    const t = take();
    if (t === undefined) throw new Error('表达式不完整');
    if (t === '(') { const v = expr(); if (take() !== ')') throw new Error('括号不匹配'); return v; }
    const fn = FN[t];
    if (fn) {
      if (take() !== '(') throw new Error('函数 ' + t + ' 后需要括号');
      const args = [];
      if (peek() !== ')') { args.push(expr()); while (peek() === ',') { take(); args.push(expr()); } }
      if (take() !== ')') throw new Error('函数 ' + t + ' 括号不匹配');
      return fn(...args);
    }
    if (t in CONST) return CONST[t];
    if (/^\d+\.?\d*$|^\.\d+$/.test(t)) return Number(t);
    throw new Error('不认识的符号：「' + t + '」');
  }
  const value = expr();
  if (pos !== tokens.length) throw new Error('表达式尾部有多余内容');
  if (!Number.isFinite(value)) throw new Error('计算结果不是有限数字');
  return value;
}

module.exports = { evalArithmetic };
