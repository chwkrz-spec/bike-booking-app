import { OperationError } from './operation-error.js';

export const rateLimitWindowMs = 15 * 60_000;

/**
 * Error thrown when an HTTP endpoint exceeds its configured rate limit.
 */
export class RateLimitError extends OperationError {
  constructor(message, retryAfterSeconds) {
    super(429, message);
    this.retryAfterSeconds = Math.max(1, retryAfterSeconds);
  }
}

/**
 * Resolve the client IP address from the socket, honoring X-Forwarded-For only when trustProxy is enabled.
 */
export function clientIp(request, { trustProxy = false } = {}) {
  if (trustProxy) {
    const header = request.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[0] : header;
    if (typeof raw === 'string') {
      const forwarded = raw.split(',')[0].trim();
      if (forwarded) return forwarded;
    }
  }
  return request.socket?.remoteAddress || 'unknown';
}

/**
 * Create an in-memory sliding-window rate limiter backed by an injected clock.
 */
export function createSlidingWindowLimiter({ limit, windowMs = rateLimitWindowMs, now = Date.now }) {
  const buckets = new Map();
  const sweepIntervalMs = Math.min(windowMs, 60_000);
  let lastSweep = now();

  function pruneBucket(key, time) {
    const timestamps = buckets.get(key);
    if (!timestamps) return [];
    const active = timestamps.filter((timestamp) => timestamp + windowMs > time);
    if (!active.length) {
      buckets.delete(key);
      return [];
    }
    if (active.length !== timestamps.length) {
      buckets.set(key, active);
    }
    return active;
  }

  function sweepExpired(time) {
    if (time >= lastSweep && time - lastSweep < sweepIntervalMs) return;
    lastSweep = time;
    for (const key of buckets.keys()) {
      pruneBucket(key, time);
    }
  }

  return {
    check(key) {
      const time = now();
      sweepExpired(time);
      const active = pruneBucket(key, time);
      if (active.length < limit) {
        return { allowed: true, retryAfterSeconds: 0 };
      }
      const oldest = Math.min(...active);
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - time) / 1000));
      return { allowed: false, retryAfterSeconds };
    },
    record(key) {
      const time = now();
      sweepExpired(time);
      const active = pruneBucket(key, time);
      active.push(time);
      buckets.set(key, active);
    },
  };
}
