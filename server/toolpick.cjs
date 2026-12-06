'use strict';
/* 工具搜索引擎 —— 服务端版本，逐行移植自 public/js/tool-search.js。
 *
 * 对话循环搬到服务端后，这里是唯一真源；前端那份已删除。
 *
 * 设计（沿用原实现）：
 * 1) 每个工具在定义里带 meta.keys（检索关键词）；这里还有一份同款兜底表
 * 2) BM25 打分：词频 × 逆文档频率，长文档归一化；命中工具名权重加倍
 * 3) 中文按「连续汉字串 + 2-gram」切，英文按单词，不依赖分词器
 * 4) 结果始终带上「已在对话里调用过的工具」，保证多轮循环不断链
 *
 * 与前端版的唯一差异：allowed() 里 meta 缺失时按工具名兜底（CAPABILITY_BY_NAME）。
 * 因为 api.cjs 重建 def 时曾经丢掉 meta，历史插件工具可能长期没有 meta。
 */

// 工具名 → 强检索关键词（工具独有，命中即高相关）。通用词交给 description 的弱匹配。
const TOOL_KEYS = {
  get_balance: ['余额', '充值', '欠费', '账户余额', '还有多少钱', '账户剩余', 'balance'],
  list_models: ['模型列表', '有哪些模型', '可用模型', '模型版本', 'list models', '支持图片'],
  current_time: ['几点', '现在时间', '今天几号', '星期几', '当前日期', '时区', '现在几点'],
  peak_status: ['峰谷', '峰时', '谷时', '错峰', '高峰时段', '空闲时段', '计价时段', 'deepseek价格', '便宜时段'],
  search_history: ['历史对话', '之前聊过', '以前问过', '找对话', '搜索记录', '翻记录'],
  usage_stats: ['用量统计', '消耗token', '总共用了', '累计token', '花费统计', '这个对话用了', '本对话token', '本次对话'],
  web_search: ['搜索', '联网', '新闻', '最新消息', '查一下', '搜一下', '网上搜', '官网', '实时', '天气', 'search'],
  fetch_url: ['打开网址', '抓取网页', '读网页', '这个链接', '这个页面', 'fetch url', '读取网页'],
  calculator: ['计算', '算一下', '帮我算', '等于多少', '表达式', '加减乘除', '算账', 'calculate', '公式', '运算', '乘法', '除法'],
  hash_text: ['哈希', 'md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha3', 'sha3-256', 'sha3-512', '摘要', '校验值', '指纹', 'hash'],
  base64_codec: ['base64', '编码', '解码', 'encode', 'decode'],
  url_codec: ['url编码', 'url解码', 'encodeuri', '百分号编码', '转义url'],
  json_format: ['json格式', '格式化json', '美化json', '解析json', 'json校验'],
  text_stats: ['字数', '多少字', '字符数', '行数', '段落数', '统计文本', '统计字数'],
  uuid_gen: ['uuid', '唯一id', 'guid', '随机id', '生成标识'],
  random_pick: ['随机', '抽签', '抽取', '抽奖', '掷骰子', '随机选', 'random'],
  dns_lookup: ['dns', '解析域名', '域名解析', '域名对应ip', '查ip', 'nslookup'],
  port_check: ['端口', '端口通不通', '能否连接', '端口开放', '服务在线', 'telnet'],
  http_request: ['调接口', '发请求', 'http请求', 'get请求', 'post请求', '接口返回', '状态码'],
  local_ip: ['本机ip', '我的ip', '网卡地址', '局域网ip', 'ip地址'],
  base_convert: ['进制转换', '二进制', '十六进制', '八进制', '十进制转', 'hex', 'bin'],
  percentage: ['百分比', '打几折', '折扣', '增长率', '占比', '涨价', '降价', 'percent'],
  date_diff: ['相差多少天', '倒计时', '日期差', '过去多久', '间隔几天', '还有几天'],
  unit_convert: ['单位换算', '公里换', '英里', '公斤', '磅', '摄氏度', '华氏度', '温度换算', 'gb转mb'],
  regex_test: ['正则', 'regex', '正则表达式', '匹配提取', 'pattern'],
  diff_text: ['对比差异', '文本对比', '比较区别', '改了什么', 'diff', '逐行比较'],
  csv_json: ['csv', '表格转', '转csv', 'csv转json', '表格数据'],
  slugify: ['slug', '生成别名', '文件名', '友好url', '标题转链接'],
  password_gen: ['生成密码', '随机密码', '强密码', '密码生成器', 'password'],
  id_validator: ['验证身份证', '校验身份证', '手机号合法', '邮箱合法', '验证邮箱', 'validate'],
  timestamp_convert: ['时间戳', 'timestamp', 'unix时间', '毫秒转', '秒转日期', 'epoch'],
  json_minify: ['压缩json', 'json压缩', 'json一行', 'minify'],
  token_count: ['多少token', 'token数', '分词', 'tokenizer', '上下文长度', '计费token', 'token消耗'],
  qr_text: ['二维码', 'qrcode', 'qr code', '扫码', '生成二维码', '二维码图片'],
  stat_calc: ['统计', '平均值', '平均数', '均值', '中位数', '众数', '标准差', '方差', '分位数', '异常值', '离群值', 'statistics', 'average', 'median'],
  hex_view: ['十六进制', 'hexdump', 'hex view', '字节查看', '看字节', '十六进制查看', 'hex串', '转hex', 'xxd', '二进制查看'],
  color_convert: ['颜色转换', '色值', '颜色代码', 'rgb转', 'hsl', 'hex颜色', '对比度', 'wcag', '配色', 'color'],
  text_kit: ['去重', '排序文本', '清洗文本', '清理空行', '去空行', '加前缀', '拆列', '命名风格', '驼峰', 'snake', 'kebab', 'case转换', '整理名单'],
  aes_crypto: ['aes', '加解密', '对称加密', 'encrypt', 'decrypt', 'cbc', 'gcm', '加密参数', '解密密文', 'auth tag'],
  eval: ['浏览器', '执行js', '执行代码', '跑js', 'js脚本', 'console', '网页里执行', 'eval', 'javascript'],
  cmd: ['执行命令', 'cmd', '运行命令', '本机命令', '跑命令', 'powershell', 'shell'],
};

/* meta 缺失时的能力兜底：工具名 → 能力标记。
 * 只在 d.meta 完全没有能力字段时使用，正常情况以 meta 为准。 */
const CAPABILITY_BY_NAME = {
  web_search: 'web',
  fetch_url: 'web',
  sub_agent: 'subagent',
  eval: 'browser',
  cmd: 'cmd',
};

/** 常驻段里「高频只读」工具的固定顺序（见 chat-core.buildPayload） */
const COMPACT_STABLE_ORDER = ['get_balance', 'usage_stats', 'search_history', 'current_time', 'peak_status'];

/* 常驻工具下发时只留最短说明，省 token。
 * 只影响发给模型的 payload 副本；find_tool 的检索索引与返回读完整定义，
 * find_tool 自身的定义也保持完整（它是常驻里唯一需要完整说明的）。 */
const STABLE_COMPACT = {
  get_balance: { description: '查账户余额。无参数。', params: {} },
  usage_stats: { description: '本地用量统计：对话数、消息数、token 数。scope=local 只统计当前对话，global（默认）统计全部。', params: { scope: 'local | global' } },
  search_history: { description: '搜本地历史对话。scope=local 只搜当前对话，global（默认）搜全部。', params: { query: '关键词', scope: 'local | global' } },
  current_time: { description: '本机当前日期时间与星期。无参数。', params: {} },
  peak_status: { description: 'DeepSeek 当前是峰时还是谷时、下次切换时间。无参数。', params: {} },
};

function compactStableDef(d) {
  const c = STABLE_COMPACT[d?.function?.name];
  if (!c || !d?.function) return d;
  const src = d.function.parameters?.properties || {};
  const properties = {};
  for (const [k, v] of Object.entries(src)) properties[k] = { ...v, description: c.params[k] || v.description };
  return {
    ...d,
    function: {
      ...d.function,
      description: c.description,
      parameters: { ...(d.function.parameters || {}), properties },
    },
  };
}

/** 能力标记：优先 meta，缺失时按工具名兜底 */
function capOf(def) {
  const m = def?.meta || {};
  if (m.web || m.cmd || m.browser || m.subagent) return m;
  const c = CAPABILITY_BY_NAME[def?.function?.name];
  if (!c) return m;
  return c === 'web' ? { web: true } : { [c]: true };
}

/** 中文按 2-gram + 单字，英文/数字按单词。生成检索词数组 */
function terms(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  for (const m of s.matchAll(/[a-z][a-z0-9_+-]*/g)) if (m[0].length > 1) out.push(m[0]);
  for (const m of s.matchAll(/\d+/g)) out.push(m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length >= 2) out.push(run);
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

let indexCache = null;
function buildIndex(defs) {
  if (indexCache && indexCache.defs === defs) return indexCache;
  const docs = (defs || []).map((d) => {
    const name = d?.function?.name || '';
    const meta = d?.meta || {};
    const keys = meta.keys || TOOL_KEYS[name] || [];
    const desc = d?.function?.description || '';
    // 关键词权重高：重复 3 次；描述里的英文词也算进来
    const corpus = [...keys, ...keys, ...keys, name, desc].join(' ');
    const tf = {};
    for (const t of terms(corpus)) tf[t] = (tf[t] || 0) + 1;
    const params = d?.function?.parameters?.properties || {};
    for (const v of Object.values(params)) {
      for (const t of terms(String(v?.description || ''))) tf[t] = (tf[t] || 0) + 0.5;
    }
    return { name, def: d, tf, len: Object.values(tf).reduce((a, b) => a + b, 0) || 1 };
  });
  const df = {};
  for (const doc of docs) for (const t of Object.keys(doc.tf)) df[t] = (df[t] || 0) + 1;
  const N = docs.length || 1;
  const idf = {};
  for (const [t, n] of Object.entries(df)) idf[t] = Math.log(1 + (N - n + 0.5) / (n + 0.5));
  indexCache = { defs, docs, idf, N };
  return indexCache;
}

const K1 = 1.5, B = 0.75;

/** 检索：返回按相关度排序的 [{name,def,score}] */
function searchTools(defs, query, { topK = 8, minScore = 3 } = {}) {
  const idx = buildIndex(defs);
  const qTerms = terms(query);
  const lower = String(query || '').toLowerCase();
  if (!qTerms.length) return [];
  const avgdl = idx.docs.reduce((a, d) => a + d.len, 0) / idx.N;
  const scored = [];
  for (const doc of idx.docs) {
    // 强关键词：整词命中给大分；关键词的 2-gram 命中给中分（容忍口语变体）
    const strong = TOOL_KEYS[doc.name] || (doc.def?.meta?.keys || []);
    let strongHit = 0;
    const qChars = lower.replace(/[^\p{L}\p{N}]+/gu, '');
    for (const k of strong) {
      const kw = String(k).toLowerCase();
      if (!kw) continue;
      if (lower.includes(kw)) { strongHit += kw.length >= 4 ? 12 : 8; continue; }
      // 关键词本身是中文且较长时，用 2-gram 部分匹配（至少 2 字，避免单字噪声）
      if (/[\u4e00-\u9fff]/.test(kw) && kw.length >= 3) {
        const grams = terms(kw).filter((t) => t.length >= 2);
        const hit = grams.filter((g) => qChars.includes(g) || lower.includes(g)).length;
        if (hit >= Math.max(2, grams.length - 1)) strongHit += 5;
      }
    }
    // 弱匹配：BM25 兜底（捕捉描述里的同义表达）
    let weak = 0;
    for (const t of qTerms) {
      const tf = doc.tf[t];
      if (!tf) continue;
      const idf = idx.idf[t] ?? Math.log(1 + (idx.N - 0.5) / 1.5);
      weak += idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * doc.len / avgdl));
    }
    let score = strongHit + weak * 0.35;
    // 工具名被完整提及时强命中
    if (lower.includes(doc.name.toLowerCase())) score += 10;
    if (score > 0) scored.push({ name: doc.name, def: doc.def, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.filter((x) => x.score >= minScore).slice(0, topK);
}

/**
 * 组装本轮要下发的工具。顺序分两段，只为缓存服务：
 *
 *   段 1 常驻工具（stable）：联网搜索 / 读网页 / find_tool —— 只要开关没变就永远是这几个，
 *        顺序也固定，所以它们构成一段「雷打不动」的 tools 前缀。
 *   段 2 后加载工具（dynamic）：检索命中的、本对话用过的、find_tool 找出来的、上一轮 sticky 的，
 *        全都排在常驻工具之后；其中 sticky 保持上一轮相对顺序、新工具追加末尾，尽量少动。
 *
 * 这样模型换了问题、工具集合发生变化时，常驻段不变 → 前缀（system + 常驻 tools）照样命中缓存。
 * sticky 超上限时从尾部（最久未用、非常驻）淘汰。
 */
function pickTools(defs, query, {
  topK = 8,
  stable = [],          // 常驻工具名（顺序固定，永远排最前）
  always = [],          // 旧参数名，等同 stable
  late = [],            // 后加载工具名（find_tool 找到的）：一律排最后
  usedNames = [],       // 本对话已调用过的工具名
  sticky = [],          // 上一轮已下发的工具名（保持顺序）
  maxTools = 24,        // sticky 上限，避免越滚越多把 token 吃光
  enabled = true,       // localTools 总开关
  cmdEnabled = false,
  evalEnabled = false,
  subAgentEnabled = true,
} = {}) {
  const stableNames = [];
  for (const n of [...stable, ...always]) if (n && !stableNames.includes(n)) stableNames.push(n);
  if (!enabled && !stableNames.length) return { defs: [], names: [], stableNames: [], dynamicNames: [], hits: [] };

  const hits = enabled ? searchTools(defs, query, { topK }) : [];
  const byName = new Map((defs || []).map((d) => [d?.function?.name, d]));
  const allowed = (n) => {
    const d = byName.get(n);
    if (!d) return false;
    const cap = capOf(d);
    if (cap.cmd && !cmdEnabled) return false;
    if (cap.browser && !evalEnabled) return false;
    if (cap.subagent && !subAgentEnabled) return false;
    if (cap.web && !stableNames.includes(n)) return false;   // 联网工具只由常驻段带入
    return true;
  };

  // ---- 段 1：常驻（顺序固定，只看开关）----
  const order = [];
  for (const n of stableNames) if (allowed(n)) order.push(n);

  // ---- 段 2：后加载 ----
  const dynamic = [];
  const seen = new Set(order);
  const pushDyn = (n) => {
    if (!n || seen.has(n) || !allowed(n)) return;
    seen.add(n);
    dynamic.push(n);
  };
  // 2.1 sticky：沿用上一轮顺序（常驻的已在段 1 里，这里自动跳过）
  for (const n of sticky) pushDyn(n);
  // 2.2 本对话用过的工具必须保留，否则 messages 里的 tool_calls 与 tools 不匹配
  for (const n of usedNames) pushDyn(n);
  // 2.3 本轮检索命中的
  for (const h of hits) pushDyn(h.name);
  // 2.4 find_tool 找出来的：一定排最后（每轮可能完全不同，放前面会把整段前缀打散）
  for (const n of late) pushDyn(n);

  // 超上限时淘汰，但**不能动上一轮已下发 / 本对话用过的**：
  // 它们一旦被踢，下一轮又会因为顺序变化重新插回来，tools 来回抖，缓存全废。
  // 淘汰顺序：本轮只看了一眼的检索结果 → 用得最久的普通动态工具；sticky 视为不可动。
  const keepSticky = new Set(sticky);
  const keepUsed = new Set(usedNames);
  const dropAt = (pred) => {
    for (let i = dynamic.length - 1; i >= 0; i--) {
      if (pred(dynamic[i])) { dynamic.splice(i, 1); return true; }
    }
    return false;
  };
  while (order.length + dynamic.length > maxTools && dynamic.length) {
    if (dropAt((n) => !keepSticky.has(n) && !keepUsed.has(n))) continue;
    if (dropAt((n) => !keepSticky.has(n))) continue;
    // 硬上限：上一轮下发过的也必须让位，从顺序最早（最久未用）的那个开始删
    const victim = dynamic.find((n) => keepSticky.has(n));
    if (!victim) break;
    dynamic.splice(dynamic.indexOf(victim), 1);
    keepSticky.delete(victim);
  }

  const names = [...order, ...dynamic];
  const out = [];
  for (const n of names) {
    const d = byName.get(n);
    if (!d) continue;
    const clean = { ...d };
    delete clean.meta;
    // 常驻段用精简说明（find_tool 自己不精简，它要告诉模型怎么搜工具）
    out.push(order.includes(n) ? compactStableDef(clean) : clean);
  }
  return {
    defs: out,
    names,
    stableNames: order,
    dynamicNames: dynamic,
    hits: hits.map((h) => ({ name: h.name, score: Number(h.score.toFixed(2)) })),
  };
}

module.exports = { TOOL_KEYS, CAPABILITY_BY_NAME, COMPACT_STABLE_ORDER, terms, searchTools, pickTools, capOf };
