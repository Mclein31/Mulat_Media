const store = new Map();
const MAX_ENTRIES = 2000;

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return '';
}

function clientIp(req) {
  const headers = req && req.headers;
  const raw =
    headerValue(headers, 'x-vercel-forwarded-for') ||
    headerValue(headers, 'x-real-ip') ||
    headerValue(headers, 'x-forwarded-for') ||
    (req && req.socket && req.socket.remoteAddress) ||
    'unknown';
  const value = Array.isArray(raw) ? raw[0] : String(raw);
  const first = value.split(',')[0].trim();
  return (first || 'unknown').slice(0, 128);
}

function pruneExpired(now) {
  for (const [key, entry] of store) {
    if (entry.resetAt <= now) store.delete(key);
  }
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

function checkRateLimit(req, bucket, { limit, windowMs }) {
  const now = Date.now();
  const key = `${bucket}:${clientIp(req)}`;
  let entry = store.get(key);
  if (!entry || entry.resetAt <= now) {
    if (!entry && store.size >= MAX_ENTRIES) pruneExpired(now);
    entry = { count: 0, resetAt: now + windowMs };
    store.set(key, entry);
  }
  entry.count += 1;
  return {
    allowed: entry.count <= limit,
    retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
  };
}

function resetRateLimits() {
  store.clear();
}

module.exports = { clientIp, checkRateLimit, resetRateLimits };
