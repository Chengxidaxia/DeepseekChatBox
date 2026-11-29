/*
 * Lua / Ruby 插件运行时
 *
 * 和 py 一样是「一个插件一个长驻子进程 + JSON-Lines 双工」，库名统一叫 cdcp：
 *   Lua : local cdcp = require('cdcp')
 *   Ruby: require 'cdcp' → Cdcp.hook / Cdcp.tool / Cdcp.api_route
 *
 * 单线程语言没法像 py 那样开读线程，所以宿主调用（cdcp.kv.get 等）走
 * 「发 rpc → 就地读 stdin 直到等到自己的 rpc-res」的泵模型，别的消息先入队。
 * 宿主在等一个 hook 的返回值期间不会再发新请求，所以不会互相卡死。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

/* ------------------------------ Lua 运行时 ------------------------------ */

const LUA_JSON = `-- cdcp.json —— 够用的 JSON 编解码（不引第三方库）
local json = {}
local concat = table.concat
local sub = string.sub

local ESC = { ['"'] = '\\\\"', ['\\\\'] = '\\\\\\\\', ['\\n'] = '\\\\n', ['\\r'] = '\\\\r', ['\\t'] = '\\\\t', ['\\b'] = '\\\\b', ['\\f'] = '\\\\f' }

local function esc(s)
  return '"' .. s:gsub('[%c"\\\\]', function(c)
    return ESC[c] or string.format('\\\\u%04x', c:byte())
  end) .. '"'
end

local function isArray(t)
  if t.__jsonarray then return true end
  local n = 0
  for k in pairs(t) do
    if type(k) ~= 'number' then return false end
    n = n + 1
  end
  if n == 0 then return false end
  for i = 1, n do if t[i] == nil then return false end end
  return true
end

function json.encode(v)
  local t = type(v)
  if v == nil then return 'null' end
  if t == 'boolean' then return v and 'true' or 'false' end
  if t == 'number' then
    if v ~= v or v == math.huge or v == -math.huge then return 'null' end
    if math.type(v) == 'integer' then return string.format('%d', v) end
    return string.format('%.14g', v)
  end
  if t == 'string' then return esc(v) end
  if t == 'table' then
    if isArray(v) then
      local out = {}
      local n = v.__jsonarray and #v or #v
      for i = 1, n do out[i] = json.encode(v[i]) end
      return '[' .. concat(out, ',') .. ']'
    end
    local out = {}
    for k, val in pairs(v) do
      if type(k) == 'string' and val ~= nil then
        out[#out + 1] = esc(k) .. ':' .. json.encode(val)
      end
    end
    return '{' .. concat(out, ',') .. '}'
  end
  return esc(tostring(v))
end

local function skip(s, i)
  while true do
    local c = sub(s, i, i)
    if c == ' ' or c == '\\n' or c == '\\r' or c == '\\t' then i = i + 1 else return i end
  end
end

local parseValue

local function parseString(s, i)
  i = i + 1
  local buf = {}
  while true do
    local c = sub(s, i, i)
    if c == '' then error('字符串未闭合') end
    if c == '"' then return concat(buf), i + 1 end
    if c == '\\\\' then
      local e = sub(s, i + 1, i + 1)
      local map = { n = '\\n', t = '\\t', r = '\\r', b = '\\b', f = '\\f', ['/'] = '/', ['"'] = '"', ['\\\\'] = '\\\\' }
      if e == 'u' then
        local cp = tonumber(sub(s, i + 2, i + 5), 16) or 63
        i = i + 6
        if cp >= 0xD800 and cp <= 0xDBFF and sub(s, i, i + 1) == '\\\\u' then
          local lo = tonumber(sub(s, i + 2, i + 5), 16) or 0
          if lo >= 0xDC00 and lo <= 0xDFFF then
            cp = 0x10000 + (cp - 0xD800) * 0x400 + (lo - 0xDC00)
            i = i + 6
          end
        end
        buf[#buf + 1] = utf8.char(cp)
      else
        buf[#buf + 1] = map[e] or e
        i = i + 2
      end
    else
      local j = i
      while true do
        local ch = sub(s, j, j)
        if ch == '' or ch == '"' or ch == '\\\\' then break end
        j = j + 1
      end
      buf[#buf + 1] = sub(s, i, j - 1)
      i = j
    end
  end
end

parseValue = function(s, i)
  i = skip(s, i)
  local c = sub(s, i, i)
  if c == '{' then
    local obj = {}
    i = skip(s, i + 1)
    if sub(s, i, i) == '}' then return obj, i + 1 end
    while true do
      i = skip(s, i)
      local k
      k, i = parseString(s, i)
      i = skip(s, i) + 1 -- 跳过冒号
      local v
      v, i = parseValue(s, i)
      obj[k] = v
      i = skip(s, i)
      local ch = sub(s, i, i)
      i = i + 1
      if ch == '}' then return obj, i end
    end
  elseif c == '[' then
    local arr = setmetatable({}, { __jsonarray = true })
    i = skip(s, i + 1)
    if sub(s, i, i) == ']' then return arr, i + 1 end
    while true do
      local v
      v, i = parseValue(s, i)
      arr[#arr + 1] = v
      i = skip(s, i)
      local ch = sub(s, i, i)
      i = i + 1
      if ch == ']' then return arr, i end
    end
  elseif c == '"' then
    return parseString(s, i)
  elseif c == 't' then return true, i + 4
  elseif c == 'f' then return false, i + 5
  elseif c == 'n' then return nil, i + 4
  else
    local j = i
    while true do
      local ch = sub(s, j, j)
      if ch == '' or ch == ',' or ch == '}' or ch == ']' or ch == ' ' or ch == '\\n' or ch == '\\r' or ch == '\\t' then break end
      j = j + 1
    end
    return tonumber(sub(s, i, j - 1)), j
  end
end

function json.decode(s)
  return (parseValue(s, 1))
end

return json
`;

const LUA_CDCP = `-- cdcp —— DeepSeek ChatBox 插件运行时（Lua）
-- 用法：
--   local cdcp = require('cdcp')
--   cdcp.hook('message.before_send', function(ctx) return { content = '[' .. tostring(ctx.content) .. ']' } end)
--   cdcp.tool('lua_ping', '说明', function(args) return { ok = true, text = 'pong' } end)
--   cdcp.run()
local json = require('cdcp.json')

local M = {}
M.PROTOCOL = 'cdcp-lua-1'
M.plugin = {}

local hooks, tools, apis, uis = {}, {}, {}, {}
local seq = 0
local inbox = {}

M._hooks, M._tools, M._apis, M._ui = hooks, tools, apis, uis

local function send(obj)
  io.stdout:write(json.encode(obj), '\\n')
  io.stdout:flush()
end
M._send = send

local function readLine()
  return io.stdin:read('l')
end

-- 发一个宿主调用并等回包；期间读到的其它消息先塞进 inbox
function M._wait(id)
  while true do
    local line = readLine()
    if not line then error('宿主连接已断开') end
    local ok, msg = pcall(json.decode, line)
    if ok and type(msg) == 'table' then
      if msg.t == 'rpc-res' and msg.id == id then
        if msg.ok then return msg.value end
        error(tostring(msg.error or '宿主调用失败'))
      elseif msg.t ~= 'rpc-res' then
        inbox[#inbox + 1] = msg
      end
    end
  end
end

function M.take_message()
  if #inbox == 0 then return nil end
  return table.remove(inbox, 1)
end

function M.call(method, ...)
  seq = seq + 1
  local id = seq
  send({ t = 'rpc', id = id, method = method, args = { n = select('#', ...), ... } })
  return M._wait(id)
end

function M.get(dotted, dflt)
  local v = M.call('__get', dotted)
  if v == nil then return dflt end
  return v
end

function M.assert_version(check)
  if not M.call('__require', check) then
    error('版本条件不满足：' .. tostring(check))
  end
  return true
end

-- 注册
function M.hook(name, fn, opts)
  opts = opts or {}
  hooks[#hooks + 1] = { hook = name, id = opts.id or name, before = opts.before, after = opts.after, fn = fn }
  return fn
end

function M.tool(a, b, c)
  local spec = {}
  if type(a) == 'table' then
    spec = a
  else
    spec.name = a
    if type(b) == 'function' then
      spec.fn = b
    else
      spec.description = b
      spec.fn = c
    end
  end
  if not spec.name then error('cdcp.tool 需要 name') end
  tools[#tools + 1] = spec
  return spec.fn
end

function M.api_route(id, fn, description)
  apis[#apis + 1] = { id = id, fn = fn, description = description or '' }
  return fn
end

function M.ui(slot, id, opts)
  local item = opts or {}
  item.slot = slot
  item.id = id
  uis[#uis + 1] = item
  return item
end

function M.run() M._ran = true end

-- 日志
local function logf(level)
  return function(...)
    local parts = {}
    for i = 1, select('#', ...) do parts[i] = tostring((select(i, ...))) end
    send({ t = 'log', level = level, text = table.concat(parts, ' ') })
  end
end
M.log = { info = logf('info'), warn = logf('warn'), error = logf('error'), debug = logf('debug') }

-- 能力命名空间：cdcp.kv.get('k') → 宿主 kv.get
local nsCache = {}
local function ns(name)
  if nsCache[name] then return nsCache[name] end
  nsCache[name] = setmetatable({}, {
    __index = function(_, key)
      if key == 'namespace' then return name end
      return function(...) return M.call(name .. '.' .. key, ...) end
    end,
  })
  return nsCache[name]
end
M.ns = ns

for _, name in ipairs({
  'kv', 'config', 'net', 'fs', 'util', 'ai', 'ctx', 'store', 'messages', 'convs',
  'groups', 'cache', 'platform', 'tools', 'hooks', 'events', 'cpl', 'plugin', 'os',
  'chat', 'runs', 'tokens', 'prompts', 'models', 'plugins', 'settings', 'attachments', 'backup', 'schedule',
}) do
  M[name] = ns(name)
end

return M
`;

const LUA_RUNNER = `-- runner.lua —— 宿主拉起插件时执行的入口，别手改
local dir = os.getenv('CDCP_DIR') or '.'
package.path = dir .. '/?.lua;' .. dir .. '/?/init.lua;' .. package.path

local json = require('cdcp.json')
local cdcp = require('cdcp')

local function clean_hooks()
  local out = {}
  for _, h in ipairs(cdcp._hooks) do
    out[#out + 1] = { hook = h.hook, id = h.id, before = h.before, after = h.after }
  end
  return out
end

local function clean_tools()
  local out = {}
  for _, t in ipairs(cdcp._tools) do
    out[#out + 1] = { name = t.name, description = t.description or '', parameters = t.parameters }
  end
  return out
end

local function clean_apis()
  local out = {}
  for _, a in ipairs(cdcp._apis) do
    out[#out + 1] = { id = a.id, description = a.description or '' }
  end
  return out
end

local first = io.stdin:read('l')
if not first then os.exit(0) end
local okInit, init = pcall(json.decode, first)
if not okInit or type(init) ~= 'table' then
  cdcp._send({ t = 'error', error = 'init 消息不是合法 JSON' })
  os.exit(1)
end
cdcp.plugin = init.plugin or {}

for i = 1, #arg do
  local file = arg[i]
  local chunk, err = loadfile(file)
  if not chunk then
    cdcp._send({ t = 'error', error = '加载失败 ' .. tostring(file) .. '：' .. tostring(err) })
    os.exit(1)
  end
  local ok, e = pcall(chunk)
  if not ok then
    cdcp._send({ t = 'error', error = '脚本执行失败 ' .. tostring(file) .. '：' .. tostring(e) })
    os.exit(1)
  end
end

cdcp._send({ t = 'ready', hooks = clean_hooks(), tools = clean_tools(), apis = clean_apis(), ui = cdcp._ui })

local function find(list, field, name)
  for _, item in ipairs(list) do
    if item[field] == name then return item end
  end
  return nil
end

while true do
  local line = cdcp.take_message()
  if not line then line = io.stdin:read('l') end
  if not line then break end
  local okMsg, msg = pcall(json.decode, line)
  if okMsg and type(msg) == 'table' then
    if msg.t == 'shutdown' then break end
    if msg.t == 'hook' or msg.t == 'tool' or msg.t == 'api' then
      local fn, target
      if msg.t == 'hook' then
        target = find(cdcp._hooks, 'id', msg.name) or find(cdcp._hooks, 'hook', msg.hook)
        fn = target and target.fn
      elseif msg.t == 'tool' then
        target = find(cdcp._tools, 'name', msg.name)
        fn = target and target.fn
      else
        target = find(cdcp._apis, 'id', msg.name)
        fn = target and target.fn
      end
      local resp = { t = 'done', id = msg.id, ok = false }
      if not fn then
        resp.error = '没有注册对应的 ' .. tostring(msg.t) .. '：' .. tostring(msg.name)
      else
        local okc, res
        if msg.t == 'hook' then
          okc, res = pcall(fn, msg.ctx or {})
        elseif msg.t == 'tool' then
          okc, res = pcall(fn, msg.args or {})
        else
          okc, res = pcall(fn, table.unpack(msg.args or {}))
        end
        if okc then
          resp.ok = true
          resp.result = res
        else
          resp.error = tostring(res)
        end
      end
      cdcp._send(resp)
    end
  end
end
`;

/* ----------------------------- Ruby 运行时 ----------------------------- */

const RUBY_CDCP = `# cdcp —— DeepSeek ChatBox 插件运行时（Ruby）
# 用法：
#   require 'cdcp'
#   Cdcp.hook('message.before_send') { |ctx| { content: "[rb] #{ctx['content']}" } }
#   Cdcp.tool('rb_ping', '说明') { |args| { ok: true, text: 'pong' } }
#   Cdcp.run
require 'json'

module Cdcp
  PROTOCOL = 'cdcp-ruby-1'
  @hooks = []
  @tools = []
  @apis = []
  @ui = []
  @seq = 0
  @inbox = []
  @plugin = {}

  # 注册表快照。runner 要用它，不能用 Cdcp.hooks —— 那是能力命名空间（cdcp.hooks.register）。
  def self.registered
    { hooks: @hooks, tools: @tools, apis: @apis, ui: @ui }
  end

  class << self
    attr_accessor :plugin
    attr_reader :hooks, :tools, :apis, :ui
  end

  def self.send_msg(obj)
    $stdout.write(JSON.generate(obj) + "\\n")
    $stdout.flush
  end

  def self.wait_for(id)
    loop do
      line = $stdin.gets
      raise '宿主连接已断开' if line.nil?
      begin
        msg = JSON.parse(line)
      rescue StandardError
        next
      end
      next unless msg.is_a?(Hash)
      if msg['t'] == 'rpc-res' && msg['id'] == id
        raise(msg['error'] || '宿主调用失败') unless msg['ok']
        return msg['value']
      elsif msg['t'] != 'rpc-res'
        @inbox << msg
      end
    end
  end

  def self.take_message
    @inbox.shift
  end

  def self.call(method, *args)
    @seq += 1
    id = @seq
    send_msg({ t: 'rpc', id: id, method: method.to_s, args: args })
    wait_for(id)
  end

  def self.get(dotted, default = nil)
    v = call('__get', dotted)
    v.nil? ? default : v
  end

  def self.assert_version!(check)
    raise "版本条件不满足：#{check}" unless call('__require', check)
    true
  end

  def self.hook(name, opts = {}, &blk)
    @hooks << { hook: name, id: (opts[:id] || name), before: opts[:before], after: opts[:after], fn: blk }
    blk
  end

  def self.tool(name, description = '', &blk)
    if name.is_a?(Hash)
      spec = { name: name[:name], description: name[:description] || '', parameters: name[:parameters], fn: name[:fn] || blk }
    else
      spec = { name: name, description: description, parameters: nil, fn: blk }
    end
    raise 'cdcp.tool 需要处理块' if spec[:fn].nil?
    @tools << spec
    spec[:fn]
  end

  def self.api_route(id, description = '', &blk)
    @apis << { id: id, description: description, fn: blk }
    blk
  end

  def self.ui(slot, id, opts = {})
    item = { slot: slot, id: id }.merge(opts)
    @ui << item
    item
  end

  def self.run
    @ran = true
  end

  def self.log
    LogProxy.new
  end

  class LogProxy
    %w[info warn error debug].each do |level|
      define_method(level) do |*args|
        Cdcp.send_msg({ t: 'log', level: level, text: args.map(&:to_s).join(' ') })
      end
    end
  end

  # 能力命名空间：Cdcp.kv.get('k') → 宿主 kv.get
  class Ns
    def initialize(name)
      @name = name
    end

    def method_missing(key, *args)
      return @name if key == :namespace
      Cdcp.call("#{@name}.#{key}", *args)
    end

    def respond_to_missing?(_key, _priv = false)
      true
    end
  end

  NAMESPACES = %w[kv config net fs util ai ctx store messages convs groups cache platform tools hooks events cpl plugin os chat runs tokens prompts models plugins settings attachments backup schedule].freeze

  def self.ns(name)
    @ns_cache ||= {}
    @ns_cache[name.to_s] ||= Ns.new(name.to_s)
  end

  NAMESPACES.each do |name|
    define_singleton_method(name) { ns(name) }
  end
end
`;

const RUBY_RUNNER = `# runner.rb —— 宿主拉起插件时执行的入口，别手改
$stdout.sync = true
$stderr.sync = true
dir = ENV['CDCP_DIR'] || '.'
$LOAD_PATH.unshift(dir) unless $LOAD_PATH.include?(dir)

require 'json'
require 'cdcp'

first = $stdin.gets
exit(0) if first.nil?
begin
  init = JSON.parse(first)
rescue StandardError => e
  Cdcp.send_msg({ t: 'error', error: "init 消息不是合法 JSON：#{e.message}" })
  exit(1)
end
Cdcp.plugin = init['plugin'] || {}

ARGV.each do |file|
  begin
    load File.expand_path(file)
  rescue Exception => e # rubocop:disable Lint/RescueException
    Cdcp.send_msg({ t: 'error', error: "脚本执行失败 #{file}：#{e.class}: #{e.message}", trace: e.backtrace&.first(8)&.join("\\n") })
    exit(1)
  end
end

reg = Cdcp.registered
Cdcp.send_msg({
  t: 'ready',
  hooks: reg[:hooks].map { |h| { hook: h[:hook], id: h[:id], before: h[:before], after: h[:after] } },
  tools: reg[:tools].map { |t| { name: t[:name], description: t[:description] || '', parameters: t[:parameters] } },
  apis: reg[:apis].map { |a| { id: a[:id], description: a[:description] || '' } },
  ui: reg[:ui],
})

loop do
  line = Cdcp.take_message ? JSON.generate(Cdcp.take_message) : $stdin.gets
  break if line.nil?
  begin
    msg = JSON.parse(line)
  rescue StandardError
    next
  end
  next unless msg.is_a?(Hash)
  break if msg['t'] == 'shutdown'
  next unless %w[hook tool api].include?(msg['t'])

  target = nil
  fn = nil
  case msg['t']
  when 'hook'
    target = reg[:hooks].find { |h| h[:id] == msg['name'] } || reg[:hooks].find { |h| h[:hook] == msg['hook'] }
    fn = target && target[:fn]
  when 'tool'
    target = reg[:tools].find { |t| t[:name] == msg['name'] }
    fn = target && target[:fn]
  else
    target = reg[:apis].find { |a| a[:id] == msg['name'] }
    fn = target && target[:fn]
  end

  resp = { t: 'done', id: msg['id'], ok: false }
  if fn.nil?
    resp[:error] = "没有注册对应的 #{msg['t']}：#{msg['name']}"
  else
    begin
      case msg['t']
      when 'hook' then resp[:result] = fn.call(msg['ctx'] || {})
      when 'tool' then resp[:result] = fn.call(msg['args'] || {})
      else resp[:result] = fn.call(*(msg['args'] || []))
      end
      resp[:ok] = true
    rescue Exception => e # rubocop:disable Lint/RescueException
      resp[:error] = "#{e.class}: #{e.message}"
      resp[:trace] = e.backtrace&.first(8)&.join("\\n")
    end
  end
  Cdcp.send_msg(resp)
end
`;

/* ------------------------------ 语言定义 ------------------------------ */

const LANGS = {
  lua: {
    id: 'lua',
    label: 'Lua',
    ext: '.lua',
    candidates: ['lua', 'lua5.4', 'lua54', 'lua5.3', 'luajit'],
    probeArgs: ['-e', 'print(_VERSION)'],
    versionRe: /Lua\s+([\d.]+)/i,
    files: { 'cdcp.lua': LUA_CDCP, 'cdcp/json.lua': LUA_JSON, 'runner.lua': LUA_RUNNER },
    runner: 'runner.lua',
    entry: 'cdcp.lua',
    pathEnv: (dir, pluginScripts) => [
      path.join(dir, '?.lua'),
      path.join(dir, '?', 'init.lua'),
      path.join(pluginScripts, '?.lua'),
      path.join(pluginScripts, '?', 'init.lua'),
      '',
    ].join(';'),
  },
  ruby: {
    id: 'ruby',
    label: 'Ruby',
    ext: '.rb',
    candidates: ['ruby'],
    probeArgs: ['-e', 'print RUBY_VERSION'],
    versionRe: /^(\d+\.\d+\.\d+)/,
    files: { 'cdcp.rb': RUBY_CDCP, 'runner.rb': RUBY_RUNNER },
    runner: 'runner.rb',
    entry: 'cdcp.rb',
    pathEnv: null,
  },
};

const RUNTIME_REV = '3';

/** 运行时落到 <dataDir>/cpl/langs/<lang>/，内容指纹没变就不动盘 */
function ensureLangRuntime(dataDir, lang) {
  const spec = LANGS[lang];
  if (!spec) throw new Error(`未知脚本语言：${lang}`);
  const dir = path.join(dataDir, 'cpl', 'langs', lang);
  const stamp = path.join(dir, 'VERSION');
  const fingerprint = `${RUNTIME_REV}-${lang}|` + Object.entries(spec.files)
    .map(([rel, src]) => rel + ':' + src.length).sort().join(',');
  let now = '';
  try { now = fs.readFileSync(stamp, 'utf8').trim(); } catch { /* 首次 */ }
  if (now !== fingerprint) {
    /* 不先 rm 整个目录：解释器进程可能还占用着旧文件（Windows 上是 EBUSY），
     * 直接覆盖写即可，旧版本多出来的文件不会被 require 到。 */
    for (const [rel, src] of Object.entries(spec.files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, src, 'utf8');
    }
    fs.writeFileSync(stamp, fingerprint, 'utf8');
  }
  return { dir, runner: path.join(dir, spec.runner) };
}

/** 把命令名解析成真实可执行文件路径（拿不到就用原命令名） */
function resolveExe(cmd) {
  if (!cmd) return '';
  if (/[\\/]/.test(cmd)) return cmd;
  const tool = process.platform === 'win32' ? 'where' : 'which';
  try {
    const r = spawnSync(tool, [cmd], { timeout: 4000, windowsHide: true, encoding: 'utf8' });
    const first = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first) return first;
  } catch { /* ignore */ }
  return cmd;
}

/** 探测某种语言的解释器；bin 为空则按候选命令逐个试 */
function probeLang(lang, bin) {
  const spec = LANGS[lang];
  if (!spec) return { ok: false, lang, error: '未知语言：' + lang };
  const tryOne = (cmd) => {
    let r;
    try {
      r = spawnSync(cmd, spec.probeArgs, { timeout: 8000, windowsHide: true, encoding: 'utf8' });
    } catch (e) {
      return { ok: false, lang, bin: cmd, path: '', version: '', error: e.message };
    }
    if (r.error) return { ok: false, lang, bin: cmd, path: '', version: '', error: r.error.message };
    if (r.status !== 0) {
      return {
        ok: false, lang, bin: cmd, path: '', version: '',
        error: String(r.stderr || `退出码 ${r.status}`).trim().slice(0, 300),
      };
    }
    const text = String(r.stdout || '') + String(r.stderr || '');
    const m = text.match(spec.versionRe);
    const ver = m ? m[1] : '';
    return {
      ok: Boolean(ver),
      lang,
      bin: cmd,
      path: resolveExe(cmd),
      version: ver,
      error: ver ? undefined : '无法解析版本输出：' + text.trim().slice(0, 120),
    };
  };

  const s = String(bin || '').trim();
  if (s) {
    if (/[\\/]/.test(s) && !fs.existsSync(s)) {
      return { ok: false, lang, bin: s, path: '', version: '', error: '文件不存在：' + s };
    }
    return tryOne(s);
  }
  for (const c of spec.candidates) {
    const r = tryOne(c);
    if (r.ok) return r;
  }
  return {
    ok: false, lang, bin: '', path: '', version: '',
    error: `没有找到可用的 ${spec.label}（试过：${spec.candidates.join(', ')}）`,
  };
}

/** 列出本机可用的解释器（并发探测，结果缓存 60s） */
const langListCache = new Map();
function listLangs(lang) {
  const spec = LANGS[lang];
  if (!spec) return Promise.resolve({ ok: false, items: [], error: '未知语言：' + lang });
  const hit = langListCache.get(lang);
  if (hit && Date.now() - hit.at < 60000) return Promise.resolve(hit.value);

  const seen = new Set();
  const out = [];
  const add = (bin) => {
    if (!bin) return;
    if (/[\\/]/.test(bin)) {
      if (!fs.existsSync(bin)) return;
      const key = bin.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
    }
    out.push(bin);
  };
  for (const c of spec.candidates) add(c);

  // 常见安装目录（仅 Windows）
  if (process.platform === 'win32' && spec.id === 'lua') {
    for (const d of ['K', 'C', 'D', 'E']) {
      for (const sub of ['lua\\bin\\lua.exe', 'lua54\\lua.exe', 'Lua\\lua.exe', 'Programs\\lua\\bin\\lua.exe']) {
        add(`${d}:\\${sub}`);
      }
    }
  }
  if (process.platform === 'win32' && spec.id === 'ruby') {
    for (const d of ['K', 'C', 'D', 'E']) {
      add(`${d}:\\ruby\\bin\\ruby.exe`);
      add(`${d}:\\Ruby33-x64\\bin\\ruby.exe`);
      add(`${d}:\\Ruby34-x64\\bin\\ruby.exe`);
    }
    add(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Ruby33-x64', 'bin', 'ruby.exe'));
  }

  const run = (bin) => new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, spec.probeArgs, { windowsHide: true, timeout: 8000 });
    } catch { return resolve(null); }
    let text = '';
    child.stdout.on('data', (d) => { text += d.toString('utf8'); });
    child.stderr.on('data', (d) => { text += d.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const m = text.match(spec.versionRe);
      if (!m) return resolve(null);
      resolve({ path: resolveExe(bin), version: m[1], bin });
    });
  });

  return Promise.all([...new Set(out)].map(run)).then((rows) => {
    const byPath = new Map();
    for (const r of rows) {
      if (!r) continue;
      const key = String(r.path).toLowerCase();
      if (!byPath.has(key)) byPath.set(key, r);
    }
    const items = [...byPath.values()].sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
    const value = items.length ? { ok: true, items } : { ok: false, items: [], error: `没有扫到可用的 ${spec.label}` };
    langListCache.set(lang, { at: Date.now(), value });
    return value;
  });
}

/* ------------------------------ LangWorker ------------------------------ */

const DEFAULT_TIMEOUT = 30000;
const RPC_TIMEOUT = 60000;
const MAX_LINE = 8 * 1024 * 1024;

class LangWorker {
  /**
   * @param {{lang:'lua'|'ruby', bin:string, dataDir:string, pluginDir:string, scripts:string[],
   *          meta:object, callBridge:Function, log:Function, timeout?:number}} opt
   */
  constructor(opt) {
    this.lang = opt.lang;
    this.spec = LANGS[this.lang];
    this.bin = opt.bin;
    this.pluginDir = opt.pluginDir;
    this.scripts = (opt.scripts || []).map((s) => path.resolve(opt.pluginDir, s));
    this.meta = opt.meta || {};
    this.callBridge = opt.callBridge;
    this.log = opt.log || (() => {});
    this.timeout = opt.timeout || DEFAULT_TIMEOUT;
    this.rt = ensureLangRuntime(opt.dataDir, this.lang);
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.ready = null;
    this.readyInfo = null;
    this.exited = false;
    this.stderr = '';
    this._buf = '';
  }

  get label() { return this.spec.label; }

  start() {
    const env = { ...process.env, CDCP_DIR: this.rt.dir };
    if (this.lang === 'lua') {
      env.LUA_PATH = this.spec.pathEnv(this.rt.dir, path.join(this.pluginDir, 'scripts'));
    } else if (this.lang === 'ruby') {
      const sep = process.platform === 'win32' ? ';' : ':';
      env.RUBYLIB = [this.rt.dir, path.join(this.pluginDir, 'scripts'), process.env.RUBYLIB || ''].filter(Boolean).join(sep);
    }

    this.child = spawn(this.bin, [this.rt.runner, ...this.scripts], {
      cwd: this.rt.dir,
      windowsHide: true,
      env,
    });

    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
      this._readyTimer = setTimeout(() => reject(new Error(`${this.label} 初始化超时（>${this.timeout}ms）`)), this.timeout);
    });
    this.ready.catch(() => {});

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this._onData(d));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-8000);
      for (const line of String(d).split(/\r?\n/)) {
        if (line.trim()) this.log('warn', `[${this.lang}] ` + line.slice(0, 500));
      }
    });
    this.child.on('error', (e) => {
      this.exited = true;
      this._failAll(`${this.label} 进程启动失败：` + e.message);
      clearTimeout(this._readyTimer);
      this._readyReject?.(new Error(e.message));
    });
    this.child.on('close', (code) => {
      this.exited = true;
      const tail = this.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
      this._failAll(`${this.label} 进程已退出（code ${code}）${tail ? '：' + tail : ''}`);
      clearTimeout(this._readyTimer);
      this._readyReject?.(new Error(`${this.label} 进程在就绪前退出（code ${code}）${tail ? '：' + tail : ''}`));
    });

    this._send({
      t: 'init',
      plugin: {
        id: this.meta.ns,
        name: this.meta.name,
        version: this.meta.version,
        uniqueVersion: this.meta.uniqueVersion,
        dir: this.rt.dir,
        permissions: this.meta.permissions || [],
      },
    });
    return this;
  }

  _onData(chunk) {
    this._buf += chunk;
    if (this._buf.length > MAX_LINE * 2) {
      this._buf = '';
      this.log('error', `[${this.lang}] 单行输出过大，已丢弃`);
      return;
    }
    let i;
    while ((i = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, i).trim();
      this._buf = this._buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch {
        this.log('warn', `[${this.lang}] 非协议输出（用 cdcp.log 而不是 print）：` + line.slice(0, 300));
        continue;
      }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    const t = msg.t;
    if (t === 'ready') {
      clearTimeout(this._readyTimer);
      this.readyInfo = msg;
      this._readyResolve?.(msg);
      return;
    }
    if (t === 'error') {
      clearTimeout(this._readyTimer);
      this._readyReject?.(new Error(`${msg.error}${msg.trace ? '\n' + msg.trace : ''}`));
      return;
    }
    if (t === 'rpc') {
      Promise.resolve()
        .then(() => this.callBridge(msg.method, Array.isArray(msg.args) ? msg.args : []))
        .then(
          (value) => this._send({ t: 'rpc-res', id: msg.id, ok: true, value: value === undefined ? null : value }),
          (e) => this._send({ t: 'rpc-res', id: msg.id, ok: false, error: e.message }),
        );
      return;
    }
    if (t === 'done') {
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      clearTimeout(slot.timer);
      if (msg.ok) slot.resolve(msg.result);
      else {
        const err = new Error(String(msg.error || `${this.label} 插件执行失败`));
        if (msg.trace) err.stack = msg.trace;
        slot.reject(err);
      }
      return;
    }
    if (t === 'log') this.log(String(msg.level || 'info'), String(msg.text || ''));
  }

  _send(obj) {
    if (!this.child || this.exited) return false;
    try { this.child.stdin.write(JSON.stringify(obj) + '\n'); return true; }
    catch { return false; }
  }

  _failAll(reason) {
    for (const [, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(new Error(reason));
    }
    this.pending.clear();
  }

  request(t, payload, ms) {
    if (this.exited) return Promise.reject(new Error(`${this.label} 进程已退出`));
    this.seq += 1;
    const id = this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label} ${t} 调用超时（>${ms || RPC_TIMEOUT}ms）`));
      }, ms || RPC_TIMEOUT);
      this.pending.set(id, { resolve, reject, timer });
      if (!this._send({ t, id, ...payload })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`${this.label} 进程已退出`));
      }
    });
  }

  kill() {
    if (!this.child || this.exited) return;
    try { this._send({ t: 'shutdown' }); } catch { /* ignore */ }
    const c = this.child;
    setTimeout(() => { try { c.kill(); } catch { /* ignore */ } }, 300).unref?.();
    this.exited = true;
    this._failAll(`${this.label} 进程已停止`);
  }
}

module.exports = {
  LANGS, ensureLangRuntime, probeLang, listLangs, LangWorker,
};
