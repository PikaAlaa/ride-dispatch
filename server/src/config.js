// All settings come from environment variables (12-factor): no secrets in code.
const env = process.env;

module.exports = {
  port: Number(env.PORT) || 3000,
  redisUrl: env.REDIS_URL || 'redis://127.0.0.1:6379',
  pg: {
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT) || 5432,
    user: env.DB_USER || 'ride',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'ride',
  },
  region: env.APP_REGION || env.AWS_REGION || 'local',
  version: env.APP_VERSION || 'dev',

  // Driver tracking: drivers report every 4 s; a driver silent for 30 s is dropped.
  driverUpdateMs: 4000,
  driverTtlMs: 30000,
  searchRadiusKm: 5,

  // Mock fleet so the demo has moving drivers without real phones.
  simDrivers: Number(env.SIM_DRIVERS) || 0,

  // Failure injection for the demo (0..1).
  paymentFailRate: Number(env.PAYMENT_FAIL_RATE) || 0,

  // Mock login used only for the rate-limit test.
  demoUser: env.DEMO_USER || '',
  demoPin: env.DEMO_PIN || '',

  // 64-byte ML-KEM key seed in hex. Empty = receipts are stored unencrypted.
  pqSeed: env.PQ_SEED || '',

  queueKey: 'queue:payments',
  deadQueueKey: 'queue:payments:dead',
  maxPaymentAttempts: 3,
};
