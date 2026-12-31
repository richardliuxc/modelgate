// pm2 部署示例：pm2 start ecosystem.config.cjs && pm2 save
// 需要 Node 26+；数据默认落在仓库下 data/，可用 GATEWAY_DATA_DIR 指到别处
module.exports = {
  apps: [
    {
      name: 'modelgate',
      script: 'server/index.js',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 8812,
      },
    },
  ],
};
