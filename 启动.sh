#!/bin/sh
# DeepSeek ChatBox — Linux / macOS 启动脚本
# 用法：./启动.sh [--local-only] [--port 17321] ...
set -e
cd "$(dirname "$0")"

NODE_BIN=""
if [ -x "./node/bin/node" ]; then
  NODE_BIN="./node/bin/node"          # 绿色版自带运行时
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi

if [ -z "$NODE_BIN" ]; then
  echo "[错误] 找不到 Node.js。装一个 Node 18 以上，或下载带运行时的绿色版。" >&2
  exit 1
fi

MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$MAJOR" -lt 18 ] 2>/dev/null; then
  echo "[错误] Node.js 版本太低（当前 $("$NODE_BIN" -v)），需要 18 或更高。" >&2
  exit 1
fi

echo "=================================================="
echo "  DeepSeek ChatBox"
echo "  桌面: http://127.0.0.1:${PORT:-17321}"
echo "  手机: 打开下面打印的局域网地址"
echo "  停止: Ctrl+C"
echo "=================================================="
echo

# 浏览器由 server.mjs 在端口监听成功后打开（--open），避免空白页
exec "$NODE_BIN" server.mjs --open "$@"
