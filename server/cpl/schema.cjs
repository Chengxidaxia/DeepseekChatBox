'use strict';
/**
 * 设置项 schema。
 *
 * 用途：
 *   - `settings.schema()` 让插件知道有哪些键、类型、默认值和可选值，不用猜
 *   - `settings.set()` 按 schema 校验，挡住拼写错误和类型错误
 *
 * 只登记「可被插件安全修改」的键；API Key 这类敏感项单独走 store.apiKeyPreview。
 */

const S = (key, type, def, desc, extra = {}) => ({ key, type, default: def, desc, ...extra });

const SCHEMA = [
  S('model', 'string', 'deepseek-flash', '对话模型'),
  S('thinking', 'boolean', true, '深度思考'),
  S('effort', 'enum', 'high', '思考强度', { options: ['low', 'high', 'max'] }),
  S('search', 'boolean', false, '智能搜索（联网）'),
  S('readUrl', 'boolean', false, '允许读取网页'),
  S('searchMode', 'enum', 'local', '联网实现方式', { options: ['local', 'official'] }),
  S('localTools', 'boolean', true, '本地工具总开关'),
  S('toolTopK', 'integer', 8, '每轮检索下发的工具数', { min: 0, max: 24 }),
  S('maxToolRounds', 'integer', 1024, '工具轮次上限', { min: 1, max: 1024 }),
  S('contextLimit', 'integer', 0, '上下文 token 上限（0=不裁）', { min: 0 }),
  S('maxTokens', 'integer', 0, '单次输出 token 上限（0=默认）', { min: 0 }),
  S('temperature', 'number', 1, '温度'),
  S('topP', 'number', 0, 'top_p'),
  S('stop', 'string', '', '停止词（一行一个）'),
  S('systemPrompt', 'string', '', '系统提示词'),
  S('jsonMode', 'boolean', false, '强制 JSON 输出'),
  S('safety', 'boolean', false, '安全检测'),
  S('userId', 'string', '', '上游 user_id'),
  S('autoTitle', 'boolean', true, '自动生成标题'),
  S('stream', 'boolean', true, '流式输出'),
  S('cmdEnabled', 'boolean', false, '允许执行本机命令'),
  S('evalEnabled', 'boolean', false, '允许在浏览器执行 JS'),
  S('subAgentEnabled', 'boolean', true, '允许子智能体'),
  S('mock', 'boolean', false, '演示模式'),
  S('lang', 'enum', 'zh', '界面语言', { options: ['zh', 'zh-TW', 'en'] }),
  S('theme', 'enum', 'system', '主题', { options: ['system', 'light', 'dark'] }),
  S('docLayout', 'enum', 'text_recognition', '文档处理方式', { options: ['text_recognition', 'ocr'] }),
  S('pythonPath', 'string', '', 'Python 解释器路径'),
  S('luaPath', 'string', '', 'Lua 解释器路径'),
  S('rubyPath', 'string', '', 'Ruby 解释器路径'),
  S('baseUrl', 'string', 'https://api.deepseek.com', '上游 Base URL'),
  S('reminder.enabled', 'boolean', true, '注入时间地点提醒'),
  S('reminder.location', 'string', '', '提醒里的地点'),
  S('reminder.language', 'string', '中文', '提醒语言'),
  S('prices.currency', 'string', 'CNY', '计价币种'),
];

const BY_KEY = new Map(SCHEMA.map((x) => [x.key, x]));

function all() {
  return SCHEMA.map((x) => ({ ...x }));
}

function get(key) {
  return BY_KEY.get(String(key)) || null;
}

/** 校验并归一化：返回 { ok, value } 或 { ok:false, error } */
function coerce(key, value) {
  const spec = get(key);
  if (!spec) return { ok: false, error: `未知设置项：${key}（用 settings.schema 看可用的键）` };
  if (spec.type === 'boolean') {
    if (typeof value === 'boolean') return { ok: true, value };
    if (value === 'true' || value === '1' || value === 1) return { ok: true, value: true };
    if (value === 'false' || value === '0' || value === 0) return { ok: true, value: false };
    return { ok: false, error: `${key} 需要布尔值` };
  }
  if (spec.type === 'integer' || spec.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, error: `${key} 需要数字` };
    if (spec.type === 'integer' && !Number.isInteger(n)) return { ok: false, error: `${key} 需要整数` };
    if (spec.min !== undefined && n < spec.min) return { ok: false, error: `${key} 不能小于 ${spec.min}` };
    if (spec.max !== undefined && n > spec.max) return { ok: false, error: `${key} 不能大于 ${spec.max}` };
    return { ok: true, value: n };
  }
  const str = String(value ?? '');
  if (spec.type === 'enum' && !spec.options.includes(str)) {
    return { ok: false, error: `${key} 只能是 ${spec.options.join(' / ')}` };
  }
  return { ok: true, value: str };
}

module.exports = { all, get, coerce, SCHEMA };
