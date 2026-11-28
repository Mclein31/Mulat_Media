const { Pool } = require('pg');
const { attachDatabasePool } = require('@vercel/functions');
const { staffForEmail, memberForUser, canManage } = require('../lib/staff.cjs');
const { checkRateLimit } = require('../lib/rate-limit.cjs');

let pool;
function db() {
  if (!process.env.DATABASE_URL) throw httpError(503, 'Backend setup is not complete.');
  if (!pool) { pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 }); attachDatabasePool(pool); }
  return pool;
}

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true });

let jwtTools;
let jwtToolsUrl;
async function identity(req) {
  const authorization = req.headers && req.headers.authorization;
  if (!authorization) return null;
  const match = /^Bearer (\S+)$/.exec(authorization);
  if (!match) throw httpError(401, 'Please sign in again.');
  const baseUrl = process.env.NEON_AUTH_BASE_URL;
  const jwksUrl = process.env.NEON_AUTH_JWKS_URL;
  if (!baseUrl || !jwksUrl) throw httpError(503, 'Account setup is not complete.');
  if (!jwtTools || jwtToolsUrl !== jwksUrl) {
    const { createRemoteJWKSet, jwtVerify } = await import('jose');
    jwtTools = { jwtVerify, keys: createRemoteJWKSet(new URL(jwksUrl)) };
    jwtToolsUrl = jwksUrl;
  }
  let payload;
  try {
    const issuerOrigin = new URL(baseUrl).origin;
    ({ payload } = await jwtTools.jwtVerify(match[1], jwtTools.keys, { issuer: issuerOrigin, audience: issuerOrigin, algorithms: ['EdDSA'] }));
  } catch {
    throw httpError(401, 'Please sign in again.');
  }
  // Read the authoritative account, including verification/revocation state.
  const { rows } = await db().query('SELECT id, email, "emailVerified", banned FROM neon_auth."user" WHERE id::text=$1', [payload.sub]);
  const user = rows[0];
  const member = user && !user.banned && memberForUser(user);
  if (!member) throw httpError(403, 'A verified, approved staff email is required.');
  return member;
}

async function requireMember(req) {
  const member = await identity(req);
  if (!member) throw httpError(401, 'Please sign in.');
  return member;
}

const editor = member => Boolean(member && (member.isEic || member.isAdmin));
const columns = ['category', 'category_name', 'tag', 'title', 'excerpt', 'body', 'image', 'read_time'];
const ALLOWED_WRITE_COLUMNS = new Set([...columns, 'author_id', 'author_name', 'status', 'reviewed_at', 'reviewed_by']);
const categories = new Set(['opinion', 'news-current-affairs', 'entertainment', 'metrostyle', 'sports', 'campus-press', 'special-features', 'acknowledgement']);
const FIELD_MAX_LENGTHS = {
  category: 64,
  category_name: 100,
  tag: 100,
  title: 300,
  excerpt: 2000,
  image: 2048,
  read_time: 50
};
const MAX_BODY_PARAGRAPHS = 500;
const MAX_PARAGRAPH_LENGTH = 20000;
const MAX_BODY_TOTAL_LENGTH = 500000;

function isSafeImageUrl(value) {
  if (typeof value !== 'string' || !value || value.length > FIELD_MAX_LENGTHS.image) return false;
  if (/[\s\x00-\x1F\x7F]/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
    } catch {
      return false;
    }
  }
  if (/^(?:\.\.\/)*assets\//.test(value)) {
    const rest = value.replace(/^(?:\.\.\/)*assets\//, '');
    return Boolean(rest) && !rest.includes('..') && /^[a-zA-Z0-9._/-]+$/.test(rest);
  }
  if (value.startsWith('/api/media/article-photos/')) {
    const key = value.slice('/api/media/'.length);
    const segments = key.split('/');
    if (segments.length < 2) return false;
    if (segments.some(seg => !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,254}$/.test(seg) || seg.includes('..'))) return false;
    return /\.(?:jpe?g|png|webp|gif)$/i.test(segments.at(-1));
  }
  return false;
}

function parseJsonBody(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); }
    catch { throw httpError(400, 'Invalid JSON body.'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, 'Invalid request body.');
  }
  return parsed;
}

function fields(body, partial = false) {
  const result = {};
  for (const key of columns) {
    if (body[key] === undefined && partial) continue;
    const value = body[key];
    if (key === 'body') {
      if (!Array.isArray(value) || value.length > MAX_BODY_PARAGRAPHS) throw httpError(400, 'Invalid article body.');
      let total = 0;
      for (const v of value) {
        if (typeof v !== 'string' || v.length > MAX_PARAGRAPH_LENGTH) throw httpError(400, 'Invalid article body.');
        total += v.length;
        if (total > MAX_BODY_TOTAL_LENGTH) throw httpError(400, 'Invalid article body.');
      }
    } else if ((key === 'image' || key === 'read_time') && (value === null || value === undefined)) {
      result[key] = null;
      continue;
    } else {
      const maxLen = FIELD_MAX_LENGTHS[key] || 1000;
      if (typeof value !== 'string' || value.length > maxLen || (!value.trim() && !['image', 'read_time'].includes(key))) {
        throw httpError(400, `Invalid ${key}.`);
      }
    }
    if (key === 'category' && !categories.has(value)) throw httpError(400, 'Invalid category.');
    if (key === 'image' && value && !isSafeImageUrl(value)) throw httpError(400, 'Invalid image URL.');
    result[key] = value;
  }
  return result;
}

function enforceRateLimit(req, res, bucket, options) {
  const limit = checkRateLimit(req, bucket, options);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    throw httpError(429, 'Too many requests. Please try again later.');
  }
}

function assertAllowedColumns(keys) {
  for (const key of keys) {
    if (!ALLOWED_WRITE_COLUMNS.has(key)) throw httpError(400, 'Invalid field.');
  }
}

async function syncProfile(member) {
  await db().query(
    'INSERT INTO public.profiles(id,name,is_eic,can_edit_acknowledgement) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET name=excluded.name,is_eic=excluded.is_eic,can_edit_acknowledgement=excluded.can_edit_acknowledgement',
    [member.id, member.name, Boolean(member.isEic), Boolean(member.isEic)]
  );
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const q = req.query || Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
    const resource = q.resource;
    if (typeof resource !== 'string') throw httpError(404, 'Not found.');

    if (resource === 'config') {
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); throw httpError(405, 'Method not allowed.'); }
      if (!process.env.NEON_AUTH_BASE_URL) throw httpError(503, 'Account setup is not complete.');
      return res.json({ authUrl: '/api/auth' });
    }
    if (resource === 'eligibility') {
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw httpError(405, 'Method not allowed.'); }
      enforceRateLimit(req, res, 'newsroom:eligibility', { limit: 20, windowMs: 60000 });
      const body = parseJsonBody(req.body);
      if (!staffForEmail(body.email)) throw httpError(403, 'This email is not approved for newsroom access.');
      return res.json({ ok: true });
    }
    if (resource === 'member') {
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); throw httpError(405, 'Method not allowed.'); }
      const member = await requireMember(req);
      await syncProfile(member);
      return res.json({ member });
    }
    if (resource === 'upload') {
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw httpError(405, 'Method not allowed.'); }
      enforceRateLimit(req, res, 'newsroom:upload', { limit: 20, windowMs: 60000 });
      const member = await requireMember(req);
      const body = parseJsonBody(req.body);
      const types = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
      if (!types[body.type] || !Number.isInteger(body.size) || body.size < 1 || body.size > 10 * 1024 * 1024) {
        throw httpError(400, 'Use a JPG, PNG, WebP or GIF image up to 10 MB.');
      }
      for (const key of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME']) {
        if (!process.env[key]) throw httpError(503, 'Photo storage setup is not complete.');
      }
      if (!/^[a-z0-9-]+$/i.test(process.env.R2_ACCOUNT_ID)) {
        throw httpError(503, 'Photo storage setup is not complete.');
      }
      const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
      const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
      const { randomUUID } = require('node:crypto');
      const key = `article-photos/${member.id}/${randomUUID()}.${types[body.type]}`;
      const storage = new S3Client({
        requestChecksumCalculation: 'WHEN_REQUIRED',
        region: 'auto',
        endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY }
      });
      const uploadUrl = await getSignedUrl(
        storage,
        new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, ContentType: body.type, ContentLength: body.size }),
        { expiresIn: 120 }
      );
      return res.json({ uploadUrl, url: `/api/media/${key}` });
    }
    if (resource !== 'articles') throw httpError(404, 'Not found.');
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
      res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
      throw httpError(405, 'Method not allowed.');
    }
    if (q.id !== undefined && (typeof q.id !== 'string' || !/^\d+$/.test(q.id))) throw httpError(400, 'Invalid article ID.');
    if (q.category !== undefined && (typeof q.category !== 'string' || !categories.has(q.category))) throw httpError(400, 'Invalid category.');
    if (q.scope !== undefined && (typeof q.scope !== 'string' || !['pending', 'all', 'mine'].includes(q.scope))) throw httpError(400, 'Invalid scope.');

    if (req.method === 'GET') {
      if (q.q !== undefined) {
        if (typeof q.q !== 'string') throw httpError(400, 'Invalid search query.');
        const searchPreview = q.q.trim();
        if (q.q.length > 500 || searchPreview.length > 100) throw httpError(400, 'Search query must be 100 characters or fewer.');
        if (searchPreview) enforceRateLimit(req, res, 'newsroom:search', { limit: 60, windowMs: 60000 });
      }
      const member = await identity(req);
      const params = [];
      const clauses = [];
      const add = (sql, value) => { params.push(value); clauses.push(sql.replace('?', `$${params.length}`)); };
      if (!editor(member)) {
        if (member) { params.push(member.id); clauses.push("(status='approved' OR author_id=$1)"); }
        else clauses.push("status='approved'");
      }
      if (q.scope === 'pending' || q.scope === 'all') {
        if (!editor(member)) throw httpError(403, 'Editor access is required.');
        if (q.scope === 'pending') clauses.push("status='pending'");
      } else if (q.scope === 'mine') {
        if (!member) throw httpError(401, 'Please sign in.');
        add('author_id=?', member.id);
      }
      if (q.category) add('category=?', q.category);
      if (q.id) add('id=?', q.id);
      if (q.q !== undefined) {
        const search = q.q.trim();
        if (search) {
          if (q.scope === 'pending' || q.scope === 'all' || q.scope === 'mine') {
            throw httpError(400, 'Search is only available for published articles.');
          }
          if (!clauses.includes("status='approved'")) clauses.push("status='approved'");
          const escaped = search.replace(/[\\%_]/g, '\\$&');
          params.push(`%${escaped}%`);
          const idx = params.length;
          clauses.push(`(title ILIKE $${idx} ESCAPE '\\' OR excerpt ILIKE $${idx} ESCAPE '\\' OR author_name ILIKE $${idx} ESCAPE '\\')`);
        }
      }
      const { rows } = await db().query(
        `SELECT * FROM public.articles${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 200`,
        params
      );
      return res.json({ articles: rows });
    }

    enforceRateLimit(req, res, 'newsroom:write', { limit: 30, windowMs: 60000 });
    const member = await requireMember(req);
    await syncProfile(member);
    if (req.method === 'POST') {
      const body = parseJsonBody(req.body);
      const data = fields(body);
      if (data.category === 'acknowledgement' && !member.isEic) throw httpError(403, 'Editor access is required.');
      Object.assign(data, {
        author_id: member.id,
        author_name: member.name,
        status: editor(member) ? 'approved' : 'pending',
        reviewed_at: editor(member) ? new Date() : null,
        reviewed_by: editor(member) ? member.id : null
      });
      const keys = Object.keys(data);
      assertAllowedColumns(keys);
      const { rows } = await db().query(
        `INSERT INTO public.articles(${keys.join(',')}) VALUES(${keys.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING *`,
        Object.values(data)
      );
      return res.status(201).json({ article: rows[0] });
    }
    if (!q.id) throw httpError(400, 'Article ID required.');
    const body = req.method === 'PATCH' ? parseJsonBody(req.body) : {};
    const connection = await db().connect();
    try {
      await connection.query('BEGIN');
      const { rows } = await connection.query('SELECT * FROM public.articles WHERE id=$1 FOR UPDATE', [q.id]);
      const row = rows[0];
      if (!row) throw httpError(404, 'Article not found.');
      if (!canManage(member, row)) throw httpError(403, 'You do not have permission to edit this post.');
      if (req.method === 'DELETE') {
        await connection.query('DELETE FROM public.articles WHERE id=$1', [q.id]);
        await connection.query('COMMIT');
        return res.json({ ok: true });
      }
      const data = fields(body, true);
      if (data.category === 'acknowledgement' && !member.isEic) throw httpError(403, 'Editor access is required.');
      if (body.status !== undefined && !['approved', 'pending'].includes(body.status)) throw httpError(400, 'Invalid status.');
      if (!editor(member)) Object.assign(data, { status: 'pending', reviewed_at: null, reviewed_by: null });
      else if (body.status !== undefined) {
        Object.assign(data, {
          status: body.status,
          reviewed_at: body.status === 'approved' ? new Date() : null,
          reviewed_by: body.status === 'approved' ? member.id : null
        });
      }
      const keys = Object.keys(data);
      if (!keys.length) throw httpError(400, 'No changes supplied.');
      assertAllowedColumns(keys);
      const updated = await connection.query(
        `UPDATE public.articles SET ${keys.map((key, i) => `${key}=$${i + 1}`).join(',')} WHERE id=$${keys.length + 1} RETURNING *`,
        [...Object.values(data), q.id]
      );
      await connection.query('COMMIT');
      return res.json({ article: updated.rows[0] });
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  } catch (error) {
    const status = error && error.expose && Number.isInteger(error.status) ? error.status : 500;
    // Database errors may contain article contents; never return/log raw details.
    return res.status(status).json({ error: status === 500 ? 'The newsroom could not complete this request.' : error.message });
  }
}
module.exports = handler;
