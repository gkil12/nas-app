# NAS 扁平构建上下文专用：docker-compose 把 server/ 里的 package.json、src 等直接放在构建根目录。
# 仓库根的 docker-compose.yml 用 server/Dockerfile（以仓库根为上下文，COPY server/...）；
# 两者不可互换，否则 COPY 会找不到文件。
FROM node:22-slim
ENV NODE_ENV=production NAS_DATA_DIR=/data NAS_HOST=0.0.0.0 NAS_PORT=8686 TZ=Asia/Shanghai
WORKDIR /app
COPY package.json ./package.json
RUN npm install sharp@0.32.6 --no-save --no-audit --no-fund || echo "[build] no sharp"
COPY src ./src
COPY config.example.json ./config.example.json
COPY guest-inbox/server.mjs /guest-inbox/server.mjs
COPY guest-inbox/lib /guest-inbox/lib
COPY guest-inbox/public /guest-inbox/public
RUN mkdir -p /data
EXPOSE 8686
CMD ["node", "--experimental-sqlite", "src/index.js"]
