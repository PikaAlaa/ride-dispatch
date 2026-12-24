// Small circuit breaker for third-party calls (map API).
// CLOSED -> (N failures) -> OPEN -> (after resetMs) -> HALF_OPEN -> success closes it.
class CircuitBreaker {
  constructor({ failureThreshold = 3, resetMs = 10000, timeoutMs = 1500, now = Date.now, onOpen = () => {} } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetMs = resetMs;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.onOpen = onOpen;
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
    this.stats = { calls: 0, failures: 0, fallbacks: 0, opened: 0 };
  }

  currentState() {
    if (this.state === 'OPEN' && this.now() - this.openedAt >= this.resetMs) {
      this.state = 'HALF_OPEN';
    }
    return this.state;
  }

  async exec(fn, fallback) {
    this.stats.calls += 1;
    if (this.currentState() === 'OPEN') {
      this.stats.fallbacks += 1;
      return fallback(new Error('circuit open'));
    }
    try {
      const result = await withTimeout(fn(), this.timeoutMs);
      this.failures = 0;
      this.state = 'CLOSED';
      return result;
    } catch (err) {
      this.stats.failures += 1;
      this.failures += 1;
      if (this.state === 'HALF_OPEN' || this.failures >= this.failureThreshold) {
        this.state = 'OPEN';
        this.openedAt = this.now();
        this.stats.opened += 1;
        this.onOpen(err);
      }
      this.stats.fallbacks += 1;
      return fallback(err);
    }
  }

  snapshot() {
    return { state: this.currentState(), ...this.stats };
  }
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { CircuitBreaker };
