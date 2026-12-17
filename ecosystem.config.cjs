// pm2 process definition for the production server:  pm2 start ecosystem.config.cjs
//
// ONE instance only. The app runs a background poller (job recovery, report retention)
// inside the server process; two copies would run every pass twice.
//
// The app's settings come from the .env file next to this one (see
// .env.production.example); node reads it itself through --env-file, because the
// production server does not load .env on its own.
const { existsSync } = require("node:fs");
const { join } = require("node:path");

// Prisma finds its database engine by asking the system which OpenSSL it has. Under pm2 on the
// production server (AlmaLinux 9, OpenSSL 3) that answer came back wrong after a restart ("Prisma
// Client could not locate the Query Engine for runtime rhel-openssl-1.0.x"), and every page that
// touches the database gave a 500. Naming the engine file removes the guess. It is set here and not
// in .env because the Prisma command line also reads .env, and `npm ci` deletes the file just
// before `prisma generate` recreates it. Where the file does not exist (a developer's computer, a
// server with another OpenSSL) nothing is set and Prisma works as usual.
const OPENSSL3_ENGINE = join(__dirname, "node_modules/.prisma/client/libquery_engine-rhel-openssl-3.0.x.so.node");
const engineSetting = existsSync(OPENSSL3_ENGINE) ? { PRISMA_QUERY_ENGINE_LIBRARY: OPENSSL3_ENGINE } : {};

module.exports = {
  apps: [
    {
      name: "emirates-reports",
      cwd: __dirname,
      script: "./node_modules/@react-router/serve/bin.js",
      args: "./build/server/index.js",
      node_args: ["--env-file=.env"],
      instances: 1,
      exec_mode: "fork",
      env: {
        NODE_ENV: "production",
        PORT: "3000", // the port the domain's proxy rule points at (docs/handover-guide.md)
        HOST: "127.0.0.1", // listen on this machine only; the web server proxies to it
        ...engineSetting,
      },
      autorestart: true,
      min_uptime: "20s", // a start that dies sooner counts as a crash
      max_restarts: 10,
      restart_delay: 5000,
      max_memory_restart: "3G", // a year-long report build peaks near 1 GB
      kill_timeout: 10000,
      time: true, // timestamp every log line
    },
  ],
};
