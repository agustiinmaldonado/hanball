import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const COOKIE = 'handball_access_v1';
const SESSION_SECONDS = 12 * 60 * 60;
const OLD_PASSWORD_HASH = '1a4238a50ca1f59987255be338305b87a74a86d2e526138b7b7ed3215408b782';
const NO_CACHE = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff'
};
const ATTEMPT_WINDOW = 5 * 60 * 1000;
const attemptsByIp = new Map();
let nextCleanup = 0;

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function readAuthConfig() {
  const password = process.env.HANDBALL_ACCESS_PASSWORD;
  const secret = process.env.HANDBALL_SESSION_SECRET;
  const passwordHash = password && hash(password);
  const passwordStatus = !password?.trim() ? 'missing_or_empty'
    : password.length > 256 ? 'too_long'
    : passwordHash.toString('hex') === OLD_PASSWORD_HASH || password === '[NUEVA_CONTRASEÑA]' ? 'disallowed'
    : 'ok';
  const secretStatus = !secret?.trim() ? 'missing_or_empty'
    : secret.length < 32 ? 'too_short'
    : secret === password ? 'matches_password'
    : 'ok';
  return {
    passwordHash,
    secret,
    passwordStatus,
    secretStatus,
    configured: passwordStatus === 'ok' && secretStatus === 'ok'
  };
}

function sessionSignature(expires, passwordHash, secret) {
  return createHmac('sha256', secret)
    .update(`${COOKIE}:${expires}:${passwordHash.toString('hex')}`)
    .digest('base64url');
}

function hasSession(request, passwordHash, secret) {
  const cookie = request.headers.get('cookie')?.split(';')
    .map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`));
  const token = cookie?.slice(COOKIE.length + 1);
  const match = token?.match(/^(\d{10})\.([A-Za-z0-9_-]{43})$/);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;

  const expected = sessionSignature(match[1], passwordHash, secret);
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(expected));
}

async function serve(file, type, method) {
  const body = method === 'HEAD' ? null : await readFile(join(process.cwd(), file));
  return new Response(body, { headers: { ...NO_CACHE, 'Content-Type': type } });
}

async function signIn(request, url, passwordHash, secret) {
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    return new Response(null, { status: 403, headers: NO_CACHE });
  }
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return new Response(null, { status: 415, headers: NO_CACHE });
  }

  const body = await request.json().catch(() => null);
  if (typeof body?.password !== 'string' || body.password.length > 256) {
    return new Response(null, { status: 400, headers: NO_CACHE });
  }

  const now = Date.now();
  if (now >= nextCleanup) {
    for (const [ip, entry] of attemptsByIp) {
      if (entry.until <= now) attemptsByIp.delete(ip);
    }
    nextCleanup = now + ATTEMPT_WINDOW;
  }
  const ip = request.headers.get('x-vercel-forwarded-for') ?? 'local';
  const stored = attemptsByIp.get(ip);
  const current = stored?.until > now ? stored : undefined;
  if (current?.count >= 5 || (!stored && attemptsByIp.size >= 10000)) {
    const retryAfter = Math.ceil(((current?.until ?? nextCleanup) - now) / 1000);
    return new Response(null, {
      status: 429,
      headers: { ...NO_CACHE, 'Retry-After': String(retryAfter) }
    });
  }
  if (!timingSafeEqual(hash(body.password), passwordHash)) {
    attemptsByIp.set(ip, { count: (current?.count ?? 0) + 1, until: current?.until ?? now + ATTEMPT_WINDOW });
    return new Response(null, { status: 401, headers: NO_CACHE });
  }

  attemptsByIp.delete(ip);
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const token = `${expires}.${sessionSignature(expires, passwordHash, secret)}`;
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const cookie = `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; SameSite=Lax${localHttp ? '' : '; Secure'}`;
  return new Response(null, { status: 204, headers: { ...NO_CACHE, 'Set-Cookie': cookie } });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const { method } = request;
    const operation = method === 'POST' ? 'sign_in'
      : url.searchParams.get('resource') === 'scoreboard' ? 'scoreboard_script' : 'page';

    try {
      const { configured, passwordHash, secret, passwordStatus, secretStatus } = readAuthConfig();
      if (method === 'POST') {
        if (!configured) {
          console.warn('[handball/access] auth_configuration_invalid', {
            HANDBALL_ACCESS_PASSWORD: passwordStatus,
            HANDBALL_SESSION_SECRET: secretStatus
          });
          return Response.json({ code: 'AUTH_NOT_CONFIGURED' }, { status: 503, headers: NO_CACHE });
        }
        return await signIn(request, url, passwordHash, secret);
      }
      if (method !== 'GET' && method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { ...NO_CACHE, Allow: 'GET, HEAD, POST' } });
      }

      const authorized = configured && hasSession(request, passwordHash, secret);
      if (operation === 'scoreboard_script') {
        if (!authorized) return new Response(null, { status: 401, headers: NO_CACHE });
        return await serve('js/app.js', 'text/javascript; charset=utf-8', method);
      }
      return await serve(authorized ? 'index.html' : 'access.html', 'text/html; charset=utf-8', method);
    } catch (error) {
      console.error('[handball/access] request_failed', {
        operation,
        reason: error?.code === 'ENOENT' ? 'resource_missing' : 'unexpected_error'
      });
      return new Response(null, { status: 500, headers: NO_CACHE });
    }
  }
};
