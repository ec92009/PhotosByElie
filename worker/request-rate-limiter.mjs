/** Extract the client IP address from Cloudflare or proxy forwarding headers. */
export const clientIpFor = (request) => {
  const raw = request?.headers?.get?.("cf-connecting-ip")
    || request?.headers?.get?.("x-forwarded-for")
    || "";
  const first = String(raw).split(",")[0].trim().slice(0, 128);
  return first || "unknown";
};

const parseNowMs = (now) => {
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : Date.now();
  }
  if (typeof now === "number") {
    return Number.isFinite(now) ? now : Date.now();
  }
  if (now != null) {
    const parsed = Date.parse(String(now));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
};

/** Create a fixed-window request rate limiter backed by Workers KV or an in-memory Map. */
export const createRequestRateLimiter = ({
  kv = null,
  prefix = "pbe:ratelimit",
} = {}) => {
  const memoryWindows = new Map();
  const locks = new Map();
  const hasKv = Boolean(kv && typeof kv.get === "function" && typeof kv.put === "function");

  const withBucketLock = (bucketKey, task) => {
    const prior = locks.get(bucketKey) || Promise.resolve();
    const next = prior.then(task, task);
    const cleanup = next.then(
      () => {
        if (locks.get(bucketKey) === cleanup) locks.delete(bucketKey);
      },
      () => {
        if (locks.get(bucketKey) === cleanup) locks.delete(bucketKey);
      },
    );
    locks.set(bucketKey, cleanup);
    return next;
  };

  const check = async ({
    scope = "default",
    key = "unknown",
    maxAttempts = 10,
    windowSeconds = 60,
    now = new Date(),
  } = {}) => {
    const nowMs = parseNowMs(now);
    const limit = Math.max(1, Math.floor(Number(maxAttempts) || 1));
    const winSeconds = Math.max(1, Math.floor(Number(windowSeconds) || 60));
    const windowMs = winSeconds * 1000;
    const windowIndex = Math.floor(nowMs / windowMs);
    const windowEndsAtMs = (windowIndex + 1) * windowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowEndsAtMs - nowMs) / 1000));
    const cleanScope = String(scope || "default").trim() || "default";
    const cleanKey = String(key || "unknown").trim() || "unknown";
    const bucketKey = `${prefix}:${cleanScope}:${cleanKey}:${windowIndex}`;

    return withBucketLock(bucketKey, async () => {
      if (hasKv) {
        const raw = await kv.get(bucketKey);
        const current = Math.max(0, Math.floor(Number(raw || 0) || 0));
        if (current >= limit) {
          return { allowed: false, remaining: 0, retryAfterSeconds };
        }
        const next = current + 1;
        const expirationTtl = Math.max(60, retryAfterSeconds);
        await kv.put(bucketKey, String(next), { expirationTtl });
        return {
          allowed: true,
          remaining: Math.max(0, limit - next),
          retryAfterSeconds,
        };
      }

      if (memoryWindows.size > 1024) {
        for (const [entryKey, entry] of memoryWindows.entries()) {
          if (entry.expiresAtMs <= nowMs) memoryWindows.delete(entryKey);
        }
      }
      const existing = memoryWindows.get(bucketKey);
      const current = existing && existing.expiresAtMs > nowMs ? existing.count : 0;
      if (current >= limit) {
        return { allowed: false, remaining: 0, retryAfterSeconds };
      }
      const next = current + 1;
      memoryWindows.set(bucketKey, { count: next, expiresAtMs: windowEndsAtMs });
      return {
        allowed: true,
        remaining: Math.max(0, limit - next),
        retryAfterSeconds,
      };
    });
  };

  return {
    check,
    _debug: { memoryWindows },
  };
};
