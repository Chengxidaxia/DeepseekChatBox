/* 内置工具定义（46 个 function calling schema）。
 *
 * 描述策略（v1.19.1 起）：名字本身能说明用法的，**一律不写 description**，
 * 只保留参数 schema —— 参数描述对「传对参」是必要的，工具描述只是冗余。
 * 只有名字看不出来、或有模式/开关语义的才写一句话。
 *
 * 为什么这么激进：内置工具现在**全量、固定顺序**下发（不再按 query 动态检索），
 * tools 段逐字节恒定，上游 prompt 缓存才能一直命中。实测 tools 排在 messages 之前，
 * 多一个字段、换一次顺序，后面十几万 token 的正文就全部按全价重算。
 *
 * 实现见 impl/ 目录，按领域拆分。插件工具不在这里：它们通过 list_pt / call_pt 调用。 */
'use strict';

module.exports = [
  {
    type: 'function',
    function: {
      name: 'get_balance',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_models',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'current_time',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'peak_status',
      description: '峰谷时段与下次切换时间。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'compress_history',
      description: '压缩较早上下文：只压当前选中分支，摘要成一段，返回新消息序列与节省的 token。',
      parameters: {
        type: 'object',
        properties: {
          keep_recent: { type: 'integer', description: '保留最近多少条原文，默认 6，最小 2' },
          target_tokens: { type: 'integer', description: '摘要目标 token 上限，默认 800，最大 4000' },
          style: { type: 'string', enum: ['brief', 'detailed'], description: 'brief 要点式（默认）/ detailed 保留细节' },
          instruction: { type: 'string', description: '额外要求，如「保留所有代码」' },
          model: { type: 'string', description: '用于压缩的模型，默认跟随当前模型' },
          dry_run: { type: 'boolean', description: '只估算能省多少，不真调模型' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_history',
      description: '搜索历史对话。scope=local 当前对话；global 全部（默认）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          scope: { type: 'string', enum: ['local', 'global'], description: 'local=当前对话；global=全部（默认）' },
          limit: { type: 'integer', description: '返回条数，默认 5，最大 20' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'usage_stats',
      description: '用量统计。scope=local 当前对话；global 全部（默认）。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['local', 'global'], description: 'local=当前对话；global=全部（默认）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    // meta.web 只是给前端看的标记，发请求前会被剥掉
    meta: { web: 'search' },
    type: 'function',
    function: {
      name: 'web_search',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，尽量具体，可带年份或站点名' },
          count: { type: 'integer', description: '返回条数，默认 8，最大 10' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    meta: { web: 'fetch' },
    type: 'function',
    function: {
      name: 'fetch_url',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '完整网址，必须带 http:// 或 https://' },
          max_chars: { type: 'integer', description: '正文最多返回多少字符，默认 8000，最大 40000' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
  },

  /* ---------- 小工具：纯本地、无副作用、毫秒级 ---------- */
  {
    type: 'function',
    function: {
      name: 'calculator',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: '表达式，如 (128*0.85+32)/3 或 sqrt(2)*PI' },
          precision: { type: 'integer', description: '保留小数位，默认 6' },
        },
        required: ['expression'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'hash_text',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要哈希的文本' },
          algorithm: { type: 'string', description: 'md5/sha1/sha224/sha256/sha384/sha512/sha3-*，默认 sha256' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'base64_codec',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '输入文本' },
          mode: { type: 'string', description: 'encode / decode，默认 encode' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'url_codec',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '输入文本' },
          mode: { type: 'string', description: 'encode / decode，默认 encode' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'json_format',
      parameters: {
        type: 'object',
        properties: {
          json: { type: 'string', description: 'JSON 文本' },
          indent: { type: 'integer', description: '缩进空格，默认 2' },
          path: { type: 'string', description: '可选点路径，如 data.items.0.name' },
        },
        required: ['json'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'text_stats',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要统计的文本' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'uuid_gen',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'integer', description: '生成数量，默认 1，最大 50' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'random_pick',
      parameters: {
        type: 'object',
        properties: {
          min: { type: 'integer', description: '随机整数下限（含）' },
          max: { type: 'integer', description: '随机整数上限（含）' },
          items: { type: 'array', items: { type: 'string' }, description: '候选列表，与 min/max 二选一' },
          count: { type: 'integer', description: '抽取数量，默认 1' },
          unique: { type: 'boolean', description: '不重复，默认 false' },
        },
        additionalProperties: false,
      },
    },
  },

  /* ---------- 网络小工具 ---------- */
  {
    type: 'function',
    function: {
      name: 'dns_lookup',
      parameters: {
        type: 'object',
        properties: {
          hostname: { type: 'string', description: '域名，如 www.deepseek.com' },
          family: { type: 'integer', description: '4 / 6 / 0（全部），默认 0' },
        },
        required: ['hostname'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'port_check',
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '主机名或 IP' },
          port: { type: 'integer', description: '端口 1-65535' },
          timeout_ms: { type: 'integer', description: '超时毫秒，默认 3000，最大 15000' },
        },
        required: ['host', 'port'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'http_request',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '完整 URL（仅公网 http/https）' },
          method: { type: 'string', description: 'GET/POST/PUT/DELETE/HEAD，默认 GET' },
          headers: { type: 'object', description: '请求头对象' },
          body: { type: 'string', description: '请求体文本（POST/PUT）' },
          max_chars: { type: 'integer', description: '正文最多返回字符数，默认 6000，最大 30000' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'local_ip',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },

  /* ---------- 运算小工具 ---------- */
  {
    type: 'function',
    function: {
      name: 'base_convert',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string', description: '数字文本，如 255 或 ff' },
          from: { type: 'integer', description: '源进制 2/8/10/16，默认 10' },
          to: { type: 'integer', description: '目标进制 2/8/10/16，默认 16' },
        },
        required: ['value'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'percentage',
      description: '占比 / 增长率 / 折扣 / 增减百分比。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', description: 'ratio（a 占 b）/ growth（a→b 增长率）/ discount（原价 a，b 为百分数如 75 表示 7.5 折）/ increase（a 增 b%）' },
          a: { type: 'number', description: '原价 / 原值 / 分子' },
          b: { type: 'number', description: '对比值 / 折扣 / 分母 / 百分比' },
        },
        required: ['mode', 'a', 'b'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'date_diff',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '起始日期，留空=现在' },
          to: { type: 'string', description: '结束日期，留空=现在' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'unit_convert',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'number', description: '数值' },
          from: { type: 'string', description: '源单位，如 km / C / MB' },
          to: { type: 'string', description: '目标单位，如 mile / F / GB' },
        },
        required: ['value', 'from', 'to'],
        additionalProperties: false,
      },
    },
  },

  /* ---------- 广义计算 / 文本处理小工具 ---------- */
  {
    type: 'function',
    function: {
      name: 'regex_test',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则，不含两侧 /' },
          flags: { type: 'string', description: '标志位，如 gi，默认 g' },
          text: { type: 'string', description: '待匹配文本' },
          limit: { type: 'integer', description: '最多返回条数，默认 20，最大 100' },
        },
        required: ['pattern', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'diff_text',
      parameters: {
        type: 'object',
        properties: {
          a: { type: 'string', description: '原文' },
          b: { type: 'string', description: '新文' },
          context: { type: 'boolean', description: '保留未变化行，默认 false' },
        },
        required: ['a', 'b'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'csv_json',
      description: 'CSV↔JSON 互转。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', description: 'toJson 或 toCsv' },
          text: { type: 'string', description: 'CSV 文本或 JSON 数组文本' },
          delimiter: { type: 'string', description: '分隔符，默认逗号' },
        },
        required: ['mode', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'slugify',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '输入文本' },
          separator: { type: 'string', description: '连接符，默认 -' },
          lower: { type: 'boolean', description: '转小写，默认 true' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'password_gen',
      parameters: {
        type: 'object',
        properties: {
          length: { type: 'integer', description: '长度，默认 16，最大 128' },
          upper: { type: 'boolean', description: '含大写，默认 true' },
          lower: { type: 'boolean', description: '含小写，默认 true' },
          digits: { type: 'boolean', description: '含数字，默认 true' },
          symbols: { type: 'boolean', description: '含符号，默认 true' },
          excludeAmbiguous: { type: 'boolean', description: '排除 0/O/l/1/I，默认 true' },
          count: { type: 'integer', description: '生成几个，默认 1，最大 20' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'id_validator',
      description: '校验身份证 / 邮箱 / 手机号 / IPv4 / UUID。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', description: 'idcard / email / phone / ipv4 / uuid' },
          value: { type: 'string', description: '待校验的值' },
        },
        required: ['type', 'value'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'timestamp_convert',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string', description: '时间戳或日期字符串' },
          unit: { type: 'string', description: 's / ms，默认自动判断' },
          offsetHours: { type: 'number', description: '显示时区偏移小时，默认本机' },
        },
        required: ['value'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'json_minify',
      parameters: {
        type: 'object',
        properties: {
          json: { type: 'string', description: 'JSON 文本' },
        },
        required: ['json'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'token_count',
      description: '用 DeepSeek 分词器精确统计 token（离线，不产生费用）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要计算的文本' },
          detail: { type: 'boolean', description: '返回 token id 与片段，默认 false' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'qr_text',
      description: '生成二维码 PNG；超过单张容量会自动切多张。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要编码的内容，最多 16384 字节' },
          level: { type: 'string', enum: ['L', 'M', 'Q', 'H'], description: '纠错等级，默认 M' },
          scale: { type: 'integer', description: '每模块像素，默认 8，范围 2-20' },
          ascii: { type: 'boolean', description: '同时返回终端字符画，默认 false' },
          filename: { type: 'string', description: '文件名（不含扩展名）' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stat_calc',
      description: '统计：均值 / 中位数 / 方差 / 分位数 / 异常值。',
      parameters: {
        type: 'object',
        properties: {
          numbers: { type: 'string', description: '数字列表，逗号/空格/换行分隔' },
          precision: { type: 'integer', description: '小数位，默认 4，最大 10' },
        },
        required: ['numbers'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'hex_view',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['toHex', 'fromHex'], description: 'toHex=文本转十六进制；fromHex=还原' },
          text: { type: 'string', description: '输入内容' },
          bytes_per_line: { type: 'integer', description: '每行字节，默认 16，0=不分行' },
        },
        required: ['mode', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'color_convert',
      description: '颜色格式互转与 WCAG 对比度。',
      parameters: {
        type: 'object',
        properties: {
          color: { type: 'string', description: '如 #1e90ff / rgb(30,144,255) / hsl(210,100%,56%)' },
          background: { type: 'string', description: '可选背景色，再算一次对比度' },
        },
        required: ['color'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'text_kit',
      description: '批量文本处理：去重 / 排序 / 清理 / 包装 / 拆分 / 命名风格。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['dedupe', 'sort', 'trim', 'wrap', 'split', 'case'], description: '要做的处理' },
          text: { type: 'string', description: '输入文本（按行处理）' },
          ignore_case: { type: 'boolean', description: '去重/排序忽略大小写，默认 false' },
          desc: { type: 'boolean', description: '排序倒序，默认 false' },
          numeric: { type: 'boolean', description: '排序按数值，默认 false' },
          prefix: { type: 'string', description: 'wrap 前缀' },
          suffix: { type: 'string', description: 'wrap 后缀' },
          delimiter: { type: 'string', description: 'split 分隔符，默认换行' },
          case_type: { type: 'string', enum: ['camel', 'snake', 'kebab', 'pascal', 'const', 'upper', 'lower', 'title'], description: 'case 目标风格' },
        },
        required: ['action', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'aes_crypto',
      description: 'AES 加解密（CBC/GCM/ECB），key 需 16/24/32 字节。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['encrypt', 'decrypt'], description: '加密或解密' },
          text: { type: 'string', description: '明文或密文' },
          key: { type: 'string', description: '密钥，按 key_encoding 解释' },
          mode: { type: 'string', enum: ['cbc', 'gcm', 'ecb'], description: '默认 cbc' },
          iv: { type: 'string', description: 'CBC/GCM 必填（GCM 一般 12 字节，CBC 16 字节）' },
          tag: { type: 'string', description: 'GCM 解密时的 auth tag' },
          key_encoding: { type: 'string', enum: ['utf8', 'hex', 'base64'], description: '默认 utf8' },
          iv_encoding: { type: 'string', enum: ['utf8', 'hex', 'base64'], description: '默认 utf8' },
          input_encoding: { type: 'string', enum: ['utf8', 'hex', 'base64'], description: 'decrypt 时密文编码，默认 base64' },
          output_encoding: { type: 'string', enum: ['base64', 'hex'], description: 'encrypt 输出编码，默认 base64' },
        },
        required: ['action', 'text', 'key'],
        additionalProperties: false,
      },
    },
  },

  /* ---------- 插件工具入口 ----------
   * 第三方插件的工具**不进 tools 字段**（装/卸插件会让 tools 变一次，正文缓存全废）。
   * 这里固定放两个入口，插件怎么装怎么卸，tools 始终这两个。 */
  {
    type: 'function',
    function: {
      name: 'list_pt',
      description: '列出插件工具（第三方插件的方法）与参数定义。调用前先查签名，再用 call_pt 执行。',
      parameters: {
        type: 'object',
        properties: {
          ns: { type: 'string', description: '只看某个插件命名空间' },
          q: { type: 'string', description: '按关键词过滤方法名或说明' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'call_pt',
      description: '调用插件工具。name 用 list_pt 返回的完整名（ns__方法名）。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'ns__方法名，如 myplugin__do_thing' },
          args: { type: 'object', description: '参数对象，键与 list_pt 返回的 schema 一致' },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cpl',
      description: '插件加载器本体：运行状态、hook 点与订阅者、插件日志、插件 API 目录。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'hooks', 'api', 'logs', 'plugins', 'info'], description: '默认 status' },
          id: { type: 'string', description: 'info 用：插件 id（命名空间）' },
          hook: { type: 'string', description: 'hooks 用：只看该 hook 点的订阅者' },
          q: { type: 'string', description: 'hooks/api 用：关键词过滤' },
          plugin: { type: 'string', description: 'logs 用：只看该插件' },
          level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'logs 用：级别' },
          limit: { type: 'integer', description: '条数上限（hooks 默认 40 / logs 默认 20）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'tool_doc',
      description: '查某个工具的完整说明与参数。name 为工具名；不知道名字时用 q 搜。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '工具名（插件工具用 ns__方法名）' },
          q: { type: 'string', description: 'name 不确定时按关键词搜' },
        },
        additionalProperties: false,
      },
    },
  },

  /* ---------- 需要开关的能力 ---------- */
  {
    // meta.subagent 让前端按 subAgentEnabled 过滤；云端专版整体禁用
    meta: { subagent: true },
    type: 'function',
    function: {
      name: 'sub_agent',
      description: '把独立任务交给子智能体，拿回结论。target=cloud 用官方 API；local 用本机模型。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['cloud', 'local'], description: 'cloud=官方 API；local=本机 Ollama 或 OpenAI 兼容接口' },
          action: { type: 'string', enum: ['run', 'config', 'test'], description: 'run=执行（默认）；config=读写本地配置；test=测连通性' },
          task: { type: 'string', description: '任务描述，要自包含（它看不到本会话历史）' },
          system: { type: 'string', description: '覆盖系统提示，默认沿用当前会话' },
          model: { type: 'string', description: '覆盖模型名' },
          images: { type: 'array', items: { type: 'string' }, description: '图片 URL 或 data URL' },
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: '覆盖思考强度' },
          config: { type: 'object', description: 'action=config 时要改的字段；省略则返回当前配置' },
        },
        required: ['target'],
        additionalProperties: false,
      },
    },
  },
  {
    // eval 在当前浏览器标签页执行 JS，不经过服务端；前端按 evalEnabled 开关过滤。
    meta: { browser: true },
    type: 'function',
    function: {
      name: 'eval',
      description: '【危险】在浏览器标签页执行 JS（支持顶层 await），能读本页 localStorage 与登录态。',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'JS 代码，可用 console.log，末位表达式值作为返回值' },
        },
        required: ['code'],
        additionalProperties: false,
      },
    },
  },
  {
    // meta.cmd 让前端按 cmdEnabled 开关过滤；服务端 call() 还会再校验一次
    meta: { cmd: true },
    type: 'function',
    function: {
      name: 'cmd',
      description: '【危险】执行本机 shell 命令（Windows: cmd.exe / 其他: sh -c）。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录（绝对路径），默认服务所在目录' },
          timeout_ms: { type: 'integer', description: '超时毫秒，默认 30000，最大 120000' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
];
