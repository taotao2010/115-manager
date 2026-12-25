module.exports = {
  apps: [
    {
      name: '115-manager',
      script: './src/server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      out_file: './logs/115-manager.out.log',
      error_file: './logs/115-manager.err.log',
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'production',
        CONFIG_PATH: './config.json'
      }
    }
  ]
};
