// Local media server: per-user file storage that cannot leave its folder.
// Node built-ins only. Binds to 127.0.0.1. See README.md.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FOUR_GIB = 4 * 1024 ** 3;
const TWENTY_GIB = 20 * 1024 ** 3;
const MAX_SEGMENT = 512;
const TOKEN_TTL_MS = 60_000;
const TOKEN_CACHE_MAX = 1000;
const DRAIN_MS = 5000;
// shortcut: no resumable uploads, no rate limiting, upgrade before sharing beyond the owner's PC

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const normalizeEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const isSet = (v) => typeof v === 'string' && v !== '';

// The only place a disk path is built. Client strings only ever contribute hashes.
export function filePathFor(dataDir, userId, projectId, fileId) {
  const result = path.join(dataDir, sha256(userId), sha256(projectId), sha256(fileId));
  const root = path.resolve(dataDir) + path.sep;
  if (!path.resolve(result).startsWith(root)) throw new Error('path escapes data directory');
  return result;
}

// A workplace's files sit inside its owner's folder, so they count in the owner's quota. 'ws' is
// never a 64-hex project hash, so it cannot meet a personal project.
export function workplaceFilePathFor(dataDir, ownerId, workplaceId, projectId, fileId) {
  const result = path.join(
    dataDir,
    sha256(ownerId),
    'ws',
    sha256(workplaceId),
    sha256(projectId),
    sha256(fileId)
  );
  const root = path.resolve(dataDir) + path.sep;
  if (!path.resolve(result).startsWith(root)) throw new Error('path escapes data directory');
  return result;
}

// Returns the decoded id, or null when the raw segment is not a safe id.
function decodeSegment(raw) {
  if (!raw || raw.length > MAX_SEGMENT) return null;
  let s;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!s || s.length > MAX_SEGMENT) return null;
  if (/[/\\\u0000]/.test(s) || s === '.' || s === '..') return null;
  return s;
}

// Supabase-backed token check. Resolves to { id, email, confirmed } or null. Successful lookups
// are cached 60 s, keyed by sha256(token).
export function createSupabaseTokenChecker({
  supabaseUrl,
  supabaseKey,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  const cache = new Map();
  return async function checkToken(token) {
    const key = sha256(token);
    const hit = cache.get(key);
    if (hit) {
      if (hit.expires > now()) return hit.who;
      cache.delete(key);
    }
    const res = await fetchImpl(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: supabaseKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.status !== 200) throw new Error(`auth service answered ${res.status}`);
    const json = await res.json();
    if (typeof json?.id !== 'string' || json.id === '') return null;
    const who = {
      id: json.id,
      email: typeof json.email === 'string' ? json.email : '',
      confirmed: isSet(json.email_confirmed_at) || isSet(json.confirmed_at),
    };
    if (cache.size >= TOKEN_CACHE_MAX) {
      for (const [k, v] of cache) if (v.expires <= now()) cache.delete(k);
      if (cache.size >= TOKEN_CACHE_MAX) cache.clear();
    }
    cache.set(key, { who, expires: now() + TOKEN_TTL_MS });
    return who;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Asks Supabase, as the caller, for their place in a workplace. Row level security answers only
// for members (supabase/workplaces.sql), so no secret key is needed. Resolves to
// { role, ownerId, archived } or null. Only members are cached (60 s), so someone who just joined
// is let in at once; a removed member keeps access for up to 60 s.
export function createWorkplaceChecker({
  supabaseUrl,
  supabaseKey,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  const cache = new Map();
  return async function checkWorkplace(token, userId, workplaceId) {
    if (!UUID.test(workplaceId) || !UUID.test(userId)) return null;
    const key = sha256(`${token}\n${workplaceId}`);
    const hit = cache.get(key);
    if (hit) {
      if (hit.expires > now()) return hit.member;
      cache.delete(key);
    }
    const query =
      `select=role,workplaces(owner_id,archived_at)` +
      `&workplace_id=eq.${workplaceId}&user_id=eq.${userId}`;
    const res = await fetchImpl(`${supabaseUrl}/rest/v1/workplace_members?${query}`, {
      headers: { apikey: supabaseKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.status !== 200) throw new Error(`database answered ${res.status}`);
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    const ownerId = row?.workplaces?.owner_id;
    if (
      !['owner', 'editor', 'viewer'].includes(row?.role) ||
      typeof ownerId !== 'string' ||
      !ownerId
    ) {
      return null;
    }
    const member = { role: row.role, ownerId, archived: row.workplaces.archived_at != null };
    if (cache.size >= TOKEN_CACHE_MAX) {
      for (const [k, v] of cache) if (v.expires <= now()) cache.delete(k);
      if (cache.size >= TOKEN_CACHE_MAX) cache.clear();
    }
    cache.set(key, { member, expires: now() + TOKEN_TTL_MS });
    return member;
  };
}

function send(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    ...headers,
  });
  res.end(data);
}

// Answers now, then discards whatever the client still sends (bounded) so the answer is not reset.
function refuse(req, res, status, code) {
  send(res, status, { error: code }, { Connection: 'close' });
  req.resume();
  setTimeout(() => req.destroy(), DRAIN_MS).unref();
}

// Streams the body into tmp. Resolves with the byte count only when the request ended fully.
// Rejects with err.code 'too_large' | 'aborted' | 'io'; the tmp file is closed by then.
function receive(req, tmp, max) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { flags: 'wx' });
    let size = 0;
    let failure = null;
    let ended = false;
    out.on('error', () => {
      failure ??= 'io';
    });
    out.on('close', () => {
      if (failure) return reject(Object.assign(new Error(failure), { code: failure }));
      if (ended) resolve(size);
    });
    const abort = (code) => {
      if (failure || ended) return;
      failure = code;
      req.resume();
      out.destroy();
    };
    req.on('data', (chunk) => {
      if (failure || ended) return;
      size += chunk.length;
      if (size > max) return abort('too_large');
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (failure || ended) return;
      ended = true;
      out.end();
    });
    req.on('close', () => abort('aborted'));
    req.on('error', () => abort('aborted'));
  });
}

// Bytes under a user's folder, tmp files left out. A missing folder counts as empty.
// shortcut: the quota sum walks the user's folder on every PUT, and concurrent PUTs can overshoot the quota; keep a running total per user once that matters
async function usedBytes(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  let total = 0;
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await usedBytes(full);
    else if (e.isFile() && !e.name.endsWith('.tmp')) total += (await fsp.lstat(full)).size;
  }
  return total;
}

// What this PUT may use: the quota minus every other file. The file it replaces does not count.
async function allowedBytes(userDir, finalPath, maxUserBytes) {
  const used = await usedBytes(userDir);
  const old = await fsp.lstat(finalPath).catch(() => null);
  return maxUserBytes - (used - (old?.isFile() ? old.size : 0));
}

async function handleUpload(req, res, { finalPath, userDir, maxFile, maxUserBytes }) {
  const cl = req.headers['content-length'];
  if (cl !== undefined) {
    if (!/^\d{1,16}$/.test(cl)) return send(res, 400, { error: 'bad_request' });
    if (Number(cl) > maxFile) return refuse(req, res, 413, 'too_large');
  }
  const allowed = await allowedBytes(userDir, finalPath, maxUserBytes);
  if (allowed < 0 || (cl !== undefined && Number(cl) > allowed)) {
    return refuse(req, res, 507, 'quota_exceeded');
  }
  const dir = path.dirname(finalPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${randomBytes(16).toString('hex')}.tmp`);
  let size;
  try {
    size = await receive(req, tmp, Math.min(maxFile, allowed));
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (err.code === 'io') return send(res, 500, { error: 'write_failed' });
    if (err.code === 'too_large') {
      // Past the quota is 507; past the file limit alone is 413.
      if (allowed < maxFile) return refuse(req, res, 507, 'quota_exceeded');
      return refuse(req, res, 413, 'too_large');
    }
    return refuse(req, res, 413, 'upload_failed');
  }
  try {
    await fsp.rename(tmp, finalPath);
  } catch {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    return send(res, 500, { error: 'internal' });
  }
  return send(res, 201, { size });
}

// `bytes=N-` only (what a resumed download sends): the start offset, or null for the whole file.
// Anything else, or a start past the end, is ignored and the whole file is sent.
function rangeStart(header, size) {
  const m = /^bytes=(\d+)-$/.exec(header ?? '');
  if (!m) return null;
  const start = Number(m[1]);
  return start > 0 && start < size ? start : null;
}

async function handleDownload(req, res, finalPath) {
  const st = await fsp.lstat(finalPath).catch(() => null);
  if (!st || !st.isFile()) return send(res, 404, { error: 'not_found' });
  const fh = await fsp.open(finalPath, 'r').catch(() => null);
  if (!fh) return send(res, 404, { error: 'not_found' });
  const fst = await fh.stat();
  if (!fst.isFile()) {
    await fh.close();
    return send(res, 404, { error: 'not_found' });
  }
  const start = rangeStart(req.headers.range, fst.size);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': fst.size - (start ?? 0),
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
  };
  if (start !== null) headers['Content-Range'] = `bytes ${start}-${fst.size - 1}/${fst.size}`;
  res.writeHead(start === null ? 200 : 206, headers);
  const stream = fh.createReadStream(start === null ? {} : { start });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

async function handleDelete(res, finalPath) {
  const st = await fsp.lstat(finalPath).catch(() => null);
  if (!st || !st.isFile()) return send(res, 404, { error: 'not_found' });
  await fsp.unlink(finalPath);
  res.writeHead(204).end();
}

// Auth comes before method and id checks, so an unauthenticated caller learns nothing.
async function authenticate(header, checkToken) {
  const m = typeof header === 'string' ? /^Bearer ([^\s]{1,4096})$/i.exec(header) : null;
  if (!m) return { status: 401 };
  let who;
  try {
    who = await checkToken(m[1]);
  } catch {
    return { status: 503 };
  }
  if (typeof who?.id !== 'string' || who.id === '') return { status: 401 };
  return { who, token: m[1] };
}

// allowedEmails: a Set of e-mails, or null for any confirmed user. It is required so that
// forgetting it cannot silently open the server.
export function createServer({
  dataDir,
  maxUploadBytes = FOUR_GIB,
  maxUserBytes = TWENTY_GIB,
  allowedEmails,
  checkToken,
  checkWorkplace = null,
  log = (line) => console.log(line),
}) {
  if (allowedEmails === undefined) {
    throw new TypeError(
      'createServer: allowedEmails is required (a Set, or null for any confirmed user)'
    );
  }
  const allowed = allowedEmails === null ? null : new Set([...allowedEmails].map(normalizeEmail));
  const METHODS = ['GET', 'PUT', 'DELETE', 'HEAD', 'POST', 'PATCH', 'OPTIONS'];

  async function handle(req, res, ctx) {
    const rawPath = req.url.split('?')[0];

    if (rawPath === '/health') {
      if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
      return send(res, 200, { ok: true });
    }

    // Exactly ['', 'files', projectSeg, fileSeg] or ['', 'ws', workplaceId, projectSeg, fileSeg];
    // everything else is 404 (no listing exists).
    const parts = rawPath.split('/');
    const personal = parts.length === 4 && parts[0] === '' && parts[1] === 'files';
    const shared = parts.length === 5 && parts[0] === '' && parts[1] === 'ws' && !!checkWorkplace;
    if (!personal && !shared) return send(res, 404, { error: 'not_found' });

    const auth = await authenticate(req.headers.authorization, checkToken);
    if (auth.status) {
      const code = auth.status === 503 ? 'auth_unavailable' : 'unauthorized';
      return send(res, auth.status, { error: code });
    }
    const { who } = auth;
    ctx.uid = sha256(who.id).slice(0, 8);

    // Before the method and id checks: a caller with no access learns nothing, and no folder is made.
    if (!who.confirmed) return refuse(req, res, 403, 'forbidden');
    let member = null;
    if (shared) {
      // Membership replaces ALLOWED_EMAILS here: the owner invited this person.
      try {
        member = await checkWorkplace(auth.token, who.id, parts[2]);
      } catch {
        return send(res, 503, { error: 'auth_unavailable' });
      }
      if (!member) return refuse(req, res, 403, 'forbidden');
    } else if (allowed && !allowed.has(normalizeEmail(who.email))) {
      return refuse(req, res, 403, 'forbidden');
    }

    if (!['GET', 'PUT', 'DELETE'].includes(req.method)) {
      return send(res, 405, { error: 'method_not_allowed' });
    }
    // Viewers only read; an archived workplace is read-only for everyone.
    if (member && req.method !== 'GET' && (member.role === 'viewer' || member.archived)) {
      return refuse(req, res, 403, 'read_only');
    }

    const projectId = decodeSegment(parts.at(-2));
    const fileId = decodeSegment(parts.at(-1));
    if (projectId === null || fileId === null) return send(res, 400, { error: 'bad_id' });

    const ownerId = member ? member.ownerId : who.id;
    const finalPath = member
      ? workplaceFilePathFor(dataDir, ownerId, parts[2], projectId, fileId)
      : filePathFor(dataDir, who.id, projectId, fileId);
    if (req.method === 'PUT') {
      const userDir = path.join(dataDir, sha256(ownerId));
      return handleUpload(req, res, { finalPath, userDir, maxFile: maxUploadBytes, maxUserBytes });
    }
    if (req.method === 'GET') return handleDownload(req, res, finalPath);
    return handleDelete(res, finalPath);
  }

  const server = http.createServer((req, res) => {
    const ctx = { uid: null };
    res.on('finish', () => {
      const method = METHODS.includes(req.method) ? req.method : 'OTHER';
      log(`${method} ${res.statusCode}${ctx.uid ? ` user=${ctx.uid}` : ''}`);
    });
    handle(req, res, ctx).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });
  // Long uploads are allowed; slow headers are not.
  server.requestTimeout = 0;
  server.headersTimeout = 30000;
  return server;
}

function positiveInt(value, fallback, name) {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    console.error(`media-server: ${name} must be a positive whole number`);
    process.exit(1);
  }
  return n;
}

// Fails closed: without a list, nobody is named and the server would store for anyone who signs up.
// Never logs the e-mails themselves.
function allowList() {
  if (process.env.ALLOW_ANY_CONFIRMED_USER === '1') {
    console.warn(
      'media-server: ALLOW_ANY_CONFIRMED_USER=1: any confirmed Supabase user can store files here'
    );
    return null;
  }
  const emails = (process.env.ALLOWED_EMAILS ?? '').split(',').map(normalizeEmail).filter(Boolean);
  if (emails.length === 0) {
    console.error(
      'media-server: ALLOWED_EMAILS is required, a comma-separated list of the e-mails allowed to store files (or set ALLOW_ANY_CONFIRMED_USER=1 to allow any confirmed user)'
    );
    process.exit(1);
  }
  return new Set(emails);
}

function main() {
  const allowedEmails = allowList();
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    console.error(
      'media-server: SUPABASE_URL and SUPABASE_KEY are required (use the publishable key, never service_role)'
    );
    process.exit(1);
  }
  const port = positiveInt(process.env.PORT, 3000, 'PORT');
  const maxUploadBytes = positiveInt(process.env.MAX_UPLOAD_BYTES, FOUR_GIB, 'MAX_UPLOAD_BYTES');
  const maxUserBytes = positiveInt(process.env.MAX_USER_BYTES, TWENTY_GIB, 'MAX_USER_BYTES');
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(HERE, 'data'));
  fs.mkdirSync(dataDir, { recursive: true });

  const server = createServer({
    dataDir,
    maxUploadBytes,
    maxUserBytes,
    allowedEmails,
    checkToken: createSupabaseTokenChecker({
      supabaseUrl: supabaseUrl.replace(/\/+$/, ''),
      supabaseKey,
    }),
    checkWorkplace: createWorkplaceChecker({
      supabaseUrl: supabaseUrl.replace(/\/+$/, ''),
      supabaseKey,
    }),
  });
  // HOST=0.0.0.0 only inside Docker, where compose publishes the port on the host's 127.0.0.1.
  const host = process.env.HOST || '127.0.0.1';
  server.listen(port, host, () => {
    console.log(`media-server listening on http://${host}:${port}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
