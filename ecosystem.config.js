module.exports = {
  apps: [
    {
      name: 'yaro-backend',
      cwd: '/root/apps/Yaro/YaroServer',
      script: './dist/index.js',
      instances: 1,
      exec_mode: 'fork',
      watch: false,
      autorestart: true,
      max_memory_restart: '1500M',
      env: {
        NODE_ENV: 'production',
        PORT: 3101,
      },
      env_production: {
        NODE_ENV: 'production',
        PORT: 3101,
      },
      kill_timeout: 5000,
    },
  ],
};
