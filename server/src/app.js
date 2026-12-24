// HTTP API of the dispatch service. Stateless: all state lives in Redis / PostgreSQL,
// so any number of copies can run behind a load balancer.
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const geo = require('./geo');
const pricing = require('./pricing');
const privacy = require('./privacy');
const maps = require('./maps');
const metrics = require('./metrics');
const pqc = require('./pqc');

const PLACES = [
  { name: 'Tahrir Square', lng: 31.2357, lat: 30.0444 },
  { name: 'Zamalek', lng: 31.2194, lat: 30.0626 },
  { name: 'Nasr City', lng: 31.33, lat: 30.0561 },
  { name: 'Maadi', lng: 31.2569, lat: 29.9602 },
  { name: 'Heliopolis', lng: 31.3225, lat: 30.0911 },
  { name: 'Cairo Airport', lng: 31.4056, lat: 30.1219 },
];

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parsePoint(p) {
  if (!p || typeof p !== 'object') return null;
  const point = { lng: Number(p.lng), lat: Number(p.lat) };
  return geo.validPoint(point) ? point : null;
}

const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
const isId = (s) => typeof s === 'string' && /^[\w.-]{1,40}$/.test(s);

function createApp({ redis, db, pqKeys = null }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(metrics.middleware(config.region));

  async function demandFor(zone, increment) {
    const key = `demand:${zone}`;
    if (!increment) return Number(await redis.get(key)) || 0;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 300);
    return n;
  }

  async function quote(pickup, dropoff, countDemand) {
    const [drivers, demand, route] = await Promise.all([
      geo.nearbyDrivers(redis, pickup, config.searchRadiusKm, 10),
      demandFor(pricing.zoneId(pickup), countDemand),
      maps.route(pickup, dropoff),
    ]);
    const surge = pricing.surgeMultiplier(demand, drivers.length);
    return {
      drivers,
      route,
      surge,
      fare_egp: pricing.fareEstimate(route.distance_km, route.duration_min, surge),
    };
  }

  // ---- health ---------------------------------------------------------------
  app.get('/health', wrap(async (req, res) => {
    const checks = { redis: false, db: false };
    try { checks.redis = (await redis.ping()) === 'PONG'; } catch { /* reported below */ }
    try { checks.db = await db.ping(); } catch { /* reported below */ }
    const ok = checks.redis && checks.db;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded', ...checks, region: config.region, version: config.version,
    });
  }));

  // ---- drivers --------------------------------------------------------------
  app.post('/drivers/:id/location', wrap(async (req, res) => {
    const point = parsePoint(req.body);
    if (!isId(req.params.id) || !point) return res.status(400).json({ error: 'invalid driver id or location' });
    res.json(await geo.updateDriver(redis, req.params.id, point));
  }));

  app.get('/drivers/nearby', wrap(async (req, res) => {
    const point = parsePoint(req.query);
    if (!point) return res.status(400).json({ error: 'lng and lat are required' });
    const radius = Math.min(Math.max(Number(req.query.radius_km) || config.searchRadiusKm, 0.2), 20);
    const drivers = await geo.nearbyDrivers(redis, point, radius, 25);
    res.json({ count: drivers.length, radius_km: radius, drivers });
  }));

  // ---- rides ----------------------------------------------------------------
  app.post('/rides/estimate', wrap(async (req, res) => {
    const pickup = parsePoint(req.body.pickup);
    const dropoff = parsePoint(req.body.dropoff);
    if (!pickup || !dropoff) return res.status(400).json({ error: 'pickup and dropoff are required' });
    const q = await quote(pickup, dropoff, false);
    res.json({
      fare_egp: q.fare_egp,
      surge: q.surge,
      distance_km: q.route.distance_km,
      duration_min: q.route.duration_min,
      route_source: q.route.source,
      drivers_nearby: q.drivers.length,
    });
  }));

  app.post('/rides/request', wrap(async (req, res) => {
    const pickup = parsePoint(req.body.pickup);
    const dropoff = parsePoint(req.body.dropoff);
    const riderId = req.body.rider_id;
    if (!pickup || !dropoff || !isId(riderId)) {
      return res.status(400).json({ error: 'rider_id, pickup and dropoff are required' });
    }
    const q = await quote(pickup, dropoff, true);
    if (!q.drivers.length) return res.status(503).json({ error: 'no drivers nearby, try again shortly' });

    const driver = q.drivers[0];
    await geo.markBusy(redis, driver.id);
    const trip = {
      id: crypto.randomUUID(),
      rider_id: riderId,
      driver_id: driver.id,
      rider_phone_masked: privacy.maskPhone(req.body.rider_phone),
      driver_phone_masked: privacy.maskPhone(privacy.mockDriverPhone(driver.id)),
      pickup,
      dropoff,
      distance_km: q.route.distance_km,
      duration_min: q.route.duration_min,
      surge: q.surge,
      fare_egp: q.fare_egp,
      route_source: q.route.source,
    };
    try {
      await db.createTrip(trip);
    } catch (err) {
      await geo.markFree(redis, driver.id);
      throw err;
    }
    res.status(201).json({
      ...trip,
      status: 'assigned',
      driver_distance_km: driver.distance_km,
    });
  }));

  app.get('/rides/:id', wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid trip id' });
    const trip = await db.getTrip(req.params.id);
    if (!trip) return res.status(404).json({ error: 'trip not found' });
    res.json(trip);
  }));

  // Trip completion answers immediately; billing + receipt run later in the worker.
  app.post('/rides/:id/complete', wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid trip id' });
    const trip = await db.completeTrip(req.params.id);
    if (!trip) return res.status(409).json({ error: 'trip not found or already completed' });
    await redis.lpush(config.queueKey, JSON.stringify({ trip_id: trip.id, amount_egp: trip.fare_egp, attempts: 0 }));
    await geo.markFree(redis, trip.driver_id);
    res.status(202).json({ id: trip.id, status: 'completed', payment: 'queued' });
  }));

  app.get('/rides/:id/receipt', wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid trip id' });
    const receipt = await db.getReceipt(req.params.id);
    if (!receipt) return res.status(404).json({ error: 'receipt not ready yet' });
    if (!pqc.isSealed(receipt.body)) return res.json({ ...receipt, encryption: 'none' });
    if (!pqKeys) throw new Error('receipt is sealed but PQ_SEED is not set');
    const body = await pqc.open(receipt.body, pqKeys.secretKey, req.params.id.toLowerCase());
    res.json({ ...receipt, body, encryption: pqc.ALG });
  }));

  // ---- small extras used by the security tests -------------------------------
  app.get('/search', (req, res) => {
    const q = String(req.query.q || '').slice(0, 64).toLowerCase();
    res.json({ results: PLACES.filter((p) => p.name.toLowerCase().includes(q)) });
  });

  app.post('/login', (req, res) => {
    const { user, pin } = req.body || {};
    const ok = config.demoUser && user === config.demoUser && pin === config.demoPin;
    if (!ok) return res.status(401).json({ error: 'invalid credentials' });
    res.json({ status: 'ok' });
  });

  // ---- operations (put behind Cloudflare Access at the edge) -----------------
  app.get('/admin/stats', wrap(async (req, res) => {
    const [online, busy, queued, dead, trips] = await Promise.all([
      geo.onlineCount(redis),
      redis.scard(geo.BUSY_KEY),
      redis.llen(config.queueKey),
      redis.llen(config.deadQueueKey),
      db.tripStats(),
    ]);
    res.json({
      region: config.region,
      version: config.version,
      drivers: { available: online, on_trip: busy },
      payment_queue: { waiting: queued, dead_letter: dead },
      trips_24h: trips,
      map_api: { ...maps.breakerSnapshot(), forced_failure: maps.isForcedFailure() },
      latency: metrics.snapshot(),
    });
  }));

  app.post('/admin/chaos/maps', (req, res) => {
    maps.setForceFailure(Boolean(req.body && req.body.fail));
    res.json({ forced_failure: maps.isForcedFailure(), breaker: maps.breakerSnapshot() });
  });

  app.use((req, res) => res.status(404).json({ error: 'not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      return res.status(400).json({ error: 'invalid request body' });
    }
    console.error(JSON.stringify({ level: 'error', msg: 'unhandled', err: err.message }));
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

module.exports = { createApp, PLACES };
