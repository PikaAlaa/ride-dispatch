// Payment + receipt worker. Reads jobs from the queue so that card billing
// never slows down (or breaks) trip completion. Failed jobs are retried, then
// parked in a dead-letter list for a human to look at.
const crypto = require('crypto');
const Redis = require('ioredis');
const config = require('./config');
const db = require('./db');
const pqc = require('./pqc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (level, msg, extra = {}) => console.log(JSON.stringify({ level, msg, ...extra }));

// Pretend card processor.
async function chargeCard(job) {
  await sleep(150 + Math.random() * 350);
  if (Math.random() < config.paymentFailRate) throw new Error('card processor timeout');
  return 'pay_' + crypto.randomBytes(6).toString('hex');
}

function receiptNumber(tripId, date = new Date()) {
  const day = date.toISOString().slice(0, 10).replace(/-/g, '');
  return `RCP-${day}-${tripId.slice(0, 8).toUpperCase()}`;
}

async function handle(job, pqKeys) {
  const trip = await db.getTrip(job.trip_id);
  if (!trip) throw new Error('trip not found');
  if (trip.status === 'paid') return;
  const providerRef = await chargeCard(job);
  const receiptNo = receiptNumber(trip.id);
  const body = {
    receipt_no: receiptNo,
    trip_id: trip.id,
    rider: trip.rider_id,
    driver: trip.driver_id,
    distance_km: Number(trip.distance_km),
    duration_min: trip.duration_min,
    surge: Number(trip.surge),
    total_egp: job.amount_egp,
    paid_with: 'card on file',
  };
  await db.recordPayment({
    tripId: trip.id,
    amount: job.amount_egp,
    providerRef,
    receiptNo,
    body: pqKeys ? await pqc.seal(body, pqKeys.publicKey, trip.id) : body,
  });
  log('info', 'payment captured', { trip_id: trip.id, amount_egp: job.amount_egp, receipt_no: receiptNo });
}

async function main() {
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  redis.on('error', (err) => log('warn', 'redis error', { err: err.message }));
  await db.init();
  const pqKeys = await pqc.keysFromSeed(config.pqSeed);
  log('info', 'worker started', { queue: config.queueKey, receipt_encryption: pqKeys ? pqc.ALG : 'off' });

  let running = true;
  const stop = () => { running = false; };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  while (running) {
    let item;
    try {
      item = await redis.brpop(config.queueKey, 2);
    } catch (err) {
      await sleep(1000);
      continue;
    }
    if (!item) continue;

    let job;
    try {
      job = JSON.parse(item[1]);
      await handle(job, pqKeys);
    } catch (err) {
      if (!job) { log('error', 'bad job dropped', { err: err.message }); continue; }
      job.attempts = (job.attempts || 0) + 1;
      if (job.attempts >= config.maxPaymentAttempts) {
        await redis.lpush(config.deadQueueKey, JSON.stringify({ ...job, error: err.message }));
        log('error', 'payment moved to dead-letter queue', { trip_id: job.trip_id, err: err.message });
      } else {
        await sleep(500 * job.attempts);
        await redis.lpush(config.queueKey, JSON.stringify(job));
        log('warn', 'payment retry scheduled', { trip_id: job.trip_id, attempt: job.attempts, err: err.message });
      }
    }
  }

  redis.disconnect();
  await db.close().catch(() => {});
  log('info', 'worker stopped');
}

if (require.main === module) {
  main().catch((err) => {
    log('error', 'worker crashed', { err: err.message });
    process.exit(1);
  });
}

module.exports = { receiptNumber };
