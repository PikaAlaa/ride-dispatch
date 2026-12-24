// API entry point.
const Redis = require('ioredis');
const config = require('./config');
const db = require('./db');
const pqc = require('./pqc');
const simulator = require('./simulator');
const { createApp } = require('./app');

async function main() {
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  redis.on('error', (err) => console.error(JSON.stringify({ level: 'warn', msg: 'redis error', err: err.message })));

  await db.init();
  const pqKeys = await pqc.keysFromSeed(config.pqSeed);
  const app = createApp({ redis, db, pqKeys });
  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(JSON.stringify({
      level: 'info', msg: 'api listening', port: config.port, region: config.region, version: config.version,
    }));
  });

  if (config.simDrivers > 0) simulator.start(redis, config.simDrivers);

  // Clean shutdown so in-flight requests finish during a deploy.
  const stop = (signal) => {
    console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
    server.close(async () => {
      redis.disconnect();
      await db.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((err) => {
  console.error(JSON.stringify({ level: 'error', msg: 'startup failed', err: err.message }));
  process.exit(1);
});
