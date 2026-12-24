// Mock of a third-party map/routing API, wrapped in a circuit breaker.
// If the provider fails, we fall back to a straight-line estimate so
// riders still get a fare and an ETA.
const { CircuitBreaker } = require('./breaker');
const { haversineKm } = require('./geo');

const breaker = new CircuitBreaker({
  failureThreshold: 3,
  resetMs: 10000,
  timeoutMs: 1500,
  // This log line is what triggers the Lambda email alert (infra/05-bonus.sh).
  onOpen: (err) => console.log(JSON.stringify({ level: 'warn', msg: 'map circuit opened', err: err.message })),
});
let forceFailure = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pretend external call: road distance is ~1.35x straight line, city speed 28 km/h.
async function providerRoute(pickup, dropoff) {
  await sleep(20 + Math.random() * 60);
  if (forceFailure) throw new Error('map provider unavailable');
  const distanceKm = haversineKm(pickup, dropoff) * 1.35;
  return { distance_km: distanceKm, duration_min: (distanceKm / 28) * 60, source: 'maps-api' };
}

function fallbackRoute(pickup, dropoff) {
  const distanceKm = haversineKm(pickup, dropoff) * 1.5;
  return { distance_km: distanceKm, duration_min: (distanceKm / 22) * 60, source: 'fallback' };
}

async function route(pickup, dropoff) {
  const r = await breaker.exec(
    () => providerRoute(pickup, dropoff),
    () => fallbackRoute(pickup, dropoff)
  );
  return {
    distance_km: Number(r.distance_km.toFixed(2)),
    duration_min: Math.max(1, Math.round(r.duration_min)),
    source: r.source,
  };
}

module.exports = {
  route,
  setForceFailure: (on) => { forceFailure = Boolean(on); },
  isForcedFailure: () => forceFailure,
  breakerSnapshot: () => breaker.snapshot(),
};
