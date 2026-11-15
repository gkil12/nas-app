# 零依赖：整个服务端只用 Node 内置模块（http + node:sqlite），不需要 npm install
FROM node:22-slim

ENV NODE_ENV=production \
    NAS_DATA_DIR=/data \
    NAS_HOST=0.0.0.0 \
    NAS_PORT=8686 \
    TZ=Asia/Shanghai

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY config.example.json ./

RUN mkdir -p /data

EXPOSE 8686

# node:sqlite 在 Node 22 上属实验特性，显式带上 flag，
# 免得基础镜像版本偏旧时报 Cannot find module 'node:sqlite'
CMD ["node", "--experimental-sqlite", "src/index.js"]
