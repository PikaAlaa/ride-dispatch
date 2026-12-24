// Unit tests: pure logic only, no Redis or database needed.
const test = require('node:test');
const assert = require('node:assert/strict');

const pricing = require('../src/pricing');
const privacy = require('../src/privacy');
const geo = require('../src/geo');
const metrics = require('../src/metrics');
const { CircuitBreaker } = require('../src/breaker');
const { receiptNumber } = require('../src/worker');
const pqc = require('../src/pqc');

test('surge is 1x when supply covers demand', () => {
  assert.equal(pricing.surgeMultiplier(0, 0), 1);
  assert.equal(pricing.surgeMultiplier(3, 10), 1);
  assert.equal(pricing.surgeMultiplier(10, 10), 1);
});

test('surge rises with demand and is capped', () => {
  assert.equal(pricing.surgeMultiplier(20, 10), 1.5);
  assert.equal(pricing.surgeMultiplier(30, 10), 2);
  assert.equal(pricing.surgeMultiplier(500, 10), pricing.MAX_SURGE);
  assert.equal(pricing.surgeMultiplier(5, 0), pricing.MAX_SURGE);
});

test('fare has a minimum and scales with surge', () => {
  assert.equal(pricing.fareEstimate(0.2, 1), pricing.MIN_FARE_EGP);
  const normal = pricing.fareEstimate(10, 20, 1);
  assert.equal(normal, 95);
  assert.equal(pricing.fareEstimate(10, 20, 2), normal * 2);
});

test('nearby points share a surge zone, far points do not', () => {
  const a = pricing.zoneId({ lng: 31.2357, lat: 30.0444 });
  const b = pricing.zoneId({ lng: 31.2359, lat: 30.0446 });
  const c = pricing.zoneId({ lng: 31.33, lat: 30.0561 });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('phone numbers are masked', () => {
  assert.equal(privacy.maskPhone('+201001234567'), '+2010******67');
  assert.equal(privacy.maskPhone('0100 123 4567'), '01001****67');
  assert.equal(privacy.maskPhone('123'), '***');
  assert.ok(!privacy.maskPhone('+201001234567').includes('123456'));
  assert.match(privacy.mockDriverPhone('drv-001'), /^\+2010\d{8}$/);
});

test('haversine distance Tahrir -> Cairo Airport is about 18 km', () => {
  const km = geo.haversineKm({ lng: 31.2357, lat: 30.0444 }, { lng: 31.4056, lat: 30.1219 });
  assert.ok(km > 17 && km < 20, `got ${km}`);
});

test('invalid coordinates are rejected', () => {
  assert.ok(geo.validPoint({ lng: 31.2, lat: 30.0 }));
  assert.ok(!geo.validPoint({ lng: 400, lat: 30 }));
  assert.ok(!geo.validPoint({ lng: NaN, lat: 30 }));
  assert.ok(!geo.validPoint(null));
});

test('percentiles', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(metrics.percentile(s, 50), 5);
  assert.equal(metrics.percentile(s, 95), 10);
  assert.equal(metrics.percentile([], 95), 0);
});

test('receipt number format', () => {
  const n = receiptNumber('3f2a9c1e-0000-4000-8000-000000000000', new Date('2026-12-20T10:00:00Z'));
  assert.equal(n, 'RCP-20261220-3F2A9C1E');
});

test('circuit breaker opens after repeated failures, then recovers', async () => {
  let clock = 0;
  const cb = new CircuitBreaker({ failureThreshold: 3, resetMs: 1000, timeoutMs: 200, now: () => clock });
  const fail = () => Promise.reject(new Error('down'));
  const ok = () => Promise.resolve('live');
  const fallback = () => 'fallback';

  for (let i = 0; i < 3; i += 1) assert.equal(await cb.exec(fail, fallback), 'fallback');
  assert.equal(cb.currentState(), 'OPEN');

  // While open, the provider is not called at all.
  let called = false;
  assert.equal(await cb.exec(() => { called = true; return ok(); }, fallback), 'fallback');
  assert.equal(called, false);

  // After the reset window one trial call is allowed; success closes the circuit.
  clock = 1500;
  assert.equal(cb.currentState(), 'HALF_OPEN');
  assert.equal(await cb.exec(ok, fallback), 'live');
  assert.equal(cb.currentState(), 'CLOSED');
});

test('circuit breaker treats slow calls as failures', async () => {
  const cb = new CircuitBreaker({ failureThreshold: 1, resetMs: 1000, timeoutMs: 20 });
  const slow = () => new Promise((r) => setTimeout(() => r('late'), 200));
  assert.equal(await cb.exec(slow, () => 'fallback'), 'fallback');
  assert.equal(cb.currentState(), 'OPEN');
});

test('post-quantum receipt: sealed text hides the data and only the right key and trip open it', async () => {
  const keys = await pqc.keysFromSeed('ab'.repeat(64));
  const other = await pqc.keysFromSeed('cd'.repeat(64));
  const body = { rider: 'rider-web', total_egp: 116 };
  const box = await pqc.seal(body, keys.publicKey, 'trip-1');
  assert.ok(pqc.isSealed(box));
  assert.ok(!JSON.stringify(box).includes('rider-web'));
  assert.deepEqual(await pqc.open(box, keys.secretKey, 'trip-1'), body);
  await assert.rejects(pqc.open(box, other.secretKey, 'trip-1'));
  await assert.rejects(pqc.open(box, keys.secretKey, 'trip-2'));
  const flipped = { ...box, data: (box.data[0] === 'A' ? 'B' : 'A') + box.data.slice(1) };
  await assert.rejects(pqc.open(flipped, keys.secretKey, 'trip-1'));
});

test('post-quantum key seed: empty means off, malformed is refused', async () => {
  assert.equal(await pqc.keysFromSeed(''), null);
  await assert.rejects(pqc.keysFromSeed('1234'));
});
