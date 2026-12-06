/* 内置工具库：toolindex（由 tools/index.cjs 组合，不属于插件 API） */
'use strict';

/** 工具检索关键词（与 public/js/tool-search.js 的 TOOL_KEYS 对齐） */
const FIND_TOOL_KEYS = {
  get_balance: ['余额', '充值', '欠费', '账户余额', '还有多少钱'],
  list_models: ['模型列表', '有哪些模型', '可用模型', '模型版本'],
  current_time: ['几点', '现在时间', '今天几号', '星期几', '时区'],
  peak_status: ['峰谷', '峰时', '谷时', '错峰', '高峰时段', '空闲时段', '计价时段', 'deepseek价格'],
  search_history: ['历史对话', '之前聊过', '以前问过', '找对话'],
  usage_stats: ['用量统计', '消耗token', '总共用了', '累计token', '这个对话用了', '本对话token'],
  web_search: ['搜索', '联网', '新闻', '最新消息', '查一下', '天气', '实时'],
  fetch_url: ['打开网址', '抓取网页', '读网页', '这个链接', '读取网页'],
  calculator: ['计算', '算一下', '帮我算', '等于多少', '表达式', '算账', '运算'],
  hash_text: ['哈希', 'md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha3', 'sha3-256', 'sha3-512', '摘要', '校验值', '指纹'],
  base64_codec: ['base64', '编码', '解码'],
  url_codec: ['url编码', 'url解码', '转义', '百分号'],
  json_format: ['json格式', '格式化json', '美化json', '解析json'],
  text_stats: ['字数', '多少字', '字符数', '行数', '统计文本'],
  uuid_gen: ['uuid', '唯一id', 'guid', '随机id'],
  random_pick: ['随机', '抽签', '抽取', '抽奖', '掷骰子'],
  dns_lookup: ['dns', '解析域名', '域名解析', '查ip'],
  port_check: ['端口', '端口通不通', '能否连接', '服务在线'],
  http_request: ['调接口', '发请求', 'http请求', 'get请求', 'post请求', '状态码'],
  local_ip: ['本机ip', '我的ip', '网卡地址', '局域网ip'],
  base_convert: ['进制转换', '二进制', '十六进制', '八进制', '十进制转'],
  percentage: ['百分比', '打几折', '折扣', '增长率', '占比'],
  date_diff: ['相差多少天', '倒计时', '日期差', '过去多久'],
  unit_convert: ['单位换算', '公里换', '英里', '公斤', '摄氏度', '温度换算'],
  regex_test: ['正则', 'regex', '正则表达式', '匹配提取'],
  diff_text: ['对比差异', '文本对比', '比较区别', '改了什么', 'diff'],
  csv_json: ['csv', '表格转', 'csv转json', '表格数据'],
  slugify: ['slug', '生成别名', '友好url', '标题转链接'],
  password_gen: ['生成密码', '随机密码', '强密码', 'password'],
  id_validator: ['验证身份证', '校验身份证', '手机号合法', '邮箱合法'],
  timestamp_convert: ['时间戳', 'timestamp', 'unix时间', '毫秒转', '秒转日期'],
  json_minify: ['压缩json', 'json压缩', 'json一行'],
  token_count: ['多少token', 'token数', '分词', '计费token', 'token消耗'],
  qr_text: ['二维码', 'qr', '扫码', '生成二维码', '二维码图片'],
  stat_calc: ['统计', '平均值', '均值', '中位数', '标准差', '方差', '分位数', '异常值', '算一下平均'],
  hex_view: ['十六进制', 'hex', 'hexdump', '字节查看', '二进制查看', 'xxd', '转hex'],
  color_convert: ['颜色转换', '色值', 'hex颜色', 'rgb转', 'hsl', '对比度', '配色', '颜色代码'],
  text_kit: ['去重', '排序', '清洗文本', '清理空行', '加前缀', '拆列', '命名风格', '驼峰', '下划线命名', 'case转换'],
  aes_crypto: ['aes', '加解密', '对称加密', 'encrypt', 'decrypt', 'cbc', 'gcm', '加密参数', '解密密文'],
  cmd: ['执行命令', 'cmd', '运行命令', '本机命令'],
  sub_agent: ['子智能体', '子代理', '子任务', '委派', 'subagent', 'sub_agent', 'ollama', '本地模型', '大模型', '多智能体'],
  eval: ['浏览器执行', '控制台', '执行脚本', 'javascript', 'js脚本', 'eval', '调试'],
};

/** 检索用的英文停用词（工具描述里高频、不携带语义，留着会稀释得分） */
const EN_STOP = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'or', 'for', 'with', 'in', 'on', 'at',
  'by', 'from', 'is', 'are', 'be', 'as', 'it', 'this', 'that', 'use', 'used', 'using', 'tool', 'tools',
  'return', 'returns', 'string', 'number', 'boolean', 'object', 'array', 'default', 'optional',
  'whether', 'when', 'if', 'not', 'no', 'yes', 'you', 'your', 'can', 'will', 'need', 'needs',
  'value', 'values', 'param', 'params', 'text', 'input', 'output', 'result', 'results']);

function addTok(map, tok, w) {
  if (!tok) return;
  map.set(tok, Math.min(14, (map.get(tok) || 0) + w));
}

/** 文本 → 检索 token：英文按词（下划线拆开），中文按整串 + 2/3-gram */
function tokenizeInto(map, text, weight) {
  const s = String(text || '').toLowerCase();
  if (!s) return;
  for (const part of s.split(/[^\p{L}\p{N}_]+/u)) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/.test(part)) {
      const han = part.replace(/[^\u4e00-\u9fff]/g, '');
      if (han.length === 1) addTok(map, han, weight);
      if (han.length >= 2) addTok(map, han, weight * 1.6);        // 整串辨识度最高
      for (let i = 0; i < han.length - 1; i++) addTok(map, han.slice(i, i + 2), weight);
      if (han.length >= 3) for (let i = 0; i < han.length - 2; i++) addTok(map, han.slice(i, i + 3), weight * 0.8);
      // 中英混写（aes加密、qr码）：同一片段里的英文也要能命中
      for (const w of part.split(/[^\p{L}\p{N}_]+/u)) {
        if (!w || /[\u4e00-\u9fff]/.test(w) || EN_STOP.has(w) || w.length < 2) continue;
        addTok(map, w, weight);
      }
    } else {
      for (const w of part.split('_')) {
        if (!w || EN_STOP.has(w) || w.length < 2) continue;
        addTok(map, w, weight);
      }
      if (part.includes('_') && part.length >= 3) addTok(map, part, weight * 2.5);  // 完整工具名
    }
  }
}

/** 每个工具建一次索引：名字、描述、参数名/枚举、人工别名（关键词表只作加权，不再是唯一来源） */
const TOOL_INDEX = new Map();   // name -> { map, size, keys }

function toolIndex(def) {
  const name = def?.function?.name || '';
  const cached = TOOL_INDEX.get(name);
  if (cached) return cached;
  const f = def?.function || {};
  const map = new Map();
  tokenizeInto(map, name, 3);                                  // 工具名权重最高
  tokenizeInto(map, f.description || '', 1.2);                  // 描述次之
  for (const [k, v] of Object.entries(f.parameters?.properties || {})) {
    tokenizeInto(map, k, 1.5);                                  // 参数名：target/local/cloud/config
    tokenizeInto(map, v?.description || '', 1);
    if (Array.isArray(v?.enum)) for (const e of v.enum) tokenizeInto(map, e, 1.2);
  }
  const keys = FIND_TOOL_KEYS[name] || [];
  for (const k of keys) tokenizeInto(map, k, 2.5);              // 人工别名加权
  const idx = { map, size: map.size, keys };
  TOOL_INDEX.set(name, idx);
  return idx;
}

/**
 * 工具检索：name + 描述 + 参数 + 人工别名 建索引后按 token 命中打分。
 * 比原来只看手写关键词表可靠 —— 没登记词表的新工具（sub_agent / eval）也能被搜到。
 */
function searchToolDefs(defs, query, topK = 5) {
  const raw = String(query || '').toLowerCase().trim();
  if (!raw) return [];
  const qmap = new Map();
  tokenizeInto(qmap, raw, 1);
  const qTokens = [...qmap.keys()];
  const qName = raw.replace(/[^\p{L}\p{N}_]+/gu, '');
  const scored = [];
  for (const def of defs || []) {
    const name = def?.function?.name || '';
    if (name === 'find_tool') continue;
    const idx = toolIndex(def);
    let score = 0;
    for (const qt of qTokens) {
      let w = idx.map.get(qt) || 0;
      if (!w && qt.length >= 3) {
        // 前缀/包含兜底：agent ↔ agents、json ↔ json5、encrypt ↔ encryption
        for (const [t, tw] of idx.map) {
          if (t.length >= 3 && (t.startsWith(qt) || qt.startsWith(t))) { w = tw * 0.45; break; }
        }
      }
      if (w) score += w;
    }
    if (!score) continue;
    // 名字直接命中：模型常直接拿工具名搜，这种必须排最前
    const nameHit = Boolean(qName) && (qName === name || qName.includes(name) || name.includes(qName));
    // 长描述不该占便宜：按索引规模轻度归一
    score = score / Math.sqrt(idx.size / 12 + 1);
    if (nameHit) score += 50;
    if (idx.keys.some((k) => raw.includes(String(k).toLowerCase()))) score += 8;
    scored.push({ name, score: Math.round(score * 10) / 10, def });
  }
  scored.sort((a, b) => b.score - a.score);
  // 相对阈值：只留下和最佳命中同一量级的，避免"沾一个词"的低分噪声（local_ip / token_count）凑数
  const best = scored[0]?.score || 0;
  return scored.filter((h, i) => i === 0 || h.score >= best * 0.15).slice(0, topK);
}

/* --------------------------- 子智能体 sub_agent --------------------------- */

module.exports = { FIND_TOOL_KEYS, searchToolDefs };
