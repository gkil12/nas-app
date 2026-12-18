# 零依赖：整个服务端只用 Node 内置模块（http + node:sqlite），不需要 npm install
FROM node:22-slim

ENV NODE_ENV=production \
    NAS_DATA_DIR=/data \
    NAS_HOST=0.0.0.0 \
    NAS_PORT=8686 \
    TZ=Asia/Shanghai

WORKDIR /app

COPY server/package.json ./package.json
COPY server/src ./src
COPY server/config.example.json ./config.example.json
COPY guest-inbox/server.mjs /guest-inbox/server.mjs
COPY guest-inbox/lib /guest-inbox/lib
COPY guest-inbox/public /guest-inbox/public

RUN mkdir -p /data

# 缩略图要快，就得有 sharp（可选依赖）：装不上时服务端会退化成「直出原图」，
# 手机上表现为云相册一个个格子慢慢下载几 MB 的原片。构建期有网，这里一次性装好并写进镜像。
# 失败不阻断构建（保持「零依赖也能跑」的降级路径），但会在构建日志里留下明确提示。
RUN npm install sharp@0.32.6 --no-save --no-audit --no-fund \
    || echo "[build] sharp 未安装：缩略图将退化为直出原图"

EXPOSE 8686

# node:sqlite 在 Node 22 上属实验特性，显式带上 flag，
# 免得基础镜像版本偏旧时报 Cannot find module 'node:sqlite'
CMD ["node", "--experimental-sqlite", "src/index.js"]
