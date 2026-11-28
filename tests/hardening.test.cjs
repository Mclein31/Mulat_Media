const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { Readable, Writable } = require('node:stream');
const { Pool } = require('pg');
const { S3Client } = require('@aws-sdk/client-s3');

const { clientIp, checkRateLimit, resetRateLimits } = require('../lib/rate-limit.cjs');
const newsroomHandler = require('../api/newsroom.js');
const authProxy = require('../api/auth.js');
const mediaHandler = require('../api/media.js');

const ROOT = path.join(__dirname, '..');

function jsonRes() {
  return {
    code: 200,
    headers: {},
    data: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.code = code; return this; },
    json(data) { this.data = data; return this; },
    send(data) { this.data = data; return this; }
  };
}

function streamRes() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _enc, done) {
      res.headersSent = true;
      chunks.push(Buffer.from(chunk));
      done();
    }
  });
  res.statusCode = 200;
  res.headers = {};
  res.headersSent = false;
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
  Object.defineProperty(res, 'body', { get: () => (chunks.length ? Buffer.concat(chunks) : undefined) });
  return res;
}

test('rate limiter extracts client IP, enforces sliding window, and resets cleanly', t => {
  resetRateLimits();
  t.after(() => resetRateLimits());

  assert.equal(clientIp({ headers: { 'x-vercel-forwarded-for': '203.0.113.5, 10.0.0.1' } }), '203.0.113.5');
  assert.equal(clientIp({ headers: { 'x-real-ip': '198.51.100.2' } }), '198.51.100.2');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '192.0.2.9, 10.0.0.2' } }), '192.0.2.9');
  assert.equal(clientIp({ socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1');

  const req = { headers: { 'x-real-ip': '198.51.100.77' } };
  assert.equal(checkRateLimit(req, 'test-bucket', { limit: 2, windowMs: 60000 }).allowed, true);
  assert.equal(checkRateLimit(req, 'test-bucket', { limit: 2, windowMs: 60000 }).allowed, true);
  const blocked = checkRateLimit(req, 'test-bucket', { limit: 2, windowMs: 60000 });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);

  resetRateLimits();
  assert.equal(checkRateLimit(req, 'test-bucket', { limit: 2, windowMs: 60000 }).allowed, true);
});

test('newsroom API validates JSON, query params, HTTP methods, image URLs, LIMIT 200, error masking, and rate limits', async t => {
  resetRateLimits();
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwk = { ...await exportJWK(publicKey), kid: 'harden-key', alg: 'EdDSA', use: 'sig' };
  const server = http.createServer((_, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const origBase = process.env.NEON_AUTH_BASE_URL;
  const origJwks = process.env.NEON_AUTH_JWKS_URL;
  const origDb = process.env.DATABASE_URL;
  const origin = `http://127.0.0.1:${server.address().port}`;
  process.env.NEON_AUTH_BASE_URL = `${origin}/neondb/auth`;
  process.env.NEON_AUTH_JWKS_URL = `${origin}/jwks`;
  process.env.DATABASE_URL = 'postgresql://test:dummy@localhost/test';

  const queries = [];
  let forceDbError = null;
  const oldQuery = Pool.prototype.query;
  const oldConnect = Pool.prototype.connect;
  Pool.prototype.query = async (sql, params = []) => {
    if (sql.includes('FROM neon_auth')) {
      return { rows: [{ id: 'eic-1', email: 'jiangmee.lee@gmail.com', emailVerified: true, banned: false }] };
    }
    if (forceDbError) throw forceDbError;
    queries.push({ sql, params });
    return { rows: [] };
  };
  Pool.prototype.connect = async () => ({ query: Pool.prototype.query, release() {} });

  t.after(() => {
    resetRateLimits();
    server.close();
    Pool.prototype.query = oldQuery;
    Pool.prototype.connect = oldConnect;
    if (origBase === undefined) delete process.env.NEON_AUTH_BASE_URL; else process.env.NEON_AUTH_BASE_URL = origBase;
    if (origJwks === undefined) delete process.env.NEON_AUTH_JWKS_URL; else process.env.NEON_AUTH_JWKS_URL = origJwks;
    if (origDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = origDb;
  });

  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'EdDSA', kid: 'harden-key' })
    .setSubject('eic-1')
    .setIssuer(origin)
    .setAudience(origin)
    .setExpirationTime('5m')
    .sign(privateKey);

  async function call(method, query, body, auth = null, ip = '203.0.113.10') {
    const req = {
      method,
      query,
      body,
      headers: {
        'x-real-ip': ip,
        ...(auth ? { authorization: `Bearer ${auth}` } : {})
      }
    };
    const res = jsonRes();
    await newsroomHandler(req, res);
    return res;
  }

  // Method enforcement + Allow headers
  const badConfigMethod = await call('POST', { resource: 'config' });
  assert.equal(badConfigMethod.code, 405);
  assert.equal(badConfigMethod.headers.allow, 'GET');

  const badEligibilityMethod = await call('GET', { resource: 'eligibility' });
  assert.equal(badEligibilityMethod.code, 405);
  assert.equal(badEligibilityMethod.headers.allow, 'POST');

  const badMemberMethod = await call('POST', { resource: 'member' });
  assert.equal(badMemberMethod.code, 405);
  assert.equal(badMemberMethod.headers.allow, 'GET');

  const badUploadMethod = await call('GET', { resource: 'upload' });
  assert.equal(badUploadMethod.code, 405);
  assert.equal(badUploadMethod.headers.allow, 'POST');

  const badArticlesMethod = await call('PUT', { resource: 'articles' });
  assert.equal(badArticlesMethod.code, 405);
  assert.equal(badArticlesMethod.headers.allow, 'GET, POST, PATCH, DELETE');

  // Invalid JSON and non-object body
  assert.equal((await call('POST', { resource: 'eligibility' }, '{bad json')).code, 400);
  assert.equal((await call('POST', { resource: 'eligibility' }, ['not-an-object'])).code, 400);

  // Query param validation
  assert.equal((await call('GET', { resource: 'articles', id: ['1', '2'] })).code, 400);
  assert.equal((await call('GET', { resource: 'articles', category: 'invalid-cat' })).code, 400);
  assert.equal((await call('GET', { resource: 'articles', scope: 'evil' })).code, 400);

  // GET includes LIMIT 200 and security headers
  const listRes = await call('GET', { resource: 'articles', category: 'opinion' });
  assert.equal(listRes.code, 200);
  assert.equal(listRes.headers['x-content-type-options'], 'nosniff');
  assert.match(queries.at(-1).sql, /LIMIT 200$/);

  // Unexposed library errors with non-500 status are masked as generic 500
  forceDbError = Object.assign(new Error('secret pg error with connection string'), { status: 400 });
  const masked = await call('GET', { resource: 'articles' });
  assert.equal(masked.code, 500);
  assert.doesNotMatch(JSON.stringify(masked.data), /secret pg error/);
  forceDbError = null;

  // Malicious image URLs rejected on POST
  const validPost = {
    category: 'opinion',
    category_name: 'Opinion',
    tag: 'Editorial',
    title: 'Valid Story',
    excerpt: 'Valid summary.',
    body: ['Paragraph one.']
  };
  for (const badImg of [
    'javascript:alert(1)',
    'assets/../../etc/passwd',
    '/api/media/article-photos/../secret.jpg',
    '/api/media/article-photos/user/file.svg',
    'https://example.com/photo with spaces.jpg'
  ]) {
    const imgRes = await call('POST', { resource: 'articles' }, { ...validPost, image: badImg }, token);
    assert.equal(imgRes.code, 400, `image ${badImg} must be rejected`);
  }

  // Rate limit on eligibility (20/min)
  for (let i = 0; i < 20; i++) {
    const ok = await call('POST', { resource: 'eligibility' }, { email: 'jiangmee.lee@gmail.com' }, null, '198.51.100.88');
    assert.equal(ok.code, 200);
  }
  const limited = await call('POST', { resource: 'eligibility' }, { email: 'jiangmee.lee@gmail.com' }, null, '198.51.100.88');
  assert.equal(limited.code, 429);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
});

test('auth proxy enforces per-route HTTP methods, body size cap, and POST rate limit', async t => {
  resetRateLimits();
  const originalFetch = globalThis.fetch;
  const originalBase = process.env.NEON_AUTH_BASE_URL;
  process.env.NEON_AUTH_BASE_URL = 'https://fixed-auth.example/neondb/auth';
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  t.after(() => {
    resetRateLimits();
    globalThis.fetch = originalFetch;
    if (originalBase === undefined) delete process.env.NEON_AUTH_BASE_URL;
    else process.env.NEON_AUTH_BASE_URL = originalBase;
  });

  const wrongPost = jsonRes();
  await authProxy({ query: { path: 'token' }, method: 'POST', headers: {} }, wrongPost);
  assert.equal(wrongPost.code, 405);
  assert.equal(wrongPost.headers.allow, 'GET');
  assert.equal(wrongPost.headers['x-content-type-options'], 'nosniff');

  const wrongGet = jsonRes();
  await authProxy({ query: { path: 'sign-out' }, method: 'GET', headers: {} }, wrongGet);
  assert.equal(wrongGet.code, 405);
  assert.equal(wrongGet.headers.allow, 'POST');

  const huge = jsonRes();
  await authProxy({
    query: { path: 'sign-in/email' },
    method: 'POST',
    body: 'x'.repeat(70000),
    headers: { 'x-real-ip': '203.0.113.55' }
  }, huge);
  assert.equal(huge.code, 413);

  for (let i = 0; i < 20; i++) {
    const res = jsonRes();
    await authProxy({
      query: { path: 'sign-in/email' },
      method: 'POST',
      body: { email: 'staff@example.test' },
      headers: { 'x-real-ip': '203.0.113.56' }
    }, res);
    assert.equal(res.code, 200);
  }
  const rateLimited = jsonRes();
  await authProxy({
    query: { path: 'sign-in/email' },
    method: 'POST',
    body: { email: 'staff@example.test' },
    headers: { 'x-real-ip': '203.0.113.56' }
  }, rateLimited);
  assert.equal(rateLimited.code, 429);
  assert.ok(Number(rateLimited.headers['retry-after']) >= 1);
});

test('media sets sandbox CSP on 200 image responses', async t => {
  const keys = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
  const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const originalSend = S3Client.prototype.send;
  process.env.R2_ACCOUNT_ID = 'a'.repeat(32);
  process.env.R2_ACCESS_KEY_ID = 'key';
  process.env.R2_SECRET_ACCESS_KEY = 'secret';
  process.env.R2_BUCKET_NAME = 'bucket';
  S3Client.prototype.send = async () => ({
    ContentType: 'image/png',
    ContentLength: 5,
    ETag: '"etag1"',
    Body: Readable.from([Buffer.from('12345')])
  });
  t.after(() => {
    S3Client.prototype.send = originalSend;
    for (const k of keys) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  });

  const res = streamRes();
  await mediaHandler({ query: { path: 'article-photos/staff/pic.png' }, method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-security-policy'], "default-src 'none'; sandbox");
});

test('vercel.json includes hardened security headers and immutable woff2 cache rule', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const globalRule = vercel.headers.find(h => h.source === '/(.*)');
  assert.ok(globalRule);
  const headerMap = Object.fromEntries(globalRule.headers.map(h => [h.key, h.value]));
  assert.equal(headerMap['X-Content-Type-Options'], 'nosniff');
  assert.equal(headerMap['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(headerMap['X-Frame-Options'], 'DENY');
  assert.match(headerMap['Strict-Transport-Security'], /max-age=63072000/);
  assert.ok(headerMap['Permissions-Policy']);
  assert.equal(headerMap['Cross-Origin-Opener-Policy'], 'same-origin-allow-popups');
  assert.match(headerMap['Content-Security-Policy'], /https:\/\/abacus\.jasoncameron\.dev/);
  assert.match(headerMap['Content-Security-Policy'], /https:\/\/\*\.r2\.cloudflarestorage\.com/);
  assert.match(headerMap['Content-Security-Policy'], /frame-ancestors 'none'/);

  const fontRule = vercel.headers.find(h => h.source === '/assets/fonts/woff2/(.*)');
  assert.ok(fontRule);
  assert.match(fontRule.headers[0].value, /immutable/);
});

test('newsroom.js wires review queue delete buttons, avoids inline onerror, and surfaces queue load errors', async () => {
  const elements = new Map();
  function makeEl(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        hidden: false,
        textContent: '',
        innerHTML: '',
        className: '',
        disabled: false,
        attrs: {},
        handlers: {},
        classList: { add() {}, remove() {} },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener(type, fn) {
          this.handlers[type] = this.handlers[type] || [];
          this.handlers[type].push(fn);
        },
        querySelectorAll() { return []; },
        querySelector() { return null; }
      });
    }
    return elements.get(id);
  }

  let deletedId = null;
  let fetchMode = 'ok';
  const window = {
    location: { href: 'https://mulat-media.vercel.app/review-queue.html', pathname: '/review-queue.html' },
    confirm: () => true,
    alert() {},
    MulatSupabase: {
      getCurrentMember: async () => ({ id: 'eic-1', name: 'Jang Mee B. Lee', isEic: true, canEditAcknowledgement: true }),
      fetchAllArticles: async () => {
        if (fetchMode === 'fail') throw new Error('Network down');
        return [{
          id: 99,
          category: 'opinion',
          categoryName: 'Opinion',
          tag: 'Column',
          title: 'Story',
          excerpt: 'Summary',
          image: 'https://example.com/a.jpg',
          status: 'pending',
          authorId: 'writer-1',
          author: 'Maxene'
        }];
      },
      deleteArticleRemote: async id => { deletedId = id; return { ok: true }; }
    }
  };
  const document = {
    body: { getAttribute: () => '' },
    getElementById: makeEl,
    addEventListener() {},
    querySelectorAll() { return []; }
  };

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'assets/js/newsroom.js'), 'utf8'), {
    window, document, URL, URLSearchParams, console
  });

  const queueList = makeEl('queueList');
  let wiredDeleteBtn = null;
  queueList.querySelectorAll = sel => {
    if (sel.includes('.btn-delete')) {
      wiredDeleteBtn = makeEl('mock-delete-btn');
      wiredDeleteBtn.setAttribute('data-delete-id', '99');
      wiredDeleteBtn.setAttribute('data-delete-title', 'Story');
      return [wiredDeleteBtn];
    }
    return [];
  };

  await window.MulatNewsroom.initReviewQueuePage();
  await new Promise(setImmediate);
  assert.doesNotMatch(queueList.innerHTML, /\bonerror=/i);
  assert.ok(wiredDeleteBtn && wiredDeleteBtn.handlers.click?.length);

  await wiredDeleteBtn.handlers.click[0]({ preventDefault() {}, stopPropagation() {} });
  assert.equal(deletedId, '99');

  fetchMode = 'fail';
  await makeEl('tabAll').handlers.click[0]();
  await new Promise(setImmediate);
  assert.equal(makeEl('queueEmpty').hidden, false);
  assert.match(makeEl('queueEmpty').textContent, /Could not load submissions/i);
});

test('all 28 HTML pages include skip link, main landmark, div.logo, valid links, and descriptive alt text', () => {
  function walk(dir) {
    let out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['.git', 'node_modules', 'public', 'MulatMedia', '.brain', '.migration-backups'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out = out.concat(walk(full));
      else if (entry.name.endsWith('.html')) out.push(full);
    }
    return out;
  }

  const htmlFiles = walk(ROOT);
  assert.equal(htmlFiles.length, 28);

  for (const file of htmlFiles) {
    const rel = path.relative(ROOT, file);
    const html = fs.readFileSync(file, 'utf8');
    assert.match(html, /<a href="#main-content" class="skip-link">/, `${rel}: missing skip link`);
    assert.match(html, /<main id="main-content">/, `${rel}: missing <main id="main-content">`);
    assert.match(html, /<div class="logo">Mulat Media<\/div>/, `${rel}: masthead logo should not be <h1>`);
    assert.doesNotMatch(html, /<h1 class="logo">/, `${rel}: duplicate h1 logo`);
    assert.doesNotMatch(html, /alt=["'](?:image-\d+|[^"']*-photo)["']/i, `${rel}: placeholder alt text`);

    for (const match of html.matchAll(/\b(href|src)=["']([^"']+)["']/gi)) {
      const target = match[2];
      if (/^(https?:|mailto:|tel:|#|data:)/i.test(target)) continue;
      assert.doesNotMatch(target, /^javascript:/i, `${rel}: javascript URL`);
      const clean = target.split(/[?#]/)[0];
      if (!clean || clean === 'feed.xml' || clean === '../feed.xml' || clean === '/feed.xml') continue;
      const resolved = clean.startsWith('/') ? path.join(ROOT, clean) : path.join(path.dirname(file), clean);
      assert.equal(fs.existsSync(resolved), true, `${rel}: broken ${match[1]} "${target}"`);
    }
  }
});
