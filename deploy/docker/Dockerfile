# ModelGate 官方镜像：内置 Node 26 运行时，数据全部放在 /data
FROM node:26-slim

LABEL org.opencontainers.image.title="ModelGate"
LABEL org.opencontainers.image.description="自建模型网关：上游聊天/图像/视频通道、对外 Key、模型映射、OSS、SQLite"

WORKDIR /app
COPY server ./server
COPY public ./public
COPY package.json ./

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8812 \
    GATEWAY_DATA_DIR=/data

RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8812

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8812/admin/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
