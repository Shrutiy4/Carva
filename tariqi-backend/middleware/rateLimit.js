class SlidingWindowRateLimiter {
  constructor() {
    this.buckets = new Map();
  }

  check(key, { windowMs, max }) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = this.buckets.get(key) || [];
    const recent = timestamps.filter((ts) => ts > cutoff);

    if (recent.length >= max) {
      this.buckets.set(key, recent);
      const retryAfterMs = Math.max(0, recent[0] + windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs,
      };
    }

    recent.push(now);
    this.buckets.set(key, recent);
    return {
      allowed: true,
      remaining: Math.max(0, max - recent.length),
      retryAfterMs: 0,
    };
  }

  reset(prefix = null) {
    if (!prefix) {
      this.buckets.clear();
      return;
    }
    for (const key of this.buckets.keys()) {
      if (String(key).startsWith(prefix)) {
        this.buckets.delete(key);
      }
    }
  }
}

const sharedRateLimiter = new SlidingWindowRateLimiter();

const createHttpRateLimiter = ({
  namespace,
  windowMs,
  max,
  keyGenerator,
  message = "Too many requests. Please slow down.",
}) => {
  return (req, res, next) => {
    const rawKey = keyGenerator
      ? keyGenerator(req)
      : req.user?.id || req.ip || "anonymous";
    const result = sharedRateLimiter.check(`${namespace}:${rawKey}`, {
      windowMs,
      max,
    });

    if (!result.allowed) {
      return res.status(429).json({
        code: "RATE_LIMITED",
        message,
        retryAfterMs: result.retryAfterMs,
      });
    }

    return next();
  };
};

module.exports = {
  SlidingWindowRateLimiter,
  sharedRateLimiter,
  createHttpRateLimiter,
};
