const { checkRateLimit } = require('../lib/rate-limit.cjs');

// Fixed-origin proxy keeps Auth cookies on the publication's own domain.
const routeMethods = new Map([
  ['get-session', 'GET'],
  ['token', 'GET'],
  ['sign-in/email', 'POST'],
  ['sign-out', 'POST'],
  ['change-password', 'POST'],
  ['email-otp/send-verification-otp', 'POST'],
  ['email-otp/verify-email', 'POST']
]);
const MAX_BODY_BYTES = 65536;

module.exports = async function authProxy(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const route = req.query?.path;
  if (typeof route !== 'string' || !routeMethods.has(route)) return res.status(404).json({ error: 'Not found.' });
  const allowedMethod = routeMethods.get(route);
  if (req.method !== allowedMethod) {
    res.setHeader('Allow', allowedMethod);
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  if (!process.env.NEON_AUTH_BASE_URL) return res.status(503).json({ error: 'Account setup is not complete.' });
  if (req.method === 'POST') {
    const limit = checkRateLimit(req, 'auth:post', { limit: 20, windowMs: 60000 });
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
  }
  try {
    const upstream = new URL(process.env.NEON_AUTH_BASE_URL.replace(/\/$/, '') + '/' + route);
    const headers = {};
    for (const name of ['cookie', 'content-type', 'origin', 'referer', 'user-agent']) if (req.headers[name]) headers[name] = req.headers[name];
    // The fixed upstream validates Origin against its configured trusted domains.
    const body = req.method === 'POST' ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})) : undefined;
    if (body !== undefined && Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
      return res.status(413).json({ error: 'Request payload is too large.' });
    }
    const response = await fetch(upstream, { method: req.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(20000) });
    for (const name of ['content-type', 'set-auth-jwt']) if (response.headers.has(name)) res.setHeader(name, response.headers.get(name));
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('Set-Cookie', cookies.map(cookie => cookie.replace(/;\s*Domain=[^;]+/ig, '')));
    res.status(response.status);
    return res.send(Buffer.from(await response.arrayBuffer()));
  } catch { return res.status(502).json({ error: 'Sign-in service is unavailable. Please try again.' }); }
};
