// PM2 process file for the production server (AWS Lightsail).
// Run ONE instance only: the node-cron jobs in jobs/ and the in-memory
// Socket.IO rooms both assume a single process. Scaling out needs the
// Socket.IO Redis adapter and a lock around the cron jobs first.
module.exports = {
  apps: [
    {
      name: "riderr-backend",
      script: "index.js",
      cwd: __dirname,
      exec_mode: "fork",
      instances: 1,
      env: {
        NODE_ENV: "production",
      },
      // index.js reads the rest of its config from .env via dotenv.
      max_memory_restart: "1G",
      // Give gracefulShutdown in index.js time to close sockets and MongoDB.
      kill_timeout: 10000,
      restart_delay: 3000,
      time: true,
    },
  ],
};
