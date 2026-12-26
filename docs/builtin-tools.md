# 内置工具清单

> v1.19.1 内置 **47 个工具**，全部由内置插件 `cdcptools` 注册（命名空间 `cdcptools`），
> 模型侧仍然是裸名调用（`current_time` 等），与历史行为完全兼容。
> 本页由 `scripts/gen-docs.mjs` 从 `server/cpl/builtin/tools/defs.cjs` 生成。

| 工具 | 说明 |
| --- | --- |
| `get_balance` | 无参数 |
| `list_models` | 无参数 |
| `current_time` | 无参数 |
| `peak_status` | 峰谷时段与下次切换时间。 |
| `compress_history` | 压缩较早上下文：只处理当前选中分支，摘要成一段，返回新消息序列与节省的 token。 |
| `search_history` | 搜索历史对话。scope=local 当前对话；global 全部（默认）。 |
| `usage_stats` | 用量统计。scope=local 当前对话；global 全部（默认）。 |
| `web_search` | `query, count?` |
| `fetch_url` | `url, max_chars?` |
| `calculator` | `expression, precision?` |
| `hash_text` | `text, algorithm?` |
| `base64_codec` | `text, mode?` |
| `url_codec` | `text, mode?` |
| `json_format` | `json, indent?, path?` |
| `text_stats` | `text` |
| `uuid_gen` | `count?` |
| `random_pick` | `min?, max?, items?, count?, unique?` |
| `dns_lookup` | `hostname, family?` |
| `port_check` | `host, port, timeout_ms?` |
| `http_request` | `url, method?, headers?, body?, max_chars?` |
| `local_ip` | 无参数 |
| `base_convert` | `value, from?, to?` |
| `percentage` | 占比 / 增长率 / 折扣 / 增减百分比。 |
| `date_diff` | `from?, to?` |
| `unit_convert` | `value, from, to` |
| `regex_test` | `pattern, flags?, text, limit?` |
| `diff_text` | `a, b, context?` |
| `csv_json` | CSV↔JSON 互转。 |
| `slugify` | `text, separator?, lower?` |
| `password_gen` | `length?, upper?, lower?, digits?, symbols?, excludeAmbiguous?, count?` |
| `id_validator` | 校验身份证 / 邮箱 / 手机号 / IPv4 / UUID。 |
| `timestamp_convert` | `value, unit?, offsetHours?` |
| `json_minify` | `json` |
| `token_count` | 用 DeepSeek 分词器精确统计 token（离线，不产生费用）。 |
| `qr_text` | 生成二维码 PNG；超过单张容量会自动切多张。 |
| `stat_calc` | 统计：均值 / 中位数 / 方差 / 分位数 / 异常值。 |
| `hex_view` | `mode, text, bytes_per_line?` |
| `color_convert` | 颜色格式互转与 WCAG 对比度。 |
| `text_kit` | 批量文本处理：去重 / 排序 / 清理 / 包装 / 拆分 / 命名风格。 |
| `aes_crypto` | AES 加解密（CBC/GCM/ECB），key 需 16/24/32 字节。 |
| `list_pt` | 列出插件工具（第三方插件的方法）与参数定义。调用前先查签名，再用 call_pt 执行。 |
| `call_pt` | 调用插件工具。name 用 list_pt 返回的完整名（ns__方法名）。 |
| `cpl` | 插件加载器本体：运行状态、hook 点与订阅者、插件日志、插件 API 目录。 |
| `tool_doc` | 查某个工具的完整说明与参数。name 为工具名；不知道名字时用 q 搜。 |
| `sub_agent` | 把独立任务交给子智能体，拿回结论。target=cloud 用官方 API；local 用本机模型。 |
| `eval` | 【危险】在浏览器标签页执行 JS（支持顶层 await），能读本页 localStorage 与登录态。 |
| `cmd` | 【危险】执行本机 shell 命令（Windows: cmd.exe / 其他: sh -c）。 |
