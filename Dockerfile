# DeepSeek Chatbox — Linux / Docker 镜像
#
# 只依赖 Node 22，不需要编译；数据和配置都挂出来，容器随时可删。
#   docker build -t deepseek-chatbox .
#   docker run -d -p 17321:17321 -v $PWD/data:/data -v $PWD/config.json:/app/config.json:ro deepseek-chatbox

FROM node:22-alpine

WORKDIR /app

# 只拷运行必需的东西：前端、服务端、配置样例
COPY public ./public
COPY server ./server
COPY server.mjs package.json config.json ./
COPY README.md LICENSE ./

# 容器内默认：监听所有网卡、数据放 /data、不自动开浏览器
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=17321 \
    DATA_DIR=/data

RUN mkdir -p /data && chown -R node:node /app /data

USER node

EXPOSE 17321
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1

# 口令仍由启动日志打印（首次运行写进 /data/lan.json）；纯内网可加 --local-only 关掉
CMD ["node", "server.mjs", "--no-open"]
